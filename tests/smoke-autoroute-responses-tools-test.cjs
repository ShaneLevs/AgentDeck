// Responses custom tool 降级冒烟测试：node tests/smoke-autoroute-responses-tools-test.cjs（仓库根目录运行）
// 覆盖：Codex freeform apply_patch（type: custom）被上游 400 拒收时，网关自动降级为 function 工具重试；
//       流式 function_call 参数翻译回 custom_tool_call；非流式响应与下一轮历史 custom_tool_call(_output)
//       双向转换；本次网关运行记住供应商能力（第二次直接降级）；重启网关清空记忆；原生支持 custom 的
//       供应商保持原样透传；普通 function 工具与其他 Responses 请求不受影响。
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
    getNativeId: () => 'responses-tools',
    getPath: () => require('node:os').homedir(),
  },
}

const autoroute = require('../public/preload/services/autoroute')

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })

const PATCH = '*** Begin Patch\n*** Update File: src/中文😀.js\n@@\n- old\n+ new 文本 😀\n*** End Patch'
const REAL_MODEL = 'm1'
const ALIAS = 'pro'
const GATEWAY_KEY = 'sk-ccr-smoke-responses-tools'

// ==================== 上游桩 ====================
let rejectCustom = true
let rejectExtra = false
let rejectEverything = false
const hits = []

const upstreamState = () => ({ rejectCustom, rejectEverything })

const startUpstream = () =>
  new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        let body = {}
        try { body = JSON.parse(raw) } catch (e) { /* ignore */ }
        hits.push(body)
        const tools = Array.isArray(body.tools) ? body.tools : []
        const patchTool = tools.find((t) => t && t.name === 'apply_patch')
        const isCustom = !!(patchTool && patchTool.type === 'custom')
        const hasExtra = tools.some((t) => t && typeof t.type === 'string' && t.type !== 'function' && t.type !== 'custom')
        const hasPatch = !!patchTool
        const stream = body.stream === true

        const fail = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify(payload))
        }
        if (rejectEverything) {
          fail(400, { error: { type: 'invalid_request_error', message: 'Invalid request', code: 'invalid_request', param: null } })
          return
        }
        if ((isCustom && rejectCustom) || (hasExtra && rejectExtra)) {
          fail(400, { error: { type: 'invalid_request_error', message: 'Invalid request', code: 'invalid_request', param: null } })
          return
        }

        const functionItem = {
          type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'apply_patch',
          arguments: JSON.stringify({ input: PATCH }), status: 'completed',
        }
        const customItem = {
          type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'apply_patch',
          input: PATCH, status: 'completed',
        }
        const messageItem = {
          type: 'message', id: 'msg_1', status: 'completed', role: 'assistant',
          content: [{ type: 'output_text', text: 'plain-ok', annotations: [] }],
        }
        const outputItem = !hasPatch ? messageItem : isCustom ? customItem : functionItem

        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'resp_1', object: 'response', created_at: 1, status: 'completed', model: body.model,
            output: [outputItem],
            output_text: hasPatch ? '' : 'plain-ok',
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          }))
          return
        }

        const base = (status, output) => ({
          id: 'resp_1', object: 'response', created_at: 1, model: body.model, status, output,
        })
        const events = []
        let seq = 0
        const add = (name, payload) => {
          events.push(`event: ${name}\ndata: ${JSON.stringify({ type: name, sequence_number: seq++, ...payload })}\n\n`)
        }
        add('response.created', { response: base('in_progress', []) })
        if (!hasPatch) {
          add('response.output_text.delta', { item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'plain-ok' })
        } else if (isCustom) {
          add('response.output_item.added', { output_index: 0, item: { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'apply_patch', input: PATCH, status: 'completed' } })
          add('response.custom_tool_call_input.done', { item_id: 'ctc_1', output_index: 0, input: PATCH })
          add('response.output_item.done', { output_index: 0, item: customItem })
        } else {
          const args = JSON.stringify({ input: PATCH })
          const cut = Math.max(1, Math.floor(args.length / 2))
          add('response.output_item.added', { output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'apply_patch', arguments: '', status: 'in_progress' } })
          add('response.function_call_arguments.delta', { item_id: 'fc_1', output_index: 0, delta: args.slice(0, cut) })
          add('response.function_call_arguments.delta', { item_id: 'fc_1', output_index: 0, delta: args.slice(cut) })
          add('response.function_call_arguments.done', { item_id: 'fc_1', output_index: 0, arguments: args })
          add('response.output_item.done', { output_index: 0, item: functionItem })
        }
        add('response.completed', {
          response: {
            ...base('completed', [outputItem]),
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          },
        })
        const text = events.join('')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // 故意按 7 字节切分（会切在多字节字符中间），验证 StringDecoder + SSE 行缓冲
        const buf = Buffer.from(text, 'utf8')
        const chunks = []
        for (let i = 0; i < buf.length; i += 7) chunks.push(buf.subarray(i, i + 7))
        let idx = 0
        const writeNext = () => {
          if (idx >= chunks.length) { res.end(); return }
          res.write(chunks[idx++])
          setImmediate(writeNext)
        }
        writeNext()
      })
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })

// ==================== 网关配置 / 请求 ====================
const configure = (port, upstreamPort) => {
  store.set('agentdeck_common_providers', {
    _id: 'agentdeck_common_providers',
    _rev: nextRev(),
    data: {
      providers: [{
        name: 'mock', api: 'openai-responses',
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        apiKey: 'sk-upstream', authHeader: true, headers: {},
        models: [{ id: REAL_MODEL, maxTokens: 1024 }],
      }],
    },
  })
  store.set('agentdeck_autoroute_config_responses-tools_utools', {
    _id: 'agentdeck_autoroute_config_responses-tools_utools',
    _rev: nextRev(),
    data: {
      enabled: true, port, key: GATEWAY_KEY, mode: 'mapping',
      selection: [],
      mappings: [{ alias: ALIAS, models: [{ provider: 'mock', modelId: REAL_MODEL }], strategy: 'failover' }],
      mappingSeeded: true,
    },
  })
}

const post = (port, payload) =>
  new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(payload))
    const req = http.request(
      `http://127.0.0.1:${port}/v1/responses`,
      { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: `Bearer ${GATEWAY_KEY}` } },
      (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body }))
        res.on('error', (e) => resolve({ error: e }))
      }
    )
    req.on('error', (e) => resolve({ error: e }))
    req.end(data)
  })

const parseSse = (text) => {
  const out = []
  for (const chunk of text.split(/\n\n/)) {
    if (!chunk.trim()) continue
    let event = ''
    const dataLines = []
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }
    if (!dataLines.length) continue
    try {
      out.push({ event, data: JSON.parse(dataLines.join('\n')) })
    } catch (e) { /* ignore */ }
  }
  return out
}

const codexRequest = ({ stream, history }) => ({
  model: ALIAS,
  stream,
  input: history
    ? [
        { type: 'custom_tool_call', call_id: 'call_1', name: 'apply_patch', input: PATCH },
        { type: 'custom_tool_call_output', call_id: 'call_1', output: 'Success. Updated files' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ]
    : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '改一下文件' }] }],
  tools: [
    { type: 'function', name: 'exec_command', description: 'run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
    {
      type: 'custom', name: 'apply_patch',
      description: 'The `apply_patch` tool edits files.',
      format: { type: 'grammar', syntax: 'lark', definition: 'start: begin_patch hunk+ end_patch' },
    },
  ],
  tool_choice: 'auto',
  parallel_tool_calls: true,
  reasoning: { effort: 'high', summary: 'auto' },
  store: false,
  include: ['reasoning.encrypted_content'],
  prompt_cache_key: 'thread-1',
})

const toolsOf = (body) => (Array.isArray(body.tools) ? body.tools : [])
const patchToolOf = (body) => toolsOf(body).find((t) => t && t.name === 'apply_patch')

;(async () => {
  const upstream = await startUpstream()
  const upstreamPort = upstream.address().port
  const port = await freePort()
  configure(port, upstreamPort)
  await autoroute.startAutoRoute()

  try {
    // ---------- 1. 流式：custom tool 被 400 拒绝 → 自动降级并翻译响应 ----------
    console.log('流式 custom tool 降级与响应翻译')
    rejectCustom = true
    rejectEverything = false
    hits.length = 0
    const r1 = await post(port, codexRequest({ stream: true }))
    ok(r1.status === 200, `客户端收到 200（实际 ${r1.status}）`)
    ok(hits.length === 2, `上游先撞一次 400 再降级重试（实际命中 ${hits.length} 次）`)
    ok(patchToolOf(hits[0]).type === 'custom', '第一次原样发送 custom tool')
    const adaptedTool = patchToolOf(hits[1])
    ok(adaptedTool && adaptedTool.type === 'function' && adaptedTool.parameters.required.includes('input'), '重试时 apply_patch 已降级为 function（带 input 参数）')
    ok(adaptedTool.parameters.properties.input.type === 'string', 'function 参数由单个 input 字符串承载 freeform 文本')
    const execTool = toolsOf(hits[1]).find((t) => t.name === 'exec_command')
    ok(execTool && execTool.type === 'function' && execTool.parameters.properties.cmd, '普通 function 工具原样保留')
    ok(!('format' in adaptedTool), '上游收到的降级工具不含 custom 的 format 字段')

    const sse1 = parseSse(r1.body)
    const types1 = sse1.map((e) => e.event)
    ok(types1.includes('response.created') && types1.includes('response.completed'), 'SSE 主线事件完整')
    ok(!types1.some((t) => t.startsWith('response.function_call_arguments')), '上游 function_call 参数事件未透传')
    const added1 = sse1.find((e) => e.event === 'response.output_item.added')
    ok(added1 && added1.data.item.type === 'custom_tool_call', 'output_item.added 改写为 custom_tool_call')
    const doneDelta1 = sse1.find((e) => e.event === 'response.custom_tool_call_input.delta')
    const doneInput1 = sse1.find((e) => e.event === 'response.custom_tool_call_input.done')
    ok(doneDelta1 && doneDelta1.data.delta === PATCH, 'custom_tool_call_input.delta 含完整 patch（中文/emoji 未损坏）')
    ok(doneInput1 && doneInput1.data.input === PATCH, 'custom_tool_call_input.done 含完整 patch')
    const itemDone1 = sse1.find((e) => e.event === 'response.output_item.done')
    ok(itemDone1 && itemDone1.data.item.type === 'custom_tool_call' && itemDone1.data.item.arguments === undefined && itemDone1.data.item.input === PATCH, 'output_item.done 是 custom_tool_call 且不含 arguments')
    const completed1 = sse1.find((e) => e.event === 'response.completed')
    const out1 = completed1 && completed1.data.response.output[0]
    ok(out1 && out1.type === 'custom_tool_call' && out1.input === PATCH, 'response.completed.output 也是 custom_tool_call')
    ok(
      sse1.filter((e) => e.data.response).every((e) => e.data.response.model === ALIAS),
      '响应 model 全部改写为映射名',
    )
    const seqs1 = sse1.map((e) => e.data.sequence_number)
    ok(seqs1.every((n, i) => n === i), `重排后 sequence_number 连续（实际 ${JSON.stringify(seqs1)}）`)
    const log1 = autoroute.getAutoRouteStatus().logs[0]
    ok(log1 && log1.status === 200 && log1.provider === 'mock' && log1.alias === ALIAS, '请求日志记录最终成功请求')
    ok(autoroute.getAutoRouteStatus().stats.promptTokens >= 10, '降级请求的 usage 仍正常统计')

    // ---------- 2. 同一网关运行期记住能力；非流式 + 历史双向转换 ----------
    console.log('运行期记忆 + 非流式 + 下一轮历史转换')
    hits.length = 0
    const r2 = await post(port, codexRequest({ stream: false, history: true }))
    const j2 = JSON.parse(r2.body)
    ok(r2.status === 200, `非流式返回 200（实际 ${r2.status}）`)
    ok(hits.length === 1, `第二次直接走降级，不再撞 400（实际命中 ${hits.length} 次）`)
    ok(patchToolOf(hits[0]).type === 'function', '第二次上游直接收到 function 工具')
    const hist = hits[0].input
    ok(hist[0].type === 'function_call' && hist[0].call_id === 'call_1' && JSON.parse(hist[0].arguments).input === PATCH, '历史 custom_tool_call 转成 function_call（arguments 含 patch）')
    ok(hist[1].type === 'function_call_output' && hist[1].call_id === 'call_1' && hist[1].output === 'Success. Updated files', '历史 custom_tool_call_output 转成 function_call_output')
    ok(j2.model === ALIAS, '非流式响应 model 改写为映射名')
    ok(j2.output[0].type === 'custom_tool_call' && j2.output[0].input === PATCH && j2.output[0].arguments === undefined, '非流式 function_call 翻译回 custom_tool_call')

    // ---------- 3. 重启网关清空记忆 ----------
    console.log('重启网关清空供应商能力记忆')
    await autoroute.stopAutoRoute()
    await autoroute.startAutoRoute()
    hits.length = 0
    const r3 = await post(port, codexRequest({ stream: false }))
    ok(r3.status === 200, `重启后请求仍成功（实际 ${r3.status}）`)
    ok(hits.length === 2 && patchToolOf(hits[0]).type === 'custom' && patchToolOf(hits[1]).type === 'function', '重启后先按原样试一次 custom，再降级重试（记忆已清空）')

    // ---------- 4. 上游原生支持 custom tool：重启清空记忆后保持原样，不做降级/翻译 ----------
    console.log('原生 custom tool 供应商不受影响')
    await autoroute.stopAutoRoute()
    await autoroute.startAutoRoute()
    rejectCustom = false
    hits.length = 0
    const r4 = await post(port, codexRequest({ stream: true }))
    ok(r4.status === 200, `原生 custom 请求返回 200（实际 ${r4.status}）`)
    ok(hits.length === 1 && patchToolOf(hits[0]).type === 'custom', '原生供应商只收到一次原样 custom tool 请求')
    const sse4 = parseSse(r4.body)
    const item4 = sse4.find((e) => e.event === 'response.output_item.done')
    ok(item4 && item4.data.item.type === 'custom_tool_call' && item4.data.item.input === PATCH, '原生 custom_tool_call 响应原样透传')
    ok(!sse4.some((e) => e.event === 'response.custom_tool_call_input.done' && e.data.input !== PATCH), '原生 custom 输入事件未被二次改写')

    // ---------- 5. 不含 custom tool 的普通 Responses 请求保持直通 ----------
    console.log('普通 Responses 请求不受影响')
    hits.length = 0
    const r5 = await post(port, {
      model: ALIAS, stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
      tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }],
    })
    ok(r5.status === 200, `普通请求返回 200（实际 ${r5.status}）`)
    ok(hits.length === 1 && toolsOf(hits[0])[0].type === 'function', '普通 function 工具请求直接透传，不触发降级')
    const j5 = JSON.parse(r5.body)
    ok(j5.output[0].type === 'message' && j5.output[0].content[0].text === 'plain-ok' && j5.model === ALIAS, '普通响应保持原样且 model 仍改写为映射名')

    // ---------- 7. 同时拒收 custom tool 与 tool_search/web_search 的中转（CommandCode）----------
    console.log('custom tool + 内建工具同时拒收')
    await autoroute.stopAutoRoute()
    await autoroute.startAutoRoute()
    rejectCustom = true
    rejectExtra = true
    rejectEverything = false
    hits.length = 0
    const extendedRequest = () => {
      const req = codexRequest({ stream: false })
      req.tools = [
        ...req.tools,
        { type: 'tool_search' },
        { type: 'web_search' },
      ]
      return req
    }
    const r8 = await post(port, extendedRequest())
    ok(r8.status === 200, `同时降级 custom 与去掉内建工具后成功（实际 ${r8.status}）`)
    ok(hits.length === 3, `按顺序原样 → 降级 custom → 去掉内建工具重试（实际命中 ${hits.length} 次）`)
    ok(patchToolOf(hits[0]).type === 'custom' && toolsOf(hits[0]).some((t) => t.type === 'web_search'), '第一次原样带 custom 与内建工具')
    ok(patchToolOf(hits[1]).type === 'function' && toolsOf(hits[1]).some((t) => t.type === 'web_search'), '第二次只降级 custom tool，内建工具还在')
    ok(
      hits[2].tools.every((t) => t.type === 'function') && !toolsOf(hits[2]).some((t) => t.type === 'tool_search' || t.type === 'web_search'),
      '第三次只保留 function 工具（内建工具已去掉）',
    )
    ok(toolsOf(hits[2]).some((t) => t.name === 'exec_command'), '去掉内建工具时普通 function 工具保留')
    ok(JSON.parse(r8.body).output[0].type === 'custom_tool_call', '降级后响应仍翻译回 custom_tool_call')
    hits.length = 0
    const r9 = await post(port, extendedRequest())
    ok(r9.status === 200 && hits.length === 1, `记住两类兼容后下一次一步到位（实际 status=${r9.status} hits=${hits.length}）`)
    ok(
      patchToolOf(hits[0]).type === 'function' && hits[0].tools.every((t) => t.type === 'function'),
      '后续请求预先同时降级 custom 并去掉内建工具',
    )

    // ---------- 6. 降级重试仍失败时不记住能力，避免把其他 400 误判为工具问题 ----------
    console.log('降级重试失败不记忆能力')
    rejectExtra = false
    await autoroute.stopAutoRoute()
    await autoroute.startAutoRoute()
    rejectCustom = false
    rejectEverything = true
    hits.length = 0
    const r6 = await post(port, codexRequest({ stream: false }))
    ok(r6.status === 400 && hits.length === 2, `原始与降级重试都失败（实际 status=${r6.status} hits=${hits.length}）`)
    rejectEverything = false
    rejectCustom = true
    hits.length = 0
    const r7 = await post(port, codexRequest({ stream: false }))
    ok(r7.status === 200 && hits.length === 2 && patchToolOf(hits[0]).type === 'custom', '失败后未记忆：下一次仍先原样尝试再降级')
  } finally {
    await autoroute.stopAutoRoute()
    await new Promise((r) => upstream.close(r))
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
