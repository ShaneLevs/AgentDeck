// 火山引擎（Volcengine Ark）Coding Plan 订阅用量。
//
// 移植自 Javis603/token-monitor 的 `src/shared/providers/volcengine/limits.js`（MIT），
// 只保留「AK/SK 签名 → GetCodingPlanUsage → 窗口」这一段：
//   POST https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01
//   V4 签名（HMAC-SHA256），SignedHeaders = content-type;host;x-content-sha256;x-date，service = ark
//   Result.QuotaUsage[] 的 Level（session / weekly / monthly）与 Percent（已用百分比）
// 刻意不做 Ark API Key 探测、也不读本机 arkcli（那是另一条凭证通道，本应用没有）。
//
// 凭证形态：authKind 仍是 'apiKey'，但真正需要 AK/SK 一对。
//   credential            = accessKeyId（主凭证输入框）
//   extra.secretAccessKey = secret（必填）
//   extra.region          = 区域（可选，默认 cn-beijing）
'use strict'

const crypto = require('node:crypto')

const CODING_PLAN_URL = 'https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01'
const DEFAULT_REGION = 'cn-beijing'
const SERVICE = 'ark'
const SIGNED_HEADERS = 'content-type;host;x-content-sha256;x-date'
const CONTENT_TYPE = 'application/x-www-form-urlencoded; charset=utf-8'

const clean = (value) => (typeof value === 'string' ? value.trim() : '')

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex')
const hmac = (key, message) => crypto.createHmac('sha256', key).update(message).digest()
const hmacHex = (key, message) => crypto.createHmac('sha256', key).update(message).digest('hex')

const formatUtc = (date, pattern) => {
  const d = date instanceof Date ? date : new Date(date)
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0')
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const ss = String(d.getUTCSeconds()).padStart(2, '0')
  if (pattern === 'date') return `${yyyy}${mm}${dd}`
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}Z`
}

const percentEncode = (value, encodeSlash = true) => {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return encodeSlash ? encoded : encoded.replace(/%2F/g, '/')
}

const canonicalQueryString = (url) => {
  const pairs = Array.from(url.searchParams.entries()).map(([key, value]) => ({
    key: percentEncode(key),
    value: percentEncode(value),
  }))
  pairs.sort((a, b) => (a.key === b.key ? a.value.localeCompare(b.value) : a.key.localeCompare(b.key)))
  return pairs.map((pair) => `${pair.key}=${pair.value}`).join('&')
}

// 与上游 signVolcengineRequest 逐行对应：canonical request 里含 host（并进 SignedHeaders），
// 但 host 不能作为线上请求头发出去（Node 会按 URL 自行生成 Host）。
const signVolcengineRequest = ({
  url,
  method = 'POST',
  body = '',
  accessKeyId,
  secretAccessKey,
  region = DEFAULT_REGION,
  date = new Date(),
}) => {
  const parsedUrl = new URL(url)
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  const payloadHash = sha256Hex(payload)
  const timestamp = formatUtc(date)
  const dateStamp = formatUtc(date, 'date')
  const host = parsedUrl.host
  const canonicalRequest = [
    method,
    percentEncode(parsedUrl.pathname || '/', false),
    canonicalQueryString(parsedUrl),
    `content-type:${CONTENT_TYPE}`,
    `host:${host}`,
    `x-content-sha256:${payloadHash}`,
    `x-date:${timestamp}`,
    '',
    SIGNED_HEADERS,
    payloadHash,
  ].join('\n')
  const credentialScope = `${dateStamp}/${region}/${SERVICE}/request`
  const stringToSign = ['HMAC-SHA256', timestamp, credentialScope, sha256Hex(canonicalRequest)].join('\n')
  const dateKey = hmac(Buffer.from(secretAccessKey, 'utf8'), dateStamp)
  const regionKey = hmac(dateKey, region)
  const serviceKey = hmac(regionKey, SERVICE)
  const signingKey = hmac(serviceKey, 'request')
  const signature = hmacHex(signingKey, stringToSign)
  return {
    body: payload,
    headers: {
      Accept: 'application/json',
      'Content-Type': CONTENT_TYPE,
      'X-Date': timestamp,
      'X-Content-Sha256': payloadHash,
      Authorization: `HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`,
    },
  }
}

// QuotaUsage 的 Level → 窗口 key；认不出的 level（如 video）直接丢弃，避免出现无文案的窗口
const WINDOW_KEYS = {
  session: 'session',
  '5-hour': 'session',
  five_hour: 'session',
  '5h': 'session',
  weekly: 'week',
  week: 'week',
  monthly: 'month',
  month: 'month',
}

const windowKeyOfLevel = (level) => WINDOW_KEYS[String(level || '').trim().toLowerCase()] || ''

// 上游会清洗 PLAN_TIER_xxx / plan_tier_xxx 这类枚举名；这里只做轻量展示化，不猜套餐
const displayPlan = (value) => {
  const raw = clean(value)
  if (!raw) return ''
  return raw
    .replace(/^PLAN_TIER_/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .replace(/\bAi\b/g, 'AI')
}

const planOf = (result) => {
  for (const field of ['PlanName', 'planName', 'PlanTier', 'planTier', 'ProductName', 'productName', 'PackageName', 'packageName']) {
    const label = displayPlan(result && result[field])
    if (label) return label
  }
  return ''
}

const resultOf = (body) => {
  if (!body || typeof body !== 'object') return {}
  const result = body.Result || body.result
  return result && typeof result === 'object' ? result : {}
}

const parseCodingPlanUsage = (body, ctx) => {
  const result = resultOf(body)
  const quotas = Array.isArray(result.QuotaUsage)
    ? result.QuotaUsage
    : Array.isArray(result.quotaUsage)
      ? result.quotaUsage
      : []
  const windows = []
  const seen = new Set()
  for (const quota of quotas) {
    if (!quota || typeof quota !== 'object') continue
    const key = windowKeyOfLevel(quota.Level ?? quota.level)
    if (!key || seen.has(key)) continue
    const usedPercent = ctx.percentOf(quota.Percent ?? quota.percent)
    if (usedPercent === null) continue
    seen.add(key)
    windows.push(
      ctx.window({
        key,
        usedPercent,
        remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
        resetsAt: ctx.millisToIso(quota.ResetTimestamp ?? quota.resetTimestamp ?? quota.reset_time),
      }),
    )
  }
  return {
    plan: planOf(result),
    status: clean(result.Status || result.status),
    windows,
  }
}

// 401/403 → unauthorized，429 → rate_limited；其余非 2xx 抛 http。
// core 的 requestJson 会把 429 归成 ERR_HTTP，这里用 raw 版本自己判，保证错误码符合契约。
const statusError = (res, ctx) => {
  if (res.status === 401 || res.status === 403) {
    return ctx.makeError(ctx.ERR_UNAUTHORIZED, 'volcengine rejected the credentials', {
      status: res.status,
      forbidden: res.status === 403,
    })
  }
  if (res.status === 429) return ctx.makeError(ctx.ERR_RATE_LIMITED, 'rate limited', { status: 429 })
  return ctx.makeError(ctx.ERR_HTTP, `volcengine HTTP ${res.status}`, { status: res.status, body: res.text })
}

// 火山 OpenAPI 的业务错误放在 ResponseMetadata.Error：签名 / AK 类错误按凭证失效处理
const assertBusinessOk = (body, ctx) => {
  const error = body && body.ResponseMetadata && body.ResponseMetadata.Error
  const code = error && (error.Code || error.code)
  if (!code) return
  const message = error.Message || error.message || ''
  if (/signature|auth|accesskey|credential|token|forbidden|permission/i.test(String(code))) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, `volcengine ${code}${message ? `: ${message}` : ''}`, { status: 401 })
  }
  if (/ratelimit|throttl|flowlimit/i.test(String(code))) {
    throw ctx.makeError(ctx.ERR_RATE_LIMITED, `volcengine ${code}`, { status: 429 })
  }
  throw ctx.makeError(ctx.ERR_HTTP, `volcengine ${code}${message ? `: ${message}` : ''}`, { status: code })
}

module.exports = {
  id: 'volcengine',
  label: 'Volcengine',
  loginUrl: 'https://console.volcengine.com/ark',
  authKind: 'apiKey',
  // 主凭证输入框填的是 AccessKey ID（不是 API Key），用专属文案避免误解
  credentialLabelKey: 'commonApp.subscription.field.accessKeyId',
  credentialPlaceholderKey: 'commonApp.subscription.field.accessKeyId',
  // 主凭证输入框填 accessKeyId；这里补 secret 与 region（region 走文本，默认 cn-beijing）
  extraFields: [
    {
      key: 'secretAccessKey',
      labelKey: 'commonApp.subscription.field.secretAccessKey',
      type: 'password',
      secret: true,
      optional: false,
    },
    {
      key: 'region',
      labelKey: 'commonApp.subscription.field.region',
      type: 'text',
      secret: false,
      optional: true,
    },
  ],

  async fetchUsage(credential, extra, ctx) {
    const accessKeyId = clean(credential)
    if (!accessKeyId) throw ctx.makeError(ctx.ERR_NO_KEY, 'access key id required')
    const secretAccessKey = clean(extra && extra.secretAccessKey)
    // 只支持 AK/SK 签名读 Coding Plan；没有 secret 时直接提示补凭证，不去猜 Ark Key 通道
    if (!secretAccessKey) throw ctx.makeError(ctx.ERR_NO_KEY, 'secret access key required')
    const region = clean(extra && extra.region).toLowerCase() || DEFAULT_REGION

    const signed = signVolcengineRequest({
      url: CODING_PLAN_URL,
      method: 'POST',
      body: '',
      accessKeyId,
      secretAccessKey,
      region,
      date: new Date(),
    })

    const res = await ctx.requestJsonRaw(CODING_PLAN_URL, signed.headers, {
      method: 'POST',
      body: signed.body,
    })
    if (res.status < 200 || res.status >= 300) throw statusError(res, ctx)
    if (res.body === null) throw ctx.makeError(ctx.ERR_EMPTY, 'volcengine returned invalid json')
    assertBusinessOk(res.body, ctx)

    const usage = parseCodingPlanUsage(res.body, ctx)
    if (!usage.windows.length) {
      // 凭证可用但账号没有 Coding Plan：区分「无套餐」与「结构不认识」
      throw ctx.makeError(ctx.ERR_NO_PLAN, 'no coding plan quota')
    }

    return {
      account: {},
      plan: usage.plan || 'Coding Plan',
      status: usage.status,
      windows: usage.windows,
    }
  },
}

// ==================== 需要新增的 i18n key ====================
//
// 本适配器用到的 labelKey 均已存在（无需新增）：
//   extraFields（渲染层直接 t(field.labelKey)，labelKey 是完整路径）：
//     commonApp.subscription.field.secretAccessKey
//       zh-CN: SecretAccessKey
//       en-US: SecretAccessKey
//     commonApp.subscription.field.region
//       zh-CN: 区域
//       en-US: Region
//   窗口 key 走已知的 session / week / month，不额外给 labelKey。
//
// 主凭证输入框（credential）在这家实际填的是 AccessKey ID，UI 仍显示为「API Key」。
