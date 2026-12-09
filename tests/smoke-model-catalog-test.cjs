// 模型目录运行时缓存（services/model-catalog.js）：
// 只从 models.dev 下载、经共享 catalogBuild 生成、缓存到数据目录 cache/model-catalog/。
// 注入 fetcher 模拟 models.dev 响应，覆盖：首拉生成并落盘、24 小时内跳过重复拉取、
// 源数据损坏时抛错且旧缓存不被覆盖、状态（上次更新时间）可读。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert')

const ROOT = path.join(__dirname, '..')
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-catalog-data-'))
process.env.AGENTDECK_DATA_DIR = DATA

const { CATALOG_URL, LABS_URL } = require(path.join(ROOT, 'shared/modelBrands/catalogBuild.cjs'))
const catalog = require(path.join(ROOT, 'public/preload/services/model-catalog.js'))

const SVG = '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z" fill="currentColor"/></svg>'
const LABS_HTML = '<a href="/labs/openai">OpenAI</a>'
const SOURCE_CATALOG = {
  providers: {
    openai: {
      id: 'openai',
      name: 'OpenAI',
      npm: '@ai-sdk/openai',
      api: 'https://api.openai.com/v1',
      doc: null,
      models: {
        'gpt-test': {
          canonical_model_id: 'openai/gpt-test',
          cost: { input: 1, output: 2 },
          reasoning_options: [],
        },
      },
    },
  },
  models: {
    'openai/gpt-test': {
      name: 'GPT Test',
      family: 'gpt-test',
      type: 'chat',
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 128000, output: 4096 },
      tool_call: true,
      reasoning: false,
    },
  },
}

const results = []
const check = (name, fn) => {
  try {
    fn()
    results.push(['PASS', name])
  } catch (e) {
    results.push(['FAIL', `${name} — ${e.message}`])
    if (e && e.stack) console.error(e.stack)
  }
}

;(async () => {
  let goodCalls = 0
  const goodFetcher = async (url) => {
    goodCalls += 1
    if (url === CATALOG_URL) return JSON.stringify(SOURCE_CATALOG)
    if (url === LABS_URL) return LABS_HTML
    return SVG
  }

  const now = Date.parse('2026-12-10T08:00:00Z')
  const t0 = Date.now()
  const status = await catalog.refreshModelCatalog({ force: true, fetcher: goodFetcher, nowMs: now })

  check('首拉：从 models.dev 生成预设并落盘缓存', () => {
    assert.ok(status.ok && status.updated, '应返回已更新状态')
    assert.ok(status.hasData && status.presetCount === 1, `presetCount=${status.presetCount}`)
    assert.ok(status.logoCount >= 1, `logoCount=${status.logoCount}`)
    assert.ok(status.fetchedAt >= t0, 'fetchedAt 应为本次拉取时间')
    const file = path.join(DATA, 'cache', 'model-catalog', 'catalog.json')
    assert.ok(fs.existsSync(file), '缓存文件应落盘')
    const cached = catalog.readCache()
    assert.strictEqual(cached.presets.models[0].id, 'gpt-test')
    assert.strictEqual(cached.brands.labs.openai.name, 'OpenAI')
    assert.ok(cached.brands.logos.openai, '供应商图标应由 SVG 清洗后入库')
  })

  const statusAgain = catalog.getModelCatalogStatus()
  check('状态：可读上次拉取时间（设置页展示用）', () => {
    assert.strictEqual(statusAgain.fetchedAt, status.fetchedAt)
    assert.ok(statusAgain.generatedAt, '应带数据生成时间')
  })

  const catalogData = await catalog.getModelCatalogData()
  check('getModelCatalogData 返回整包纯 JSON', () => {
    assert.strictEqual(catalogData.presets.models.length, 1)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(catalogData)), catalogData)
  })

  const callsBefore = goodCalls
  const skipped = await catalog.refreshModelCatalog({ fetcher: goodFetcher, nowMs: Date.now() })
  check('24 小时内不重复拉取（自动刷新跳过）', () => {
    assert.strictEqual(skipped.updated, false)
    assert.strictEqual(goodCalls, callsBefore, '跳过时不应发出请求')
  })

  let threw = null
  try {
    await catalog.refreshModelCatalog({
      force: true,
      fetcher: async () => 'not json',
      nowMs: Date.now(),
    })
  } catch (e) {
    threw = e
  }
  check('源数据损坏时抛错且保留旧缓存', () => {
    assert.ok(threw, '应抛错')
    const cached = catalog.readCache()
    assert.ok(cached && cached.presets.models[0].id === 'gpt-test', '旧缓存不能被坏数据覆盖')
  })

  const failed = results.filter(([s]) => s === 'FAIL')
  for (const [s, name] of results) console.log(`${s === 'PASS' ? '✓' : '✗'} ${name}`)
  if (failed.length) process.exit(1)
  console.log(`\n通过 ${results.length}/${results.length}`)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
