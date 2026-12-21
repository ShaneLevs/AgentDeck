// 存储分流冒烟测试：node tests/smoke-storage-split-test.cjs（仓库根目录运行）
// 验证存储分层：
//   1. 正常本地模式下：订阅凭证 / 用量统计 / 缓存只写本地库，不触碰 uTools DB；
//      只有同步白名单文档经 utools-sync 镜像到宿主库。
//   2. 本地库不可用回退态：本地专属文档读为不存在、写入抛 local_db_unavailable，
//      绝不落进 uTools 同步库；渲染层白名单后端同样受约束。
//   3. 订阅保存失败转为 local_unavailable（供 UI 提示）；DSH 缓存跳过写入；
//      usage-async 重放队列跳过本地专属文档。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-storage-split-'))
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-storage-home-'))
process.env.AGENTDECK_DATA_DIR = DATA_DIR
process.env.DSH_HOME = HOME_DIR
delete process.env.AGENTDECK_LOCALE

const hostStore = new Map()
let hostRev = 0
const hostCalls = { put: 0, remove: 0, get: 0, allDocs: 0 }
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

const hostDb = {
  get: (id) => {
    hostCalls.get += 1
    return hostStore.has(id) ? clone(hostStore.get(id)) : null
  },
  put: (doc) => {
    hostCalls.put += 1
    if (!doc || !doc._id) return { error: true, name: 'bad_request' }
    const stored = clone(doc)
    stored._rev = `${hostStore.has(doc._id) ? 2 : 1}-${++hostRev}`
    hostStore.set(doc._id, stored)
    return { ok: true, id: doc._id, rev: stored._rev }
  },
  remove: (id) => {
    hostCalls.remove += 1
    hostStore.delete(String(typeof id === 'object' ? id._id : id))
    return { ok: true }
  },
  allDocs: () => {
    hostCalls.allDocs += 1
    return [...hostStore.values()].map(clone)
  },
  replicateStateFromCloud: () => 0,
}

global.window = {
  utools: {
    db: hostDb,
    getPath: () => HOME_DIR,
    getNativeId: () => 'host-native',
    shellOpenExternal() {},
    shellOpenPath() {},
    copyText() {},
    showNotification() {},
  },
}

const localDb = require('../public/preload/services/local-db')
const db = require('../public/preload/services/db')
const utoolsSync = require('../public/preload/services/utools-sync')
const { createRendererDb } = require('../public/preload/services/renderer-db')

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}
const throwsLocalUnavailable = (fn) => {
  try {
    fn()
    return false
  } catch (e) {
    return e && e.code === db.LOCAL_UNAVAILABLE_CODE
  }
}

const localDocIds = () => {
  try { return new Set(localDb.allDocs().map((d) => d._id)) }
  catch { return new Set() }
}
const resetHostCalls = () => {
  for (const key of Object.keys(hostCalls)) hostCalls[key] = 0
}

// ==================== 1. 本地库正常：本地专属文档不写宿主 ====================
console.log('1. 正常本地模式')
globalThis.__AGENTDECK_USE_LOCAL_DB__ = true
const SUB_ID = `agentdeck_subscriptions_${localDb.getNativeId()}`
const DSH_CACHE_ID = `agentdeck_dsh_usage_cache_${localDb.getNativeId()}`
const AGENT_USAGE_ID = `agentdeck_agent_usage_claude_${localDb.getNativeId()}`

db.put({ _id: SUB_ID, items: [{ id: 's1', credential: 'v3:test' }], dismissed: [] })
db.put({ _id: DSH_CACHE_ID, signature: '1:2:3', stats: { summary: {} } })
db.put({ _id: AGENT_USAGE_ID, agent: 'claude', days: { '2026-01-01': { tokens: 10 } } })
ok(localDocIds().has(SUB_ID), '订阅文档写入本地库')
ok(localDocIds().has(DSH_CACHE_ID), 'DSH 缓存写入本地库')
ok(localDocIds().has(AGENT_USAGE_ID), '用量统计写入本地库')
ok(hostCalls.put === 0, '本地专属文档写入不触碰 uTools DB')

db.put({ _id: 'agentdeck_common_providers', data: { providers: [] }, updatedAt: 1 })
resetHostCalls()
utoolsSync.syncNow()
ok(hostStore.has('agentdeck_common_providers'), '同步白名单文档镜像到 uTools DB')
ok(hostStore.has('agentdeck_sync_manifest'), '同步清单写入 uTools DB')
ok(!hostStore.has(SUB_ID), '订阅凭证不进入 uTools DB')
ok(!hostStore.has(DSH_CACHE_ID), 'DSH 缓存不进入 uTools DB')
ok(!hostStore.has(AGENT_USAGE_ID), '用量统计不进入 uTools DB')

// ==================== 2. 本地库不可用：拒绝写入同步库 ====================
console.log('2. 本地库不可用回退态')
globalThis.__AGENTDECK_USE_LOCAL_DB__ = false
// 模拟旧版本遗留在宿主同步库里的本地专属文档
hostStore.set(`agentdeck_subscriptions_${localDb.getNativeId()}`, {
  _id: SUB_ID, items: [{ id: 'stale', credential: 'v3:stale' }], dismissed: [], _rev: '1-host',
})
resetHostCalls()

ok(db.get(SUB_ID) === null, '回退态下本地专属文档读取视为不存在')
const all = db.allDocs()
ok(all.every((doc) => db.isSyncDoc(doc._id)), '回退态 allDocs 只暴露同步白名单文档')
ok(!all.some((doc) => doc._id === SUB_ID), '回退态 allDocs 不暴露宿主遗留订阅')
ok(throwsLocalUnavailable(() => db.put({ _id: SUB_ID, items: [] })), '回退态写订阅抛 local_db_unavailable')
ok(throwsLocalUnavailable(() => db.put({ _id: DSH_CACHE_ID, stats: {} })), '回退态写 DSH 缓存抛 local_db_unavailable')
ok(throwsLocalUnavailable(() => db.put({ _id: AGENT_USAGE_ID, days: {} })), '回退态写用量统计抛 local_db_unavailable')
ok(throwsLocalUnavailable(() => db.putForce({ _id: SUB_ID, items: [] })), '回退态 putForce 本地专属同样被拒')
ok(hostCalls.put === 0, '回退态下被拒写入没有触达宿主同步库')

const res = db.put({ _id: 'agentdeck_config_degraded', name: 'degraded', updatedAt: 2 })
ok(!!res && res.ok === true && hostStore.has('agentdeck_config_degraded'), '回退态仅同步白名单文档可写宿主库')

const renderer = createRendererDb(db.rendererBackend)
hostStore.set('agentdeck_locale_host-native', { _id: 'agentdeck_locale_host-native', locale: 'zh-CN', _rev: '1-host' })
ok(renderer.get('agentdeck_locale_host-native') === null, '渲染层后端不读回宿主遗留机器偏好')
ok(throwsLocalUnavailable(() => renderer.put({ _id: 'agentdeck_locale_host-native', locale: 'zh-CN' })),
  '渲染层后端拒绝把机器偏好写入同步库')
let rendererDenied = false
try { renderer.put({ _id: SUB_ID, items: [] }) } catch (e) { rendererDenied = true }
ok(rendererDenied, '渲染层白名单仍拒绝订阅文档')

// ==================== 3. 订阅：失败转成 local_unavailable ====================
console.log('3. 订阅保存受保护')
const subs = require('../public/preload/services/subscriptions')
resetHostCalls()
let consentErr = null
globalThis.__AGENTDECK_NATIVE_CONFIRM__ = () => true
const consentPromise = (async () => {
  try { await subs.requestSubscriptionConsent() } catch (e) { consentErr = e }
})()
let docErr = null
try { subs._internal.writeDoc([{ id: 'x', provider: 'open-design', cookie: 'v3:secret' }]) } catch (e) { docErr = e }
ok(docErr && docErr.code === 'local_unavailable', '订阅凭证保存失败返回 local_unavailable')
ok(!hostStore.has(`agentdeck_subscription_consent_host-native`), '授权状态不落宿主同步库')
ok(hostCalls.put === 0, '订阅保存失败时不写宿主同步库')

// ==================== 4. DSH 缓存 / 用量重放跳过同步库 ====================
console.log('4. 用量缓存与重放队列')
const savedLocalBefore = localDocIds()
const dshDir = path.join(HOME_DIR, 'sessions', 'proj', 'sess')
fs.mkdirSync(dshDir, { recursive: true })
fs.writeFileSync(
  path.join(dshDir, 'session.v4.jsonl'),
  JSON.stringify({
    type: 'session', id: 's-dsh', createdAt: Date.parse('2026-01-07T08:00:00Z'), cwd: '/tmp/proj',
  }) + '\n' +
  JSON.stringify({
    type: 'assistant/message', time: Date.parse('2026-01-07T08:01:00Z'),
    data: { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }, message: { source: { model: 'm1' } } },
  }) + '\n',
)
const dshUsage = require('../public/preload/services/dsh-usage')
const dshResult = dshUsage.readDshUsage(true)
ok(dshResult.summary.totalTokens === 10, '回退态下 DSH 统计仍可计算')
ok(!hostStore.has(`agentdeck_dsh_usage_cache_host-native`), '回退态下 DSH 缓存跳过写入，不落宿主库')
ok(!hostStore.has(`agentdeck_agent_usage_dsh_host-native`), '回退态下 DSH 用量落库跳过，不落宿主库')

// 构造一条最简 Claude 会话，让 usage worker 产生写队列并在主线程重放
const claudeDir = path.join(HOME_DIR, '.claude', 'projects', '-tmp-proj')
fs.mkdirSync(claudeDir, { recursive: true })
fs.writeFileSync(
  path.join(claudeDir, 'conv.jsonl'),
  JSON.stringify({
    type: 'assistant', sessionId: 's1', timestamp: new Date().toISOString(),
    message: { model: 'claude-test', usage: { input_tokens: 100, output_tokens: 20 } },
  }) + '\n',
)
const usageAsync = require('../public/preload/services/usage-async')

;(async () => {
  await consentPromise
  ok(consentErr && consentErr.code === 'local_unavailable', '授权状态保存失败返回 local_unavailable 供 UI 提示')
  const hostKeysBeforeWorker = new Set(hostStore.keys())
  const hostPutsBeforeWorker = hostCalls.put
  await usageAsync.readClaudeUsageAsync()
  ok(!hostStore.has('agentdeck_agent_usage_claude_host-native'), 'worker 重放不把 Claude 用量写入宿主库')
  ok(!hostStore.has('agentdeck_heatmap_host-native'), 'worker 重放不把热力图写入宿主库')
  ok(!hostStore.has('agentdeck_usage_cache_host-native'), 'worker 重放不把 usage 缓存写入宿主库')
  const savedLocalAfter = localDocIds()
  ok(
    [...savedLocalAfter].every((id) => savedLocalBefore.has(id)),
    '回退态下重放队列没有新增本地库文档',
  )
  const addedHostKeys = [...hostStore.keys()].filter((id) => !hostKeysBeforeWorker.has(id))
  ok(addedHostKeys.every((id) => db.isSyncDoc(id)), `worker 重放没有新增宿主同步库文档（新增=${JSON.stringify(addedHostKeys)}）`)
  ok(hostCalls.put === hostPutsBeforeWorker, 'worker 重放没有写宿主同步库')
  ok(hostStore.has(SUB_ID), '测试预置的遗留订阅未被自动改写')

  fs.rmSync(HOME_DIR, { recursive: true, force: true })
  fs.rmSync(DATA_DIR, { recursive: true, force: true })
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
