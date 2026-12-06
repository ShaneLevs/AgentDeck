// 只有模型名字字符串时的品牌判定（统计页 / 图表 / 热力图浮层 / 托盘用量）：
// 只认预设表的 exact / alias 命中，其余一律 null。
//
// 这条口径是 owner 定的：映射别名（flash / plus / pro）不是模型，未知名字不猜，
// 也不扫全局品牌词表（smoke-model-brand-fallback-test 守着那条红线）。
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
  const { modelBrandFromName } = await import(pathToFileURL(path.join(ROOT, 'src/utils/modelBrands.js')).href)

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

  check('别名与不可判定名返回 null', () => {
    for (const id of ['flash', 'plus', 'pro', 'router/pro', 'kimi-for-coding', '', undefined]) {
      const brand = modelBrandFromName(id)
      assert.strictEqual(brand, null, `${String(id)} 本应没有品牌，实际是 ${brand && brand.key}`)
    }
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

  check('模糊命中（normalized / token）不算', () => {
    // workbuddy/hy4flash-free 在预设里是 token 命中，不是 exact / alias
    const presetFile = path.join(ROOT, 'src/data/modelPresets.json')
    const data = JSON.parse(fs.readFileSync(presetFile, 'utf8'))
    const known = new Set()
    for (const model of data.models) {
      known.add(String(model.id).toLowerCase())
      for (const alias of model.aliases || []) known.add(String(alias).toLowerCase())
    }
    // 带日期后缀的名字在数据里不是 exact / alias，这里不允许被当成品牌命中
    const decorated = 'claude-sonnet-4-6-20260101'
    assert.ok(!known.has(decorated), '夹具名字不应在 exact/alias 表里')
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
