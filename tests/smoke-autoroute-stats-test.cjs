// 网关分层统计冒烟测试：node tests/smoke-autoroute-stats-test.cjs（仓库根目录运行）
// 验证：
//   1. 旧版历史档（只有每日总量）仍能读出汇总与明细占位；
//   2. 新请求按 日期 → 来源 → 模型 落库，计数 / token 与顶层总量一致；
//   3. 旧机器档作为种子读取后写入新档时保留旧数据，且不误用旧档 _rev。
const http = require('node:http')
const net = require('node:net')

const store = new Map()
let rev = 0
const nextRev = () => `${++rev}-fake`

global.window = {
  utools: {
    db: {
      get: (id) => {
        const d = store.get(String(id))
        return d ? JSON.parse(JSON.stringify(d)) : null
      },
      put: (doc) => {
        if (!doc || !doc._id) return { error: true, message: 'bad doc' }
        const cur = store.get(doc._id)
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, name: 'conflict', message: 'conflict' }
        const r = nextRev()
        store.set(doc._id, { ...JSON.parse(JSON.stringify(doc)), _rev: r })
        return { ok: true, id: doc._id, rev: r }
      },
    },
    getNativeId: () => 'stats-smoke',
    getPath: () => require('node:os').homedir(),
  },
}

const autoroute = require('../public/preload/services/autoroute')

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })

const startUpstream = () =>
  new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch (e) { /* ignore */ }
        const m1 = body.model === 'm1'
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: m1 ? 5 : 7, output_tokens: m1 ? 3 : 4 },
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })

const profile = 'stats-smoke'
const gatewayKey = 'sk-stats-smoke'
const legacyDocId = `agentdeck_autoroute_usage_${profile}`
const ownDocId = `agentdeck_autoroute_usage_${profile}_utools`

const configure = (port, upstreamPort) => {
  store.set('agentdeck_common_providers', {
    _id: 'agentdeck_common_providers',
    _rev: nextRev(),
    data: {
      providers: [{
        name: 'mock', api: 'anthropic-messages', baseUrl: `http://127.0.0.1:${upstreamPort}`,
        apiKey: 'sk-upstream', authHeader: true, headers: {},
        models: [{ id: 'm1', maxTokens: 1024 }, { id: 'm2', maxTokens: 1024 }],
      }],
    },
  })
  store.set(`agentdeck_autoroute_config_${profile}_utools`, {
    _id: `agentdeck_autoroute_config_${profile}_utools`,
    _rev: nextRev(),
    data: {
      enabled: true, port, key: gatewayKey, mode: 'direct', mappingSeeded: true,
      selection: [{ provider: 'mock', modelId: 'm1' }, { provider: 'mock', modelId: 'm2' }], mappings: [],
    },
  })
}

const post = (port, model, userAgent) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({
      model, max_tokens: 16, stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    }))
    const headers = {
      'content-type': 'application/json',
      'content-length': data.length,
      authorization: `Bearer ${gatewayKey}`,
    }
    if (userAgent) headers['user-agent'] = userAgent
    const req = http.request(
      `http://127.0.0.1:${port}/v1/messages`,
      { method: 'POST', agent: false, headers },
      (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body }))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(data)
  })

const pad2 = (n) => String(n).padStart(2, '0')
const todayKey = () => {
  const d = new Date()
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

;(async () => {
  // 旧机器档：只有顶层每日计数，没有 sources 明细
  store.set(legacyDocId, {
    _id: legacyDocId,
    _rev: nextRev(),
    days: {
      '2025-01-02': { requests: 3, successes: 2, promptTokens: 90, cachedTokens: 10, outputTokens: 30 },
    },
    updatedAt: 1735776000000,
  })

  const upstream = await startUpstream()
  const port = await freePort()
  configure(port, upstream.address().port)

  console.log('旧版数据兼容')
  const before = autoroute.getAutoRouteStatus()
  ok(before.history.total.requests === 3 && before.history.total.outputTokens === 30, '旧档汇总统计保留')
  ok(before.history.since === '2025-01-02', '旧档起始日期保留')
  const legacyDetail = autoroute.getAutoRouteStatsDetail()
  ok(legacyDetail.days['2025-01-02'] && legacyDetail.days['2025-01-02'].requests === 3, '旧档日期详情保留')
  ok(Object.keys(legacyDetail.days['2025-01-02'].sources || {}).length === 0, '旧档明细为空但不报错')

  console.log('新请求分层落库')
  await autoroute.startAutoRoute()
  const claude = 'claude-cli/1.0.0 (external, cli)'
  const codex = 'codex_cli_rs/0.50.0'
  ok((await post(port, 'm1', claude)).status === 200, 'Claude m1 第 1 次')
  ok((await post(port, 'm1', claude)).status === 200, 'Claude m1 第 2 次')
  ok((await post(port, 'm2', claude)).status === 200, 'Claude m2')
  ok((await post(port, 'm1', codex)).status === 200, 'Codex m1')
  await sleep(30)

  const detail = autoroute.getAutoRouteStatsDetail()
  const today = detail.days[todayKey()]
  ok(!!today, '今天出现在分层详情中')
  ok(today.requests === 4 && today.successes === 4, '今日总量正确')
  ok(today.promptTokens === 22 && today.outputTokens === 13, '今日 token 总量正确')
  const claudeDay = today.sources['Claude Code']
  const codexDay = today.sources.Codex
  ok(claudeDay && claudeDay.requests === 3, 'Claude Code 来源聚合正确')
  ok(claudeDay.models.m1 && claudeDay.models.m1.requests === 2, 'Claude Code / m1 正确')
  ok(claudeDay.models.m2 && claudeDay.models.m2.requests === 1, 'Claude Code / m2 正确')
  ok(claudeDay.models.m1.promptTokens === 10 && claudeDay.models.m1.outputTokens === 6, 'm1 token 汇总正确')
  ok(codexDay && codexDay.requests === 1 && codexDay.models.m1.requests === 1, 'Codex / m1 正确')
  ok(today.sources['Claude Code'].models.m2.promptTokens === 7 && today.sources['Claude Code'].models.m2.outputTokens === 4, 'm2 token 汇总正确')

  const nested = Object.values(today.sources).reduce((acc, s) => acc + s.requests, 0)
  const nestedByModel = Object.values(today.sources).reduce(
    (acc, s) => acc + Object.values(s.models).reduce((sum, m) => sum + m.requests, 0), 0
  )
  ok(nested === today.requests && nestedByModel === today.requests, '来源 / 模型明细与当日总量一致')

  const after = autoroute.getAutoRouteStatus()
  ok(after.history.today.requests === 4 && after.history.total.requests === 7, '汇总统计按旧档 + 新请求累计')
  ok(!after.history.today.sources, '状态轮询的汇总不携带分层明细')

  console.log('新旧档写入')
  const saved = store.get(ownDocId)
  ok(!!saved, '新档已写入本运行形态文档')
  ok(saved.days['2025-01-02'] && saved.days['2025-01-02'].requests === 3, '写入后旧日期总量未被覆盖')
  ok(!!saved.days[todayKey()].sources['Claude Code'].models.m1, '写入后分层数据已持久化')
  ok(store.get(legacyDocId).days['2025-01-02'].requests === 3, '旧机器档保持原样')

  await autoroute.stopAutoRoute()
  await new Promise((resolve) => upstream.close(resolve))
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch(async (error) => {
  console.error(error)
  try { await autoroute.stopAutoRoute() } catch (e) { /* ignore */ }
  process.exit(1)
})
