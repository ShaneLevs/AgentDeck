// 订阅适配器 thirdparty 冒烟测试：node tests/smoke-subscription-thirdparty-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，覆盖 New API 账号 / New API Key / Sub2API 的解析与错误码。
process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const assert = require('node:assert')

const core = require('../public/preload/services/providers/core')
const adapter = require('../public/preload/services/providers/thirdparty')

const ctx = {
  requestJson: core.requestJson,
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  percentOf: core.percentOf,
  millisToIso: core.millisToIso,
  window: core.window,
  parseUrl: core.parseUrl,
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

// 路由式假请求：routes 以「路径」为键，返回 { status, body }；记录每次调用
const makeCtx = (routes) => {
  const calls = []
  const fake = {
    ...ctx,
    requestJsonRaw: async (url, headers) => {
      const path = new URL(url).pathname
      calls.push({ url, path, headers })
      const hit = routes[path] || { status: 404, body: null }
      return {
        status: hit.status,
        headers: {},
        body: hit.body,
        text: hit.body === null || hit.body === undefined ? '' : JSON.stringify(hit.body),
      }
    },
  }
  return { ctx: fake, calls }
}

const run = (credential, extra, routes) => {
  const { ctx: fake, calls } = makeCtx(routes)
  return adapter.fetchUsage(credential, extra, fake).then((result) => ({ result, calls }))
}

const rejectCode = (promise, code) =>
  assert.rejects(promise, (e) => e.code === code, `expected ${code}`)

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

  await check('newapi-account：quota/unit 与 used_quota/unit → credits 窗口', async () => {
    const { result, calls } = await run(
      'acc-token',
      { platform: 'newapi-account', baseUrl: 'https://api.example.com/v1', userId: '42' },
      {
        '/api/status': { status: 200, body: { success: true, data: { quota_per_unit: 500000 } } },
        '/api/user/self': {
          status: 200,
          body: { success: true, data: { quota: 1500000, used_quota: 250000, request_count: 7, username: 'alice' } },
        },
      },
    )
    assert.strictEqual(result.windows.length, 1)
    const w = result.windows[0]
    assert.strictEqual(w.key, 'credits')
    assert.strictEqual(w.labelKey, 'balance')
    assert.strictEqual(w.remaining, 3) // 1500000 / 500000
    assert.strictEqual(w.used, 0.5) // 250000 / 500000
    assert.strictEqual(w.currency, 'USD')
    assert.strictEqual(result.plan, 'Account')
    assert.strictEqual(result.account.name, 'alice')
    // baseUrl 末尾 /v1 去掉，且请求带 Bearer + New-Api-User
    const self = calls.find((c) => c.path === '/api/user/self')
    assert.strictEqual(self.url, 'https://api.example.com/api/user/self')
    assert.strictEqual(self.headers.Authorization, 'Bearer acc-token')
    assert.strictEqual(self.headers['New-Api-User'], '42')
  })

  await check('newapi-account：status 缺 quota_per_unit 时回退 500000', async () => {
    const { result } = await run(
      'acc-token',
      { platform: 'newapi-account', baseUrl: 'https://api.example.com' },
      {
        '/api/status': { status: 200, body: { success: true, data: {} } },
        '/api/user/self': { status: 200, body: { success: true, data: { quota: 500000, used_quota: 0 } } },
      },
    )
    assert.strictEqual(result.windows[0].remaining, 1)
    assert.strictEqual(result.windows[0].used, 0)
  })

  await check('newapi-account：unlimited_quota / quota=-1 → labelKey unlimited', async () => {
    for (const data of [{ unlimited_quota: true, quota: 0 }, { quota: -1 }]) {
      const { result } = await run(
        'acc-token',
        { platform: 'newapi-account', baseUrl: 'https://api.example.com' },
        {
          '/api/status': { status: 200, body: { data: { quota_per_unit: 500000 } } },
          '/api/user/self': { status: 200, body: { success: true, data } },
        },
      )
      assert.strictEqual(result.windows[0].labelKey, 'unlimited')
      assert.strictEqual(result.windows[0].remaining, undefined)
    }
  })

  await check('newapi-token：total_available / total_used + expires_at → resetsAt', async () => {
    const { result, calls } = await run(
      'sk-key',
      { platform: 'newapi-token', baseUrl: 'https://api.example.com/' },
      {
        '/api/status': { status: 200, body: { data: { quota_per_unit: 1000 } } },
        '/api/usage/token/': {
          status: 200,
          body: { code: 0, data: { total_available: 20000, total_used: 5000, expires_at: 1767900000 } },
        },
      },
    )
    const w = result.windows[0]
    assert.strictEqual(w.remaining, 20)
    assert.strictEqual(w.used, 5)
    assert.strictEqual(w.expiresAt, new Date(1767900000 * 1000).toISOString())
    assert.strictEqual(w.resetsAt, undefined)
    assert.strictEqual(result.plan, 'API key')
    const usage = calls.find((c) => c.path === '/api/usage/token/')
    assert.strictEqual(usage.headers.Authorization, 'Bearer sk-key')
  })

  await check('sub2api：code=0 的 balance', async () => {
    const { result } = await run(
      's2a-token',
      { platform: 'sub2api', baseUrl: 'https://sub.example.com' },
      { '/api/v1/auth/me': { status: 200, body: { code: 0, data: { id: 9, balance: 12.5 } } } },
    )
    assert.strictEqual(result.windows[0].remaining, 12.5)
    assert.strictEqual(result.plan, 'Sub2API')
  })

  await check('sub2api：code 非 0 → empty，401 → unauthorized', async () => {
    await rejectCode(
      run('t', { platform: 'sub2api', baseUrl: 'https://sub.example.com' }, {
        '/api/v1/auth/me': { status: 200, body: { code: 401, message: 'token expired' } },
      }),
      ctx.ERR_UNAUTHORIZED,
    )
    await rejectCode(
      run('t', { platform: 'sub2api', baseUrl: 'https://sub.example.com' }, {
        '/api/v1/auth/me': { status: 200, body: { code: 500, message: 'boom' } },
      }),
      ctx.ERR_EMPTY,
    )
    await rejectCode(
      run('t', { platform: 'sub2api', baseUrl: 'https://sub.example.com' }, {
        '/api/v1/auth/me': { status: 401, body: null },
      }),
      ctx.ERR_UNAUTHORIZED,
    )
  })

  await check('New API 业务信封 success=false 且提示 token → unauthorized', async () => {
    await rejectCode(
      run('k', { platform: 'newapi-token', baseUrl: 'https://api.example.com' }, {
        '/api/status': { status: 200, body: { data: {} } },
        '/api/usage/token/': { status: 200, body: { success: false, message: '无效的令牌' } },
      }),
      ctx.ERR_UNAUTHORIZED,
    )
    await rejectCode(
      run('k', { platform: 'newapi-token', baseUrl: 'https://api.example.com' }, {
        '/api/status': { status: 200, body: { data: {} } },
        '/api/usage/token/': { status: 200, body: { success: false, message: 'internal error' } },
      }),
      ctx.ERR_EMPTY,
    )
  })

  await check('401/403 → unauthorized，429 → rate_limited，500 → http', async () => {
    for (const [status, code] of [
      [401, ctx.ERR_UNAUTHORIZED],
      [403, ctx.ERR_UNAUTHORIZED],
      [429, ctx.ERR_RATE_LIMITED],
      [500, ctx.ERR_HTTP],
    ]) {
      await rejectCode(
        run('k', { platform: 'newapi-token', baseUrl: 'https://api.example.com' }, {
          '/api/status': { status: 200, body: { data: {} } },
          '/api/usage/token/': { status, body: null },
        }),
        code,
      )
    }
  })

  await check('缺 Key → no_key；缺 / 非法 baseUrl → not_configured（http 地址被拒）', async () => {
    await rejectCode(run('', { baseUrl: 'https://api.example.com' }, {}), ctx.ERR_NO_KEY)
    await rejectCode(run('k', { baseUrl: '' }, {}), ctx.ERR_NOT_CONFIGURED)
    await rejectCode(run('k', { baseUrl: 'http://api.example.com' }, {}), ctx.ERR_NOT_CONFIGURED)
    await rejectCode(run('k', { baseUrl: 'not a url' }, {}), ctx.ERR_NOT_CONFIGURED)
  })

  await check('platform 非法值回落到 newapi-account', async () => {
    const { calls } = await run(
      'acc-token',
      { platform: 'nonsense', baseUrl: 'https://api.example.com' },
      {
        '/api/status': { status: 200, body: { data: {} } },
        '/api/user/self': { status: 200, body: { success: true, data: { quota: 500000, used_quota: 0 } } },
      },
    )
    assert.ok(calls.some((c) => c.path === '/api/user/self'))
  })

  await check('/api/status 失败不影响余额（回退默认单位）', async () => {
    const { result } = await run(
      'acc-token',
      { platform: 'newapi-account', baseUrl: 'https://api.example.com' },
      {
        '/api/status': { status: 500, body: null },
        '/api/user/self': { status: 200, body: { success: true, data: { quota: 500000, used_quota: 0 } } },
      },
    )
    assert.strictEqual(result.windows[0].remaining, 1)
  })

  if (failures) {
    console.error(`\n${failures} 项失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
})()
