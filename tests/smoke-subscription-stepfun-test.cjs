// StepFun 订阅适配器冒烟测试：node tests/smoke-subscription-stepfun-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，覆盖 Coding Plan / Token Plan 两种窗口、
// Oasis-Token 归一化、以及 access 半段过期时用 refresh 半段换新再重试。
const assert = require('node:assert')

process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')
const adapter = require('../public/preload/services/providers/stepfun')

const ctx = {
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  percentOf: core.percentOf,
  millisToIso: core.millisToIso,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_EMPTY: core.ERR_EMPTY,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_NO_KEY: core.ERR_NO_KEY,
  ERR_NETWORK: core.ERR_NETWORK,
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (payload) => `${b64({ alg: 'none' })}.${b64(payload)}.sig`
const TOKEN = `${jwt({ sub: 'access' })}...${jwt({ device_id: 'dev-abc' })}`

const RATE_URL = 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit'
const PLAN_URL = 'https://platform.stepfun.com/api/step.openapi.devcenter.Dashboard/GetStepPlanStatus'
const REFRESH_URL = 'https://platform.stepfun.com/passport/proto.api.passport.v1.PassportService/RefreshToken'

const codingBody = {
  status: 1,
  five_hour_usage_left_rate: 0.75,
  weekly_usage_left_rate: 0.6,
  five_hour_usage_reset_time: 1767330000,
  weekly_usage_reset_time: 1767900000,
}
const creditBody = {
  status: 1,
  plan_family: 2,
  plan_credit_rate_limit: {
    credit_buckets: [
      { credit_total: 100, credit_residual: 40 },
      { credit_total: 50, credit_residual: 10 },
    ],
    subscription_credit_reset_time: 1767330000,
  },
}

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

const res = (body, status = 200) => ({ status, headers: {}, body, text: body ? JSON.stringify(body) : '' })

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

  await check('登记信息', async () => {
    assert.strictEqual(adapter.id, 'stepfun')
    assert.strictEqual(adapter.authKind, 'cookie')
    assert.deepStrictEqual(adapter.cookieHosts, ['platform.stepfun.com'])
    assert.deepStrictEqual(adapter.cookieNames, ['Oasis-Token'])
  })

  await check('Oasis-Token 归一化', async () => {
    assert.strictEqual(adapter.normalizeToken(`Oasis-Token: ${TOKEN}`), TOKEN)
    assert.strictEqual(adapter.normalizeToken(`foo=1; Oasis-Token=${TOKEN}; bar=2`), TOKEN)
    assert.strictEqual(adapter.normalizeToken(`Oasis-Token=${TOKEN}`), TOKEN)
    assert.strictEqual(adapter.normalizeToken('bad;value'), '')
    assert.strictEqual(adapter.normalizeToken(''), '')
  })

  await check('device_id 从 refresh 半段解码，坏 JWT 回退默认值', async () => {
    assert.strictEqual(adapter.deviceId(TOKEN), 'dev-abc')
    assert.strictEqual(adapter.deviceId('not-a-jwt'), 'c8a1002d2c457e758785a9979832217c7c0b884c')
  })

  await check('Coding Plan：session / week 窗口', async () => {
    const { fake, calls } = makeCtx((url) =>
      url === RATE_URL ? res(codingBody) : res({ status: 1, subscription: { name: 'Coding Pro' } }),
    )
    const result = await adapter.fetchUsage(TOKEN, {}, fake)
    assert.deepStrictEqual(result.windows.map((w) => w.key), ['session', 'week'])
    assert.strictEqual(result.windows[0].percent, 25)
    assert.strictEqual(result.windows[0].remainingPercent, 75)
    assert.strictEqual(result.windows[0].resetsAt, new Date(1767330000 * 1000).toISOString())
    assert.strictEqual(result.windows[1].percent, 40)
    assert.strictEqual(result.plan, 'Coding Pro')
    assert.strictEqual(result.renewedCredential, undefined, '未刷新时不带 renewedCredential')
    assert.strictEqual(calls.length, 2)
    assert.strictEqual(calls[0].headers.Cookie, `Oasis-Token=${TOKEN}; Oasis-Webid=dev-abc`)
    assert.strictEqual(calls[0].headers['oasis-appid'], '10300')
    assert.strictEqual(calls[0].options.method, 'POST')
    assert.strictEqual(calls[0].options.body, '{}')
  })

  await check('Token Plan：credit buckets 加权 + 月度窗口', async () => {
    const { fake } = makeCtx((url) =>
      url === RATE_URL ? res(creditBody) : res({ status: 0 }),
    )
    const result = await adapter.fetchUsage(TOKEN, {}, fake)
    assert.strictEqual(result.windows.length, 1)
    assert.strictEqual(result.windows[0].key, 'month')
    assert.strictEqual(result.windows[0].labelKey, 'credits')
    assert.ok(Math.abs(result.windows[0].percent - 66.667) < 0.01)
    assert.ok(Math.abs(result.windows[0].remainingPercent - 33.333) < 0.01)
    assert.strictEqual(result.plan, '')
  })

  await check('access 过期：HTTP 401 → refresh → 用新 token 重试（含套餐名）', async () => {
    const newAccess = jwt({ sub: 'new-access' })
    const newRefresh = jwt({ device_id: 'dev-abc' })
    let rateCalls = 0
    const { fake, calls } = makeCtx((url) => {
      if (url === RATE_URL) {
        rateCalls += 1
        return rateCalls === 1 ? res(null, 401) : res(codingBody)
      }
      if (url === REFRESH_URL) {
        return res({ accessToken: { raw: newAccess }, refreshToken: { raw: newRefresh } })
      }
      return res({ status: 1, subscription: { name: 'Coding Pro' } })
    })
    const result = await adapter.fetchUsage(TOKEN, {}, fake)
    assert.strictEqual(result.windows.length, 2)
    assert.strictEqual(rateCalls, 2)
    const refreshed = `${newAccess}...${newRefresh}`
    assert.strictEqual(result.renewedCredential, refreshed, '换新后的 token 应交给上层加密回写')
    assert.strictEqual(calls[1].url, REFRESH_URL)
    assert.ok(calls[2].headers.Cookie.includes(refreshed), '重试请求应带换新后的 token')
    assert.ok(calls[3].headers.Cookie.includes(refreshed), '套餐名请求应使用换新后的 token')
    assert.strictEqual(calls[2].headers['oasis-webid'], 'dev-abc')
  })

  await check('body 层登录失效也会换新 token', async () => {
    let rateCalls = 0
    const newAccess = jwt({ sub: 'new-access' })
    const { fake } = makeCtx((url) => {
      if (url === RATE_URL) {
        rateCalls += 1
        return rateCalls === 1 ? res({ status: 0, message: 'token expired' }) : res(codingBody)
      }
      if (url === REFRESH_URL) return res({ accessToken: { raw: newAccess } })
      return res({ status: 1 })
    })
    const result = await adapter.fetchUsage(TOKEN, {}, fake)
    assert.strictEqual(result.windows.length, 2)
    assert.strictEqual(rateCalls, 2)
  })

  await check('refresh 也 401 → unauthorized', async () => {
    const { fake } = makeCtx((url) => {
      if (url === RATE_URL) return res(null, 401)
      if (url === REFRESH_URL) return res(null, 401)
      return res({ status: 1 })
    })
    await assert.rejects(
      () => adapter.fetchUsage(TOKEN, {}, fake),
      (e) => e.code === ctx.ERR_UNAUTHORIZED,
    )
  })

  await check('429 → rate_limited；其他 HTTP → http', async () => {
    const limited = makeCtx((url) => (url === RATE_URL ? res(null, 429) : res({ status: 1 }))).fake
    await assert.rejects(
      () => adapter.fetchUsage(TOKEN, {}, limited),
      (e) => e.code === ctx.ERR_RATE_LIMITED,
    )
    const broken = makeCtx((url) => (url === RATE_URL ? res(null, 500) : res({ status: 1 }))).fake
    await assert.rejects(
      () => adapter.fetchUsage(TOKEN, {}, broken),
      (e) => e.code === ctx.ERR_HTTP,
    )
  })

  await check('空 token → unauthorized；窗口缺失 → empty', async () => {
    await assert.rejects(
      () => adapter.fetchUsage('', {}, ctx),
      (e) => e.code === ctx.ERR_UNAUTHORIZED,
    )
    const missing = makeCtx(() => res({ status: 1 })).fake
    await assert.rejects(
      () => adapter.fetchUsage(TOKEN, {}, missing),
      (e) => e.code === ctx.ERR_EMPTY,
    )
  })

  if (failures) {
    console.error(`\n${failures} 项失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
})()
