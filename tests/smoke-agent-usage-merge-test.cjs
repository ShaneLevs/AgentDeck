// 统计落库合并冒烟测试：node tests/smoke-agent-usage-merge-test.cjs（仓库根目录运行）
// 验证 agentdeck_agent_usage_<agent>_<nativeId> 的写入是「与已有文档按天 / 按模型合并」，
// 而不是整份覆盖：源日志被清理或 Agent 重装后，历史日期与模型不会消失。
// 合并规则：日期取并集；同一天同一模型取用量较大的一份；日级 tokens / input / output 取较大值。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert')

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-merge-home-'))
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-merge-data-'))
process.env.AGENTDECK_DATA_DIR = DATA
process.env.AGENTDECK_LOCALE = 'zh-CN'

// 内存版 utools.db（同 db.js mock 语义）：get 返回拷贝，put 存拷贝
const docs = new Map()
global.window = {
  location: { href: 'file:///plugin/index.html', origin: '' },
  utools: {
    getPath: () => HOME,
    getNativeId: () => 'merge-native',
    db: {
      get: (id) => (docs.has(id) ? JSON.parse(JSON.stringify(docs.get(id))) : null),
      put: (doc) => { docs.set(doc._id, JSON.parse(JSON.stringify(doc))); return { ok: true } },
      remove: () => ({ ok: true }),
      allDocs: () => Array.from(docs.values()).map((d) => JSON.parse(JSON.stringify(d))),
    },
    isWindows: () => false,
    isMacOS: () => true,
    isLinux: () => false,
  },
}

const usage = require('../public/preload/services/usage')

const results = []
const check = (name, fn) => {
  try {
    fn()
    results.push(['PASS', name])
  } catch (e) {
    results.push(['FAIL', `${name} — ${e.message}`])
  }
}

const DOC = (agent) => `agentdeck_agent_usage_${agent}_merge-native`
const docOf = (agent) => docs.get(DOC(agent))
const day = (tokens, models) => ({ date: '', tokens, inputTokens: tokens, outputTokens: 0, models })
const withDate = (date, tokens, models) => ({ ...day(tokens, models), date })
const model = (inputTokens, outputTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheCreationTokens: 0 })

const D1 = '2026-01-05'
const D2 = '2026-01-06'
const D3 = '2026-01-07'
const D4 = '2026-01-08'
const D5 = '2026-01-09'

// ==================== 首次落库 ====================
check('首次落库写入全部日期', () => {
  assert.strictEqual(usage.saveAgentUsage('claude', [
    withDate(D1, 1000, { 'model-a': model(900, 100) }),
    withDate(D2, 500, { 'model-b': model(400, 100) }),
  ]), true)
  const doc = docOf('claude')
  assert.strictEqual(doc.days[D1].tokens, 1000)
  assert.strictEqual(doc.days[D2].tokens, 500)
})

// ==================== 源日志缩水：旧日期不能被覆盖掉 ====================
check('重装后只剩新日志：历史日期保留，新日期追加', () => {
  usage.saveAgentUsage('claude', [withDate(D3, 300, { 'model-c': model(300) })])
  const doc = docOf('claude')
  assert.strictEqual(doc.days[D1].tokens, 1000, '历史 D1 不能被覆盖掉')
  assert.strictEqual(doc.days[D2].tokens, 500, '历史 D2 不能被覆盖掉')
  assert.strictEqual(doc.days[D3].tokens, 300, '新日期追加')
  assert.deepStrictEqual(Object.keys(doc.days).sort(), [D1, D2, D3])
})

// ==================== 同一天同一模型：取较大值 ====================
check('同一天同一模型取较大值，小的一份不覆盖', () => {
  usage.saveAgentUsage('claude', [withDate(D1, 120, { 'model-a': model(100, 20) })])
  const d = docOf('claude').days[D1]
  assert.strictEqual(d.tokens, 1000, '日级 tokens 取较大值')
  assert.deepStrictEqual(d.models['model-a'], model(900, 100), '模型条目取用量较大的一份')
})

check('同一天同一模型出现更大的数字时更新', () => {
  usage.saveAgentUsage('claude', [withDate(D1, 1500, { 'model-a': model(1400, 100) })])
  const d = docOf('claude').days[D1]
  assert.strictEqual(d.tokens, 1500)
  assert.deepStrictEqual(d.models['model-a'], model(1400, 100))
})

// ==================== 同一天不同模型：两份都保留 ====================
check('同一天新增模型与旧模型并存', () => {
  usage.saveAgentUsage('claude', [withDate(D4, 400, { 'model-d': model(400) })])
  usage.saveAgentUsage('claude', [withDate(D4, 300, { 'model-e': model(300) })])
  const d = docOf('claude').days[D4]
  assert.deepStrictEqual(Object.keys(d.models).sort(), ['model-d', 'model-e'], '两次的模型都保留')
  assert.strictEqual(d.tokens, 400, '日级 tokens 取较大值（不求和，避免日志还在时翻倍）')
})

// ==================== 全零结果跳过写入 ====================
check('全零 / 空结果不写库，已有文档原样保留', () => {
  const before = JSON.stringify(docOf('claude'))
  assert.strictEqual(usage.saveAgentUsage('claude', [withDate(D1, 0, {})]), false)
  assert.strictEqual(usage.saveAgentUsage('claude', usage.emptyContributions()), false)
  assert.strictEqual(JSON.stringify(docOf('claude')), before)
})

// ==================== 旧前缀模型键被裸键取代 ====================
check('旧版 provider 前缀模型键遇到同名裸键时以裸键为准（不重复计数）', () => {
  docs.set(DOC('zcode'), {
    _id: DOC('zcode'),
    agent: 'zcode',
    days: {
      [D5]: {
        tokens: 2000,
        inputTokens: 1900,
        outputTokens: 100,
        models: {
          'prov-a/model-x': model(500, 50),
          'prov-b/model-x': model(500, 50),
        },
      },
    },
    updatedAt: 1,
  })
  usage.saveAgentUsage('zcode', [withDate(D5, 2000, { 'model-x': model(1000, 100) })])
  const d = docOf('zcode').days[D5]
  assert.deepStrictEqual(Object.keys(d.models), ['model-x'], '旧前缀键不再保留')
  assert.deepStrictEqual(d.models['model-x'], model(1000, 100))
})

// ==================== 展示侧：重统计结果叠加落库历史 ====================
check('mergeAgentUsageContributions 叠加历史：日期并集 + 同模型取较大值', () => {
  usage.saveAgentUsage('codex', [
    withDate(D1, 1000, { 'model-a': model(900, 100) }),
    withDate(D3, 700, { 'model-c': model(600, 100) }),
  ])
  // 模拟重装后重新解析：只剩 D1 的少量数据 + 今天
  const fresh = usage.emptyContributions()
  const freshD1 = { ...withDate(D1, 120, { 'model-a': model(100, 20) }) }
  const merged = usage.mergeAgentUsageContributions('codex', [...fresh, freshD1])
  const byDate = new Map(merged.map((d) => [d.date, d]))
  assert.strictEqual(byDate.get(D1).tokens, 1000, '同一天取历史里更大的那份')
  assert.deepStrictEqual(byDate.get(D1).models['model-a'], model(900, 100))
  assert.strictEqual(byDate.get(D3).tokens, 700, '只在历史里出现的日期照样返回')
  assert.strictEqual(merged.length, usage.emptyContributions().length, '骨架日期不重复')
  const dates = merged.map((d) => d.date)
  assert.deepStrictEqual(dates, [...dates].sort(), '按日期升序')
})

check('mergeAgentUsageContributions 无历史时原样返回新数据', () => {
  const fresh = [withDate(D1, 42, { 'model-a': model(42) })]
  const merged = usage.mergeAgentUsageContributions('pi', fresh)
  assert.deepStrictEqual(merged, fresh)
})

// ==================== 通用统计读取合并后的文档 ====================
check('readAllAgentUsage 汇总包含各 agent 的完整历史', () => {
  const all = usage.readAllAgentUsage()
  const d1 = all.contributions.find((d) => d.date === D1)
  assert.ok(d1, `通用统计包含 ${D1}`)
  // claude 1500 + codex 1000
  assert.strictEqual(d1.tokens, 2500)
  assert.ok(d1.models['model-a'], '模型并集保留 model-a')
  const agents = new Map(all.agents.map((a) => [a.agent, a]))
  assert.ok(agents.has('claude') && agents.has('codex') && agents.has('zcode'))
})

check('readAgentUsageFromHistory 仍按合并后的文档回放', () => {
  const hist = usage.readAgentUsageFromHistory('codex')
  assert.ok(hist)
  const d3 = hist.contributions.find((d) => d.date === D3)
  assert.strictEqual(d3.tokens, 700)
})

const failed = results.filter(([status]) => status === 'FAIL')
for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`)
fs.rmSync(HOME, { recursive: true, force: true })
fs.rmSync(DATA, { recursive: true, force: true })
if (failed.length) process.exit(1)
console.log(`\n通过 ${results.length}/${results.length}`)
