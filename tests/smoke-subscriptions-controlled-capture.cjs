// 受控凭证读取回归：凭证读取与落盘留在 preload，页面只拿状态 / 用量结果，不接触明文。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-controlled-home-'))
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-controlled-data-'))
process.env.AGENTDECK_DATA_DIR = DATA
process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const docs = new Map()
global.window = {
  utools: {
    getPath: () => HOME,
    getNativeId: () => 'controlled-test',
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

const providersDir = path.join(__dirname, '../public/preload/services/providers')
const indexPath = path.join(providersDir, 'index.js')
const realIndex = fs.readFileSync(indexPath, 'utf8')
const stub = `module.exports = { ADAPTERS: [
  {
    id: 'fake-cookie', label: 'Fake Cookie', authKind: 'cookie', loginUrl: 'https://fake-cookie.test',
    cookieHosts: ['fake-cookie.test'], cookieNames: ['sid'],
    async fetchUsage(credential) {
      global.__lastCookieCred = credential
      return { account: { email: 'cookie@test' }, plan: 'P', windows: [] }
    },
  },
  {
    id: 'fake-local', label: 'Fake Local', authKind: 'apiKey', loginUrl: 'https://fake-local.test',
    localStorageOrigins: ['fake-local.test'], localStorageKeys: ['session'],
    async fetchUsage(credential) {
      global.__lastLocalCred = credential
      return { account: { email: 'local@test' }, plan: 'P', windows: [] }
    },
  },
] }`
fs.writeFileSync(indexPath, stub)
process.on('exit', () => fs.writeFileSync(indexPath, realIndex))

let cookieValue = 'old-cookie-secret'
let localValue = 'old-local-secret'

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
const parse = subs._internal
parse.setConsentForTest(true)
parse.setCaptureScanner(async () => ({
  cookies: [{ browser: 'Chrome', host: 'fake-cookie.test', name: 'sid', value: cookieValue }],
  appBound: false,
  supported: true,
  scanned: ['Chrome'],
  keychainBlocked: '',
}))
parse.setLocalStorageScanner(async () => ({
  values: [{ browser: 'Edge', origin: 'https://fake-local.test', key: 'session', value: localValue }],
}))

;(async () => {
  console.log('1. Cookie 探测不泄露明文；保存由 preload 内部读取')
  const cookieProbe = await subs.probeCookie('fake-cookie')
  ok(cookieProbe.found === true && cookieProbe.browser === 'Chrome', 'Cookie 探测拿到状态')
  ok(!('header' in cookieProbe), 'Cookie 探测不含 header')
  ok(!JSON.stringify(cookieProbe).includes(cookieValue), 'Cookie 探测不含 Cookie 明文')

  const addedCookie = await subs.addSubscription({ provider: 'fake-cookie', label: 'Cookie' })
  ok(global.__lastCookieCred === `sid=${cookieValue}`, 'addSubscription 在 preload 内部读取 Cookie 并查用量')
  ok(!JSON.stringify(addedCookie).includes(cookieValue), 'addSubscription 对外结果不含 Cookie 明文')

  cookieValue = 'new-cookie-secret'
  parse.clearCaptureCache()
  const updatedCookie = await subs.updateSubscription({ id: addedCookie.id, useBrowserCookie: true })
  ok(global.__lastCookieCred === 'sid=new-cookie-secret', 'updateSubscription(useBrowserCookie) 在内部读取新 Cookie')
  ok(!JSON.stringify(updatedCookie).includes(cookieValue), 'updateSubscription 对外结果不含 Cookie 明文')
  const storedCookieDoc = [...docs.values()].find((d) => (d.items || []).some((i) => i.id === addedCookie.id))
  ok(
    storedCookieDoc && !JSON.stringify(storedCookieDoc).includes(cookieValue),
    'Cookie 落盘是密文，不含明文',
  )

  console.log('2. localStorage 平台/主凭证探测不泄露明文；保存由 preload 内部读取')
  const localProbe = await subs.probePlatformToken('fake-local')
  ok(localProbe.found === true && localProbe.browser === 'Edge', 'localStorage 探测拿到状态')
  ok(!('token' in localProbe), 'localStorage 探测不含 token')
  ok(!JSON.stringify(localProbe).includes(localValue), 'localStorage 探测不含 token 明文')

  const addedLocal = await subs.addSubscription({
    provider: 'fake-local',
    label: 'Local',
    useBrowserCredential: true,
  })
  ok(global.__lastLocalCred === localValue, 'addSubscription(useBrowserCredential) 在内部读取 localStorage 凭证')
  ok(!JSON.stringify(addedLocal).includes(localValue), 'addSubscription 对外结果不含 localStorage 明文')

  localValue = 'new-local-secret'
  parse.clearCaptureCache()
  const updatedLocal = await subs.updateSubscription({
    id: addedLocal.id,
    useBrowserCredential: true,
  })
  ok(global.__lastLocalCred === 'new-local-secret', 'updateSubscription(useBrowserCredential) 在内部读取新凭证')
  ok(!JSON.stringify(updatedLocal).includes(localValue), 'updateSubscription 对外结果不含 localStorage 明文')

  console.log('3. 撤销授权后拒绝所有受控读取')
  subs.revokeSubscriptionConsent()
  let code = ''
  try {
    await subs.updateSubscription({ id: addedCookie.id, useBrowserCookie: true })
  } catch (e) {
    code = e.code || ''
  }
  ok(code === 'disabled', '撤销后 updateSubscription 读取 Cookie 被拒绝')
  code = ''
  try {
    await subs.probePlatformToken('fake-local')
  } catch (e) {
    code = e.code || ''
  }
  ok(code === 'disabled', '撤销后 probePlatformToken 被拒绝')

  fs.rmSync(HOME, { recursive: true, force: true })
  fs.rmSync(DATA, { recursive: true, force: true })
  console.log(`\n${failed === 0 ? '✅' : '❌'} passed=${passed} failed=${failed}`)
  process.exit(failed === 0 ? 0 : 1)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
