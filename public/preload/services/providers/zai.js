// Z.ai / GLM 个人版订阅用量（API Key 类型，支持 global 与 bigmodel-cn 两个区域）。
//
// 只移植「读额度」这一段：GET /api/monitor/usage/quota/limit 取套餐窗口，
// 可选 GET /api/biz/account/query-customer-account-report 取现金余额。
// ZCode 本地登录态的发现不在本适配器范围内，凭证一律由调用方以明文传入。
'use strict'

const core = require('./core')

const ZAI_BASE_URLS = {
  global: 'https://api.z.ai',
  'bigmodel-cn': 'https://open.bigmodel.cn',
}
const ZAI_QUOTA_PATH = '/api/monitor/usage/quota/limit'
const ZAI_BALANCE_PATH = '/api/biz/account/query-customer-account-report'

const normalizeRegion = (value) => (String(value || '').trim().toLowerCase() === 'bigmodel-cn' ? 'bigmodel-cn' : 'global')

const baseUrlOf = (region) => ZAI_BASE_URLS[normalizeRegion(region)]

const quotaUrlOf = (region) => `${baseUrlOf(region)}${ZAI_QUOTA_PATH}`

const currencyOf = (region) => (normalizeRegion(region) === 'bigmodel-cn' ? 'CNY' : 'USD')

// unit: 5=分钟 / 3=小时 / 1=天 / 6=周
const windowMinutesOf = (unit, number) => {
  if (!Number.isFinite(unit) || !Number.isFinite(number) || number <= 0) return null
  if (unit === 5) return number
  if (unit === 3) return number * 60
  if (unit === 1) return number * 24 * 60
  if (unit === 6) return number * 7 * 24 * 60
  return null
}

// 接口把总量放在 usage，剩余放在 remaining，已用放在 currentValue；
// 三者都可能缺席，回退到 percentage。返回 0-100 的「已用」百分比或 null。
const usedPercentOf = (limit) => {
  const total = core.num(limit?.usage)
  const remaining = core.num(limit?.remaining)
  const currentValue = core.num(limit?.currentValue ?? limit?.current_value)
  if (total !== null && total > 0) {
    let usedRaw = null
    if (remaining !== null) {
      const usedFromRemaining = total - remaining
      usedRaw = currentValue === null ? usedFromRemaining : Math.max(usedFromRemaining, currentValue)
    } else if (currentValue !== null) {
      usedRaw = currentValue
    }
    if (usedRaw !== null) {
      const used = Math.max(0, Math.min(total, usedRaw))
      return Math.max(0, Math.min(100, (used / total) * 100))
    }
  }
  return core.percentOf(limit?.percentage ?? limit?.usedPercent ?? limit?.used_percent)
}

const resetAtOf = (limit) => core.millisToIso(limit?.nextResetTime ?? limit?.next_reset_time)

const makeWindow = (limit, { key, labelKey }) => {
  const usedPercent = usedPercentOf(limit)
  if (usedPercent === null) return null
  return core.window({
    key,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: resetAtOf(limit),
    used: core.num(limit?.currentValue ?? limit?.current_value),
    limit: core.num(limit?.usage),
    remaining: core.num(limit?.remaining),
    labelKey,
  })
}

// 把 quota 响应解析成窗口列表。TYPE 为 TOKENS_LIMIT / CREDIT_LIMIT 的是套餐窗口，
// 按时长排序后最短的当 session、最长的当 week；TIME_LIMIT 是 MCP 的月度额度。
const parseZaiUsage = (quotaBody) => {
  const data = quotaBody && typeof quotaBody === 'object' ? quotaBody.data || quotaBody : null
  const limits = Array.isArray(data?.limits) ? data.limits : []
  const tokenLimits = []
  let timeLimit = null

  for (const limit of limits) {
    if (!limit || typeof limit !== 'object') continue
    const type = String(limit.type || limit.limit_type || '').trim().toUpperCase()
    if ((type === 'TOKENS_LIMIT' || type === 'CREDIT_LIMIT') && usedPercentOf(limit) !== null) {
      tokenLimits.push(limit)
    } else if (type === 'TIME_LIMIT' && usedPercentOf(limit) !== null) {
      timeLimit = limit
    }
  }

  const minutesOf = (limit) => windowMinutesOf(core.num(limit?.unit), core.num(limit?.number)) ?? Number.MAX_SAFE_INTEGER
  tokenLimits.sort((a, b) => minutesOf(a) - minutesOf(b))

  const windows = []
  if (tokenLimits.length >= 2) {
    const session = makeWindow(tokenLimits[0], { key: 'session' })
    if (session) windows.push(session)
    const weekly = makeWindow(tokenLimits[tokenLimits.length - 1], { key: 'week' })
    if (weekly) windows.push(weekly)
  } else if (tokenLimits.length === 1) {
    // 只有一个窗口：≤6 小时按 session，否则按 week
    const only = tokenLimits[0]
    const minutes = minutesOf(only)
    const sessionLike = minutes !== Number.MAX_SAFE_INTEGER && minutes <= 6 * 60
    const single = makeWindow(only, { key: sessionLike ? 'session' : 'week' })
    if (single) windows.push(single)
  }

  if (timeLimit) {
    const mcp = makeWindow(timeLimit, { key: 'month', labelKey: 'mcp' })
    if (mcp) windows.push(mcp)
  }

  return {
    plan: String(data?.planName || data?.plan_name || data?.packageName || data?.package_name || '').trim(),
    windows,
  }
}

// HTTP200 也可能是业务拒绝（code 401/403），与 HTTP 401/403 同样处理；
// code 500 表示 Key 有效但没有套餐，按「没有窗口」返回而不是失败。
const parseZaiResponse = (res, ctx) => {
  if (res.status === 401 || res.status === 403) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'unauthorized', { status: res.status })
  }
  if (res.status === 429) {
    throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'HTTP 429', { status: 429 })
  }
  if (res.status < 200 || res.status >= 300) {
    throw ctx.makeError(ctx.ERR_HTTP, `HTTP ${res.status}`, { status: res.status, body: res.text })
  }
  if (!res.body || typeof res.body !== 'object') {
    throw ctx.makeError(ctx.ERR_EMPTY, 'empty body')
  }
  const rawCode = res.body.code
  const code = typeof rawCode === 'number' ? rawCode : /^\d+$/.test(String(rawCode || '').trim()) ? Number(rawCode) : null
  if (code === 401 || code === 403) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, `body code ${code}`)
  }
  // 500：Key 有效但无套餐 / 无配额，属于状态而非传输错误
  if (code === 500) return { ...res.body, __noWindows: true }
  return res.body
}

const fetchQuota = (region, credential, ctx) =>
  ctx
    .requestJsonRaw(quotaUrlOf(region), {
      Authorization: `Bearer ${credential}`,
      Accept: 'application/json',
    })
    .then((res) => parseZaiResponse(res, ctx))

// 余额接口是可选数据源：失败、无权限或结构不认识都只是不展示余额，不影响套餐窗口。
const fetchBalance = async (region, credential, ctx) => {
  try {
    const res = await ctx.requestJsonRaw(`${baseUrlOf(region)}${ZAI_BALANCE_PATH}`, {
      Authorization: `Bearer ${credential}`,
      Accept: 'application/json',
    })
    const body = parseZaiResponse(res, ctx)
    const remaining = core.num(body?.data?.availableBalance)
    if (remaining === null) return null
    return core.window({
      key: 'credits',
      labelKey: 'credits',
      remaining: Math.max(0, remaining),
      currency: currencyOf(region),
    })
  } catch {
    return null
  }
}

module.exports = {
  id: 'zai',
  label: 'Z.ai',
  loginUrl: 'https://z.ai/manage-apikey/apikey-list',
  authKind: 'apiKey',
  extraFields: [
    {
      key: 'region',
      labelKey: 'commonApp.subscription.field.region',
      type: 'select',
      secret: false,
      optional: true,
      options: [
        { value: 'global', label: 'Global (api.z.ai)' },
        { value: 'bigmodel-cn', label: 'BigModel CN (open.bigmodel.cn)' },
      ],
    },
  ],

  async fetchUsage(credential, extra, ctx) {
    const key = typeof credential === 'string' ? credential.trim() : ''
    if (!key) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key required')
    const region = normalizeRegion(extra?.region)

    const [quotaResult, balanceWindow] = await Promise.all([
      fetchQuota(region, key, ctx),
      fetchBalance(region, key, ctx),
    ])

    const usage = quotaResult.__noWindows ? { plan: '', windows: [] } : parseZaiUsage(quotaResult)
    const windows = balanceWindow ? [...usage.windows, balanceWindow] : usage.windows

    return {
      account: { name: '', email: '' },
      plan: usage.plan,
      status: windows.length ? '' : 'unavailable',
      windows,
    }
  },

  // 供 zai-team 复用：团队版的网关与响应信封完全一致
  parseZaiUsage,
  parseZaiResponse,
}

// 窗口 key 清单：
//   session = 最短 TOKENS_LIMIT / CREDIT_LIMIT 窗口（≤6 小时或两档中的较短者）
//   week    = 最长 TOKENS_LIMIT / CREDIT_LIMIT 窗口
//   month   = TIME_LIMIT（MCP 月度额度），labelKey = 'mcp'
//   credits = 账户可用余额（可选，region 决定 currency：global=USD / bigmodel-cn=CNY）
//
// i18n：本适配器复用了已有 key（commonApp.subscription.field.region、
// commonApp.subscription.window.mcp / credits），无新增。
