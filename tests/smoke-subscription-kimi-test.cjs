// Kimi 订阅适配器解析单测：node tests/smoke-subscription-kimi-test.cjs
//
// 不联网：注入假的 ctx.requestJson，覆盖
//   - Code 接口 usage（周）+ limits[]（5h）→ week / session
//   - usages.limit_5h / limit_month_total 命名池 → session / month
//   - 网页兜底只在缺失时补齐，失败不影响已有窗口
//   - webToken 归一化（Bearer / access_token= / kimi-auth cookie）
//   - 401 → unauthorized，429 → rate_limited
const path = require('node:path')
process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')

const ctx = {
  requestJson: core.requestJson,
  num: core.num,
  isNonEmptyString: core.isNonEmptyString,
  localTimeZone: core.localTimeZone,
  clampPercent: core.clampPercent,
  millisToIso: core.millisToIso,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_NO_KEY: core.ERR_NO_KEY,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_EMPTY: core.ERR_EMPTY,
}

const CODE_URL = 'https://api.kimi.com/coding/v1/usages'
const WEB_URL = 'https://www.kimi.com/apiv2/kimi.gateway.billing.v1.BillingService/GetUsages'

const fakeHttp = (routes) => {
  const calls = []
  return {
    calls,
    requestJson: async (url, headers, opts) => {
      calls.push({ url, headers, opts })
      const route = routes[url]
      if (!route) throw ctx.makeError(ctx.ERR_EMPTY, `unexpected ${url}`)
      if (route.status === 401) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'unauthorized', { status: 401 })
      if (route.status === 429) throw ctx.makeError(ctx.ERR_HTTP, 'HTTP 429', { status: 429, blocked: true })
      if (route.error) throw route.error
      return route.body
    },
  }
}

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
const json = (v) => JSON.stringify(v)

const main = async () => {
  const kimi = require('../public/preload/services/providers/kimi')
  ok(kimi.id === 'kimi' && kimi.authKind === 'apiKey', '基础元信息')
  ok(kimi.extraFields.length === 1 && kimi.extraFields[0].key === 'webToken', 'extraFields 声明 webToken')

  // ---- Code：usage 周 + limits 5h ----
  {
    const http = fakeHttp({
      [CODE_URL]: {
        status: 200,
        body: {
          usage: {
            name: 'Weekly',
            used: 30,
            limit: 100,
            reset_at: '2026-01-08T00:00:00Z',
          },
          limits: [
            {
              detail: { used: 10, limit: 40, reset_at: '2026-01-01T06:00:00Z' },
              window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
            },
          ],
        },
      },
    })
    const snap = await kimi.fetchUsage('kimi-key', {}, { ...ctx, ...http })
    const keys = snap.windows.map((w) => w.key)
    ok(json(keys) === json(['session', 'week']), '窗口 key session+week', json(keys))
    ok(snap.windows[0].percent === 25, 'session = 10/40 = 25%', json(snap.windows[0]))
    ok(snap.windows[1].percent === 30, 'week = 30%', json(snap.windows[1]))
    ok(snap.windows[1].resetsAt === '2026-01-08T00:00:00.000Z', 'week 重置时间')
    ok(http.calls.length === 1, '只有 Code 请求（无 webToken）')
  }

  // ---- 命名池：limit_5h + limit_month_total ----
  {
    const http = fakeHttp({
      [CODE_URL]: {
        status: 200,
        body: {
          usages: {
            limit_5h: { used_ratio: 0.2, reset_time: '2026-01-01T06:00:00Z' },
            limit_month_total: { used_ratio: 0.65, reset_time: '2026-02-01T00:00:00Z' },
          },
        },
      },
    })
    const snap = await kimi.fetchUsage('kimi-key', {}, { ...ctx, ...http })
    const keys = snap.windows.map((w) => w.key)
    ok(json(keys) === json(['session', 'month']), '命名池 → session + month', json(keys))
    ok(snap.windows[0].percent === 20, 'limit_5h 20%')
    ok(snap.windows[1].percent === 65, 'limit_month_total 65%')
  }

  // ---- 网页兜底：Code 缺 month，webToken 补 ----
  {
    const http = fakeHttp({
      [CODE_URL]: {
        status: 200,
        body: { usage: { name: 'Weekly', used: 1, limit: 2 } },
      },
      [WEB_URL]: {
        status: 200,
        body: {
          data: {
            usages: [
              { scope: 'OTHER', detail: {} },
              {
                scope: 'FEATURE_CODING',
                detail: { used: 5, limit: 10 },
                limits: [{ detail: { used: 3, limit: 10 }, window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' } }],
              },
            ],
          },
        },
      },
    })
    const snap = await kimi.fetchUsage('kimi-key', { webToken: 'Bearer web-tok' }, { ...ctx, ...http })
    const keys = snap.windows.map((w) => w.key)
    ok(json(keys) === json(['session', 'week']), '网页补齐缺失的 session', json(keys))
    const webCall = http.calls.find((c) => c.url === WEB_URL)
    ok(!!webCall, '确实请求了网页接口')
    ok(webCall.headers.Authorization === 'Bearer web-tok', 'Bearer 归一化')
    ok(webCall.headers.Cookie === 'kimi-auth=web-tok', 'Cookie kimi-auth 归一化')
    ok(webCall.opts.method === 'POST' && JSON.parse(webCall.opts.body).scope[0] === 'FEATURE_CODING', '网页请求体正确')
    ok(snap.windows[0].percent === 30, 'session 来自网页 3/10')
  }

  // ---- 网页失败不影响已有窗口 ----
  {
    const http = fakeHttp({
      [CODE_URL]: { status: 200, body: { usage: { used: 50, limit: 100 } } },
      [WEB_URL]: { status: 500, error: core.makeError(core.ERR_HTTP, 'HTTP 500', { status: 500 }) },
    })
    const snap = await kimi.fetchUsage('kimi-key', { webToken: 'web-tok' }, { ...ctx, ...http })
    ok(snap.windows.length === 1 && snap.windows[0].key === 'week', '网页失败保留 Code 窗口', json(snap.windows))
  }

  // ---- webToken 归一化：access_token= / cookie 串 ----
  {
    const runWith = async (raw) => {
      const http = fakeHttp({
        [WEB_URL]: { status: 200, body: { usages: [{ scope: 'FEATURE_CODING', detail: { used: 1, limit: 4 } }] } },
      })
      await kimi.fetchUsage('', { webToken: raw }, { ...ctx, ...http })
      return http.calls[0].headers.Authorization
    }
    ok((await runWith('access_token=tok-a')) === 'Bearer tok-a', 'access_token= 归一化')
    ok((await runWith('foo=1; kimi-auth=tok-b; bar=2')) === 'Bearer tok-b', 'cookie 串取 kimi-auth')
  }

  // ---- 错误映射 ----
  {
    const http = fakeHttp({ [CODE_URL]: { status: 401 } })
    let code = ''
    try {
      await kimi.fetchUsage('bad', {}, { ...ctx, ...http })
    } catch (e) {
      code = e.code
    }
    ok(code === ctx.ERR_UNAUTHORIZED, '401 → unauthorized', code)
  }
  {
    const http = fakeHttp({ [CODE_URL]: { status: 429 } })
    let code = ''
    try {
      await kimi.fetchUsage('bad', {}, { ...ctx, ...http })
    } catch (e) {
      code = e.code
    }
    ok(code === ctx.ERR_RATE_LIMITED, '429 → rate_limited', code)
  }
  {
    let code = ''
    try {
      await kimi.fetchUsage('', {}, ctx)
    } catch (e) {
      code = e.code
    }
    ok(code === ctx.ERR_NO_KEY, '两凭证都空 → no_key', code)
  }

  console.log(`\n通过 ${passed}，失败 ${failed}`)
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
