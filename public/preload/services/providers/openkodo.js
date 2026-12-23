// OpenKodo 订阅用量适配器。
//
// 参考 OpenKodo/OpenKodo-magpie-plugin（MIT）的用量解析：
//   GET https://api.openkodo.ai/api/plugin/usage
//   Authorization: Bearer <ok_live_...>
//   → plan / email、5 小时与 7 天窗口、月度套餐窗口（都是「已用百分比」），
//     以及 5 小时请求数护栏（model_window 或 requests_5h / requests_limit_5h）。
// 套餐不是美元或点数余额：每个模型的月度上限都是整份套餐，所以窗口只显示
// 占套餐的比例；百分比与上游一致向下截断，不四舍五入。
'use strict'

const core = require('./core')

const USAGE_URL = 'https://api.openkodo.ai/api/plugin/usage'
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000

// 向下截断到两位小数（与上游 truncPct 一致）
const truncPct = (value) => {
  const x = Math.max(0, Math.min(100, core.num(value) ?? 0))
  return Math.floor(x * 100 + 1e-9) / 100
}

const pctOf = (reportedValue, used, limit) => {
  const reported = core.num(reportedValue)
  if (reported !== null) return truncPct(reported)
  const usedN = core.num(used) ?? 0
  const limitN = core.num(limit) ?? 0
  return limitN > 0 ? truncPct((100 * usedN) / limitN) : 0
}

// 旧版服务只给块起点 oldest_*，块结束时间 = 起点 + 窗口时长。
const blockReset = (resets, start, spanMs) => {
  const resetIso = core.millisToIso(resets)
  if (resetIso) return resetIso
  const startIso = core.millisToIso(start)
  if (!startIso) return null
  return new Date(Date.parse(startIso) + spanMs).toISOString()
}

const parseUsage = (body, ctx) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw core.makeError(core.ERR_EMPTY, 'empty openkodo usage response')
  }
  const hasPct = (field) => core.num(body[field]) !== null
  const has5h = hasPct('window_5h_used_pct') || (core.num(body.credits_per_5h_micros) ?? 0) > 0
  const has7d = hasPct('window_7d_used_pct') || (core.num(body.credits_per_week_micros) ?? 0) > 0
  const hasPlan = hasPct('plan_used_pct') || (core.num(body.credits_included_micros) ?? 0) > 0

  const windows = []
  if (has5h) {
    windows.push(
      ctx.window({
        key: 'session',
        usedPercent: pctOf(body.window_5h_used_pct, body.cost_5h_micros, body.credits_per_5h_micros),
        resetsAt: blockReset(body.resets_5h_at, body.oldest_5h, FIVE_HOURS_MS),
      }),
    )
  }
  if (has7d) {
    windows.push(
      ctx.window({
        key: 'week',
        usedPercent: pctOf(body.window_7d_used_pct, body.cost_7d_micros, body.credits_per_week_micros),
        resetsAt: blockReset(body.resets_7d_at, body.oldest_7d, SEVEN_DAYS_MS),
      }),
    )
  }
  if (hasPlan) {
    const included = core.num(body.credits_included_micros) ?? 0
    const remaining = core.num(body.credits_remaining_micros) ?? 0
    windows.push(
      ctx.window({
        key: 'month',
        usedPercent: pctOf(body.plan_used_pct, included - remaining, included),
        resetsAt: core.millisToIso(body.period_end),
      }),
    )
  }

  const modelWindow =
    body.model_window && typeof body.model_window === 'object' ? body.model_window : null
  const requestUsed =
    core.num(modelWindow && modelWindow.used) ?? core.num(body.requests_5h) ?? 0
  const requestLimit =
    core.num(modelWindow && modelWindow.limit) ?? core.num(body.requests_limit_5h) ?? 0
  if (requestLimit > 0) {
    windows.push(
      ctx.window({
        key: 'requests',
        labelKey: 'requests',
        usedPercent: truncPct((100 * requestUsed) / requestLimit),
        used: requestUsed,
        limit: requestLimit,
        ...(modelWindow && typeof modelWindow.model === 'string' && modelWindow.model.trim()
          ? { description: modelWindow.model.trim() }
          : {}),
      }),
    )
  }

  const plan = core.isNonEmptyString(body.plan) ? body.plan.trim() : ''
  const email = core.isNonEmptyString(body.email) ? body.email.trim() : ''
  const periodEnd = core.millisToIso(body.period_end)

  return {
    account: email ? { email } : {},
    plan: /^no plan$/i.test(plan) ? '' : plan,
    status: '',
    periodEnd,
    windows,
  }
}

const parseCredential = (credential) => {
  const raw =
    typeof credential === 'string'
      ? credential
      : credential && typeof credential === 'object' && typeof credential.key === 'string'
        ? credential.key
        : ''
  return raw.trim().replace(/^bearer\s+/i, '').trim()
}

const httpError = (res) => {
  if (res.status === 401 || res.status === 403) {
    return core.makeError(core.ERR_UNAUTHORIZED, `HTTP ${res.status}`, {
      status: res.status,
      body: res.text,
    })
  }
  if (res.status === 429) {
    return core.makeError(core.ERR_RATE_LIMITED, 'HTTP 429', { status: 429, body: res.text })
  }
  const message =
    res.body && res.body.error && typeof res.body.error.message === 'string'
      ? res.body.error.message
      : `HTTP ${res.status}`
  return core.makeError(core.ERR_HTTP, message, { status: res.status, body: res.text })
}

const fetchUsage = async (credential, _extra, adapterCtx) => {
  const key = parseCredential(credential)
  if (!key) throw adapterCtx.makeError(adapterCtx.ERR_NO_KEY, 'openkodo api key required')
  const res = await adapterCtx.requestJsonRaw(
    USAGE_URL,
    { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    { timeoutMs: 10 * 1000 },
  )
  if (res.status < 200 || res.status >= 300) throw httpError(res)
  if (!res.body || typeof res.body !== 'object') {
    throw adapterCtx.makeError(adapterCtx.ERR_EMPTY, 'empty openkodo usage response')
  }
  return parseUsage(res.body, adapterCtx)
}

module.exports = {
  id: 'openkodo',
  label: 'OpenKodo',
  loginUrl: 'https://openkodo.ai/dashboard/keys',
  // 通用配置里把 OpenKodo 当供应商时填的就是这个接口（https://api.openkodo.ai/v1）
  matchesBaseUrl: (baseUrl) => {
    const url = core.parseUrl(baseUrl)
    return !!url && url.hostname === 'api.openkodo.ai'
  },
  authKind: 'apiKey',
  fetchUsage,
  parseUsage,
  parseCredential,
}
