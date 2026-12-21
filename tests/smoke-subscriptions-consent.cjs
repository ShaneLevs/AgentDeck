// 订阅用量授权与凭证边界测试：
//   1. 未授权时拒绝读取 Cookie / 平台登录态，也不扫描本机浏览器；
//   2. 启用必须经过 preload 原生确认框（说明目标站点与读取用途），页面不能直接写布尔值伪造授权；
//   3. 页面可调用的探测接口只返回状态与浏览器名，不返回 Cookie / token 明文；
//   4. 撤销授权后清除探测缓存，重新启用会重新扫描，不会复用撤销前的明文缓存。
process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'
const store = new Map()
let rev = 0
let cookieScans = 0
let localStorageScans = 0
let confirmResult = true
const dialogs = []

globalThis.__AGENTDECK_NATIVE_CONFIRM__ = ({ title, message }) => {
  dialogs.push({ title, message })
  return confirmResult
}

global.window = {
  utools: {
    getNativeId: () => 'consent-native',
    db: {
      get: (id) => {
        const doc = store.get(String(id))
        return doc ? JSON.parse(JSON.stringify(doc)) : null
      },
      put: (doc) => {
        const cur = store.get(doc._id)
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, name: 'conflict' }
        store.set(doc._id, { ...doc, _rev: `${++rev}-x` })
        return { ok: true }
      },
      remove: (id) => {
        store.delete(typeof id === 'object' ? id._id : id)
        return { ok: true }
      },
    },
    shellOpenExternal: () => {},
    showOpenDialog: () => null,
  },
}

require.cache[require.resolve('../public/preload/services/browser-cookies.js')] = {
  id: 'browser-cookies-stub',
  filename: 'browser-cookies-stub',
  loaded: true,
  exports: {
    findCookies: () => {
      cookieScans += 1
      return { cookies: [], appBound: false, supported: true, scanned: [], keychainBlocked: '' }
    },
    inspectDir: () => ({ ok: false, kind: 'unknown' }),
  },
}

const subs = require('../public/preload/services/subscriptions')
const parse = subs._internal
const SECRET_COOKIE_VALUE = 'abc-secret-session-value'
const SECRET_TOKEN = 'tok-abc-secret'

parse.setCaptureScanner(async () => {
  cookieScans += 1
  return {
    cookies: [
      {
        browser: 'ego lite',
        host: 'open-design.ai',
        name: '__Secure-better-auth.session_token',
        value: SECRET_COOKIE_VALUE,
      },
    ],
    appBound: false,
    supported: true,
    scanned: ['ego lite'],
    keychainBlocked: '',
  }
})
parse.setLocalStorageScanner(async () => {
  localStorageScans += 1
  return {
    values: [
      {
        browser: 'Chrome',
        origin: 'https://platform.deepseek.com',
        key: 'userToken',
        value: `{"value":"${SECRET_TOKEN}"}`,
      },
    ],
  }
})

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`)
  }
}

const errorCodeOf = async (fn) => {
  try {
    await fn()
    return ''
  } catch (e) {
    return e.code || 'no_code'
  }
}

;(async () => {
  const initial = subs.getSubscriptionConsent()
  ok(initial.enabled === false && initial.answered === false, '首次使用默认未授权')

  ok((await errorCodeOf(() => parse.captureCookie('open-design'))) === 'disabled', '未授权时读取 Cookie 被拒绝')
  ok((await errorCodeOf(() => subs.probeCookie('open-design'))) === 'disabled', '未授权时页面探测 Cookie 也被拒绝')
  ok(cookieScans === 0, '未授权时没有扫描本机浏览器')

  confirmResult = false
  const declined = await subs.requestSubscriptionConsent()
  ok(declined.enabled === false && declined.answered === true, '原生确认框拒绝后不启用授权')
  ok(dialogs.length === 1, '启用请求触发一次 preload 原生确认框')
  ok(dialogs[0].message.includes('Open Design'), '确认框说明目标站点名称')
  ok(dialogs[0].message.includes('open-design.ai'), '确认框说明目标站点域名')
  ok(
    dialogs[0].message.includes('订阅用量') || dialogs[0].message.includes('用量'),
    '确认框说明读取用途是查询订阅用量',
  )
  ok(cookieScans === 0, '拒绝后没有扫描本机浏览器')

  confirmResult = true
  const enabled = await subs.requestSubscriptionConsent()
  ok(enabled.enabled === true && enabled.answered === true, '用户确认后授权生效并留痕')
  ok(dialogs.length === 2, '再次申请启用会重新弹原生确认框')

  const cookieProbe = await subs.probeCookie('open-design')
  ok(cookieProbe.found === true && cookieProbe.browser === 'ego lite', 'Cookie 探测返回命中状态与浏览器名')
  ok(!('header' in cookieProbe), 'Cookie 探测结果不包含 Cookie 头')
  ok(!JSON.stringify(cookieProbe).includes(SECRET_COOKIE_VALUE), 'Cookie 探测结果不含 Cookie 明文')
  ok(cookieScans === 1, '授权后可以扫描本机浏览器')

  const platformProbe = await subs.probePlatformToken('deepseek')
  ok(platformProbe.found === true && platformProbe.browser === 'Chrome', '平台登录态探测返回命中状态与浏览器名')
  ok(!('token' in platformProbe), '平台登录态探测结果不包含 token')
  ok(!JSON.stringify(platformProbe).includes(SECRET_TOKEN), '平台登录态探测结果不含 token 明文')
  ok(localStorageScans === 1, '授权后可以扫描本机 localStorage')

  await subs.probeCookie('open-design')
  ok(cookieScans === 1, '30 秒内成功探测命中缓存')

  const revoked = subs.revokeSubscriptionConsent()
  ok(revoked.enabled === false && revoked.answered === true, '撤销后关闭授权并保留已回答状态')
  ok((await errorCodeOf(() => parse.captureCookie('open-design'))) === 'disabled', '撤销后读取 Cookie 被拒绝')

  confirmResult = true
  await subs.requestSubscriptionConsent()
  ok(dialogs.length === 3, '撤销后重新启用仍需原生确认')
  await subs.probeCookie('open-design')
  ok(cookieScans === 2, '撤销授权会清除探测缓存，重新启用后必须重新扫描')

  console.log(`\n通过 ${passed} / ${passed + failed}`)
  if (failed) process.exit(1)
})()
