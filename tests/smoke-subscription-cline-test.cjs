// Cline 订阅适配器解析单测：node tests/smoke-subscription-cline-test.cjs
//
// 不联网：用假的 ctx.requestJson / requestJsonRaw 注入响应，覆盖
//   - plan/usage-limits 的 five_hour/weekly/monthly → session/week/month 映射
//   - 404（无套餐）→ 只保留 credits 窗口
//   - 401 → unauthorized，429 → rate_limited
//   - discover 读 CLINE_DATA_DIR/settings/providers.json 并补 workos: 前缀
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

process.env.AGENTDECK_LOCALE = process.env.AGENTDECK_LOCALE || 'zh-CN'

const core = require('../public/preload/services/providers/core')

const ctx = {
  requestJson: core.requestJson,
  requestJsonRaw: core.requestJsonRaw,
  num: core.num,
  isNonEmptyString: core.isNonEmptyString,
  localTimeZone: core.localTimeZone,
  clampPercent: core.clampPercent,
  millisToIso: core.millisToIso,
  window: core.window,
  makeError: core.makeError,
  ERR_UNAUTHORIZED: core.ERR_UNAUTHORIZED,
  ERR_HTTP: core.ERR_HTTP,
  ERR_NO_KEY: core.ERR_NO_KEY,
  ERR_NO_PLAN: core.ERR_NO_PLAN,
  ERR_RATE_LIMITED: core.ERR_RATE_LIMITED,
  ERR_EMPTY: core.ERR_EMPTY,
}

// 按 URL 返回预置响应；未列出的 URL 一律 404，便于发现多余请求。
const fakeHttp = (routes) => ({
  requestJson: async (url) => {
    const route = routes[url]
    if (!route) throw ctx.makeError(ctx.ERR_HTTP, `unexpected ${url}`, { status: 404 })
    if (!(route.status >= 200 && route.status < 300)) {
      if (route.status === 401 || route.status === 403) throw ctx.makeError(ctx.ERR_UNAUTHORIZED, 'unauthorized', { status: route.status })
      throw ctx.makeError(ctx.ERR_HTTP, `HTTP ${route.status}`, { status: route.status })
    }
    return route.body
  },
  requestJsonRaw: async (url) => {
    const route = routes[url]
    const status = route ? route.status : 404
    return { status, headers: {}, body: route ? route.body : null, text: '' }
  },
})

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`)
  }
}
const json = (v) => JSON.stringify(v)

const main = async () => {
  const cline = require('../public/preload/services/providers/cline')
  ok(cline.id === 'cline' && cline.label === 'Cline' && cline.authKind === 'apiKey', '基础元信息')

  // ---- 套餐 + 余额 ----
  {
    const http = fakeHttp({
      'https://api.cline.bot/api/v1/users/me/plan/usage-limits': {
        status: 200,
        body: {
          success: true,
          data: {
            limits: [
              { type: 'five_hour', percentUsed: 12.5, resetsAt: '2026-01-01T05:00:00.000Z' },
              { type: 'weekly', percentUsed: 40 },
              { type: 'monthly', percentUsed: 75, resets_at: '2026-02-01T00:00:00.000Z' },
              { type: 'unknown_kind', percentUsed: 99 },
            ],
          },
        },
      },
      'https://api.cline.bot/api/v1/users/me': { status: 200, body: { success: true, data: { id: 'u1', email: 'a@b.c', name: 'Ann' } } },
      'https://api.cline.bot/api/v1/users/u1/balance': { status: 200, body: { success: true, data: { balance: 500000 } } },
    })
    const snap = await cline.fetchUsage('key-1', {}, { ...ctx, ...http })
    ok(snap.account.email === 'a@b.c' && snap.account.name === 'Ann', '账号信息')
    const keys = snap.windows.map((w) => w.key)
    ok(json(keys) === json(['session', 'week', 'month', 'credits']), '窗口顺序与映射', json(keys))
    ok(snap.windows[0].percent === 12.5 && snap.windows[0].resetsAt === '2026-01-01T05:00:00.000Z', 'session 百分比与重置时间')
    ok(snap.windows[1].percent === 40, 'week 百分比')
    ok(snap.windows[2].resetsAt === '2026-02-01T00:00:00.000Z', 'month 重置时间（snake_case）')
    ok(snap.windows[3].remaining === 0.5 && snap.windows[3].labelKey === 'credits', 'credits 除以 1e6', json(snap.windows[3]))
  }

  // ---- 404 无套餐：只留 credits ----
  {
    const http = fakeHttp({
      'https://api.cline.bot/api/v1/users/me': { status: 200, body: { success: true, data: { id: 'u2', email: 'x@y.z' } } },
      'https://api.cline.bot/api/v1/users/u2/balance': { status: 200, body: { success: true, data: { balance: 1234567 } } },
    })
    const snap = await cline.fetchUsage('key-2', {}, { ...ctx, ...http })
    ok(snap.windows.length === 1 && snap.windows[0].key === 'credits', '404 只保留 credits', json(snap.windows))
    ok(Math.abs(snap.windows[0].remaining - 1.234567) < 1e-9, 'credits 数值换算')
  }

  // ---- 无套餐且无余额 → 空窗口（凭证本身有效）----
  {
    const http = fakeHttp({
      'https://api.cline.bot/api/v1/users/me': { status: 200, body: { success: true, data: { id: 'u3' } } },
    })
    const snap = await cline.fetchUsage('key-3', {}, { ...ctx, ...http })
    ok(Array.isArray(snap.windows) && snap.windows.length === 0, '空账号返回空窗口', json(snap.windows))
  }

  // ---- 401 / 429 ----
  {
    const http = fakeHttp({ 'https://api.cline.bot/api/v1/users/me/plan/usage-limits': { status: 401 } })
    let code = ''
    try {
      await cline.fetchUsage('bad', {}, { ...ctx, ...http })
    } catch (e) {
      code = e.code
    }
    ok(code === ctx.ERR_UNAUTHORIZED, '401 → unauthorized', code)
  }
  {
    const http = fakeHttp({ 'https://api.cline.bot/api/v1/users/me/plan/usage-limits': { status: 429 } })
    let code = ''
    try {
      await cline.fetchUsage('bad', {}, { ...ctx, ...http })
    } catch (e) {
      code = e.code
    }
    ok(code === ctx.ERR_RATE_LIMITED, '429 → rate_limited', code)
  }

  // ---- discover ----
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-cline-'))
    fs.mkdirSync(path.join(dir, 'settings'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'settings', 'providers.json'),
      JSON.stringify({
        providers: {
          cline: {
            settings: {
              auth: {
                accessToken: 'jwt-abc',
                accountId: 'acct-1',
                metadata: { userInfo: { email: 'u@cline.bot' } },
              },
            },
          },
        },
      }),
    )
    const prev = process.env.CLINE_DATA_DIR
    process.env.CLINE_DATA_DIR = dir
    try {
      const found = cline.discover()
      ok(!!found, 'discover 命中文件')
      ok(found.credential === 'workos:jwt-abc', 'discover 补 workos: 前缀', found && found.credential)
      ok(found.extra.accountId === 'acct-1' && found.extra.email === 'u@cline.bot', 'discover 带 accountId / email')
    } finally {
      if (prev === undefined) delete process.env.CLINE_DATA_DIR
      else process.env.CLINE_DATA_DIR = prev
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  {
    const prev = process.env.CLINE_DATA_DIR
    process.env.CLINE_DATA_DIR = path.join(os.tmpdir(), 'agentdeck-cline-missing-' + Date.now())
    try {
      ok(cline.discover() === null, 'discover 文件缺失返回 null')
    } finally {
      if (prev === undefined) delete process.env.CLINE_DATA_DIR
      else process.env.CLINE_DATA_DIR = prev
    }
  }

  // ---- 有 accountId 时不再请求 /users/me ----
  {
    let meCalls = 0
    const http = fakeHttp({
      'https://api.cline.bot/api/v1/users/me/plan/usage-limits': {
        status: 200,
        body: { success: true, data: { limits: [{ type: 'weekly', percentUsed: 10 }] } },
      },
      'https://api.cline.bot/api/v1/users/acct-9/balance': { status: 200, body: { success: true, data: { balance: 0 } } },
    })
    const wrapped = {
      ...ctx,
      requestJson: async (url, headers, opts) => {
        if (url.endsWith('/users/me')) meCalls++
        return http.requestJson(url, headers, opts)
      },
      requestJsonRaw: http.requestJsonRaw,
    }
    const snap = await cline.fetchUsage('workos:jwt', { accountId: 'acct-9', email: 'z@z.z' }, wrapped)
    ok(meCalls === 0, 'extra 带 accountId 时不查 /users/me', String(meCalls))
    ok(snap.account.email === 'z@z.z', 'extra 邮箱透出')
    ok(snap.windows.some((w) => w.key === 'credits'), 'balance=0 也出 credits 窗口')
  }

  console.log(`\n通过 ${passed}，失败 ${failed}`)
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
