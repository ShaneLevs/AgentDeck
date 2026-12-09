// Cline 订阅用量适配器。
//
// 移植自 Javis603/token-monitor（MIT）的 src/shared/providers/cline/limits.js，
// 只保留「请求 → 解析 → 窗口」这一层：凭证由 subscriptions.js 解密后传入，
// 本文件不碰数据库、加密和 UI。
//
// 两条凭证路径：
//   1. 用户粘贴的 Cline API Key（Bearer <key>）；
//   2. 本机 Cline 登录态（discover 读 ~/.cline/data/settings/providers.json 里的
//      WorkOS accessToken，发出去时补 `workos:` 前缀）。
// 两条路径共用同一套接口，discover 把文件里的 accountId / email 放进 extra，
// 省掉一次 /users/me（只有缺 id 时才补查）。
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const core = require('./core')

const CLINE_API_BASE = 'https://api.cline.bot'
const USAGE_LIMITS_PATH = '/api/v1/users/me/plan/usage-limits'
const USERS_ME_PATH = '/api/v1/users/me'
// 余额按用户 id 查询（没有 /me 写法），所以两种凭证都要先拿到 id。
const balancePath = (id) => `/api/v1/users/${encodeURIComponent(id)}/balance`

// Cline 自己的面板把余额除以 1e6 再展示（500000 → "Credits: 0.5000"）。
const CREDIT_SCALE = 1_000_000
const WORKOS_TOKEN_PREFIX = 'workos:'

// Cline 上报的窗口类型 → 本应用的稳定 key（session = 5 小时）。
const WINDOW_KINDS = {
  five_hour: 'session',
  weekly: 'week',
  monthly: 'month',
}
const WINDOW_ORDER = ['session', 'week', 'month']

const cleanSecret = (value) => (typeof value === 'string' ? value.trim() : '')

// 与上游一致：按 CLINE_SESSION_DATA_DIR → CLINE_DATA_DIR → CLINE_DIR → ~/.cline
// 的优先级定位 providers.json。第一个设置了的环境变量胜出，不再回落到默认路径
// （那是另一份安装的登录态）。
const clineProvidersPath = (env = process.env) => {
  const explicit = (name) => cleanSecret(env && env[name])
  const sessionDir = explicit('CLINE_SESSION_DATA_DIR')
  if (sessionDir) return path.join(path.dirname(sessionDir), 'settings', 'providers.json')
  const dataDir = explicit('CLINE_DATA_DIR')
  if (dataDir) return path.join(dataDir, 'settings', 'providers.json')
  const clineDir = explicit('CLINE_DIR')
  if (clineDir) return path.join(clineDir, 'data', 'settings', 'providers.json')
  return path.join(os.homedir(), '.cline', 'data', 'settings', 'providers.json')
}

// accessToken 以存储形态（带 workos: 前缀）发给账号接口；裸 JWT 会被 401。
const formatAccessToken = (value) => {
  const raw = cleanSecret(value)
  if (!raw) return ''
  return raw.toLowerCase().startsWith(WORKOS_TOKEN_PREFIX) ? raw : `${WORKOS_TOKEN_PREFIX}${raw}`
}

// `cline` 是权威段（Cline 自己也把 ClinePass 凭证写在这里），`cline-pass`
// 只作为旧版本文件的兜底。
const SESSION_PROVIDER_IDS = ['cline', 'cline-pass']

const parseSessionDocument = (document) => {
  if (!document || typeof document !== 'object') return null
  for (const providerId of SESSION_PROVIDER_IDS) {
    const provider = document.providers && document.providers[providerId]
    const auth = provider && provider.settings && provider.settings.auth
    const accessToken = cleanSecret(auth && auth.accessToken)
    if (!accessToken) continue
    const userInfo = (auth && auth.metadata && auth.metadata.userInfo) || {}
    return {
      accessToken: formatAccessToken(accessToken),
      accountId: cleanSecret(auth && auth.accountId) || cleanSecret(userInfo.clineUserId),
      email: cleanSecret(userInfo.email),
    }
  }
  return null
}

// requestJsonRaw 只抛网络层错误，HTTP 状态码在这里翻译成契约错误码。
const httpError = (ctx, status, text) => {
  if (status === 401 || status === 403) {
    return ctx.makeError(ctx.ERR_UNAUTHORIZED, `HTTP ${status}`, { status, body: text })
  }
  if (status === 429) {
    return ctx.makeError(ctx.ERR_RATE_LIMITED, 'HTTP 429', { status, body: text })
  }
  return ctx.makeError(ctx.ERR_HTTP, `HTTP ${status}`, { status, body: text })
}

const bodyData = (body) =>
  body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : body

// 契约解析：data.limits[] 的 { type, percentUsed, resetsAt }。
// 未知 type 跳过（Cline 以后加新窗口不该让整次读取失败）；percent 缺失的条目也
// 跳过——不把「没记录的窗口」编成 0%。
const parseUsageLimits = (body) => {
  const data = bodyData(body)
  const limits = data && Array.isArray(data.limits) ? data.limits : null
  if (!limits) return []
  const byKey = new Map()
  for (const raw of limits) {
    if (!raw || typeof raw !== 'object') continue
    const type = String(raw.type || '').trim().toLowerCase()
    const key = WINDOW_KINDS[type]
    if (!key) continue
    const percent = core.num(raw.percentUsed !== undefined ? raw.percentUsed : raw.percent_used)
    if (percent === null) continue
    const resetsAt = core.millisToIso(raw.resetsAt !== undefined ? raw.resetsAt : raw.resets_at)
    byKey.set(key, { key, percent, resetsAt })
  }
  return WINDOW_ORDER.filter((key) => byKey.has(key)).map((key) => byKey.get(key))
}

const accountOf = (body) => {
  const data = bodyData(body) || {}
  return {
    id: cleanSecret(data.id),
    email: cleanSecret(data.email),
    name: cleanSecret(data.name) || cleanSecret(data.fullName),
  }
}

module.exports = {
  id: 'cline',
  label: 'Cline',
  authKind: 'apiKey',
  loginUrl: 'https://app.cline.bot/dashboard/account',

  // 本机 Cline 登录态：读不到文件 / 没登录都返回 null，由 UI 退回「请粘贴 Key」。
  discover() {
    let document
    try {
      document = JSON.parse(fs.readFileSync(clineProvidersPath(), 'utf8'))
    } catch (e) {
      return null
    }
    const session = parseSessionDocument(document)
    if (!session || !session.accessToken) return null
    const extra = {}
    if (session.accountId) extra.accountId = session.accountId
    if (session.email) extra.email = session.email
    return { credential: session.accessToken, extra, source: 'Cline' }
  },

  /**
   * @param {string} credential Cline API Key 或 `workos:<jwt>`
   * @param {{ accountId?: string, email?: string }} extra
   * @param {object} ctx
   */
  async fetchUsage(credential, extra, ctx) {
    if (!core.isNonEmptyString(credential)) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key required')
    const token = credential.trim()
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }

    // ---- 套餐窗口（5h / 周 / 月）----
    let windows = []
    const limitsRes = await ctx.requestJsonRaw(`${CLINE_API_BASE}${USAGE_LIMITS_PATH}`, headers)
    if (limitsRes.status === 401 || limitsRes.status === 403) throw httpError(ctx, limitsRes.status, limitsRes.text)
    if (limitsRes.status === 429) throw httpError(ctx, limitsRes.status, limitsRes.text)
    // 404 = 该账号没有套餐（"no plan history found for user"），交给 credits 决定是否还有内容。
    if (limitsRes.status >= 200 && limitsRes.status < 300) {
      windows = parseUsageLimits(limitsRes.body)
    } else if (limitsRes.status !== 404) {
      throw httpError(ctx, limitsRes.status, limitsRes.text)
    }

    // ---- 账号 id / 邮箱（两种凭证都可能缺 id）----
    let accountId = cleanSecret(extra && extra.accountId)
    let email = cleanSecret(extra && extra.email)
    let name = ''
    if (!accountId || !email) {
      // 余额接口按 id 鉴权，缺 id 时才值得多打一次 /users/me。
      try {
        const me = accountOf(await ctx.requestJson(`${CLINE_API_BASE}${USERS_ME_PATH}`, headers))
        accountId = accountId || me.id
        email = email || me.email
        name = me.name
      } catch (e) {
        if (e && e.code === ctx.ERR_UNAUTHORIZED) throw e
      }
    }

    // ---- 余额（credits，best effort：读不到不影响套餐窗口）----
    if (accountId) {
      try {
        const res = await ctx.requestJsonRaw(`${CLINE_API_BASE}${balancePath(accountId)}`, headers)
        if (res.status >= 200 && res.status < 300) {
          const data = bodyData(res.body) || {}
          const raw = core.num(data.balance)
          if (raw !== null && raw >= 0) {
            windows.push(ctx.window({ key: 'credits', labelKey: 'credits', remaining: raw / CREDIT_SCALE }))
          }
        }
      } catch (e) {
        // 网络抖动 / 余额接口故障都不该让套餐窗口一起消失
      }
    }

    // 没有套餐也没有余额时返回空窗口：凭证本身有效，UI 会显示「暂无用量」。
    return {
      account: { name, email },
      plan: '',
      status: '',
      windows,
    }
  },
}

// ==================== i18n ====================
//
// 无需新增 key：窗口 session / week / month / credits 均已在
// commonApp.subscription.window.* 与 service.subscription.window.* 中定义
// （credits 中文「额度」/ 英文「Credits」）。
