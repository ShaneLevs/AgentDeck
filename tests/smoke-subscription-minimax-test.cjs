// MiniMax 订阅适配器解析测试（不联网）：node tests/smoke-subscription-minimax-test.cjs
//
// 注入假的 ctx.requestJson，验证 token-plan 新/旧接口回退、general 行筛选、
// 余额窗口与错误码映射。真实网络路径不在单测里跑。
'use strict'

const path = require('node:path')
const core = require(path.join(__dirname, '..', 'public/preload/services/providers/core.js'))
const minimax = require(path.join(__dirname, '..', 'public/preload/services/providers/minimax.js'))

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

const ctxOf = (routes) => ({
  ...core,
  requestJson: async (url) => {
    const hit = routes[url]
    if (hit === undefined) throw core.makeError(core.ERR_HTTP, `unexpected url ${url}`, { status: 404 })
    if (hit instanceof Error) throw hit
    return hit
  },
})

const GENERAL_ROW = {
  model_name: 'general',
  current_interval_status: 1,
  current_interval_remaining_percent: 62,
  end_time: 1765000000000,
  current_weekly_status: 1,
  current_weekly_remaining_percent: 12,
  weekly_end_time: 1765400000000,
}

;(async () => {
  console.log('1. 元数据')
  eq(minimax.id, 'minimax', 'id 固定')
  eq(minimax.authKind, 'apiKey', 'authKind = apiKey')
  eq(minimax.extraFields.map((f) => f.key), ['region', 'billingMode'], 'extraFields 含 region / billingMode')
  ok(minimax.extraFields.every((f) => f.type === 'select' && f.secret === false), '两个 extra 都是非 secret 的 select')

  console.log('2. token-plan：新接口优先')
  {
    const newUrl = 'https://api.minimax.io/v1/token_plan/remains'
    const oldUrl = 'https://api.minimax.io/v1/api/openplatform/coding_plan/remains'
    const ctx = ctxOf({
      [newUrl]: {
        base_resp: { status_code: 0 },
        data: { model_remains: [GENERAL_ROW, { model_name: 'video', current_interval_remaining_percent: 5 }] },
      },
      [oldUrl]: { base_resp: { status_code: 500 } },
    })
    const snap = await minimax.fetchUsage('k', {}, ctx)
    eq(snap.windows.map((w) => w.key), ['session', 'week'], '取 general 行，窗口 session + week')
    eq(snap.windows[0].percent, 38, 'session 已用 = 100 - 62')
    eq(snap.windows[1].percent, 88, 'week 已用 = 100 - 12')
    ok(snap.windows[0].resetsAt.endsWith('Z'), 'end_time 归一为 ISO')
    eq(snap.plan, 'Token Plan', 'plan 显示 Token Plan')
  }

  console.log('3. token-plan：新接口失败回退旧接口')
  {
    const newUrl = 'https://api.minimax.io/v1/token_plan/remains'
    const oldUrl = 'https://api.minimax.io/v1/api/openplatform/coding_plan/remains'
    const ctx = ctxOf({
      [newUrl]: core.makeError(core.ERR_HTTP, 'HTTP 404', { status: 404 }),
      [oldUrl]: { base_resp: { status_code: 0 }, model_remains: [GENERAL_ROW] },
    })
    const snap = await minimax.fetchUsage('k', { region: 'intl' }, ctx)
    eq(snap.windows.length, 2, '旧接口顶层 model_remains 也能解析')
  }

  console.log('4. token-plan：status 3 + 满额视为未开卡')
  {
    const ctx = ctxOf({
      'https://api.minimaxi.com/v1/token_plan/remains': {
        base_resp: { status_code: 0 },
        data: {
          model_remains: [
            { model_name: 'general', current_interval_status: 3, current_interval_remaining_percent: 100, current_weekly_status: 1, current_weekly_remaining_percent: 40 },
          ],
        },
      },
    })
    const snap = await minimax.fetchUsage('k', { region: 'cn' }, ctx)
    eq(snap.windows.map((w) => w.key), ['week'], 'cn 区域走 minimaxi.com，跳过满额占位窗口')
  }

  console.log('5. api 模式：余额窗口')
  {
    const ctx = ctxOf({
      'https://api.minimaxi.com/account/query_balance': { base_resp: { status_code: 0 }, available_amount: '12.5' },
    })
    const snap = await minimax.fetchUsage('k', { region: 'cn', billingMode: 'api' }, ctx)
    eq(snap.windows, [{ key: 'credits', remaining: 12.5, currency: 'CNY', labelKey: 'balance' }], 'cn 余额 CNY')
    const intl = await minimax.fetchUsage('k', { billingMode: 'api' }, ctxOf({
      'https://api.minimax.io/account/query_balance': { available_amount: 3 },
    }))
    eq(intl.windows[0].currency, 'USD', 'intl 余额 USD')
  }

  console.log('6. 错误码')
  {
    const unauthorized = core.makeError(core.ERR_UNAUTHORIZED, 'unauthorized', { status: 401 })
    try {
      await minimax.fetchUsage('k', {}, ctxOf({
        'https://api.minimax.io/v1/token_plan/remains': unauthorized,
        'https://api.minimax.io/v1/api/openplatform/coding_plan/remains': unauthorized,
      }))
      ok(false, '401 应抛 unauthorized')
    } catch (e) {
      eq(e.code, core.ERR_UNAUTHORIZED, '401 → unauthorized')
    }
    try {
      await minimax.fetchUsage('k', {}, ctxOf({
        'https://api.minimax.io/v1/token_plan/remains': core.makeError(core.ERR_HTTP, 'HTTP 429', { blocked: true }),
      }))
      ok(false, '429 应抛 rate_limited')
    } catch (e) {
      eq(e.code, core.ERR_RATE_LIMITED, '429 → rate_limited')
    }
    try {
      await minimax.fetchUsage('k', {}, ctxOf({
        'https://api.minimax.io/v1/token_plan/remains': { base_resp: { status_code: 1004, status_msg: 'invalid api key' } },
        'https://api.minimax.io/v1/api/openplatform/coding_plan/remains': { base_resp: { status_code: 1004 } },
      }))
      ok(false, '业务码 1004 应抛 unauthorized')
    } catch (e) {
      eq(e.code, core.ERR_UNAUTHORIZED, '业务码 1004 → unauthorized')
    }
    try {
      await minimax.fetchUsage('  ', {}, ctxOf({}))
      ok(false, '空 key 应抛 no_key')
    } catch (e) {
      eq(e.code, core.ERR_NO_KEY, '空 key → no_key')
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
