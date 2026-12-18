// opencode.js readOpencodeUsage 冒烟测试：node tests/smoke-opencode-usage-test.cjs（仓库根目录运行）
// 用临时 HOME 伪造 ~/.local/share/opencode/opencode.db，覆盖新版 session_v2 + session_message
// schema（会话 model 为空、逐条 assistant 消息带 model/tokens）与旧版 session 表 schema。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { DatabaseSync } = require('node:sqlite')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-usage-test-'))
const dataDir = path.join(tmp, '.local', 'share', 'opencode')
fs.mkdirSync(dataDir, { recursive: true })
const dbPath = path.join(dataDir, 'opencode.db')

// 最小 uTools 环境（db 用内存 Map 模拟，便于验证落库 / 旧 unknown 清理）
const savedDocs = new Map()
global.window = {
  utools: {
    getPath: () => tmp,
    getNativeId: () => 'test-native',
    shellOpenPath() {},
    db: {
      get: (id) => savedDocs.get(id) || null,
      put: (doc) => { savedDocs.set(doc._id, { ...doc }); return { ok: true } },
    },
  },
}

const buildNewSchemaDb = () => {
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE session_v2 (
      id text primary key, project_id text not null, slug text not null,
      directory text not null, title text, version text not null,
      tokens_input integer default 0 not null, tokens_output integer default 0 not null,
      tokens_reasoning integer default 0 not null, tokens_cache_read integer default 0 not null,
      tokens_cache_write integer default 0 not null, model text,
      time_created integer not null, time_updated integer not null);
    CREATE TABLE session_message (
      id text primary key, session_id text not null, type text not null,
      seq integer not null, time_created integer not null, time_updated integer not null,
      data text not null);
  `)
  return db
}

const DAY1 = Date.now() - 2 * 86400000
const DAY2 = Date.now() - 86400000

const db = buildNewSchemaDb()
db.prepare(`INSERT INTO session_v2
  (id, project_id, slug, directory, title, version, model, time_created, time_updated)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  .run('ses-new', 'proj-1', 'slug', '/tmp/proj-a', '新会话', '1.3', '', DAY1, DAY2)
const insMsg = db.prepare(`INSERT INTO session_message
  (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)`)
insMsg.run('msg-1', 'ses-new', 'assistant', 1, DAY1, DAY1, JSON.stringify({
  time: { created: DAY1 },
  model: { id: 'deepseek-flash', providerID: 'router' },
  tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 50 } },
}))
insMsg.run('msg-2', 'ses-new', 'user', 2, DAY1 + 1000, DAY1 + 1000, JSON.stringify({
  time: { created: DAY1 + 1000 }, text: 'hello', files: [],
}))
insMsg.run('msg-3', 'ses-new', 'assistant', 3, DAY2, DAY2, JSON.stringify({
  time: { created: DAY2 },
  model: { id: 'deepseek-flash', providerID: 'router' },
  tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
}))
// 没有 tokens 的 assistant 消息（占位/中断）必须被跳过
insMsg.run('msg-4', 'ses-new', 'assistant', 4, DAY2 + 1000, DAY2 + 1000, JSON.stringify({
  time: { created: DAY2 + 1000 }, model: { id: 'deepseek-flash', providerID: 'router' },
}))
db.close()

const opencode = require('../public/preload/services/opencode')
const usage = require('../public/preload/services/usage')
const DOC_ID = 'agentdeck_agent_usage_opencode_test-native'
const dayKey1 = usage.localDayKey(new Date(DAY1).toISOString())
const dayKey2 = usage.localDayKey(new Date(DAY2).toISOString())

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), `${name}（got=${JSON.stringify(a)} want=${JSON.stringify(b)}）`)

// ==================== 新版 schema ====================
console.log('1. session_v2 + session_message（model 在消息 data 里）')
let stats = opencode.readOpencodeUsage()
eq(stats.modelStats.map((m) => m.name), ['deepseek-flash'], '模型名取 assistant 消息的 model.id，不出现 unknown')
eq(stats.modelStats[0].tokens, 1085, '模型 tokens = 100+20+5+900+50 + 7+3')
eq(stats.summary.totalTokens, 1085, 'summary.totalTokens 汇总两条 assistant 消息')
eq(stats.summary.outputTokens, 23, 'summary.outputTokens = 20 + 3')
eq(stats.summary.messageCount, 2, '无 tokens 的 assistant 消息被跳过')
eq(stats.recentSessions[0].model, 'deepseek-flash', '会话列表的模型回填为消息模型')
const day1 = stats.contributions.find((d) => d.date === dayKey1)
const day2 = stats.contributions.find((d) => d.date === dayKey2)
ok(!!day1 && day1.tokens === 1075, `第一天按消息时间入账（got=${day1 && day1.tokens}）`)
ok(!!day2 && day2.tokens === 10, `第二天按消息时间入账（got=${day2 && day2.tokens}）`)
eq(day1.models['deepseek-flash'], { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheCreationTokens: 50 }, '日期-模型维度保留未缓存输入与缓存明细')

// ==================== 落库时清掉旧版误记的 unknown ====================
console.log('2. 旧 unknown 历史清理')
savedDocs.set(DOC_ID, {
  _id: DOC_ID,
  days: {
    [dayKey1]: {
      tokens: 2000, inputTokens: 1980, outputTokens: 20,
      models: {
        unknown: { inputTokens: 900, outputTokens: 10, cacheReadTokens: 900, cacheCreationTokens: 0 },
        'deepseek-flash': { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheCreationTokens: 0 },
      },
    },
  },
})
opencode.readOpencodeUsage()
let doc = savedDocs.get(DOC_ID)
ok(!doc.days[dayKey1].models.unknown, '同一天已有真实模型时删除旧的 unknown 条目')
eq(doc.days[dayKey1].models['deepseek-flash'], { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheCreationTokens: 50 }, '真实模型数据按较大值合并')
eq(doc.days[dayKey1].tokens, 2000, '日总量保留历史较大值')

// ==================== 旧版 schema 兼容 ====================
console.log('3. 旧版 session 表 schema')
fs.rmSync(dbPath)
const oldDb = new DatabaseSync(dbPath)
oldDb.exec(`
  CREATE TABLE session (
    id text primary key, title text, directory text, model text,
    tokens_input integer default 0, tokens_output integer default 0,
    tokens_reasoning integer default 0, tokens_cache_read integer default 0,
    tokens_cache_write integer default 0, time_created integer not null, time_updated integer);
`)
oldDb.prepare(`INSERT INTO session
  (id, title, directory, model, tokens_input, tokens_output, time_created)
  VALUES (?, ?, ?, ?, ?, ?, ?)`)
  .run('ses-old', '旧会话', '/tmp/proj-old', JSON.stringify({ id: 'legacy-model', providerID: 'router' }), 30, 5, DAY1)
oldDb.close()
stats = opencode.readOpencodeUsage()
eq(stats.modelStats.map((m) => m.name), ['legacy-model'], '旧版会话 model JSON 仍能解析')

// ==================== 旧版 SQLite：session token 为 0 + part 表回退 ====================
console.log('4. 旧版 session 表 token 为 0 → part 表回退')
fs.rmSync(dbPath)
const partDb = new DatabaseSync(dbPath)
partDb.exec(`
  CREATE TABLE session (
    id text primary key, title text, directory text, model text,
    tokens_input integer default 0, tokens_output integer default 0,
    tokens_reasoning integer default 0, tokens_cache_read integer default 0,
    tokens_cache_write integer default 0, time_created integer not null, time_updated integer);
  CREATE TABLE part (id text primary key, session_id text, data text);
`)
partDb.prepare(`INSERT INTO session (id, title, directory, model, time_created) VALUES (?, ?, ?, ?, ?)`)
  .run('ses-part', 'part 会话', '/tmp/proj-part', JSON.stringify({ id: 'legacy-part-model' }), DAY1)
partDb.prepare(`INSERT INTO part (id, session_id, data) VALUES (?, ?, ?)`)
  .run('part-1', 'ses-part', JSON.stringify({
    type: 'step-finish', tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 20, write: 0 } },
  }))
partDb.close()
stats = opencode.readOpencodeUsage()
eq(stats.modelStats.map((m) => m.name), ['legacy-part-model'], 'part 表回退时保留会话模型名')
eq(stats.modelStats[0].tokens, 35, 'part 表回退累计 tokens = 10 + 5 + 20')

// ==================== 旧版 JSON storage（无 SQLite） ====================
console.log('5. 旧版 JSON storage（session / part 文件）')
fs.rmSync(dbPath)
const storageDir = path.join(dataDir, 'storage')
const sessionDir = path.join(storageDir, 'session')
const partDir = path.join(storageDir, 'part')
fs.mkdirSync(sessionDir, { recursive: true })
fs.mkdirSync(partDir, { recursive: true })
const nowIso = new Date().toISOString()
fs.writeFileSync(path.join(sessionDir, 'ses-json.json'), JSON.stringify({
  id: 'ses-json', title: 'JSON 会话', cwd: '/tmp/proj-json', createdAt: nowIso,
}))
fs.writeFileSync(path.join(partDir, 'ses-json-part-1.json'), JSON.stringify({
  role: 'assistant', model: 'old-json-model',
  usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1 },
  createdAt: nowIso,
}))
stats = opencode.readOpencodeUsage()
eq(stats.modelStats.map((m) => m.name), ['old-json-model'], 'JSON storage 回退读取模型名')
eq(stats.modelStats[0].tokens, 7, 'JSON storage 回退累计 tokens = 4 + 2 + 1')

console.log(`\n通过 ${passed}/${passed + failed}`)
if (failed) process.exit(1)
