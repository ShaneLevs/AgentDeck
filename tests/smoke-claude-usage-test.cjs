// Claude Code 用量统计冒烟测试（临时 HOME，绝不碰真实 ~/.claude）
// 锁定：同一次响应按内容块拆成多行 JSONL（thinking / tool_use / text）时共享
// message.id 和同一份 usage，必须按消息去重，否则用量会被重复计 2~4 倍。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-claude-usage-'))
process.env.HOME = tmp
process.env.USERPROFILE = tmp

// 内存 DB：只实现统计路径用到的 get / put / allDocs
const dbDocs = new Map()
global.window = {
  utools: {
    getPath: () => tmp,
    getNativeId: () => 'test',
    shellOpenPath() {},
    db: {
      get: (id) => dbDocs.get(id) || null,
      put: (doc) => { dbDocs.set(doc._id, { ...doc }); return { ok: true, id: doc._id } },
      allDocs: () => ({ docs: [...dbDocs.values()] }),
    },
  },
}

// i18n stub：本测试只关心逻辑，不校验文案
require.cache[require.resolve('../public/preload/services/i18n.js')] = {
  id: 'i18n-stub', filename: 'i18n-stub', loaded: true,
  exports: { t: (k, p) => `${k}${p ? ' ' + JSON.stringify(p) : ''}` },
}

const claudeUsage = require('../public/preload/services/claude-usage.js')

const PROJECTS = path.join(tmp, '.claude', 'projects')
const projectDir = path.join(PROJECTS, '-Users-me-proj')
fs.mkdirSync(projectDir, { recursive: true })

const now = new Date()
const ts = now.toISOString()
const localKey = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const todayKey = localKey(now)

const usageObj = (input, output, cacheRead = 0, cacheCreation = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheCreation,
})

const lines = [
  JSON.stringify({ type: 'user', cwd: '/Users/me/proj', sessionId: 's1', timestamp: ts }),
  // 同一条响应被拆成 3 行（thinking / tool_use / text），重复带同一份 usage
  ...['thinking', 'tool_use', 'text'].map((blockType, i) =>
    JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      timestamp: ts,
      apiBlockIndex: i,
      message: {
        id: 'msg_dup_1',
        model: 'claude-sonnet-4-6',
        usage: usageObj(1000, 100, 5000, 200),
        content: [{ type: blockType }],
      },
    }),
  ),
  // 第二条响应：2 行内容块
  ...['thinking', 'text'].map((blockType, i) =>
    JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      timestamp: ts,
      apiBlockIndex: i,
      message: {
        id: 'msg_dup_2',
        model: 'claude-sonnet-4-6',
        usage: usageObj(300, 50, 0, 0),
        content: [{ type: blockType }],
      },
    }),
  ),
  // 缺失 message.id 时按 requestId 去重
  JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    timestamp: ts,
    requestId: 'req_fallback',
    message: {
      model: 'deepseek-flash',
      usage: usageObj(40, 10, 0, 0),
      content: [{ type: 'thinking' }],
    },
  }),
  JSON.stringify({
    type: 'assistant',
    sessionId: 's1',
    timestamp: ts,
    requestId: 'req_fallback',
    message: {
      model: 'deepseek-flash',
      usage: usageObj(40, 10, 0, 0),
      content: [{ type: 'text' }],
    },
  }),
]

// 跨文件重复的同一条消息也不应重复计入
const secondFile = [
  JSON.stringify({ type: 'user', cwd: '/Users/me/proj', sessionId: 's2', timestamp: ts }),
  JSON.stringify({
    type: 'assistant',
    sessionId: 's2',
    timestamp: ts,
    message: {
      id: 'msg_dup_1',
      model: 'claude-sonnet-4-6',
      usage: usageObj(1000, 100, 5000, 200),
      content: [{ type: 'text' }],
    },
  }),
]

fs.writeFileSync(path.join(projectDir, 's1.jsonl'), lines.join('\n') + '\n', 'utf-8')
fs.writeFileSync(path.join(projectDir, 's2.jsonl'), secondFile.join('\n') + '\n', 'utf-8')

const results = []
const check = (name, fn) => {
  try { fn(); results.push(['PASS', name]) }
  catch (e) { results.push(['FAIL', name + ' — ' + e.message]) }
}

let stats
check('读取 Claude 用量', () => {
  stats = claudeUsage.readClaudeUsage(true)
  assert.ok(stats, 'readClaudeUsage 返回结果')
})

check('同一 message.id 的多内容块只计一次', () => {
  // 唯一消息：msg_dup_1(1000+100+5000+200=6300) + msg_dup_2(300+50=350) + req_fallback(40+10=50) = 6700
  assert.strictEqual(stats.summary.totalTokens, 6700, `got=${stats.summary.totalTokens}`)
  assert.strictEqual(stats.summary.outputTokens, 160, `got=${stats.summary.outputTokens}`)
  assert.strictEqual(stats.summary.inputTokens, 6540, `got=${stats.summary.inputTokens}`)
})

check('modelStats 按去重后的消息累计', () => {
  const sonnet = stats.modelStats.find((m) => m.name === 'claude-sonnet-4-6')
  const deepseek = stats.modelStats.find((m) => m.name === 'deepseek-flash')
  assert.ok(sonnet && deepseek, '两个模型都在')
  assert.strictEqual(sonnet.tokens, 6650)
  assert.strictEqual(deepseek.tokens, 50)
})

check('今日贡献与落库文档均为去重后的值', () => {
  const today = stats.contributions.find((d) => d.date === todayKey)
  assert.ok(today, `存在 ${todayKey}`)
  assert.strictEqual(today.tokens, 6700)
  const doc = dbDocs.get('agentdeck_agent_usage_claude_test')
  assert.ok(doc, '已落库')
  assert.strictEqual(doc.days[todayKey].tokens, 6700)
})

for (const [status, name] of results) console.log(`  ${status === 'PASS' ? '✓' : '✗'} ${name}`)
const failed = results.filter(([s]) => s === 'FAIL').length
console.log(`\n${results.length - failed} passed, ${failed} failed`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
