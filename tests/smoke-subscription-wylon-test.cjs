// Wylon 订阅适配器冒烟测试：node tests/smoke-subscription-wylon-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，覆盖 plan-overview 解析、凭证归一化、
// 到期/401 时 refreshToken 换新（含轮换后的新 refreshToken 写回）、以及错误码分类。
const assert = require('node:assert')

process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')
const adapter = require('../public/preload/services/providers/wylon')

const OVERVIEW_URL = 'https://dashboard.wylon.cn/v1/plan-overview'
const ME_URL = 'https://dashboard.wylon.cn/v1/me'
const REFRESH_URL = 'https://dashboard.wylon.cn/v1/auth/tokens:refresh'

const ctx = {
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  percentOf: core.percentOf,
  clampPercent: core.clampPercent,
  millisToIso: core.millisToIso,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_EMPTY: core.ERR_EMPTY,
  ERR_NO_KEY: core.ERR_NO_KEY,
  ERR_NO_PLAN: core.ERR_NO_PLAN,
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (payload) => `${b64({ alg: 'none' })}.${b64(payload)}.sig`
const ACCESS = jwt({ token_type: 'access', exp: Math.floor(Date.now() / 1000) + 3600 })
const REFRESH = jwt({ token_type: 'refresh', exp: Math.floor(Date.now() / 1000) + 86400 })

const overviewBody = {
  subscription: {
    subscription_id: 'sub_1',
    state: 'ACTIVE',
    paid_through_at: '2027-01-07T16:58:26.344715Z',
  },
  period: {
    activated_at: '2026-12-07T16:58:26.344715Z',
    expires_at: '2027-01-07T16:58:26.344715Z',
  },
  plan: { plan_id: 'plan_1', name: '个人版' },
  credits: {
    quotas: [
      {
        quota_id: 'quota_1',
        window_kind: 'MONTH',
        base_limit: '7600.000000000000',
        balance: '6131.358224000000',
        starts_at: '2026-12-07T16:58:26.344715Z',
        expires_at: '2027-01-07T16:58:26.344715Z',
        reset_at: '2026-12-15T10:15:30.652528Z',
      },
    ],
  },
}

const res = (body, status = 200) => ({ status, headers: {}, body, text: body ? JSON.stringify(body) : '' })

const makeCtx = (handler) => {
  const calls = []
  return {
    calls,
    fake: {
      ...ctx,
      requestJsonRaw: async (url, headers, options) => {
        calls.push({ url, headers, options })
        return handler(url, headers, options, calls)
      },
    },
  }
}

const defaultHandler = (url) => {
  if (url === OVERVIEW_URL) return res(overviewBody)
  if (url === ME_URL) return res({ user: { display_name: 'Fd7guk91', username: 'Fd7guk91', email: '' } })
  return res(null, 404)
}

;(async () => {
  let failures = 0
  const check = async (name, fn) => {
    try {
      await fn()
      console.log(`✓ ${name}`)
    } catch (e) {
      failures += 1
      console.error(`✗ ${name}\n  ${e.stack || e.message}`)
    }
  }

  await check('登记信息与 localStorage 自动读取声明', async () => {
    assert.strictEqual(adapter.id, 'wylon')
    assert.strictEqual(adapter.label, 'Wylon')
    assert.strictEqual(adapter.authKind, 'apiKey')
    assert.strictEqual(adapter.loginUrl, 'https://dashboard.wylon.cn/token-plan/overview')
    assert.deepStrictEqual(adapter.localStorageOrigins, ['dashboard.wylon.cn'])
    assert.deepStrictEqual(adapter.localStorageKeys, ['neo-dashboard-auth-session'])
    assert.strictEqual(adapter.credentialLabelKey, 'commonApp.subscription.field.wylonSession')
    assert.strictEqual(adapter.credentialPlaceholderKey, 'commonApp.subscription.field.wylonSessionPlaceholder')
    assert.strictEqual(adapter.credentialHintKey, 'commonApp.subscription.field.wylonSessionHint')
  })

  await check('凭证归一化：整段 JSON / 裸 token / Bearer / 两行拼接 / 非法输入', async () => {
    const fromJson = adapter.parseCredential(
      JSON.stringify({ accessToken: ACCESS, refreshToken: REFRESH, expiredAt: '2026-12-20T05:50:27Z' }),
    )
    assert.deepStrictEqual(fromJson, {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiredAt: '2026-12-20T05:50:27Z',
    })
    const snake = adapter.parseCredential(
      JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH, expired_at: '2026-12-20T05:50:27Z' }),
    )
    assert.strictEqual(snake.accessToken, ACCESS)
    assert.strictEqual(snake.refreshToken, REFRESH)
    assert.strictEqual(snake.expiredAt, '2026-12-20T05:50:27Z')

    assert.deepStrictEqual(adapter.parseCredential(ACCESS), {
      accessToken: ACCESS,
      refreshToken: '',
      expiredAt: '',
    })
    assert.strictEqual(adapter.parseCredential(`Bearer ${ACCESS}`).accessToken, ACCESS)
    const pair = adapter.parseCredential(`${ACCESS}\n${REFRESH}`)
    assert.strictEqual(pair.accessToken, ACCESS)
    assert.strictEqual(pair.refreshToken, REFRESH)

    assert.strictEqual(adapter.parseCredential(''), null)
    assert.strictEqual(adapter.parseCredential('   '), null)
    assert.strictEqual(adapter.parseCredential('{'), null)
    assert.strictEqual(adapter.parseCredential(JSON.stringify({ hello: 'world' })), null)
  })

  await check('解析 plan-overview：月度 credits 已用/剩余/重置时间（忽略 reset_at）', async () => {
    const parsed = adapter.parseOverview(overviewBody, ctx)
    assert.strictEqual(parsed.plan, '个人版')
    assert.strictEqual(parsed.status, 'ACTIVE')
    assert.strictEqual(parsed.windows.length, 1)
    const w = parsed.windows[0]
    assert.strictEqual(w.key, 'month')
    assert.strictEqual(w.labelKey, 'credits')
    assert.strictEqual(w.limit, 7600)
    assert.strictEqual(w.remaining, 6131.358224)
    assert.ok(Math.abs(w.used - 1468.641776) < 1e-6)
    assert.ok(Math.abs(w.percent - 19.3242865) < 0.001)
    assert.ok(Math.abs(w.remainingPercent - 80.6757135) < 0.001)
    assert.strictEqual(w.resetsAt, new Date('2027-01-07T16:58:26.344715Z').toISOString())
    assert.strictEqual(parsed.periodStart, new Date('2026-12-07T16:58:26.344715Z').toISOString())
    assert.strictEqual(parsed.periodEnd, w.resetsAt)
  })

  await check('fetchUsage：整段会话 JSON 查询概览 + 账号信息', async () => {
    const credential = JSON.stringify({
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiredAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    })
    const { fake, calls } = makeCtx(defaultHandler)
    const result = await adapter.fetchUsage(credential, {}, fake)
    assert.strictEqual(result.plan, '个人版')
    assert.strictEqual(result.account.name, 'Fd7guk91')
    assert.strictEqual(result.windows.length, 1)
    assert.ok(calls.some((c) => c.url === OVERVIEW_URL && c.headers.Authorization === `Bearer ${ACCESS}`))
    assert.ok(!calls.some((c) => c.url === REFRESH_URL), '有效 accessToken 不应刷新')
    assert.ok(!result.renewedCredential, '未刷新时不带 renewedCredential')
  })

  await check('accessToken 临近到期但未过期：直接使用，不提前抢 refreshToken', async () => {
    let refreshed = false
    const { fake, calls } = makeCtx((url) => {
      if (url === REFRESH_URL) refreshed = true
      return defaultHandler(url)
    })
    const credential = JSON.stringify({
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiredAt: new Date(Date.now() + 30 * 1000).toISOString(),
    })
    const result = await adapter.fetchUsage(credential, {}, fake)
    assert.strictEqual(result.windows.length, 1)
    assert.strictEqual(refreshed, false, '未过期不应主动刷新')
    assert.ok(!calls.some((c) => c.url === REFRESH_URL))
  })

  await check('expiredAt 到期：先 refresh 再查询，并返回轮换后的 renewedCredential', async () => {
    const newAccess = jwt({ token_type: 'access', exp: Math.floor(Date.now() / 1000) + 7200 })
    const newRefresh = jwt({ token_type: 'refresh', exp: Math.floor(Date.now() / 1000) + 86400 * 2 })
    const { fake, calls } = makeCtx((url) => {
      if (url === REFRESH_URL) {
        return res({
          access_token: newAccess,
          refresh_token: newRefresh,
          expired_at: '2026-12-20T07:00:00Z',
        })
      }
      if (url === OVERVIEW_URL) return res(overviewBody)
      if (url === ME_URL) return res({ user: { username: 'u' } })
      return res(null, 404)
    })
    const credential = JSON.stringify({
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiredAt: '2020-01-01T00:00:00Z',
    })
    const result = await adapter.fetchUsage(credential, {}, fake)
    assert.strictEqual(result.windows[0].remainingPercent > 80, true)
    const refreshCall = calls.find((c) => c.url === REFRESH_URL)
    assert.ok(refreshCall, '应调用 refresh')
    assert.strictEqual(refreshCall.options.method, 'POST')
    assert.strictEqual(refreshCall.options.body, JSON.stringify({ refresh_token: REFRESH }))
    assert.strictEqual(refreshCall.headers['Content-Type'], 'application/json')
    const overviewCall = calls.find((c) => c.url === OVERVIEW_URL)
    assert.strictEqual(overviewCall.headers.Authorization, `Bearer ${newAccess}`)
    const renewed = JSON.parse(result.renewedCredential)
    assert.strictEqual(renewed.accessToken, newAccess)
    assert.strictEqual(renewed.refreshToken, newRefresh)
    assert.strictEqual(renewed.expiredAt, '2026-12-20T07:00:00Z')
  })

  await check('概览 401：用 refreshToken 换新后重试一次（refresh 响应兼容 data 信封）', async () => {
    const newAccess = jwt({ token_type: 'access', exp: Math.floor(Date.now() / 1000) + 7200 })
    let overviewCalls = 0
    const { fake, calls } = makeCtx((url) => {
      if (url === OVERVIEW_URL) {
        overviewCalls += 1
        return overviewCalls === 1 ? res(null, 401) : res(overviewBody)
      }
      if (url === REFRESH_URL) {
        return res({ data: { access_token: newAccess, refresh_token: REFRESH } })
      }
      if (url === ME_URL) return res({ user: {} })
      return res(null, 404)
    })
    const credential = JSON.stringify({
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiredAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    })
    const result = await adapter.fetchUsage(credential, {}, fake)
    assert.strictEqual(overviewCalls, 2)
    assert.strictEqual(calls.find((c) => c.url === OVERVIEW_URL && c.headers.Authorization === `Bearer ${newAccess}`) !== undefined, true)
    assert.strictEqual(JSON.parse(result.renewedCredential).refreshToken, REFRESH)
  })

  await check('refresh 也 401 → unauthorized；429 → rate_limited；500 → http', async () => {
    const expired = JSON.stringify({ accessToken: ACCESS, refreshToken: REFRESH, expiredAt: '2020-01-01T00:00:00Z' })
    const denied = makeCtx((url) => (url === REFRESH_URL ? res(null, 401) : res(overviewBody))).fake
    await assert.rejects(() => adapter.fetchUsage(expired, {}, denied), (e) => e.code === ctx.ERR_UNAUTHORIZED)

    const valid = JSON.stringify({ accessToken: ACCESS, refreshToken: REFRESH, expiredAt: new Date(Date.now() + 3600 * 1000).toISOString() })
    const limited = makeCtx((url) => (url === OVERVIEW_URL ? res(null, 429) : res({ user: {} }))).fake
    await assert.rejects(() => adapter.fetchUsage(valid, {}, limited), (e) => e.code === ctx.ERR_RATE_LIMITED)

    const broken = makeCtx((url) => (url === OVERVIEW_URL ? res(null, 500) : res({ user: {} }))).fake
    await assert.rejects(() => adapter.fetchUsage(valid, {}, broken), (e) => e.code === ctx.ERR_HTTP)
  })

  await check('空凭证 → no_key；无套餐额度 → no_plan；空响应 → empty', async () => {
    const noNet = makeCtx(() => {
      throw new Error('should not call network')
    }).fake
    await assert.rejects(() => adapter.fetchUsage('  ', {}, noNet), (e) => e.code === ctx.ERR_NO_KEY)

    const empty = makeCtx((url) => (url === OVERVIEW_URL ? res({ subscription: null, plan: null, credits: { quotas: [] } }) : res({}))).fake
    await assert.rejects(() => adapter.fetchUsage(ACCESS, {}, empty), (e) => e.code === ctx.ERR_NO_PLAN)

    const blank = makeCtx((url) => (url === OVERVIEW_URL ? res(null, 200) : res({}))).fake
    await assert.rejects(() => adapter.fetchUsage(ACCESS, {}, blank), (e) => e.code === ctx.ERR_EMPTY)
  })

  if (failures) {
    console.error(`\n${failures} 项失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
})()
