// 新增订阅适配器（providers/目录）的存取与刷新回归：node tests/smoke-subscription-extra.cjs
//
// 覆盖：
//   1. getProviders 暴露 extraFields / discoverable，不泄露实现细节
//   2. addSubscription 把 extraFields 加密落库，getSubscriptions 只回 extraFilled / extraPublic
//   3. updateSubscription 留空表示沿用已存 extra；显式改了才覆盖
//   4. refreshOne 把 extraFields 明文传给适配器，并且 select 型字段不加密
// 全部用假适配器替换真实网络调用，不联网。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-extra-home-'))
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-extra-data-'))
process.env.AGENTDECK_DATA_DIR = DATA

const docs = new Map()
global.window = {
  utools: {
    getPath: () => HOME,
    getNativeId: () => 'extra-test',
    shellOpenPath() {},
    shellOpenExternal() {},
    copyText() {},
    showOpenDialog: () => null,
    setFeature() {},
    removeFeature() {},
    getFeatures: () => [],
    onPluginEnter() {},
    onPluginOut() {},
    db: {
      get: (id) => docs.get(id) || null,
      put: (doc) => {
        docs.set(doc._id, { ...doc, _rev: `1-${Date.now()}` })
        return { ok: true }
      },
      remove: (id) => {
        docs.delete(id)
        return { ok: true }
      },
      allDocs: () => ({ rows: [...docs.values()] }),
    },
  },
}

// 用假适配器替换 providers/index.js 的登记表，避免依赖真实网络。
const providersDir = path.join(__dirname, '../public/preload/services/providers')
const indexPath = path.join(providersDir, 'index.js')
const realIndex = fs.readFileSync(indexPath, 'utf8')
const stub = `module.exports = { ADAPTERS: [{
  id: 'fake', label: 'Fake', authKind: 'apiKey', loginUrl: 'https://example.test',
  localStorageOrigins: ['fake.local'],
  localStorageKeys: ['session'],
  extraFields: [
    { key: 'region', labelKey: 'commonApp.subscription.field.region', type: 'select', secret: false, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    { key: 'secret2', labelKey: 'commonApp.subscription.field.webToken', type: 'password', secret: true }
  ],
  async fetchUsage(credential, extra, ctx) {
    if (!credential) throw ctx.makeError(ctx.ERR_NO_KEY, 'no key')
    global.__lastExtra = extra
    global.__lastCred = credential
    if (global.__rejectStored && credential === 'k-123') throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'expired')
    const snapshot = { account: { email: 'a@b.test' }, plan: 'P', windows: [ctx.window({ key: 'session', usedPercent: 10 })] }
    if (credential === 'old-cred') snapshot.renewedCredential = 'new-cred'
    else if (credential === 'new-cred') snapshot.renewedCredential = 'new-cred-2'
    return snapshot
  }
}] }`
fs.writeFileSync(indexPath, stub)
process.on('exit', () => fs.writeFileSync(indexPath, realIndex))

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

const subs = require('../public/preload/services/subscriptions')

;(async () => {
  console.log('1. getProviders')
  const providers = subs.getProviders()
  const fake = providers.find((p) => p.id === 'fake')
  ok(!!fake, '暴露新增适配器')
  ok(fake.discoverableCredential === true, '声明可从浏览器 localStorage 读取主凭证')
  ok(fake.extraFields.length === 2, 'extraFields 透出')
  ok(fake.extraFields[0].secret === false && fake.extraFields[0].type === 'select', 'select 字段标记非敏感')

  console.log('2. addSubscription 存取 extra')
  subs._internal.setConsentForTest(true)
  const item = await subs.addSubscription({
    provider: 'fake',
    label: 'Fake',
    apiKey: 'k-123',
    extra: { region: 'b', secret2: 's-456' },
  })
  ok(!!item.id, '创建成功')
  ok(global.__lastExtra.region === 'b' && global.__lastExtra.secret2 === 's-456', '适配器收到明文 extra')
  ok(JSON.stringify(item.extraPublic) === JSON.stringify({ region: 'b' }), 'publicItem 只回显非敏感 extra')
  ok(Array.isArray(item.extraFilled) && item.extraFilled.includes('secret2') && item.extraFilled.includes('region'), 'extraFilled 标出已存字段')
  ok(!JSON.stringify(item).includes('s-456'), '对外结构不含明文 secret')

  const doc = [...docs.values()].find((d) => (d.items || []).some((i) => i.id === item.id))
  const stored = doc.items.find((i) => i.id === item.id)
  ok(stored.extra && stored.extra.secret2 && !stored.extra.secret2.includes('s-456'), 'secret2 加密落库')

  console.log('3. updateSubscription 留空沿用')
  await subs.updateSubscription({ id: item.id, label: 'Renamed' })
  ok(global.__lastExtra.region === 'b' && global.__lastExtra.secret2 === 's-456', '未传 extra 时沿用已存值')
  await subs.updateSubscription({ id: item.id, label: 'Renamed', extra: { region: 'a' } })
  ok(global.__lastExtra.region === 'a', '显式改 region 生效')
  ok(global.__lastExtra.secret2 === 's-456', '未传的 secret2 沿用旧值')

  console.log('4. renewedCredential 回写')
  const rotated = await subs.addSubscription({ provider: 'fake', label: 'Rotate', apiKey: 'old-cred' })
  ok(global.__lastCred === 'old-cred', '首次用粘贴凭证查询')
  ok(!JSON.stringify(rotated).includes('new-cred'), '对外结构不含 renewedCredential 原文')
  ok(!rotated.snapshot || !Object.prototype.hasOwnProperty.call(rotated.snapshot, 'renewedCredential'), '快照不含 renewedCredential 字段')
  await subs.refreshSubscription(rotated.id)
  ok(global.__lastCred === 'new-cred', 'add 时轮换的新凭证已落库并用于刷新')
  await subs.refreshSubscription(rotated.id)
  ok(global.__lastCred === 'new-cred-2', 'refresh 时再次轮换也会回写')

  console.log('5. 存储凭证失效时自动回读浏览器 localStorage')
  global.__rejectStored = true
  subs._internal.clearCaptureCache()
  const scanPayloads = []
  subs._internal.setLocalStorageScanner(async (payload) => {
    scanPayloads.push(payload)
    return { values: [{ browser: 'Chrome', origin: 'https://fake.local', key: 'session', value: 'fresh-cred' }], scanned: ['Chrome'] }
  })
  const recovered = await subs.refreshSubscription(item.id)
  ok(global.__lastCred === 'fresh-cred', '401 后自动回读浏览器新凭证并重试')
  ok(scanPayloads.length === 1 && scanPayloads[0].origins[0] === 'fake.local', '扫描参数来自适配器声明的 origin')
  ok(!JSON.stringify(recovered).includes('fresh-cred'), '自动回读的凭证不进入公开快照')
  global.__rejectStored = false
  await subs.refreshSubscription(item.id)
  ok(global.__lastCred === 'fresh-cred', '回读到的凭证已加密落库供下次刷新使用')

  console.log('6. 新建留空时自动从浏览器 localStorage 读取')
  subs._internal.clearCaptureCache()
  const autoAdded = await subs.addSubscription({ provider: 'fake', label: 'Auto', apiKey: '' })
  ok(!!autoAdded.id, '留空 Key 也能创建订阅')
  ok(global.__lastCred === 'fresh-cred', '新建时自动读取浏览器 localStorage 凭证')

  console.log(`\n${failed === 0 ? '✅' : '❌'} passed=${passed} failed=${failed}`)
  process.exit(failed === 0 ? 0 : 1)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
