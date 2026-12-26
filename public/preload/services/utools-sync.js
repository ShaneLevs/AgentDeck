// uTools 跨设备同步（全局版本清单 + 整份快照覆盖）。
//
// 本地共享库 `~/.capypara/db` 不参与 uTools 云同步：可移植文档（见 ./portable-docs.js）
// 额外镜像到 `window.utools.db`，由 uTools 的「数据同步」在设备间流转。
//
// 协议核心：本地库和宿主库各存一份 `sync_manifest` 清单，清单带全局单调
// 版本号与完整快照索引（entries: id -> 镜像内容哈希）。版本新的一方用整份快照覆盖
// 另一端的可移植文档集合；删除用「清单里没有该文档」表达，不依赖单文档删除传播。
//
// - 本地写入（uTools / 桌面端共用 local-db.js）成功即推进本地清单版本。
// - reconcile：云端就绪后比较两侧清单版本；本地新 → push（文档先写、清单最后写），
//   宿主新 → 先做完整性校验再 pull（覆盖本地、静默不推进版本），相同 → 清理残留。
// - 写钩子、启动/进入、定时轮询、窗口聚焦与云端就绪都会自动触发串行 reconcile；
//   比较版本后自动 push / pull / 清理残留，无需用户确认（pull 前做完整性校验与备份）。
// - 只读状态查询（getStatus / checkNow）仅用于界面状态与残留差异通知，不触发写入。
// - 桌面 sidecar 没有 uTools DB，start 直接返回 false。
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const legacy = require('./legacy')
const localDb = require('./local-db')
const syncKeyStore = require('./sync-key')
const i18n = require('./i18n')
const mcpAuth = require('./mcp-auth')
const {
  isPortableDoc,
  SYNC_MANIFEST_ID,
  SYNC_KEY_ID,
  LEGACY_SYNC_STATE_ID,
} = require('./portable-docs')
const {
  mergePortableDoc,
  shouldKeepLocalMaster,
  mirrorPayload,
  mirrorHash,
  hostMirrorPayload,
  hostMirrorHash,
  restoreMirrorDoc,
  hasSyncCiphertext,
  syncKeyMatchesDoc,
  canonicalJSON,
} = require('./portable-sanitize')
const {
  compareVersion,
  sameVersion,
  normalizeManifest,
  isValidManifest,
  entriesEqual,
  buildEntriesFromDocs,
  clone,
  isPlainObject,
} = require('./sync-manifest')

const SYNC_STATE_ID = LEGACY_SYNC_STATE_ID
const CLOUD_POLL_MS = 500
const CLOUD_MAX_TRIES = 120
const DEBOUNCE_MS = 300
const POLL_MS = 2000
const BACKUP_KEEP = 5
const STATUS_EVENT = 'capypara:utools-sync-status'

let options = {}
let running = false
let rerun = false
let cloudTimer = null
let cloudReimported = false
let pollTimer = null
let debounceTimer = null
let focusBound = false
let pullFailureKey = ''
let pullFailureCount = 0
let lastStatus = null
let lastSyncAt = 0
let lastPromptSignature = ''

const hostDb = () => {
  if (legacy.readGlobal('desktop')) return null
  if (typeof window === 'undefined' || !window.utools || !window.utools.db) return null
  return window.utools.db
}

const cloudState = () => {
  const db = hostDb()
  if (!db || typeof db.replicateStateFromCloud !== 'function') return null
  try {
    return db.replicateStateFromCloud()
  } catch (e) {
    return null
  }
}

const log = (...args) => console.log('[utools-sync]', ...args)
const logError = (...args) => console.error('[utools-sync]', ...args)

// ==================== 宿主访问 ====================

const safeHostGet = (db, id) => {
  try {
    const doc = db.get(id)
    return doc || null
  } catch (e) {
    logError(`读取宿主文档 ${id} 失败: ${e.message || e}`)
    return null
  }
}

const hostAllDocs = (db) => {
  try {
    const all = db.allDocs()
    if (Array.isArray(all)) return all
    if (all && Array.isArray(all.docs)) return all.docs
  } catch (e) {
    logError(`读取 uTools 数据库失败: ${e.message || e}`)
  }
  return []
}

const hostPortableDocs = (db) => {
  const out = new Map()
  for (const doc of hostAllDocs(db)) {
    if (doc && isPortableDoc(doc._id) && !out.has(doc._id)) out.set(doc._id, doc)
  }
  return out
}

const readHostManifest = (db) => normalizeManifest(safeHostGet(db, SYNC_MANIFEST_ID))

const readHostSyncKey = (db) => {
  let doc = safeHostGet(db, SYNC_KEY_ID)
  if (!doc) {
    for (const prefix of legacy.LEGACY_DOC_ID_PREFIXES) {
      doc = safeHostGet(db, prefix + SYNC_KEY_ID)
      if (doc) break
    }
  }
  return doc ? syncKeyStore.normalizeKey(doc.key) : null
}

const ensureHostSyncKey = (db, key) => {
  const cur = safeHostGet(db, SYNC_KEY_ID)
  const currentKey = cur ? syncKeyStore.normalizeKey(cur.key) : null
  if (currentKey && currentKey.equals(key)) return true
  const payload = {
    _id: SYNC_KEY_ID,
    key: key.toString('hex'),
    updatedAt: Date.now(),
  }
  if (!cur || !cur.createdAt) payload.createdAt = payload.updatedAt
  else payload.createdAt = cur.createdAt
  return hostPutDoc(db, payload)
}

const localPortableDocs = () =>
  localDb.allDocs().filter((doc) => doc && isPortableDoc(doc._id))

const readLocalManifest = () => localDb.readSyncManifest()

// 写入宿主文档：带当前 _rev，冲突时重取最新 _rev 再试一次。
const hostPutDoc = (db, doc) => {
  if (!doc || typeof doc._id !== 'string') return false
  const payload = clone(doc)
  delete payload._rev
  const doPut = () => {
    const cur = safeHostGet(db, payload._id)
    if (cur && cur._rev) payload._rev = cur._rev
    else delete payload._rev
    try {
      return db.put(payload)
    } catch (e) {
      return { error: true, name: 'exception', message: e.message || String(e) }
    }
  }
  let res = doPut()
  if (res && res.error && res.name === 'conflict') res = doPut()
  if (!res || res.error) {
    logError(`回写 ${payload._id} 失败: ${(res && (res.name || res.message)) || 'unknown'}`)
    return false
  }
  return true
}

const hostRemoveDoc = (db, id) => {
  try {
    let cur = safeHostGet(db, id)
    if (!cur) return true
    let res = db.remove(id, cur._rev)
    if (res && res.error && res.name === 'conflict') {
      cur = safeHostGet(db, id)
      if (cur && cur._rev) res = db.remove(id, cur._rev)
    }
    if (res && res.error) {
      logError(`删除宿主文档 ${id} 失败: ${res.name || res.message || 'unknown'}`)
      return false
    }
    return true
  } catch (e) {
    logError(`删除宿主文档 ${id} 异常: ${e.message || e}`)
    return false
  }
}

// 写入宿主清单（最后一步）：冲突时看宿主要么已被更新到更高版本，要么重取 _rev 重试。
const hostPutManifest = (db, manifest) => {
  const payload = normalizeManifest(manifest)
  if (!payload) return 'error'
  const doPut = () => {
    const cur = safeHostGet(db, SYNC_MANIFEST_ID)
    if (cur && cur._rev) payload._rev = cur._rev
    else delete payload._rev
    try {
      return db.put(payload)
    } catch (e) {
      return { error: true, name: 'exception', message: e.message || String(e) }
    }
  }
  let res = doPut()
  if (res && res.error && res.name === 'conflict') {
    const cur = readHostManifest(db)
    if (cur && compareVersion(cur.version, payload.version) >= 0) return 'stale'
    res = doPut()
  }
  if (!res || res.error) {
    logError(`写入宿主清单失败: ${(res && (res.name || res.message)) || 'unknown'}`)
    return 'error'
  }
  return 'ok'
}

// 清理宿主中不在 entries 的可移植文档与旧产品前缀文档（尽力而为，不作为正确性前提）。
const cleanHostExtras = (db, entries) => {
  let removed = 0
  for (const id of hostPortableDocs(db).keys()) {
    if (Object.prototype.hasOwnProperty.call(entries, id)) continue
    if (hostRemoveDoc(db, id)) removed += 1
  }
  for (const doc of hostAllDocs(db)) {
    if (!doc || typeof doc._id !== 'string') continue
    if (!legacy.LEGACY_DOC_ID_PREFIXES.some((p) => doc._id.startsWith(p))) continue
    if (hostRemoveDoc(db, doc._id)) removed += 1
  }
  return removed
}

// ==================== 备份 ====================

const backupBeforePull = (docs) => {
  if (!docs || docs.length === 0) return
  try {
    const root = path.join(localDb.dataDir(), 'sync-backups')
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const device = String(localDb.getNativeId() || '').slice(0, 8)
    const suffix = crypto.randomBytes(3).toString('hex')
    const dir = path.join(
      root,
      `${device}-${String(Date.now()).padStart(13, '0')}-${process.pid}-${suffix}`,
    )
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, 'snapshot.json')
    fs.writeFileSync(
      file,
      JSON.stringify({ createdAt: Date.now(), docs }),
      { encoding: 'utf8', mode: 0o600 },
    )
    try { fs.chmodSync(file, 0o600) } catch (e) { /* 非 unix 忽略 */ }
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    while (dirs.length > BACKUP_KEEP) {
      const old = dirs.shift()
      fs.rmSync(path.join(root, old), { recursive: true, force: true })
    }
  } catch (e) {
    logError(`拉取前备份失败: ${e.message || e}`)
  }
}

// ==================== 旧协议迁移（schema: 2 清单初始化） ====================

const legacyDocHash = (doc) => {
  const copy = { ...(doc || {}) }
  delete copy._rev
  return crypto.createHash('sha1').update(canonicalJSON(copy)).digest('hex')
}

const legacyStampOf = (doc) => {
  const ts = Number(doc && doc.updatedAt)
  return {
    updatedAt: Number.isFinite(ts) ? ts : 0,
    hash: legacyDocHash(doc),
  }
}

const legacyChangedSince = (doc, stamp) => {
  if (!stamp) return true
  const ts = Number(doc && doc.updatedAt)
  const docTs = Number.isFinite(ts) ? ts : 0
  if (docTs || stamp.updatedAt) return docTs > stamp.updatedAt
  return legacyDocHash(doc) !== stamp.hash
}

const legacyStateIds = (stateDoc) => {
  if (!stateDoc || !isPlainObject(stateDoc.ids)) return {}
  return stateDoc.ids
}

// 宿主文档若是新协议镜像（含 s1 密文），先按宿主同步密钥还原成本地形态。
// 旧版脱敏快照没有密文，按原样交给遗留合并逻辑。
const convertHostDocForLocal = (doc, hostKey) => {
  if (!doc || !hostKey || !hasSyncCiphertext(doc)) return doc
  try {
    return restoreMirrorDoc(doc, hostKey)
  } catch (e) {
    logError(`宿主文档 ${doc._id || ''} 无法用同步密钥还原: ${e.message || e}`)
    return null
  }
}

// 旧三向合并（只用于首次升级/宿主已升级而本地还是旧协议时的一次性收敛）。
const mergeLegacyDocs = (db, stateDoc, hostKey = null) => {
  const synced = legacyStateIds(stateDoc)
  const hostMap = new Map(
    [...hostPortableDocs(db).entries()].map(([id, doc]) => [
      id,
      convertHostDocForLocal(doc, hostKey),
    ]),
  )
  const localMap = new Map(localPortableDocs().map((doc) => [doc._id, doc]))
  const ids = new Set([...hostMap.keys(), ...localMap.keys(), ...Object.keys(synced)])
  const writes = []
  const removes = []
  for (const id of ids) {
    if (!isPortableDoc(id)) continue
    const host = hostMap.get(id)
    const local = localMap.get(id)
    const stamp = synced[id]
    if (host && local) {
      const keepLocal = shouldKeepLocalMaster(host, local)
      const hostChanged = legacyChangedSince(host, stamp)
      const localChanged = keepLocal || legacyChangedSince(local, stamp)
      if (hostChanged && !localChanged) {
        writes.push(mergePortableDoc(host, local))
      } else if (localChanged && !hostChanged) {
        // 本地修改保留，随后 push
      } else if (hostChanged && localChanged) {
        const hostTs = Number(host.updatedAt) || 0
        const localTs = Number(local.updatedAt) || 0
        if (hostTs > localTs) writes.push(mergePortableDoc(host, local))
      }
      continue
    }
    if (host && !local) {
      if (!stamp || legacyChangedSince(host, stamp)) writes.push(mergePortableDoc(host, local))
      continue
    }
    if (!host && local) {
      if (stamp && !legacyChangedSince(local, stamp)) removes.push(id)
      continue
    }
  }
  localDb.withSyncApplying(() => {
    for (const id of removes) {
      const res = localDb.remove(id)
      if (res && res.error && res.name !== 'not_found') logError(`迁移删除 ${id} 失败`)
    }
    for (const doc of writes) {
      const res = localDb.putForce(doc)
      if (res && res.error) logError(`迁移写入 ${doc._id} 失败: ${res.message || res.name}`)
    }
  })
}

const maxUpdatedAtFloor = (db, stateDoc, hostManifest) => {
  let floor = 0
  const take = (doc) => {
    const ts = Number(doc && doc.updatedAt)
    if (Number.isFinite(ts) && ts > floor) floor = ts
  }
  for (const doc of localPortableDocs()) take(doc)
  for (const doc of hostPortableDocs(db).values()) take(doc)
  if (stateDoc) {
    take(stateDoc)
    for (const stamp of Object.values(legacyStateIds(stateDoc))) take(stamp)
  }
  if (hostManifest && hostManifest.version) {
    const ts = Number(hostManifest.version.ts) || 0
    if (ts > floor) floor = ts
  }
  return floor
}

// 第一步：用旧合并规则做最后一次收敛，再生成 schema:2 本地清单（版本高于两侧）。
const prepareFirstManifest = (db, hostManifest, stateDoc) => {
  const hostKey = readHostSyncKey(db)
  mergeLegacyDocs(db, stateDoc, hostKey)
  const floor = maxUpdatedAtFloor(db, stateDoc, hostManifest)
  const manifest = localDb.advanceSyncManifest({ floorTs: floor })
  if (!manifest) logError('初始化本地同步清单失败')
  return manifest
}

const hasLocalUnsyncedChanges = (hostManifest, stateDoc) => {
  const synced = legacyStateIds(stateDoc)
  const hasState = !!stateDoc && isPlainObject(stateDoc.ids)
  const localDocs = localPortableDocs()
  const localMap = new Map(localDocs.map((doc) => [doc._id, doc]))
  const hostEntries = hostManifest.entries
  if (hasState) {
    for (const doc of localDocs) {
      if (!legacyChangedSince(doc, synced[doc._id])) continue
      return true
    }
    for (const id of Object.keys(synced)) {
      if (!isPortableDoc(id)) continue
      if (!localMap.has(id) && Object.prototype.hasOwnProperty.call(hostEntries, id)) return true
      if (!localMap.has(id)) continue
    }
    return false
  }
  const localEntries = buildEntriesFromDocs(localDocs)
  for (const [id, hash] of Object.entries(localEntries)) {
    if (!Object.prototype.hasOwnProperty.call(hostEntries, id)) return true
    if (hostEntries[id] !== hash) return true
  }
  return false
}

// ==================== push：本地较新 ====================

const requestRerun = () => {
  rerun = true
}

const pushLocalSnapshot = (db, expectedManifest) => {
  // 在锁内读快照并复核本地清单没有再被同机桌面端改过
  const snapshotRes = localDb.withSyncLock(() => {
    const current = readLocalManifest()
    if (
      !current ||
      !sameVersion(current.version, expectedManifest.version) ||
      !entriesEqual(current.entries, expectedManifest.entries)
    ) {
      return { stale: true }
    }
    const syncKey = syncKeyStore.getOrCreateSyncKey()
    const docs = localPortableDocs()
    const entries = buildEntriesFromDocs(docs, { key: syncKey })
    if (!entriesEqual(entries, current.entries)) return { stale: true }
    return {
      stale: false,
      syncKey,
      payloads: docs.map((doc) => mirrorPayload(doc, { key: syncKey })),
      entries,
    }
  })
  const snap = snapshotRes.value
  if (!snap || snap.stale) {
    log('推送前本地清单已变化，重新比较')
    requestRerun()
    return 'rerun'
  }
  const manifest = expectedManifest
  // 0. 先把本机共享同步密钥写到宿主：新设备拉取时据此解密业务文档中的 s1 密文。
  //    后续业务文档与清单仍按「先文档、最后清单」提交。
  if (!ensureHostSyncKey(db, snap.syncKey)) {
    logError('写入宿主同步密钥失败，放弃本次推送')
    return 'error'
  }

  // 1. 逐份写业务文档；任何一份失败都不写宿主清单
  let pushed = 0
  for (const id of Object.keys(manifest.entries)) {
    const payload = snap.payloads.find((doc) => doc._id === id)
    if (!payload) {
      logError(`本地快照缺少 ${id}，放弃本次推送`)
      return 'error'
    }
    if (mirrorHash(payload) !== manifest.entries[id]) {
      logError(`本地快照 ${id} 哈希不一致，放弃本次推送`)
      requestRerun()
      return 'rerun'
    }
    if (!hostPutDoc(db, payload)) return 'error'
    pushed += 1
  }

  // 2. 清理宿主多余可移植文档（删除失败只记日志）
  const removed = cleanHostExtras(db, manifest.entries)

  // 3. 最后写宿主清单
  const put = hostPutManifest(db, manifest)
  if (put === 'stale') {
    log('写宿主清单时发现云端版本已更新，重新比较')
    requestRerun()
    return 'rerun'
  }
  if (put !== 'ok') return 'error'

  // 4. 回读校验：确认没有被云端并发覆盖
  const after = readHostManifest(db)
  if (!after) {
    logError('推送后无法回读宿主清单，跳过本次校验（等待后续触发重试）')
    return 'ok'
  }
  if (!sameVersion(after.version, manifest.version) || !entriesEqual(after.entries, manifest.entries)) {
    log('推送后宿主清单版本变化，重新比较')
    requestRerun()
    return 'rerun'
  }
  log(
    `push: version=${manifest.version.ts}@${manifest.version.device} ` +
      `写入 ${pushed} 份，清理 ${removed} 份`,
  )
  return 'ok'
}

// ==================== pull：云端较新（任何自动触发或手动同步的 reconcile 都会执行） ====================

const fetchHostSnapshotDocs = (db, manifest) => {
  const docs = new Map()
  const failures = []
  for (const [id, hash] of Object.entries(manifest.entries)) {
    if (!isPortableDoc(id)) continue
    const doc = safeHostGet(db, id)
    if (!doc) {
      failures.push({ id, reason: 'missing' })
      continue
    }
    const got = hostMirrorHash(doc)
    if (got !== hash) {
      failures.push({ id, reason: 'hash', want: hash, got })
      continue
    }
    docs.set(id, hostMirrorPayload(doc))
  }
  return { docs, failures }
}

const localManifestUnchanged = (current, expected) => {
  if (!current || !expected) return !current && !expected
  return sameVersion(current.version, expected.version) && entriesEqual(current.entries, expected.entries)
}

const applyPull = (db, manifest, expectedLocal, hostDocs, hostKey) => {
  let outcome = 'rerun'
  let applied = 0
  let removed = 0
  localDb.withSyncLock(() => {
    const current = readLocalManifest()
    if (!localManifestUnchanged(current, expectedLocal)) {
      outcome = 'rerun'
      return
    }
    // 新协议（宿主有同步密钥文档）：先把远端镜像解密并转成本地形态，再统一覆盖本地。
    // 转换失败（密钥不匹配/损坏）不修改本地任何文档，稍后重试。
    let restoredDocs = null
    if (hostKey) {
      restoredDocs = new Map()
      try {
        for (const [id, payload] of hostDocs) {
          restoredDocs.set(id, restoreMirrorDoc(payload, hostKey))
        }
      } catch (e) {
        logError(`云端快照还原失败: ${e.message || e}`)
        outcome = e && e.code === 'ESYNCKEY' ? 'retry' : 'rerun'
        return
      }
      try {
        // 采用云端同步密钥：后续本地写入计算镜像哈希时与宿主清单一致
        syncKeyStore.setSyncKey(hostKey)
      } catch (e) {
        logError(`采用云端同步密钥失败: ${e.message || e}`)
        outcome = 'retry'
        return
      }
    }
    // 备份当前本地可移植文档
    backupBeforePull(localPortableDocs())
    const entries = manifest.entries || {}
    localDb.withSyncApplying(() => {
      for (const doc of localPortableDocs()) {
        if (!doc || !isPortableDoc(doc._id)) continue
        if (Object.prototype.hasOwnProperty.call(entries, doc._id)) continue
        const res = localDb.remove(doc._id)
        if (res && res.error && res.name !== 'not_found') {
          logError(`删除本地 ${doc._id} 失败: ${res.message || res.name}`)
        } else {
          removed += 1
        }
      }
      for (const [id, payload] of hostDocs) {
        const next = restoredDocs
          ? { ...restoredDocs.get(id), _id: id }
          : (() => {
              const existing = localDb.get(id)
              // 旧协议兼容：权威模式允许空主档覆盖，同时恢复本机已有凭据
              const merged = mergePortableDoc(payload, existing, { authoritative: true })
              return { ...merged, _id: id }
            })()
        const res = localDb.putForce(next)
        if (res && res.error) logError(`写入本地 ${id} 失败: ${res.message || res.name}`)
        else applied += 1
      }
      const wrote = localDb.writeSyncManifest(manifest)
      if (!wrote) logError('写入本地同步清单失败')
    })
    outcome = 'pulled'
  })
  if (outcome === 'pulled') {
    pullFailureKey = ''
    pullFailureCount = 0
    // 云端快照替换了本地配置：所有 MCP 本地命令授权立即失效，需重新确认
    try { mcpAuth.revokeAll() } catch (e) { logError(`撤销 MCP 执行授权失败: ${e.message || e}`) }
    log(
      `pull: version=${manifest.version.ts}@${manifest.version.device} ` +
        `覆盖 ${applied} 份，删除 ${removed} 份`,
    )
  }
  return outcome
}

const pullHostSnapshot = (db, manifest, { expectedLocal = null } = {}) => {
  const { docs, failures } = fetchHostSnapshotDocs(db, manifest)
  if (failures.length > 0) {
    const key = `${manifest.version.ts}|${manifest.version.device}`
    if (key !== pullFailureKey) {
      pullFailureKey = key
      pullFailureCount = 0
    }
    pullFailureCount += 1
    const detail = failures.map((f) => `${f.id}:${f.reason}`).join(', ')
    if (pullFailureCount > 15) {
      // 云端快照长期不完整：不改写宿主清单，等待后续自动重试
      logError(`云端清单完整性校验多次失败（${detail}），停止本次拉取，等待后续自动重试`)
      pullFailureKey = ''
      pullFailureCount = 0
      return 'dirty'
    }
    log(
      `云端快照尚未齐全（第 ${pullFailureCount} 次尝试，${failures.length} 项：${detail}），` +
        '不修改本地，等待自动重试',
    )
    return 'retry'
  }
  const hostKey = readHostSyncKey(db)
  // 含 s1 密文的快照必须等同步密钥文档到达，且密文 keyId 要与密钥一致
  for (const payload of docs.values()) {
    if (!hasSyncCiphertext(payload)) continue
    if (!hostKey || !syncKeyMatchesDoc(payload, hostKey)) {
      log('云端快照需要同步密钥（尚未就绪或密钥不匹配），不修改本地，等待自动重试')
      return 'retry'
    }
  }
  const outcome = applyPull(db, manifest, expectedLocal, docs, hostKey)
  if (outcome === 'rerun') requestRerun()
  return outcome
}

// ==================== reconcile ====================

const reconcileOnce = (db) => {
  if (cloudState() === 1) {
    scheduleCloud()
    return
  }
  let localManifest = readLocalManifest()
  let hostManifest = readHostManifest(db)
  const legacyState = localDb.get(SYNC_STATE_ID)

  if (!localManifest && hostManifest) {
    if (!hasLocalUnsyncedChanges(hostManifest, legacyState)) {
      // 另一台设备已升级：本地无未同步修改 → 直接按云端快照覆盖本地
      const outcome = pullHostSnapshot(db, hostManifest, { expectedLocal: null })
      if (outcome === 'rerun') requestRerun()
      return
    }
    localManifest = prepareFirstManifest(db, hostManifest, legacyState)
    hostManifest = readHostManifest(db)
  } else if (!localManifest && !hostManifest) {
    // 两侧都没有清单：首次升级（或全新环境）用旧规则收敛后生成清单
    localManifest = prepareFirstManifest(db, null, legacyState)
    hostManifest = readHostManifest(db)
  } else if (localManifest && !hostManifest) {
    // 宿主可能残留无效清单或旧设备没写过；直接按本地较新推送
  }

  if (!localManifest) {
    logError('本地同步清单不可用，跳过本次对账')
    return
  }

  // 校验本地清单与磁盘可移植文档一致；不一致（损坏/外部写入）则重建并推进版本
  const actualEntries = buildEntriesFromDocs(localPortableDocs())
  if (!entriesEqual(localManifest.entries, actualEntries)) {
    log('本地清单与磁盘可移植文档不一致，重建清单')
    const repaired = localDb.advanceSyncManifest()
    if (!repaired) return
    localManifest = repaired
  }

  if (!hostManifest) {
    log(`宿主无有效清单，按本地 version=${localManifest.version.ts} 推送`)
    pushLocalSnapshot(db, localManifest)
    return
  }

  const cmp = compareVersion(localManifest.version, hostManifest.version)
  if (cmp > 0) {
    log(
      `比较版本：本地 ${localManifest.version.ts}@${localManifest.version.device} > ` +
        `云端 ${hostManifest.version.ts}@${hostManifest.version.device} → push`,
    )
    pushLocalSnapshot(db, localManifest)
    return
  }
  if (cmp < 0) {
    log(
      `比较版本：本地 ${localManifest.version.ts}@${localManifest.version.device} < ` +
        `云端 ${hostManifest.version.ts}@${hostManifest.version.device} → pull`,
    )
    pullHostSnapshot(db, hostManifest, { expectedLocal: localManifest })
    return
  }

  // 版本相同
  if (entriesEqual(localManifest.entries, hostManifest.entries)) {
    const removed = cleanHostExtras(db, localManifest.entries)
    if (removed > 0) log(`equal: 版本一致，清理宿主残留 ${removed} 份`)
    return
  }
  // 同版本但 entries 不一致：本地按当前文档推进一个版本再 push
  log('版本相同但 entries 不一致，推进本地版本后推送')
  const bumped = localDb.advanceSyncManifest()
  if (bumped) pushLocalSnapshot(db, bumped)
}

const READONLY_HASH_KEY = Buffer.alloc(32, 0x5a)

const hasLocalUnsyncedChangesReadOnly = (hostManifest, stateDoc) => {
  const synced = legacyStateIds(stateDoc)
  const hasState = !!stateDoc && isPlainObject(stateDoc.ids)
  if (hasState) return hasLocalUnsyncedChanges(hostManifest, stateDoc)
  const localDocs = localPortableDocs()
  if (localDocs.length === 0) return false
  const key = syncKeyStore.tryReadSyncKey() || READONLY_HASH_KEY
  const localEntries = buildEntriesFromDocs(localDocs, { key })
  const hostEntries = hostManifest && isPlainObject(hostManifest.entries) ? hostManifest.entries : {}
  for (const [id, hash] of Object.entries(localEntries)) {
    if (!Object.prototype.hasOwnProperty.call(hostEntries, id)) return true
    if (hostEntries[id] !== hash) return true
  }
  return false
}

const hostHasExtraPortableDocs = (db, entries) => {
  for (const id of hostPortableDocs(db).keys()) {
    if (!Object.prototype.hasOwnProperty.call(entries || {}, id)) return true
  }
  return false
}

// 只读检查：不写宿主同步库、不写本地库、不创建同步密钥文件，也不做任何导入/迁移。
const computeStatus = (db) => {
  const checkedAt = Date.now()
  const base = {
    supported: true,
    state: 'synced',
    localVersion: null,
    hostVersion: null,
    checkedAt,
    syncedAt: lastSyncAt || null,
  }
  if (!db) return { ...base, supported: false, state: 'unavailable' }
  if (cloudState() === 1) return { ...base, state: 'cloudPending' }

  const localManifest = readLocalManifest()
  const hostManifest = readHostManifest(db)
  const localDocs = localPortableDocs()
  const legacyState = localDb.get(SYNC_STATE_ID)
  base.localVersion = localManifest ? localManifest.version : null
  base.hostVersion = hostManifest ? hostManifest.version : null

  if (localManifest) {
    const key = syncKeyStore.tryReadSyncKey() || READONLY_HASH_KEY
    const actualEntries = buildEntriesFromDocs(localDocs, { key })
    if (!entriesEqual(localManifest.entries, actualEntries)) {
      return { ...base, state: 'pendingPush' }
    }
  }

  if (!localManifest && hostManifest) {
    const localChanged = hasLocalUnsyncedChangesReadOnly(hostManifest, legacyState)
    return { ...base, state: localChanged ? 'conflict' : 'pendingPull' }
  }
  if (!localManifest && !hostManifest) {
    const hasLegacy = legacyState && isPlainObject(legacyState.ids) && Object.keys(legacyState.ids).length > 0
    if (localDocs.length || hasLegacy) return { ...base, state: 'conflict' }
    return base
  }
  if (localManifest && !hostManifest) return { ...base, state: 'pendingPush' }

  const cmp = compareVersion(localManifest.version, hostManifest.version)
  if (cmp > 0) return { ...base, state: 'pendingPush' }
  if (cmp < 0) return { ...base, state: 'pendingPull' }
  if (!entriesEqual(localManifest.entries, hostManifest.entries)) {
    return { ...base, state: 'conflict' }
  }
  if (hostHasExtraPortableDocs(db, localManifest.entries)) {
    return { ...base, state: 'pendingPush' }
  }
  return base
}

const emitStatus = (status) => {
  lastStatus = status
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(STATUS_EVENT, { detail: status }))
    }
  } catch (e) {
    /* 桌面 sidecar / 测试环境没有 DOM 事件，忽略 */
  }
}

const notifyStatus = (status, allowNotify) => {
  if (!allowNotify) return
  if (!status || !['pendingPush', 'pendingPull', 'conflict'].includes(status.state)) {
    if (status && status.state === 'synced') lastPromptSignature = ''
    return
  }
  const lv = status.localVersion ? `${status.localVersion.ts}@${status.localVersion.device}` : '-'
  const hv = status.hostVersion ? `${status.hostVersion.ts}@${status.hostVersion.device}` : '-'
  const signature = `${status.state}|${lv}|${hv}`
  if (signature === lastPromptSignature) return
  lastPromptSignature = signature
  const key = status.state === 'pendingPush'
    ? 'service.sync.pendingPush'
    : status.state === 'pendingPull'
      ? 'service.sync.pendingPull'
      : 'service.sync.conflict'
  const message = i18n.t(key)
  try {
    if (typeof window !== 'undefined' && window.utools && typeof window.utools.showNotification === 'function') {
      window.utools.showNotification(message, 'commonConfig')
    }
  } catch (e) {
    /* 宿主不支持通知时忽略，界面状态仍会更新 */
  }
}

// 只读状态查询：不写宿主同步库、不写本地库、不创建同步密钥文件，也不触发 reconcile。
const checkNow = ({ notify = false } = {}) => {
  const db = hostDb()
  if (!db) {
    const status = computeStatus(null)
    emitStatus(status)
    return status
  }
  if (cloudState() === 1) scheduleCloud()
  const status = computeStatus(db)
  emitStatus(status)
  notifyStatus(status, notify)
  return status
}

const getStatus = () => {
  const db = hostDb()
  const status = computeStatus(db)
  lastStatus = status
  return status
}

const syncNow = () => {
  const db = hostDb()
  if (!db) return checkNow()
  if (running) {
    rerun = true
    return lastStatus
  }
  running = true
  let guard = 0
  try {
    do {
      rerun = false
      try {
        reconcileOnce(db)
      } catch (e) {
        logError(`同步失败: ${e.message || e}`)
      }
      guard += 1
    } while (rerun && guard < 5)
  } finally {
    running = false
  }
  if (rerun) {
    rerun = false
    const timer = setTimeout(() => syncNow(), 0)
    if (timer.unref) timer.unref()
  }
  lastSyncAt = Date.now()
  const status = computeStatus(db)
  emitStatus(status)
  notifyStatus(status, true)
  return status
}

const manualSync = () => {
  if (!hostDb()) return getStatus()
  return syncNow()
}

// ==================== 生命周期 / 触发 ====================

const scheduleDebounce = () => {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    syncNow()
  }, DEBOUNCE_MS)
  if (debounceTimer.unref) debounceTimer.unref()
}

const onLocalWrite = (op, value) => {
  if (localDb.isSyncApplying()) return
  const id = typeof value === 'string' ? value : (value && value._id)
  if (!isPortableDoc(id)) return
  scheduleDebounce()
}

const handleCloudReady = () => {
  if (!options.cloudPending || cloudReimported) return
  cloudReimported = true
  try {
    options.reimport && options.reimport()
  } catch (e) {
    logError(`云端拉取后重新导入失败: ${e.message || e}`)
  }
}

const scheduleCloud = () => {
  if (cloudTimer) return
  let tries = 0
  const poll = () => {
    cloudTimer = null
    const current = cloudState()
    if (current === 1 && tries++ < CLOUD_MAX_TRIES) {
      cloudTimer = setTimeout(poll, CLOUD_POLL_MS)
      if (cloudTimer.unref) cloudTimer.unref()
      return
    }
    if (current === 1) {
      // 等待超时：不读写宿主，后续触发（进入插件 / 轮询）会再次等待
      return
    }
    handleCloudReady()
    syncNow()
  }
  cloudTimer = setTimeout(poll, CLOUD_POLL_MS)
  if (cloudTimer.unref) cloudTimer.unref()
}

const ensurePolling = () => {
  if (pollTimer) return
  pollTimer = setInterval(() => {
    try {
      // 定时轮询自动触发串行 reconcile：发现差异按版本自动 push/pull
      syncNow()
    } catch (e) {
      logError(`轮询同步失败: ${e.message || e}`)
    }
  }, POLL_MS)
  if (pollTimer.unref) pollTimer.unref()
}

const bindFocus = () => {
  if (focusBound) return
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  focusBound = true
  try {
    window.addEventListener('focus', () => {
      try {
        // 聚焦同样自动触发串行 reconcile
        syncNow()
      } catch (e) {
        logError(`聚焦同步失败: ${e.message || e}`)
      }
    })
  } catch (e) {
    /* ignore */
  }
}

/**
 * 安装同步钩子、启动自动轮询并立即触发一次 reconcile；可重复调用（每次进入插件都会再同步）。
 * 云端拉取期间不读写任何一侧的可移植文档。
 * options.cloudPending: 装载时的导入是否发生在云端拉取完成前
 * options.reimport: 云端拉取完成后重新执行一次全量导入
 */
const start = (nextOptions = {}) => {
  options = { ...nextOptions }
  const db = hostDb()
  if (!db) return false
  localDb.setWriteHook(onLocalWrite)
  bindFocus()
  ensurePolling()
  const state = cloudState()
  if (state === 1) {
    // 云端还在拉取时 host 只是上一次启动留下的不完整副本，不能据此覆盖共享库，
    // 也不能提前把本地状态推上去；拉完后统一自动 reconcile。
    scheduleCloud()
  } else {
    if (cloudTimer) {
      clearTimeout(cloudTimer)
      cloudTimer = null
    }
    handleCloudReady()
    syncNow()
  }
  return true
}

module.exports = {
  start,
  syncNow,
  manualSync,
  checkNow,
  getStatus,
  reconcile: syncNow,
  isPortableDoc,
  SYNC_STATE_ID,
  SYNC_MANIFEST_ID,
  isValidManifest,
}
