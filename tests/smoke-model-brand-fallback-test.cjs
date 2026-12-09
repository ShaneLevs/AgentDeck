// 模型图标只跟模型本身有关：同一个模型 ID 无论挂在官方、中转、本地网关还是别的供应商下，
// 解析出的品牌与图标必须完全一致。
//
// 这里守住三条口径：
//   1. 预设表命中优先（大小写 / 空白 / 上下文后缀都不影响结论）；
//   2. 没进预设表的模型走生成期的「模型 → 品牌」索引（models.dev 各渠道条目的归属）；
//   3. 映射别名与未知名字不猜，返回 null——不做「模型 ID 含供应商品牌词」的兜底。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const SOURCE = path.join(ROOT, 'src/utils/modelBrands.js')
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
const fixture = readJson('tests/fixtures/model-catalog.json')
const presetData = fixture.presets
const brandData = fixture.brands

// 同一批模型换不同供应商：官方、聚合站、本地网关、自建中转。
const PROVIDERS = [
  null,
  { name: 'Agnes', baseUrl: 'https://apihub.agnes-ai.com/v1' },
  { name: 'router', baseUrl: 'http://127.0.0.1:17875' },
  { name: 'New API', baseUrl: 'https://ai-route.tiansu-china.com/' },
  { name: 'command code', baseUrl: 'https://commandcode.ai' },
]

// 不允许再出现的写法：用供应商名称 / 域名去决定模型图标。
const PROVIDER_DRIVEN_PATTERNS = [
  // modelBrandFor(..., provider) 之类的第二参数
  /modelBrandFor\s*\([^)]*,/,
  // 按供应商名 / 域名拼关键词
  /providerKeywords|providerBaseUrl/,
  // 拿供应商品牌去覆盖模型结论
  /brandOfProvider\s*\(/,
]

const findProviderDriven = (source) => {
  const code = source
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join('\n')
  return PROVIDER_DRIVEN_PATTERNS.flatMap((re) => [...code.matchAll(new RegExp(re.source, 'g'))].map((m) => m[0]))
}

// --guard-file <path>：只跑源码守卫，供下面的可变性证明把注入后的副本喂进来。
const guardFileArg = process.argv.indexOf('--guard-file')
if (guardFileArg !== -1) {
  const hits = findProviderDriven(fs.readFileSync(process.argv[guardFileArg + 1], 'utf8'))
  if (hits.length) {
    console.error(`供应商驱动的写法：${hits.join(' | ')}`)
    process.exit(1)
  }
  process.exit(0)
}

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
  const core = await import(pathToFileURL(SOURCE).href)
  // 数据不随包分发：测试显式灌入仓库 fixture（真实环境由 preload 缓存经启动加载灌入）
  core.installModelCatalogData({ presets: presetData, brands: brandData })
  const { modelBrandFor, modelBrandById } = core
  const keyOf = (id, provider) => {
    const brand = modelBrandFor(id, provider)
    return brand ? brand.key : null
  }

  check('预设命中：同一模型换供应商结论不变', () => {
    for (const [id, key] of [
      ['deepseek-flash', 'lab-deepseek'],
      ['deepseek-v4-pro', 'lab-deepseek'],
      ['glm-5.1', 'lab-zhipuai'],
      ['claude-sonnet-4-6', 'lab-anthropic'],
    ]) {
      for (const provider of PROVIDERS) {
        const brand = modelBrandFor(id, provider)
        assert.ok(brand, `${id} + ${provider ? provider.name : 'null'} 没有解析出品牌`)
        assert.strictEqual(brand.key, key, `${id} + ${provider ? provider.name : 'null'} 解析成了 ${brand.key}`)
      }
    }
  })

  check('Claude 模型用 Claude 标，Anthropic 供应商仍用 Anthropic 标', () => {
    const model = modelBrandFor('claude-sonnet-4-6')
    assert.ok(model, 'claude-sonnet-4-6 没有解析出品牌')
    assert.strictEqual(model.logo, 'claude', `Claude 模型图标应为 claude，实际 ${model.logo}`)
    assert.ok(model.mark && model.mark.body, 'Claude 模型图标没有图形')

    const provider = core.brandResolver.brandOfProvider('Anthropic', 'https://api.anthropic.com')
    assert.ok(provider, 'Anthropic 供应商没有解析出品牌')
    assert.strictEqual(provider.logo, 'anthropic', `Anthropic 供应商图标应为 anthropic，实际 ${provider.logo}`)
    for (const provider of PROVIDERS) {
      const brand = modelBrandFor('claude-sonnet-4-6', provider)
      assert.strictEqual(brand.logo, 'claude', `Claude 模型图标随供应商变化：${provider && provider.name}`)
    }
  })

  check('预设未命中：索引里的模型同样与供应商无关（Agnes）', () => {
    assert.strictEqual(keyOf('agnes-3.0-flash'), 'agnes')
    for (const provider of PROVIDERS) {
      const brand = modelBrandFor('agnes-3.0-flash', provider)
      assert.ok(brand, `agnes-3.0-flash + ${provider ? provider.name : 'null'} 没有解析出品牌`)
      assert.strictEqual(brand.key, 'agnes', `agnes-3.0-flash + ${provider ? provider.name : 'null'} 解析成了 ${brand.key}`)
      assert.ok(brand.mark && brand.mark.body, 'Agnes 品牌没有图标')
    }
    // 没有任何供应商时也必须命中：图标不依赖调用点上下文
    assert.strictEqual(modelBrandById('agnes-3.0-flash').key, 'agnes')
  })

  check('同名不同供应商的场景：网关里的模型列表与官方一致', () => {
    // 用户实际遇到的场景：通用配置里挂 Agnes 有图标，单 Agent 页挂在网关 router 下没有。
    const ids = Object.keys(brandData.models || {}).filter((id) => /^agnes/i.test(id))
    assert.ok(ids.length >= 4, `索引里的 Agnes 模型少于预期：${ids.length}`)
    for (const id of ids) {
      assert.strictEqual(keyOf(id, { name: 'router', baseUrl: 'http://127.0.0.1:17875' }), 'agnes')
      assert.strictEqual(keyOf(id, { name: 'Agnes', baseUrl: 'https://apihub.agnes-ai.com/v1' }), 'agnes')
    }
  })

  check('映射别名与未知名字不给图标', () => {
    for (const alias of ['flash', 'plus', 'pro', 'router/pro', 'kimi-for-coding-xxx', '']) {
      assert.strictEqual(keyOf(alias), null, `${alias} 本应没有品牌`)
      assert.strictEqual(keyOf(alias, { name: 'Agnes', baseUrl: 'https://apihub.agnes-ai.com/v1' }), null, `${alias} 不应被供应商名带出图标`)
    }
  })

  check('供应商名不再影响任何模型结论（逐条对比 fixture 全部预设）', () => {
    let mismatched = 0
    const samples = []
    for (const model of presetData.models) {
      const bare = JSON.stringify(modelBrandById(model.id))
      for (const provider of PROVIDERS) {
        if (JSON.stringify(modelBrandFor(model.id, provider)) !== bare) {
          mismatched += 1
          if (samples.length < 5) samples.push(`${model.id} + ${provider ? provider.name : 'null'}`)
        }
      }
    }
    assert.strictEqual(mismatched, 0, `${mismatched} 条结论随供应商变化：${samples.join(', ')}`)
    assert.ok(presetData.models.length >= 15, `预设数量异常：${presetData.models.length}`)
    console.log(`    预设 ${presetData.models.length} 条 × ${PROVIDERS.length} 个供应商，结论全部一致`)
  })

  check('索引只收录有确定归属的模型，且都能画出图标', () => {
    const resolver = core.brandResolver
    const entries = Object.entries(brandData.models || {})
    assert.ok(entries.length >= 1000, `索引条目太少：${entries.length}`)
    let missing = 0
    for (const [id, key] of entries) {
      if (!resolver.markOf(resolver.resolveByKey(key).logo)) missing += 1
    }
    assert.strictEqual(missing, 0, `${missing} 条索引指向了没有图形的品牌`)
  })

  check('源码守卫：判定不再读取供应商名 / 域名', () => {
    const hits = findProviderDriven(fs.readFileSync(SOURCE, 'utf8'))
    assert.deepStrictEqual(hits, [], `发现供应商驱动的写法：${hits.join(' | ')}`)
  })

  check('守卫可变性：注入供应商兜底后必须变红', () => {
    const tmp = path.join(require('node:os').tmpdir(), `modelBrands.provider.${process.pid}.js`)
    const injected = `${fs.readFileSync(SOURCE, 'utf8')}
const owner = brandResolver.brandOfProvider(provider.name, provider.baseUrl);
const legacy = modelBrandFor(id, provider);
const words = providerKeywords(provider).concat(providerBaseUrl(provider));
`
    fs.writeFileSync(tmp, injected)
    try {
      assert.ok(findProviderDriven(injected).length > 0, '注入的写法没有被正则识别')
      const res = spawnSync(process.execPath, [__filename, '--guard-file', tmp], { encoding: 'utf-8' })
      assert.notStrictEqual(res.status, 0, '注入供应商兜底后守卫仍然通过')
    } finally {
      fs.rmSync(tmp, { force: true })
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
