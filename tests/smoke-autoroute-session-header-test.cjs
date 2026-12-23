// 网关会话亲和头冒烟测试：node tests/smoke-autoroute-session-header-test.cjs（仓库根目录运行）
// Command Code Provider API 要求每段对话带 session ID；网关负责透传 agent 自带的 session 头，
// 客户端没带时先尊重供应商自定义头，再对 Command Code 端点按对话内容生成稳定的兜底 UUID。
const assert = require('node:assert')
const http = require('node:http')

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
    getNativeId: () => 'session-header-smoke',
    getPath: () => require('node:os').homedir(),
  },
}

const autoroute = require('../public/preload/services/autoroute')
const canonical = require('../public/preload/services/autoroute-convert/canonical')

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`) }
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const startUpstream = () =>
  new Promise((resolve) => {
    const seen = []
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch (e) { /* ignore */ }
        seen.push({ path: req.url, headers: req.headers, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, seen }))
  })

const profile = 'session-header-smoke'
const gatewayKey = 'sk-session-header-smoke'
const configure = (port, providers) => {
  store.set('agentdeck_common_providers', {
    _id: 'agentdeck_common_providers',
    _rev: nextRev(),
    data: { providers },
  })
  store.set(`agentdeck_autoroute_config_${profile}_utools`, {
    _id: `agentdeck_autoroute_config_${profile}_utools`,
    _rev: nextRev(),
    data: {
      enabled: true, port, key: gatewayKey, mode: 'direct', mappingSeeded: true,
      selection: [{ provider: providers[0].name, modelId: 'm1' }], mappings: [],
    },
  })
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = require('node:net').createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })

const post = (port, payload, headers = {}) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload))
    const req = http.request(
      `http://127.0.0.1:${port}/v1/chat/completions`,
      {
        method: 'POST', agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': data.length,
          authorization: `Bearer ${gatewayKey}`,
          ...headers,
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

const chatPayload = (firstUser, extra = []) => ({
  model: 'm1',
  stream: false,
  messages: [
    { role: 'system', content: 'you are helpful' },
    { role: 'user', content: firstUser },
    ...extra,
  ],
})

;(async () => {
  console.log('纯函数：会话头透传与兜底')
  {
    const provider = {
      name: 'cmd', api: 'openai-completions', baseUrl: 'https://api.commandcode.ai/provider/v1',
      apiKey: 'sk', authHeader: true, headers: { 'CommandCode-Session-Id': 'static-fallback' },
    }
    const body = { model: 'm1', messages: [{ role: 'system', content: 'you are helpful' }, { role: 'user', content: 'hi' }] }

    const picked = canonical.buildUpstreamHeaders(provider, { 'X-Session-Id': 'agent-thread-1' }, body)
    ok(picked['x-session-id'] === 'agent-thread-1', '客户端 X-Session-Id 透传（大小写不敏感）', picked['x-session-id'])
    ok(picked['commandcode-session-id'] === undefined, '客户端带 session 头时移除供应商固定 session 头', picked['commandcode-session-id'])

    const fallback = canonical.buildUpstreamHeaders(provider, {}, body)
    ok(fallback['commandcode-session-id'] === 'static-fallback', '客户端没带时保留供应商自定义 session 头兜底', fallback['commandcode-session-id'])

    const auto = canonical.buildUpstreamHeaders({ ...provider, headers: {} }, {}, body)
    ok(UUID_RE.test(auto['commandcode-session-id'] || ''), '客户端没带且未配置时自动生成 UUID', auto['commandcode-session-id'])
    const autoResponses = canonical.buildUpstreamHeaders({ ...provider, headers: {} }, {}, {
      model: 'm1', instructions: 'you are helpful', input: 'hi',
    })
    ok(autoResponses['commandcode-session-id'] === auto['commandcode-session-id'], '同一对话的 Chat / Responses 形态生成同一 ID', autoResponses['commandcode-session-id'])

    const otherProvider = { ...provider, baseUrl: 'https://api.example.com/v1', headers: {} }
    const other = canonical.buildUpstreamHeaders(otherProvider, {}, body)
    ok(other['commandcode-session-id'] === undefined, '非 Command Code 上游不注入兜底头', other['commandcode-session-id'])

    const passthrough = canonical.buildUpstreamHeaders(
      { ...otherProvider, headers: { 'X-Added': 'from-provider', 'X-Client-Wins': 'from-provider' } },
      {
        authorization: 'Bearer gateway-key',
        'x-api-key': 'gateway-key',
        host: '127.0.0.1:17877',
        'content-length': '999',
        'x-cmd-zdr': '1',
        'x-trace-id': 'trace-1',
        'x-client-wins': 'from-client',
        'user-agent': 'agent/1',
      },
      body,
      { id: 'm1', extraHeaders: { 'X-Model': 'from-model', 'X-Added': 'model-wins-provider' } },
    )
    ok(passthrough['x-cmd-zdr'] === '1', '普通自定义头全量透传（x-cmd-zdr）', passthrough['x-cmd-zdr'])
    ok(passthrough['x-trace-id'] === 'trace-1', '普通自定义头全量透传（trace 头）', passthrough['x-trace-id'])
    ok(passthrough['x-added'] === 'model-wins-provider', '模型级 extraHeaders 补充并覆盖供应商级同名头', passthrough['x-added'])
    ok(passthrough['x-model'] === 'from-model', '模型级 extraHeaders 透传', passthrough['x-model'])
    ok(passthrough['x-client-wins'] === 'from-client', '客户端已有的头不被 provider.headers / extraHeaders 覆盖（增加而不是覆盖）', passthrough['x-client-wins'])
    ok(passthrough.authorization === 'Bearer sk', '入站网关鉴权头被供应商凭据替换', passthrough.authorization)
    ok(passthrough['x-api-key'] === undefined, '入站 x-api-key 不泄漏到非 Anthropic 上游', passthrough['x-api-key'])
    ok(passthrough.host === undefined && passthrough['content-length'] === undefined, 'host / content-length 由网关重算', `${passthrough.host}/${passthrough['content-length']}`)
    ok(passthrough['user-agent'] === 'agent/1', 'UA 默认原样透传', passthrough['user-agent'])
    const noUa = canonical.buildUpstreamHeaders({ ...otherProvider, passUserAgent: false }, { 'user-agent': 'agent/1' }, body)
    ok(noUa['user-agent'] === undefined, 'passUserAgent=false 可显式关闭 UA 透传', noUa['user-agent'])
  }

  const { server: upstream, seen } = await startUpstream()
  const upstreamPort = upstream.address().port
  const port = await freePort()
  const commandProvider = (headers) => ({
    name: 'cmd', api: 'openai-completions', baseUrl: `http://127.0.0.1:${upstreamPort}/provider/v1`,
    apiKey: 'sk-upstream', authHeader: true, headers,
    models: [{ id: 'm1', maxTokens: 1024, extraHeaders: { 'X-Model-Header': 'model-added' } }],
  })
  configure(port, [commandProvider({
    'CommandCode-Session-Id': 'static-fallback',
    'X-Added': 'provider-added',
    'X-Client-Wins': 'provider',
  })])
  await autoroute.startAutoRoute()

  try {
    console.log('网关：透传 priority')

    const before = seen.length
    let response = await post(port, {
      ...chatPayload('hello'),
      temperature: 0.2,
      prompt_cache_key: 'cache-1',
      metadata: { trace: 't1' },
      custom_extension: { keep: true },
    }, {
      'x-session-id': 'agent-thread-1',
      'x-cmd-zdr': '1',
      'x-custom-trace': 'trace-1',
      'x-client-wins': 'from-agent',
    })
    ok(response.status === 200, '带会话头的请求成功', `status=${response.status}`)
    let last = seen[seen.length - 1]
    ok(last.headers['x-session-id'] === 'agent-thread-1', '网关把 x-session-id 透传给上游', last.headers['x-session-id'])
    ok(last.headers['commandcode-session-id'] === undefined, '透传时上游不再收到固定的 CommandCode-Session-Id', last.headers['commandcode-session-id'])
    ok(last.headers['x-cmd-zdr'] === '1', '网关透传 x-cmd-zdr', last.headers['x-cmd-zdr'])
    ok(last.headers['x-custom-trace'] === 'trace-1', '网关透传任意客户端自定义头', last.headers['x-custom-trace'])
    ok(last.headers['x-client-wins'] === 'from-agent', '客户端原头优先于 provider.headers 自定义头', last.headers['x-client-wins'])
    ok(last.headers['x-added'] === 'provider-added', 'provider.headers 补充客户端没带的头', last.headers['x-added'])
    ok(last.headers['x-model-header'] === 'model-added', '模型级 extraHeaders 补充客户端没带的头', last.headers['x-model-header'])
    ok(last.headers.authorization === 'Bearer sk-upstream', '上游鉴权使用供应商 key 而不是网关 key', last.headers.authorization)
    ok(last.headers.host.startsWith('127.0.0.1:'), 'host 由网关重算且不携带入站 host', last.headers.host)
    ok(last.body.temperature === 0.2 && last.body.prompt_cache_key === 'cache-1' && last.body.metadata?.trace === 't1' && last.body.custom_extension?.keep === true, '原始请求体字段原样透传', JSON.stringify(last.body))
    ok(seen.length === before + 1, '请求确实到达上游')

    console.log('网关：供应商自定义头兜底')
    response = await post(port, chatPayload('hello'))
    last = seen[seen.length - 1]
    ok(response.status === 200, '无会话头的请求成功', `status=${response.status}`)
    ok(last.headers['commandcode-session-id'] === 'static-fallback', '无客户端 session 头时使用供应商配置的固定值兜底', last.headers['commandcode-session-id'])

    console.log('网关：自动生成稳定 UUID 兜底')
    configure(port, [commandProvider({})])
    response = await post(port, chatPayload('hello'))
    const first = seen[seen.length - 1]
    ok(response.status === 200, '自动兜底请求成功', `status=${response.status}`)
    ok(UUID_RE.test(first.headers['commandcode-session-id'] || ''), '自动生成 UUID 形式的 CommandCode-Session-Id', first.headers['commandcode-session-id'])

    response = await post(port, chatPayload('hello', [
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next turn' },
    ]))
    const second = seen[seen.length - 1]
    ok(second.headers['commandcode-session-id'] === first.headers['commandcode-session-id'], '同一对话后续轮次复用同一个 session ID', second.headers['commandcode-session-id'])

    response = await post(port, chatPayload('another conversation'))
    const otherConversation = seen[seen.length - 1]
    ok(otherConversation.headers['commandcode-session-id'] !== first.headers['commandcode-session-id'], '不同对话生成不同的 session ID')

    console.log('网关：非 Command Code 上游')
    configure(port, [{
      ...commandProvider({}),
      baseUrl: `http://127.0.0.1:${upstreamPort}`,
    }])
    response = await post(port, chatPayload('hello'))
    last = seen[seen.length - 1]
    ok(response.status === 200, '非 Command Code 请求成功', `status=${response.status}`)
    ok(last.headers['commandcode-session-id'] === undefined, '非 Command Code 上游不注入 session 头', last.headers['commandcode-session-id'])
  } finally {
    await autoroute.stopAutoRoute()
    await new Promise((resolve) => upstream.close(resolve))
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch(async (error) => {
  console.error(error)
  try { await autoroute.stopAutoRoute() } catch (e) { /* ignore */ }
  process.exit(1)
})
