// 只有模型名字字符串时的品牌判定（统计页 / 图表 / 热力图浮层 / 托盘用量）：
// 先认预设表的 exact / alias，再查生成期的「模型 → 品牌」索引；映射别名（flash / plus / pro）
// 不是模型，未知名字不猜，也不扫品牌词表（smoke-model-brand-fallback-test 守着那条红线）。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')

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
  const { modelBrandFromName, installModelCatalogData } = await import(pathToFileURL(path.join(ROOT, 'src/utils/modelBrands.js')).href)
  // 数据不随包分发：测试显式灌入 tests/fixtures 蒸馏样本（真实环境由 preload 缓存经启动加载灌入）
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/model-catalog.json'), 'utf8'))
  installModelCatalogData({ presets: fixture.presets, brands: fixture.brands })

  check('真实模型 ID 命中品牌（7 条）', () => {
    const fixtures = {
      'deepseek-v4-pro': 'DeepSeek',
      'glm-5.1': 'Zhipu AI',
      'mimo-v2.5-pro': 'Xiaomi',
      'claude-sonnet-4-6': 'Anthropic',
      'kimi-k2.5': 'Moonshot AI',
      'MiniMax-M3': 'MiniMax',
      hy4: 'Tencent',
    }
    for (const [id, name] of Object.entries(fixtures)) {
      const brand = modelBrandFromName(id)
      assert.ok(brand, `${id} 没有解析出品牌`)
      assert.strictEqual(brand.name, name, `${id} 解析成了 ${brand.name}，期望 ${name}`)
    }
  })

  check('映射别名与未知名字返回 null', () => {
    for (const id of ['flash', 'plus', 'pro', 'router/pro', 'unknown-model-xyz', '', undefined]) {
      const brand = modelBrandFromName(id)
      assert.strictEqual(brand, null, `${String(id)} 本应没有品牌，实际是 ${brand && brand.key}`)
    }
  })

  check('索引里的渠道专属 ID 也能命中（kimi-for-coding）', () => {
    // 这条 ID 不在预设表里，但 models.dev 里所有渠道都归属 Moonshot AI，按模型判定就该有图标。
    const brand = modelBrandFromName('kimi-for-coding')
    assert.ok(brand, 'kimi-for-coding 没有解析出品牌')
    assert.strictEqual(brand.name, 'Moonshot AI')
  })

  check('返回的 brand 一定有非空 body 与 viewBox', () => {
    const ids = ['deepseek-v4-pro', 'glm-5.1', 'mimo-v2.5-pro', 'claude-sonnet-4-6', 'kimi-k2.5', 'MiniMax-M3', 'hy4']
    for (const id of ids) {
      const brand = modelBrandFromName(id)
      assert.ok(brand && brand.mark, `${id} 没有 mark`)
      assert.ok(/\S/.test(String(brand.mark.body || '')), `${id} 的 mark.body 为空`)
      assert.ok(/\S/.test(String(brand.mark.viewBox || '')), `${id} 的 mark.viewBox 为空`)
    }
  })

  check('大小写与首尾空白不影响判定', () => {
    assert.strictEqual(modelBrandFromName('  MiniMax-M3  ')?.name, 'MiniMax')
    assert.strictEqual(modelBrandFromName('CLAUDE-SONNET-4-6')?.name, 'Anthropic')
  })

  check('模糊命中（normalized / token）在预设表里不算品牌', () => {
    // 预设表自身的口径没变：token / normalized 命中不算，只有 exact / alias 才算。
    // （运行时的模型判定另有索引兜底，这条只锁预设表那一层。）
    const data = fixture.presets
    const known = new Set()
    for (const model of data.models) {
      known.add(String(model.id).toLowerCase())
      for (const alias of model.aliases || []) known.add(String(alias).toLowerCase())
    }
    const decorated = 'claude-sonnet-4-6-20260101'
    assert.ok(!known.has(decorated), '夹具名字不应在 exact/alias 表里')
    // 预设匹配器本身仍会 token 命中，但品牌判定只认 exact / alias + 索引，
    // 这条夹具既不在 exact/alias 也不在索引里，所以仍然没有图标。
    assert.strictEqual(modelBrandFromName(decorated), null)
  })

  const failed = results.filter(([status]) => status === 'FAIL')
  for (const [status, name] of results) console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`)
  if (failed.length) process.exit(1)
  console.log(`\n通过 ${results.length}/${results.length}`)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
