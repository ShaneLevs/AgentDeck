// 网关「最近请求」首字耗时冒烟测试：node tests/smoke-autoroute-first-token-test.cjs
// 验证：
//   1. 流式透传在首个输出 Token 到达时写入 firstTokenMs，并早于请求总耗时；
//   2. 跨协议转换同样记录首字耗时；
//   3. 非流式成功响应以完整响应耗时近似首字耗时；
//   4. 失败请求保持 null；
//   5. 前端单位格式自动在 ms / s / min 之间切换。
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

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
    getNativeId: () => 'first-token-smoke',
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

const profile = 'first-token-smoke'
const gatewayKey = 'sk-gateway-first-token'
const configure = (port, upstreamPort, api) => {
  store.set('agentdeck_common_providers', {
    _id: 'agentdeck_common_providers',
    _rev: nextRev(),
    data: {
      providers: [{
        name: 'mock', api, baseUrl: `http://127.0.0.1:${upstreamPort}`,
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

const post = (port, payload, during) => new Promise((resolve, reject) => {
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
      res.on('data', (chunk) => {
        data += chunk
        if (typeof during === 'function') during(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
      res.on('error', reject)
    },
  )
  req.on('error', reject)
  req.end(body)
})

const anthropicEvent = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const chatEvent = (data) => `data: ${JSON.stringify(data)}\n\n`

const streamAnthropic = async (res) => {
  res.write(anthropicEvent('message_start', {
    type: 'message_start',
    message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm1', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 7, output_tokens: 0 } },
  }))
  res.write(anthropicEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
  await sleep(160)
  res.write(anthropicEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'first' } }))
  await sleep(140)
  res.write(anthropicEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'second' } }))
  await sleep(80)
  res.write(anthropicEvent('content_block_stop', { type: 'content_block_stop', index: 0 }))
  res.write(anthropicEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }))
  res.write(anthropicEvent('message_stop', { type: 'message_stop' }))
  res.end()
}

const streamChat = async (res) => {
  res.write(chatEvent({
    id: 'chatcmpl_1', object: 'chat.completion.chunk', model: 'm1',
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  }))
  await sleep(160)
  res.write(chatEvent({
    id: 'chatcmpl_1', object: 'chat.completion.chunk', model: 'm1',
    choices: [{ index: 0, delta: { content: 'first' }, finish_reason: null }],
  }))
  await sleep(140)
  res.write(chatEvent({
    id: 'chatcmpl_1', object: 'chat.completion.chunk', model: 'm1',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 },
  }))
  res.write('data: [DONE]\n\n')
  res.end()
}

;(async () => {
  const { formatDuration } = await import(pathToFileURL(path.join(__dirname, '../src/utils/duration.js')).href)

  console.log('首字耗时单位换算')
  ok(formatDuration(0) === '0ms', '0 显示为 ms')
  ok(formatDuration(987) === '987ms', '1 秒内显示为 ms')
  ok(formatDuration(1000) === '1s', '整秒去掉多余小数')
  ok(formatDuration(1250) === '1.3s', '秒级保留一位小数')
  ok(formatDuration(59949) === '59.9s', '一分钟内显示为 s')
  ok(formatDuration(59950) === '1min', '接近一分钟时进位为 min')
  ok(formatDuration(120000) === '2min', '分钟级显示为 min')

  const upstream = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', async () => {
      if (String(req.url || '').includes('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        await streamChat(res)
        return
      }
      let payload = {}
      try { payload = JSON.parse(raw) } catch (e) { /* ignore */ }
      if (payload.stream === false) {
        await sleep(140)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'msg_1', type: 'message', role: 'assistant', model: 'm1',
          content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
          usage: { input_tokens: 7, output_tokens: 4 },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      await streamAnthropic(res)
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port
  const port = await freePort()

  console.log('流式直通 · Anthropic')
  configure(port, upstreamPort, 'anthropic-messages')
  await autoroute.startAutoRoute()
  let liveFirstTokenMs = null
  const response = await post(port, {
    model: 'm1', max_tokens: 32, stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }, () => {
    const live = autoroute.getAutoRouteStatus().logs[0]
    if (live && live.status === null && live.firstTokenMs != null) liveFirstTokenMs = live.firstTokenMs
  })
  const directLog = autoroute.getAutoRouteStatus().logs[0]
  ok(response.status === 200 && response.body.includes('message_stop'), '流式响应完整')
  ok(directLog && directLog.firstTokenMs >= 100, `直通记录首字耗时（${directLog && directLog.firstTokenMs}ms）`)
  ok(directLog && directLog.ms - directLog.firstTokenMs >= 100, `首字耗时早于总耗时（首字 ${directLog && directLog.firstTokenMs}ms / 总 ${directLog && directLog.ms}ms）`)
  ok(liveFirstTokenMs != null && liveFirstTokenMs >= 100, `进行中日志在首个 Token 到达后立即更新首字耗时（${liveFirstTokenMs}ms）`)

  console.log('跨协议转换 · Anthropic 入站 → OpenAI Chat 上游')
  await autoroute.stopAutoRoute()
  configure(port, upstreamPort, 'openai-completions')
  await autoroute.startAutoRoute()
  const converted = await post(port, {
    model: 'm1', max_tokens: 32, stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const convertedLog = autoroute.getAutoRouteStatus().logs[0]
  ok(converted.status === 200 && converted.body.includes('event: message_stop'), '转换后的流式响应完整')
  ok(convertedLog && convertedLog.firstTokenMs >= 100, `转换路径记录首字耗时（${convertedLog && convertedLog.firstTokenMs}ms）`)
  ok(convertedLog && convertedLog.ms - convertedLog.firstTokenMs >= 80, `转换路径首字耗时早于总耗时（首字 ${convertedLog && convertedLog.firstTokenMs}ms / 总 ${convertedLog && convertedLog.ms}ms）`)

  console.log('非流式与失败请求')
  await autoroute.stopAutoRoute()
  configure(port, upstreamPort, 'anthropic-messages')
  await autoroute.startAutoRoute()
  const nonStream = await post(port, {
    model: 'm1', max_tokens: 32, stream: false,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const nonStreamLog = autoroute.getAutoRouteStatus().logs[0]
  ok(nonStream.status === 200, '非流式响应成功')
  ok(nonStreamLog && nonStreamLog.firstTokenMs === nonStreamLog.ms && nonStreamLog.ms >= 100, `非流式成功以完整响应耗时作为首字耗时（${nonStreamLog && nonStreamLog.firstTokenMs}ms）`)

  const failedResponse = await post(port, {
    model: 'missing-model', max_tokens: 32, stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const failedLog = autoroute.getAutoRouteStatus().logs[0]
  ok(failedResponse.status === 404, '未启用模型返回 404')
  ok(failedLog && failedLog.firstTokenMs === null, '失败请求没有首字耗时')

  await autoroute.stopAutoRoute()
  await new Promise((resolve) => upstream.close(resolve))
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch(async (error) => {
  console.error(error)
  try { await autoroute.stopAutoRoute() } catch (e) { /* ignore */ }
  process.exit(1)
})
