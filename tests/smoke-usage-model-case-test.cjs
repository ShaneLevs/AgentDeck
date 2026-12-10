// 模型名大小写不敏感合并冒烟测试：
// 后台落库 / 聚合按原始名计数（muse-ember-1.1 与 Muse-Ember-1.1 分开存），
// 展示层归一合并：前端 normalizeUsageModelsForDisplay（统计页：模型分布 / 日期筛选 /
// 柱状图 / 热力图浮层共用）与 preload readCommonUsageForTray（托盘柱状图）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-case-home-'))
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-case-data-'))
process.env.AGENTDECK_DATA_DIR = DATA
process.env.AGENTDECK_LOCALE = 'zh-CN'

// 品牌/预设数据不随包分发：把 fixtures 样本写成运行时缓存包（同 quick-panel 测试），
// 供 usage.js 的 model-brands 读取；本测试的模型名无品牌命中，只需加载不报错。
{
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/model-catalog.json'), 'utf8'))
  const cacheDir = path.join(DATA, 'cache', 'model-catalog')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(
    path.join(cacheDir, 'catalog.json'),
    JSON.stringify({ schemaVersion: 1, fetchedAt: 1, generatedAt: '', presets: fixture.presets, brands: fixture.brands }),
    'utf8',
  )
}

// 内存版 utools.db（同 db.js mock 语义）：get 返回拷贝，put 存拷贝
const docs = new Map()
global.window = {
  location: { href: 'file:///plugin/index.html', origin: '' },
  utools: {
    getPath: () => HOME,
    getNativeId: () => 'case-model-native',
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

;(async () => {
  const { modelNameKey, normalizeUsageModelsForDisplay } = await import(
    pathToFileURL(path.join(ROOT, 'src/composables/usageTokens.js')).href
  )

  // ---------- 前端归一键 ----------
  check('modelNameKey 去首尾空白并转小写', () => {
    assert.strictEqual(modelNameKey('Muse-Ember-1.1'), 'muse-ember-1.1')
    assert.strictEqual(modelNameKey('  Muse-Ember-1.1  '), 'muse-ember-1.1')
    assert.strictEqual(modelNameKey('muse-ember-1.1'), 'muse-ember-1.1')
    assert.strictEqual(modelNameKey(null), '')
    assert.strictEqual(modelNameKey(undefined), '')
  })

  // ---------- 前端：模型分布合并（modelStats） ----------
  check('modelStats 大小写变体合并求和，展示名取用量最大写法', () => {
    const out = normalizeUsageModelsForDisplay({
      modelStats: [
        { name: 'Muse-Ember-1.1', tokens: 360, inputTokens: 300, outputTokens: 60, sessions: 2 },
        { name: 'muse-ember-1.1', tokens: 1320, inputTokens: 1100, outputTokens: 220, sessions: 3 },
        { name: 'other-model', tokens: 100, inputTokens: 80, outputTokens: 20 },
      ],
      contributions: [],
    })
    assert.strictEqual(out.modelStats.length, 2)
    const merged = out.modelStats[0]
    assert.strictEqual(merged.name, 'muse-ember-1.1')
    assert.strictEqual(merged.tokens, 1680)
    assert.strictEqual(merged.inputTokens, 1400)
    assert.strictEqual(merged.outputTokens, 280)
    assert.strictEqual(merged.sessions, 5, 'sessions 等额外口径一并求和')
    assert.strictEqual(out.modelStats[1].name, 'other-model')
  })

  check('modelStats 用量平局时展示名取先出现的写法', () => {
    const out = normalizeUsageModelsForDisplay({
      modelStats: [
        { name: 'AAA-Model', tokens: 10, inputTokens: 8, outputTokens: 2 },
        { name: 'aaa-model', tokens: 10, inputTokens: 8, outputTokens: 2 },
      ],
      contributions: [],
    })
    assert.strictEqual(out.modelStats.length, 1)
    assert.strictEqual(out.modelStats[0].name, 'AAA-Model')
    assert.strictEqual(out.modelStats[0].tokens, 20)
  })

  // ---------- 前端：逐日 contributions 合并（柱状图 / 热力图浮层同源） ----------
  check('contributions 逐日 models 与 agentModels.models 按大小写合并且数值求和', () => {
    const out = normalizeUsageModelsForDisplay({
      modelStats: [],
      contributions: [
        {
          date: '2026-12-09', tokens: 500, inputTokens: 420, outputTokens: 80,
          models: {
            'muse-ember-1.1': { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 7 },
            'Muse-Ember-1.1': { inputTokens: 300, outputTokens: 60, cacheReadTokens: 15 },
          },
          agentModels: {
            claude: {
              tokens: 500, inputTokens: 420, outputTokens: 80,
              models: { 'MUSE-EMBER-1.1': { inputTokens: 50, outputTokens: 10 } },
            },
          },
        },
        {
          date: '2026-12-10', tokens: 1200, inputTokens: 1000, outputTokens: 200,
          models: { 'muse-ember-1.1': { inputTokens: 1000, outputTokens: 200 } },
        },
      ],
    })
    const day1 = out.contributions[0]
    assert.deepStrictEqual(Object.keys(day1.models), ['muse-ember-1.1'],
      '展示名由全区间观测决定（12-10 的小写写法用量最大），同一天两种写法合并为一行')
    assert.deepStrictEqual(day1.models['muse-ember-1.1'],
      { inputTokens: 400, outputTokens: 80, cacheReadTokens: 20, cacheCreationTokens: 7 })
    assert.deepStrictEqual(Object.keys(day1.agentModels.claude.models), ['muse-ember-1.1'],
      'agentModels 内的模型名同步改名，不再出现第三种写法')
    assert.strictEqual(day1.agentModels.claude.tokens, 500, 'agent 组总量不变')
    assert.strictEqual(day1.tokens, 500, '当天总量不变')
    assert.deepStrictEqual(Object.keys(out.contributions[1].models), ['muse-ember-1.1'])
  })

  check('归一不修改原始数据', () => {
    const contributions = [{
      date: '2026-12-09', tokens: 10,
      models: {
        'Model-A': { inputTokens: 6, outputTokens: 4 },
        'model-a': { inputTokens: 3, outputTokens: 1 },
      },
    }]
    const snapshot = JSON.stringify(contributions)
    const out = normalizeUsageModelsForDisplay({ modelStats: [], contributions })
    assert.strictEqual(JSON.stringify(contributions), snapshot)
    assert.notStrictEqual(out.contributions[0], contributions[0])
  })

  check('空输入安全返回空结构，不同模型互不影响', () => {
    assert.deepStrictEqual(normalizeUsageModelsForDisplay(), { modelStats: [], contributions: [] })
    assert.deepStrictEqual(normalizeUsageModelsForDisplay({}), { modelStats: [], contributions: [] })
    const out = normalizeUsageModelsForDisplay({
      modelStats: [
        { name: 'gpt-5', tokens: 50, inputTokens: 40, outputTokens: 10 },
        { name: 'claude-sonnet-4-6', tokens: 60, inputTokens: 50, outputTokens: 10 },
      ],
      contributions: [],
    })
    assert.strictEqual(out.modelStats.length, 2)
  })

  // ---------- preload：落库仍分开计数，托盘下发合并 ----------
  const today = usage.localDayKey(new Date())
  const yesterdayDate = new Date(Date.now() - 864e5)
  const yesterday = usage.localDayKey(yesterdayDate)
  check('落库按原始名分开存（saveAgentUsage 不改名）', () => {
    const okSave = usage.saveAgentUsage('claude', [
      {
        date: yesterday, tokens: 1200, inputTokens: 1000, outputTokens: 200,
        models: { 'muse-ember-1.1': { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0 } },
      },
      {
        date: today, tokens: 480, inputTokens: 400, outputTokens: 80,
        models: {
          'muse-ember-1.1': { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0 },
          'Muse-Ember-1.1': { inputTokens: 300, outputTokens: 60, cacheReadTokens: 0, cacheCreationTokens: 0 },
        },
      },
    ])
    assert.strictEqual(okSave, true)
    // 另一个 agent 今天以第三种写法上报同一模型
    const okSave2 = usage.saveAgentUsage('opencode', [
      {
        date: today, tokens: 20, inputTokens: 20, outputTokens: 0,
        models: { 'MUSE-EMBER-1.1': { inputTokens: 20, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 } },
      },
    ])
    assert.strictEqual(okSave2, true)
    const all = usage.readAllAgentUsage()
    const todayDay = all.contributions.find((d) => d.date === today)
    assert.ok(todayDay.models['muse-ember-1.1'], '落库读回保留小写写法')
    assert.ok(todayDay.models['Muse-Ember-1.1'], '落库读回保留混合写法')
    assert.ok(todayDay.models['MUSE-EMBER-1.1'], '跨 agent 合并仍按原始名分开')
    assert.strictEqual(all.modelStats.filter((m) => m.name.toLowerCase() === 'muse-ember-1.1').length, 3,
      'readAllAgentUsage 的 modelStats 仍是三条（后端聚合口径不变）')
  })

  check('readCommonUsageForTray 按大小写不敏感合并，展示名取窗口内用量最大写法', () => {
    const tray = usage.readCommonUsageForTray(7)
    const byDate = new Map(tray.days.map((d) => [d.date, d]))
    const dayToday = byDate.get(today)
    const dayYesterday = byDate.get(yesterday)
    assert.ok(dayToday && dayYesterday, '两天都有行')
    // 窗口内：muse-ember-1.1 = 1200 + 120 = 1320；Muse-Ember-1.1 = 360；MUSE-EMBER-1.1 = 20
    assert.deepStrictEqual(dayToday.models.map(([name]) => name), ['muse-ember-1.1'],
      '今天三种写法合并为一行，名字为窗口用量最大的写法')
    assert.strictEqual(dayToday.models[0][1], 500, '今天总量 = 120 + 360 + 20（跨 agent 一并合并）')
    assert.deepStrictEqual(dayYesterday.models.map(([name]) => name), ['muse-ember-1.1'])
    assert.strictEqual(dayYesterday.models[0][1], 1200)
  })

  const failed = results.filter(([status]) => status === 'FAIL')
  for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`)
  fs.rmSync(HOME, { recursive: true, force: true })
  fs.rmSync(DATA, { recursive: true, force: true })
  if (failed.length) process.exit(1)
  console.log(`\n通过 ${results.length}/${results.length}`)
})().catch((error) => {
  console.error(error)
  fs.rmSync(HOME, { recursive: true, force: true })
  fs.rmSync(DATA, { recursive: true, force: true })
  process.exit(1)
})
