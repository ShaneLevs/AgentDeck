// 订阅适配器的公共底层：错误码、HTTP、数值/时间归一化。
//
// 这里刻意不 require subscriptions.js：适配器被 subscriptions.js 加载，反过来依赖会成环。
// 适配器只拿 credential（已解密）和 ctx（{ requestJson, num, ... } 由本模块提供），
// 不读写数据库、不碰加密、不碰 UI。
'use strict'

const https = require('node:https')
const { assertSafeUrl, safeLookup } = require('../net-guard')
const { t } = require('../i18n')

// 错误码 → 渲染层按 code 决定是「去登录」「补凭证」还是「稍后重试」，不靠 message 字符串匹配
const ERR_UNAUTHORIZED = 'unauthorized'
const ERR_NETWORK = 'network'
const ERR_HTTP = 'http'
const ERR_EMPTY = 'empty'
const ERR_NO_KEY = 'no_key'
const ERR_NO_PLAN = 'no_plan'
// 401/403 以外被限流（各家都回 429 或业务码）
const ERR_RATE_LIMITED = 'rate_limited'
// 本机登录态 / 配置文件不存在，用户需要先登录对应客户端
const ERR_NOT_CONFIGURED = 'not_configured'
// 超时（含钥匙串授权框没人点、后台进程没返回）
const ERR_TIMEOUT = 'timeout'

// 单次请求超时：多数站点实测 1s 内返回，给足余量但仍要能失败（托盘/UI 会等）
const REQUEST_TIMEOUT_MS = 15 * 1000

const makeError = (code, message, extra) => Object.assign(new Error(message), { code, ...extra })

/**
 * 原始 JSON 请求：只在网络层失败时抛错，HTTP 状态码原样返回给适配器。
 *
 * 适配器需要自己区分 200 + 业务码、403 无套餐、404 无计划这些情况，所以这里不做
 * 状态码归一化。body 解析失败时为 null，text 保留前 4KB 供错误详情使用。
 *
 * @param {string} url
 * @param {Record<string,string>} headers
 * @param {{ method?: string, body?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ status: number, headers: Record<string,string|string[]|undefined>, body: any, text: string }>}
 */
const requestJsonRaw = (url, headers, options = {}) =>
  new Promise((resolve, reject) => {
    let target
    try {
      target = assertSafeUrl(url)
      if (target.protocol !== 'https:') throw new Error(t('service.common.invalidUrl'))
    } catch (e) {
      return reject(makeError(ERR_HTTP, e.message || `bad url: ${url}`))
    }
    const method = (options.method || 'GET').toUpperCase()
    const payload = typeof options.body === 'string' ? options.body : ''
    const req = https.request(
      target,
      {
        method,
        headers: {
          Accept: 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
        lookup: safeLookup,
        timeout: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          // 防御异常大的响应体：只保留前 1MB
          if (raw.length < 1024 * 1024) raw += chunk
        })
        res.on('end', () => {
          let body = null
          try {
            body = raw ? JSON.parse(raw) : null
          } catch {
            body = null
          }
          resolve({ status: res.statusCode || 0, headers: res.headers || {}, body, text: raw.slice(0, 4000) })
        })
      },
    )
    req.on('timeout', () => req.destroy(makeError(ERR_TIMEOUT, 'timeout')))
    req.on('error', (e) => reject(e.code === ERR_TIMEOUT ? e : makeError(ERR_NETWORK, e.message)))
    if (payload) req.write(payload)
    req.end()
  })

/**
 * 归一化后的 JSON 请求：非 2xx 抛错，2xx 返回解析后的 body。
 * 404/500 等非 2xx 抛 ERR_HTTP；401 抛 ERR_UNAUTHORIZED，403 单独标记，
 * 让上层区分「登录态失效」和「Key 没有套餐权限」。
 *
 * @returns {Promise<any>}
 */
const requestJson = async (url, headers, options = {}) => {
  const res = await requestJsonRaw(url, headers, options)
  if (res.status === 401 || res.status === 403) {
    throw makeError(ERR_UNAUTHORIZED, 'unauthorized', {
      status: res.status,
      forbidden: res.status === 403,
    })
  }
  // 429 常常不是 JSON（平台边缘会直接回 HTML「Request Blocked」），
  // 单独标出来，别让上层把它当成凭证失效或普通 HTTP 错误
  if (res.status === 429) {
    throw makeError(ERR_HTTP, 'HTTP 429', { status: 429, blocked: true, body: res.text })
  }
  if (res.status < 200 || res.status >= 300) {
    throw makeError(ERR_HTTP, `HTTP ${res.status}`, { status: res.status, body: res.text })
  }
  if (!res.text) return null
  if (res.body === null) throw makeError(ERR_HTTP, 'invalid json')
  return res.body
}

const getJson = (url, cookie, options) => requestJson(url, { Cookie: cookie }, options)

// 接口把 credits / 金额都当**字符串**返回（"2265"、"1.0000"），直接判 typeof number 会全变 null
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''

// 通用配置里用户随手填的地址可能没有协议头（api.commandcode.ai/provider/v1），补全再解析
const parseUrl = (value) => {
  if (!isNonEmptyString(value)) return null
  const text = value.trim().replace(/\/+$/, '')
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  } catch (e) {
    return null
  }
}

const localTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

const percentOf = (v) => {
  const n = num(v)
  if (n === null) return null
  return Math.max(0, Math.min(100, n))
}

const clampPercent = (v) => percentOf(v)

// 各家时间戳混用秒/毫秒/ISO；小于 1e12 的数值按秒处理（到 33658 年），字符串当日期解析
const millisToIso = (value) => {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : /^\d+(?:\.\d+)?$/.test(String(value).trim()) ? Number(value) : null
  if (n !== null) {
    if (!Number.isFinite(n) || n <= 0) return null
    const d = new Date(n < 1e12 ? n * 1000 : n)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  const d = new Date(String(value))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// 窗口时长 → 稳定 key（UI 文案按 key 取，不按中文/英文硬编码）
const windowKeyOf = (durationSeconds) => {
  if (durationSeconds === 18000) return 'session' // 5 小时
  if (durationSeconds === 604800) return 'week'
  if (durationSeconds >= 86400) return `d${Math.round(durationSeconds / 86400)}`
  return `h${Math.round(durationSeconds / 3600)}`
}

// 适配器统一快照里的窗口形状：
//   { key, percent?, remainingPercent?, resetsAt?, used?, limit?, remaining?, currency?, labelKey?, description? }
// UI / 托盘只认这一套；percent 一律是「已用」。
const window = ({ key, usedPercent, remainingPercent, resetsAt, used, limit, remaining, currency, labelKey, description }) => {
  const out = { key }
  if (usedPercent !== null && usedPercent !== undefined) out.percent = clampPercent(usedPercent)
  if (remainingPercent !== null && remainingPercent !== undefined) out.remainingPercent = clampPercent(remainingPercent)
  if (resetsAt) out.resetsAt = resetsAt
  if (used !== null && used !== undefined) out.used = num(used)
  if (limit !== null && limit !== undefined) out.limit = num(limit)
  if (remaining !== null && remaining !== undefined) out.remaining = num(remaining)
  if (currency) out.currency = String(currency).toUpperCase().slice(0, 8)
  if (labelKey) out.labelKey = String(labelKey)
  if (description) out.description = String(description)
  return out
}

module.exports = {
  ERR_UNAUTHORIZED,
  ERR_NETWORK,
  ERR_HTTP,
  ERR_EMPTY,
  ERR_NO_KEY,
  ERR_NO_PLAN,
  ERR_RATE_LIMITED,
  ERR_NOT_CONFIGURED,
  ERR_TIMEOUT,
  REQUEST_TIMEOUT_MS,
  makeError,
  requestJsonRaw,
  requestJson,
  getJson,
  num,
  isNonEmptyString,
  parseUrl,
  localTimeZone,
  percentOf,
  clampPercent,
  millisToIso,
  windowKeyOf,
  window,
}
