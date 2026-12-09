// Kimi 订阅用量适配器。
//
// 移植自 Javis603/token-monitor（MIT）的 src/shared/providers/kimi/limits.js，
// 只保留「请求 → 解析 → 窗口」这一层。
//
// 两条数据来源：
//   1. Kimi Code 接口 GET https://api.kimi.com/coding/v1/usages（主凭证 API Key）；
//   2. 网页接口 POST .../BillingService/GetUsages（可选 extra.webToken），只补
//      Code 侧缺失的窗口，失败不影响已有数据。
'use strict'

const core = require('./core')

const KIMI_CODE_USAGES_URL = 'https://api.kimi.com/coding/v1/usages'
const KIMI_WEB_USAGES_URL =
  'https://www.kimi.com/apiv2/kimi.gateway.billing.v1.BillingService/GetUsages'
// 网页控制台会拒绝非浏览器客户端，接口本身也按浏览器会话签发 Cookie。
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

const SESSION_MAX_MINUTES = 6 * 60
const SESSION_WINDOW_MINUTES = 5 * 60
const WEEK_WINDOW_MINUTES = 7 * 24 * 60

const WINDOW_ORDER = ['session', 'week', 'month']

const pickNumber = (obj, keys) => {
  if (!obj || typeof obj !== 'object') return null
  for (const key of keys) {
    const value = core.num(obj[key])
    if (value !== null) return value
  }
  return null
}

const pickString = (obj, keys) => {
  if (!obj || typeof obj !== 'object') return ''
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

const pickRaw = (obj, keys) => {
  if (!obj || typeof obj !== 'object') return null
  for (const key of keys) {
    const value = obj[key]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return null
}

const objectAt = (body, keys) => {
  for (const key of keys) {
    const value = body && body[key]
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  }
  return null
}

const DETAIL_USED_KEYS = [
  'used', 'usedValue', 'used_value', 'usedAmount', 'used_amount',
  'currentValue', 'current_value', 'consumed', 'consumedValue', 'consumed_value',
]
const DETAIL_LIMIT_KEYS = [
  'limit', 'limitValue', 'limit_value', 'total', 'totalValue', 'total_value',
  'quota', 'quotaValue', 'quota_value', 'max', 'maxValue', 'max_value',
]
const DETAIL_REMAINING_KEYS = ['remaining', 'remainingValue', 'remaining_value']
const DETAIL_PERCENT_KEYS = ['percent', 'percentage', 'usedPercent', 'used_percent', 'usagePercentage', 'usage_percentage']
const DETAIL_RESET_KEYS = ['resetTime', 'reset_time', 'resetAt', 'reset_at']
const WINDOW_DURATION_KEYS = ['duration', 'windowDuration', 'window_duration', 'size', 'value', 'length']
const WINDOW_UNIT_KEYS = ['timeUnit', 'time_unit', 'unit', 'windowUnit', 'window_unit']
const LIMITS_ARRAY_KEYS = ['limits', 'limitInfos', 'limit_infos', 'rateLimits', 'rate_limits', 'windows']
const ENTRY_DETAIL_KEYS = ['detail', 'usage', 'quota']
const ENTRY_WINDOW_KEYS = ['window', 'period', 'rateLimit', 'rate_limit', 'timeWindow', 'time_window']

const firstArray = (body, keys) => {
  for (const key of keys) {
    if (Array.isArray(body && body[key])) return body[key]
  }
  return []
}

const firstObject = (entry, keys) => {
  for (const key of keys) {
    const value = entry && entry[key]
    if (value && typeof value === 'object') return value
  }
  return entry
}

const unwrapData = (rawBody) =>
  rawBody && typeof rawBody === 'object' && rawBody.data && typeof rawBody.data === 'object'
    ? rawBody.data
    : rawBody

// `*Ratio` 字段是 0-1 分数，乘 100 后不假设它会切到 0-100 刻度：
// 超过 100 表示超额消耗，交给 clamp 时保持「已用」语义。
const ratioPercent = (value) => {
  const ratio = core.num(value)
  if (ratio === null || ratio < 0) return null
  return core.clampPercent(ratio * 100)
}

const usedPercentFromDetail = (detail) => {
  if (!detail || typeof detail !== 'object') return null
  const used = pickNumber(detail, DETAIL_USED_KEYS)
  const limit = pickNumber(detail, DETAIL_LIMIT_KEYS)
  if (used !== null && limit !== null && limit > 0) return core.clampPercent((used / limit) * 100)
  const remaining = pickNumber(detail, DETAIL_REMAINING_KEYS)
  if (limit !== null && limit > 0 && remaining !== null) {
    return core.clampPercent(((limit - remaining) / limit) * 100)
  }
  const percent = pickNumber(detail, DETAIL_PERCENT_KEYS)
  return percent === null ? null : core.clampPercent(percent)
}

// Code 接口用 protobuf 枚举（TIME_UNIT_MINUTE 等），按子串匹配单位。
const windowMinutes = (duration, unit) => {
  const amount = core.num(duration)
  if (amount === null || amount <= 0) return null
  const text = String(unit || '').trim().toUpperCase()
  if (text.includes('MIN')) return amount
  if (text.includes('HOUR')) return amount * 60
  if (text.includes('DAY')) return amount * 24 * 60
  if (text.includes('WEEK')) return amount * 7 * 24 * 60
  if (text.includes('MONTH')) return amount * 30 * 24 * 60
  return null
}

const classifyByMinutes = (minutes) => {
  if (minutes !== null && minutes <= SESSION_MAX_MINUTES) return 'session'
  return 'week'
}

// 顶层 usage 的 name 有时带「小时 / hour」，其余按周处理。
const classifyByName = (name) => {
  const text = String(name || '').toLowerCase()
  if (/(hour|小时|時間|시간)/.test(text)) return 'session'
  return 'week'
}

const limitEntries = (body) =>
  firstArray(body, LIMITS_ARRAY_KEYS)
    .map((entry) => {
      const detail = firstObject(entry, ENTRY_DETAIL_KEYS)
      const percent = usedPercentFromDetail(detail)
      if (percent === null) return null
      const win = firstObject(entry, ENTRY_WINDOW_KEYS)
      return {
        percent,
        minutes: windowMinutes(pickNumber(win, WINDOW_DURATION_KEYS), pickString(win, WINDOW_UNIT_KEYS)),
        resetsAt: core.millisToIso(pickRaw(detail, DETAIL_RESET_KEYS) ?? pickRaw(win, DETAIL_RESET_KEYS)),
      }
    })
    .filter(Boolean)

// 兼容实现可能把两个窗口都塞进 limits[]：按分钟归类；单位解析不出来时按顺序
// 视作 5 小时 + 周。
const classifyPair = (entries) => {
  const [a, b] = entries
  const aMinutes = a.minutes
  const bMinutes = b.minutes
  if (aMinutes !== null && bMinutes !== null && classifyByMinutes(aMinutes) !== classifyByMinutes(bMinutes)) {
    return [
      { ...a, kind: classifyByMinutes(aMinutes) },
      { ...b, kind: classifyByMinutes(bMinutes) },
    ]
  }
  const [session, weekly] =
    aMinutes !== null || bMinutes !== null
      ? bMinutes === null || (aMinutes !== null && aMinutes <= bMinutes)
        ? [a, b]
        : [b, a]
      : [a, b]
  return [
    { ...session, kind: 'session' },
    { ...weekly, kind: 'week' },
  ]
}

// 解析一份 { usage, limits, usages }（Code 接口原样、网页 GetUsages 的
// FEATURE_CODING 条目都是这个形状）。
const parseUsageBody = (rawBody) => {
  const body = unwrapData(rawBody)
  const byKind = new Map()

  // 顶层 usage 是控制台展示的周额度，优先于 limits[]。
  const usage = body && body.usage
  if (usage && typeof usage === 'object') {
    const percent = usedPercentFromDetail(usage)
    if (percent !== null) {
      const name = pickString(usage, ['name', 'label', 'title'])
      const kind = classifyByName(name)
      byKind.set(kind, {
        key: kind,
        percent,
        resetsAt: core.millisToIso(pickRaw(usage, ['reset_at', 'resetAt', 'resetTime', 'reset_time'])),
      })
    }
  }

  const entries = limitEntries(body)
  const classified = entries.length === 2
    ? classifyPair(entries)
    : entries.map((entry) => ({ ...entry, kind: classifyByMinutes(entry.minutes) }))
  for (const entry of classified) {
    if (byKind.has(entry.kind)) continue
    byKind.set(entry.kind, {
      key: entry.kind,
      percent: entry.percent,
      resetsAt: entry.resetsAt || null,
    })
  }

  // 命名池：Code 侧的 5h 与月度总池。
  const pools = objectAt(body, ['usages'])
  if (!byKind.has('session')) {
    const source = objectAt(pools, ['limit_5h'])
    const percent = ratioPercent(source && (source.used_ratio ?? source.usedRatio))
    if (percent !== null) {
      byKind.set('session', {
        key: 'session',
        percent,
        resetsAt: core.millisToIso(pickRaw(source, ['reset_time', 'resetTime'])),
      })
    }
  }
  if (!byKind.has('month')) {
    const total = objectAt(pools, ['limit_month_total'])
    const percent = ratioPercent(total && (total.used_ratio ?? total.usedRatio))
    if (percent !== null) {
      byKind.set('month', {
        key: 'month',
        percent,
        resetsAt: core.millisToIso(pickRaw(total, ['reset_time', 'resetTime'])),
      })
    }
  }

  return WINDOW_ORDER.filter((key) => byKind.has(key)).map((key) => byKind.get(key))
}

// 网页响应：usages[] 里取 scope = FEATURE_CODING 的那一段。
const parseWebUsageBody = (rawBody) => {
  const body = unwrapData(rawBody)
  const usages = body && Array.isArray(body.usages) ? body.usages : []
  const coding = usages.find((entry) => entry && entry.scope === 'FEATURE_CODING')
  if (!coding) return []
  return parseUsageBody({ usage: coding.detail, limits: coding.limits })
}

// 用户可能粘贴 Bearer / access_token=… / Cookie 串，统一取 token 本身。
const normalizeWebToken = (value) => {
  let raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return ''
  raw = raw.replace(/^authorization\s*:\s*/i, '').replace(/^bearer\s+/i, '').trim()
  const storageMatch = raw.match(/^access_token\s*=\s*([^;\s'"]+)$/i)
  if (storageMatch) return storageMatch[1].trim()
  const cookieMatch = raw.match(/(?:^|[;\s])kimi-auth=([^;\s'"]+)/i)
  if (cookieMatch) return cookieMatch[1].trim()
  if (/^(?:cookie\s*:|curl\s)/i.test(raw) || raw.includes(';')) return ''
  return raw
}

// 网页接口的 JWT 会话头（可选，解析失败就不带）。
const jwtSessionHeaders = (token) => {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return {}
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return {
      ...(payload.device_id ? { 'x-msh-device-id': String(payload.device_id) } : {}),
      ...(payload.ssid ? { 'x-msh-session-id': String(payload.ssid) } : {}),
      ...(payload.sub ? { 'x-traffic-id': String(payload.sub) } : {}),
    }
  } catch (e) {
    return {}
  }
}

const webHeaders = (token) => {
  const timezone = core.localTimeZone()
  return {
    Authorization: `Bearer ${token}`,
    Cookie: `kimi-auth=${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Origin: 'https://www.kimi.com',
    Referer: 'https://www.kimi.com/code/console',
    'connect-protocol-version': '1',
    'x-language': 'en-US',
    'x-msh-platform': 'web',
    'User-Agent': BROWSER_USER_AGENT,
    ...(timezone ? { 'r-timezone': timezone } : {}),
    ...jwtSessionHeaders(token),
  }
}

const mergeWindows = (...groups) => {
  const byKey = new Map()
  for (const windows of groups) {
    for (const item of windows || []) {
      if (!byKey.has(item.key)) byKey.set(item.key, item)
    }
  }
  return WINDOW_ORDER.filter((key) => byKey.has(key)).map((key) => byKey.get(key))
}

// requestJson 把 429 标成 blocked，这里翻译成契约里的 rate_limited。
const asContractError = (ctx, error) => {
  if (error && error.code === ctx.ERR_HTTP && error.blocked) {
    return ctx.makeError(ctx.ERR_RATE_LIMITED, 'HTTP 429', { status: 429 })
  }
  return error
}

module.exports = {
  id: 'kimi',
  label: 'Kimi',
  authKind: 'apiKey',
  loginUrl: 'https://www.kimi.com/code/console',
  // 网页 access token 可选：Code 接口失败或缺少窗口时用它补。
  extraFields: [
    {
      key: 'webToken',
      labelKey: 'commonApp.subscription.field.webToken',
      type: 'password',
      secret: true,
      optional: true,
    },
  ],

  /**
   * @param {string} credential Kimi Code API Key
   * @param {{ webToken?: string }} extra
   * @param {object} ctx
   */
  async fetchUsage(credential, extra, ctx) {
    const key = core.isNonEmptyString(credential) ? credential.trim() : ''
    const webToken = normalizeWebToken(extra && extra.webToken)
    if (!key && !webToken) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key required')

    let codeWindows = []
    let codeError = null
    if (key) {
      try {
        const body = await ctx.requestJson(KIMI_CODE_USAGES_URL, {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
        })
        codeWindows = parseUsageBody(body)
      } catch (e) {
        codeError = asContractError(ctx, e)
      }
    }

    // 网页兜底：只在有 webToken、且 Code 侧还缺窗口时补，失败不影响已有窗口。
    let webWindows = []
    const missing = WINDOW_ORDER.some((kind) => !codeWindows.some((w) => w.key === kind))
    if (webToken && (!key || missing || codeError)) {
      try {
        const body = await ctx.requestJson(
          KIMI_WEB_USAGES_URL,
          webHeaders(webToken),
          { method: 'POST', body: JSON.stringify({ scope: ['FEATURE_CODING'] }) },
        )
        webWindows = parseWebUsageBody(body)
      } catch (e) {
        // 网页接口是补充数据，失败就跳过
      }
    }

    const windows = mergeWindows(codeWindows, webWindows)
    if (!windows.length) {
      if (codeError && codeError.code === ctx.ERR_UNAUTHORIZED) throw codeError
      if (codeError && codeError.code === ctx.ERR_RATE_LIMITED) throw codeError
      throw ctx.makeError(ctx.ERR_EMPTY, 'no usage windows returned')
    }

    return {
      account: { name: '', email: '' },
      plan: '',
      status: '',
      windows: windows.map((w) =>
        ctx.window({ key: w.key, usedPercent: w.percent, resetsAt: w.resetsAt || null }),
      ),
    }
  },
}

// ==================== i18n ====================
//
// 无需新增 key：webToken 字段复用 commonApp.subscription.field.webToken
// （zh-CN「网页 Token（可选）」/ en-US「Web token (optional)」），
// 窗口 key 复用既有的 session / week / month。
