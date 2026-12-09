// Ollama Cloud 订阅适配器解析测试（不联网）：node tests/smoke-subscription-ollama-test.cjs
//
// 注入假的 ctx.requestJson，验证旧套餐 session/week、新计价 included credits、
// purchased balance、included 花费、/api/me 身份与错误码映射。
'use strict'

const path = require('node:path')
const core = require(path.join(__dirname, '..', 'public/preload/services/providers/core.js'))
const ollama = require(path.join(__dirname, '..', 'public/preload/services/providers/ollama.js'))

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
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), `${name}（got=${JSON.stringify(a)} want=${JSON.stringify(b)}）`)

const BALANCE_URL = 'https://ollama.com/api/balance'
const ME_URL = 'https://ollama.com/api/me'

const ctxOf = (routes) => ({
  ...core,
  requestJson: async (url) => {
    const hit = routes[url]
    if (hit === undefined) throw core.makeError(core.ERR_HTTP, `unexpected url ${url}`, { status: 404 })
    if (hit instanceof Error) throw hit
    return hit
  },
})

;(async () => {
  console.log('1. 元数据')
  eq(ollama.id, 'ollama', 'id 固定')
  eq(ollama.authKind, 'apiKey', 'authKind = apiKey')
  ok(!ollama.extraFields, 'Ollama 不需要 extraFields')

  console.log('2. 旧套餐 session / week')
  {
    const ctx = ctxOf({
      [BALANCE_URL]: {
        included: {
          session: { remaining_percent: 75, resets_at: '2026-01-01T05:00:00Z' },
          weekly: { remaining_percent: 10, resets_at: '2026-01-05T00:00:00Z' },
        },
        purchased: { balance_usd: 4.2 },
      },
      [ME_URL]: { Email: 'User@Example.com', Plan: 'Pro' },
    })
    const snap = await ollama.fetchUsage('k', {}, ctx)
    eq(snap.windows.map((w) => w.key), ['session', 'week', 'credits'], 'session + week + 购买余额')
    eq(snap.windows[0].percent, 25, 'session 已用 = 100 - 75')
    eq(snap.windows[1].percent, 90, 'week 已用 = 100 - 10')
    eq(snap.windows[2].remaining, 4.2, 'purchased.balance_usd → credits remaining')
    eq(snap.windows[2].labelKey, 'balance', 'purchased 用 labelKey balance')
    eq(snap.account.email, 'user@example.com', 'email 小写')
    eq(snap.plan, 'Pro', 'plan 来自 /api/me')
  }

  console.log('3. 新计价：included credits + 花费')
  {
    const ctx = ctxOf({
      [BALANCE_URL]: {
        included: { balance_usd: '7.5', allowance_usd: 10, period: { until: '2026-02-01T00:00:00Z' } },
      },
      [ME_URL]: core.makeError(core.ERR_UNAUTHORIZED, 'no identity'),
    })
    const snap = await ollama.fetchUsage('k', {}, ctx)
    eq(snap.windows.map((w) => w.labelKey), ['included', 'used'], 'included 窗口 + used 窗口')
    eq(snap.windows[0].limit, 10, 'limit = allowance')
    eq(snap.windows[0].remaining, 7.5, 'remaining = balance')
    eq(snap.windows[0].used, 2.5, 'included 窗口 used = allowance - balance')
    eq(snap.windows[0].resetsAt, '2026-02-01T00:00:00.000Z', 'period.until → resetsAt')
    eq(snap.windows[1].used, 2.5, 'used 窗口 used = allowance - balance')
    eq(snap.account.email || '', '', '/api/me 失败时 account 为空')
    eq(snap.plan, '', '/api/me 失败时 plan 为空')
  }

  console.log('4. 只有 purchased 余额')
  {
    const ctx = ctxOf({ [BALANCE_URL]: { purchased: { balance_usd: 0 } }, [ME_URL]: {} })
    const snap = await ollama.fetchUsage('k', {}, ctx)
    eq(snap.windows.length, 1, '0 余额也算有效窗口')
eq(snap.windows[0].remaining, 0, '0 余额保留 remaining')
eq(snap.windows[0].labelKey, 'balance', '0 余额 labelKey balance')
  }

  console.log('5. 错误码')
  {
    try {
      await ollama.fetchUsage('k', {}, ctxOf({ [BALANCE_URL]: core.makeError(core.ERR_UNAUTHORIZED, 'unauthorized', { status: 401 }) }))
      ok(false, '401 应抛 unauthorized')
    } catch (e) {
      eq(e.code, core.ERR_UNAUTHORIZED, '401 → unauthorized')
    }
    try {
      await ollama.fetchUsage('k', {}, ctxOf({ [BALANCE_URL]: core.makeError(core.ERR_HTTP, 'HTTP 429', { blocked: true }) }))
      ok(false, '429 应抛 rate_limited')
    } catch (e) {
      eq(e.code, core.ERR_RATE_LIMITED, '429 → rate_limited')
    }
    try {
      await ollama.fetchUsage('k', {}, ctxOf({ [BALANCE_URL]: { nothing: true }, [ME_URL]: {} }))
      ok(false, '未知结构应抛 empty')
    } catch (e) {
      eq(e.code, core.ERR_EMPTY, '未知结构 → empty')
    }
    try {
      await ollama.fetchUsage('', {}, ctxOf({}))
      ok(false, '空 key 应抛 no_key')
    } catch (e) {
      eq(e.code, core.ERR_NO_KEY, '空 key → no_key')
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
