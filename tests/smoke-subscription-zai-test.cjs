// zai / zai-team 订阅适配器的离线解析测试：node tests/smoke-subscription-zai-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，断言从 quota 信封解析出的窗口 key / 百分比 /
// 业务码分类（200+code 401 → unauthorized，code 500 → 无窗口但成功）。
const assert = require('node:assert')

const core = require('../public/preload/services/providers/core')
const zai = require('../public/preload/services/providers/zai')
const zaiTeam = require('../public/preload/services/providers/zai-team')

const ctxFor = (handler) => ({
  requestJsonRaw: async (url, headers, options) => handler(url, headers, options),
  num: core.num,
  millisToIso: core.millisToIso,
  percentOf: core.percentOf,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_EMPTY: core.ERR_EMPTY,
  ERR_NO_KEY: core.ERR_NO_KEY,
})

const quotaBody = {
  code: 200,
  data: {
    planName: 'GLM Coding Plan Pro',
    limits: [
      { type: 'TOKENS_LIMIT', unit: 6, number: 1, usage: 1000, remaining: 400, currentValue: 600, nextResetTime: 1767225600000 },
      { type: 'TOKENS_LIMIT', unit: 3, number: 5, usage: 500, remaining: 125, currentValue: 375, nextResetTime: 1767225600000 },
      { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 100, remaining: 40, currentValue: 60 },
    ],
  },
}

const results = []
const check = (name, fn) => {
  try {
    return Promise.resolve(fn()).then(() => results.push(['PASS', name]))
      .catch((e) => results.push(['FAIL', name + ' — ' + e.message]))
  } catch (e) {
    results.push(['FAIL', name + ' — ' + e.message])
  }
}

const run = async () => {
  await check('zai：TOKENS_LIMIT 按最短/最长映射 session / week，TIME_LIMIT 映射 mcp 月额度', async () => {
    const ctx = ctxFor(() => ({ status: 200, headers: {}, body: quotaBody, text: JSON.stringify(quotaBody) }))
    const snap = await zai.fetchUsage('sk-test', { region: 'global' }, ctx)
    assert.strictEqual(snap.plan, 'GLM Coding Plan Pro')
    const byKey = Object.fromEntries(snap.windows.map((w) => [w.key, w]))
    assert.strictEqual(byKey.session.percent, 75) // 375/500
    assert.strictEqual(byKey.week.percent, 60) // 600/1000
    assert.strictEqual(byKey.month.labelKey, 'mcp')
    assert.strictEqual(byKey.month.percent, 60) // 60/100
    assert.strictEqual(byKey.session.resetsAt, new Date(1767225600000).toISOString())
  })

  await check('zai：余额按 region 定币种，并入 credits 窗口', async () => {
    const ctx = ctxFor((url) => {
      if (url.includes('/biz/account/')) {
        const body = { code: 200, data: { availableBalance: '12.5000' } }
        return { status: 200, headers: {}, body, text: JSON.stringify(body) }
      }
      return { status: 200, headers: {}, body: quotaBody, text: JSON.stringify(quotaBody) }
    })
    const snap = await zai.fetchUsage('sk-test', { region: 'bigmodel-cn' }, ctx)
    const credits = snap.windows.find((w) => w.key === 'credits')
    assert.ok(credits, 'credits window present')
    assert.strictEqual(credits.remaining, 12.5)
    assert.strictEqual(credits.currency, 'CNY')
  })

  await check('zai：HTTP200 + body.code 401 → unauthorized', async () => {
    const body = { code: 401, message: 'token expired or incorrect' }
    const ctx = ctxFor(() => ({ status: 200, headers: {}, body, text: JSON.stringify(body) }))
    await assert.rejects(() => zai.fetchUsage('sk-bad', {}, ctx), (e) => e.code === core.ERR_UNAUTHORIZED)
  })

  await check('zai：HTTP200 + body.code 500 → 成功但无窗口', async () => {
    const body = { code: 500, message: 'no subscription' }
    const ctx = ctxFor((url) => {
      // 余额接口也回 500 → 余额窗口缺席
      return { status: 200, headers: {}, body, text: JSON.stringify(body) }
    })
    const snap = await zai.fetchUsage('sk-noplan', {}, ctx)
    assert.deepStrictEqual(snap.windows, [])
    assert.strictEqual(snap.status, 'unavailable')
  })

  await check('zai：HTTP 401 → unauthorized', async () => {
    const ctx = ctxFor(() => ({ status: 401, headers: {}, body: null, text: '' }))
    await assert.rejects(() => zai.fetchUsage('sk-bad', {}, ctx), (e) => e.code === core.ERR_UNAUTHORIZED)
  })

  await check('zai：空凭证 → no_key', async () => {
    const ctx = ctxFor(() => {
      throw new Error('should not call network')
    })
    await assert.rejects(() => zai.fetchUsage('  ', {}, ctx), (e) => e.code === core.ERR_NO_KEY)
  })

  await check('zai-team：带 organization / project 头解析同一信封，key 为 session / week / month', async () => {
    let seenHeaders = null
    let seenUrl = ''
    const ctx = ctxFor((url, headers) => {
      seenUrl = url
      seenHeaders = headers
      return { status: 200, headers: {}, body: quotaBody, text: JSON.stringify(quotaBody) }
    })
    const snap = await zaiTeam.fetchUsage('sk-team', { organizationId: 'org-1', projectId: 'proj-1' }, ctx)
    assert.ok(seenUrl.startsWith('https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2'), seenUrl)
    assert.strictEqual(seenHeaders['bigmodel-organization'], 'org-1')
    assert.strictEqual(seenHeaders['bigmodel-project'], 'proj-1')
    assert.strictEqual(seenHeaders.Authorization, 'Bearer sk-team')
    const keys = snap.windows.map((w) => w.key)
    assert.deepStrictEqual(keys, ['session', 'week', 'month'])
  })

  await check('zai-team：缺 org / project → no_key', async () => {
    const ctx = ctxFor(() => {
      throw new Error('should not call network')
    })
    await assert.rejects(() => zaiTeam.fetchUsage('sk-team', { organizationId: 'org-1' }, ctx), (e) => e.code === core.ERR_NO_KEY)
    await assert.rejects(() => zaiTeam.fetchUsage('sk-team', { projectId: 'p' }, ctx), (e) => e.code === core.ERR_NO_KEY)
  })

  let failed = 0
  for (const [status, name] of results) {
    if (status === 'FAIL') failed++
    console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`)
  }
  console.log(`\n${results.length - failed}/${results.length} 通过`)
  process.exit(failed ? 1 : 0)
}

run()
