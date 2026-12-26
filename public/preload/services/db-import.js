// 一次性把 uTools 宿主 DB 搬到共享本地库（`~/.capypara/db`）。
//
// 新版开始 uTools 与桌面版共用本地库，宿主 DB 只作为旧数据来源保留（不删除，
// 方便回退到旧版插件时仍有数据）。迁移只在 uTools 里执行；桌面 sidecar 的
// `window.utools.db` 本来就是本地库，无需导入。
//
// 兼容点：
//   1. 旧文档 ID 里的 nativeId 是 uTools 宿主算的，共享库用桌面版算法（同一台机器固定），
//      导入时把 `_<宿主ID>` 片段替换成 `_<共享ID>`（顶层 nativeId 字段同步改写）；
//   2. 统计类文档（agent 每日用量 / Claude 热力图）按天合并：同一个 agent 同一天取
//      tokens 较大的那条，本地较新但天数更少时不会把 uTools 的历史天数挡掉；
//   3. 其余文档目标已存在时按 `updatedAt` 取较新的，没有时间戳时保留本地；
//   4. 设备 ID 文档不导入，统一用共享库自己算的那份；
//   5. 导入完成后写标记（带逻辑版本），同版本 + 同宿主 ID 不再重复扫描。
//
// 另有 importLegacyCloudDocs()：3.0.0 换了文档 ID 前缀，云端可能只剩别的设备留下的
// 2.x 前缀的可移植文档。新设备从没跑过旧版时本地没有对应数据，这里做一次单向导入。
const localDb = require('./local-db')
const legacy = require('./legacy')
const syncKeyStore = require('./sync-key')
const mcpAuth = require('./mcp-auth')
const { isPortableDoc, isBookkeepingDoc, SYNC_MANIFEST_ID, SYNC_KEY_ID } = require('./portable-docs')
const {
  mergeLocalSensitive,
  mergePortableDoc,
  shouldKeepLocalMaster,
  restoreMirrorDoc,
  hasSyncCiphertext,
} = require('./portable-sanitize')

const MARKER_ID = 'utools_import_v3'
// 合并逻辑版本：4.0.0 文档 ID 去掉产品前缀，旧版本写下的标记会再跑一次（幂等）
const IMPORT_VERSION = 3
const SYNC_STATE_ID = 'utools_sync_state'

// 这些文档的 days 是「日期 → 当日用量」，整份按 updatedAt 取舍会丢历史天数
const DAY_MERGE_PREFIXES = ['agent_usage_', 'heatmap_']

// 4.0.0 之前云端可移植文档的旧前缀（agentdeck_ / ccconfig_ / ccswitch_）
const LEGACY_CLOUD_PREFIXES = legacy.LEGACY_DOC_ID_PREFIXES
const LEGACY_CLOUD_MARKER_ID = 'utools_legacy_import_v3'

const isDesktop = () => legacy.readGlobal('desktop') === true

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value)

const newer = (incoming, existing) => {
  const a = Number(incoming && incoming.updatedAt)
  const b = Number(existing && existing.updatedAt)
  if (Number.isFinite(a) && Number.isFinite(b)) return a > b
  return Number.isFinite(a)
}

const stripLegacyPrefix = (id) => {
  if (typeof id !== 'string') return null
  for (const prefix of legacy.LEGACY_DOC_ID_PREFIXES) {
    if (id.startsWith(prefix)) return id.slice(prefix.length)
  }
  return null
}

// 兼容读旧宿主文档：当前 ID 优先，回退带旧前缀的名字
const hostGetCompat = (db, id) => {
  try {
    const cur = db.get(id)
    if (cur) return cur
    for (const prefix of legacy.LEGACY_DOC_ID_PREFIXES) {
      const legacyDoc = db.get(prefix + id)
      if (legacyDoc) return legacyDoc
    }
  } catch (e) { /* ignore */ }
  return null
}

// 清理宿主库里旧产品前缀的文档（迁移成功 / 新写入生效后调用，幂等）
const cleanupLegacyHostDocs = (db) => {
  let removed = 0
  for (const doc of hostDocs(db)) {
    if (!doc || typeof doc._id !== 'string') continue
    if (!legacy.LEGACY_DOC_ID_PREFIXES.some((p) => doc._id.startsWith(p))) continue
    try {
      let res = db.remove(doc._id, doc._rev)
      if (res && res.error && res.name === 'conflict') {
        const cur = db.get(doc._id)
        if (cur && cur._rev) res = db.remove(doc._id, cur._rev)
      }
      if (!res || !res.error) removed += 1
    } catch (e) {
      console.error(`[db-import] 删除旧宿主文档 ${doc._id} 失败: ${e.message || e}`)
    }
  }
  return removed
}

const rewriteId = (id, hostIds, sharedId) => {
  let out = id
  for (const hostId of hostIds) {
    if (!hostId || hostId === sharedId) continue
    out = out.split(`_${hostId}`).join(`_${sharedId}`)
  }
  return out
}

// 文档里的 nativeId 字段也指向宿主设备 ID；不改写会让后续按设备读取的代码找不到它
const rewriteDoc = (doc, id, hostIds, sharedId) => {
  const out = { ...doc, _id: id }
  if (typeof out.nativeId === 'string' && hostIds.includes(out.nativeId)) {
    out.nativeId = sharedId
  }
  return out
}

const dayTokens = (day) => {
  const n = Number(day && day.tokens)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const isDayMergeDoc = (id) => DAY_MERGE_PREFIXES.some((prefix) => id.startsWith(prefix))

// 同一天取 tokens 较大的整条记录；模型明细随记录一起取舍，保证口径自洽
const mergeDayDocs = (existing, incoming) => {
  const days = { ...(isObject(existing.days) ? existing.days : {}) }
  let changed = false
  for (const [date, day] of Object.entries(isObject(incoming.days) ? incoming.days : {})) {
    if (!isObject(day)) continue
    const cur = days[date]
    if (!cur || dayTokens(day) > dayTokens(cur)) {
      days[date] = day
      changed = true
    }
  }
  if (!changed) return { doc: existing, changed: false }
  const updatedAt = Math.max(
    Number(existing.updatedAt) || 0,
    Number(incoming.updatedAt) || 0,
  )
  return {
    doc: {
      ...existing,
      ...(existing.agent || incoming.agent ? { agent: existing.agent || incoming.agent } : {}),
      nativeId: existing.nativeId || incoming.nativeId,
      days,
      ...(updatedAt ? { updatedAt } : {}),
    },
    changed: true,
  }
}

const hostDocs = (hostDb) => {
  try {
    const all = hostDb.allDocs()
    if (Array.isArray(all)) return all
    if (all && Array.isArray(all.docs)) return all.docs
  } catch (e) {
    console.error('[db-import] 读取 uTools 旧库失败:', e)
  }
  return []
}

const cloudPending = () => {
  try {
    const db = typeof window !== 'undefined' && window.utools && window.utools.db
    if (db && typeof db.replicateStateFromCloud === 'function') {
      return db.replicateStateFromCloud() === 1
    }
  } catch (e) {
    /* ignore */
  }
  return false
}

const NATIVE_ID_RE = /_([0-9a-f]{32})(?:_|$)/
// 只导入本机旧文档、可移植文档和无 nativeId 的旧共享档；
// 其他设备同步到宿主 DB 的机器档（统计/外观/显隐等）不搬进本机。
const shouldImport = (id, hostIds, sharedId) => {
  if (isBookkeepingDoc(id) || id === MARKER_ID || id === SYNC_STATE_ID || id === SYNC_MANIFEST_ID) return false
  if (isPortableDoc(id)) return true
  const match = NATIVE_ID_RE.exec(id)
  if (!match) return true
  return match[1] === sharedId || hostIds.includes(match[1])
}

const importUtoolsData = (force = false) => {
  const pending = cloudPending()
  if (isDesktop()) return { imported: 0, skipped: true, reason: 'desktop', cloudPending: pending }
  // 云端尚未拉完时，宿主里可能只有上次启动的旧副本或空壳。此处先不合并，
  // 由 utools-sync 在云端就绪后调用 force 重跑；否则“桌面先写 → uTools 启动”
  // 会把桌面端的通用配置主档挡回旧值。
  if (pending) return { imported: 0, skipped: true, reason: 'cloud-pending', cloudPending: pending }
  const hostDb = typeof window !== 'undefined' && window.utools && window.utools.db
  if (!hostDb || typeof hostDb.allDocs !== 'function') {
    return { imported: 0, skipped: true, reason: 'no-host-db', cloudPending: pending }
  }

  let hostId = ''
  try {
    hostId = String(window.utools.getNativeId() || '')
  } catch (e) {
    /* ignore */
  }

  const marker = localDb.get(MARKER_ID)
  if (!force && marker && marker.sourceNativeId === hostId && marker.version === IMPORT_VERSION) {
    cleanupLegacyHostDocs(hostDb)
    return { imported: 0, skipped: true, reason: 'done', cloudPending: pending }
  }

  let docs = hostDocs(hostDb)
  if (docs.length === 0) {
    return { imported: 0, skipped: true, reason: 'empty', cloudPending: pending }
  }
  // 3.0.0 之前的文档 ID 前缀：host DB 里还在（旧版写入 / 云端拉回），
  // 统一按新前缀收拢后再走下面的合并逻辑，避免旧档被当作无关文档忽略。
  docs = docs.map((doc) => {
    if (!doc || typeof doc._id !== 'string') return doc
    const stripped = stripLegacyPrefix(doc._id)
    if (stripped === null) return doc
    return { ...doc, _id: stripped }
  })

  const sharedId = localDb.getNativeId()
  // uTools 重装后宿主 ID 可能变化：上一次导入记录的 ID 也要一起改写，
  // 否则同名文档会以新旧两个 ID 各存一份。
  const hostIds = [...new Set([hostId, marker && marker.sourceNativeId].filter(Boolean))]
  let hostSyncKey = null
  try {
    const keyDoc = hostGetCompat(hostDb, SYNC_KEY_ID)
    hostSyncKey = keyDoc ? syncKeyStore.normalizeKey(keyDoc.key) : null
  } catch (e) {
    hostSyncKey = null
  }
  // 宿主镜像文档（含共享同步密钥密文）：能读出宿主密钥就解回本地形态，
  // 读不到则跳过（交给 utools-sync 拉取，避免把 s1 密文原样落进本地库）。
  const convertIncomingPortable = (incoming) => {
    if (!hasSyncCiphertext(incoming)) return { ok: true, doc: incoming, converted: false }
    if (!hostSyncKey) return { ok: false, reason: 'no-sync-key' }
    try {
      return { ok: true, doc: restoreMirrorDoc(incoming, hostSyncKey), converted: true }
    } catch (e) {
      console.error(`[db-import] 还原宿主同步文档失败: ${e.message || e}`)
      return { ok: false, reason: 'restore-failed' }
    }
  }
  const hadManifest = !!localDb.readSyncManifest()
  let imported = 0
  let merged = 0
  let kept = 0
  let ignored = 0
  let failed = 0
  let portableChanged = false

  // 导入写入走静默模式：不逐条推进清单/触发镜像；收尾时若原本已有清单再统一推进一次。
  localDb.withSyncApplying(() => {
    for (const doc of docs) {
      if (!doc || typeof doc._id !== 'string' || !doc._id) continue
      // 设备 ID 由共享库自己维护，宿主 ID 导入进来会让两边再次分叉
      if (doc._id === localDb.RUNTIME_ID_DOC || doc._id === legacy.RUNTIME_ID_DOC) {
        ignored += 1
        continue
      }
      const id = rewriteId(doc._id, hostIds, sharedId)
      let incoming = rewriteDoc(doc, id, hostIds, sharedId)
      if (!shouldImport(id, hostIds, sharedId)) {
        ignored += 1
        continue
      }
      const existing = localDb.get(id)

      // 新协议镜像文档：已完整携带配置（敏感字段为同步密钥密文），解成本地形态后
      // 直接按 updatedAt 合并，不再走旧版「空字段恢复本机凭据」的合并。
      if (isPortableDoc(id) && hasSyncCiphertext(incoming)) {
        const converted = convertIncomingPortable(incoming)
        if (!converted.ok) {
          ignored += 1
          continue
        }
        incoming = converted.doc
        if (!existing) {
          if (localDb.putForce(incoming).ok) {
            imported += 1
            portableChanged = true
          } else failed += 1
        } else if (newer(incoming, existing)) {
          if (localDb.putForce(incoming).ok) {
            imported += 1
            portableChanged = true
          } else failed += 1
        } else {
          kept += 1
        }
        continue
      }

      if (!existing) {
        const next = isPortableDoc(id) ? mergeLocalSensitive(incoming, null) : incoming
        if (localDb.putForce(next).ok) {
          imported += 1
          if (isPortableDoc(id)) portableChanged = true
        } else failed += 1
        continue
      }

      // 统计历史：按天合并，本地较新但天数更少时补齐 uTools 的日期
      if (isDayMergeDoc(id)) {
        const result = mergeDayDocs(existing, incoming)
        if (!result.changed) {
          kept += 1
        } else if (localDb.putForce(result.doc).ok) {
          merged += 1
        } else {
          failed += 1
        }
        continue
      }

      if (isPortableDoc(id) && shouldKeepLocalMaster(incoming, existing)) {
        kept += 1
      } else if (newer(incoming, existing)) {
        if (localDb.putForce(mergePortableDoc(incoming, existing)).ok) {
          imported += 1
          if (isPortableDoc(id)) portableChanged = true
        } else failed += 1
      } else {
        kept += 1
      }
    }

    // 有失败项时不写标记：下次启动重试（已成功的文档会按合并规则收敛）
    if (failed === 0) {
      localDb.putForce({
        _id: MARKER_ID,
        version: IMPORT_VERSION,
        sourceNativeId: hostId,
        sharedNativeId: sharedId,
        imported,
        merged,
        kept,
        failed,
        importedAt: Date.now(),
      })
    }
  })
  let cleanedLegacy = 0
  if (failed === 0) {
    cleanedLegacy = cleanupLegacyHostDocs(hostDb)
    if (cleanedLegacy) console.log(`[db-import] 已删除旧前缀宿主文档 ${cleanedLegacy} 个`)
  }
  if (hadManifest && portableChanged) localDb.advanceSyncManifest()
  if (portableChanged) {
    // 云端/旧宿主库导入替换了可移植配置：MCP 本地命令需重新确认
    try { mcpAuth.revokeAll() } catch (e) { console.error('[db-import] 撤销 MCP 执行授权失败:', e && e.message ? e.message : e) }
  }

  console.log(
    `[db-import] 已从 uTools 旧库迁移到 ~/.capypara：导入 ${imported} 个、` +
      `按天合并 ${merged} 个、保留本地 ${kept} 个、忽略 ${ignored} 个、失败 ${failed} 个文档`,
  )
  return {
    imported,
    merged,
    kept,
    ignored,
    failed,
    skipped: false,
    sourceNativeId: hostId,
    sharedNativeId: sharedId,
    cloudPending: pending,
  }
}

// ==================== 4.0.0：云端旧前缀可移植文档单向导入 ====================

/**
 * 把云端残留的旧前缀可移植文档（agentdeck_ / ccconfig_ / ccswitch_）以无前缀 ID
 * 一次性写进本地库，并清理宿主库里的旧前缀文档。
 *
 * - 只认可移植白名单（供应商、MCP、Claude 配置、group_order、extra_field_keys）：
 *   机器档（统计、外观、语言、显隐…）不属于别的设备可覆盖的数据。
 * - 本地已有对应无前缀文档时不动（本地更可信）。
 * - 只跑一次，用 LEGACY_CLOUD_MARKER_ID 守住；失败不写标记，下次启动重试。
 */
const importLegacyCloudDocs = (force = false) => {
  if (isDesktop()) return { imported: 0, skipped: true, reason: 'desktop' }
  const hostDb = typeof window !== 'undefined' && window.utools && window.utools.db
  if (!hostDb || typeof hostDb.allDocs !== 'function') {
    return { imported: 0, skipped: true, reason: 'no-host-db' }
  }
  // 云端还在拉取时先不做：此刻 host DB 可能还没有别的设备写下的旧文档，
  // 写完标记就再也不会重试了。拉取完成后由 utools-sync 的 reimport 再调一次。
  if (cloudPending()) {
    return { imported: 0, skipped: true, reason: 'cloud-pending' }
  }
  if (!force && localDb.get(LEGACY_CLOUD_MARKER_ID)) {
    return { imported: 0, skipped: true, reason: 'done' }
  }

  let allDocs = []
  try {
    const all = hostDb.allDocs()
    allDocs = Array.isArray(all) ? all : (all && Array.isArray(all.docs) ? all.docs : [])
  } catch (e) {
    console.error('[db-import] 读取云端旧文档失败:', e)
    return { imported: 0, skipped: true, reason: 'read-failed' }
  }
  let candidates = allDocs.filter((doc) => {
    if (!doc || typeof doc._id !== 'string') return false
    return LEGACY_CLOUD_PREFIXES.some((p) => doc._id.startsWith(p))
  })

  let imported = 0
  let kept = 0
  let failed = 0
  let ignored = 0
  const hadManifest = !!localDb.readSyncManifest()
  localDb.withSyncApplying(() => {
    for (const doc of candidates) {
      if (!doc || typeof doc._id !== 'string') continue
      const nextId = stripLegacyPrefix(doc._id)
      if (nextId === null) continue
      // 只处理当前版本的便携白名单：白名单本身就是按无前缀写的
      if (!isPortableDoc(nextId)) {
        ignored += 1
        continue
      }
      if (localDb.get(nextId)) {
        kept += 1
        continue
      }
      const { _rev, ...fields } = doc
      if (localDb.putForce({ ...fields, _id: nextId }).ok) imported += 1
      else failed += 1
    }

    if (failed === 0) {
      localDb.putForce({
        _id: LEGACY_CLOUD_MARKER_ID,
        imported,
        kept,
        ignored,
        failed,
        importedAt: Date.now(),
      })
    }
  })
  let cleanedLegacy = 0
  if (failed === 0) cleanedLegacy = cleanupLegacyHostDocs(hostDb)
  if (hadManifest && imported > 0) localDb.advanceSyncManifest()
  if (imported > 0) {
    try { mcpAuth.revokeAll() } catch (e) { console.error('[db-import] 撤销 MCP 执行授权失败:', e && e.message ? e.message : e) }
  }
  if (imported || failed || cleanedLegacy) {
    console.log(
      `[db-import] 云端旧前缀文档导入 ${imported} 个、保留本地 ${kept} 个、` +
        `忽略机器档 ${ignored} 个、失败 ${failed} 个、清理宿主旧档 ${cleanedLegacy} 个`,
    )
  }
  return { imported, kept, ignored, failed, cleanedLegacy, skipped: false }
}

module.exports = {
  importUtoolsData,
  importLegacyCloudDocs,
  MARKER_ID,
  LEGACY_CLOUD_MARKER_ID,
  IMPORT_VERSION,
  SYNC_MANIFEST_ID,
}
