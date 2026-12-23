// OpenKodo 订阅适配器冒烟测试：node tests/smoke-subscription-openkodo-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，覆盖 5 小时 / 7 天 / 套餐窗口、
// 百分比截断、无套餐不造窗口、请求护栏、oldest_* 兜底与错误码分类。
const assert = require('node:assert')

process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')
const adapter = require('../public/preload/services/providers/openkodo')

const USAGE_URL = 'https://api.openkodo.ai/api/plugin/usage'

const ctx = {
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  isNonEmptyString: core.isNonEmptyString,
  parseUrl: core.parseUrl,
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
        return handler(url, headers, options)
      },
    },
  }
}

const usageBody = {
  email: 'go@example.com',
  plan: 'Go',
  credits_remaining_micros: 73_400_000,
  credits_included_micros: 100_000_000,
  credits_per_5h_micros: 25_000_000,
  cost_5h_micros: 4_200_000,
  credits_per_week_micros: 50_000_000,
  cost_7d_micros: 18_900_000,
  plan_used_pct: 26.6,
  window_5h_used_pct: 16.8,
  window_7d_used_pct: 37.8,
  oldest_5h: '2026-11-18T15:00:00Z',
  oldest_7d: '2026-11-14T09:30:00Z',
  resets_5h_at: '2026-11-18T20:00:00Z',
  resets_7d_at: '2026-11-21T09:30:00Z',
  period_end: '2026-12-18T00:00:00Z',
  requests_5h: 120,
  requests_limit_5h: 60_000,
  model_window: {},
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

  await check('登记信息与通用配置自动关联', async () => {
    assert.strictEqual(adapter.id, 'openkodo')
    assert.strictEqual(adapter.label, 'OpenKodo')
    assert.strictEqual(adapter.authKind, 'apiKey')
    assert.strictEqual(adapter.loginUrl, 'https://openkodo.ai/dashboard/keys')
    assert.strictEqual(adapter.matchesBaseUrl('https://api.openkodo.ai/v1'), true)
    assert.strictEqual(adapter.matchesBaseUrl('api.openkodo.ai/v1'), true)
    assert.strictEqual(adapter.matchesBaseUrl('https://example.com/v1'), false)
    assert.strictEqual(adapter.matchesBaseUrl(''), false)
  })

  await check('解析 5 小时 / 7 天 / 套餐 / 请求护栏窗口', async () => {
    const parsed = adapter.parseUsage(usageBody, ctx)
    assert.strictEqual(parsed.plan, 'Go')
    assert.deepStrictEqual(parsed.account, { email: 'go@example.com' })
    assert.strictEqual(parsed.periodEnd, '2026-12-18T00:00:00.000Z')
    assert.deepStrictEqual(parsed.windows.map((w) => w.key), ['session', 'week', 'month', 'requests'])

    const [five, seven, month, requests] = parsed.windows
    assert.strictEqual(five.percent, 16.8)
    assert.strictEqual(five.resetsAt, '2026-11-18T20:00:00.000Z')
    assert.strictEqual(seven.percent, 37.8)
    assert.strictEqual(seven.resetsAt, '2026-11-21T09:30:00.000Z')
    assert.strictEqual(month.percent, 26.6)
    assert.strictEqual(month.resetsAt, '2026-12-18T00:00:00.000Z')
    assert.strictEqual(requests.labelKey, 'requests')
    assert.strictEqual(requests.used, 120)
    assert.strictEqual(requests.limit, 60_000)
    assert.ok(Math.abs(requests.percent - 0.2) < 1e-9)
  })

  await check('旧服务缺 *_pct 字段：按 micros 计算，且向下截断', async () => {
    const parsed = adapter.parseUsage(
      {
        plan: 'Go',
        credits_remaining_micros: 87_500_000,
        credits_included_micros: 100_000_000,
        credits_per_5h_micros: 25_000_000,
        cost_5h_micros: 12_500_000,
        credits_per_week_micros: 50_000_000,
        cost_7d_micros: 20_000_000,
        requests_5h: 100,
        requests_limit_5h: 10_000,
      },
      ctx,
    )
    const byKey = Object.fromEntries(parsed.windows.map((w) => [w.key, w]))
    assert.strictEqual(byKey.session.percent, 50)
    assert.strictEqual(byKey.week.percent, 40)
    assert.strictEqual(byKey.month.percent, 12.5)

    const truncated = adapter.parseUsage(
      {
        plan: 'Go',
        credits_included_micros: 100_000_000,
        credits_remaining_micros: 99_950_000,
        credits_per_5h_micros: 25_000_000,
        cost_5h_micros: 1,
        credits_per_week_micros: 50_000_000,
        cost_7d_micros: 0,
        plan_used_pct: 0.05,
        window_5h_used_pct: 99.96,
        window_7d_used_pct: 0.5,
        requests_limit_5h: 0,
      },
      ctx,
    )
    const pct = Object.fromEntries(truncated.windows.map((w) => [w.key, w.percent]))
    assert.strictEqual(pct.month, 0.05)
    assert.strictEqual(pct.session, 99.96)
    assert.strictEqual(pct.week, 0.5)
  })

  await check('无套餐不造 0% 的共享窗口，只保留请求护栏', async () => {
    const parsed = adapter.parseUsage(
      {
        email: 'new@example.com',
        plan: 'No plan',
        credits_remaining_micros: 0,
        credits_included_micros: 0,
        credits_per_5h_micros: 0,
        cost_5h_micros: 0,
        credits_per_week_micros: 0,
        cost_7d_micros: 0,
        requests_5h: 0,
        requests_limit_5h: 60,
        model_window: {},
      },
      ctx,
    )
    assert.strictEqual(parsed.plan, '')
    assert.deepStrictEqual(parsed.windows.map((w) => w.key), ['requests'])
  })

  await check('缺 resets_*_at 时用 oldest_* + 窗口时长兜底', async () => {
    const parsed = adapter.parseUsage(
      {
        plan: 'Go',
        credits_included_micros: 100_000_000,
        credits_remaining_micros: 100_000_000,
        credits_per_5h_micros: 25_000_000,
        cost_5h_micros: 0,
        credits_per_week_micros: 50_000_000,
        cost_7d_micros: 0,
        oldest_5h: '2026-11-18T15:00:00Z',
        oldest_7d: null,
      },
      ctx,
    )
    const byKey = Object.fromEntries(parsed.windows.map((w) => [w.key, w]))
    assert.strictEqual(byKey.session.resetsAt, '2026-11-18T20:00:00.000Z')
    assert.strictEqual(byKey.week.resetsAt, undefined)
  })

  await check('model_window 优先于顶层请求数', async () => {
    const parsed = adapter.parseUsage(
      {
        ...usageBody,
        requests_5h: 1,
        requests_limit_5h: 10,
        model_window: { model: 'example-model', used: 50, limit: 200 },
      },
      ctx,
    )
    const requests = parsed.windows.find((w) => w.key === 'requests')
    assert.strictEqual(requests.used, 50)
    assert.strictEqual(requests.limit, 200)
    assert.strictEqual(requests.percent, 25)
    assert.strictEqual(requests.description, 'example-model')
  })

  await check('fetchUsage：Bearer 认证并去掉粘贴的 Bearer 前缀', async () => {
    const { fake, calls } = makeCtx((url) => (url === USAGE_URL ? res(usageBody) : res(null, 404)))
    const result = await adapter.fetchUsage('Bearer ok_live_abc', {}, fake)
    assert.strictEqual(result.plan, 'Go')
    assert.strictEqual(result.windows.length, 4)
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0].url, USAGE_URL)
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer ok_live_abc')
    assert.strictEqual(calls[0].headers.Accept, 'application/json')
  })

  await check('错误码：401 → unauthorized；429 → rate_limited；500 → http；空响应 → empty', async () => {
    const body = usageBody

    const noNet = makeCtx(() => {
      throw new Error('should not call network')
    }).fake
    await assert.rejects(() => adapter.fetchUsage('  ', {}, noNet), (e) => e.code === ctx.ERR_NO_KEY)

    const denied = makeCtx(() => res({ error: { message: 'invalid key' } }, 401)).fake
    await assert.rejects(() => adapter.fetchUsage('ok_live_x', {}, denied), (e) => e.code === ctx.ERR_UNAUTHORIZED)

    const limited = makeCtx(() => res(null, 429)).fake
    await assert.rejects(() => adapter.fetchUsage('ok_live_x', {}, limited), (e) => e.code === ctx.ERR_RATE_LIMITED)

    const broken = makeCtx(() => res({ error: { message: 'boom' } }, 500)).fake
    await assert.rejects(
      () => adapter.fetchUsage('ok_live_x', {}, broken),
      (e) => e.code === ctx.ERR_HTTP && e.message === 'boom',
    )

    const blank = makeCtx(() => res(null, 200)).fake
    await assert.rejects(() => adapter.fetchUsage('ok_live_x', {}, blank), (e) => e.code === ctx.ERR_EMPTY)

    const emptyObject = makeCtx(() => res({}, 200)).fake
    const parsed = await adapter.fetchUsage('ok_live_x', {}, emptyObject)
    assert.deepStrictEqual(parsed.windows, [])
  })

  if (failures) {
    console.error(`\n${failures} 项失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
})()
