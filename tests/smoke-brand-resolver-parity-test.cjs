// 解析器一致性：渲染层（ESM，Vite 打包）与 preload（CJS，托盘 / 面板）必须给出同一个 markKey。
// 两侧共用 shared/modelBrands 的判定；数据不随包分发 —— 渲染层注入 fixture，
// preload 读其数据目录下的 model-catalog 缓存（测试在临时目录写同一份 fixture 的缓存包）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')

const AGNES = { name: 'Agnes', baseUrl: 'https://apihub.agnes-ai.com/v1' }
const NEW_API = { name: 'New API', baseUrl: 'https://ai-troute.example.com/' }
const COMMAND_CODE = { name: 'command code', baseUrl: 'https://commandcode.ai' }
const DEEPSEEK_OFFICIAL = { name: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com' }

// 至少 12 条，覆盖：预设命中、索引命中的渠道专属 ID（Agnes / kimi-for-coding）、
// 一定不命中的映射别名、空值。判定只看模型 ID，夹具里附带的供应商不应改变结论。
const FIXTURES = [
  ['deepseek-v4-pro', null],
  ['deepseek-v4-pro', AGNES],
  ['glm-5.1', null],
  ['mimo-v2.5-pro', null],
  ['claude-sonnet-4-6', null],
  ['kimi-k2.5', NEW_API],
  ['MiniMax-M3', null],
  ['hy4', null],
  ['agnes-3.0-flash', AGNES],
  ['agnes-4.0', { baseUrl: AGNES.baseUrl }],
  ['longcat-2.5', NEW_API],
  ['deepseek-flash', DEEPSEEK_OFFICIAL],
  ['flash', null],
  ['plus', AGNES],
  ['pro', NEW_API],
  ['router/pro', null],
  ['kimi-for-coding', COMMAND_CODE],
  ['', null],
]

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
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/model-catalog.json'), 'utf8'))
  const fixturePresets = fixture.presets
  const fixtureBrands = fixture.brands

  // 渲染层解析器
  const renderer = await import(pathToFileURL(path.join(ROOT, 'src/utils/modelBrands.js')).href)
  renderer.installModelCatalogData({ presets: fixturePresets, brands: fixtureBrands })

  // preload 侧：把同一份 fixture 写成运行时缓存包，并把数据目录切到临时目录（要在 require 前设好）
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-parity-data-'))
  process.env.AGENTDECK_DATA_DIR = DATA
  const cacheDir = path.join(DATA, 'cache', 'model-catalog')
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(
    path.join(cacheDir, 'catalog.json'),
    JSON.stringify({ schemaVersion: 1, fetchedAt: 1, generatedAt: '', presets: fixturePresets, brands: fixtureBrands }),
    'utf8',
  )

  // 渲染层没有导出 markKeyOf：用它返回的 brand 自己取 logo id，
  // 与 preload 的 markKeyOf 语义相同（brand.mark 存在时给 logo）。
  const logoOf = (brand) => (brand && brand.mark && brand.logo ? brand.logo : '')

  // preload 解析器（CJS）
  const preload = require(path.join(ROOT, 'public/preload/services/model-brands.js'))

  check('夹具覆盖 12 条以上且含兜底与不命中', () => {
    assert.ok(FIXTURES.length >= 12, `夹具只有 ${FIXTURES.length} 条`)
    const keys = new Set(FIXTURES.map(([id, provider]) => logoOf(renderer.modelBrandFor(id, provider)) || '∅'))
    assert.ok(keys.size >= 3, '夹具的期望结果过于单一')
  })

  check('ESM 与 preload CJS 的 markKey 完全一致', () => {
    const mismatched = []
    for (const [id, provider] of FIXTURES) {
      const fromRenderer = logoOf(renderer.modelBrandFor(id, provider))
      const fromPreload = preload.markKeyOf(preload.modelBrandFor(id, provider))
      if (fromRenderer !== fromPreload) {
        mismatched.push(`${JSON.stringify(id)} + ${provider ? provider.name || provider.baseUrl : 'null'}：${fromRenderer} ≠ ${fromPreload}`)
      }
    }
    assert.deepStrictEqual(mismatched, [], mismatched.join('; '))
  })

  check('按名字判定的结果也一致', () => {
    const names = ['deepseek-v4-pro', 'glm-5.1', 'mimo-v2.5-pro', 'claude-sonnet-4-6', 'kimi-k2.5', 'MiniMax-M3', 'hy4', 'flash', 'plus', 'pro', 'router/pro', 'kimi-for-coding', '']
    const mismatched = []
    for (const name of names) {
      const a = logoOf(renderer.modelBrandFromName(name))
      const b = preload.markKeyOf(preload.modelBrandFromName(name))
      if (a !== b) mismatched.push(`${JSON.stringify(name)}：${a} ≠ ${b}`)
    }
    assert.deepStrictEqual(mismatched, [], mismatched.join('; '))
  })

  check('Agnes 模型两侧都命中，且与供应商无关', () => {
    assert.strictEqual(logoOf(renderer.modelBrandFor('agnes-3.0-flash')), 'agnes')
    assert.strictEqual(preload.markKeyOf(preload.modelBrandFor('agnes-3.0-flash')), 'agnes')
    // 网关供应商下（用户实际场景）结论不变
    const gateway = { name: 'router', baseUrl: 'http://127.0.0.1:17875' }
    assert.strictEqual(logoOf(renderer.modelBrandFor('agnes-3.0-flash', gateway)), 'agnes')
    assert.strictEqual(preload.markKeyOf(preload.modelBrandFor('agnes-3.0-flash', gateway)), 'agnes')
  })

  check('映射别名两侧都为空', () => {
    for (const alias of ['flash', 'plus', 'pro', 'router/pro']) {
      assert.strictEqual(logoOf(renderer.modelBrandFor(alias, AGNES)), '')
      assert.strictEqual(preload.markKeyOf(preload.modelBrandFor(alias, AGNES)), '')
    }
  })

  check('logos 字典只含被引用的 key，且两侧 body 一致', () => {
    const brands = ['deepseek-v4-pro', 'glm-5.1'].map((id) => renderer.modelBrandFor(id, null))
    const expectedKeys = [...new Set(brands.map(logoOf).filter(Boolean))].sort()
    // preload 侧提供 logosFor；渲染层用 brand.mark 自己拼，结构必须一致。
    const preloadLogos = preload.logosFor(brands)
    assert.deepStrictEqual(Object.keys(preloadLogos).sort(), expectedKeys)
    for (const brand of brands) {
      const key = logoOf(brand)
      if (!key) continue
      assert.strictEqual(preloadLogos[key].viewBox, brand.mark.viewBox)
      assert.strictEqual(preloadLogos[key].body, brand.mark.body)
    }
  })

  const failed = results.filter(([status]) => status === 'FAIL')
  for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`)
  if (failed.length) process.exit(1)
  console.log(`\n通过 ${results.length}/${results.length}`)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
