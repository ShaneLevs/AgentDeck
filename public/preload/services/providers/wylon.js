// Wylon（新云）Token Plan 订阅用量适配器。
//
// 数据来源：dashboard.wylon.cn 套餐概览页自己调用的接口：
//   GET https://dashboard.wylon.cn/v1/plan-overview  Authorization: Bearer <accessToken>
//   → plan.name（套餐名）、subscription（状态/周期）、credits.quotas[]：
//     window_kind=MONTH 的 base_limit / balance / expires_at（单位是 credits）
//   GET https://dashboard.wylon.cn/v1/me  → 账号展示名（可选，失败不影响额度）
//
// 凭证是控制台登录态，保存在 localStorage 的 `neo-dashboard-auth-session`
// （{ accessToken, refreshToken, expiredAt }）：accessToken 约 2 小时过期，
// refreshToken 约 30 天。用户可粘贴整段 JSON（或只贴 accessToken）；适配器在
// accessToken 过期 / 401 时用 refreshToken 调 POST /v1/auth/tokens:refresh 换新。
// 平台每次刷新会轮换 refreshToken，所以换新后返回 renewedCredential，由
// subscriptions.js 加密回写，避免下一次刷新拿旧 refreshToken 失败。
'use strict'

const core = require('./core')

const ORIGIN = 'https://dashboard.wylon.cn'
const OVERVIEW_PATH = '/v1/plan-overview'
const ME_PATH = '/v1/me'
const REFRESH_PATH = '/v1/auth/tokens:refresh'
const SESSION_STORAGE_KEY = 'neo-dashboard-auth-session'
const SESSION_ORIGIN = 'dashboard.wylon.cn'
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'
// 只在 accessToken 已过期或接口返回 401 时刷新：平台 refreshToken 是一次性轮换，
// 提前刷新会和网页控制台（它会在到期前 60s 自己刷新）抢同一份 refreshToken；过期后
// 再刷，页面开着时由网页先换新，AgentDeck 回读浏览器最新的那份即可。
const REFRESH_SKEW_MS = 0

// 凭证里的 token 只允许无空白字符的可见 ASCII；JSON 里的 token 单独校验
const tokenText = (value) => {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || /[\s\u0000-\u001f\u007f]/.test(text)) return ''
  return text
}

const jwtExpiryMs = (token) => {
  const part = String(token || '').split('.')[1]
  if (!part) return null
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    const exp = core.num(payload && payload.exp)
    return exp !== null && exp > 0 ? exp * 1000 : null
  } catch {
    return null
  }
}

// 控制台 localStorage 里的整段 JSON、两行拼接的 access + refresh、或单独的 accessToken
const parseCredential = (raw) => {
  let text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return null
  text = text.replace(/^bearer\s+/i, '').trim()
  if (!text) return null

  if (text.startsWith('{')) {
    try {
      const data = JSON.parse(text)
      if (!data || typeof data !== 'object' || Array.isArray(data)) return null
      const accessToken = tokenText(data.accessToken || data.access_token)
      const refreshToken = tokenText(data.refreshToken || data.refresh_token)
      if (!accessToken && !refreshToken) return null
      const expiredRaw = data.expiredAt || data.expired_at || ''
      return {
        accessToken,
        refreshToken,
        expiredAt: typeof expiredRaw === 'string' ? expiredRaw.trim() : '',
      }
    } catch {
      return null
    }
  }

  const parts = text.split(/\s+/).map(tokenText).filter(Boolean)
  if (parts.length === 2) {
    return { accessToken: parts[0], refreshToken: parts[1], expiredAt: '' }
  }
  const accessToken = tokenText(text)
  if (!accessToken) return null
  return { accessToken, refreshToken: '', expiredAt: '' }
}

const encodeSession = (session) => {
  const out = { accessToken: session.accessToken || '' }
  if (session.refreshToken) out.refreshToken = session.refreshToken
  if (session.expiredAt) out.expiredAt = session.expiredAt
  return JSON.stringify(out)
}

const expiryOf = (session) => {
  const explicit = Date.parse(session.expiredAt || '')
  const fromJwt = jwtExpiryMs(session.accessToken)
  const candidates = [explicit, fromJwt].filter((v) => typeof v === 'number' && Number.isFinite(v))
  return candidates.length ? Math.min(...candidates) : null
}

const authHeaders = (accessToken) => ({
  Authorization: `Bearer ${accessToken}`,
  Accept: 'application/json',
  'User-Agent': BROWSER_UA,
})

const fetchOverview = async (ctx, accessToken) => {
  const res = await ctx.requestJsonRaw(`${ORIGIN}${OVERVIEW_PATH}`, authHeaders(accessToken), {
    timeoutMs: 10 * 1000,
  })
  if (res.status === 401 || res.status === 403) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'wylon session rejected', { status: res.status })
  }
  if (res.status === 429) throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'rate limited', { status: 429 })
  if (res.status < 200 || res.status >= 300) {
    throw ctx.makeError(ctx.ERR_HTTP, `HTTP ${res.status}`, { status: res.status, body: res.text })
  }
  if (!res.body || typeof res.body !== 'object') {
    throw ctx.makeError(ctx.ERR_EMPTY, 'empty body')
  }
  return res.body
}

// 401/403 表示 refreshToken 也失效了 → 返回 null；其它非 2xx 照常抛错
const refreshSession = async (ctx, session) => {
  if (!session.refreshToken) return null
  const res = await ctx.requestJsonRaw(
    `${ORIGIN}${REFRESH_PATH}`,
    {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': BROWSER_UA,
    },
    {
      method: 'POST',
      body: JSON.stringify({ refresh_token: session.refreshToken }),
      timeoutMs: 8000,
    },
  )
  if (res.status === 401 || res.status === 403) return null
  if (res.status === 429) throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'rate limited', { status: 429 })
  if (res.status < 200 || res.status >= 300) {
    throw ctx.makeError(ctx.ERR_HTTP, `HTTP ${res.status}`, { status: res.status, body: res.text })
  }
  const body = res.body && typeof res.body === 'object' ? res.body : null
  const data = body && body.data && typeof body.data === 'object' ? body.data : body
  const accessToken = tokenText(data && (data.access_token || data.accessToken))
  if (!accessToken) throw ctx.makeError(ctx.ERR_EMPTY, 'wylon refresh missing access token')
  const refreshToken =
    tokenText(data && (data.refresh_token || data.refreshToken)) || session.refreshToken
  const expiredRaw = data && (data.expired_at || data.expiredAt)
  const expiredAt =
    typeof expiredRaw === 'string' && expiredRaw.trim()
      ? expiredRaw.trim()
      : (() => {
          const exp = jwtExpiryMs(accessToken)
          return exp ? new Date(exp).toISOString() : ''
        })()
  return { accessToken, refreshToken, expiredAt }
}

// 解析 /v1/plan-overview：只取月度 credits 窗口（base_limit / balance / expires_at）
const parseOverview = (body, ctx) => {
  const subscription = body.subscription && typeof body.subscription === 'object' ? body.subscription : null
  const plan = body.plan && typeof body.plan === 'object' ? body.plan : null
  const credits = body.credits && typeof body.credits === 'object' ? body.credits : null
  const quotas = Array.isArray(credits && credits.quotas) ? credits.quotas : []
  if (!subscription && !plan && !quotas.length) {
    throw ctx.makeError(ctx.ERR_NO_PLAN, 'no wylon plan')
  }

  const usable = quotas.filter((quota) => {
    if (!quota || typeof quota !== 'object') return false
    const limit = core.num(quota.base_limit)
    const balance = core.num(quota.balance)
    return limit !== null && limit > 0 && balance !== null
  })
  const quota =
    usable.find((q) => String(q.window_kind || '').trim().toUpperCase() === 'MONTH') || usable[0]
  if (!quota) throw ctx.makeError(ctx.ERR_NO_PLAN, 'no wylon quota window')

  const limit = core.num(quota.base_limit)
  const remaining = core.num(quota.balance)
  const used = Math.max(0, limit - remaining)
  const usedPercent = core.clampPercent((used / limit) * 100)
  const remainingPercent = core.clampPercent((remaining / limit) * 100)
  const period = body.period && typeof body.period === 'object' ? body.period : null
  const expiresAt = quota.expires_at || (period && period.expires_at) || (subscription && subscription.paid_through_at) || ''
  const startsAt = quota.starts_at || (period && period.activated_at) || ''
  const periodStart = core.millisToIso(startsAt) || null
  const periodEnd = core.millisToIso(expiresAt) || null
  const resetsAt = core.millisToIso(expiresAt) || null

  return {
    plan: (plan && (plan.name || plan.display_name)) || '',
    status: (subscription && subscription.state) || '',
    periodStart,
    periodEnd,
    windows: [
      ctx.window({
        key: 'month',
        usedPercent,
        remainingPercent,
        resetsAt,
        used,
        limit,
        remaining,
        labelKey: 'credits',
      }),
    ],
  }
}

const fetchAccount = async (ctx, accessToken) => {
  try {
    const res = await ctx.requestJsonRaw(`${ORIGIN}${ME_PATH}`, authHeaders(accessToken), {
      timeoutMs: 1500,
    })
    if (res.status !== 200 || !res.body || typeof res.body !== 'object') return {}
    const user = res.body.user && typeof res.body.user === 'object' ? res.body.user : res.body
    const name = [user.display_name, user.username, user.name].find(
      (v) => typeof v === 'string' && v.trim(),
    )
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    const out = {}
    if (name) out.name = name.trim()
    if (email) out.email = email
    return out
  } catch {
    return {}
  }
}

const fetchUsage = async (credential, extra, ctx) => {
  const parsed = parseCredential(credential)
  if (!parsed) throw ctx.makeError(ctx.ERR_NO_KEY, 'wylon session required')

  let session = parsed
  let renewed = null
  const now = Date.now()
  const expiry = expiryOf(session)
  const expiring = !session.accessToken || (expiry !== null && expiry <= now + REFRESH_SKEW_MS)
  if (expiring) {
    if (session.refreshToken) {
      const next = await refreshSession(ctx, session)
      if (next) {
        session = next
        renewed = next
      } else if (!session.accessToken || (expiry !== null && expiry <= now)) {
        throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'wylon refresh token expired')
      }
    } else if (!session.accessToken || (expiry !== null && expiry <= now)) {
      throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'wylon session expired')
    }
  }

  let overview
  try {
    overview = await fetchOverview(ctx, session.accessToken)
  } catch (e) {
    // accessToken 仍有效但被拒（如服务端撤销）时，有 refreshToken 就换一次再试
    if (e && e.code === ctx.ERR_UNAUTHORIZED && !renewed && session.refreshToken) {
      const next = await refreshSession(ctx, session)
      if (!next) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'wylon session expired')
      session = next
      renewed = next
      overview = await fetchOverview(ctx, session.accessToken)
    } else {
      throw e
    }
  }

  const parsedBody = parseOverview(overview, ctx)
  const account = await fetchAccount(ctx, session.accessToken)
  const result = {
    account,
    plan: parsedBody.plan,
    status: parsedBody.status,
    periodStart: parsedBody.periodStart,
    periodEnd: parsedBody.periodEnd,
    windows: parsedBody.windows,
  }
  if (renewed) result.renewedCredential = encodeSession(renewed)
  return result
}

module.exports = {
  id: 'wylon',
  label: 'Wylon',
  loginUrl: 'https://dashboard.wylon.cn/token-plan/overview',
  authKind: 'apiKey',
  credentialLabelKey: 'commonApp.subscription.field.wylonSession',
  credentialPlaceholderKey: 'commonApp.subscription.field.wylonSessionPlaceholder',
  credentialHintKey: 'commonApp.subscription.field.wylonSessionHint',
  // 控制台登录态在 dashboard.wylon.cn 的 localStorage（不是 Cookie），
  // 由 subscriptions.js 的 localStorage 采集通道读取
  localStorageOrigins: [SESSION_ORIGIN],
  localStorageKeys: [SESSION_STORAGE_KEY],

  fetchUsage,

  // 供单测直接调用的纯函数
  parseCredential,
  encodeSession,
  parseOverview,
  expiryOf,
}
