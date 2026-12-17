// 文档文件名与 _id 一致性冒烟测试：node tests/smoke-doc-filename-test.cjs
//
// 3.0.0 的迁移必须把「目录 + 文档 ID + 文件名」三者一起搬：
// 只改 JSON 里的 _id、把旧前缀的 *.json 留在磁盘上，allDocs() 会按文件枚举，
// 把旧文件当成第二份文档读回来（或让旧 ID 从 allDocs 里"复活"）。
//
// 覆盖：
//   1. _id 改名后文件也搬到 agentdeck_*-<sha1(新ID)前12位>.json，旧文件消失
//   2. 历史遗留的「文件名与 _id 不匹配」文件被归一到规范名（幂等）
//   3. remove() 能删掉名字不规范的历史文件，不让它从 allDocs 里复活
//   4. 目标 ID 已存在时保留目标、删掉旧 ID 的文档与文件
//   5. 无旧前缀的文档（extra_field_keys）文件名保持不变
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const nodeCrypto = require('node:crypto')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-docname-data-'))
process.env.AGENTDECK_DATA_DIR = DATA

const ROOT = path.resolve(__dirname, '..')
const legacy = require(path.join(ROOT, 'public/preload/services/legacy.js'))
const OLD = legacy.CCCONFIG_DOC_ID_PREFIX

// 最小 uTools 环境（宿主 DB 直接空着：本用例只关心本地库里的文件）
const hostStore = new Map()
global.window = {
  utools: {
    getPath: () => DATA,
    getNativeId: () => 'doc-filename-test-host',
    shellOpenPath() {},
    shellOpenExternal() {},
    copyText() {},
    showOpenDialog: () => null,
    setFeature() {},
    removeFeature() {},
    getFeatures: () => [],
    onPluginEnter() {},
    onPluginOut() {},
    db: {
      get: (id) => hostStore.get(id) || null,
      put: (d) => { hostStore.set(d._id, d); return { ok: true } },
      remove: (id) => { hostStore.delete(id); return { ok: true } },
      allDocs: () => [...hostStore.values()],
    },
  },
}

const localDb = require(path.join(ROOT, 'public/preload/services/local-db.js'))
// 与 services.js 一致：标记走本机库，db-migrate 才会读到 ~/.agentdeck/db 而不是宿主 DB
globalThis.__AGENTDECK_USE_LOCAL_DB__ = true
const dbMigrate = require(path.join(ROOT, 'public/preload/services/db-migrate.js'))

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}

const DB_DIR = localDb.dbDir()
const cleanDbDir = () => {
  fs.rmSync(DB_DIR, { recursive: true, force: true })
  fs.mkdirSync(DB_DIR, { recursive: true, mode: 0o700 })
}
const filesIn = () => fs.readdirSync(DB_DIR).filter((f) => f.endsWith('.json')).sort()

/** 与 local-db.js 相同的命名规则（测试里独立实现一遍，避免用被测代码自证）。 */
const canonicalName = (id) => {
  const hash = nodeCrypto.createHash('sha1').update(String(id), 'utf8').digest('hex').slice(0, 12)
  const slug = String(id).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'doc'
  return `${slug}-${hash}.json`
}

/** 直接以某个文件名写一份文档（模拟历史遗留 / 手工备份的不规范文件名）。 */
const writeRaw = (name, doc) => {
  fs.writeFileSync(path.join(DB_DIR, name), JSON.stringify(doc), { mode: 0o600 })
}

const freshMigrate = () => {
  delete require.cache[require.resolve(path.join(ROOT, 'public/preload/services/db-migrate.js'))]
  return require(path.join(ROOT, 'public/preload/services/db-migrate.js'))
}

cleanDbDir()

// ==================== 1. 改名后文件名跟着搬 ====================
{
  cleanDbDir()
  localDb.putForce({ _id: OLD + 'common_providers', providers: [{ name: 'P1' }] })
  localDb.putForce({ _id: OLD + 'runtime_id', value: 'f'.repeat(32) })
  localDb.putForce({ _id: 'extra_field_keys', keys: ['FOO'] })

  const beforeFiles = filesIn()
  ok(beforeFiles.some((f) => f.startsWith(OLD)), `迁移前磁盘上有旧前缀文件名：${JSON.stringify(beforeFiles)}`)
  ok(beforeFiles.includes(canonicalName('extra_field_keys')), '无前缀文档文件名本来就规范')

  freshMigrate().migrateLegacyData()
  localDb.repairDocFileNames()

  const afterFiles = filesIn()
  ok(!afterFiles.some((f) => f.startsWith(OLD)), `迁移后没有旧前缀文件名：${JSON.stringify(afterFiles)}`)
  for (const id of [OLD + 'common_providers', OLD + 'runtime_id']) {
    const nextId = 'agentdeck_' + id.slice(OLD.length)
    ok(afterFiles.includes(canonicalName(nextId)), `文件按新 ID 命名：${canonicalName(nextId)}`)
  }
  ok(afterFiles.includes(canonicalName('extra_field_keys')), '无前缀文档文件名保持不变')
  // 可移植文档写入会自动维护同步清单（agentdeck_sync_manifest），文件数 = 业务文档 + 清单
  ok(afterFiles.includes(canonicalName('agentdeck_sync_manifest')), '可移植写入自动生成同步清单文件')
  ok(afterFiles.length === 4, `文件数量与文档数一致（含同步清单，got=${afterFiles.length}）`)

  // 每份文件的 _id 与文件名都自洽
  const mismatched = afterFiles.filter((f) => {
    const doc = JSON.parse(fs.readFileSync(path.join(DB_DIR, f), 'utf8'))
    return canonicalName(doc._id) !== f
  })
  ok(mismatched.length === 0, `每份文件名都等于 canonical(name)：不匹配 ${JSON.stringify(mismatched)}`)
  ok(
    localDb.allDocs().filter((d) => d._id !== 'agentdeck_sync_manifest').length === 3,
    'allDocs 看到 3 份业务文档（旧文件不会复活；另有同步清单）',
  )
  ok(!localDb.allDocs().some((d) => String(d._id).startsWith(OLD)), 'allDocs 里没有旧前缀文档')
}

// ==================== 2. 历史遗留的不规范文件名被归一 ====================
{
  cleanDbDir()
  // 内容里的 _id 是规范名，但文件名是早前按别的规则算出来的
  writeRaw('custom-legacy-name.json', { _id: 'agentdeck_locale_deadbeef', locale: 'en-US' })
  writeRaw(canonicalName('agentdeck_runtime_id'), { _id: 'agentdeck_runtime_id', value: 'a'.repeat(32) })
  const before = filesIn()
  ok(before.includes('custom-legacy-name.json'), '先造一个文件名不规范的历史文件')

  const first = localDb.repairDocFileNames()
  const after = filesIn()
  ok(first.renamed === 1, `第一次归一重命名 1 个（got=${first.renamed}）`)
  ok(after.includes(canonicalName('agentdeck_locale_deadbeef')), '历史文件被搬到规范名')
  ok(!after.includes('custom-legacy-name.json'), '旧文件名已删除')
  ok(after.length === 2, `文件数不变（got=${after.length}）`)

  // 幂等
  const second = localDb.repairDocFileNames()
  ok(second.renamed === 0 && second.removed === 0, '第二次归一无改动（幂等）')
  ok(JSON.stringify(filesIn()) === JSON.stringify(after), '第二次归一无新文件、无改名')
}

// ==================== 3. remove 能删掉名字不规范的历史文件 ====================
{
  cleanDbDir()
  writeRaw('oddly-named.json', { _id: 'agentdeck_visible_agents', agents: ['claude'] })
  ok(localDb.allDocs().some((d) => d._id === 'agentdeck_visible_agents'), '先确认 allDocs 能读到它')
  // 刻意不先跑 repairDocFileNames：remove 自己也要能找到并删掉不规范文件
  delete require.cache[require.resolve(path.join(ROOT, 'public/preload/services/local-db.js'))]
  delete require.cache[require.resolve(path.join(ROOT, 'public/preload/services/db.js'))]
  const localDb2 = require(path.join(ROOT, 'public/preload/services/local-db.js'))
  const res = localDb2.remove('agentdeck_visible_agents')
  ok(res.ok === true, `remove 成功（got=${JSON.stringify(res)}）`)
  ok(!filesIn().includes('oddly-named.json'), '不规范文件名被删掉')
  ok(!localDb2.allDocs().some((d) => d._id === 'agentdeck_visible_agents'), 'allDocs 里不再复活')
}

// ==================== 4. 目标 ID 已存在：保留目标，删掉旧档与旧文件 ====================
{
  cleanDbDir()
  writeRaw(canonicalName('agentdeck_common_mcp'), {
    _id: 'agentdeck_common_mcp', mcpServers: { fresh: {} },
  })
  writeRaw(canonicalName(OLD + 'common_mcp'), {
    _id: OLD + 'common_mcp', mcpServers: { old: {} },
  })
  freshMigrate().migrateLegacyData()
  localDb.repairDocFileNames()
  const docs = localDb.allDocs()
  const target = docs.find((d) => d._id === 'agentdeck_common_mcp')
  ok(target?.mcpServers?.fresh && !target?.mcpServers?.old, '保留目标文档、不被旧档覆盖')
  ok(!docs.some((d) => String(d._id).startsWith(OLD)), '旧档已删除')
  ok(!filesIn().some((f) => f.startsWith(OLD)), '旧文件名也删掉了')
  ok(filesIn().includes(canonicalName('agentdeck_common_mcp')), '目标文件仍在规范名下')
}

// ==================== 5. 连续两次迁移：文件树稳定 ====================
{
  cleanDbDir()
  localDb.putForce({ _id: OLD + 'group_order', order: ['a'] })
  freshMigrate().migrateLegacyData()
  localDb.repairDocFileNames()
  const tree1 = filesIn().map((f) => [f, fs.readFileSync(path.join(DB_DIR, f), 'utf8')])
  freshMigrate().migrateLegacyData()
  localDb.repairDocFileNames()
  const tree2 = filesIn().map((f) => [f, fs.readFileSync(path.join(DB_DIR, f), 'utf8')])
  ok(JSON.stringify(tree1) === JSON.stringify(tree2), '第二次迁移：文件名与内容都不变')
}

fs.rmSync(DATA, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
