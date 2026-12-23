// 通用配置主数据 → 各 Agent 模型配置下发
// 把通用库（uTools DB）中的 provider + model 写入各 agent 的模型配置：
//   claude   → ~/.claude/settings.json  env（ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL）
//   opencode → ~/.config/opencode.json(.jsonc)  provider[id]（options.baseURL/apiKey + models[id]）
//   pi       → ~/.pi/agent/models.json  providers[name] + settings.json（可选默认）
//   omp      → ~/.omp/agent/models.yml  providers[name]（无默认模型概念，modelRoles 由用户自行配置）
//   codex    → ~/.codex/config.toml  [model_providers.<id>] + 顶层 model_provider/model（可选默认）
//   kimi     → ~/.kimi-code/config.toml  [providers.<name>] + [models."<name>/<id>"] + default_model（可选默认）
//   minimax  → ~/.minimax/config.yaml  custom_provider.<key>（API 格式与通用库协议同名）+ models.<id> + defaultModel（可选默认）
//   qoder    → ~/.qoder/settings.json  providers.<key>（anthropic→anthropic，其余→openai）+ models[] + provider.model（可选默认）
//   zcode    → ~/.zcode/v2/provider_config.json  providerRules[providerId]（anthropic-messages/openai-chat-completions/openai-responses）+ providerModelRules + providerOrder/modelOrder（可选首选）
//   hermes   → ~/.hermes/config.yaml  custom_providers[name]（api_mode 三协议映射）+ models 字典 + 顶层 model.provider/model.default（可选默认）
//   dsh      → ~/.dsh/profiles/<profile>/cordis.patch.yml  llm-pi-ai.providers[route]（api 协议同名映射）+ models[] + agent-default-model（可选默认）
//             密钥写入 ~/.dsh/.credentials.yaml 的 refs[<ROUTE>_API_KEY]（patch 只记录凭据引用名）
//   grok     → ~/.grok/config.toml  [model_providers.<key>]（连接信息）+ [model.<id>]（model_provider 引用）+ [models].default（可选默认）
//   cline    → ~/.cline/data/settings/providers.json（供应商连接信息，provider=openai-compatible）
//              + models.json（模型目录）+ lastUsedProvider（可选首选）
//   commandcode → ~/.commandcode/providers.json  provider.<key>（api 三协议同名）+ models 字典 + settings.json model（可选默认）
//             密钥写入 ~/.commandcode/auth.json 的 <key>.apiKey（providers.json 的 apiKey 只接受引用语法）
// 全部为纯文件/DB 写入，不依赖 agent 二进制；每个目标独立 try/catch，单个失败不影响其他目标。
// Claude 特殊：下发写入 uTools DB 保存配置（一个 provider 一份，Claude 配置页可见），不直接改 settings.json
const db = require('./db')
const crypto = require('./crypto')
// 指纹用 Node 自带哈希（./crypto 是 API Key 加解密，不提供摘要算法）
const nodeCrypto = require('node:crypto')
const claudeConfig = require('./config')
const opencode = require('./opencode')
const pi = require('./pi')
const omp = require('./omp')
const codex = require('./codex')
const kimi = require('./kimi')
const minimax = require('./minimax')
const qoder = require('./qoder')
const zcode = require('./zcode')
const hermes = require('./hermes')
const dsh = require('./dsh')
const grok = require('./grok')
const cline = require('./cline')
const commandCode = require('./command-code')
const autoroute = require('./autoroute')
const { t } = require('./i18n')

// cost 规范化（与 pi/omp 一致：全 0 省略，Pi schema 约定 0 无效）
const normalizeCost = (cost) => {
  if (!cost || typeof cost !== 'object') return undefined
  const c = {
    input: Number(cost.input) || 0,
    output: Number(cost.output) || 0,
    cacheRead: Number(cost.cacheRead) || 0,
    cacheWrite: Number(cost.cacheWrite) || 0,
  }
  if (!c.input && !c.output && !c.cacheRead && !c.cacheWrite) return undefined
  return c
}

// 通用模型字段 → 各 Agent 的合法枚举（非法值只过滤，不阻断整次下发）
const INPUT_MODALITIES = ['text', 'image', 'audio', 'video', 'pdf']
const QODER_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const listOf = (value) => (Array.isArray(value) ? value : [])
const filtered = (value, allowed) => listOf(value).filter((v) => allowed.includes(v))
const capabilitiesOf = (model) => new Set(listOf(model && model.capabilities))
const inputModalities = (model) => filtered(model && model.input, INPUT_MODALITIES)

// omp 的 thinking 只接受 mode/minLevel/maxLevel；空对象视为未配置
const normalizeOmpThinking = (thinking) => {
  if (!thinking || typeof thinking !== 'object') return null
  const out = {}
  if (thinking.mode === 'effort' || thinking.mode === 'auto') out.mode = thinking.mode
  for (const key of ['minLevel', 'maxLevel']) {
    if (typeof thinking[key] === 'string' && thinking[key]) out[key] = thinking[key]
  }
  return Object.keys(out).length ? out : null
}

// ==================== 各 Agent 写入实现 ====================

// Pi / omp 模型条目写入（数组按 id 匹配）：新建直接 push；已存在则合并更新——
// 与 OpenCode / MiniMax 下发语义对齐：通用库「非空才覆盖、空值不清旧」，
// 通用库没有的字段（本地手加键、compat 未下发子键等）原样保留。
// 返回 'added' | 'updated' 供结果文案区分。
const upsertDispatchModel = (list, model, extra = {}) => {
  const hasCompat = model.compat && typeof model.compat === 'object' && Object.keys(model.compat).length
  const input = filtered(model.input, ['text', 'image'])
  const idx = list.findIndex(m => m && m.id === model.id)
  if (idx === -1) {
    const cost = normalizeCost(model.cost)
    const entry = {
      id: model.id,
      name: model.name || model.id,
      contextWindow: model.contextWindow || undefined,
      maxTokens: model.maxTokens || undefined,
      reasoning: !!model.reasoning,
      input: input.length ? input : ['text'],
    }
    if (cost) entry.cost = cost
    if (hasCompat) entry.compat = model.compat
    if (extra.thinking) entry.thinking = { ...extra.thinking }
    list.push(entry)
    return 'added'
  }
  const prev = list[idx]
  const next = { ...prev }
  if (model.name) next.name = model.name
  const context = Number(model.contextWindow) || 0
  const output = Number(model.maxTokens) || 0
  if (context) next.contextWindow = context
  if (output) next.maxTokens = output
  if (model.reasoning) next.reasoning = true
  if (input.length) next.input = input
  const cost = normalizeCost(model.cost)
  if (cost) next.cost = cost
  if (hasCompat) next.compat = { ...(prev.compat && typeof prev.compat === 'object' ? prev.compat : {}), ...model.compat }
  if (extra.thinking) {
    next.thinking = {
      ...(prev.thinking && typeof prev.thinking === 'object' ? prev.thinking : {}),
      ...extra.thinking,
    }
  }
  list[idx] = next
  return 'updated'
}

// Claude Code：下发 = 在 uTools DB 保存一份「以 provider 命名」的配置（agentdeck_config_dispatch_<provider>），
// 与 Claude 配置页的配置列表互通（切换时由 useConfigSwitch 写入 settings.json）。
// 一个 provider 一份配置；模型自动填入空闲槽位（默认 → Haiku → Sonnet → Opus → Fable → Subagent），
// 已有同模型跳过，6 个槽位全满时报错提示（不覆盖已有模型）。
// 1M 上下文：与 Claude 配置页的「1m」勾选框互认——通用库模型 contextWindow ≥ 100 万时槽位值带 [1m]
// 后缀；已有同模型缺后缀时原地补齐（不占新槽位），已有后缀则永不删除（尊重配置页手动勾选）。
// 仅接受 anthropic-messages 协议的供应商（激活后写入 ANTHROPIC_* env，其余协议不可用）。
const DB_PREFIX = 'agentdeck_config_'
const DISPATCH_DB_PREFIX = DB_PREFIX + 'dispatch_'
// 槽位与 Claude 配置页 / 激活逻辑（useConfigSwitch）保持同一套顺序：默认 → Haiku → Sonnet → Opus →
// Fable → Subagent（Fable 槽位是后加的，历史上网关下发漏了它，导致最多只能填 5 个模型）
const CLAUDE_SLOT_ENVS = [
  ['model', 'ANTHROPIC_MODEL'],
  ['defaultHaikuModel', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
  ['defaultSonnetModel', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
  ['defaultOpusModel', 'ANTHROPIC_DEFAULT_OPUS_MODEL'],
  ['defaultFableModel', 'ANTHROPIC_DEFAULT_FABLE_MODEL'],
  ['subagentModel', 'CLAUDE_CODE_SUBAGENT_MODEL'],
]
const CLAUDE_MODEL_SLOTS = CLAUDE_SLOT_ENVS.map(([slot]) => slot)
const CLAUDE_SLOT_LABELS = { model: 'service.dispatch.slotDefault', defaultHaikuModel: 'Haiku', defaultSonnetModel: 'Sonnet', defaultOpusModel: 'Opus', defaultFableModel: 'Fable', subagentModel: 'Subagent' }
const claudeSlotLabel = (slot) =>
  slot === 'model' ? t(CLAUDE_SLOT_LABELS[slot]) : CLAUDE_SLOT_LABELS[slot]

// 1M 上下文标记：Claude Code 认模型值尾部的 [1m]（等价于配置页「1m」勾选框）
const CLAUDE_1M_SUFFIX = '[1m]'
const CLAUDE_1M_CONTEXT = 1000000
const stripClaude1m = (value) => String(value || '').replace(/\[1m\]$/i, '')
const hasClaude1m = (value) => /\[1m\]$/i.test(String(value || ''))
// 模型 id 自身带 [1m] 或通用库 contextWindow ≥ 100 万 → 需要 1M 标记
const wantsClaude1m = (model) =>
  hasClaude1m(model && model.id) || Number(model && model.contextWindow) >= CLAUDE_1M_CONTEXT

const dispatchToClaude = (provider, model) => {
  if ((provider.api || 'openai-completions') !== 'anthropic-messages') {
    throw new Error(
      t('service.dispatch.claudeProtocolUnsupported', {
        name: provider.name,
        api: provider.api || 'openai-completions',
      }),
    )
  }
  const docId = DISPATCH_DB_PREFIX + provider.name
  let doc = null
  try { doc = db.get(docId) } catch (e) { /* ignore */ }
  const now = Date.now()
  const next = doc
    ? { ...doc }
    : {
        _id: docId,
        name: provider.name,
        key: '',
        authVar: 'ANTHROPIC_AUTH_TOKEN',
        baseUrl: '',
        model: '',
        defaultHaikuModel: '',
        defaultSonnetModel: '',
        defaultOpusModel: '',
        defaultFableModel: '',
        subagentModel: '',
        extraFields: [],
        updatedAt: now,
      }
  // provider 信息：非空才覆盖，避免清空已有配置
  if (provider.apiKey) next.key = crypto.encrypt(provider.apiKey)
  if (provider.baseUrl) next.baseUrl = provider.baseUrl
  next.authVar = 'ANTHROPIC_AUTH_TOKEN'
  next.updatedAt = now
  // 模型槽位：已有同模型（忽略 [1m] 后缀）原地补齐 1M 标记，否则填第一个空槽位；全满报错
  const modelId = stripClaude1m(model.id)
  const existingSlot = CLAUDE_MODEL_SLOTS.find(
    (s) => next[s] && stripClaude1m(next[s]) === modelId,
  )
  let slot = existingSlot
  let action = 'exists'
  if (existingSlot) {
    // 只补不删：配置页手动勾选的 1m 不因通用库缺 contextWindow 而被取消
    if (wantsClaude1m(model) && !hasClaude1m(next[existingSlot])) {
      next[existingSlot] += CLAUDE_1M_SUFFIX
      action = 'updated'
    }
  } else {
    slot = CLAUDE_MODEL_SLOTS.find(s => !next[s])
    if (!slot) {
      throw new Error(
        t('service.dispatch.claudeSlotsFull', { name: provider.name }),
      )
    }
    next[slot] = wantsClaude1m(model) ? modelId + CLAUDE_1M_SUFFIX : modelId
    action = 'added'
  }
  if (action === 'exists') {
    return t('service.dispatch.claudeModelExists', {
      name: provider.name,
      model: modelId,
    })
  }
  let res
  try {
    res = db.put(next)
  } catch (e) {
    throw new Error(
      t('service.dispatch.claudeSaveFailedReason', {
        message: e.message || e,
      }),
    )
  }
  if (!res || !res.ok) {
    throw new Error(
      res && res.message
        ? t('service.dispatch.claudeSaveFailedReason', { message: res.message })
        : t('service.dispatch.claudeSaveFailed'),
    )
  }
  const message = t(
    action === 'updated'
      ? 'service.dispatch.claudeModelUpdated'
      : 'service.dispatch.claudeDispatched',
    {
      name: provider.name,
      model: modelId,
      slot: claudeSlotLabel(slot),
    },
  )
  return hasClaude1m(next[slot]) ? message + t('service.dispatch.claude1mNote') : message
}

// OpenCode：provider[id]（options.baseURL/apiKey）+ models[id]；通用库协议 → opencode npm 包
//（opencode 文档：chat/completions 用 openai-compatible，responses 用 @ai-sdk/openai；Anthropic/Google 用各自 SDK）
const OPENCODE_NPM_BY_API = {
  'openai-completions': '@ai-sdk/openai-compatible',
  'openai-responses': '@ai-sdk/openai',
  'anthropic-messages': '@ai-sdk/anthropic',
  'google-generative-ai': '@ai-sdk/google',
}

const dispatchToOpencode = (provider, model, opts) => {
  const id = opts.providerName || provider.name
  const current = opencode.readOpencodeConfig()
  if (!current.provider) current.provider = {}
  const prev = current.provider[id] || {}
  const nextOptions = { ...(prev.options || {}) }
  if (provider.baseUrl) nextOptions.baseURL = provider.baseUrl
  if (provider.apiKey) nextOptions.apiKey = provider.apiKey
  // 接口类型复用：按通用库协议映射 npm；未知协议保留已有值，兜底 openai-compatible
  const nextNpm = OPENCODE_NPM_BY_API[provider.api || 'openai-completions'] || prev.npm || '@ai-sdk/openai-compatible'
  // 模型条目合并写入：保留 opencode 侧已有字段（cost/tool_call 等），透传上下文/最大输出
  const nextModels = { ...(prev.models || {}) }
  const prevModel = nextModels[model.id] || {}
  const nextModel = { ...prevModel, name: model.name || prevModel.name || model.id }
  const context = Number(model.contextWindow) || 0
  const output = Number(model.maxTokens) || 0
  if (context || output) {
    nextModel.limit = { ...(prevModel.limit || {}) }
    if (context) nextModel.limit.context = context
    if (output) nextModel.limit.output = output
  }
  // 推理能力与输入/输出模态透传（值为 opencode modalities 子集；有值才写）
  if (model.reasoning) nextModel.reasoning = true
  const input = filtered(model.input, INPUT_MODALITIES)
  const outputModalities = filtered(model.output, INPUT_MODALITIES)
  const modalities = { ...(prevModel.modalities || {}) }
  if (input.length) modalities.input = input
  // 默认 [text] 不写回，避免重下发把 opencode 侧手工加的输出模态清掉
  if (outputModalities.length && !(outputModalities.length === 1 && outputModalities[0] === 'text')) {
    modalities.output = outputModalities
  }
  if (Object.keys(modalities).length) nextModel.modalities = modalities
  // 费用透传（全 0 省略；opencode 配置为扁平 cache_read/cache_write 键）
  if (model.cost && typeof model.cost === 'object') {
    const c = Number(model.cost.input) || 0, o = Number(model.cost.output) || 0
    const cr = Number(model.cost.cacheRead) || 0, cw = Number(model.cost.cacheWrite) || 0
    if (c || o || cr || cw) {
      nextModel.cost = { input: c, output: o, cache_read: cr, cache_write: cw }
    }
  }
  // 模型级 SDK options：合并式写入，保留 opencode 侧已有键
  const prevModelOptions = prevModel.options && typeof prevModel.options === 'object' ? prevModel.options : {}
  const nextModelOptions = {
    ...prevModelOptions,
    ...(model.options && typeof model.options === 'object' ? model.options : {}),
  }
  if (model.defaultEffort) nextModelOptions.effort = model.defaultEffort
  if (typeof model.temperature === 'number') nextModelOptions.temperature = model.temperature
  if (typeof model.topP === 'number') nextModelOptions.topP = model.topP
  const thinking = model.thinking && typeof model.thinking === 'object' ? model.thinking : {}
  if (thinking.type || Number(thinking.budgetTokens) > 0) {
    const prevThinking = prevModelOptions.thinking && typeof prevModelOptions.thinking === 'object'
      ? prevModelOptions.thinking
      : {}
    const nextThinking = { ...prevThinking }
    if (thinking.type) nextThinking.type = thinking.type
    if (thinking.type === 'enabled' && Number(thinking.budgetTokens) > 0) {
      nextThinking.budgetTokens = Number(thinking.budgetTokens)
    } else if (thinking.type && thinking.type !== 'enabled') {
      delete nextThinking.budgetTokens
    }
    nextModelOptions.thinking = nextThinking
  }
  if (Object.keys(nextModelOptions).length) nextModel.options = nextModelOptions
  // 兼容性字段（compat）平铺进模型条目，与 opencode 配置模型可携带自定义字段一致
  if (model.compat && typeof model.compat === 'object') {
    for (const [k, v] of Object.entries(model.compat)) nextModel[k] = v
  }
  nextModels[model.id] = nextModel
  current.provider[id] = {
    ...prev,
    npm: nextNpm,
    name: prev.name || provider.name,
    options: nextOptions,
    models: nextModels,
  }
  if (!opencode.writeOpencodeConfig(current))
    throw new Error(t('service.dispatch.opencodeWriteFailed'))
  return t('service.dispatch.opencodeDispatched', {
    id,
    npm: nextNpm.replace('@ai-sdk/', ''),
    model: model.id,
  })
}

// Pi Agent：models.json providers[name] + settings.json（可选默认）
const dispatchToPi = (provider, model, opts) => {
  const name = opts.providerName || provider.name
  const models = pi.readPiModels()
  if (!models.providers) models.providers = {}
  const prev = models.providers[name] || {}
  models.providers[name] = {
    ...prev,
    apiKey: provider.apiKey || prev.apiKey || '',
    baseUrl: provider.baseUrl || prev.baseUrl || '',
    api: provider.api || prev.api || 'openai-completions',
    headers: { ...(prev.headers || {}), ...(provider.headers || {}) },
    authHeader: provider.authHeader !== undefined ? !!provider.authHeader : !!prev.authHeader,
    models: Array.isArray(prev.models) ? prev.models : [],
  }
  const list = models.providers[name].models
  const act = upsertDispatchModel(list, model)
  pi.writePiModels(models)
  let suffix = ''
  if (opts.setDefault) {
    const settings = pi.readPiSettings()
    settings.defaultProvider = name
    settings.defaultModel = model.id
    pi.writePiSettings(settings)
    suffix = t('service.dispatch.setAsDefault')
  }
  return (
    t(
      act === 'updated'
        ? 'service.dispatch.providerModelMerged'
        : 'service.dispatch.providerModelUpdated',
      { name, model: model.id },
    ) + suffix
  )
}

// omp：models.yml providers[name]（无默认模型概念，modelRoles 需用户自行配置）
const dispatchToOmp = (provider, model, opts) => {
  const name = opts.providerName || provider.name
  const models = omp.readOmpModels()
  if (!models.providers) models.providers = {}
  const prev = models.providers[name] || {}
  models.providers[name] = {
    ...prev,
    apiKey: provider.apiKey || prev.apiKey || '',
    baseUrl: provider.baseUrl || prev.baseUrl || '',
    api: provider.api || prev.api || 'openai-completions',
    headers: { ...(prev.headers || {}), ...(provider.headers || {}) },
    authHeader: provider.authHeader !== undefined ? !!provider.authHeader : !!prev.authHeader,
    models: Array.isArray(prev.models) ? prev.models : [],
  }
  const list = models.providers[name].models
  const act = upsertDispatchModel(list, model, { thinking: normalizeOmpThinking(model.thinking) })
  omp.writeOmpModels(models)
  return (
    t(
      act === 'updated'
        ? 'service.dispatch.providerModelMerged'
        : 'service.dispatch.providerModelUpdated',
      { name, model: model.id },
    ) + t('service.dispatch.ompModelRolesHint')
  )
}

// Codex Desktop/CLI：config.toml [model_providers.<id>] + 顶层 model_provider/model。
// Codex 0.166 已移除 Chat Completions provider，只接受 wire_api = "responses"。
// 通用库的 Chat 源仍可写入 Codex，但 Codex 会按 Responses 请求该地址；只有经本地网关
// 转换为 Responses 后才可用。至少保证写出的配置能被 Codex 加载。
const CODEX_WIRE_API = {
  'openai-completions': 'responses',
  'openai-responses': 'responses',
}

const dispatchToCodex = (provider, model, opts) => {
  const id = opts.providerName || provider.name
  const wireApi = CODEX_WIRE_API[provider.api || 'openai-completions']
  if (!wireApi) {
    throw new Error(
      t('service.dispatch.codexProtocolUnsupported', {
        name: provider.name,
        api: provider.api,
      }),
    )
  }
  // base_url 必须停在版本段（Codex 自己追加 /responses 或 /chat/completions），
  // 主数据库里 …/v1、…/v1/、…/v1/chat/completions、无版本段的根地址都归一到这里
  codex.upsertCodexProvider(id, {
    name: id,
    baseUrl: codex.normalizeCodexBaseUrl(provider.baseUrl),
    wireApi,
    apiKey: provider.apiKey || '',
    // 网关下发：顺手写上模型目录 URL（Codex ≥ 0.161 直接从网关拉 /v1/codex/models），
    // 本地 models.json 仍由「模型目录」开关管，两者不冲突
    ...(opts.codexModelCatalogUrl ? { modelCatalogUrl: opts.codexModelCatalogUrl } : {}),
  })
  codex.upsertCodexModel(id, model.id, false, {
    name: model.name,
    contextWindow: model.contextWindow,
    input: model.input,
  })
  let suffix = ''
  if (opts.setDefault) {
    codex.setCodexDefaultModel(id, model.id)
    suffix = t('service.dispatch.setAsDefault')
  }
  return (
    t('service.dispatch.providerModelUpdated', { name: id, model: model.id }) +
    suffix
  )
}

// Kimi Code：config.toml [providers.<name>] + [models."<name>/<id>"] + 可选 default_model。
// 通用库四种协议全部有对应供应商类型，无协议守卫
const KIMI_PROVIDER_TYPE = {
  'openai-completions': 'openai',
  'openai-responses': 'openai_responses',
  'anthropic-messages': 'anthropic',
  'google-generative-ai': 'google-genai',
}

const dispatchToKimi = (provider, model, opts) => {
  const name = opts.providerName || provider.name
  const type = KIMI_PROVIDER_TYPE[provider.api || 'openai-completions'] || 'openai'
  // headers → [providers.<name>.custom_headers]（Kimi 官方的自定义 HTTP 头）
  kimi.upsertKimiProvider(name, {
    type,
    baseUrl: provider.baseUrl || '',
    apiKey: provider.apiKey || '',
    headers: provider.headers,
  })
  // 通用库模型元数据随之下发：显示名 / 上下文 / 最大输出 / 输入模态 / 推理能力 / 推理档位
  const alias = kimi.upsertKimiModel(name, model.id, {
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    maxInputSize: Number(model.maxInputTokens) > 0 ? Number(model.maxInputTokens) : undefined,
    displayName: model.name || model.id,
    reasoning: model.reasoning,
    input: Array.isArray(model.input) ? model.input : undefined,
    capabilities: Array.isArray(model.capabilities) ? model.capabilities : undefined,
    reasoningEfforts: Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : undefined,
    defaultEffort: model.defaultEffort || undefined,
    offEffort: model.offEffort || undefined,
    reasoningKey: model.reasoningKey || undefined,
    adaptiveThinking: typeof model.adaptiveThinking === 'boolean' ? model.adaptiveThinking : undefined,
  })
  let suffix = ''
  if (opts.setDefault) {
    kimi.setKimiDefaultModel(alias)
    suffix = t('service.dispatch.setAsDefault')
  }
  return (
    t('service.dispatch.providerModelAliasUpdated', {
      name,
      alias,
    }) + suffix
  )
}

// MiniMax Code：config.yaml custom_provider.<key>.models.<id> + 可选 defaultModel。
// 三种 API 格式与通用库协议同名（identity 映射），仅 google-generative-ai 不支持需守卫；
// 通用库供应商名可为中文 → providerKeyFor 确定性清洗为 ASCII 键（同名恒同键，upsert 幂等）
const dispatchToMinimax = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  if (!minimax.MINIMAX_API_FORMATS.includes(api)) {
    throw new Error(
      t('service.dispatch.minimaxProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  const key = minimax.providerKeyFor(name)
  minimax.upsertMinimaxProvider(key, { name, api, baseUrl: provider.baseUrl || '', apiKey: provider.apiKey || '' })
  const ref = minimax.upsertMinimaxModel(key, model.id, {
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    outputWindow: model.maxTokens,
    inputTypes: Array.isArray(model.input) ? model.input : undefined,
    // 推理等级：通用库 model.reasoningEfforts → thinking.effortOptions（不传 = 保留既有）
    effortOptions: Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : undefined,
  })
  let suffix = ''
  if (opts.setDefault) {
    minimax.setMinimaxDefaultModel(ref)
    suffix = t('service.dispatch.setAsDefault')
  }
  const keyNote =
    key === name ? '' : t('service.dispatch.keyNote', { key })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: model.id,
    }) + suffix
  )
}

// Qoder：settings.json providers.<key>（openai-compatible）+ models[] + provider.model 默认模型。
// 支持协议同 MiniMax（anthropic/openai identity 映射），仅 google-generative-ai 不支持需守卫；
// 通用库供应商名可为中文 → providerKeyFor 确定性清洗为 ASCII 键（同名恒同键，upsert 幂等）
const dispatchToQoder = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  const protocol = api === 'anthropic-messages' ? 'anthropic' : 'openai'
  if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(api)) {
    throw new Error(
      t('service.dispatch.qoderProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  const key = qoder.providerKeyFor(name)
  qoder.upsertQoderProvider(key, { protocol, baseUrl: provider.baseUrl || '', apiKey: provider.apiKey || '' })
  const input = inputModalities(model)
  const efforts = filtered(model.reasoningEfforts, QODER_EFFORT_LEVELS)
  const modelId = qoder.upsertQoderModel(key, model.id, {
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    vision: input.includes('image'),
    thinkingEnabled: !!model.reasoning || efforts.length > 0,
    supportsEffort: efforts.length > 0,
    effortLevels: efforts,
  })
  let suffix = ''
  if (opts.setDefault) {
    qoder.setQoderDefaultModel(key, modelId)
    suffix = t('service.dispatch.setAsDefault')
  }
  const keyNote =
    key === name ? '' : t('service.dispatch.keyNote', { key })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: model.id,
    }) + suffix
  )
}

// ZCode：provider_config.json providerRules[providerId] + providerModelRules + 可选首选（providerOrder/modelOrder 置顶）。
// 协议映射：anthropic-messages / openai-responses 同名，openai-completions → openai-chat-completions，
// google-generative-ai 不支持需守卫；通用库供应商名可为中文 → providerIdFor 按 ZCode 规则确定性清洗
const ZCODE_API_TYPE = {
  'openai-completions': 'openai-chat-completions',
  'openai-responses': 'openai-responses',
  'anthropic-messages': 'anthropic-messages',
}

const dispatchToZcode = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  const apiType = ZCODE_API_TYPE[api]
  if (!apiType) {
    throw new Error(
      t('service.dispatch.zcodeProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  const id = zcode.providerIdFor(name)
  zcode.upsertZcodeProvider(id, { name, apiType, baseUrl: provider.baseUrl || '', apiKey: provider.apiKey || '' })
  const input = inputModalities(model)
  const caps = capabilitiesOf(model)
  const modelId = zcode.upsertZcodeModel(id, model.id, {
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    image: input.includes('image'),
    video: input.includes('video'),
    audio: input.includes('audio'),
    pdf: input.includes('pdf'),
    jsonSchema: caps.has('json_schema'),
    webSearch: caps.has('web_search'),
    midSystem: caps.has('mid_system'),
    reasoningLevels: listOf(model.reasoningEfforts).filter((v) => typeof v === 'string' && v),
  })
  let suffix = ''
  if (opts.setDefault) {
    zcode.setZcodeDefaultModel(id, modelId)
    suffix = t('service.dispatch.setAsPrimary')
  }
  const keyNote =
    id === name ? '' : t('service.dispatch.idNote', { id })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: modelId,
    }) + suffix
  )
}

// Hermes：config.yaml custom_providers[name] + models 字典 + 可选默认（顶层 model.provider/model.default）。
// 协议映射：openai-completions → chat_completions、anthropic-messages → anthropic_messages、
// openai-responses → codex_responses，google-generative-ai 不支持需守卫；
// 通用库供应商名可为中文 → providerKeyFor 确定性清洗
const HERMES_API_MODE = {
  'openai-completions': 'chat_completions',
  'openai-responses': 'codex_responses',
  'anthropic-messages': 'anthropic_messages',
}

const dispatchToHermes = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  const apiMode = HERMES_API_MODE[api]
  if (!apiMode) {
    throw new Error(
      t('service.dispatch.hermesProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  const key = hermes.providerKeyFor(name)
  hermes.upsertHermesProvider(key, { name, apiMode, baseUrl: provider.baseUrl || '', apiKey: provider.apiKey || '' })
  const modelId = hermes.upsertHermesModel(key, model.id, {
    contextLength: model.contextWindow,
    name: model.name || model.id,
    maxTokens: model.maxTokens,
  })
  let suffix = ''
  if (opts.setDefault) {
    hermes.setHermesDefaultModel(key, modelId)
    suffix = t('service.dispatch.setAsDefault')
  }
  const keyNote =
    key === name ? '' : t('service.dispatch.nameNote', { key })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: modelId,
    }) + suffix
  )
}

// DSH（DeepSeek Harness）：cordis.patch.yml 的 llm-pi-ai.providers[route] + models[] + agent-default-model（可选默认）。
// 四类通用库协议与 pi-ai 协议同名（identity 映射），无需协议守卫；密钥写入
// <DSH_HOME>/.credentials.yaml 的 refs[apiKeyEnv]（patch 只记录凭据引用名）；
// 通用库供应商名可为中文 → providerRouteFor 确定性清洗为小写 ASCII 路由（同名恒同路由，upsert 幂等）
const dispatchToDsh = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  if (!dsh.DSH_PROTOCOLS.includes(api)) {
    throw new Error(
      t('service.dispatch.dshProtocolUnsupported', {
        name: provider.name,
        api,
        protocols: dsh.DSH_PROTOCOLS.join(' / '),
      }),
    )
  }
  const name = opts.providerName || provider.name
  const route = dsh.providerRouteFor(name)
  dsh.upsertDshProvider(route, {
    name,
    api,
    baseURL: provider.baseUrl || '',
    apiKey: provider.apiKey || '',
  })
  const input = inputModalities(model)
  // DSH 的 reasoningEfforts 是 { 等级: 线上拼写 } 或 false；通用库的数组按同名映射写入。
  const dshEfforts = listOf(model.reasoningEfforts).filter((v) => typeof v === 'string' && v)
  const reasoningEfforts = dshEfforts.length
    ? Object.fromEntries(dshEfforts.map((v) => [v, v]))
    : undefined
  const modelId = dsh.upsertDshModel(route, model.id, {
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    image: input.includes('image'),
    description: model.description,
    reasoningEfforts,
    compat: model.compat && typeof model.compat === 'object' ? model.compat : undefined,
  })
  let suffix = ''
  if (opts.setDefault) {
    dsh.setDshDefaultModel(route, modelId)
    suffix = t('service.dispatch.setAsDefault')
  }
  const routeNote =
    route === name ? '' : t('service.dispatch.routeNote', { route })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + routeNote,
      model: modelId,
    }) + suffix
  )
}

// Grok Build：config.toml [model_providers.<key>]（共享连接信息）+ [model.<id>]（model_provider 引用）
// + 可选 [models].default。协议映射：openai-completions → chat_completions、openai-responses → responses、
// anthropic-messages → messages（Anthropic /v1/messages）；google-generative-ai 无对应后端需守卫；
// 通用库供应商名可为中文 → providerKeyFor 确定性清洗为 TOML 裸键
const GROK_API_BACKEND = {
  'openai-completions': 'chat_completions',
  'openai-responses': 'responses',
  'anthropic-messages': 'messages',
}

const dispatchToGrok = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  const apiBackend = GROK_API_BACKEND[api]
  if (!apiBackend) {
    throw new Error(
      t('service.dispatch.grokProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  const key = grok.providerKeyFor(name)
  // 供应商只放共享连接信息；上下文窗口等模型级字段写到模型条目上，
  // 否则同一供应商下多个模型下发时会互相覆盖 context_window
  grok.upsertGrokProvider(key, {
    apiBackend,
    baseUrl: provider.baseUrl || '',
    apiKey: provider.apiKey || '',
  })
  const modelId = grok.upsertGrokModel(key, model.id, {
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    description: model.description,
    temperature: model.temperature,
    topP: model.topP,
    extraHeaders: model.extraHeaders,
  })
  let suffix = ''
  if (opts.setDefault) {
    grok.setGrokDefaultModel(modelId)
    suffix = t('service.dispatch.setAsDefault')
  }
  const keyNote =
    key === name ? '' : t('service.dispatch.keyNote', { key })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: modelId,
    }) + suffix
  )
}

// Cline：providers.json（settings.provider=openai-compatible + baseUrl/apiKey）
// + models.json（provider 目录 + models[id]）+ 可选 lastUsedProvider。
// Cline 侧第三方端点只支持 OpenAI Chat Completions 一种协议，其余三类需先转成网关
//（网关对外提供 /v1/chat/completions，agent 侧统一走 openai-completions）
const CLINE_PROTOCOLS = ['openai-completions']

const dispatchToCline = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  if (!CLINE_PROTOCOLS.includes(api)) {
    throw new Error(
      t('service.dispatch.clineProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  const key = cline.providerKeyFor(name)
  cline.upsertClineProvider(key, {
    name,
    baseUrl: provider.baseUrl || '',
    apiKey: provider.apiKey || '',
  })
  const input = inputModalities(model)
  const caps = ['streaming', 'tools']
  if (input.includes('image')) caps.push('images')
  if (model.reasoning) caps.push('reasoning')
  const modelId = cline.upsertClineModel(key, {
    id: model.id,
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    capabilities: caps,
  })
  let suffix = ''
  if (opts.setDefault) {
    // 设为默认模型：同时把该供应商设为当前使用（Cline 的 lastUsedProvider）
    cline.setClineDefaultModelForProvider(key, modelId)
    cline.setClineActiveProvider(key)
    suffix = t('service.dispatch.setAsDefault')
  } else {
    // 没要求设默认时，只在「Cline 里没有生效的当前供应商」时自动接管（空配置 / lastUsedProvider 悬空 /
    // 条目被判废）。否则 Cline 里等于没配置 —— 会话退回内置 cline 账号，用户看到的就是「下发没生效」。
    const auto = cline.activateClineIfUnset(key)
    if (auto.activated) suffix = t('service.dispatch.clineAutoActivated')
  }
  const keyNote = key === name ? '' : t('service.dispatch.keyNote', { key })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: modelId,
    }) + suffix
  )
}

// Command Code：三种 wire 官方原生支持，无需协议转换（openai-completions /
// openai-responses / anthropic-messages 一一对应）
const dispatchToCommandCode = (provider, model, opts) => {
  const api = provider.api || 'openai-completions'
  if (!commandCode.CC_APIS.includes(api)) {
    throw new Error(
      t('service.dispatch.grokProtocolUnsupported', {
        name: provider.name,
        api,
      }),
    )
  }
  const name = opts.providerName || provider.name
  // provider id 同时是 settings.json model 的前缀 → 必须是合法 slug
  const key = commandCode.providerKeyFor(name)
  commandCode.upsertCommandCodeProvider(key, {
    name,
    api,
    baseUrl: provider.baseUrl || '',
  })
  // key 必须写 auth.json：providers.json 的 apiKey 只接受引用语法（明文会被官方拒绝）
  if (provider.apiKey) commandCode.setCommandCodeApiKey(key, provider.apiKey)
  const modelId = commandCode.upsertCommandCodeModel(key, model.id, {
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput || model.maxTokens,
    reasoningEfforts: model.reasoningEfforts,
    cost: model.cost,
    api: model.api,
    options: model.options,
    baseURL: model.baseURL,
  })
  let suffix = ''
  if (opts.setDefault) {
    commandCode.setCommandCodeDefaultModel(key, modelId)
    suffix = t('service.dispatch.setAsDefault')
  }
  const keyNote = key === name ? '' : t('service.dispatch.keyNote', { key })
  return (
    t('service.dispatch.providerModelUpdated', {
      name: name + keyNote,
      model: modelId,
    }) + suffix
  )
}

// ==================== 自动网关下发 ====================
// 自动网关（autoroute.js）作为虚拟供应商写入各 agent：Claude 目标用 anthropic-messages
//（对外就是 Anthropic 协议端点，可通过协议守卫），其余目标用 openai-completions；
// baseUrl 指向 http://127.0.0.1:<port>，key 为网关随机 key（推理接口会校验，部分 agent 也要求 apiKey / token 非空）。
// 供应商名用英文 router：该名字同时用作 Codex 的 model_providers.<id>（TOML ID 仅支持英文，
// 中文名会导致 Codex 侧无法识别）。
const AUTOROUTE_PROVIDER_NAME = "router";

// 网关三种入站协议都支持，具体给哪个 agent 用由 agent 侧能力决定。
// 优先级 responses > anthropic-messages > chat completions：
// responses / chat 的 usage 都在流末尾整包给出，任何 agent 都能完整读到；
// anthropic 流式则要求客户端同时读 message_start 才拿得到输入（Grok 就只读那一段），
// 所以能表达 responses 的优先 responses，只有 Anthropic 通道的（Claude）才用 anthropic。
const AUTOROUTE_API_PRIORITY = ["openai-responses", "anthropic-messages", "openai-completions"];

// 每个 agent 真实能表达的协议：直接取 dispatchTo* 里各自的枚举/守卫表，避免这里再抄一份导致漂移。
//   claude    Claude Code 只会说 Anthropic Messages
//   codex     0.166 起 wire_api 只能是 responses
//   cline     第三方端点只支持 chat completions
//   qoder     protocol 只有 anthropic | openai（responses 会退化成 chat，故不列）
//   pi / omp  api 原样存储、由 pi-ai 解释，三种都有对应实现
const AUTOROUTE_APP_APIS = {
  claude: ["anthropic-messages"],
  opencode: Object.keys(OPENCODE_NPM_BY_API),
  pi: ["openai-responses", "anthropic-messages", "openai-completions"],
  omp: ["openai-responses", "anthropic-messages", "openai-completions"],
  codex: ["openai-responses"],
  kimi: Object.keys(KIMI_PROVIDER_TYPE),
  minimax: minimax.MINIMAX_API_FORMATS,
  qoder: ["anthropic-messages", "openai-completions"],
  zcode: Object.keys(ZCODE_API_TYPE),
  hermes: Object.keys(HERMES_API_MODE),
  dsh: dsh.DSH_PROTOCOLS,
  grok: Object.keys(GROK_API_BACKEND),
  cline: CLINE_PROTOCOLS,
  commandcode: commandCode.CC_APIS,
};

// 按优先级挑一个该 agent 能表达的协议；能力表缺项（新加的 agent 忘了登记）时退回 chat，
// 因为 chat 是所有 agent 都能收的底线。
const pickGatewayApi = (app) => {
  const supported = AUTOROUTE_APP_APIS[app] || [];
  return (
    AUTOROUTE_API_PRIORITY.find((api) => supported.includes(api)) ||
    "openai-completions"
  );
};

// 历史版本曾以「自动路由」为名下发（中文 ID 不被 Codex 支持），下发成功后顺手清理遗留条目
const LEGACY_AUTOROUTE_NAME = "自动路由";

// 清理某 agent 内遗留的旧「自动路由」供应商条目；被引用为当前/默认供应商时跳过（避免引用悬空）
const cleanupLegacyAutoRoute = (app) => {
  try {
    if (app === "claude") {
      const docId = DISPATCH_DB_PREFIX + LEGACY_AUTOROUTE_NAME;
      const doc = db.get(docId);
      if (!doc) return;
      let active = null;
      try { active = db.get("agentdeck_active_config_id"); } catch (e) { /* ignore */ }
      if (active && active.configId === docId) return; // 是当前启用的 Claude 配置，不清理
      db.remove(docId);
    } else if (app === "opencode") {
      const current = opencode.readOpencodeConfig();
      if (!current.provider || !current.provider[LEGACY_AUTOROUTE_NAME]) return;
      if (typeof current.model === "string" && current.model.startsWith(`${LEGACY_AUTOROUTE_NAME}/`)) return;
      delete current.provider[LEGACY_AUTOROUTE_NAME];
      opencode.writeOpencodeConfig(current);
    } else if (app === "pi") {
      const models = pi.readPiModels();
      if (!models.providers || !models.providers[LEGACY_AUTOROUTE_NAME]) return;
      const settings = pi.readPiSettings();
      if (settings.defaultProvider === LEGACY_AUTOROUTE_NAME) return;
      delete models.providers[LEGACY_AUTOROUTE_NAME];
      pi.writePiModels(models);
    } else if (app === "omp") {
      const models = omp.readOmpModels();
      if (!models.providers || !models.providers[LEGACY_AUTOROUTE_NAME]) return;
      const roles = omp.readOmpModelRoles() || {};
      const referenced = Object.values(roles).some(
        (ref) => typeof ref === "string" && (ref === LEGACY_AUTOROUTE_NAME || ref.startsWith(`${LEGACY_AUTOROUTE_NAME}/`))
      );
      if (referenced) return;
      delete models.providers[LEGACY_AUTOROUTE_NAME];
      omp.writeOmpModels(models);
    } else if (app === "codex") {
      // deleteCodexProvider 在条目不存在或它是当前使用供应商时抛错 → 跳过即可
      codex.deleteCodexProvider(LEGACY_AUTOROUTE_NAME);
    } else if (app === "kimi") {
      // 清理旧版本可能下发的中文「自动路由」：其全部模型别名 + 供应商条目；被默认模型引用时跳过
      const kProvs = kimi.getKimiProviderList();
      if (!kProvs.some((p) => p.name === LEGACY_AUTOROUTE_NAME)) return;
      const kAliases = kimi
        .getKimiModelList()
        .filter((m) => m.provider === LEGACY_AUTOROUTE_NAME)
        .map((m) => m.alias);
      if (kAliases.includes(kimi.getKimiDefaultModel())) return;
      kAliases.forEach((a) => kimi.deleteKimiModel(a));
      kimi.deleteKimiProvider(LEGACY_AUTOROUTE_NAME);
    } else if (app === "commandcode") {
      // providers.json 的键是 slug：旧版中文名从未被本插件写入过（providerKeyFor 恒产出 slug），
      // 这里只处理「历史上某次手工写入的中文 id」的清理，被默认模型引用时跳过
      const providers = commandCode.getCommandCodeProviderList();
      const legacy = providers.find((p) => p.id === LEGACY_AUTOROUTE_NAME || p.name === LEGACY_AUTOROUTE_NAME);
      if (!legacy) return;
      const def = commandCode.getCommandCodeDefaultModel();
      if (def.provider === legacy.id) return;
      commandCode.deleteCommandCodeProvider(legacy.id);
    }
  } catch (e) {
    /* 清理失败不影响本次下发 */
  }
};

// ==================== 网关下发：router 供应商覆盖式重建 ====================
// 网关下发代表「当前全量模型清单」，因此每次下发都把 router 供应商整条重建（连接信息 + 模型列表
// 全部由网关重写），不在 agent 侧做合并——否则历次下发过的模型会沉淀成混合清单（旧模型删不掉、
// 已下线的模型还在选择器里）。网关下发即「改用网关模型」：重建后无条件让 router 生效并设为默认
// （仅网关下发；通用模型下发仍是合并语义）：
//   1. 生效 / 启用：不再限制 after 只看原本生效状态——首次下发同样执行 after，各 agent 按自己的
//      「生效点」切到 router（Claude 激活配置、Codex 模型目录 + API 登录、MiniMax / Command Code /
//      Cline 补齐供应商启用状态、ZCode 首选顺序置顶等）
//   2. 默认模型：原默认模型仍在新清单里就沿用，否则取新清单第一个（= 勾选 / 映射顺序的第一个）
//   3. 停用开关：不再继承——下发后 router 重新启用，避免下发了却仍不生效
// 每个 agent 一个 spec：
//   apis   支持的协议。不匹配时不做任何清理（否则协议不兼容会先把 router 删空再报错）
//   before 读状态，返回 null 表示当前没有 router 条目（无需清理）
//   clear  删除 router 条目与其全部模型。**不依赖 delete* 的「在用」守卫**：生效中的供应商
//          本来就删不掉，直接按文件结构清理
//   after  无条件接管生效并启用 router、设置默认模型（重建前生效状态与停用开关不再继承）。applied = 本次成功写入的模型 ID（按下发顺序）
//   snapshot 读出 router 条目的真实状态（连接信息 + 协议 + 模型清单，含 key），用于「持续接管」
//          的手动编辑判定：下发成功后用它算指纹，之后任何来源的改动都会让比对失配。
//          只含受管字段，默认模型 / 启用状态等继承项不进快照（换默认模型不算手动编辑）。
const AUTOROUTE_ACTIVE_CLAUDE_DOC = 'agentdeck_active_config_id'
const claudeRouterDocId = () => DISPATCH_DB_PREFIX + AUTOROUTE_PROVIDER_NAME
const pickAppliedModel = (prior, applied) => (prior && applied.includes(prior.model) ? prior.model : applied[0])
const CLAUDE_AUTH_ENVS = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']
const CLAUDE_MANAGED_ENVS = [
  ...CLAUDE_AUTH_ENVS,
  'ANTHROPIC_BASE_URL',
  ...CLAUDE_SLOT_ENVS.map(([, env]) => env),
]

// 把 router 配置的受管 env 写进 settings.json（返回被修改的 settings 对象）。
// 缺本机密钥时解不出 key：此时绝不能把空串写进 settings.json，那会覆盖用户原来的凭据。
// 直接放弃这次写入，等密钥恢复（用户重新填写）后再写。
const buildClaudeRouterSettings = (doc) => {
  const settings = claudeConfig.readClaudeSettings() || {}
  if (!settings.env || typeof settings.env !== 'object') settings.env = {}
  const authVar = doc.authVar === 'ANTHROPIC_API_KEY' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'
  let plainKey
  try {
    plainKey = crypto.decrypt(doc.key || '')
  } catch (e) {
    if (e && e.code === crypto.NO_KEY) {
      console.error('[dispatch] 本机密钥缺失，跳过 settings.json 同步（不覆盖原凭据）')
      return null
    }
    throw e
  }
  for (const v of CLAUDE_AUTH_ENVS) {
    if (v !== authVar) delete settings.env[v]
  }
  settings.env[authVar] = plainKey
  settings.env.ANTHROPIC_BASE_URL = doc.baseUrl || ''
  for (const [slot, env] of CLAUDE_SLOT_ENVS) {
    const value = String(doc[slot] || '').trim()
    if (value) settings.env[env] = value
    else delete settings.env[env]
  }
  return settings
}

// 与配置页「启用」（useConfigSwitch）一致：写受管 env、清掉非托管旧值，再合并全局额外字段
// 与该配置的 extraFields。网关下发后 Claude 配置自动启用，正是走这条路径。
const activateClaudeRouter = (doc) => {
  const settings = buildClaudeRouterSettings(doc)
  if (!settings) return false
  const currentEnv = settings.env
  let baseExtras = claudeConfig.getOverriddenEnv()
  if (!baseExtras || typeof baseExtras !== 'object') {
    baseExtras = {}
    for (const key of Object.keys(currentEnv)) {
      if (!CLAUDE_MANAGED_ENVS.includes(key)) baseExtras[key] = currentEnv[key]
    }
    claudeConfig.saveOverriddenEnv(baseExtras)
  }
  for (const key of Object.keys(currentEnv)) {
    if (!CLAUDE_MANAGED_ENVS.includes(key)) delete currentEnv[key]
  }
  const mergedExtras = { ...baseExtras }
  for (const field of Array.isArray(doc.extraFields) ? doc.extraFields : []) {
    const k = field && typeof field.key === 'string' ? field.key.trim() : ''
    if (!k) continue
    mergedExtras[k] = String((field && field.value) ?? '').trim()
  }
  for (const [key, value] of Object.entries(mergedExtras)) {
    if (CLAUDE_MANAGED_ENVS.includes(key)) continue
    currentEnv[key] = value
  }
  if (!claudeConfig.writeClaudeSettings(settings)) {
    throw new Error(t('service.dispatch.claudeActivateFailed'))
  }
  // 激活指针与配置页启用保持一致
  let existing = null
  try { existing = db.get(AUTOROUTE_ACTIVE_CLAUDE_DOC) } catch (e) { existing = null }
  const activeDoc = { _id: AUTOROUTE_ACTIVE_CLAUDE_DOC, configId: doc._id }
  if (existing) activeDoc._rev = existing._rev
  const res = db.put(activeDoc)
  if (!res || !res.ok) {
    throw new Error(
      res && res.message
        ? t('service.dispatch.claudeActivateFailedReason', { message: res.message })
        : t('service.dispatch.claudeActivateFailed'),
    )
  }
  return true
}

// 网关下发到 Claude 时顺手打开「跳过登录验证」（~/.claude.json 的 hasCompletedOnboarding）
const ensureClaudeSkipLogin = () => {
  try {
    const config = claudeConfig.readClaudeJson() || {}
    if (config.hasCompletedOnboarding === true) return true
    config.hasCompletedOnboarding = true
    if (!claudeConfig.writeClaudeJson(config)) {
      console.error('[dispatch] 写入 .claude.json 失败（跳过登录验证未开启）')
      return false
    }
    return true
  } catch (e) {
    console.error('[dispatch] 开启 Claude 跳过登录验证失败:', e && e.message ? e.message : e)
    return false
  }
}

const AUTOROUTE_REBUILD = {
  // Claude：router 是一份 DB 配置文档（6 个模型槽位），清空槽位后由 dispatchToClaude 按顺序重填。
  // 网关下发后无条件自动启用（不依赖 prior.active）。
  claude: {
    apis: ['anthropic-messages'],
    before() {
      let doc = null
      try { doc = db.get(claudeRouterDocId()) } catch (e) { return null }
      if (!doc) return null
      let activeId = ''
      try {
        const active = db.get(AUTOROUTE_ACTIVE_CLAUDE_DOC)
        activeId = (active && active.configId) || ''
      } catch (e) { /* ignore */ }
      return { active: activeId === doc._id, model: String(doc.model || '') }
    },
    clear() {
      let doc = null
      try { doc = db.get(claudeRouterDocId()) } catch (e) { return }
      if (!doc) return
      const next = { ...doc, key: '', baseUrl: '', updatedAt: Date.now() }
      for (const slot of CLAUDE_MODEL_SLOTS) next[slot] = ''
      const res = db.put(next)
      if (!res || !res.ok)
        throw new Error(
          res && res.message
            ? t('service.dispatch.claudeSaveFailedReason', { message: res.message })
            : t('service.dispatch.claudeSaveFailed'),
        )
    },
    after(prior, applied) {
      if (!applied.length) return
      let doc = null
      try { doc = db.get(claudeRouterDocId()) } catch (e) { return }
      if (!doc) return
      // 沿用原默认模型：它还在新槽位里就换回默认槽（两个槽位内容对调，不丢模型）
      // 比较忽略 [1m] 后缀：旧配置里的值没有后缀，重建后可能已补上
      const priorModel = prior ? stripClaude1m(prior.model) : ''
      if (priorModel && stripClaude1m(doc.model) !== priorModel) {
        const other = CLAUDE_MODEL_SLOTS.find(
          (slot) => slot !== 'model' && stripClaude1m(doc[slot]) === priorModel,
        )
        if (other) {
          const next = { ...doc, model: doc[other], [other]: doc.model, updatedAt: Date.now() }
          const res = db.put(next)
          if (res && res.ok) doc = next
        }
      }
      // 网关下发后自动启用 router 配置：写 settings.json（含额外字段合并）、更新激活指针；
      // 同时确保「跳过登录验证」已开启，否则用户打开 Claude Code 仍会先走登录向导。
      // 即使密钥缺失 / 激活失败，跳过登录验证也照常开启。
      try {
        activateClaudeRouter(doc)
      } finally {
        ensureClaudeSkipLogin()
      }
    },
    // key 在库里是密文（AES-CBC 每次加密 IV 不同），不能先算明文指纹：
    // 这里读的是落库后的真实密文，解密后参与比较，加密不确定性因此被消掉。
    // 槽位值排序比较：在已下发模型之间换默认模型会互换槽位，不算手动编辑
    snapshot() {
      let doc = null
      try { doc = db.get(claudeRouterDocId()) } catch (e) { return null }
      if (!doc) return null
      const slots = CLAUDE_MODEL_SLOTS.map((slot) => String(doc[slot] || '')).filter(Boolean).sort()
      return {
        baseUrl: String(doc.baseUrl || ''),
        api: 'anthropic-messages',
        key: crypto.decrypt(doc.key || ''),
        authVar: doc.authVar === 'ANTHROPIC_API_KEY' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN',
        models: slots,
      }
    },
  },

  // OpenCode：provider[id] + 顶层 model（"<id>/<model>" 即当前生效模型）
  opencode: {
    before() {
      const current = opencode.readOpencodeConfig()
      const prev = current.provider && current.provider[AUTOROUTE_PROVIDER_NAME]
      if (!prev) return null
      const prefix = `${AUTOROUTE_PROVIDER_NAME}/`
      const active = typeof current.model === 'string' && current.model.startsWith(prefix)
      return { active, model: active ? current.model.slice(prefix.length) : '' }
    },
    clear() {
      const current = opencode.readOpencodeConfig()
      if (!current.provider || !current.provider[AUTOROUTE_PROVIDER_NAME]) return
      delete current.provider[AUTOROUTE_PROVIDER_NAME]
      opencode.writeOpencodeConfig(current)
    },
    after(prior, applied) {
      if (!applied.length) return
      const current = opencode.readOpencodeConfig()
      current.model = `${AUTOROUTE_PROVIDER_NAME}/${pickAppliedModel(prior, applied)}`
      opencode.writeOpencodeConfig(current)
    },
    snapshot() {
      const current = opencode.readOpencodeConfig()
      const prev = current.provider && current.provider[AUTOROUTE_PROVIDER_NAME]
      if (!prev) return null
      const options = prev.options && typeof prev.options === 'object' ? prev.options : {}
      return {
        baseUrl: String(options.baseURL || ''),
        api: String(prev.npm || ''),
        key: String(options.apiKey || ''),
        models: Object.keys(prev.models && typeof prev.models === 'object' ? prev.models : {}),
      }
    },
  },

  // Pi：models.json providers[name] + settings.json defaultProvider/defaultModel
  pi: {
    before() {
      const models = pi.readPiModels()
      if (!models.providers || !models.providers[AUTOROUTE_PROVIDER_NAME]) return null
      const settings = pi.readPiSettings()
      const active = settings.defaultProvider === AUTOROUTE_PROVIDER_NAME
      return { active, model: active ? String(settings.defaultModel || '') : '' }
    },
    clear() {
      const models = pi.readPiModels()
      if (!models.providers || !models.providers[AUTOROUTE_PROVIDER_NAME]) return
      delete models.providers[AUTOROUTE_PROVIDER_NAME]
      pi.writePiModels(models)
    },
    after(prior, applied) {
      if (!applied.length) return
      const settings = pi.readPiSettings()
      settings.defaultProvider = AUTOROUTE_PROVIDER_NAME
      settings.defaultModel = pickAppliedModel(prior, applied)
      pi.writePiSettings(settings)
    },
    snapshot() {
      const models = pi.readPiModels()
      const prev = models.providers && models.providers[AUTOROUTE_PROVIDER_NAME]
      if (!prev) return null
      return {
        baseUrl: String(prev.baseUrl || ''),
        api: String(prev.api || ''),
        key: String(prev.apiKey || ''),
        models: listOf(prev.models).map((m) => String((m && m.id) || '')),
      }
    },
  },

  // omp：models.yml providers[name]（无默认供应商概念，modelRoles 的 "<provider>/<model>[:level]" 才是生效点；
  // default 角色就是默认模型，网关下发无条件把 default 指向 router 并修正其它引用 router 的失效角色）
  omp: {
    before() {
      const models = omp.readOmpModels()
      if (!models.providers || !models.providers[AUTOROUTE_PROVIDER_NAME]) return null
      const refs = omp.getOmpModelRoleRefs().filter(({ ref }) => {
        const parsed = omp.parseOmpModelRef(ref)
        return parsed && parsed.provider === AUTOROUTE_PROVIDER_NAME
      })
      return { active: refs.length > 0, model: '', refs }
    },
    clear() {
      const models = omp.readOmpModels()
      if (!models.providers || !models.providers[AUTOROUTE_PROVIDER_NAME]) return
      delete models.providers[AUTOROUTE_PROVIDER_NAME]
      omp.writeOmpModels(models)
    },
    after(prior, applied) {
      if (!applied.length) return
      const roles = omp.readOmpModelRoles() || {}
      const chosen = pickAppliedModel(prior, applied)
      let touched = false
      // 角色引用的旧模型已不在新清单里 → 改指新清单第一个（保留 :level 后缀）
      for (const { role, ref } of omp.getOmpModelRoleRefs()) {
        const parsed = omp.parseOmpModelRef(ref)
        if (!parsed || parsed.provider !== AUTOROUTE_PROVIDER_NAME) continue
        if (applied.includes(parsed.model)) continue
        roles[role] = `${AUTOROUTE_PROVIDER_NAME}/${chosen}${parsed.level ? `:${parsed.level}` : ''}`
        touched = true
      }
      // 默认角色无条件指向 router（首次下发 / 原默认模型不是 router 时同样接管，保留 router 侧的 :level）
      const defaultParsed = omp.parseOmpModelRef(roles.default)
      const level = defaultParsed && defaultParsed.provider === AUTOROUTE_PROVIDER_NAME ? defaultParsed.level : ''
      const nextDefault = `${AUTOROUTE_PROVIDER_NAME}/${chosen}${level ? `:${level}` : ''}`
      if (roles.default !== nextDefault) {
        roles.default = nextDefault
        touched = true
      }
      if (touched) omp.writeOmpModelRoles(roles)
    },
    snapshot() {
      const models = omp.readOmpModels()
      const prev = models.providers && models.providers[AUTOROUTE_PROVIDER_NAME]
      if (!prev) return null
      return {
        baseUrl: String(prev.baseUrl || ''),
        api: String(prev.api || ''),
        key: String(prev.apiKey || ''),
        models: listOf(prev.models).map((m) => String((m && m.id) || '')),
      }
    },
  },

  // Codex：[model_providers.<id>] + 顶层 model_provider/model，模型列表另存 uTools DB
  codex: {
    apis: ['openai-completions', 'openai-responses'],
    before() {
      const doc = codex.readCodexConfig()
      const tables = doc.model_providers && typeof doc.model_providers === 'object' ? doc.model_providers : {}
      if (!tables[AUTOROUTE_PROVIDER_NAME]) return null
      const active = doc.model_provider === AUTOROUTE_PROVIDER_NAME
      return { active, model: active ? String(doc.model || '') : '' }
    },
    clear() {
      const doc = codex.readCodexConfig()
      const tables = doc.model_providers && typeof doc.model_providers === 'object' ? doc.model_providers : {}
      if (!tables[AUTOROUTE_PROVIDER_NAME]) return
      delete tables[AUTOROUTE_PROVIDER_NAME]
      if (!Object.keys(tables).length) delete doc.model_providers
      codex.writeCodexConfig(doc)
      // DB 模型列表（Codex 页快捷切换 / models.json 目录的数据源）一并清空，否则旧模型留在选择器里
      for (const id of codex.getCodexProviderModels(AUTOROUTE_PROVIDER_NAME)) {
        codex.deleteCodexModel(AUTOROUTE_PROVIDER_NAME, id)
      }
    },
    after(prior, applied) {
      if (!applied.length) return
      // 网关下发后无条件启用 Codex：写顶层 model_provider/model + forced_login_method=api，
      // 并同步本地模型目录（setCodexDefaultModel 一并完成）。router 原本生效且旧默认模型仍在时沿用，
      // 否则选新清单第一个；首次下发 prior 为 null 同样启用。
      codex.setCodexDefaultModel(
        AUTOROUTE_PROVIDER_NAME,
        pickAppliedModel(prior && prior.active ? prior : null, applied),
      )
    },
    snapshot() {
      const doc = codex.readCodexConfig()
      const tables = doc.model_providers && typeof doc.model_providers === 'object' ? doc.model_providers : {}
      const prev = tables[AUTOROUTE_PROVIDER_NAME]
      if (!prev || typeof prev !== 'object') return null
      // 模型清单存在 uTools DB 的 provider_models 档里，配置文件只放连接信息
      const models = codex.getCodexProviderModels(AUTOROUTE_PROVIDER_NAME)
      return {
        baseUrl: String(prev.base_url || ''),
        api: String(prev.wire_api || 'responses'),
        key: String(prev.experimental_bearer_token || ''),
        models: listOf(models).map((m) => String(m)),
      }
    },
  },

  // Kimi Code：[providers.<name>] + [models."<name>/<id>"] + default_model（别名）
  kimi: {
    before() {
      const provs = kimi.getKimiProviderList()
      if (!provs.some((p) => p && p.name === AUTOROUTE_PROVIDER_NAME)) return null
      const prefix = `${AUTOROUTE_PROVIDER_NAME}/`
      const dm = String(kimi.getKimiDefaultModel() || '')
      const active = dm.startsWith(prefix)
      return { active, model: active ? dm.slice(prefix.length) : '' }
    },
    clear() {
      const doc = kimi.readKimiConfig()
      let touched = false
      if (doc.providers && doc.providers[AUTOROUTE_PROVIDER_NAME]) {
        delete doc.providers[AUTOROUTE_PROVIDER_NAME]
        touched = true
      }
      if (doc.models && typeof doc.models === 'object') {
        for (const [alias, entry] of Object.entries(doc.models)) {
          if (entry && entry.provider === AUTOROUTE_PROVIDER_NAME) {
            delete doc.models[alias]
            touched = true
          }
        }
      }
      const prefix = `${AUTOROUTE_PROVIDER_NAME}/`
      if (typeof doc.default_model === 'string' && doc.default_model.startsWith(prefix)) {
        delete doc.default_model
        touched = true
      }
      if (touched) kimi.writeKimiConfig(doc)
    },
    after(prior, applied) {
      if (!applied.length) return
      kimi.setKimiDefaultModel(`${AUTOROUTE_PROVIDER_NAME}/${pickAppliedModel(prior, applied)}`)
    },
    snapshot() {
      const doc = kimi.readKimiConfig()
      const prev = doc.providers && doc.providers[AUTOROUTE_PROVIDER_NAME]
      if (!prev || typeof prev !== 'object') return null
      const models = listOf(kimi.getKimiModelList())
        .filter((m) => m && m.provider === AUTOROUTE_PROVIDER_NAME)
        .map((m) => String(m.alias || ''))
      return {
        baseUrl: String(prev.base_url || ''),
        api: String(prev.type || ''),
        key: String(prev.api_key || ''),
        models,
      }
    },
  },

  // MiniMax Code：custom_provider.<key>（含 models 字典）+ defaultModel（custom_provider:<key>/<model>）
  minimax: {
    apis: minimax.MINIMAX_API_FORMATS,
    before() {
      const key = minimax.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = minimax.getMinimaxProviderList().find((p) => p.id === key && !p.managed)
      if (!prev) return null
      const prefix = `${minimax.CUSTOM_PREFIX}:${key}/`
      const dm = String(minimax.getMinimaxDefaultModel() || '').split('#')[0]
      const active = dm.startsWith(prefix)
      return { key, active, model: active ? dm.slice(prefix.length) : '', enabled: prev.enabled !== false }
    },
    clear() {
      const key = minimax.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = minimax.readMinimaxConfig()
      let touched = false
      if (doc.custom_provider && doc.custom_provider[key]) {
        delete doc.custom_provider[key]
        touched = true
      }
      const prefix = `${minimax.CUSTOM_PREFIX}:${key}/`
      if (typeof doc.defaultModel === 'string' && doc.defaultModel.startsWith(prefix)) {
        delete doc.defaultModel
        touched = true
      }
      if (touched) minimax.writeMinimaxConfig(doc)
    },
    after(prior, applied) {
      if (!applied.length) return
      const key = minimax.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = minimax.readMinimaxConfig()
      const entry = doc.custom_provider && doc.custom_provider[key]
      if (!entry) return
      // 重建时 upsertMinimaxProvider 已恢复 enabled: true（停用开关不再继承），这里无条件接管默认模型
      doc.defaultModel = `${minimax.CUSTOM_PREFIX}:${key}/${pickAppliedModel(prior, applied)}`
      minimax.writeMinimaxConfig(doc)
    },
    snapshot() {
      const key = minimax.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = minimax.readMinimaxConfig()
      const prev = doc.custom_provider && doc.custom_provider[key]
      if (!prev || typeof prev !== 'object') return null
      const options = prev.options && typeof prev.options === 'object' ? prev.options : {}
      return {
        baseUrl: String(options.baseURL || ''),
        api: String(prev.api || ''),
        key: String(options.apiKey || ''),
        models: Object.keys(prev.models && typeof prev.models === 'object' ? prev.models : {}),
      }
    },
  },

  // Qoder：settings.json providers.<key>（默认模型是 provider 顶层的 model 字段）
  qoder: {
    apis: ['openai-completions', 'openai-responses', 'anthropic-messages'],
    before() {
      const key = qoder.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = qoder.getQoderProviderList().find((p) => p.id === key)
      if (!prev) return null
      const model = String(qoder.getQoderDefaultModel(key) || '')
      return { key, active: !!model, model }
    },
    clear() {
      qoder.deleteQoderProvider(qoder.providerKeyFor(AUTOROUTE_PROVIDER_NAME))
    },
    after(prior, applied) {
      if (!applied.length) return
      qoder.setQoderDefaultModel(qoder.providerKeyFor(AUTOROUTE_PROVIDER_NAME), pickAppliedModel(prior, applied))
    },
    snapshot() {
      const key = qoder.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = qoder.getQoderProviderList().find((p) => p.id === key)
      if (!prev) return null
      return {
        baseUrl: String(prev.baseUrl || ''),
        api: String(prev.protocol || ''),
        key: String(prev.apiKey || ''),
        models: listOf(prev.models).map((m) => String((m && m.model) || '')),
      }
    },
  },

  // ZCode：providerRules[id] + providerModelRules + providerOrder（首个 = 首选供应商，其 modelOrder 首个 = 首选模型）
  zcode: {
    apis: ['openai-completions', 'openai-responses', 'anthropic-messages'],
    before() {
      const id = zcode.providerIdFor(AUTOROUTE_PROVIDER_NAME)
      const prev = zcode.getZcodeProviderList().find((p) => p.id === id)
      if (!prev) return null
      const def = zcode.getZcodeDefaultModel()
      return {
        id,
        active: !!def && def.providerId === id,
        model: def && def.providerId === id ? String(def.modelId || '') : '',
        order: zcode.getZcodeProviderOrderIndex(id),
      }
    },
    clear() {
      zcode.deleteZcodeProvider(zcode.providerIdFor(AUTOROUTE_PROVIDER_NAME))
    },
    after(prior, applied) {
      if (!applied.length) return
      // 无条件把 router 设为默认：providerOrder[0] 置顶 + 选定模型的 modelOrder 置顶
      zcode.setZcodeDefaultModel(
        zcode.providerIdFor(AUTOROUTE_PROVIDER_NAME),
        pickAppliedModel(prior, applied),
      )
    },
    snapshot() {
      const id = zcode.providerIdFor(AUTOROUTE_PROVIDER_NAME)
      const prev = zcode.getZcodeProviderList().find((p) => p.id === id)
      if (!prev) return null
      return {
        baseUrl: String(prev.baseUrl || ''),
        api: String(prev.apiType || ''),
        key: String(prev.apiKey || ''),
        models: listOf(prev.models).map((m) => String((m && m.modelId) || '')),
      }
    },
  },

  // Hermes：custom_providers[]（含 models 字典）+ 顶层 model.provider/model.default
  hermes: {
    apis: ['openai-completions', 'openai-responses', 'anthropic-messages'],
    before() {
      const key = hermes.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = hermes.getHermesProviderList().find((p) => p.name === key && p.source === 'custom')
      if (!prev) return null
      const def = hermes.getHermesDefaultModel()
      const active = def.provider === key
      return { key, active, model: active ? String(def.modelId || '') : '' }
    },
    clear() {
      const key = hermes.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = hermes.readHermesConfig()
      let touched = false
      if (Array.isArray(doc.custom_providers)) {
        const rest = doc.custom_providers.filter((p) => !(p && p.name === key))
        if (rest.length !== doc.custom_providers.length) {
          doc.custom_providers = rest
          touched = true
        }
      }
      // 默认指针指向 router 时先清掉（重建后由 after 写回），避免悬空引用
      if (doc.model && typeof doc.model === 'object' && doc.model.provider === key) {
        delete doc.model.provider
        delete doc.model.default
        touched = true
      }
      if (touched) hermes.writeHermesConfig(doc)
    },
    after(prior, applied) {
      if (!applied.length) return
      hermes.setHermesDefaultModel(hermes.providerKeyFor(AUTOROUTE_PROVIDER_NAME), pickAppliedModel(prior, applied))
    },
    snapshot() {
      const key = hermes.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = hermes.getHermesProviderList().find((p) => p.name === key && p.source === 'custom')
      if (!prev) return null
      return {
        baseUrl: String(prev.baseUrl || ''),
        api: String(prev.apiMode || ''),
        key: String(prev.apiKey || ''),
        models: listOf(prev.models).map((m) => String((m && m.modelId) || '')),
      }
    },
  },

  // DSH：cordis.patch.yml 的 llm-pi-ai.providers[route] + 模型数组 + agent-default-model
  dsh: {
    apis: dsh.DSH_PROTOCOLS,
    before() {
      const route = dsh.providerRouteFor(AUTOROUTE_PROVIDER_NAME)
      const prev = dsh.getDshProviderList().find((p) => p.route === route)
      if (!prev) return null
      const def = dsh.getDshDefaultModel()
      const active = !!def && def.provider === route
      return { route, active, model: active ? String(def.modelId || '') : '', reasoningEffort: active ? def.reasoningEffort : '' }
    },
    clear() {
      // 只删 providers 条目：凭据名由路由确定性生成，重建时按同名字写回，默认指针由 after 收尾
      dsh.dropDshProviderEntry(dsh.providerRouteFor(AUTOROUTE_PROVIDER_NAME))
    },
    after(prior, applied) {
      if (!applied.length) return
      dsh.setDshDefaultModel(
        dsh.providerRouteFor(AUTOROUTE_PROVIDER_NAME),
        pickAppliedModel(prior, applied),
        (prior && prior.reasoningEffort) || '',
      )
    },
    snapshot() {
      const route = dsh.providerRouteFor(AUTOROUTE_PROVIDER_NAME)
      const prev = dsh.getDshProviderList().find((p) => p.route === route)
      if (!prev) return null
      return {
        baseUrl: String(prev.baseURL || ''),
        api: String(prev.api || ''),
        key: String(prev.apiKey || ''),
        models: listOf(prev.models).map((m) => String((m && m.modelId) || '')),
      }
    },
  },

  // Grok Build：[model_providers.<key>] + [model.<id>]（model_provider 引用）+ [models].default
  grok: {
    apis: ['openai-completions', 'openai-responses', 'anthropic-messages'],
    before() {
      const key = grok.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = grok.getGrokProviderList().find((p) => p.name === key)
      if (!prev) return null
      // 模型条目的键（= [model.<key>] 与 models.default 的取值）
      const owned = grok.getGrokModelList().filter((m) => m.modelProvider === key).map((m) => m.id)
      const def = grok.getGrokDefaultModel()
      const active = !!def.modelId && owned.includes(def.modelId)
      return { key, owned, active, model: active ? def.modelId : '' }
    },
    clear() {
      const key = grok.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = grok.readGrokConfig()
      const tables = doc.model_providers && typeof doc.model_providers === 'object' ? doc.model_providers : {}
      const models = doc.model && typeof doc.model === 'object' ? doc.model : {}
      let touched = false
      if (tables[key]) {
        delete tables[key]
        if (!Object.keys(tables).length) delete doc.model_providers
        touched = true
      }
      for (const [modelKey, entry] of Object.entries(models)) {
        if (entry && typeof entry === 'object' && entry.model_provider === key) {
          delete models[modelKey]
          touched = true
          if (doc.models && doc.models.default === modelKey) delete doc.models.default
        }
      }
      if (touched) grok.writeGrokConfig(doc)
    },
    after(prior, applied) {
      if (!applied.length) return
      const chosen = pickAppliedModel(prior, applied)
      if (grok.getGrokModelList().some((m) => m.id === chosen)) grok.setGrokDefaultModel(chosen)
    },
    snapshot() {
      const key = grok.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = grok.getGrokProviderList().find((p) => p.name === key)
      if (!prev) return null
      // 模型清单由 [model.<id>].model_provider 反查，顺序按条目名排序（稳定即可）
      const models = grok.getGrokModelList().filter((m) => m.modelProvider === key).map((m) => String(m.id))
      return {
        baseUrl: String(prev.baseUrl || ''),
        api: String(prev.apiBackend || ''),
        key: String(prev.apiKey || ''),
        models,
      }
    },
  },

  // Cline：providers.json（lastUsedProvider = 当前使用）+ models.json（模型目录）+ 供应商级 enabled
  cline: {
    apis: ['openai-completions'],
    before() {
      const key = cline.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = cline.readProvidersDoc()
      const raw = doc.providers && doc.providers[key]
      if (!raw) return null
      const active = cline.effectiveLastUsedProvider(doc) === key
      const model = raw.settings && typeof raw.settings.model === 'string' ? raw.settings.model : ''
      return { key, active, model: active ? model : '', enabled: raw.enabled !== false }
    },
    clear() {
      const key = cline.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = cline.readProvidersDoc()
      let touched = false
      if (doc.providers && doc.providers[key]) {
        delete doc.providers[key]
        touched = true
      }
      // lastUsedProvider 先清掉：条目已不存在，留着就是悬空引用（after 会写回）
      if (doc.lastUsedProvider === key) {
        delete doc.lastUsedProvider
        touched = true
      }
      const voice = doc.modes && doc.modes.voiceInput
      if (voice && voice.providerId === key) {
        delete doc.modes.voiceInput
        touched = true
      }
      if (touched) cline.writeProvidersDoc(doc)
      const modelsDoc = cline.readModelsDoc()
      if (modelsDoc.providers && modelsDoc.providers[key]) {
        delete modelsDoc.providers[key]
        cline.writeModelsDoc(modelsDoc)
      }
    },
    after(prior, applied) {
      if (!applied.length) return
      const key = cline.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const chosen = pickAppliedModel(prior, applied)
      // 无条件接管：写 router 的默认模型并把 lastUsedProvider 改指 router
      // （clear + upsert 重建后条目已恢复启用，原 enabled: false 不再继承）
      cline.setClineDefaultModelForProvider(key, chosen)
      cline.setClineActiveProvider(key)
    },
    snapshot() {
      const key = cline.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = cline.readProvidersDoc()
      const raw = doc.providers && doc.providers[key]
      if (!raw || typeof raw !== 'object') return null
      const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {}
      // 模型目录在 models.json 的独立信封里
      const modelsDoc = cline.readModelsDoc()
      const entry = modelsDoc.providers && modelsDoc.providers[key]
      const catalog = entry && entry.models && typeof entry.models === 'object' ? entry.models : {}
      return {
        baseUrl: String(settings.baseUrl || ''),
        api: String(settings.provider || ''),
        key: String(settings.apiKey || ''),
        models: Object.keys(catalog),
      }
    },
  },

  // Command Code：providers.json provider.<key>（含 models 字典）+ settings.json model + 供应商级 disabled
  commandcode: {
    apis: commandCode.CC_APIS,
    before() {
      const key = commandCode.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const prev = commandCode.getCommandCodeProviderList().find((p) => p.id === key)
      if (!prev) return null
      const def = commandCode.getCommandCodeDefaultModel()
      const active = def.provider === key
      return { key, active, model: active ? String(def.modelId || '') : '', disabled: prev.disabled === true }
    },
    clear() {
      // 不走 deleteCommandCodeProvider：它会顺带清掉 auth.json 里的 key，重建时 key 为空就会丢
      const key = commandCode.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = commandCode.readProvidersDoc()
      if (!doc.provider || !doc.provider[key]) return
      delete doc.provider[key]
      commandCode.writeProvidersDoc(doc)
    },
    after(prior, applied) {
      if (!applied.length) return
      const key = commandCode.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      // clear + upsert 重建后条目已恢复启用（disabled 不再继承），这里无条件接管默认模型
      commandCode.setCommandCodeDefaultModel(key, pickAppliedModel(prior, applied))
    },
    snapshot() {
      const key = commandCode.providerKeyFor(AUTOROUTE_PROVIDER_NAME)
      const doc = commandCode.readProvidersDoc()
      const prev = doc.provider && doc.provider[key]
      if (!prev || typeof prev !== 'object') return null
      // key 存在 auth.json（providers.json 的 apiKey 只接受引用语法）
      const auth = (() => {
        try { return commandCode.readAuthDoc() } catch (e) { return {} }
      })()
      const stored = auth && auth[key] && typeof auth[key].apiKey === 'string' ? auth[key].apiKey : ''
      return {
        baseUrl: String(prev.baseURL || ''),
        api: String(prev.api || ''),
        key: stored,
        models: Object.keys(prev.models && typeof prev.models === 'object' ? prev.models : {}),
      }
    },
  },
}

// ==================== 持续接管（takeover） ====================
// 网关下发成功后，把该 agent 当时 router 条目的「真实状态快照」记进网关配置的 takeover 字段。
// 之后网关页改模式 / 模型 / 映射 / 端口 / key 时自动按同一套覆盖式重建逻辑重写这些 agent；
// agent 页手动改过 router 条目（任何来源）则指纹失配，记录被删除、解除接管。
// 指纹 = 稳定序列化（键排序）后的 SHA-256 十六进制串；只含连接信息 + 协议 + 模型清单（含 key）。
const fingerprintOf = (snapshot) => {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
      return out;
    }
    return value;
  };
  return nodeCrypto.createHash('sha256').update(JSON.stringify(stable(snapshot))).digest('hex');
};

// 自动同步只关心这几个字段：rewriteModel / enabled 不影响 agent 侧配置，takeover 自身是记录
const TAKEOVER_SYNC_FIELDS = ['mode', 'port', 'key', 'selection', 'mappings'];
const stableJson = (value) => {
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      const out = {};
      for (const key of Object.keys(v).sort()) out[key] = stable(v[key]);
      return out;
    }
    return v;
  };
  return JSON.stringify(stable(value === undefined ? null : value));
};
const autoRouteSyncFieldsChanged = (before, after) =>
  TAKEOVER_SYNC_FIELDS.some((field) => stableJson(before && before[field]) !== stableJson(after && after[field]));

// dispatchAutoRoute 内部用：合并写入本次下发涉及的 app 的托管记录（保留其它 app 的旧记录）
const writeTakeoverRecords = (updates) => {
  if (!updates || !Object.keys(updates).length) return;
  let current = {};
  try { current = autoroute.readAutoRouteConfig().takeover || {}; } catch (e) { current = {}; }
  try {
    autoroute.writeAutoRouteConfig({ takeover: { ...current, ...updates } });
  } catch (e) {
    // 记录写失败不影响本次下发结果；下次下发/同步会重建记录
    console.error('[dispatch] 保存网关接管记录失败:', e && e.message ? e.message : e);
  }
};

const dispatchAutoRoute = (targets) => {
  // 先执行排队中的自动同步：手动下发与待执行的重建交错会互相覆盖 agent 配置
  flushAutoRouteSync();
  const config = autoroute.readAutoRouteConfig();
  const enabled = autoroute.resolveAutoRouteModels(config);
  if (!enabled.length)
    throw new Error(
      config.mode === "mapping"
        ? t("service.dispatch.routeMappingRequired")
        : t("service.dispatch.routeModelsRequired"),
    );
  const list = Array.isArray(targets) ? targets : [];
  if (list.length === 0)
    throw new Error(t("service.dispatch.selectTargetAgent"));
  const baseUrl = `http://127.0.0.1:${config.port}`;
  // 映射模式下发给 agent 的模型 ID 用映射名（agent 侧固定的名字）；
  // 一个映射名可配置多个上游模型，agent 清单里仍只写一次（元数据取第一个有效模型），
  // 浅拷贝保留 contextWindow / cost 等元数据，仅覆盖 id/name，网关侧按映射名路由到实际模型
  const models = [];
  const mappingSeen = new Set();
  for (const { model, alias } of enabled) {
    if (config.mode === "mapping" && alias) {
      if (mappingSeen.has(alias)) continue;
      mappingSeen.add(alias);
      models.push({ ...model, id: alias, name: alias });
    } else {
      models.push(model);
    }
  }
  const results = [];
  const takeoverUpdates = {};
  for (const target of list) {
    const d = APP_DISPATCHERS[target && target.app];
    if (!d) {
      results.push({ app: (target && target.app) || "unknown", ok: false, message: t("service.dispatch.unknownTargetAgent") });
      continue;
    }
    const isCodex = (target && target.app) === "codex";
    // kimi / zcode 的 openai 类型按 SDK 约定向 baseUrl 追加端点路径，网关路径需带 /v1（同 Codex）
    const isKimi = (target && target.app) === "kimi";
    const isZcode = (target && target.app) === "zcode";
    // grok 自己只把 api_backend 对应的路径（messages / chat/completions / responses）拼在 base_url 后面，
    // 不补 /v1，所以网关路径必须带 /v1（与 Codex / Kimi / ZCode 同理）
    const isGrok = (target && target.app) === "grok";
    // cline 的 openai-compatible 会自行拼 /chat/completions，不补 /v1，网关路径需带 /v1（同 Codex / Kimi / ZCode）
    const isCline = (target && target.app) === "cline";
    // commandcode 同 grok：按 api 把 chat/completions | responses | messages 拼在 baseURL 后，
    // 不补 /v1，因此网关路径必须带 /v1
    const isCommandCode = (target && target.app) === "commandcode";
    const provider = {
      name: AUTOROUTE_PROVIDER_NAME,
      // 协议按 agent 能力 + 全局优先级选（见 AUTOROUTE_APP_APIS / AUTOROUTE_API_PRIORITY）：
      // 能表达 responses 的走 responses，只有 Anthropic 通道的（Claude）用 anthropic-messages，
      // 其余退回 chat completions。baseUrl 的写法不用跟着协议变：网关对 /x 与 /v1/x 两种路径都收。
      api: pickGatewayApi(target && target.app),
      apiKey: config.key || "",
      baseUrl: isCodex || isKimi || isZcode || isGrok || isCline || isCommandCode ? `${baseUrl}/v1` : baseUrl,
      models,
    };
    // 网关下发 = 覆盖式重建 router 供应商（仅当协议兼容时才清理，否则先删再报错会丢配置）
    const rebuild = AUTOROUTE_REBUILD[target.app];
    const canRebuild = !!rebuild && (!rebuild.apis || rebuild.apis.includes(provider.api));
    let prior = null;
    if (canRebuild) {
      try {
        prior = rebuild.before();
      } catch (e) {
        prior = null;
      }
      if (prior) {
        try {
          rebuild.clear(prior);
        } catch (e) {
          const message = e.message || String(e);
          results.push({ app: target.app, ok: false, message });
          takeoverUpdates[target.app] = takeoverError(target.app, message, 0);
          continue;
        }
      }
    }
    const targetResults = [];
    const applied = [];
    for (const model of models) {
      try {
        const message = d.run(provider, model, {
          providerName: AUTOROUTE_PROVIDER_NAME,
          // 只有 Codex 认模型目录 URL：指向网关的 /v1/codex/models（与 /v1/models 同一套模型 ID）
          codexModelCatalogUrl: isCodex ? `${baseUrl}/v1/codex/models` : undefined,
        });
        applied.push(model.id);
        targetResults.push({ app: target.app, ok: true, message });
      } catch (e) {
        targetResults.push({ app: target.app, ok: false, message: e.message || String(e) });
      }
    }
    // 重建后无条件切到 router：设默认模型（原默认模型仍在新清单则沿用，否则取第一个）
    // 并补齐各 agent 的启用步骤（Codex 模型目录 / API 登录、Claude 激活配置、各供应商启用开关等），
    // 首次下发（prior 为 null）同样执行
    if (canRebuild) {
      try {
        rebuild.after(prior, applied);
      } catch (e) {
        targetResults.push({ app: target.app, ok: false, message: e.message || String(e) });
      }
    }
    // 该目标全部模型写入成功后，清理历史版本遗留的中文「自动路由」条目
    if (targetResults.length > 0 && targetResults.every((r) => r.ok)) {
      cleanupLegacyAutoRoute(target.app);
    }
    // 托管记录：全部成功 → ok + 真实状态指纹；任一失败 → error（保留记录，UI 可重试）
    const failed = targetResults.filter((r) => !r.ok);
    if (failed.length) {
      takeoverUpdates[target.app] = takeoverError(target.app, failed[0].message, applied.length);
    } else {
      takeoverUpdates[target.app] = takeoverOk(target.app, applied.length, provider.api);
    }
    results.push(...targetResults);
  }
  writeTakeoverRecords(takeoverUpdates);
  return results;
};

// 记录「成功」：从 agent 的真实状态反读快照再算指纹（Claude 的 key 是密文，必须反读落库值）
const takeoverOk = (app, models, api) => {
  const rebuild = AUTOROUTE_REBUILD[app];
  let fingerprint = '';
  try {
    fingerprint = fingerprintOf(rebuild && typeof rebuild.snapshot === 'function' ? rebuild.snapshot() : null);
  } catch (e) {
    // 反读失败按同步失败处理：没有指纹的记录不能参与「手动编辑」判定
    return takeoverError(app, t('service.dispatch.takeoverSnapshotFailed', { message: e && e.message ? e.message : e }), models);
  }
  return { fingerprint, at: Date.now(), state: 'ok', error: '', models: Number(models) || 0, api: String(api || '') };
};

const takeoverError = (app, message, models) => ({
  fingerprint: '',
  at: Date.now(),
  state: 'error',
  error: String(message || ''),
  models: Number(models) || 0,
});

const APP_DISPATCHERS = {
  claude: { run: dispatchToClaude },
  opencode: { run: dispatchToOpencode },
  pi: { run: dispatchToPi },
  omp: { run: dispatchToOmp },
  codex: { run: dispatchToCodex },
  kimi: { run: dispatchToKimi },
  minimax: { run: dispatchToMinimax },
  qoder: { run: dispatchToQoder },
  zcode: { run: dispatchToZcode },
  hermes: { run: dispatchToHermes },
  dsh: { run: dispatchToDsh },
  grok: { run: dispatchToGrok },
  cline: { run: dispatchToCline },
  commandcode: { run: dispatchToCommandCode },
}

// ==================== 自动同步失败的延时自动重试 ====================
// 同步轮次里某个 app 写文件失败（记录转 error）多半是瞬时问题（agent 正在写同一份配置、
// 文件短暂被占用等），等一会儿重试往往就能恢复；但若是权限/配置损坏等持久问题，无限重试
// 只会反复写文件，所以这里做有界退避：共 3 次（5s / 15s / 45s），用完仍失败就停手，
// 记录保持 error 交给网关页手动重试。状态只在内存中：进程重启后不补重试过期失败
// （隔太久的失败可能已被用户手动改过 agent 配置，自动覆盖反而有害）。
const AUTO_ROUTE_SYNC_RETRY_DELAYS_MS = [5000, 15000, 45000];
let autoRouteSyncRetryTimer = null;
let autoRouteSyncRetryApps = []; // 本轮失败待重试的 app（去重）
let autoRouteSyncRetryAttempts = 0; // 当前失败回合已执行的重试次数
let autoRouteSyncRetryRoundActive = false; // 回合进行中（执行重试时队列会先被取空，不能用队列空否判新回合）

const getAutoRouteSyncRetryPending = () => !!autoRouteSyncRetryTimer && autoRouteSyncRetryApps.length > 0;

// 排一次重试：已有待重试列表时合并（新一轮同步的失败项并进来），按已执行次数取下一次退避间隔。
// 已执行满 3 次则回合结束，清掉状态等下一次同步失败重新开回合。
const scheduleAutoRouteSyncRetry = (apps) => {
  const list = [...new Set((Array.isArray(apps) ? apps : []).filter(Boolean))];
  if (!list.length) return;
  if (!autoRouteSyncRetryRoundActive) {
    autoRouteSyncRetryAttempts = 0; // 新回合
    autoRouteSyncRetryRoundActive = true;
  }
  if (autoRouteSyncRetryAttempts >= AUTO_ROUTE_SYNC_RETRY_DELAYS_MS.length) {
    autoRouteSyncRetryApps = [];
    autoRouteSyncRetryAttempts = 0;
    autoRouteSyncRetryRoundActive = false;
    if (autoRouteSyncRetryTimer) clearTimeout(autoRouteSyncRetryTimer);
    autoRouteSyncRetryTimer = null;
    return;
  }
  autoRouteSyncRetryApps = [...new Set([...autoRouteSyncRetryApps, ...list])];
  if (autoRouteSyncRetryTimer) clearTimeout(autoRouteSyncRetryTimer);
  const timer = setTimeout(runAutoRouteSyncRetry, AUTO_ROUTE_SYNC_RETRY_DELAYS_MS[autoRouteSyncRetryAttempts]);
  // 定时器不阻止进程退出：与尾随合并定时器同一处理
  if (typeof timer.unref === 'function') timer.unref();
  autoRouteSyncRetryTimer = timer;
};

// 取消某个 app 的待重试（取消接管时调用）：列表空了就把定时器一并停掉。
const cancelAutoRouteSyncRetry = (app) => {
  if (!app || !autoRouteSyncRetryApps.length) return;
  autoRouteSyncRetryApps = autoRouteSyncRetryApps.filter((a) => a !== app);
  if (!autoRouteSyncRetryApps.length) {
    if (autoRouteSyncRetryTimer) clearTimeout(autoRouteSyncRetryTimer);
    autoRouteSyncRetryTimer = null;
    autoRouteSyncRetryAttempts = 0;
    autoRouteSyncRetryRoundActive = false;
  }
};

// 执行一次重试：只处理仍处于接管 error 的 app（期间被手动重试成功 / 已取消接管的跳过），
// 仍失败的按退避继续排下一次。测试可经模块导出直接调用本函数立即触发一次（见模块末尾）。
const runAutoRouteSyncRetry = () => {
  if (autoRouteSyncRetryTimer) clearTimeout(autoRouteSyncRetryTimer);
  autoRouteSyncRetryTimer = null;
  const apps = autoRouteSyncRetryApps;
  autoRouteSyncRetryApps = [];
  const outcome = { synced: 0, failed: [] };
  if (!apps.length) { autoRouteSyncRetryAttempts = 0; autoRouteSyncRetryRoundActive = false; return outcome; }
  let live = null;
  try { live = autoroute.readAutoRouteConfig().takeover; } catch (e) { live = null; }
  const targets = apps.filter((app) => live && live[app] && live[app].state === 'error');
  if (!targets.length) { autoRouteSyncRetryAttempts = 0; autoRouteSyncRetryRoundActive = false; return outcome; }
  autoRouteSyncRetryAttempts += 1;
  autoRouteSyncRunning += 1;
  try {
    for (const app of targets) {
      try {
        const results = dispatchAutoRoute([{ app }]);
        if (results.length > 0 && results.every((r) => r.ok)) outcome.synced += 1;
        else {
          const first = results.find((r) => !r.ok);
          outcome.failed.push({ app, error: (first && first.message) || t('service.dispatch.takeoverSyncFailed') });
        }
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        outcome.failed.push({ app, error: message });
        writeTakeoverRecords({ [app]: takeoverError(app, message, (live[app] && live[app].models) || 0) });
      }
    }
  } finally {
    autoRouteSyncRunning -= 1;
  }
  // 仍有失败：排下一次（次数已用完时 schedule 内部直接结束回合，记录留 error 待手动重试）
  if (outcome.failed.length) scheduleAutoRouteSyncRetry(outcome.failed.map((f) => f.app));
  else { autoRouteSyncRetryAttempts = 0; autoRouteSyncRetryRoundActive = false; }
  return outcome;
};

// 网关配置变化（模式 / 端口 / key / 勾选 / 映射）后自动重建所有托管中的 agent。
// 只处理 state === 'ok' 的记录：error 记录不在新一轮同步里重复触发，靠上面的延时
// 自动重试（有界）处理本轮失败，彻底失败后等用户在网关页手动重试。
// 返回 { synced, failed: [{ app, error }] }，失败不会抛出（调用方是写配置路径）。
const syncManagedAutoRoute = (before, after) => {
  const outcome = { synced: 0, failed: [] };
  if (!autoRouteSyncFieldsChanged(before, after)) return outcome;
  // 网关当前没有任何有效模型 / 映射：这是配置还没填完的中间状态，不是 agent 侧同步失败，
  // 保持记录原样，等填好后再同步（否则清空映射会把所有托管 agent 打成 error）
  let resolvable = [];
  try { resolvable = autoroute.resolveAutoRouteModels(after || {}); } catch (e) { resolvable = []; }
  if (!resolvable.length) return outcome;
  // 用当前库里的托管记录，而不是排队时捕获的那份：排队期间被取消接管的 app 不该被重建
  let live = null;
  try { live = autoroute.readAutoRouteConfig().takeover; } catch (e) { live = null; }
  const takeover = live && typeof live === 'object' ? live : ((after && after.takeover) || {});
  const managed = Object.keys(takeover).filter((app) => takeover[app] && takeover[app].state === 'ok');
  autoRouteSyncRunning += 1;
  try {
    for (const app of managed) {
      try {
        const results = dispatchAutoRoute([{ app }]);
        if (results.length > 0 && results.every((r) => r.ok)) outcome.synced += 1;
        else {
          const first = results.find((r) => !r.ok);
          outcome.failed.push({ app, error: (first && first.message) || t('service.dispatch.takeoverSyncFailed') });
        }
      } catch (e) {
        // dispatchAutoRoute 自身抛错（如模型被删空）：把该 app 标为同步失败，UI 可重试
        const message = e && e.message ? e.message : String(e);
        outcome.failed.push({ app, error: message });
        writeTakeoverRecords({ [app]: takeoverError(app, message, takeover[app].models) });
      }
    }
  } finally {
    autoRouteSyncRunning -= 1;
  }
  // 本轮有失败项：延时自动重试（有界退避，见上方 runAutoRouteSyncRetry）
  if (outcome.failed.length) scheduleAutoRouteSyncRetry(outcome.failed.map((f) => f.app));
  return outcome;
};

// ==================== 托管同步的尾随合并（debounce） ====================
// 网关页的映射名 / 端口输入框每按键落库一次（既有行为），若每次落库都重建 15 个 agent，
// 一次改名会写几十份配置文件。这里只合并「重建 agent」这一步：写配置照旧立即落库并返回，
// 250ms 内的多次写只按最后一份配置重建一次。
const AUTO_ROUTE_SYNC_DEBOUNCE_MS = 250;
let pendingSync = null; // { before, after, changed, timer }
let autoRouteSyncRunning = 0; // > 0 表示正在同步（同步中的写库不再排队）
// 实际执行过多少次托管重建（合并窗口的验收口径；不参与业务逻辑）
let autoRouteSyncRuns = 0;

const getAutoRouteSyncRuns = () => autoRouteSyncRuns;

// 排队：已有待执行任务时只替换内容并重新计时（尾随合并 = 最后一次写之后 250ms 执行一次）
const scheduleManagedAutoRouteSync = (before, after) => {
  if (autoRouteSyncRunning > 0) return; // 同步过程内写 takeover 记录：不排队
  const changed = autoRouteSyncFieldsChanged(before, after);
  const pending = pendingSync;
  if (pending) {
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.before = pending.before || before;
    pending.after = after;
    pending.changed = pending.changed || changed;
  } else {
    pendingSync = { before, after, changed, timer: null };
  }
  if (!pendingSync.changed) {
    // 这一轮写没动同步字段：没有要重建的内容，直接清掉排队避免空转
    clearPendingAutoRouteSync();
    return;
  }
  const timer = setTimeout(flushAutoRouteSync, AUTO_ROUTE_SYNC_DEBOUNCE_MS);
  // 定时器不阻止进程退出：冒烟测试 / 脚本跑完不会因为待执行合并而挂住
  if (typeof timer.unref === 'function') timer.unref();
  pendingSync.timer = timer;
};

const clearPendingAutoRouteSync = () => {
  const pending = pendingSync;
  pendingSync = null;
  if (pending && pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
};

// 立即执行尚未执行的同步，返回 { synced, failed }；没有待执行任务时返回零值。
// 调用点：dispatchAutoRoute 开头（手动下发前清空队列，避免与排队中的同步交错）；
// 渲染层与测试也可经 window.services.flushAutoRouteSync 主动触发。
const flushAutoRouteSync = () => {
  if (autoRouteSyncRunning > 0) return { synced: 0, failed: [] };
  const pending = pendingSync;
  if (!pending) return { synced: 0, failed: [] };
  clearPendingAutoRouteSync();
  if (!pending.changed) return { synced: 0, failed: [] };
  autoRouteSyncRuns += 1;
  try {
    return syncManagedAutoRoute(pending.before, pending.after);
  } catch (e) {
    // 同步失败不能拖垮调用方（写配置 / 下发）：错误已在记录里体现
    console.error('[dispatch] 托管 Agent 自动同步失败:', e && e.message ? e.message : e);
    return { synced: 0, failed: [] };
  }
};

// 读取托管状态。不带 app 时只返回记录清单（不读任何 agent 文件）；
// 带 app 时读该 app 的 router 条目做比对，条目不存在或指纹不一致 → 删除记录并标记 released。
// state === 'error' 的记录跳过发布式校验（同步失败的指纹为空，不能当成手动编辑）。
const getAutoRouteTakeover = (app) => {
  let config = {};
  try { config = autoroute.readAutoRouteConfig(); } catch (e) { config = {}; }
  const takeover = config.takeover || {};
  const summary = {};
  for (const key of Object.keys(takeover)) {
    const record = takeover[key] || {};
    summary[key] = {
      state: record.state === 'error' ? 'error' : 'ok',
      error: record.error || '',
      at: Number(record.at) || 0,
      models: Number(record.models) || 0,
      api: record.api || '',
    };
  }
  // syncRetryPending：自动同步失败的延时重试是否已排期（网关页折叠栏据此显示「自动重试中」）
  const syncRetryPending = getAutoRouteSyncRetryPending();
  if (!app) return { enabled: Object.keys(summary).length > 0, apps: summary, syncRetryPending };
  const record = takeover[app];
  if (!record) return { enabled: Object.keys(summary).length > 0, apps: summary, syncRetryPending, app: { managed: false, state: '', released: false } };
  if (record.state === 'error') {
    return { enabled: true, apps: summary, syncRetryPending, app: { managed: true, state: 'error', released: false } };
  }
  const rebuild = AUTOROUTE_REBUILD[app];
  let snapshot = null;
  try {
    snapshot = rebuild && typeof rebuild.snapshot === 'function' ? rebuild.snapshot() : null;
  } catch (e) {
    // 读取失败（文件损坏 / 解析报错）视为需要人工介入：保留记录、按 error 返回，不擅自解除
    return { enabled: true, apps: summary, syncRetryPending, app: { managed: true, state: 'error', released: false } };
  }
  const consistent = !!snapshot && !!record.fingerprint && fingerprintOf(snapshot) === record.fingerprint;
  if (consistent) return { enabled: true, apps: summary, syncRetryPending, app: { managed: true, state: 'ok', released: false } };
  releaseAutoRouteTakeover(app);
  delete summary[app];
  return {
    enabled: Object.keys(summary).length > 0,
    apps: summary,
    syncRetryPending: getAutoRouteSyncRetryPending(), // release 可能刚取消了本 app 的待重试，取最新值
    app: { managed: false, state: '', released: true },
  };
};

// 网关页「取消接管」：只删记录，不动 agent 配置
const releaseAutoRouteTakeover = (app) => {
  if (!app) return { ok: true };
  cancelAutoRouteSyncRetry(app); // 已取消接管的 app 不再自动重试（run 时也会按记录缺失跳过，这里顺手清排期）
  let takeover = {};
  try { takeover = autoroute.readAutoRouteConfig().takeover || {}; } catch (e) { takeover = {}; }
  if (!takeover[app]) return { ok: true };
  const next = { ...takeover };
  delete next[app];
  try {
    autoroute.writeAutoRouteConfig({ takeover: next });
  } catch (e) {
    throw new Error(t('service.dispatch.takeoverReleaseFailed', { message: e && e.message ? e.message : e }));
  }
  return { ok: true };
};

// 主入口：provider/model 来自通用库（apiKey 已解密），targets = [{ app, providerName?, setDefault? }]
// 返回 [{ app, ok, message }]，单个失败不中断其他目标
const dispatchCommonModel = (provider, model, targets) => {
  if (!provider || !provider.name)
    throw new Error(t('service.dispatch.selectProvider'))
  if (!model || !model.id) throw new Error(t('service.dispatch.selectModel'))
  const list = Array.isArray(targets) ? targets : []
  if (list.length === 0)
    throw new Error(t('service.dispatch.selectTargetAgent'))
  const results = []
  for (const target of list) {
    const d = APP_DISPATCHERS[target && target.app]
    if (!d) {
      results.push({ app: (target && target.app) || 'unknown', ok: false, message: t('service.dispatch.unknownTargetAgent') })
      continue
    }
    try {
      const message = d.run(provider, model, {
        providerName: (target.providerName && String(target.providerName).trim()) || provider.name,
        setDefault: !!target.setDefault,
      })
      results.push({ app: target.app, ok: true, message })
    } catch (e) {
      results.push({ app: target.app, ok: false, message: e.message || String(e) })
    }
  }
  return results
}

// 协议迁移：网关下发协议由全局优先级决定（见 AUTOROUTE_API_PRIORITY），升级后托管 agent 侧
// 可能还是旧协议。协议本身进接管指纹，直接放着不管会让指纹失配、接管被当成「手动编辑」静默解除，
// 所以启动 / 进入时对「记录里的协议 != 当前应下发协议」的托管 agent 重建一次，顺带刷新指纹。
// 只在指纹仍一致时动手：用户手动改过 router 条目时接管已不成立，不能覆盖他的编辑。
const syncGatewayProtocols = () => {
  let config = {}
  try { config = autoroute.readAutoRouteConfig() } catch (e) { return { migrated: [] } }
  if (!config.enabled) return { migrated: [] }
  const takeover = config.takeover && typeof config.takeover === 'object' ? config.takeover : {}
  const migrated = []
  for (const app of autoroute.TAKEOVER_APP_IDS) {
    const record = takeover[app]
    if (!record || record.state !== 'ok' || !record.fingerprint) continue
    const wanted = pickGatewayApi(app)
    if (record.api === wanted) continue
    // 指纹不符 = 用户改过该 agent 的 router 条目：留给 getAutoRouteTakeover 去解除，这里不碰
    const rebuild = AUTOROUTE_REBUILD[app]
    let snapshot = null
    try {
      snapshot = rebuild && typeof rebuild.snapshot === 'function' ? rebuild.snapshot() : null
    } catch (e) {
      continue
    }
    if (!snapshot || fingerprintOf(snapshot) !== record.fingerprint) continue
    try {
      const results = dispatchAutoRoute([{ app }])
      if (results.length > 0 && results.every((r) => r.ok)) migrated.push(app)
    } catch (e) {
      // 单个 agent 迁移失败不影响其它 agent；记录仍是旧协议，下次启动再试
      console.error(`[dispatch] ${app} 网关协议迁移失败:`, e && e.message ? e.message : e)
    }
  }
  return { migrated }
}

module.exports = {
  dispatchCommonModel,
  dispatchAutoRoute,
  syncGatewayProtocols,
  // 持续接管：网关配置变化自动重建 / 读取托管状态 / 取消接管
  syncManagedAutoRoute,
  scheduleManagedAutoRouteSync,
  flushAutoRouteSync,
  getAutoRouteSyncRuns,
  getAutoRouteSyncRetryPending,
  runAutoRouteSyncRetry,
  AUTO_ROUTE_SYNC_RETRY_DELAYS_MS,
  getAutoRouteTakeover,
  releaseAutoRouteTakeover,
  fingerprintOf,
  // 内部实现导出，供测试/复用
  dispatchToClaude, dispatchToOpencode, dispatchToPi, dispatchToOmp, dispatchToCodex, dispatchToKimi, dispatchToMinimax, dispatchToQoder, dispatchToZcode, dispatchToHermes, dispatchToDsh, dispatchToGrok, dispatchToCline, dispatchToCommandCode,
  // 网关下发协议选择（能力表 + 优先级），供测试直接断言
  pickGatewayApi, AUTOROUTE_APP_APIS, AUTOROUTE_API_PRIORITY,
}
