// 阿里云百炼 Token Plan（团队 / 个人）订阅额度。
//
// 移植自 Javis603/token-monitor 的 `src/shared/providers/alibaba/limits.js`（MIT），
// 只保留「控制台 Cookie → 额度」这一段；本机 Bailian CLI 通道不搬（本应用没有那个客户端）。
//
// 四种控制台变体（主机、网关、产品码、窗口形状都不同，所以合成一个枚举）：
//   cn             百炼        团队  GetSubscriptionSummary → 账户月度总量
//   intl           Model Studio 团队  GetSubscriptionSummary → 账户月度总量
//   cn-personal    百炼        个人  滚动窗口 API → 5 小时 / 每周 / 月度
//   intl-personal  Model Studio 个人  滚动窗口 API → 5 小时 / 每周 / 月度
//
// 凭证：浏览器里百炼 / Model Studio 控制台的完整 Cookie 头。个人版额度来自
// `bailian-cs` / `bailian-singapore-cs` 另一台主机，Cookie 要从额度请求里复制，
// 不能只从仪表盘页面拿；UI 的说明文案会提示这一点。
//
// 控制台所有响应都是 HTTP 200 + body 里的业务码，所以错误 envelope 必须整棵遍历：
// 只有 `success: false` / 401 / 403 / login 文案才算凭证失效，其它都当接口不可用。
'use strict'

const crypto = require('node:crypto')

const DEFAULT_VARIANT = 'cn'
const BSS_SERVICE_CODE = 'BssOpenAPI-V3'
const SUBSCRIPTION_SUMMARY_ACTION = 'GetSubscriptionSummary'
const SEAT_SUMMARY_ACTION = 'GetSeatSubscriptionSummary'
const PERSONAL_CONSOLE_PRODUCT = 'sfm_bailian'
const PERSONAL_USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
const PERSONAL_SUBSCRIPTION_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription'
const PERSONAL_QUOTA_CONFIG_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config'

const FETCH_TIMEOUT_MS = 20 * 1000
const SEC_TOKEN_TIMEOUT_MS = 10 * 1000
const SEAT_SUMMARY_TIMEOUT_MS = 5 * 1000
const PERSONAL_USAGE_MAX_ATTEMPTS = 3
const PERSONAL_USAGE_RETRY_MS = 400

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

const VARIANTS = {
  cn: {
    id: 'cn',
    personal: false,
    gatewayOrigin: 'https://bailian.console.aliyun.com',
    quotaOrigin: 'https://bailian.console.aliyun.com',
    dashboardUrl: 'https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan',
    regionId: 'cn-beijing',
    productCode: 'sfm_tokenplanteams_dp_cn',
    personalApiAction: 'BroadScopeAspnGateway',
    personalConsoleSite: 'BAILIAN_ALIYUN',
  },
  intl: {
    id: 'intl',
    personal: false,
    gatewayOrigin: 'https://modelstudio.console.alibabacloud.com',
    quotaOrigin: 'https://modelstudio.console.alibabacloud.com',
    dashboardUrl: 'https://modelstudio.console.alibabacloud.com/ap-southeast-1/?tab=plan#/efm/subscription/token-plan',
    regionId: 'ap-southeast-1',
    productCode: 'sfm_tokenplanteams_dp_intl',
    personalApiAction: 'IntlBroadScopeAspnGateway',
    // 上游控制台自己的拼写（少一个 b），不能改
    personalConsoleSite: 'MODELSTUDIO_ALBABACLOUD',
  },
  'cn-personal': {
    id: 'cn-personal',
    personal: true,
    gatewayOrigin: 'https://bailian.console.aliyun.com',
    quotaOrigin: 'https://bailian-cs.console.aliyun.com',
    dashboardUrl: 'https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan/personal',
    regionId: 'cn-beijing',
    productCode: 'sfm_tokenplansolo_public_cn',
    personalApiAction: 'BroadScopeAspnGateway',
    personalConsoleSite: 'BAILIAN_ALIYUN',
  },
  'intl-personal': {
    id: 'intl-personal',
    personal: true,
    gatewayOrigin: 'https://modelstudio.console.alibabacloud.com',
    quotaOrigin: 'https://bailian-singapore-cs.alibabacloud.com',
    dashboardUrl: 'https://modelstudio.console.alibabacloud.com/ap-southeast-1/?tab=plan#/efm/subscription/token-plan/personal',
    regionId: 'ap-southeast-1',
    productCode: 'sfm_tokenplansolo_public_intl',
    personalApiAction: 'IntlBroadScopeAspnGateway',
    personalConsoleSite: 'MODELSTUDIO_ALBABACLOUD',
  },
}

const variantOf = (extra) => {
  const raw = String((extra && extra.variant) || '').trim().toLowerCase()
  return VARIANTS[raw] ? raw : DEFAULT_VARIANT
}

// 用户在开发者工具里复制 Cookie 时可能带引号或「Cookie: 」前缀；至少要有一个
// `name=value` 对，否则把一段网址/查询串当成 Cookie 存下来后会永远 401。
const normalizeCookie = (value) => {
  let raw = String(value || '').trim()
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim()
  }
  raw = raw.replace(/^cookie\s*:\s*/i, '').trim()
  return /(?:^|;\s*)[A-Za-z0-9!#$%&'*+\-.^_`|~]+=/.test(raw) ? raw : ''
}

const cookieValue = (cookieHeader, name) => {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(cookieHeader || '')
  return match ? match[1].trim() : ''
}

// ==================== 容错读取（控制台返回结构不稳定） ====================

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const toNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    const parsed = Number(text)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

const toText = (value) => (typeof value === 'string' ? value.trim() : '')

// 秒 / 毫秒 / 控制台的 `yyyy-MM-dd HH:mm:ss` 都可能出现。无时区字符串按 UTC+8
// （北京 / 新加坡控制台）解释，避免跟着设备时区漂。
const toIsoDate = (value) => {
  const numeric = toNumber(value)
  if (numeric !== null && numeric > 0) {
    const ms = numeric >= 1_000_000_000_000 ? numeric : numeric * 1000
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  const text = toText(value)
  if (!text) return null
  const pinned = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(text)
    ? `${text.replace(' ', 'T')}+08:00`
    : text
  const parsed = new Date(pinned)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

const percentagePoints = (ratio) => {
  const value = toNumber(ratio)
  if (value === null) return null
  return Math.min(Math.max(value, 0), 1) * 100
}

// 控制台自己都会在 totalValue / TotalValue 之间摇摆，键名一律忽略大小写
const pickKey = (object, name) => {
  if (!isPlainObject(object)) return undefined
  const wanted = String(name).toLowerCase()
  for (const [key, value] of Object.entries(object)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

const findObjectWithAnyKey = (value, keys) => {
  const wanted = keys.map((key) => String(key).toLowerCase())
  if (isPlainObject(value)) {
    if (Object.keys(value).some((key) => wanted.includes(key.toLowerCase()))) return value
    for (const nested of Object.values(value)) {
      const found = findObjectWithAnyKey(nested, keys)
      if (found) return found
    }
    return null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findObjectWithAnyKey(item, keys)
      if (found) return found
    }
  }
  return null
}

// 一次只搜一个键，且在整个树里保持调用方的优先级：深层的高优先键也能胜过浅层的低优先键
const findByKey = (value, key, coerce) => {
  const wanted = key.toLowerCase()
  if (isPlainObject(value)) {
    for (const [name, nested] of Object.entries(value)) {
      if (name.toLowerCase() !== wanted) continue
      const coerced = coerce(nested)
      if (coerced !== null && coerced !== '') return coerced
    }
    for (const nested of Object.values(value)) {
      const found = findByKey(nested, key, coerce)
      if (found !== null && found !== '') return found
    }
    return null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findByKey(item, key, coerce)
      if (found !== null && found !== '') return found
    }
  }
  return null
}

const firstNumber = (value, keys) => {
  for (const key of keys) {
    const found = findByKey(value, key, toNumber)
    if (found !== null) return found
  }
  return null
}

const firstString = (value, keys) => {
  for (const key of keys) {
    const found = findByKey(value, key, toText)
    if (found) return found
  }
  return ''
}

const firstDate = (value, keys) => {
  for (const key of keys) {
    const found = findByKey(value, key, toIsoDate)
    if (found) return found
  }
  return null
}

const PLAN_NAME_KEYS = [
  'planName',
  'packageName',
  'commodityName',
  'specType',
  'instanceName',
  'displayName',
  'productName',
  'name',
  'title',
  'planType',
]
const USED_KEYS = [
  'usedQuota',
  'usedCredits',
  'usedCredit',
  'consumedCredits',
  'usedAmount',
  'consumeAmount',
  'usedValue',
  'consumedValue',
  'usage',
  'used',
]
const TOTAL_KEYS = [
  'totalQuota',
  'totalCredits',
  'totalCredit',
  'creditLimit',
  'creditsTotal',
  'monthlyTotalQuota',
  'totalValue',
  'cycleTotalValue',
  'quota',
  'amount',
]
const REMAINING_KEYS = [
  'remainingQuota',
  'remainQuota',
  'remainingCredits',
  'remainingCredit',
  'availableCredits',
  'availableAmount',
  'remainAmount',
  'totalSurplusValue',
  'surplusValue',
  'cycleSurplusValue',
  'balance',
  'remaining',
]
const COUNT_KEYS = ['totalCount', 'subscriptionTotalNumber']
const SEC_TOKEN_KEYS = ['secToken', 'sec_token']
const UID_KEYS = ['uid', 'userId', 'aliyunId', 'pk']

// 网关会把 JSON 再包一层字符串（`{"data":"{\"foo\":1}"}`），不展开就会读成空数据
const expandEmbeddedJson = (value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value
    try {
      return expandEmbeddedJson(JSON.parse(trimmed))
    } catch {
      return value
    }
  }
  if (Array.isArray(value)) return value.map(expandEmbeddedJson)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, nested] of Object.entries(value)) out[key] = expandEmbeddedJson(nested)
    return out
  }
  return value
}

// ==================== 错误 envelope ====================

const toBoolean = (value) => {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const raw = value.trim().toLowerCase()
    if (raw === 'true') return true
    if (raw === 'false') return false
  }
  return null
}

const looksLikeLoginFailure = (text) =>
  /needlogin|notlogined|postonlyortokenerror|tokenerror|request has expired|refresh page|请求已经过期|\blogin\b/i.test(
    String(text || ''),
  )

const looksLikePermissionFailure = (text) => {
  const raw = String(text || '')
  // 工作区权限失败不是凭证失败：让用户重贴 Cookie 只会再次失败
  if (/workspace\.notauthoris?zed/i.test(raw)) return false
  return /notauthoris?zed|not authoris?zed|unauthoris?zed|access denied|forbidden/i.test(raw)
}

// 外层可能包着成功的 200，真正报错的是内层 frame
const failingFrame = (value) => {
  if (isPlainObject(value)) {
    if (toBoolean(value.success) === false || toBoolean(value.Success) === false) return value
    for (const nested of Object.values(value)) {
      const found = failingFrame(nested)
      if (found) return found
    }
    return null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = failingFrame(item)
      if (found) return found
    }
  }
  return null
}

const describeFailure = (frame, payload) => {
  const code = firstString(frame, ['errorCode', 'code']) || firstString(payload, ['errorCode', 'code'])
  const message =
    firstString(frame, ['errorMsg', 'message', 'msg', 'statusMessage']) ||
    firstString(payload, ['errorMsg', 'message', 'msg', 'statusMessage']) ||
    code ||
    'request was not successful'
  return { code, message, combined: `${code} ${message}` }
}

const classifyFailure = (frame, payload, ctx) => {
  const { message, combined } = describeFailure(frame, payload)
  if (looksLikeLoginFailure(combined) || looksLikePermissionFailure(combined)) {
    return ctx.makeError(ctx.ERR_UNAUTHORIZED, `alibaba: ${message}`)
  }
  return ctx.makeError(ctx.ERR_EMPTY, `alibaba: ${message}`)
}

const throwIfErrorPayload = (payload, ctx) => {
  if (!isPlainObject(payload)) return
  const unauthorized = (message) => ctx.makeError(ctx.ERR_UNAUTHORIZED, `alibaba: ${message}`)

  if (toBoolean(payload.successResponse) === false) {
    const code = firstNumber(payload, ['statusCode', 'status_code', 'code'])
    if (code === 401 || code === 403) throw unauthorized('credentials are invalid')
    throw classifyFailure(payload, payload, ctx)
  }

  const failing = failingFrame(payload)
  if (failing) throw classifyFailure(failing, payload, ctx)

  const statusCode = firstNumber(payload, ['statusCode', 'status_code', 'code'])
  if (statusCode !== null && statusCode !== 0 && statusCode !== 200) {
    if (statusCode === 401 || statusCode === 403) throw unauthorized('credentials are invalid')
    if (statusCode === 429) throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'alibaba: rate limited')
    const { message } = describeFailure(payload, payload)
    throw ctx.makeError(ctx.ERR_EMPTY, `alibaba: ${message}`)
  }

  const { message, combined } = describeFailure(payload, payload)
  if (looksLikeLoginFailure(combined) || looksLikePermissionFailure(combined)) {
    throw unauthorized(message)
  }
}

const looksLikeLoginHtml = (text) => {
  const lower = String(text || '').toLowerCase()
  return lower.includes('<html') && /login|sign ?in/.test(lower)
}

const parseConsoleBody = (text, ctx) => {
  if (!text || !String(text).trim()) throw ctx.makeError(ctx.ERR_EMPTY, 'alibaba: empty response')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    if (looksLikeLoginHtml(text)) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'alibaba: signed out')
    throw ctx.makeError(ctx.ERR_EMPTY, 'alibaba: non-JSON response')
  }
  const expanded = expandEmbeddedJson(parsed)
  if (!isPlainObject(expanded)) throw ctx.makeError(ctx.ERR_EMPTY, 'alibaba: unexpected payload')
  throwIfErrorPayload(expanded, ctx)
  return expanded
}

// ==================== 团队：GetSubscriptionSummary ====================

const subscriptionSummaryFrame = (payload) => {
  const quotaKeys = [...USED_KEYS, ...TOTAL_KEYS, ...REMAINING_KEYS]
  const lowered = new Set(quotaKeys.map((key) => key.toLowerCase()))
  const hasQuotaKey = (frame) => Object.keys(frame).some((key) => lowered.has(key.toLowerCase()))

  for (const key of ['data', 'successResponse']) {
    const frame = pickKey(findObjectWithAnyKey(payload, [key]), key)
    if (!isPlainObject(frame)) continue
    if (hasQuotaKey(frame)) return frame
    const nested = findObjectWithAnyKey(frame, quotaKeys)
    if (nested) return nested
    if (findObjectWithAnyKey(frame, COUNT_KEYS)) return frame
  }
  return findObjectWithAnyKey(payload, [...quotaKeys, ...COUNT_KEYS]) || payload
}

const parseTeamSummary = (payload, ctx) => {
  const frame = subscriptionSummaryFrame(payload)
  const total = firstNumber(frame, TOTAL_KEYS)
  const reportedRemaining = firstNumber(frame, REMAINING_KEYS)
  const reportedUsed = firstNumber(frame, USED_KEYS)
  // 接口可能只给 used + total 或 remaining + total；另一侧能算就补上，
  // 否则 UI 拿不到「剩余」会把进度条画成 0。
  const used =
    reportedUsed !== null
      ? reportedUsed
      : total !== null && reportedRemaining !== null
        ? Math.max(0, total - reportedRemaining)
        : null
  const remaining =
    reportedRemaining !== null
      ? reportedRemaining
      : total !== null && used !== null
        ? Math.max(0, total - used)
        : null
  const subscriptions = firstNumber(frame, COUNT_KEYS)
  const resetsAt = toIsoDate(pickKey(frame, 'cycleEndTime')) || toIsoDate(pickKey(frame, 'resetTime'))
  const uidValue = firstNumber(payload, UID_KEYS) ?? firstString(payload, UID_KEYS)
  const planName = firstString(frame, PLAN_NAME_KEYS) || firstString(payload, PLAN_NAME_KEYS)

  if (total === null && remaining === null && used === null && subscriptions === null) {
    throw ctx.makeError(ctx.ERR_EMPTY, 'alibaba: no subscription summary')
  }

  return {
    uid: uidValue === null || uidValue === '' ? '' : String(uidValue),
    planName: planName || ((subscriptions ?? 0) > 0 || total !== null ? 'Token Plan' : ''),
    used,
    total,
    remaining,
    subscriptions,
    resetsAt,
  }
}

// 座位组各自有续费日，只有全部一致且在未来时才拿来当账户重置时间
const teamSeatResetAt = (payload, productCode, now) => {
  const data = pickKey(payload, 'data') ?? payload
  const summary = pickKey(data, 'data') ?? data
  const reportedProduct = pickKey(summary, 'productCode')
  if (reportedProduct && reportedProduct !== productCode) return null
  const groups = pickKey(summary, 'subscriptionGroupList')
  if (!Array.isArray(groups) || !groups.length) return null
  const resets = groups.map((group) => toIsoDate(pickKey(group, 'nextCycleFlushTime')))
  const [reset] = resets
  return reset && Date.parse(reset) > now && resets.every((value) => value === reset) ? reset : null
}

const teamWindows = (summary, ctx) => {
  // 没有生效中的订阅：凭证有效，但没额度可画
  if (summary.total === null && summary.remaining === null && summary.used === null) return []
  const total = summary.total
  const ratio = total !== null && total > 0
  return [
    ctx.window({
      key: 'month',
      used: summary.used,
      limit: total,
      remaining: summary.remaining,
      // 有总量时同时给出百分比，窗口条和「剩余 N%」不依赖 used/limit 的换算
      usedPercent: ratio && summary.used !== null ? (summary.used / total) * 100 : undefined,
      remainingPercent: ratio && summary.remaining !== null ? (summary.remaining / total) * 100 : undefined,
      resetsAt: summary.resetsAt,
    }),
  ]
}

// ==================== 个人：滚动窗口 API ====================

const PERSONAL_PLAN_LABELS = { lite: 'Lite', standard: 'Standard', pro: 'Pro', max: 'Max' }

const personalPlanCode = (payload) =>
  firstString(payload, ['specCode', 'spec_code', 'planName', 'plan_name']).toLowerCase()

const personalQuotaTotals = (payload, planCode) => {
  if (!planCode || !isPlainObject(payload)) return { fiveHour: null, weekly: null, monthly: null }
  const quota = findByKey(payload, planCode, (value) => (isPlainObject(value) ? value : null))
  if (!isPlainObject(quota)) return { fiveHour: null, weekly: null, monthly: null }
  return {
    fiveHour: firstNumber(quota, ['five_hour', 'fiveHour']),
    weekly: firstNumber(quota, ['weekly']),
    monthly: firstNumber(quota, ['monthly']),
  }
}

const parsePersonalUsage = (usagePayload, subscriptionPayload, quotaConfigPayload, ctx) => {
  const fiveHourPercent = percentagePoints(firstNumber(usagePayload, ['per5HourPercentage']))
  const weeklyPercent = percentagePoints(firstNumber(usagePayload, ['per1WeekPercentage']))
  const monthlyPercent = percentagePoints(firstNumber(usagePayload, ['per1MonthPercentage']))
  if (fiveHourPercent === null && weeklyPercent === null && monthlyPercent === null) {
    throw ctx.makeError(ctx.ERR_EMPTY, 'alibaba: no usage windows')
  }

  const planCode = personalPlanCode(subscriptionPayload)
  const quota = personalQuotaTotals(quotaConfigPayload, planCode)
  const uidValue =
    firstNumber(usagePayload, UID_KEYS) ??
    firstString(usagePayload, UID_KEYS) ??
    firstNumber(subscriptionPayload, UID_KEYS) ??
    firstString(subscriptionPayload, UID_KEYS)
  return {
    uid: uidValue === null || uidValue === undefined || uidValue === '' ? '' : String(uidValue),
    planName: planCode ? PERSONAL_PLAN_LABELS[planCode] || planCode : 'Personal',
    fiveHourPercent,
    fiveHourTotal: quota.fiveHour,
    fiveHourResetsAt: firstDate(usagePayload, ['per5HourResetTime']),
    weeklyPercent,
    weeklyTotal: quota.weekly,
    weeklyResetsAt: firstDate(usagePayload, ['per1WeekResetTime']),
    monthlyPercent,
    monthlyTotal: quota.monthly,
    monthlyResetsAt: firstDate(usagePayload, ['per1MonthResetTime']),
  }
}

const personalWindows = (usage, ctx) => {
  // 接口只有已用百分比；quota-config 认得套餐时才有总量。有总量就补出已用数量，
  // 让 UI 显示「已用 / 上限」而不是「0 / 上限」。
  const usedOf = (percent, total) =>
    total !== null && total !== undefined ? Math.round((percent / 100) * total * 100) / 100 : undefined
  const windows = []
  if (usage.fiveHourPercent !== null) {
    windows.push(
      ctx.window({
        key: 'session',
        usedPercent: usage.fiveHourPercent,
        remainingPercent: 100 - usage.fiveHourPercent,
        used: usedOf(usage.fiveHourPercent, usage.fiveHourTotal),
        limit: usage.fiveHourTotal,
        resetsAt: usage.fiveHourResetsAt,
      }),
    )
  }
  if (usage.weeklyPercent !== null) {
    windows.push(
      ctx.window({
        key: 'week',
        usedPercent: usage.weeklyPercent,
        remainingPercent: 100 - usage.weeklyPercent,
        used: usedOf(usage.weeklyPercent, usage.weeklyTotal),
        limit: usage.weeklyTotal,
        resetsAt: usage.weeklyResetsAt,
      }),
    )
  }
  if (usage.monthlyPercent !== null) {
    windows.push(
      ctx.window({
        key: 'month',
        usedPercent: usage.monthlyPercent,
        remainingPercent: 100 - usage.monthlyPercent,
        used: usedOf(usage.monthlyPercent, usage.monthlyTotal),
        limit: usage.monthlyTotal,
        resetsAt: usage.monthlyResetsAt,
      }),
    )
  }
  return windows
}

// ==================== 传输 ====================

const consoleHeaders = (cookieHeader, variant, extra) => {
  const headers = {
    Accept: '*/*',
    'Content-Type': 'application/x-www-form-urlencoded',
    Cookie: cookieHeader,
    Origin: variant.gatewayOrigin,
    // 只给 origin：带路径的 Referer 会被 Chromium 当作跨源丢掉
    Referer: `${variant.gatewayOrigin}/`,
    'User-Agent': BROWSER_UA,
    'X-Requested-With': 'XMLHttpRequest',
    ...(extra || {}),
  }
  const csrf =
    cookieValue(cookieHeader, 'login_aliyunid_csrf') || cookieValue(cookieHeader, 'csrf')
  if (csrf) {
    headers['x-xsrf-token'] = csrf
    headers['x-csrf-token'] = csrf
  }
  return headers
}

const throwForHttpStatus = (status, ctx) => {
  if (status === 401 || status === 403) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'alibaba: session not authorized', { status })
  }
  if (status === 429) throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'alibaba: rate limited', { status })
  throw ctx.makeError(ctx.ERR_HTTP, `alibaba: HTTP ${status}`, { status })
}

const SEC_TOKEN_PATTERNS = [
  /"secToken"\s*:\s*"([^"]+)"/,
  /"sec_token"\s*:\s*"([^"]+)"/,
  /SEC_TOKEN['"]?\s*[:=]\s*['"]([^'"]+)['"]/,
  /sec(?:_t|T)oken['"]?\s*[:=]\s*['"]([^'"]+)['"]/,
]

const secTokenFromHtml = (html) => {
  for (const pattern of SEC_TOKEN_PATTERNS) {
    const match = pattern.exec(String(html || ''))
    if (match && match[1].trim()) return match[1].trim()
  }
  return ''
}

// 部分账号不带控制台的 sec_token 会被网关拒绝，先尽力取一次；取不到不是错误
const resolveSecToken = async (cookieHeader, variant, ctx) => {
  const attempts = [
    async () => {
      const res = await ctx.requestJsonRaw(variant.dashboardUrl, {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Cookie: cookieHeader,
        Referer: `${variant.gatewayOrigin}/`,
        'User-Agent': BROWSER_UA,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      }, { timeoutMs: SEC_TOKEN_TIMEOUT_MS })
      if (res.status < 200 || res.status >= 300) return ''
      return secTokenFromHtml(res.text)
    },
    async () => {
      const res = await ctx.requestJsonRaw(`${variant.gatewayOrigin}/tool/user/info.json`, {
        Accept: 'application/json, text/plain, */*',
        Cookie: cookieHeader,
        Referer: `${variant.gatewayOrigin}/`,
        'User-Agent': BROWSER_UA,
      }, { timeoutMs: SEC_TOKEN_TIMEOUT_MS })
      if (res.status < 200 || res.status >= 300) return ''
      const body = res.body !== null ? res.body : safeJson(res.text)
      return firstString(expandEmbeddedJson(body), SEC_TOKEN_KEYS)
    },
  ]

  for (const attempt of attempts) {
    try {
      const token = await attempt()
      if (token) return token
    } catch {
      // 控制台壳页面 / tool 接口都可能被拦；继续下一个来源
    }
  }
  return cookieValue(cookieHeader, 'sec_token')
}

const safeJson = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const fetchTeamSummary = async (action, cookieHeader, variant, secToken, ctx, timeoutMs) => {
  const url = `${variant.quotaOrigin}/data/api.json?action=${action}&product=${BSS_SERVICE_CODE}&_tag=`
  const body = new URLSearchParams({
    product: BSS_SERVICE_CODE,
    action,
    params: JSON.stringify({ ProductCode: variant.productCode }),
    region: variant.regionId,
  })
  if (secToken) body.set('sec_token', secToken)

  const res = await ctx.requestJsonRaw(
    url,
    consoleHeaders(cookieHeader, variant),
    { method: 'POST', body: body.toString(), timeoutMs: timeoutMs || FETCH_TIMEOUT_MS },
  )
  if (res.status < 200 || res.status >= 300) throwForHttpStatus(res.status, ctx)
  return parseConsoleBody(res.text, ctx)
}

const fetchTeamSeatReset = async (cookieHeader, variant, secToken, ctx) => {
  try {
    const payload = await fetchTeamSummary(
      SEAT_SUMMARY_ACTION,
      cookieHeader,
      variant,
      secToken,
      ctx,
      SEAT_SUMMARY_TIMEOUT_MS,
    )
    return teamSeatResetAt(payload, variant.productCode, Date.now())
  } catch {
    return null
  }
}

const personalApiUrl = (variant, api) => {
  const params = new URLSearchParams({
    action: variant.personalApiAction,
    product: PERSONAL_CONSOLE_PRODUCT,
    api,
    _v: 'undefined',
  })
  return `${variant.quotaOrigin}/data/api.json?${params.toString()}`
}

const personalRequestBody = (variant, cookieHeader, api, secToken, dataParams) => {
  // 不能硬编码 switchAgent：它绑定某个账号的工作区，别的账号会报 Workspace.NotAuthorised
  const cornerstone = {
    feTraceId: crypto.randomUUID().toLowerCase(),
    feURL: variant.dashboardUrl,
    protocol: 'V2',
    console: 'ONE_CONSOLE',
    productCode: 'p_efm',
    switchUserType: 3,
    domain: new URL(variant.gatewayOrigin).host,
    consoleSite: variant.personalConsoleSite,
    userNickName: '',
    userPrincipalName: '',
    xsp_lang: 'en-US',
  }
  const anonymousId = cookieValue(cookieHeader, 'cna')
  if (anonymousId) cornerstone['X-Anonymous-Id'] = anonymousId

  const body = new URLSearchParams({
    product: PERSONAL_CONSOLE_PRODUCT,
    action: variant.personalApiAction,
    region: variant.regionId,
    language: 'en-US',
    params: JSON.stringify({
      Api: api,
      V: '1.0',
      Data: { ...(dataParams || {}), cornerstoneParam: cornerstone },
    }),
  })
  if (secToken) body.set('sec_token', secToken)
  return body.toString()
}

const fetchPersonalApi = async (cookieHeader, variant, api, secToken, dataParams, ctx) => {
  const res = await ctx.requestJsonRaw(
    personalApiUrl(variant, api),
    consoleHeaders(cookieHeader, variant, { Accept: 'application/json, text/plain, */*' }),
    {
      method: 'POST',
      body: personalRequestBody(variant, cookieHeader, api, secToken, dataParams),
      timeoutMs: FETCH_TIMEOUT_MS,
    },
  )
  if (res.status < 200 || res.status >= 300) throwForHttpStatus(res.status, ctx)
  return parseConsoleBody(res.text, ctx)
}

const fetchOptionalPersonalApi = async (...args) => {
  try {
    return await fetchPersonalApi(...args)
  } catch {
    return null
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const fetchPersonalUsage = async (cookieHeader, variant, secToken, ctx) => {
  const [subscription, quotaConfig] = await Promise.all([
    fetchOptionalPersonalApi(cookieHeader, variant, PERSONAL_SUBSCRIPTION_API, secToken, { commodityCode: variant.productCode }, ctx),
    fetchOptionalPersonalApi(cookieHeader, variant, PERSONAL_QUOTA_CONFIG_API, secToken, {}, ctx),
  ])

  let lastError = null
  for (let attempt = 0; attempt < PERSONAL_USAGE_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await delay(PERSONAL_USAGE_RETRY_MS)
    try {
      const usage = await fetchPersonalApi(cookieHeader, variant, PERSONAL_USAGE_API, secToken, {}, ctx)
      return parsePersonalUsage(usage, subscription, quotaConfig, ctx)
    } catch (e) {
      // 只有「200 + Success 但没有窗口」值得重试；登录失效 / 网络错误立即上报
      if (e.code !== ctx.ERR_EMPTY || !/no usage windows/.test(e.message || '')) throw e
      lastError = e
    }
  }
  throw lastError || ctx.makeError(ctx.ERR_EMPTY, 'alibaba: usage unavailable')
}

module.exports = {
  id: 'alibaba',
  label: 'Alibaba Cloud',
  loginUrl: 'https://bailian.console.aliyun.com/cn-beijing?tab=plan#/efm/subscription/token-plan',
  authKind: 'cookie',
  // 控制台 Cookie 是一整条头（多个 Cookie 名称），本机浏览器扫描只取命中单条，
  // 拿到也不完整，所以这家不做自动扫描，由用户按说明整条粘贴。
  manualCookieOnly: true,
  extraFields: [
    {
      key: 'variant',
      labelKey: 'commonApp.subscription.field.alibabaVariant',
      type: 'select',
      secret: false,
      optional: true,
      options: [
        { value: 'cn', label: 'Bailian · Team (CN)' },
        { value: 'intl', label: 'Model Studio · Team (Intl)' },
        { value: 'cn-personal', label: 'Bailian · Personal (CN)' },
        { value: 'intl-personal', label: 'Model Studio · Personal (Intl)' },
      ],
    },
  ],

  // 四种变体的控制台页面不同，编辑弹窗里选哪个就打开哪个
  loginUrlFor(extra) {
    return VARIANTS[variantOf(extra)].dashboardUrl
  },

  async fetchUsage(credential, extra, ctx) {
    const variant = VARIANTS[variantOf(extra)]
    const cookie = normalizeCookie(credential)
    if (!cookie) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'alibaba: console cookie required')

    const secToken = await resolveSecToken(cookie, variant, ctx)

    if (variant.personal) {
      const usage = await fetchPersonalUsage(cookie, variant, secToken, ctx)
      return {
        account: {},
        plan: usage.planName,
        status: '',
        windows: personalWindows(usage, ctx),
      }
    }

    const payload = await fetchTeamSummary(
      SUBSCRIPTION_SUMMARY_ACTION,
      cookie,
      variant,
      secToken,
      ctx,
    )
    const summary = parseTeamSummary(payload, ctx)
    const windows = teamWindows(summary, ctx)
    if (windows.length && !summary.resetsAt) {
      windows[0].resetsAt = await fetchTeamSeatReset(cookie, variant, secToken, ctx)
    }
    return {
      account: {},
      plan: summary.planName,
      status: '',
      windows,
    }
  },

  // 供单测直接调用的纯函数
  expandEmbeddedJson,
  normalizeCookie,
  parseConsoleBody,
  parsePersonalUsage,
  parseTeamSummary,
  secTokenFromHtml,
}
