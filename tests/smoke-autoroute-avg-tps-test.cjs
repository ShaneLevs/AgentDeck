// 网关「最近请求」平均输出速率冒烟测试：node tests/smoke-autoroute-avg-tps-test.cjs
// 验证单条请求的 avgTps 使用「纯 Token 输出耗时」：
//   输出 token 只除以相邻 Token 增量之间的短间隔，首 Token 等待与服务端工具执行等待都不计入；
//   与用整条请求总耗时算出的平均速率明显不同。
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
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, message: 'conflict' }
        const r = nextRev()
        store.set(doc._id, { ...JSON.parse(JSON.stringify(doc)), _rev: r })
        return { ok: true, id: doc._id, rev: r }
      },
    },
    getNativeId: () => 'avg-tps-smoke',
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port
    server.close(() => resolve(port))
  })
})

const profile = 'avg-tps-smoke'
const gatewayKey = 'sk-gateway-avg-tps'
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

const post = (port, payload) => new Promise((resolve, reject) => {
  const body = Buffer.from(JSON.stringify(payload))
  const req = http.request(
    `http://127.0.0.1:${port}/v1/messages`,
    {
      method: 'POST', agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': body.length,
        authorization: `Bearer ${gatewayKey}`,
      },
    },
    (res) => {
      let data = ''
      res.on('data', (chunk) => (data += chunk))
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
      res.on('error', reject)
    },
  )
  req.on('error', reject)
  req.end(body)
})

const anthropicEvent = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

const streamWithToolWait = async (res) => {
  const delta = (text) => anthropicEvent('content_block_delta', {
    type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
  })
  res.write(anthropicEvent('message_start', {
    type: 'message_start',
    message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm1', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } },
  }))
  res.write(anthropicEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
  for (const text of ['aaaa', 'bbbb', 'cccc']) {
    res.write(delta(text))
    await sleep(100)
  }
  res.write(anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
  // 服务端工具调用：块本身流式输出参数，块结束后进入工具执行等待
  res.write(anthropicEvent('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search' } }))
  res.write(anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 1 }))
  await sleep(1200)
  res.write(anthropicEvent('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] } }))
  res.write(anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 2 }))
  res.write(anthropicEvent('content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } }))
  for (const text of ['dddd', 'eeee']) {
    res.write(delta(text))
    await sleep(100)
  }
  res.write(anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 3 }))
  res.write(anthropicEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } }))
  res.write(anthropicEvent('message_stop', { type: 'message_stop' }))
  res.end()
}

;(async () => {
  const upstream = http.createServer((req, res) => {
    req.resume()
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      await streamWithToolWait(res)
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const port = await freePort()
  configure(port, upstream.address().port)
  await autoroute.startAutoRoute()

  const response = await post(port, {
    model: 'm1', max_tokens: 64, stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  })
  ok(response.status === 200 && response.body.includes('message_stop'), '流式响应完整')
  const log = autoroute.getAutoRouteStatus().logs[0]
  ok(log && log.status === 200 && log.usage && log.usage.outputTokens === 30, '请求日志记录上游 usage')
  ok(log && log.ms >= 1100, `总耗时包含工具等待（${log && log.ms}ms）`)
  const naive = log ? (30 * 1000) / log.ms : 0
  ok(log && log.avgTps > 0, `请求日志带平均输出速率（${log && log.avgTps} tps）`)
  ok(log && log.avgTps > naive * 1.5, `平均速率排除工具等待（avgTps=${log && log.avgTps}，按总耗时仅 ${naive.toFixed(1)}）`)

  await autoroute.stopAutoRoute()
  await new Promise((resolve) => upstream.close(resolve))
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch(async (error) => {
  console.error(error)
  try { await autoroute.stopAutoRoute() } catch (e) { /* ignore */ }
  process.exit(1)
})
