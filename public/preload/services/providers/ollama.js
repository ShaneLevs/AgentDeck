// Ollama Cloud 订阅用量（仅 API Key 通道；不做网页 Cookie / HTML 解析）。
//
// 移植自 Javis603/token-monitor 的 Ollama 限额读取（MIT），只保留「请求 → 解析 → 窗口」。
//   GET  /api/balance → included.session|weekly { remaining_percent, resets_at } → session / week
//                       或 included { balance_usd, allowance_usd, period } → credits（included）
//                       purchased.balance_usd → credits（balance）
//                       included 花费 = allowance - balance → credits（used）
//   POST /api/me      → Email / Plan → account.email / plan（身份失败不影响余额窗口）
'use strict'

const BALANCE_URL = 'https://ollama.com/api/balance'
const ME_URL = 'https://ollama.com/api/me'

const authHeaders = (key) => ({ Authorization: `Bearer ${key}`, Accept: 'application/json' })

// core.requestJson 把 401/403 归一成 unauthorized、429 归一成带 blocked 的 http，
// 这里改写成契约里的 rate_limited，其余原样抛。
const callJson = async (url, key, ctx, options) => {
  const headers = options && options.body ? { ...authHeaders(key), 'Content-Type': 'application/json' } : authHeaders(key)
  try {
    return await ctx.requestJson(url, headers, options)
  } catch (e) {
    if (e && (e.status === 429 || e.blocked)) {
      throw ctx.makeError(ctx.ERR_RATE_LIMITED, 'rate limited', { status: 429 })
    }
    throw e
  }
}

// 金额只接受数字或十进制字符串，避免 true / [] / 十六进制被 Number 强转成假数字。
const money = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

const usedPercentOfRemaining = (value) => {
  const n = money(value)
  if (n === null) return null
  return Math.max(0, Math.min(100, 100 - n))
}

/**
 * GET /api/balance 的两种约定：
 *   旧套餐 included.session|weekly { remaining_percent, resets_at }
 *   新计价 included { balance_usd, allowance_usd, period }，没有 5 小时 / 周窗口
 * remaining_percent 表示剩余，进度条要的是已用，所以取补数。
 */
const includedWindows = (included, ctx) => {
  if (!included || typeof included !== 'object') return []
  const session = included.session && typeof included.session === 'object' ? included.session : null
  const weekly = included.weekly && typeof included.weekly === 'object' ? included.weekly : null
  if (session || weekly) {
    const windows = []
    const sessionUsed = session ? usedPercentOfRemaining(session.remaining_percent) : null
    if (sessionUsed !== null) {
      windows.push(
        ctx.window({ key: 'session', usedPercent: sessionUsed, resetsAt: ctx.millisToIso(session.resets_at) }),
      )
    }
    const weeklyUsed = weekly ? usedPercentOfRemaining(weekly.remaining_percent) : null
    if (weeklyUsed !== null) {
      windows.push(ctx.window({ key: 'week', usedPercent: weeklyUsed, resetsAt: ctx.millisToIso(weekly.resets_at) }))
    }
    return windows
  }
  const allowance = money(included.allowance_usd)
  const balance = money(included.balance_usd)
  if (allowance === null || allowance <= 0 || balance === null) return []
  const remaining = Math.max(0, balance)
  const used = Math.max(0, Math.min(allowance, allowance - remaining))
  const until = included.period && typeof included.period === 'object' ? included.period.until : null
  return [
    ctx.window({
      key: 'credits',
      labelKey: 'included',
      usedPercent: (used / allowance) * 100,
      used,
      limit: allowance,
      remaining,
      currency: 'USD',
      resetsAt: ctx.millisToIso(until),
    }),
  ]
}

const parseBalance = (body, ctx) => {
  const included = body && typeof body === 'object' ? body.included : null
  const windows = includedWindows(included, ctx)

  const purchased = money(body && body.purchased && body.purchased.balance_usd)
  if (purchased !== null) {
    windows.push(ctx.window({ key: 'credits', labelKey: 'balance', remaining: purchased, currency: 'USD' }))
  }

  const allowance = money(included && included.allowance_usd)
  const includedBalance = money(included && included.balance_usd)
  if (allowance !== null && allowance >= 0 && includedBalance !== null) {
    const spent = Math.max(0, allowance - includedBalance)
    windows.push(
      ctx.window({
        key: 'credits',
        labelKey: 'used',
        usedPercent: allowance > 0 ? (spent / allowance) * 100 : 0,
        used: spent,
        limit: allowance,
        currency: 'USD',
      }),
    )
  }

  if (!windows.length) throw ctx.makeError(ctx.ERR_EMPTY, 'unexpected balance response')
  return windows
}

// /api/me 没有文档：字段大小写都读，失败一律当作没有身份，不影响余额。
// 上游同时接受 GET 与 POST，先按文档里的 POST 试，失败再退 GET。
const fetchIdentity = async (key, ctx) => {
  let body
  try {
    body = await callJson(ME_URL, key, ctx, { method: 'POST', body: '{}' })
  } catch {
    try {
      body = await callJson(ME_URL, key, ctx)
    } catch {
      return { email: '', plan: '' }
    }
  }
  const pick = (...values) => values.find((v) => typeof v === 'string' && v.trim()) || ''
  const email = pick(body && body.Email, body && body.email).trim().toLowerCase()
  return {
    email: email.includes('@') ? email : '',
    plan: pick(body && body.Plan, body && body.plan).trim(),
  }
}

module.exports = {
  id: 'ollama',
  label: 'Ollama Cloud',
  loginUrl: 'https://ollama.com/settings/keys',
  authKind: 'apiKey',

  async fetchUsage(credential, extra, ctx) {
    const key = typeof credential === 'string' ? credential.trim() : ''
    if (!key) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key required')

    const body = await callJson(BALANCE_URL, key, ctx)
    const windows = parseBalance(body, ctx)
    const identity = await fetchIdentity(key, ctx)

    return {
      account: identity.email ? { email: identity.email } : {},
      plan: identity.plan,
      status: '',
      windows,
    }
  },
}

// ==================== 依赖的 i18n key ====================
//
// 全部已存在，credits 窗口按 labelKey 区分（渲染层优先读 labelKey，缺失才回落到 key）：
//   window.session / week   5 小时 / 5-hour，本周 / This week
//   window.credits          额度 / Credits
//   window.included         套餐内含 / Included
//   window.balance          余额 / Balance
//   window.used             本期已用 / Used this period
//
// 两处命名空间都有：commonApp.subscription.window.<key>（订阅卡片）
// 与 service.subscription.window.<key>（托盘）。
