// 订阅适配器 volcengine 冒烟测试：node tests/smoke-subscription-volcengine-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，并把时钟固定在 2026-01-02T03:04:05Z，
// 用上游 signVolcengineRequest 的算法独立算一遍签名断言 Authorization。
const assert = require('node:assert')
const crypto = require('node:crypto')

process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')
const adapter = require('../public/preload/services/providers/volcengine')

const ctx = {
  requestJson: core.requestJson,
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  percentOf: core.percentOf,
  millisToIso: core.millisToIso,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_EMPTY: core.ERR_EMPTY,
  ERR_NO_KEY: core.ERR_NO_KEY,
  ERR_NO_PLAN: core.ERR_NO_PLAN,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_NETWORK: core.ERR_NETWORK,
  ERR_TIMEOUT: core.ERR_TIMEOUT,
  ERR_NOT_CONFIGURED: core.ERR_NOT_CONFIGURED,
}

const FIXED = new Date('2026-01-02T03:04:05Z')
const RealDate = Date
const setupClock = () => {
  global.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [FIXED.getTime()]))
    }
    static now() {
      return FIXED.getTime()
    }
  }
}
const restoreClock = () => {
  global.Date = RealDate
}

// 上游算法的最小复刻（只用于断言，不参与适配器计算）
const upstreamSignature = ({ accessKeyId, secretAccessKey, region }) => {
  const url = new URL('https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01')
  const sha256Hex = (v) => crypto.createHash('sha256').update(v).digest('hex')
  const hmac = (k, m) => crypto.createHmac('sha256', k).update(m).digest()
  const hmacHex = (k, m) => crypto.createHmac('sha256', k).update(m).digest('hex')
  const enc = (v, slash = true) => {
    const e = encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    return slash ? e : e.replace(/%2F/g, '/')
  }
  const pairs = Array.from(url.searchParams.entries())
    .map(([k, v]) => ({ k: enc(k), v: enc(v) }))
    .sort((a, b) => (a.k === b.k ? a.v.localeCompare(b.v) : a.k.localeCompare(b.k)))
  const query = pairs.map((p) => `${p.k}=${p.v}`).join('&')
  const payloadHash = sha256Hex('')
  const timestamp = '20260102T030405Z'
  const dateStamp = '20260102'
  const contentType = 'application/x-www-form-urlencoded; charset=utf-8'
  const signedHeaders = 'content-type;host;x-content-sha256;x-date'
  const canonical = [
    'POST',
    enc(url.pathname || '/', false),
    query,
    `content-type:${contentType}`,
    `host:${url.host}`,
    `x-content-sha256:${payloadHash}`,
    `x-date:${timestamp}`,
    '',
    signedHeaders,
    payloadHash,
  ].join('\n')
  const scope = `${dateStamp}/${region}/ark/request`
  const stringToSign = ['HMAC-SHA256', timestamp, scope, sha256Hex(canonical)].join('\n')
  const dateKey = hmac(Buffer.from(secretAccessKey, 'utf8'), dateStamp)
  const signingKey = hmac(hmac(hmac(dateKey, region), 'ark'), 'request')
  return `HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${hmacHex(signingKey, stringToSign)}`
}

const okBody = {
  ResponseMetadata: { RequestId: 'req-1' },
  Result: {
    Status: 'Active',
    PlanName: 'PLAN_TIER_PRO',
    QuotaUsage: [
      { Level: 'session', Percent: 12.5, ResetTimestamp: 1767330000 },
      { Level: 'weekly', Percent: '40', ResetTimestamp: 1767900000000 },
      { Level: 'monthly', Percent: 0, ResetTimestamp: 0 },
      { Level: 'video', Percent: 80 },
    ],
  },
}

const runFetch = async (handler, extra = { region: 'cn-beijing' }, credential = 'AKLTtest') => {
  let captured = null
  const fakeCtx = {
    ...ctx,
    requestJsonRaw: async (url, headers, options) => {
      captured = { url, headers, options }
      return handler()
    },
  }
  const result = await adapter.fetchUsage(credential, { secretAccessKey: 'secret', ...extra }, fakeCtx)
  return { result, captured }
}

;(async () => {
  let failures = 0
  const check = async (name, fn) => {
    try {
      await fn()
      console.log(`✓ ${name}`)
    } catch (e) {
      failures += 1
      console.error(`✗ ${name}\n  ${e.message}`)
    }
  }

  await check('签名向量与上游一致（固定时钟）', async () => {
    setupClock()
    try {
      const { captured } = await runFetch(() => ({ status: 200, headers: {}, body: okBody, text: JSON.stringify(okBody) }))
      const expected = upstreamSignature({ accessKeyId: 'AKLTtest', secretAccessKey: 'secret', region: 'cn-beijing' })
      assert.strictEqual(captured.headers.Authorization, expected)
      assert.strictEqual(captured.headers['X-Date'], '20260102T030405Z')
      assert.strictEqual(captured.headers['X-Content-Sha256'], crypto.createHash('sha256').update('').digest('hex'))
      // host 只在 canonical request 里，不能作为线上请求头发出去
      assert.strictEqual(captured.headers.Host, undefined)
      assert.strictEqual(captured.headers.host, undefined)
      assert.strictEqual(captured.options.method, 'POST')
      assert.strictEqual(captured.options.body, '')
      assert.strictEqual(captured.url, 'https://open.volcengineapi.com/?Action=GetCodingPlanUsage&Version=2024-01-01')
    } finally {
      restoreClock()
    }
  })

  await check('解析 QuotaUsage → session/week/month，秒与毫秒都能转 ISO，未知 level 丢弃', async () => {
    setupClock()
    try {
      const { result } = await runFetch(() => ({ status: 200, headers: {}, body: okBody, text: JSON.stringify(okBody) }))
      assert.deepStrictEqual(result.windows.map((w) => w.key), ['session', 'week', 'month'])
      assert.strictEqual(result.windows[0].percent, 12.5)
      assert.strictEqual(result.windows[0].remainingPercent, 87.5)
      assert.strictEqual(result.windows[0].resetsAt, new Date(1767330000 * 1000).toISOString())
      assert.strictEqual(result.windows[1].percent, 40)
      assert.strictEqual(result.windows[1].resetsAt, new Date(1767900000000).toISOString())
      assert.strictEqual(result.windows[2].percent, 0)
      assert.strictEqual(result.windows[2].resetsAt, undefined)
      assert.strictEqual(result.plan, 'PRO')
      assert.strictEqual(result.status, 'Active')
    } finally {
      restoreClock()
    }
  })

  await check('region 缺省为 cn-beijing', async () => {
    setupClock()
    try {
      const { captured } = await runFetch(
        () => ({ status: 200, headers: {}, body: okBody, text: '' }),
        {},
      )
      assert.ok(captured.headers.Authorization.includes('/cn-beijing/ark/request'))
      const expected = upstreamSignature({ accessKeyId: 'AKLTtest', secretAccessKey: 'secret', region: 'cn-beijing' })
      assert.strictEqual(captured.headers.Authorization, expected)
    } finally {
      restoreClock()
    }
  })

  await check('401 / 403 → unauthorized', async () => {
    for (const status of [401, 403]) {
      await assert.rejects(
        () => runFetch(() => ({ status, headers: {}, body: null, text: '' })),
        (e) => e.code === ctx.ERR_UNAUTHORIZED,
      )
    }
  })

  await check('429 → rate_limited', async () => {
    await assert.rejects(
      () => runFetch(() => ({ status: 429, headers: {}, body: null, text: 'slow down' })),
      (e) => e.code === ctx.ERR_RATE_LIMITED,
    )
  })

  await check('其他非 2xx → http', async () => {
    await assert.rejects(
      () => runFetch(() => ({ status: 500, headers: {}, body: null, text: 'boom' })),
      (e) => e.code === ctx.ERR_HTTP,
    )
  })

  await check('业务错误码按签名 / 限流分类', async () => {
    const body = { ResponseMetadata: { Error: { Code: 'SignatureDoesNotMatch', Message: 'bad sig' } } }
    await assert.rejects(
      () => runFetch(() => ({ status: 200, headers: {}, body, text: JSON.stringify(body) })),
      (e) => e.code === ctx.ERR_UNAUTHORIZED,
    )
    const limited = { ResponseMetadata: { Error: { Code: 'Throttling', Message: 'too many' } } }
    await assert.rejects(
      () => runFetch(() => ({ status: 200, headers: {}, body: limited, text: JSON.stringify(limited) })),
      (e) => e.code === ctx.ERR_RATE_LIMITED,
    )
  })

  await check('无 QuotaUsage → no_plan；非法 JSON → empty', async () => {
    const empty = { Result: { Status: 'Active', QuotaUsage: [] } }
    await assert.rejects(
      () => runFetch(() => ({ status: 200, headers: {}, body: empty, text: JSON.stringify(empty) })),
      (e) => e.code === ctx.ERR_NO_PLAN,
    )
    await assert.rejects(
      () => runFetch(() => ({ status: 200, headers: {}, body: null, text: 'not json' })),
      (e) => e.code === ctx.ERR_EMPTY,
    )
  })

  await check('缺主凭证 / 缺 secret → no_key', async () => {
    await assert.rejects(
      () => runFetch(() => ({ status: 200, headers: {}, body: okBody, text: '' }), {}, ''),
      (e) => e.code === ctx.ERR_NO_KEY,
    )
    await assert.rejects(
      () => adapter.fetchUsage('AKLTtest', { secretAccessKey: '' }, ctx),
      (e) => e.code === ctx.ERR_NO_KEY,
    )
  })

  if (failures) {
    console.error(`\n${failures} 项失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
})()
