// 网关「最近请求」来源标签冒烟测试：node tests/smoke-autoroute-client-ua-test.cjs（仓库根目录运行）
// 回归背景：认不出的 User-Agent 以前一律按 "/" 截断（以为是版本号），
// `ShaneLevs/GoodJob` 被截成 `ShaneLevs`。产品名自带斜杠时必须整段保留，
// 只有斜杠后确实是版本号（`Mozilla/5.0`、`curl/8.7`）才去掉。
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
    getNativeId: () => 'client-ua-smoke',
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

// 上游桩：直连 Anthropic Messages，非流式返回固定内容
const startUpstream = () =>
  new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch (e) { /* ignore */ }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_1', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })

const profile = 'client-ua-smoke'
const gatewayKey = 'sk-client-ua-smoke'
const configure = (port, upstreamPort) => {
  store.set('agentdeck_common_providers', {
    _id: 'agentdeck_common_providers',
    _rev: nextRev(),
    data: {
      providers: [{
        name: 'mock', api: 'anthropic-messages', baseUrl: `http://127.0.0.1:${upstreamPort}`,
        apiKey: 'sk-upstream', authHeader: true, headers: {},
        models: [{ id: 'm1', maxTokens: 1024 }],
      }],
    },
  })
  store.set(`agentdeck_autoroute_config_${profile}_utools`, {
    _id: `agentdeck_autoroute_config_${profile}_utools`,
    _rev: nextRev(),
    data: {
      enabled: true, port, key: gatewayKey, mode: 'direct', mappingSeeded: true,
      selection: [{ provider: 'mock', modelId: 'm1' }], mappings: [],
    },
  })
}

const post = (port, userAgent) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({
      model: 'm1', max_tokens: 16, stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    }))
    const req = http.request(
      `http://127.0.0.1:${port}/v1/messages`,
      {
        method: 'POST', agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': data.length,
          authorization: `Bearer ${gatewayKey}`,
          'user-agent': userAgent,
        },
      },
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

const waitClient = async () => {
  for (let i = 0; i < 50; i++) {
    const log = autoroute.getAutoRouteStatus().logs[0]
    if (log && log.status !== null && log.status !== undefined) return log.client || ''
    await sleep(20)
  }
  return null
}

;(async () => {
  const upstream = await startUpstream()
  const port = await freePort()
  configure(port, upstream.address().port)
  await autoroute.startAutoRoute()

  console.log('来源标签')
  const cases = [
    // 产品名自带斜杠：整段保留（本次回归点）
    ['ShaneLevs/GoodJob', 'ShaneLevs/GoodJob'],
    // 斜杠后是版本号：去掉版本
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'Mozilla'],
    ['curl/8.7.1', 'curl'],
    ['GoodJob/v1.2.0', 'GoodJob'],
    // 已接入 Agent：折叠成统一展示名
    ['claude-cli/1.0.0 (external, cli)', 'Claude Code'],
    ['pi', 'Pi Agent'],
    ['pi/0.12.3', 'Pi Agent'],
    ['codex_cli_rs/0.50.0', 'Codex'],
    // 没有 UA：不展示来源
    ['', ''],
  ]
  for (const [ua, expected] of cases) {
    const response = await post(port, ua)
    ok(response.status === 200, `请求成功（UA: ${ua || '空'}）`, `status=${response.status}`)
    const client = await waitClient()
    ok(client === expected, `来源标签应为「${expected}」`, `实际「${client}」`)
  }

  await autoroute.stopAutoRoute()
  await new Promise((resolve) => upstream.close(resolve))
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch(async (error) => {
  console.error(error)
  try { await autoroute.stopAutoRoute() } catch (e) { /* ignore */ }
  process.exit(1)
})
