// 第三方 API / New API / Sub2API 的额度（余额）读取。
//
// 移植自 Javis603/token-monitor 的 `src/shared/providers/thirdparty/limits.js`（MIT），
// 只保留 New API 的两种凭证（账号 access token / API key）与 Sub2API 的余额接口：
//   newapi-account: GET {base}/api/user/self  （Authorization: Bearer，可选 New-Api-User）
//                   GET {base}/api/status     （quota_per_unit，默认 500000）
//   newapi-token:   GET {base}/api/usage/token/（Authorization: Bearer）
//   sub2api:        GET {base}/api/v1/auth/me  （code 必须为 0）
// 上游的今日/本周/本月消耗聚合（/api/data/self、Sub2API usage stats）不搬，
// 卡片只展示余额这一条 credits 窗口。
//
// 凭证形态：authKind 'apiKey'
//   credential            = API Key（newapi-token）或 accessToken（newapi-account / sub2api）
//   extra.platform        = newapi-account | newapi-token | sub2api（默认 newapi-account）
//   extra.baseUrl         = 服务地址（必填，可带 /v1，末尾斜杠与 /v1 会被去掉）
//   extra.userId          = New API 用户 ID（可选，仅 newapi-account）
'use strict'

const DEFAULT_QUOTA_PER_UNIT = 500000
const PLATFORMS = ['newapi-account', 'newapi-token', 'sub2api']

const clean = (value) => (typeof value === 'string' ? value.trim() : '')

const platformOf = (extra) => {
  const value = clean(extra && extra.platform)
  return PLATFORMS.includes(value) ? value : 'newapi-account'
}

// 用户随手填的地址可能缺协议头或带 /v1；与上游 normalizeThirdPartyBaseUrl 保持一致。
// 自建实例常只有 http 或内网地址，这里只放行 https（core 的出站校验同样只收 https）。
const normalizeBaseUrl = (value, ctx) => {
  const url = ctx.parseUrl(value)
  if (!url || url.protocol !== 'https:') return ''
  if (url.username || url.password) return ''
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '')
  return `${url.origin}${pathname}`
}

const endpoint = (base, path) => `${base}${path}`

// 401/403 → unauthorized，429 → rate_limited；其余非 2xx 抛 http。
// core 的 requestJson 会把 429 归成 ERR_HTTP，这里用 raw 版本自己判，保证错误码符合契约。
const getJson = async (url, headers, ctx) => {
  const res = await ctx.requestJsonRaw(url, headers)
  if (res.status === 401 || res.status === 403) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'unauthorized', { status: res.status })
  }
  if (res.status === 429) throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'rate limited', { status: 429 })
  if (res.status < 200 || res.status >= 300) {
    throw ctx.makeError(ctx.ERR_HTTP, `HTTP ${res.status}`, { status: res.status, body: res.text })
  }
  if (res.body === null) throw ctx.makeError(ctx.ERR_EMPTY, 'invalid json')
  return res.body
}

// New API 信封：{ success: true, data } 或 { code: 0, data }。
// 业务失败时尽量按 message 判「凭证问题」，否则当作结构不认识。
const envelopeData = (body, ctx) => {
  if (!body || typeof body !== 'object') return null
  if (body.success === false) return null
  const code = ctx.num(body.code)
  if (code !== null && code !== 0) return null
  const data = body.data
  return data && typeof data === 'object' ? data : null
}

const businessError = (body, ctx) => {
  const message = clean(body && (body.message || body.msg))
  if (/token|令牌|auth|登录|未登录|权限|forbidden|unauthor/i.test(message)) {
    return ctx.makeError(ctx.ERR_UNAUTHORIZED, message || 'unauthorized', { status: 401 })
  }
  return ctx.makeError(ctx.ERR_EMPTY, message || 'unexpected response envelope')
}

// /api/status 是公开接口：拿不到 quota_per_unit 就按 New API 默认值算，不影响余额本身
const quotaUnitOf = async (base, ctx) => {
  try {
    const body = await getJson(endpoint(base, '/api/status'), {}, ctx)
    const unit = ctx.num(envelopeData(body, ctx)?.quota_per_unit)
    return unit && unit > 0 ? unit : DEFAULT_QUOTA_PER_UNIT
  } catch {
    return DEFAULT_QUOTA_PER_UNIT
  }
}

const amountOf = (value, unit, ctx) => {
  const n = ctx.num(value)
  if (n === null) return null
  return Math.max(0, n) / unit
}

// quota === -1 是 New API 的不限量标记
const isUnlimited = (data, ctx) => data?.unlimited_quota === true || ctx.num(data?.quota) === -1

const unlimitedWindow = (ctx) => ctx.window({ key: 'credits', labelKey: 'unlimited' })

const creditsWindow = (ctx, { remaining, used, expiresAt }) => {
  const out = ctx.window({
    key: 'credits',
    labelKey: 'balance',
    remaining,
    used,
    currency: 'USD',
  })
  // 令牌到期时间不是「重置」：放进 expiresAt 原样带出，界面不渲染错误的倒计时
  if (expiresAt) out.expiresAt = expiresAt
  return out
}

const fetchNewApiAccount = async (base, token, userId, ctx) => {
  const headers = { Authorization: `Bearer ${token}` }
  if (userId) headers['New-Api-User'] = userId
  const unit = await quotaUnitOf(base, ctx)
  const body = await getJson(endpoint(base, '/api/user/self'), headers, ctx)
  const data = envelopeData(body, ctx)
  if (!data) throw businessError(body, ctx)
  if (isUnlimited(data, ctx)) {
    return { account: accountOf(data), plan: 'Account', status: '', windows: [unlimitedWindow(ctx)] }
  }
  const remaining = amountOf(data.quota, unit, ctx)
  if (remaining === null) throw ctx.makeError(ctx.ERR_EMPTY, 'missing quota')
  const used = amountOf(data.used_quota, unit, ctx)
  return {
    account: accountOf(data),
    plan: 'Account',
    status: '',
    windows: [creditsWindow(ctx, { remaining, used })],
  }
}

const fetchNewApiToken = async (base, apiKey, ctx) => {
  const unit = await quotaUnitOf(base, ctx)
  const body = await getJson(endpoint(base, '/api/usage/token/'), { Authorization: `Bearer ${apiKey}` }, ctx)
  const data = envelopeData(body, ctx)
  if (!data) throw businessError(body, ctx)
  if (isUnlimited(data, ctx)) {
    return { account: {}, plan: 'API key', status: '', windows: [unlimitedWindow(ctx)] }
  }
  const remaining = amountOf(data.total_available, unit, ctx)
  if (remaining === null) throw ctx.makeError(ctx.ERR_EMPTY, 'missing total_available')
  const used = amountOf(data.total_used, unit, ctx)
  return {
    account: {},
    plan: 'API key',
    status: '',
    // expires_at 是令牌到期时间，不是「重置」：放到 expiresAt 上，不伪造 resetsAt 倒计时
    windows: [creditsWindow(ctx, { remaining, used, expiresAt: ctx.millisToIso(data.expires_at) })],
  }
}

// Sub2API 用 { code, data } 信封，code 必须为 0；data.balance 是余额本身
const fetchSub2Api = async (base, accessToken, ctx) => {
  const body = await getJson(endpoint(base, '/api/v1/auth/me'), { Authorization: `Bearer ${accessToken}` }, ctx)
  const code = ctx.num(body && body.code)
  if (code === null || code !== 0) {
    const message = clean(body && body.message)
    if (code === 401 || /token|auth|unauthor|登录/i.test(message)) {
      throw ctx.makeError(ctx.ERR_UNAUTHORIZED, message || 'unauthorized', { status: 401 })
    }
    throw ctx.makeError(ctx.ERR_EMPTY, message || `sub2api code ${code}`)
  }
  const data = body && body.data && typeof body.data === 'object' ? body.data : null
  if (!data) throw ctx.makeError(ctx.ERR_EMPTY, 'missing sub2api data')
  const remaining = ctx.num(data.balance)
  if (remaining === null) throw ctx.makeError(ctx.ERR_EMPTY, 'missing balance')
  return {
    account: accountOf(data),
    plan: 'Sub2API',
    status: '',
    windows: [creditsWindow(ctx, { remaining: Math.max(0, remaining), used: null })],
  }
}

const accountOf = (data) => {
  const name = clean(data && (data.username || data.name))
  const email = clean(data && data.email)
  const out = {}
  if (name) out.name = name
  if (email) out.email = email
  return out
}

module.exports = {
  id: 'thirdparty',
  label: 'Third-party API',
  // 没有统一的密钥页：由用户在 extra.baseUrl 里填自建/托管地址，这里给 New API 项目主页
  loginUrl: 'https://github.com/Calcium-Ion/new-api',
  authKind: 'apiKey',
  extraFields: [
    {
      key: 'platform',
      labelKey: 'commonApp.subscription.field.platform',
      type: 'select',
      secret: false,
      optional: true,
      options: [
        { value: 'newapi-account', label: 'New API (access token)' },
        { value: 'newapi-token', label: 'New API (API key)' },
        { value: 'sub2api', label: 'Sub2API' },
      ],
    },
    {
      key: 'baseUrl',
      labelKey: 'commonApp.subscription.field.baseUrl',
      type: 'text',
      secret: false,
      optional: false,
    },
    {
      key: 'userId',
      labelKey: 'commonApp.subscription.field.userId',
      type: 'text',
      secret: false,
      optional: true,
    },
  ],

  async fetchUsage(credential, extra, ctx) {
    const token = clean(credential)
    if (!token) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key required')
    const platform = platformOf(extra)
    const base = normalizeBaseUrl(extra && extra.baseUrl, ctx)
    if (!base) throw ctx.makeError(ctx.ERR_NOT_CONFIGURED, 'baseUrl required')
    const userId = clean(extra && extra.userId)

    if (platform === 'newapi-token') return fetchNewApiToken(base, token, ctx)
    if (platform === 'sub2api') return fetchSub2Api(base, token, ctx)
    return fetchNewApiAccount(base, token, userId, ctx)
  },
}

// ==================== 需要新增的 i18n key ====================
//
// 全部 labelKey 已在 shared/i18n/{zh-CN,en-US}/commonApp.json 的
// commonApp.subscription.{field,window}.* 下存在，主代理不需要新增任何 key：
//
// extraFields（渲染层直接 t(field.labelKey)，labelKey 是完整路径）：
//   commonApp.subscription.field.platform
//     zh-CN: 平台        en-US: Platform
//   commonApp.subscription.field.baseUrl
//     zh-CN: 接口地址     en-US: Endpoint URL
//   commonApp.subscription.field.userId
//     zh-CN: 用户 ID（可选）  en-US: User ID (optional)
//
// credits 窗口 labelKey（commonApp.subscription.window.<labelKey> 与托盘
// service.subscription.window.<labelKey> 两处都有）：
//   window.balance
//     zh-CN: 余额        en-US: Balance
//   window.unlimited
//     zh-CN: 不限量      en-US: Unlimited
//
// 托盘侧 service.subscription.window.{balance,unlimited} 也已存在。
// select 选项里的英文 label（New API (access token) 等）由 UI 直接展示，不走 i18n。
//
// 未覆盖边界：
//   - 只支持 https（core 的出站校验同样拒绝回环/内网地址），自建实例的 http / LAN 地址不可用；
//   - 不做 /api/data/self 的今日/本周/本月消耗聚合，也没有 Sub2API 的 usage stats；
//   - 不接受 self-serve 的 refresh token 轮换，access token 过期只能手动更新；
//   - newapi-account 的 used 是账号历史累计消耗，不是本周期消耗。
