// 通用供应商 / 模型的「身份变更」冒烟测试：
// node tests/smoke-common-rename-test.cjs（仓库根目录运行）
//
// 身份就是 name / model.id 字面量。这里验证改名 / 改模型 ID 不会变成「删旧建新」：
// 主数据、网关配置里的直连勾选与映射目标、订阅用量的自动关联必须一起迁移，
// 否则改名之后网关按名字找不到模型（请求 404）、订阅凭空消失。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// 沙箱 HOME：crypto 会在这里生成临时密钥，绝不碰真实数据目录
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-rename-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.AGENTDECK_DATA_DIR = path.join(home, '.agentdeck')

// uTools DB 内存桩：与真实宿主一样返回深拷贝，并按 _rev 拒绝冲突写
const store = new Map()
let rev = 0
const nextRev = () => `${++rev}-fake`
global.window = {
  utools: {
    getPath: () => home,
    getNativeId: () => 'rename-test',
    shellOpenPath() {},
    db: {
      get: (id) => {
        const doc = store.get(String(id))
        return doc ? JSON.parse(JSON.stringify(doc)) : null
      },
      put: (doc) => {
        if (!doc || !doc._id) return { error: true, message: 'bad doc' }
        const cur = store.get(doc._id)
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, message: 'conflict' }
        const next = nextRev()
        store.set(doc._id, { ...JSON.parse(JSON.stringify(doc)), _rev: next })
        return { ok: true, id: doc._id, rev: next }
      },
      remove: () => ({ ok: true }),
      allDocs: () => ({ docs: [] }),
    },
  },
}

// 文案不是本用例的断言目标：stub 掉 i18n，避免依赖 locale 文件与宿主语言设置
require.cache[require.resolve('../public/preload/services/i18n.js')] = {
  id: 'i18n-stub',
  filename: 'i18n-stub',
  loaded: true,
  exports: { t: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key) },
}

const common = require('../public/preload/services/common.js')
const autoroute = require('../public/preload/services/autoroute.js')
const rename = require('../public/preload/services/rename.js')

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`)
  }
}
const throws = (fn, name) => {
  try {
    fn()
    ok(false, name, '没有抛错')
  } catch (e) {
    ok(true, name)
  }
}

const SUBS_ID = 'agentdeck_subscriptions_rename-test'
// 主数据：P1 两个模型、P2 一个模型
common.writeCommonProviders({
  providers: [
    {
      name: 'P1',
      apiKey: 'sk-p1',
      baseUrl: 'https://p1.example.com/v1',
      api: 'openai-chat-completions',
      headers: {},
      authHeader: true,
      models: [
        { id: 'm1', name: 'Model 1', contextWindow: 128000 },
        { id: 'm2', name: 'Model 2', contextWindow: 200000 },
      ],
    },
    {
      name: 'P2',
      apiKey: 'sk-p2',
      baseUrl: 'https://p2.example.com/v1',
      api: 'openai-chat-completions',
      headers: {},
      authHeader: true,
      models: [{ id: 'n1', name: 'N1' }],
    },
  ],
})

// 网关配置：直连勾选 + 映射目标都指向 P1
autoroute.writeAutoRouteConfig({
  mode: 'direct',
  selection: [{ provider: 'P1', modelId: 'm1' }, { provider: 'P2', modelId: 'n1' }],
  mappings: [
    {
      alias: 'fast',
      strategy: 'failover',
      models: [
        { provider: 'P1', modelId: 'm2' },
        { provider: 'P2', modelId: 'n1' },
      ],
    },
  ],
})

// 订阅：一条自动关联到 P1、一条手填；dismissed 里同时有 P1 与无关键
store.set(SUBS_ID, {
  _id: SUBS_ID,
  items: [
    { id: 's-auto', provider: 'opencode-go', credentialSource: 'common', commonProvider: 'P1', apiKey: '' },
    { id: 's-manual', provider: 'zai', credentialSource: 'manual', commonProvider: '', apiKey: 'k' },
  ],
  dismissed: ['opencode-go::P1', 'zai::unrelated'],
  _rev: nextRev(),
})

console.log('1. 供应商改名：主数据 + 网关引用 + 订阅关联')
const providerResult = rename.renameCommonProvider('P1', 'P1-renamed')
ok(providerResult && providerResult.name === 'P1-renamed', '返回新名字')
ok(providerResult.providerRefs === 2, '改写 2 处网关引用（直连 + 映射）', `实际 ${providerResult.providerRefs}`)
ok(providerResult.subscriptionRefs === 2, '改写 2 处订阅关联（条目 + dismissed）', `实际 ${providerResult.subscriptionRefs}`)
ok(JSON.stringify(providerResult) === JSON.stringify(JSON.parse(JSON.stringify(providerResult))), '返回值可 JSON 往返')

const afterProvider = common.readCommonProviders().providers
ok(!afterProvider.some((p) => p.name === 'P1'), '旧名字已不存在')
const renamed = afterProvider.find((p) => p.name === 'P1-renamed')
ok(!!renamed, '新名字的供应商存在')
ok((renamed && renamed.models || []).length === 2, '模型跟着供应商一起迁移')
ok(renamed && renamed.models[1] && renamed.models[1].id === 'm2', '模型 ID 与顺序保持不变')
ok(renamed && renamed.apiKey === 'sk-p1', 'API Key 未丢失')

const gateway = autoroute.readAutoRouteConfig()
ok(gateway.selection[0].provider === 'P1-renamed', '直连勾选改写成新名字')
ok(gateway.selection[1].provider === 'P2', '无关勾选保持不变')
ok(gateway.mappings[0].models[0].provider === 'P1-renamed', '映射目标改写成新名字')
ok(gateway.mappings[0].models[1].provider === 'P2', '无关映射目标保持不变')

const resolvedAfterRename = autoroute.resolveAutoRouteModels(gateway)
ok(resolvedAfterRename.length === 2, '改名后网关仍解析出 2 个直连模型', `实际 ${resolvedAfterRename.length}`)
ok(resolvedAfterRename.some((e) => e.model.id === 'm1'), '改名后 m1 仍可路由')
ok(
  gateway.mappings[0].models.every((t) => common.readCommonProviders().providers.some((p) => p.name === t.provider)),
  '改名后映射目标全部可以解析',
)

const subsDoc = store.get(SUBS_ID)
ok(subsDoc.items[0].commonProvider === 'P1-renamed', '订阅自动关联改写成新名字')
ok(subsDoc.items[1].commonProvider === '', '手填条目不受影响')
ok(subsDoc.dismissed.includes('opencode-go::P1-renamed'), 'dismissed 键改写成新名字')
ok(subsDoc.dismissed.includes('zai::unrelated'), '无关 dismissed 键保持不变')
ok(!subsDoc.dismissed.includes('opencode-go::P1'), '旧 dismissed 键已移除')

console.log('2. 跨设备同步：改名后本机凭据接回新名字')
const sanitize = require('../public/preload/services/portable-sanitize.js')
ok(JSON.stringify(renamed.renamedFrom) === JSON.stringify(['P1']), '记录改名历史（renamedFrom）')
const merged = sanitize.mergeLocalSensitive(
  {
    _id: 'agentdeck_common_providers',
    data: {
      providers: [
        { name: 'P1-renamed', renamedFrom: ['P1'], apiKey: '', headers: {}, models: [{ id: 'm1', extraHeaders: {} }] },
      ],
    },
  },
  {
    _id: 'agentdeck_common_providers',
    data: {
      providers: [
        { name: 'P1', apiKey: 'sk-old', headers: { 'X-A': '1' }, models: [{ id: 'm1', extraHeaders: { 'X-M': '2' } }] },
      ],
    },
  },
)
const restored = merged.data.providers[0]
ok(restored.apiKey === 'sk-old', '按 renamedFrom 找回旧名字下的 API Key')
ok(restored.headers['X-A'] === '1', '找回旧名字下的请求头')
ok(restored.models[0].extraHeaders['X-M'] === '2', '模型按 ID 匹配找回 extraHeaders')

console.log('3. 模型改 ID：网关直连与映射一起迁移')
const modelResult = rename.renameCommonModel('P1-renamed', 'm1', 'm1-next')
ok(modelResult && modelResult.id === 'm1-next', '返回新模型 ID')
ok(modelResult.modelRefs === 1, '改写 1 处直连引用', `实际 ${modelResult.modelRefs}`)
const gateway2 = autoroute.readAutoRouteConfig()
ok(gateway2.selection[0].modelId === 'm1-next', '直连勾选改写成新模型 ID')
const renamedModels = common.readCommonProviders().providers.find((p) => p.name === 'P1-renamed').models
ok(renamedModels.some((m) => m.id === 'm1-next') && !renamedModels.some((m) => m.id === 'm1'), '主数据模型 ID 已更新')
ok(autoroute.resolveAutoRouteModels(gateway2).some((e) => e.model.id === 'm1-next'), '改 ID 后仍可路由')

const mappingResult = rename.renameCommonModel('P1-renamed', 'm2', 'm2-next')
ok(mappingResult.modelRefs === 1, '改写 1 处映射引用', `实际 ${mappingResult.modelRefs}`)
ok(autoroute.readAutoRouteConfig().mappings[0].models[0].modelId === 'm2-next', '映射目标改写成新模型 ID')

console.log('4. 非法改名：查重与不存在')
throws(() => rename.renameCommonProvider('P2', 'P1-renamed'), '改成已存在的供应商名被拒绝')
throws(() => rename.renameCommonProvider('nope', 'whatever'), '不存在的供应商被拒绝')
throws(() => rename.renameCommonProvider('P2', ''), '空名字被拒绝')
throws(() => rename.renameCommonModel('P1-renamed', 'missing', 'x'), '不存在的模型 ID 被拒绝')
throws(() => rename.renameCommonModel('P1-renamed', 'm1-next', 'm2-next'), '改成已存在的模型 ID 被拒绝')
throws(() => rename.renameCommonModel('nope', 'm1', 'm2'), '不存在的供应商被拒绝（模型）')
ok(
  common.readCommonProviders().providers.find((p) => p.name === 'P2').models.length === 1,
  '被拒绝的操作没有写坏数据',
)

console.log('5. 从未开过网关：改名不创建网关配置')
const autorouteIds = [...store.keys()].filter((id) => id.startsWith('agentdeck_autoroute_config'))
for (const id of autorouteIds) store.delete(id)
rename.renameCommonProvider('P2', 'P2-renamed')
const stillMissing = [...store.keys()].filter((id) => id.startsWith('agentdeck_autoroute_config'))
ok(stillMissing.length === 0, '无网关配置时不生成新文档', stillMissing.join(', '))

fs.rmSync(home, { recursive: true, force: true })
console.log(`\n通过 ${passed} / ${passed + failed}`)
if (failed) process.exit(1)
