// utools-sync.js 冒烟测试：node tests/smoke-utools-sync-test.cjs（仓库根目录运行）
// 验证清单协议（schema 2）：整份快照 push/pull、删除语义、完整性校验与重试、
// 敏感字段恢复、版本决胜、云端 pending、并发写入复核、备份与定时/防抖触发。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-utools-sync-'))
process.env.AGENTDECK_DATA_DIR = DATA_DIR
delete process.env.AGENTDECK_LOCALE

// uTools 宿主 DB（内存模拟，带 _rev 语义与云同步状态）
const hostStore = new Map()
let hostRev = 0
let cloudStatus = 0
let hostPutFail = null
let hostGetHook = null
const hostCalls = { get: 0, put: 0, remove: 0, allDocs: 0 }
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

const hostDb = {
  get: (id) => {
    hostCalls.get += 1
    const key = String(id)
    if (hostGetHook) hostGetHook(key)
    return hostStore.has(key) ? clone(hostStore.get(key)) : null
  },
  put: (doc) => {
    hostCalls.put += 1
    if (!doc || !doc._id) return { error: true, name: 'bad_request' }
    if (hostPutFail) {
      const err = hostPutFail(doc)
      if (err) return err
    }
    const cur = hostStore.get(doc._id)
    if (cur && cur._rev && doc._rev !== cur._rev) {
      return { error: true, name: doc._rev ? 'conflict' : 'missing_rev' }
    }
    const stored = clone(doc)
    stored._rev = `${cur ? 2 : 1}-${++hostRev}`
    hostStore.set(doc._id, stored)
    return { ok: true, id: doc._id, rev: stored._rev }
  },
  remove: (idOrDoc, maybeRev) => {
    hostCalls.remove += 1
    const id = String(typeof idOrDoc === 'object' ? idOrDoc._id : idOrDoc)
    const rev = typeof idOrDoc === 'object' ? idOrDoc._rev : maybeRev
    const cur = hostStore.get(id)
    if (!cur) return { error: true, name: 'not_found' }
    if (rev && cur._rev !== rev) return { error: true, name: 'conflict' }
    hostStore.delete(id)
    return { ok: true, id }
  },
  allDocs: (prefix) => {
    hostCalls.allDocs += 1
    return [...hostStore.values()]
      .filter((doc) => !prefix || doc._id.startsWith(prefix))
      .map(clone)
  },
  replicateStateFromCloud: () => cloudStatus,
}
global.window = { utools: { db: hostDb, getNativeId: () => 'host-test' } }

const localDb = require('../public/preload/services/local-db')
const utoolsSync = require('../public/preload/services/utools-sync')
const localCrypto = require('../public/preload/services/crypto')
const syncKeyStore = require('../public/preload/services/sync-key')
const { mirrorHash } = require('../public/preload/services/portable-sanitize')
const {
  isPortableDoc,
  SYNC_MANIFEST_ID,
  SYNC_KEY_ID,
  LEGACY_SYNC_STATE_ID,
} = require('../public/preload/services/portable-docs')
const {
  compareVersion,
  sameVersion,
  entriesEqual,
  buildEntriesFromDocs,
  makeManifest,
} = require('../public/preload/services/sync-manifest')

const SHARED_ID = localDb.getNativeId()
const machineId = `agentdeck_agent_usage_claude_${SHARED_ID}`

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), `${name}（got=${JSON.stringify(a)} want=${JSON.stringify(b)}）`)
const localManifest = () => localDb.readSyncManifest()
const hostManifest = () => hostDb.get(SYNC_MANIFEST_ID)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const clearHost = () => {
  hostStore.clear()
  hostRev = 0
  cloudStatus = 0
  hostPutFail = null
  hostGetHook = null
  for (const key of Object.keys(hostCalls)) hostCalls[key] = 0
}

const resetWorld = () => {
  localDb.setWriteHook(null)
  localDb.withSyncApplying(() => {
    for (const doc of localDb.allDocs()) {
      if (isPortableDoc(doc._id)) localDb.remove(doc._id)
    }
    localDb.remove(SYNC_MANIFEST_ID)
    localDb.remove(LEGACY_SYNC_STATE_ID)
  })
  clearHost()
}

const seedHostDoc = (doc) => {
  const cur = hostStore.get(doc._id)
  const stored = clone(doc)
  stored._rev = `${cur ? 2 : 1}-${++hostRev}`
  hostStore.set(doc._id, stored)
  return stored
}

const seedHostManifest = (version, { entries, docs = [] } = {}) => {
  for (const doc of docs) seedHostDoc(doc)
  const computed = entries || buildEntriesFromDocs(
    [...hostStore.values()].filter((doc) => isPortableDoc(doc._id)),
    { host: true },
  )
  const manifest = makeManifest({ version, entries: computed, updatedAt: version.ts })
  seedHostDoc(manifest)
  return manifest
}

// ==================== 0. 桌面端守卫 ====================
resetWorld()
globalThis.__AGENTDECK_DESKTOP__ = true
localDb.setWriteHook(null)
ok(utoolsSync.start() === false, '桌面端 start 直接返回 false')
localDb.putForce({ _id: 'agentdeck_config_desktop_guard', name: 'desktop', updatedAt: 10 })
ok(!hostStore.has('agentdeck_config_desktop_guard'), '桌面端不安装镜像钩子')
delete globalThis.__AGENTDECK_DESKTOP__

// ==================== 1. 本地新增/修改/删除 → 推送整份快照 ====================
resetWorld()
localDb.setWriteHook(null)
const alphaLocalKey = localCrypto.encrypt('secret-alpha')
localDb.putForce({
  _id: 'agentdeck_config_alpha',
  name: 'alpha',
  key: alphaLocalKey,
  updatedAt: 100,
})
const L1 = localManifest()
utoolsSync.syncNow()
const H1 = hostManifest()
ok(!!H1 && H1.schema === 2, '本地较新时推送清单到宿主（schema 2）')
ok(sameVersion(H1.version, L1.version), '宿主清单版本等于本地清单版本')
ok(entriesEqual(H1.entries, L1.entries), '宿主清单 entries 等于本地清单 entries')
eq(H1.entries['agentdeck_config_alpha'], mirrorHash(localDb.get('agentdeck_config_alpha')), 'entries 哈希等于镜像内容哈希')
eq(hostDb.get('agentdeck_config_alpha')?.name, 'alpha', '业务文档写入宿主')
ok(syncKeyStore.isSyncCiphertext(hostDb.get('agentdeck_config_alpha')?.key), '推送时 Claude 配置 key 以共享同步密钥加密进宿主')
ok(syncKeyStore.decryptWithSyncKey(syncKeyStore.tryReadSyncKey(), hostDb.get('agentdeck_config_alpha')?.key) === 'secret-alpha', '宿主密文可用本机共享同步密钥解开')
eq(localDb.get('agentdeck_config_alpha')?.key, alphaLocalKey, '本机完整凭据保留')
const hostKeyDoc = hostDb.get(SYNC_KEY_ID)
ok(!!hostKeyDoc && syncKeyStore.normalizeKey(hostKeyDoc.key)?.equals(syncKeyStore.tryReadSyncKey()), '推送同时写入宿主同步密钥文档')
ok(!!hostDb.get('agentdeck_config_alpha')?._rev, '宿主文档带 _rev')

const curAlpha = localDb.get('agentdeck_config_alpha')
const oldTs = H1.version.ts
localDb.put({ ...curAlpha, name: 'alpha-v2' })
const L2 = localManifest()
ok(L2.version.ts > oldTs, '本地修改推进清单版本')
utoolsSync.syncNow()
eq(hostDb.get('agentdeck_config_alpha')?.name, 'alpha-v2', '修改后整份快照覆盖宿主')
const H2 = hostManifest()
ok(H2.version.ts > oldTs, '宿主清单版本前进')
ok(H2.entries['agentdeck_config_alpha'] === L2.entries['agentdeck_config_alpha'], '宿主清单 entries 更新为新哈希')

localDb.putForce({ _id: 'agentdeck_config_beta', name: 'beta', updatedAt: 150 })
utoolsSync.syncNow()
ok(!!hostDb.get('agentdeck_config_beta'), '新增文档推送到宿主')
ok('agentdeck_config_beta' in hostManifest().entries, '新增文档进入宿主清单')

localDb.remove('agentdeck_config_alpha')
const L3 = localManifest()
utoolsSync.syncNow()
ok(!('agentdeck_config_alpha' in L3.entries), '本地删除体现为清单 entries 缺项')
eq(hostDb.get('agentdeck_config_alpha'), null, '本地删除后宿主文档被清理')
ok(!('agentdeck_config_alpha' in hostManifest().entries), '宿主清单 entries 不再包含被删文档')
ok(entriesEqual(hostManifest().entries, L3.entries), '删除后两侧清单 entries 一致')

// ==================== 2. 宿主较新 → 整份覆盖本地（增删改/敏感字段/残留/权威空集合） ====================
resetWorld()
localDb.setWriteHook(null)
localDb.putForce({
  _id: 'agentdeck_common_providers',
  data: {
    providers: [{
      name: 'old-name',
      apiKey: 'local-key',
      headers: { Authorization: 'Bearer local' },
      models: [{ id: 'm1', extraHeaders: { 'X-Test': '1' } }],
    }],
  },
  updatedAt: 100,
})
localDb.putForce({
  _id: 'agentdeck_common_mcp',
  data: {
    mcpServers: {
      local: { type: 'stdio', command: 'old', env: { TOKEN: 'secret' }, headers: { A: 'local' } },
    },
  },
  updatedAt: 100,
})
localDb.putForce({ _id: 'agentdeck_config_extra', name: 'to-delete', key: 'v3:secret-extra', updatedAt: 100 })
localDb.putForce({ _id: 'agentdeck_config_residual', name: 'residual', updatedAt: 100 })
const L4 = localManifest()

const hostProviders = {
  _id: 'agentdeck_common_providers',
  data: {
    providers: [{
      name: 'new-name',
      renamedFrom: ['old-name'],
      apiKey: '',
      headers: {},
      models: [{ id: 'm1', extraHeaders: {} }],
    }],
  },
  updatedAt: 200,
}
const hostMcp = {
  _id: 'agentdeck_common_mcp',
  data: {
    mcpServers: { local: { type: 'stdio', command: 'new', env: {}, headers: {} } },
  },
  updatedAt: 200,
}
const hostNewConfig = { _id: 'agentdeck_config_new', name: 'new-config', key: '', updatedAt: 200 }
const hostPulledEntries = buildEntriesFromDocs([hostProviders, hostMcp, hostNewConfig])
seedHostDoc(hostProviders)
seedHostDoc(hostMcp)
seedHostDoc(hostNewConfig)
// 宿主残留旧文档：不在云端清单 entries 中（模拟云端删除未传播）
seedHostDoc({ _id: 'agentdeck_config_residual', name: 'residual-host', updatedAt: 200 })
const hostVersionPull = { ts: L4.version.ts + 1000, device: 'peer-device' }
seedHostManifest(hostVersionPull, { entries: hostPulledEntries })

utoolsSync.syncNow()
const pulledProviders = localDb.get('agentdeck_common_providers')?.data?.providers?.[0]
eq(pulledProviders?.name, 'new-name', '云端较新时覆盖本地供应商主档')
eq(pulledProviders?.apiKey, 'local-key', 'pull 时通过本机同名条目恢复 apiKey')
eq(pulledProviders?.headers, { Authorization: 'Bearer local' }, 'pull 时恢复本机请求头')
eq(pulledProviders?.models?.[0]?.extraHeaders, { 'X-Test': '1' }, 'pull 时恢复本机模型 extraHeaders（按模型 ID 匹配）')
const pulledMcp = localDb.get('agentdeck_common_mcp')?.data?.mcpServers?.local
eq(pulledMcp?.command, 'new', '云端较新时覆盖 MCP 配置结构')
eq(pulledMcp?.env, { TOKEN: 'secret' }, 'pull 时恢复 MCP env')
eq(pulledMcp?.headers, { A: 'local' }, 'pull 时恢复 MCP headers')
eq(localDb.get('agentdeck_config_new')?.name, 'new-config', '云端新增文档写入本地')
eq(localDb.get('agentdeck_config_extra'), null, '本地有但清单 entries 没有的文档被删除（凭据一并消失）')
eq(localDb.get('agentdeck_config_residual'), null, '宿主残留旧文档不在 entries 时仍删除本地')
ok(hostStore.has('agentdeck_config_residual'), 'pull 不清宿主残留（留给后续 push 清理）')
const L5 = localManifest()
ok(sameVersion(L5.version, hostVersionPull), 'pull 后本地清单采用云端版本')
ok(entriesEqual(L5.entries, hostPulledEntries), 'pull 后本地清单 entries 与云端一致')
eq(hostDb.get('agentdeck_common_providers')?.data?.providers?.[0]?.apiKey, '', '宿主镜像仍是脱敏形态')

// 拉取前生成了本地备份（含旧凭据供误覆盖恢复）
const backupRoot = path.join(DATA_DIR, 'sync-backups')
const backupDirs = fs.existsSync(backupRoot)
  ? fs.readdirSync(backupRoot, { withFileTypes: true }).filter((e) => e.isDirectory())
  : []
ok(backupDirs.length >= 1, 'pull 覆盖前生成同步备份')
if (backupDirs.length) {
  const snapFile = path.join(backupRoot, backupDirs[0].name, 'snapshot.json')
  const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'))
  const backed = snap.docs.find((doc) => doc._id === 'agentdeck_common_providers')
  eq(backed?.data?.providers?.[0]?.apiKey, 'local-key', '备份包含覆盖前的完整本地文档')
}

// 后续本地修改 → push 清理宿主残留文档
const curNew = localDb.get('agentdeck_config_new')
localDb.put({ ...curNew, name: 'new-config-local-edit' })
utoolsSync.syncNow()
ok(!hostStore.has('agentdeck_config_residual'), 'push 时清理宿主不在 entries 的多余文档')
ok(entriesEqual(hostManifest().entries, localManifest().entries), '清理残留后两侧清单一致')
eq(localDb.get('agentdeck_common_providers')?.data?.providers?.[0]?.apiKey, 'local-key', 'push 后本机凭据仍保留')

// ==================== 3. 本地删光供应商/MCP → 对端覆盖为空（权威模式跳过非空保护） ====================
resetWorld()
localDb.putForce({
  _id: 'agentdeck_common_providers',
  data: { providers: [{ name: 'p1' }] },
  updatedAt: 10,
})
localDb.putForce({
  _id: 'agentdeck_common_mcp',
  data: { mcpServers: { x: { command: 'node' } } },
  updatedAt: 10,
})
localDb.putForce({ _id: 'agentdeck_common_providers', data: { providers: [] }, updatedAt: 20 })
localDb.putForce({ _id: 'agentdeck_common_mcp', data: { mcpServers: {} }, updatedAt: 20 })
utoolsSync.syncNow()
eq(hostDb.get('agentdeck_common_providers')?.data?.providers, [], '本地清空供应商后推送到宿主为空集合')
eq(hostDb.get('agentdeck_common_mcp')?.data?.mcpServers, {}, '本地清空 MCP 后推送到宿主为空集合')
const HEmpty = hostManifest()

// 模拟对端本地仍有非空旧值，云端清单较新且 entries 是空集合哈希 → 必须覆盖为空
localDb.putForce({
  _id: 'agentdeck_common_providers',
  data: { providers: [{ name: 'peer-old' }] },
  updatedAt: 30,
})
localDb.putForce({
  _id: 'agentdeck_common_mcp',
  data: { mcpServers: { x: { command: 'peer' } } },
  updatedAt: 30,
})
const LNonEmpty = localManifest()
seedHostManifest(
  { ts: LNonEmpty.version.ts + 1000, device: 'peer-device' },
  { entries: HEmpty.entries },
)
utoolsSync.syncNow()
eq(localDb.get('agentdeck_common_providers')?.data?.providers, [], '云端空集合快照权威覆盖本地非空供应商（不被非空保护挡住）')
eq(localDb.get('agentdeck_common_mcp')?.data?.mcpServers, {}, '云端空集合快照权威覆盖本地非空 MCP')

// ==================== 4. 云端分批到达：完整性校验失败不改本地，补齐后成功 ====================
resetWorld()
localDb.putForce({ _id: 'agentdeck_config_keep', name: 'old', updatedAt: 10 })
const LIncomplete = localManifest()
const hostKeep = { _id: 'agentdeck_config_keep', name: 'new', updatedAt: 20 }
const hostMissing = { _id: 'agentdeck_config_missing', name: 'arrive', updatedAt: 20 }
const incompleteEntries = buildEntriesFromDocs([hostKeep, hostMissing])
const hostVersionIncomplete = { ts: LIncomplete.version.ts + 1000, device: 'peer-device' }
seedHostDoc(hostKeep)
seedHostManifest(hostVersionIncomplete, { entries: incompleteEntries })

utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_keep')?.name, 'old', '完整性校验失败（缺文档）不改本地文档')
eq(localDb.get('agentdeck_config_missing'), null, '完整性校验失败不凭空新增')
ok(sameVersion(localManifest().version, LIncomplete.version), '完整性校验失败不推进本地清单版本')

seedHostDoc({ ...hostMissing, name: 'wrong-content' })
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_keep')?.name, 'old', '哈希不符时仍不改本地')
ok(sameVersion(localManifest().version, LIncomplete.version), '哈希不符时不推进本地清单版本')

seedHostDoc({ ...hostMissing, name: 'arrive' })
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_keep')?.name, 'new', '文档齐全内容匹配后一次覆盖成功（修改）')
eq(localDb.get('agentdeck_config_missing')?.name, 'arrive', '文档齐全内容匹配后一次覆盖成功（新增）')
ok(sameVersion(localManifest().version, hostVersionIncomplete), '成功后本地清单采用云端版本')
ok(entriesEqual(localManifest().entries, incompleteEntries), '成功后本地 entries 与云端一致')

// ==================== 5. 版本比较：ts 优先，相等时按 device 决胜 ====================
ok(compareVersion({ ts: 101, device: 'a' }, { ts: 100, device: 'z' }) === 1, 'compareVersion：ts 大者胜')
ok(compareVersion({ ts: 100, device: 'a' }, { ts: 100, device: 'b' }) === -1, 'compareVersion：ts 相等按 device 字典序')
ok(compareVersion({ ts: 100, device: 'x' }, { ts: 100, device: 'x' }) === 0, 'compareVersion：ts 与 device 相同返回 0')

resetWorld()
localDb.putForce({ _id: 'agentdeck_config_tie', name: 'local', updatedAt: 1 })
const LTie = localManifest()
const hostTieDoc = { _id: 'agentdeck_config_tie', name: 'host-win', updatedAt: 2 }
seedHostDoc(hostTieDoc)
seedHostManifest(
  { ts: LTie.version.ts, device: '~host-greater' },
  { entries: buildEntriesFromDocs([hostTieDoc]) },
)
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_tie')?.name, 'host-win', 'ts 相同时 device 字典序更大的宿主胜出（pull）')

resetWorld()
localDb.putForce({ _id: 'agentdeck_config_tie2', name: 'local-win', updatedAt: 1 })
const LTie2 = localManifest()
const hostOldTie = { _id: 'agentdeck_config_tie2', name: 'host-old', updatedAt: 2 }
seedHostDoc(hostOldTie)
seedHostManifest(
  { ts: LTie2.version.ts, device: '!!smaller' },
  { entries: buildEntriesFromDocs([hostOldTie]) },
)
utoolsSync.syncNow()
eq(hostDb.get('agentdeck_config_tie2')?.name, 'local-win', 'ts 相同时本地 device 字典序更大时本地胜出（push）')
ok(sameVersion(hostManifest().version, LTie2.version), '本地胜出后宿主清单版本等于本地')

// ==================== 6. 同机桌面端直接写本地（无 uTools 钩子）→ reconcile 上传 ====================
resetWorld()
localDb.setWriteHook(null)
localDb.putForce({ _id: 'agentdeck_config_base', name: 'base', updatedAt: 1 })
utoolsSync.syncNow()
const LBase = localManifest()
localDb.putForce({ _id: 'agentdeck_config_desktop_only', name: 'desktop-change', updatedAt: 2 })
const LDesktop = localManifest()
ok(LDesktop.version.ts > LBase.version.ts, '无写钩子的本地写入（模拟同机桌面端）仍推进清单版本')
utoolsSync.syncNow()
eq(hostDb.get('agentdeck_config_desktop_only')?.name, 'desktop-change', 'uTools reconcile 把桌面端写入上传到宿主')
ok(entriesEqual(hostManifest().entries, LDesktop.entries), '上传后宿主清单 entries 与本地一致')

// 机器档不进入快照
localDb.putForce({ _id: machineId, agent: 'claude', days: { '2026-01-01': { tokens: 5 } }, updatedAt: 9 })
const beforeMachineSync = localManifest()
utoolsSync.syncNow()
ok(!hostStore.has(machineId), '机器档不写入宿主')
ok(!(machineId in hostManifest().entries), '机器档不进入清单 entries')
ok(sameVersion(localManifest().version, beforeMachineSync.version), '机器档写入不改本地清单版本')

// ==================== 7. push 中途失败：宿主清单保持旧版，重试后成功 ====================
resetWorld()
localDb.putForce({ _id: 'agentdeck_config_push', name: 'v1', updatedAt: 10 })
utoolsSync.syncNow()
const HOld = clone(hostManifest())
const curPush = localDb.get('agentdeck_config_push')
localDb.put({ ...curPush, name: 'v2' })
localDb.putForce({ _id: 'agentdeck_config_second', name: 'second', updatedAt: 20 })
const LPush2 = localManifest()
let failedOnce = false
hostPutFail = (doc) => {
  if (!failedOnce && doc._id === 'agentdeck_config_second') {
    failedOnce = true
    return { error: true, name: 'io_error' }
  }
  return null
}
utoolsSync.syncNow()
hostPutFail = null
ok(sameVersion(hostManifest().version, HOld.version), 'push 中途失败宿主清单保持旧版版本')
ok(entriesEqual(hostManifest().entries, HOld.entries), 'push 中途失败宿主清单 entries 保持旧版')
eq(localDb.get('agentdeck_config_push')?.name, 'v2', 'push 失败不丢本地修改')
eq(localDb.get('agentdeck_config_second')?.name, 'second', 'push 失败不丢本地新增')
utoolsSync.syncNow()
ok(entriesEqual(hostManifest().entries, LPush2.entries), '重试 push 后宿主清单与本地一致')
eq(hostDb.get('agentdeck_config_push')?.name, 'v2', '重试后宿主写入修改')
eq(hostDb.get('agentdeck_config_second')?.name, 'second', '重试后宿主写入新增')

// ==================== 8. pull 校验期间本地被并发修改 → 放弃 pull，以本地新版本 push ====================
resetWorld()
localDb.putForce({ _id: 'agentdeck_config_race', name: 'local-old', updatedAt: 10 })
const LRace = localManifest()
const hostRaceDoc = { _id: 'agentdeck_config_race', name: 'host-new', updatedAt: 20 }
const hostRaceNew = { _id: 'agentdeck_config_race_new', name: 'host-add', updatedAt: 20 }
seedHostDoc(hostRaceDoc)
seedHostDoc(hostRaceNew)
// 宿主版本只比本地高 1，device 字典序小于本地：并发写入推进版本后本地即胜出
seedHostManifest(
  { ts: LRace.version.ts + 1, device: '!!smaller' },
  { entries: buildEntriesFromDocs([hostRaceDoc, hostRaceNew]) },
)
let raceTriggered = false
hostGetHook = (id) => {
  if (raceTriggered || id !== 'agentdeck_config_race_new') return
  raceTriggered = true
  // 模拟 pull 完整性校验期间同机桌面端写入本地（清单版本前进）
  localDb.putForce({ _id: 'agentdeck_config_local_race', name: 'race', updatedAt: 30 })
}
utoolsSync.syncNow()
hostGetHook = null
ok(raceTriggered, '已模拟并发写入')
eq(localDb.get('agentdeck_config_race')?.name, 'local-old', '并发修改导致 pull 被放弃，本地原值未被云端覆盖')
eq(localDb.get('agentdeck_config_local_race')?.name, 'race', '并发写入的本地文档保留')
eq(hostDb.get('agentdeck_config_race')?.name, 'local-old', '最终以本地新版本 push 覆盖宿主')
ok(!!hostDb.get('agentdeck_config_local_race'), '本地新文档被 push 到宿主')
ok(!hostStore.has('agentdeck_config_race_new'), 'push 清理了宿主不在本地 entries 的新文档')
ok(sameVersion(hostManifest().version, localManifest().version), '最终宿主清单版本等于本地新版本')

// ==================== 8.5 旧三向协议迁移（schema 2 初始化） ====================
// 两侧都没有清单：旧 state 收敛一次后生成清单并推送（宿主无清单）
resetWorld()
localDb.withSyncApplying(() => {
  localDb.putForce({ _id: 'agentdeck_config_local_changed', name: 'local-edited', updatedAt: 250 })
  localDb.putForce({ _id: 'agentdeck_config_host_changed', name: 'local-old', updatedAt: 100 })
  localDb.putForce({ _id: 'agentdeck_config_both', name: 'local-older', updatedAt: 250 })
  localDb.putForce({ _id: 'agentdeck_config_deleted_by_host', name: 'deleted', updatedAt: 100 })
  localDb.putForce({
    _id: LEGACY_SYNC_STATE_ID,
    ids: {
      agentdeck_config_local_changed: { updatedAt: 200, hash: 'x' },
      agentdeck_config_host_changed: { updatedAt: 100, hash: 'x' },
      agentdeck_config_both: { updatedAt: 100, hash: 'x' },
      agentdeck_config_deleted_by_host: { updatedAt: 100, hash: 'x' },
    },
    updatedAt: 400,
  })
})
ok(localManifest() === null, '升级前本地没有 schema:2 清单')
seedHostDoc({ _id: 'agentdeck_config_local_changed', name: 'host-old', updatedAt: 200 })
seedHostDoc({ _id: 'agentdeck_config_host_changed', name: 'host-edited', updatedAt: 260 })
seedHostDoc({ _id: 'agentdeck_config_both', name: 'host-newer', updatedAt: 300 })
seedHostDoc({ _id: 'agentdeck_config_host_only', name: 'host-only', updatedAt: 50 })
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_local_changed')?.name, 'local-edited', '迁移：保留本地未同步修改')
eq(localDb.get('agentdeck_config_host_changed')?.name, 'host-edited', '迁移：云端更新合并到本地')
eq(localDb.get('agentdeck_config_both')?.name, 'host-newer', '迁移：两边都改时较新的宿主值胜出')
eq(localDb.get('agentdeck_config_host_only')?.name, 'host-only', '迁移：宿主独有文档并入本地')
eq(localDb.get('agentdeck_config_deleted_by_host'), null, '迁移：云端删除且本地未改时删除本地')
const LMigrated = localManifest()
ok(!!LMigrated && LMigrated.schema === 2, '迁移后生成本地 schema:2 清单')
ok(LMigrated.version.ts > 400, '迁移初始化版本高于旧 state/文档最大 updatedAt')
eq(hostDb.get('agentdeck_config_local_changed')?.name, 'local-edited', '迁移后本地修改随清单推送到宿主')
eq(hostDb.get('agentdeck_config_deleted_by_host'), null, '迁移后已删文档不出现在宿主')
ok(entriesEqual(hostManifest().entries, LMigrated.entries), '迁移推送后宿主清单与本地一致')
// 旧 state 不再主导同步：后续本地删除按清单传播
localDb.remove('agentdeck_config_local_changed')
utoolsSync.syncNow()
eq(hostDb.get('agentdeck_config_local_changed'), null, '迁移后旧 sync_state 不再主导同步（删除正常传播）')

// 宿主已有 schema:2 清单而本地没有：本地无未同步修改 → 直接 pull
resetWorld()
localDb.withSyncApplying(() => {
  localDb.putForce({ _id: 'agentdeck_config_cloud', name: 'cloud-local-old', updatedAt: 200 })
  localDb.putForce({
    _id: LEGACY_SYNC_STATE_ID,
    ids: { agentdeck_config_cloud: { updatedAt: 200, hash: 'same' } },
    updatedAt: 200,
  })
})
const hostCloudDoc = { _id: 'agentdeck_config_cloud', name: 'cloud-host', updatedAt: 150 }
seedHostDoc(hostCloudDoc)
seedHostManifest(
  { ts: 5000, device: 'peer-upgraded' },
  { entries: buildEntriesFromDocs([hostCloudDoc]) },
)
ok(localManifest() === null, '本地仍未升级到 schema:2 清单')
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_cloud')?.name, 'cloud-host', '宿主已升级且本地无未同步修改时按云端清单 pull')
ok(sameVersion(localManifest().version, { ts: 5000, device: 'peer-upgraded' }), 'pull 后本地清单采用云端版本 5000')
ok(entriesEqual(localManifest().entries, hostManifest().entries), 'pull 后本地清单 entries 与云端一致')

// 宿主已有 schema:2 清单而本地没有：本地有旧协议下未同步修改 → 合并后以更高版本 push
resetWorld()
localDb.withSyncApplying(() => {
  localDb.putForce({ _id: 'agentdeck_config_shared', name: 'local-edit', updatedAt: 300 })
  localDb.putForce({
    _id: LEGACY_SYNC_STATE_ID,
    ids: { agentdeck_config_shared: { updatedAt: 100, hash: 'old' } },
    updatedAt: 100,
  })
})
const hostSharedDoc = { _id: 'agentdeck_config_shared', name: 'host-old', updatedAt: 100 }
seedHostDoc(hostSharedDoc)
seedHostManifest(
  { ts: 5000, device: 'peer-upgraded' },
  { entries: buildEntriesFromDocs([hostSharedDoc]) },
)
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_shared')?.name, 'local-edit', '本地未同步修改保留')
eq(hostDb.get('agentdeck_config_shared')?.name, 'local-edit', '本地未同步修改以更高版本 push 到宿主')
const LPushMigrate = localManifest()
ok(LPushMigrate.version.ts > 5000, '本地未同步修改的版本高于云端已升级清单版本')
ok(sameVersion(hostManifest().version, LPushMigrate.version), '宿主清单更新为本地更高版本')

// ==================== 9. 备份生成与清理（保留最近 5 份） ====================
resetWorld()
if (fs.existsSync(backupRoot)) fs.rmSync(backupRoot, { recursive: true, force: true })
localDb.putForce({ _id: 'agentdeck_config_backup', name: 'b0', updatedAt: 1 })
for (let i = 1; i <= 7; i++) {
  const L = localManifest()
  const hdoc = { _id: 'agentdeck_config_backup', name: `b${i}`, updatedAt: 100 + i }
  seedHostDoc(hdoc)
  seedHostManifest(
    { ts: L.version.ts + 1000, device: `peer-backup-${i}` },
    { entries: buildEntriesFromDocs([hdoc]) },
  )
  utoolsSync.syncNow()
  eq(localDb.get('agentdeck_config_backup')?.name, `b${i}`, `第 ${i} 次 pull 覆盖本地`)
}
const prunedDirs = fs.readdirSync(backupRoot, { withFileTypes: true }).filter((e) => e.isDirectory())
ok(prunedDirs.length === 5, `同步备份只保留最近 5 份（实际 ${prunedDirs.length}）`)

// ==================== 10. 写钩子 debounce 触发 reconcile ====================
;(async () => {
  resetWorld()
  utoolsSync.start()
  localDb.put({ _id: 'agentdeck_config_debounce', name: 'debounced', updatedAt: 10 })
  ok(!hostStore.has('agentdeck_config_debounce'), '本地写入后不立即逐条镜像（debounce）')
  await sleep(420)
  ok(hostStore.has('agentdeck_config_debounce'), 'debounce 后 reconcile 整份推送业务文档')
  const HDebounce = hostManifest()
  ok(!!HDebounce && entriesEqual(HDebounce.entries, localManifest().entries), 'debounce 推送后宿主清单与本地一致')

  // ==================== 11. 云端拉取期间不读写宿主，就绪后补跑导入并 reconcile ====================
  resetWorld()
  cloudStatus = 1
  localDb.setWriteHook(null)
  localDb.putForce({ _id: 'agentdeck_config_pending', name: 'local-only', updatedAt: 1200 })
  localDb.putForce({
    _id: 'agentdeck_common_providers',
    data: { providers: [{ name: 'desktop-provider', apiKey: 'secret' }] },
    updatedAt: 1300,
  })
  seedHostDoc({ _id: 'agentdeck_common_providers', data: { providers: [] }, updatedAt: 2000 })
  seedHostManifest({ ts: 1, device: 'old-host' }, { entries: {} })
  const storeSnapshot = () =>
    [...hostStore.entries()]
      .map(([id, doc]) => `${id}:${JSON.stringify(doc)}`)
      .sort()
      .join('|')
  const storeBefore = storeSnapshot()
  const localBefore = JSON.stringify(localManifest())
  const callsBefore = { ...hostCalls }
  let reimported = false
  utoolsSync.start({ cloudPending: true, reimport: () => { reimported = true } })
  eq(storeSnapshot(), storeBefore, '云端拉取中不向宿主写任何可移植文档或清单')
  eq(JSON.stringify(localManifest()), localBefore, '云端拉取中不改本地清单')
  eq(
    localDb.get('agentdeck_common_providers')?.data?.providers?.[0]?.name,
    'desktop-provider',
    '云端拉取中不用宿主旧/空主档覆盖桌面端通用配置',
  )
  eq(hostCalls.get, callsBefore.get, '云端拉取中不读宿主文档')
  eq(hostCalls.put, callsBefore.put, '云端拉取中不写宿主')
  eq(hostCalls.remove, callsBefore.remove, '云端拉取中不删宿主')
  eq(hostCalls.allDocs, callsBefore.allDocs, '云端拉取中不枚举宿主')
  ok(reimported === false, '云端拉取中不执行强制重导')

  cloudStatus = 0
  await sleep(900)
  ok(reimported === true, '云端拉取完成后执行强制重导')
  ok(hostStore.has('agentdeck_config_pending'), '云端拉取完成后自动推送本地文档到宿主')
  eq(
    hostDb.get('agentdeck_common_providers')?.data?.providers?.[0]?.name,
    'desktop-provider',
    '云端拉取完成后自动以本地较新配置覆盖宿主旧副本',
  )
  ok(hostCalls.put > callsBefore.put, '云端拉取完成后自动写入宿主同步库')
  const autoStatus = utoolsSync.getStatus()
  ok(autoStatus.state === 'synced', '自动 reconcile 后状态为已同步')
  utoolsSync.manualSync()
  ok(utoolsSync.getStatus().state === 'synced', '立即同步按钮重复触发保持已同步')

  // ==================== 12. 定时轮询自动对账：自动推送/拉取并撤销 MCP 授权 ====================
  resetWorld()
  localDb.setWriteHook(null)
  localDb.putForce({ _id: 'agentdeck_config_poll', name: 'poll-local', updatedAt: 10 })
  const LPoll = localManifest()
  let notifications = 0
  const origNotify = window.utools.showNotification
  window.utools.showNotification = () => { notifications += 1 }
  const putsBeforePoll = hostCalls.put
  const removesBeforePoll = hostCalls.remove
  const status0 = utoolsSync.checkNow({ notify: true })
  ok(status0.state === 'pendingPush', '只读状态查询发现本地有未上传差异')
  ok(hostCalls.put === putsBeforePoll && hostCalls.remove === removesBeforePoll, '只读状态查询不写/删宿主同步库')
  ok(!hostStore.has(SYNC_MANIFEST_ID), '只读状态查询不创建宿主清单')
  ok(notifications >= 1, '只读状态查询在残留差异时提示用户')
  const putsBeforeTick = hostCalls.put
  await sleep(2300)
  ok(hostStore.has('agentdeck_config_poll'), '定时轮询自动推送本地文档')
  ok(hostCalls.put > putsBeforeTick, '定时轮询自动写入宿主同步库')
  ok(hostStore.has(SYNC_MANIFEST_ID), '定时轮询自动创建宿主清单')
  ok(utoolsSync.getStatus().state === 'synced', '定时轮询自动推送后状态为已同步')
  ok(
    entriesEqual(LPoll.entries, localManifest().entries) &&
      sameVersion(LPoll.version, localManifest().version),
    '自动推送不改变本地清单版本',
  )
  window.utools.showNotification = origNotify

  // 云端覆盖本地后，已授权的 MCP 本地命令也需重新确认
  const mcpAuth = require('../public/preload/services/mcp-auth')
  const execCfg = { type: 'stdio', command: 'node', args: ['server.js'], env: {} }
  ok(mcpAuth.grant('common', 'poll-srv', execCfg), '先写入一条 MCP 执行授权')
  ok(mcpAuth.isAuthorized('common', 'poll-srv', execCfg), '授权绑定当前配置')
  const LPoll2 = localManifest()
  const hostNewDoc = { _id: 'agentdeck_config_poll_cloud', name: 'cloud-new', updatedAt: 50 }
  seedHostDoc(hostNewDoc)
  seedHostManifest(
    { ts: LPoll2.version.ts + 1000, device: 'peer-cloud' },
    { entries: buildEntriesFromDocs([hostNewDoc]) },
  )
  await sleep(2300)
  eq(localDb.get('agentdeck_config_poll_cloud')?.name, 'cloud-new', '定时轮询自动拉取云端较新快照')
  ok(sameVersion(localManifest().version, { ts: LPoll2.version.ts + 1000, device: 'peer-cloud' }), '自动拉取后本地清单采用云端版本')
  ok(!mcpAuth.isAuthorized('common', 'poll-srv', execCfg), '云端替换后 MCP 执行授权被撤销')
  await sleep(2300)
  ok(utoolsSync.getStatus().state === 'synced', '自动拉取并清理宿主残留后状态为已同步')

  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
