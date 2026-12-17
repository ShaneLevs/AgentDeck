// local-db 同步清单协议冒烟测试：node tests/smoke-local-sync-manifest-test.cjs（仓库根目录运行）
// 验证共享写入层自动维护 `agentdeck_sync_manifest`：
//   1. 可移植文档写入/删除自动推进清单；entries 从磁盘实际重算
//   2. 版本单调递增（同毫秒连续写）；机器档/清单自身/静默模式不推进
//   3. 写入失败不推进；共享锁陈旧清理与超时回退
//   4. 渲染层白名单不可读写清单与记账文档
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-local-manifest-'))
process.env.AGENTDECK_DATA_DIR = DATA_DIR
delete process.env.AGENTDECK_LOCALE

const localDb = require('../public/preload/services/local-db')
const { mirrorHash } = require('../public/preload/services/portable-sanitize')
const { buildEntriesFromDocs } = require('../public/preload/services/sync-manifest')
const {
  isPortableDoc,
  isBookkeepingDoc,
  SYNC_MANIFEST_ID,
  SYNC_KEY_ID,
  LEGACY_SYNC_STATE_ID,
} = require('../public/preload/services/portable-docs')
const { createRendererDb, isAllowedDocId } = require('../public/preload/services/renderer-db')

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), `${name}（got=${JSON.stringify(a)} want=${JSON.stringify(b)}）`)

const SHARED_ID = localDb.getNativeId()
const manifest = () => localDb.readSyncManifest()

// ==================== 1. 首次写入自动创建/推进清单 ====================
const docA = { _id: 'agentdeck_config_a', name: 'a', key: 'v3:secret-a', updatedAt: 100 }
localDb.putForce(docA)
const m1 = manifest()
ok(!!m1, '可移植文档写入后自动生成清单')
eq(m1.schema, 2, '清单 schema 固定为 2')
eq(m1.version.device, SHARED_ID, '清单 version.device 使用共享 nativeId')
ok(m1.entries['agentdeck_config_a'] === mirrorHash(docA), 'entries 哈希等于镜像形态 sha1')
ok(m1.version.ts > 0 && m1.updatedAt === m1.version.ts, '清单带单调版本时间戳')
ok(!('agentdeck_sync_manifest' in m1.entries), '清单自身不进入 entries')

// 同毫秒连续写入：版本仍严格递增，entries 哈希跟随变化
let prevTs = m1.version.ts
for (let i = 0; i < 5; i++) {
  const cur = localDb.get('agentdeck_config_a')
  const next = { ...cur, name: `a-${i}` }
  const res = localDb.put(next)
  ok(!!res.ok, `连续写入 #${i} 成功`)
  const m = manifest()
  ok(m.version.ts > prevTs, `连续写入 #${i} 版本严格递增（${m.version.ts} > ${prevTs}）`)
  ok(m.entries['agentdeck_config_a'] === mirrorHash(next), `连续写入 #${i} entries 哈希更新`)
  prevTs = m.version.ts
}

// ==================== 2. 删除体现为 entries 缺项 ====================
ok(!!localDb.remove('agentdeck_config_a').ok, '删除可移植文档成功')
const m2 = manifest()
ok(!('agentdeck_config_a' in m2.entries), '删除后清单 entries 不再包含该文档')
ok(m2.version.ts > prevTs, '删除也推进清单版本')

// 删除不存在的文档不推进
const mBeforeMissing = JSON.stringify(manifest())
ok(!!localDb.remove('agentdeck_config_missing').error, '删除不存在文档返回错误')
eq(JSON.stringify(manifest()), mBeforeMissing, '删除不存在文档不推进清单')

// ==================== 3. 机器档 / 记账文档不推进 ====================
const machineId = `agentdeck_agent_usage_claude_${SHARED_ID}`
const entriesBeforeMachine = JSON.stringify(manifest().entries)
const tsBeforeMachine = manifest().version.ts
localDb.putForce({ _id: machineId, agent: 'claude', days: {}, updatedAt: 300 })
localDb.putForce({ _id: machineId, agent: 'claude', days: { '2026-01-01': { tokens: 1 } }, updatedAt: 301 })
ok(manifest().version.ts === tsBeforeMachine, '机器档写入不推进清单版本')
eq(JSON.stringify(manifest().entries), entriesBeforeMachine, '机器档不进入清单 entries')
ok(!isPortableDoc(SYNC_MANIFEST_ID) && !isPortableDoc(LEGACY_SYNC_STATE_ID), '清单与旧同步状态不算业务可移植文档')
ok(isBookkeepingDoc(SYNC_MANIFEST_ID) && isBookkeepingDoc(LEGACY_SYNC_STATE_ID), '清单与旧同步状态属于记账文档')
ok(isBookkeepingDoc(SYNC_KEY_ID) && !isPortableDoc(SYNC_KEY_ID), '同步密钥文档属于记账文档，不进入业务快照')
ok(isBookkeepingDoc('agentdeck_utools_import_v1'), '旧导入标记属于记账文档')

// ==================== 4. 静默应用模式：不推进版本、不触发写钩子 ====================
let hookCalls = []
localDb.setWriteHook((op, value) => {
  hookCalls.push({ op, id: typeof value === 'string' ? value : value && value._id })
})
const beforeSilent = manifest()
localDb.withSyncApplying(() => {
  localDb.putForce({ _id: 'agentdeck_config_hidden', name: 'hidden', updatedAt: 400 })
})
const afterSilent = manifest()
ok(hookCalls.length === 0, '静默模式下写入不触发写钩子')
eq(afterSilent.version, beforeSilent.version, '静默模式下写入不推进清单版本')
eq(afterSilent.entries, beforeSilent.entries, '静默模式下写入不改清单 entries')

// 下一次正常可移植写入会从磁盘重算 entries，把静默写入的文档补进清单
localDb.putForce({ _id: 'agentdeck_config_visible', name: 'visible', updatedAt: 401 })
ok(hookCalls.some((c) => c.id === 'agentdeck_config_visible'), '正常写入触发写钩子')
const m3 = manifest()
ok('agentdeck_config_hidden' in m3.entries && 'agentdeck_config_visible' in m3.entries, 'entries 按磁盘实际可移植文档重算（含静默写入）')
ok(m3.version.ts > afterSilent.version.ts, '正常写入在静默版本基础上递增')
localDb.setWriteHook(null)

// ==================== 5. 外部直接落盘：entries 从磁盘重算 ====================
const external = { _id: 'agentdeck_config_external', name: 'external', updatedAt: 500 }
const externalFile = path.join(localDb.dbDir(), localDb.canonicalDocName(external._id))
fs.writeFileSync(externalFile, JSON.stringify({ ...external, _rev: '1-external' }), { encoding: 'utf8', mode: 0o600 })
localDb.putForce({ _id: 'agentdeck_config_trigger', name: 'trigger', updatedAt: 501 })
const m4 = manifest()
ok(
  m4.entries['agentdeck_config_external'] === mirrorHash(external),
  'entries 包含磁盘上外部写入的可移植文档（按实际扫描）',
)

// ==================== 6. 写入失败不推进 ====================
const curTrigger = localDb.get('agentdeck_config_trigger')
const beforeFail = JSON.stringify(manifest())
const missingRev = localDb.put({ _id: 'agentdeck_config_trigger', name: 'no-rev' })
ok(missingRev.error === true && missingRev.name === 'missing_rev', '更新已有文档缺 _rev 被拒绝')
const conflict = localDb.put({ ...curTrigger, _rev: '999-bad', name: 'bad-rev' })
ok(conflict.error === true && conflict.name === 'conflict', '_rev 冲突写入被拒绝')
eq(JSON.stringify(manifest()), beforeFail, '写入失败不推进清单')

// ==================== 7. 跨进程锁：陈旧清理 / 超时回退 ====================
const lockPath = localDb.syncLockPath()
ok(lockPath.endsWith(path.join('.agentdeck', 'sync.lock')) || lockPath.endsWith('sync.lock'), '锁路径位于数据目录 sync.lock')
const r1 = localDb.withSyncLock(() => 'locked')
ok(r1.acquired === true && r1.value === 'locked', 'withSyncLock 正常获取并执行回调')
ok(!fs.existsSync(lockPath), '释放后锁文件被删除')

fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: 0 }), { mode: 0o600 })
const old = new Date(Date.now() - 60 * 1000)
fs.utimesSync(lockPath, old, old)
const staleResult = localDb.withSyncLock(() => 'stale-recovered')
ok(staleResult.acquired === true && staleResult.value === 'stale-recovered', '陈旧锁被清理后重新获取')
ok(!fs.existsSync(lockPath), '陈旧锁释放后不残留')

fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }), { mode: 0o600 })
const busyResult = localDb.withSyncLock(() => 'fallback', { timeoutMs: 30 })
ok(busyResult.acquired === false && busyResult.value === 'fallback', '锁超时后 acquired=false 但仍执行回调（最终靠磁盘重算收敛）')
ok(fs.existsSync(lockPath), '未持锁的一方不删除别人的锁')
// 正常可移植写入会清理陈旧锁并推进清单
fs.utimesSync(lockPath, old, old)
localDb.putForce({ _id: 'agentdeck_config_stale_lock', name: 'stale-lock', updatedAt: 600 })
ok(!fs.existsSync(lockPath), '可移植写入推进清单时清理陈旧锁')
ok('agentdeck_config_stale_lock' in manifest().entries, '清理陈旧锁后清单正常推进')

// ==================== 8. 渲染层白名单不暴露清单/记账文档 ====================
ok(!isAllowedDocId(SYNC_MANIFEST_ID), '渲染层不允许访问同步清单')
ok(!isAllowedDocId(LEGACY_SYNC_STATE_ID), '渲染层不允许访问旧同步状态')
ok(!isAllowedDocId(SYNC_KEY_ID), '渲染层不允许访问同步密钥')
const rdb = createRendererDb(localDb.db)
const throws = (fn) => {
  try { fn(); return false } catch (e) { return true }
}
ok(throws(() => rdb.get(SYNC_MANIFEST_ID)), 'renderer get 清单被拒绝')
ok(throws(() => rdb.put({ _id: SYNC_MANIFEST_ID, schema: 2, version: { ts: 1, device: 'x' }, entries: {} })), 'renderer put 清单被拒绝')
ok(throws(() => rdb.remove(SYNC_MANIFEST_ID)), 'renderer remove 清单被拒绝')
rdb.allDocs()
ok(!rdb.allDocs().some((doc) => doc._id === SYNC_MANIFEST_ID), 'renderer allDocs 不返回清单')
ok(localDb.readSyncManifest() && localDb.readSyncManifest().schema === 2, '清单文档在本地库中仍完好')

fs.rmSync(DATA_DIR, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
