// MiniMax 订阅用量（仅 API Key 通道；不含本机 MiniMax Code OAuth）。
//
// 移植自 Javis603/token-monitor 的 MiniMax 限额读取（MIT），只保留「请求 → 解析 → 窗口」。
//   token-plan：GET /v1/token_plan/remains（新）→ 失败回退 /v1/api/openplatform/coding_plan/remains
//               取 data.model_remains[] 里 model_name === 'general' 的行：
//               current_interval_remaining_percent + end_time        → session（5 小时）
//               current_weekly_remaining_percent + weekly_end_time   → week
//   api：       GET /account/query_balance → available_amount 作为 credits 余额窗口
'use strict'

const REGION_HOSTS = {
  intl: 'https://api.minimax.io',
  cn: 'https://api.minimaxi.com',
}

const TOKEN_PLAN_PATHS = ['/v1/token_plan/remains', '/v1/api/openplatform/coding_plan/remains']
const BALANCE_PATH = '/account/query_balance'

const regionOf = (extra) => (extra && extra.region === 'cn' ? 'cn' : 'intl')
const billingModeOf = (extra) => (extra && extra.billingMode === 'api' ? 'api' : 'token-plan')

const authHeaders = (key) => ({
  Authorization: `Bearer ${key}`,
  Accept: 'application/json',
  'Content-Type': 'application/json',
})

// core.requestJson 把 401/403 归一成 unauthorized、429 归一成带 blocked 的 http，
// 这里改写成契约里的 unauthorized / rate_limited，其余原样抛。
const requestJson = async (url, key, ctx) => {
  try {
    return await ctx.requestJson(url, authHeaders(key))
  } catch (e) {
    if (e && (e.status === 429 || e.blocked)) {
      throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'rate limited', { status: 429 })
    }
    throw e
  }
}

// 上游把业务错误放在 base_resp.status_code：1004 = 凭证被拒，2062 = 没有该套餐。
const assertBusinessOk = (body, ctx) => {
  const code = ctx.num(body && body.base_resp && body.base_resp.status_code)
  if (code === null || code === 0) return
  if (code === 1004) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'minimax rejected the key', { status: 401 })
  if (code === 2062) throw ctx.makeError(ctx.ERR_NO_PLAN, 'no token plan subscription')
  const message = body && body.base_resp && body.base_resp.status_msg
  throw ctx.makeError(ctx.ERR_HTTP, `minimax error ${code}${message ? `: ${message}` : ''}`, { status: code })
}

const rowsOf = (body) => {
  if (!body || typeof body !== 'object') return null
  if (body.data && typeof body.data === 'object' && Array.isArray(body.data.model_remains)) {
    return body.data.model_remains
  }
  if (Array.isArray(body.model_remains)) return body.model_remains
  return null
}

// 已用 = 100 - 剩余；Token Plan 的 general 桶是编码额度，video / voice 是独立池子。
const parseTokenPlan = (body, ctx) => {
  const rows = rowsOf(body)
  if (!rows) return []
  const general = rows.find((row) => row && row.model_name === 'general')
  if (!general) return []
  const windows = []
  for (const [prefix, key, resetField] of [
    ['current_interval', 'session', 'end_time'],
    ['current_weekly', 'week', 'weekly_end_time'],
  ]) {
    const remaining = ctx.percentOf(general[`${prefix}_remaining_percent`])
    if (remaining === null) continue
    // 与上游保持一致：status 3 + 剩余 100% 是「未开卡 / 占位」而不是满额
    if (ctx.num(general[`${prefix}_status`]) === 3 && remaining >= 100) continue
    windows.push(
      ctx.window({
        key,
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        resetsAt: ctx.millisToIso(general[resetField]),
      }),
    )
  }
  return windows
}

const fetchTokenPlan = async (base, key, ctx) => {
  let lastError = null
  for (const path of TOKEN_PLAN_PATHS) {
    try {
      const body = await requestJson(`${base}${path}`, key, ctx)
      assertBusinessOk(body, ctx)
      const windows = parseTokenPlan(body, ctx)
      if (windows.length) return windows
      lastError = ctx.makeError(ctx.ERR_NO_PLAN, 'token plan response has no quota windows')
    } catch (e) {
      lastError = e
      if (e && e.code === ctx.ERR_RATE_LIMITED) throw e
    }
  }
  throw lastError || ctx.makeError(ctx.ERR_EMPTY, 'unexpected token plan response')
}

const fetchBalance = async (base, key, region, ctx) => {
  const body = await requestJson(`${base}${BALANCE_PATH}`, key, ctx)
  assertBusinessOk(body, ctx)
  const amount = ctx.num(body && body.available_amount)
  if (amount === null) throw ctx.makeError(ctx.ERR_EMPTY, 'missing available_amount')
  return [
    ctx.window({
      key: 'credits',
      labelKey: 'balance',
      remaining: amount,
      currency: region === 'cn' ? 'CNY' : 'USD',
    }),
  ]
}

module.exports = {
  id: 'minimax',
  label: 'MiniMax',
  loginUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
  authKind: 'apiKey',
  extraFields: [
    {
      key: 'region',
      labelKey: 'commonApp.subscription.field.region',
      type: 'select',
      secret: false,
      optional: true,
      options: [
        { value: 'intl', label: 'International' },
        { value: 'cn', label: 'Mainland China' },
      ],
    },
    {
      key: 'billingMode',
      labelKey: 'commonApp.subscription.field.billingMode',
      type: 'select',
      secret: false,
      optional: true,
      options: [
        { value: 'token-plan', label: 'Token Plan' },
        { value: 'api', label: 'API (balance)' },
      ],
    },
  ],

  async fetchUsage(credential, extra, ctx) {
    const key = typeof credential === 'string' ? credential.trim() : ''
    if (!key) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key required')
    const region = regionOf(extra)
    const billingMode = billingModeOf(extra)
    const base = REGION_HOSTS[region]

    const windows =
      billingMode === 'api'
        ? await fetchBalance(base, key, region, ctx)
        : await fetchTokenPlan(base, key, ctx)

    return {
      account: {},
      plan: billingMode === 'api' ? 'Pay-as-you-go' : 'Token Plan',
      status: '',
      windows,
    }
  },
}

// ==================== 依赖的 i18n key ====================
//
// extraFields：渲染层直接 t(field.labelKey)，labelKey 是完整路径
//   commonApp.subscription.field.region        已存在（区域 / Region）
//   commonApp.subscription.field.billingMode   已存在（计费方式 / Billing mode）
//
// 窗口：api 模式只出 credits（带 labelKey 'balance'），token-plan 模式出 session / week
//   commonApp.subscription.window.credits   已存在（额度 / Credits）——订阅卡片回退用
//   commonApp.subscription.window.balance   已存在（余额 / Balance）——卡片按 labelKey 取
//   service.subscription.window.credits     已存在（额度 / Credits）——托盘按 key 取
//   service.subscription.window.balance     已存在（余额 / Balance）——托盘按 labelKey 取
//
// extraFields 的 select 选项文案是适配器内的英文 label（International / Mainland China、
// Token Plan / API (balance)），UI 直接展示 options[].label，不经过 i18n。
