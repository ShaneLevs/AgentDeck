// Alibaba Cloud 百炼 Token Plan 订阅适配器冒烟测试：
//   node tests/smoke-subscription-alibaba-test.cjs
//
// 不联网：注入假的 ctx.requestJsonRaw，覆盖团队 / 个人两种窗口、四种变体路由、
// Cookie 归一化、控制台 HTTP 200 + 业务错误码、以及 sec_token 获取失败时的兜底。
const assert = require('node:assert')

process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')
const adapter = require('../public/preload/services/providers/alibaba')

const ctx = {
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  percentOf: core.percentOf,
  millisToIso: core.millisToIso,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_EMPTY: core.ERR_EMPTY,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_NO_KEY: core.ERR_NO_KEY,
  ERR_NETWORK: core.ERR_NETWORK,
}

const COOKIE =
  'login_aliyunid_ticket=ticket-1; login_aliyunid_csrf=csrf-1; sec_token=sec-cookie; cna=anon-1'

const json = (body) => ({ status: 200, headers: {}, body, text: JSON.stringify(body) })

const teamBody = {
  success: true,
  data: {
    data: {
      ProductCode: 'sfm_tokenplanteams_dp_cn',
      planName: 'Token Plan Team',
      totalValue: 1000,
      totalSurplusValue: 400,
      cycleEndTime: '2026-01-31 23:59:59',
    },
  },
}

const personalUsage = {
  per5HourPercentage: 0.25,
  per1WeekPercentage: 0.5,
  per1MonthPercentage: 0.1,
  per5HourResetTime: '2026-01-01 01:00:00',
  per1WeekResetTime: '2026-01-05 00:00:00',
  per1MonthResetTime: '2026-02-01 00:00:00',
}

const personalSubscription = { specCode: 'pro' }
const personalQuota = { pro: { five_hour: 100, weekly: 500, monthly: 2000 } }

const apiOf = (url, body) => {
  try {
    return (
      new URLSearchParams(body || '').get('action') ||
      new URLSearchParams(body || '').get('api') ||
      new URL(String(url || '')).searchParams.get('api') ||
      ''
    )
  } catch {
    return ''
  }
}

const makeCtx = (handler) => {
  const calls = []
  return {
    calls,
    fake: {
      ...ctx,
      requestJsonRaw: async (url, headers, options = {}) => {
        calls.push({ url, headers, options })
        return handler(url, headers, options, calls)
      },
    },
  }
}

// 默认 mock：仪表盘直接给出 secToken，团队汇总、个人三个接口都正常
const defaultHandler = (url, headers, options) => {
  if (url.includes('aliyun.com') || url.includes('alibabacloud.com')) {
    if (options.method === 'GET' || !options.method) {
      if (url.endsWith('/tool/user/info.json')) return json({ secToken: 'sec-info' })
      return { status: 200, headers: {}, body: null, text: '<html>SEC_TOKEN:"sec-html"</html>' }
    }
    const action = new URLSearchParams(options.body || '').get('action')
    if (action === 'GetSubscriptionSummary') return json(teamBody)
    if (action === 'GetSeatSubscriptionSummary') {
      return json({
        data: {
          data: {
            productCode: 'sfm_tokenplanteams_dp_cn',
            subscriptionGroupList: [{ nextCycleFlushTime: '2027-02-01 00:00:00' }],
          },
        },
      })
    }
    const api = new URL(url).searchParams.get('api')
    if (api && api.endsWith('/subscription')) return json(personalSubscription)
    if (api && api.endsWith('/quota-config')) return json(personalQuota)
    if (api && api.endsWith('/usage')) return json(personalUsage)
  }
  throw new Error(`unexpected request: ${url} ${options.body || ''}`)
}

;(async () => {
  let failures = 0
  const check = async (name, fn) => {
    try {
      await fn()
      console.log(`✓ ${name}`)
    } catch (e) {
      failures += 1
      console.error(`✗ ${name}\n  ${e.stack || e.message}`)
    }
  }

  await check('登记信息与变体选项', async () => {
    assert.strictEqual(adapter.id, 'alibaba')
    assert.strictEqual(adapter.authKind, 'cookie')
    const field = adapter.extraFields.find((f) => f.key === 'variant')
    assert.ok(field && field.type === 'select')
    assert.deepStrictEqual(field.options.map((o) => o.value), ['cn', 'intl', 'cn-personal', 'intl-personal'])
    assert.ok(adapter.loginUrlFor({ variant: 'intl-personal' }).includes('modelstudio.console.alibabacloud.com'))
    assert.ok(adapter.loginUrlFor({ variant: 'cn-personal' }).includes('/token-plan/personal'))
    assert.ok(adapter.loginUrlFor({}).includes('bailian.console.aliyun.com'))
  })

  await check('Cookie 归一化：接受完整头，拒绝只有网址/查询串', async () => {
    assert.strictEqual(adapter.normalizeCookie(`Cookie: ${COOKIE}`), COOKIE)
    assert.strictEqual(adapter.normalizeCookie(`"${COOKIE}"`), COOKIE)
    assert.strictEqual(adapter.normalizeCookie('https://bailian.console.aliyun.com/?spm=abc'), '')
    assert.strictEqual(adapter.normalizeCookie(''), '')
  })

  await check('sec_token 从 HTML 提取（三种写法）', async () => {
    assert.strictEqual(adapter.secTokenFromHtml('{"secToken":"a"}'), 'a')
    assert.strictEqual(adapter.secTokenFromHtml('{"sec_token":"b"}'), 'b')
    assert.strictEqual(adapter.secTokenFromHtml('window.ALIYUN_CONSOLE_CONFIG={SEC_TOKEN:"c"}'), 'c')
    assert.strictEqual(adapter.secTokenFromHtml('<html></html>'), '')
  })

  await check('团队版：总量 / 剩余 / 本月重置', async () => {
    const { fake } = makeCtx(defaultHandler)
    const result = await adapter.fetchUsage(COOKIE, { variant: 'cn' }, fake)
    assert.strictEqual(result.plan, 'Token Plan Team')
    assert.strictEqual(result.windows.length, 1)
    const w = result.windows[0]
    assert.strictEqual(w.key, 'month')
    assert.strictEqual(w.used, 600)
    assert.strictEqual(w.limit, 1000)
    assert.strictEqual(w.remaining, 400)
    assert.strictEqual(w.percent, 60)
    assert.strictEqual(w.remainingPercent, 40)
    assert.strictEqual(w.resetsAt, new Date('2026-01-31T23:59:59+08:00').toISOString())
  })

  await check('团队版：没有账户重置时间时回退到座位组（全部一致才采用）', async () => {
    const noReset = JSON.parse(JSON.stringify(teamBody))
    delete noReset.data.data.cycleEndTime
    const { fake, calls } = makeCtx((url, headers, options) => {
      if (options.method === 'GET') return defaultHandler(url, headers, options)
      const action = new URLSearchParams(options.body).get('action')
      if (action === 'GetSubscriptionSummary') return json(noReset)
      return defaultHandler(url, headers, options)
    })
    const result = await adapter.fetchUsage(COOKIE, { variant: 'cn' }, fake)
    assert.strictEqual(result.windows[0].resetsAt, new Date('2027-02-01T00:00:00+08:00').toISOString())
    assert.ok(calls.some((c) => apiOf(c.url, c.options.body) === 'GetSeatSubscriptionSummary'))
  })

  await check('个人版：5 小时 / 每周 / 月度窗口与套餐名', async () => {
    const { fake, calls } = makeCtx(defaultHandler)
    const result = await adapter.fetchUsage(COOKIE, { variant: 'cn-personal' }, fake)
    assert.strictEqual(result.plan, 'Pro')
    assert.deepStrictEqual(result.windows.map((w) => w.key), ['session', 'week', 'month'])
    assert.strictEqual(result.windows[0].percent, 25)
    assert.strictEqual(result.windows[0].remainingPercent, 75)
    assert.strictEqual(result.windows[0].limit, 100)
    assert.strictEqual(result.windows[0].used, 25)
    assert.strictEqual(result.windows[1].percent, 50)
    assert.strictEqual(result.windows[2].percent, 10)
    // 个人版走 bailian-cs 主机，不是仪表盘主机
    const apiCalls = calls.filter((c) => c.url.includes('/data/api.json?'))
    assert.ok(apiCalls.length >= 3)
    assert.ok(apiCalls.every((c) => c.url.startsWith('https://bailian-cs.console.aliyun.com/')))
  })

  await check('国际版个人走新加坡主机', async () => {
    const { fake, calls } = makeCtx(defaultHandler)
    await adapter.fetchUsage(COOKIE, { variant: 'intl-personal' }, fake)
    const apiCalls = calls.filter((c) => c.url.includes('/data/api.json?'))
    assert.ok(apiCalls.length >= 3)
    assert.ok(apiCalls.every((c) => c.url.startsWith('https://bailian-singapore-cs.alibabacloud.com/')))
  })

  await check('未知变体回退 cn；缺 Cookie → unauthorized', async () => {
    const { fake, calls } = makeCtx(defaultHandler)
    await adapter.fetchUsage(COOKIE, { variant: 'nope' }, fake)
    assert.ok(calls.some((c) => c.url.includes('bailian.console.aliyun.com/data/api.json')))
    await assert.rejects(
      () => adapter.fetchUsage('   ', {}, ctx),
      (e) => e.code === ctx.ERR_UNAUTHORIZED,
    )
  })

  await check('sec_token 仪表盘失败时从 /tool/user/info.json 取', async () => {
    const { fake, calls } = makeCtx((url, headers, options) => {
      if ((!options.method || options.method === 'GET') && !url.endsWith('/tool/user/info.json')) {
        return { status: 500, headers: {}, body: null, text: 'boom' }
      }
      return defaultHandler(url, headers, options)
    })
    await adapter.fetchUsage(COOKIE, { variant: 'cn' }, fake)
    const summary = calls.find((c) => apiOf(c.url, c.options.body) === 'GetSubscriptionSummary')
    assert.ok(summary)
    assert.ok(String(summary.options.body).includes('sec_token=sec-info'))
  })

  await check('恒等字段：plan_credit / 团队 summary 的结构容错', async () => {
    const payload = JSON.parse(JSON.stringify(teamBody))
    payload.data.data = { totalCount: 0 }
    const summary = adapter.parseTeamSummary(payload, ctx)
    assert.strictEqual(summary.subscriptions, 0)
    assert.strictEqual(summary.total, null)
    assert.strictEqual(summary.used, null)
    assert.strictEqual(adapter.expandEmbeddedJson({ a: '{"b":1}' }).a.b, 1)
  })

  await check('控制台业务错误：401/403 → unauthorized，429 → rate_limited，登录 HTML → unauthorized', async () => {
    for (const statusCode of [401, 403]) {
      assert.throws(
        () => adapter.parseConsoleBody(JSON.stringify({ successResponse: false, statusCode }), ctx),
        (e) => e.code === ctx.ERR_UNAUTHORIZED,
      )
    }
    assert.throws(
      () => adapter.parseConsoleBody(JSON.stringify({ statusCode: 429 }), ctx),
      (e) => e.code === ctx.ERR_RATE_LIMITED,
    )
    assert.throws(
      () => adapter.parseConsoleBody('<html><title>login</title></html>', ctx),
      (e) => e.code === ctx.ERR_UNAUTHORIZED,
    )
    assert.throws(
      () => adapter.parseConsoleBody('', ctx),
      (e) => e.code === ctx.ERR_EMPTY,
    )
    assert.throws(
      () => adapter.parseConsoleBody(JSON.stringify({ successResponse: false, code: 'Forbidden' }), ctx),
      (e) => e.code === ctx.ERR_UNAUTHORIZED,
    )
    assert.throws(
      () => adapter.parseConsoleBody(JSON.stringify({ successResponse: false, code: 'InternalError' }), ctx),
      (e) => e.code === ctx.ERR_EMPTY,
    )
  })

  await check('HTTP 非 2xx 按状态码分类', async () => {
    for (const status of [401, 403]) {
      const { fake } = makeCtx((url, headers, options) => {
        if (options.method === 'GET') return defaultHandler(url, headers, options)
        return { status, headers: {}, body: null, text: '' }
      })
      await assert.rejects(
        () => adapter.fetchUsage(COOKIE, { variant: 'cn' }, fake),
        (e) => e.code === ctx.ERR_UNAUTHORIZED,
      )
    }
    const { fake } = makeCtx((url, headers, options) => {
      if (options.method === 'GET') return defaultHandler(url, headers, options)
      return { status: 429, headers: {}, body: null, text: '' }
    })
    await assert.rejects(
      () => adapter.fetchUsage(COOKIE, { variant: 'cn' }, fake),
      (e) => e.code === ctx.ERR_RATE_LIMITED,
    )
  })

  await check('个人版：200 + 空窗口会重试，最终仍空 → empty', async () => {
    let usageCalls = 0
    const { fake } = makeCtx((url, headers, options) => {
      if (options.method === 'GET') return defaultHandler(url, headers, options)
      const api = new URL(url).searchParams.get('api')
      if (api && api.endsWith('/usage')) {
        usageCalls += 1
        return json({ success: true })
      }
      return defaultHandler(url, headers, options)
    })
    await assert.rejects(
      () => adapter.fetchUsage(COOKIE, { variant: 'cn-personal' }, fake),
      (e) => e.code === ctx.ERR_EMPTY,
    )
    assert.strictEqual(usageCalls, 3)
  })

  if (failures) {
    console.error(`\n${failures} 项失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
})()
