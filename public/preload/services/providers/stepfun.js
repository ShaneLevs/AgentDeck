// StepFun（阶跃星辰）Coding Plan / Token Plan 额度。
//
// 凭证来自浏览器里 platform.stepfun.com/plan-usage 请求头上的 `Oasis-Token`：
// 它是一对用 `...` 连接的 JWT，前半段（access，约 30 分钟）会过期，后半段
// （refresh，约 30 天）用来换新的。适配器在 access 过期时重放平台的
// RefreshToken 接口换一次再重试，用户重粘一次就能用很久。
//
// 数据来源：POST /api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit
//   - Coding Plan：five_hour_* / weekly_* 两个滚动窗口
//   - Token Plan ：plan_credit_rate_limit（按 credit_total 加权）/ subscription 比例
// 套餐名（可选）：POST /api/step.openapi.devcenter.Dashboard/GetStepPlanStatus
'use strict'

const core = require('./core')

const ORIGIN = 'https://platform.stepfun.com'
const RATE_PATH = '/api/step.openapi.devcenter.Dashboard/QueryStepPlanRateLimit'
const PLAN_PATH = '/api/step.openapi.devcenter.Dashboard/GetStepPlanStatus'
const REFRESH_PATH = '/passport/proto.api.passport.v1.PassportService/RefreshToken'

// 没有 refresh 半段可用时的兜底 device id（平台前端自己的默认值）
const DEFAULT_WEBID = 'c8a1002d2c457e758785a9979832217c7c0b884c'

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

// 用户可能整段粘「Oasis-Token: xxx」或「Oasis-Token=xxx」，都归一成裸值
const normalizeToken = (value) => {
  const input = String(value || '').trim()
  if (!input) return ''
  const fromCookie = /(?:^|;)\s*Oasis-Token=([^;]+)/i.exec(input)
  const raw = String(fromCookie ? fromCookie[1] : input).replace(/^Oasis-Token\s*[:=]\s*/i, '').trim()
  // 控制字符 / 分号会拼坏 Cookie 头，直接判废
  return raw && !/[\u0000-\u001f\u007f;]/u.test(raw) ? raw : ''
}

// 从 refresh 半段的 JWT payload 里取 device_id，作为 oasis-webid。
// 前半段每次刷新都会变，按它取会让同一账号在平台侧看起来像不同设备。
const deviceId = (token) => {
  for (const jwt of String(token || '').split('...').reverse()) {
    const part = jwt.split('.')[1]
    if (!part || !/^[A-Za-z0-9_-]+$/u.test(part)) continue
    try {
      const id = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')).device_id
      if (typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(id)) return id
    } catch {
      /* 坏掉的 JWT 仍然可以用默认 webid 请求，别在这里失败 */
    }
  }
  return DEFAULT_WEBID
}

const requestHeaders = (token) => {
  const webid = deviceId(token)
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': BROWSER_UA,
    'oasis-appid': '10300',
    'oasis-platform': 'web',
    'oasis-webid': webid,
    Cookie: `Oasis-Token=${token}; Oasis-Webid=${webid}`,
  }
}

const postJson = (ctx, path, token, options) =>
  ctx.requestJsonRaw(`${ORIGIN}${path}`, requestHeaders(token), {
    method: 'POST',
    body: '{}',
    ...options,
  })

// 0-1 之间的小数；平台偶尔返回 "0.8" 字符串
const fraction = (value) => {
  const n = core.num(value)
  return n !== null && n >= 0 && n <= 1 ? n : null
}

const usedPercentOf = (leftFraction) => Math.round((1 - leftFraction) * 100000) / 1000

// 秒级时间戳（字符串或数字），0 / 负数表示该窗口未启用
const resetAtOf = (value) => {
  const seconds = core.num(value)
  if (seconds === null || seconds <= 0) return null
  return core.millisToIso(seconds)
}

// 解析 QueryStepPlanRateLimit 的响应体。status !== 1 视为失败：平台把
// 登录失效、token 过期都放在 body 里返回（HTTP 仍是 200），靠 message / desc
// 区分「要重新登录」和「接口暂时不可用」，不可以一律当成登录失效。
const parseStepfunUsage = (body, ctx) => {
  const status = core.num(body && body.status)
  if (status !== 1) {
    const text = `${(body && body.message) || ''} ${(body && body.desc) || ''}`.trim()
    if (/auth|token|login|expired|登录|过期/i.test(text)) {
      throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'stepfun session rejected', { body: text.slice(0, 300) })
    }
    throw ctx.makeError(ctx.ERR_EMPTY, 'stepfun rate limit failed', { body: text.slice(0, 300) })
  }

  const credit = (body && body.plan_credit_rate_limit) || {}
  const sessionReset = resetAtOf(body.five_hour_usage_reset_time)
  const weeklyReset = resetAtOf(body.weekly_usage_reset_time)
  const buckets = Array.isArray(credit.credit_buckets) ? credit.credit_buckets : []
  const family = core.num(body.plan_family)

  // 有任一滚动窗口重置时间 → Coding Plan；否则看 credit 字段 → Token Plan；
  // plan_family === 2 是最后的兜底判断依据
  const isCreditPlan =
    !sessionReset &&
    !weeklyReset &&
    (core.num(credit.subscription_credit_left_rate) !== null ||
      core.num(credit.topup_credit_left_rate) !== null ||
      buckets.length > 0 ||
      family === 2)

  if (isCreditPlan) {
    let left = null
    if (buckets.length) {
      let total = 0
      let remaining = 0
      for (const bucket of buckets) {
        const limit = core.num(bucket && bucket.credit_total)
        const residual = core.num(bucket && bucket.credit_residual)
        // 任一桶不完整就不猜：编一个百分比比不显示更误导
        if (limit === null || residual === null || limit <= 0 || residual < 0 || residual > limit) {
          throw ctx.makeError(ctx.ERR_EMPTY, 'stepfun credit buckets incomplete')
        }
        total += limit
        remaining += residual
      }
      left = total > 0 ? remaining / total : null
    }
    if (left === null) left = fraction(credit.subscription_credit_left_rate)
    // subscription 与 topup 是两个池子，不能相加；subscription 优先
    if (left === null) left = fraction(credit.topup_credit_left_rate)
    if (left === null) throw ctx.makeError(ctx.ERR_EMPTY, 'stepfun credit balance missing')

    const resetsAt = resetAtOf(credit.subscription_credit_reset_time)
    return {
      windows: [
        core.window({
          key: 'month',
          usedPercent: usedPercentOf(left),
          remainingPercent: left * 100,
          resetsAt,
          labelKey: 'credits',
        }),
      ],
      plan: '',
    }
  }

  const sessionLeft = fraction(body.five_hour_usage_left_rate)
  const weeklyLeft = fraction(body.weekly_usage_left_rate)
  if (sessionLeft === null || weeklyLeft === null || !sessionReset || !weeklyReset) {
    throw ctx.makeError(ctx.ERR_EMPTY, 'stepfun rate windows missing')
  }
  return {
    windows: [
      core.window({ key: 'session', usedPercent: usedPercentOf(sessionLeft), remainingPercent: sessionLeft * 100, resetsAt: sessionReset }),
      core.window({ key: 'week', usedPercent: usedPercentOf(weeklyLeft), remainingPercent: weeklyLeft * 100, resetsAt: weeklyReset }),
    ],
    plan: '',
  }
}

const combineToken = (accessRaw, refreshRaw, previous) => {
  const access = String(accessRaw || '').trim()
  if (!access || access.includes(';')) return ''
  const refresh = String(refreshRaw || '').trim() || String(previous || '').split('...').slice(1).join('...')
  return refresh ? `${access}...${refresh}` : access
}

// 用 refresh 半段换新的 access。401/403 说明 token 已彻底失效 → 返回 null，
// 其它失败照常抛错（网络抖动不该让用户以为凭证坏了）。
const refreshToken = async (ctx, token) => {
  const res = await postJson(ctx, REFRESH_PATH, token, { timeoutMs: 8000 })
  if (res.status === 401 || res.status === 403) return null
  if (res.status < 200 || res.status >= 300) {
    throw ctx.makeError(ctx.ERR_HTTP, `stepfun refresh HTTP ${res.status}`, { status: res.status })
  }
  const body = res.body
  const renewed = combineToken(
    body && body.accessToken && body.accessToken.raw,
    body && body.refreshToken && body.refreshToken.raw,
    token,
  )
  if (!renewed) throw ctx.makeError(ctx.ERR_EMPTY, 'stepfun refresh token missing')
  return renewed
}

const fetchWindows = async (ctx, token) => {
  const res = await postJson(ctx, RATE_PATH, token)
  if (res.status === 401 || res.status === 403) {
    throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'unauthorized', { status: res.status, stepfunAuth: true })
  }
  if (res.status === 429) throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'HTTP 429', { status: 429 })
  if (res.status < 200 || res.status >= 300) {
    throw ctx.makeError(ctx.ERR_HTTP, `HTTP ${res.status}`, { status: res.status, body: res.text })
  }
  if (!res.body || typeof res.body !== 'object') throw ctx.makeError(ctx.ERR_EMPTY, 'empty body')
  try {
    return parseStepfunUsage(res.body, ctx)
  } catch (e) {
    // body 层拒绝与 HTTP 401 一样，值得换一次 token 再试
    if (e.code === ctx.ERR_UNAUTHORIZED) e.stepfunAuth = true
    throw e
  }
}

// 套餐名只是展示用，单独一个 1.5s 上限的请求，失败不影响额度
const fetchPlanName = async (ctx, token) => {
  try {
    const res = await postJson(ctx, PLAN_PATH, token, { timeoutMs: 1500 })
    const body = res.body
    if (res.status !== 200 || !body) return ''
    if (core.num(body.status) !== null && core.num(body.status) !== 1) return ''
    const name = body.subscription && body.subscription.name
    return typeof name === 'string' ? name.trim() : ''
  } catch {
    return ''
  }
}

module.exports = {
  id: 'stepfun',
  label: 'StepFun',
  loginUrl: 'https://platform.stepfun.com/plan-usage',
  authKind: 'cookie',
  // 主凭证不是普通 Cookie，而是网页请求头里的 Oasis-Token
  credentialLabelKey: 'commonApp.subscription.field.oasisToken',
  credentialPlaceholderKey: 'commonApp.subscription.field.oasisTokenPlaceholder',
  // 自动扫描浏览器里的 Oasis-Token（登录 platform.stepfun.com 后就有）
  cookieHosts: ['platform.stepfun.com'],
  cookieNames: ['Oasis-Token'],

  async fetchUsage(credential, extra, ctx) {
    const token = normalizeToken(credential)
    if (!token) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'oasis token required')

    let parsed
    let refreshed = null
    try {
      parsed = await fetchWindows(ctx, token)
    } catch (e) {
      if (!e.stepfunAuth) throw e
      const renewed = await refreshToken(ctx, token)
      if (!renewed) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'stepfun token expired')
      refreshed = renewed
      parsed = await fetchWindows(ctx, refreshed)
    }

    const plan = await fetchPlanName(ctx, refreshed || token)
    const result = {
      account: { name: '', email: '' },
      plan,
      status: parsed.windows.length ? '' : 'unavailable',
      windows: parsed.windows,
    }
    // refresh 接口会给出新的 access / refresh 半段：交给 subscriptions.js 加密回写，
    // 下次直接带新 token，不必每次都用旧 access 再换一次
    if (refreshed) result.renewedCredential = refreshed
    return result
  },

  // 供单测直接调用的纯函数
  parseStepfunUsage,
  normalizeToken,
  deviceId,
}

// 窗口 key：
//   session / week = Coding Plan 的 5 小时 / 每周窗口
//   month          = Token Plan 的月度 credits，labelKey = 'credits'
