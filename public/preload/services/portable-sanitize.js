// 可移植文档只同步非敏感结构。MCP env/headers、供应商与模型请求头、
// Claude 配置 extraFields 都可能含 token / 密码，统一剥离后再写入 uTools DB。
const isObject = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)

const MCP_SENSITIVE_KEYS = ['env', 'headers', 'http_headers', 'httpHeaders', 'request_headers', 'requestHeaders', 'extra_headers', 'extraHeaders']

const clearMcpSecrets = (config) => {
  const next = { ...config }
  for (const key of MCP_SENSITIVE_KEYS) {
    if (next[key]) next[key] = {}
  }
  return next
}

const restoreMcpSecrets = (config, local) => {
  if (!isObject(config)) return config
  const next = { ...config }
  const prev = isObject(local) ? local : {}
  for (const key of MCP_SENSITIVE_KEYS) {
    if (prev[key] && Object.keys(next[key] || {}).length === 0) next[key] = prev[key]
  }
  return next
}

const isEmptyCollection = (value) =>
  Array.isArray(value)
    ? value.length === 0
    : isObject(value)
      ? Object.keys(value).length === 0
      : false

const isNonEmptyCollection = (value) =>
  Array.isArray(value)
    ? value.length > 0
    : isObject(value)
      ? Object.keys(value).length > 0
      : false

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value))

const clearSensitiveFields = (data) => {
  const next = clone(data)
  if (!isObject(next)) return next
  if (Array.isArray(next.providers)) {
    next.providers = next.providers.map((provider) => {
      if (!isObject(provider)) return provider
      return {
        ...provider,
        apiKey: '',
        headers: {},
        models: Array.isArray(provider.models)
          ? provider.models.map((model) => isObject(model) ? { ...model, extraHeaders: {} } : model)
          : provider.models,
      }
    })
  }
  if (isObject(next.mcpServers)) {
    const servers = {}
    for (const [name, config] of Object.entries(next.mcpServers)) {
      if (!isObject(config)) {
        servers[name] = config
        continue
      }
      servers[name] = clearMcpSecrets(config)
    }
    next.mcpServers = servers
  }
  if (isObject(next.data) && isObject(next.data.mcpServers)) {
    const servers = {}
    for (const [name, config] of Object.entries(next.data.mcpServers)) {
      if (!isObject(config)) {
        servers[name] = config
        continue
      }
      servers[name] = clearMcpSecrets(config)
    }
    next.data.mcpServers = servers
  }
  if (isObject(next.data) && Array.isArray(next.data.providers)) {
    next.data.providers = next.data.providers.map((provider) =>
      isObject(provider)
        ? {
            ...provider,
            apiKey: '',
            headers: {},
            models: Array.isArray(provider.models)
              ? provider.models.map((model) => isObject(model) ? { ...model, extraHeaders: {} } : model)
              : provider.models,
          }
        : provider
    )
  }
  if (isObject(next.data) && Array.isArray(next.data.extraFields)) {
    next.data.extraFields = []
  }
  if (typeof next._id === 'string' && next._id.startsWith('agentdeck_config_') && next.key !== undefined) {
    next.key = ''
  }
  if (Array.isArray(next.extraFields)) next.extraFields = []
  if (Array.isArray(next.order)) next.order = []
  if (Array.isArray(next.data?.order)) next.data.order = []
  return next
}

// 云端旧档缺少敏感字段时，不能为空值覆盖本机库里的真实配置。
const mergeLocalSensitive = (incoming, local) => {
  const next = clone(incoming)
  if (!isObject(next)) return next
  const prev = isObject(local) ? local : {}
  if (Array.isArray(next.providers)) {
    const localProviders = Array.isArray(prev.providers) ? prev.providers : []
    next.providers = next.providers.map((provider) => {
      if (!isObject(provider)) return provider
      const current = localProviders.find((item) => item && item.name === provider.name)
      const headers = Object.keys(provider.headers || {}).length
        ? provider.headers
        : (current && current.headers) || {}
      const models = Array.isArray(provider.models)
        ? provider.models.map((model, index) => {
            if (!isObject(model)) return model
            const localModel = Array.isArray(current?.models) ? current.models[index] : null
            const extraHeaders = Object.keys(model.extraHeaders || {}).length
              ? model.extraHeaders
              : (localModel && localModel.extraHeaders) || {}
            return { ...model, extraHeaders }
          })
        : provider.models
      const apiKey = provider.apiKey
        ? provider.apiKey
        : (current && current.apiKey) || ''
      return { ...provider, apiKey, headers, models }
    })
  }
  if (isObject(next.mcpServers)) {
    const localServers = isObject(prev.mcpServers) ? prev.mcpServers : {}
    const servers = {}
    for (const [name, config] of Object.entries(next.mcpServers)) {
      const current = isObject(localServers[name]) ? localServers[name] : {}
      servers[name] = restoreMcpSecrets(config, current)
    }
    next.mcpServers = servers
  }
  if (isObject(next.data) && isObject(next.data.mcpServers)) {
    const localServers = isObject(prev.data?.mcpServers) ? prev.data.mcpServers : {}
    const servers = {}
    for (const [name, config] of Object.entries(next.data.mcpServers)) {
      const current = isObject(localServers[name]) ? localServers[name] : {}
      servers[name] = restoreMcpSecrets(config, current)
    }
    next.data.mcpServers = servers
  }
  if (isObject(next.data) && Array.isArray(next.data.providers)) {
    const localProviders = Array.isArray(prev.data?.providers) ? prev.data.providers : []
    next.data.providers = next.data.providers.map((provider) => {
      if (!isObject(provider)) return provider
      const current = localProviders.find((item) => item && item.name === provider.name)
      const headers = Object.keys(provider.headers || {}).length
        ? provider.headers
        : (current && current.headers) || {}
      const models = Array.isArray(provider.models)
        ? provider.models.map((model, index) => {
            if (!isObject(model)) return model
            const localModel = Array.isArray(current?.models) ? current.models[index] : null
            const extraHeaders = Object.keys(model.extraHeaders || {}).length
              ? model.extraHeaders
              : (localModel && localModel.extraHeaders) || {}
            return { ...model, extraHeaders }
          })
        : provider.models
      const apiKey = provider.apiKey
        ? provider.apiKey
        : (current && current.apiKey) || ''
      return { ...provider, apiKey, headers, models }
    })
  }
  if (isObject(next.data) && Array.isArray(next.data.extraFields) && next.data.extraFields.length === 0 && Array.isArray(prev.data?.extraFields)) {
    next.data.extraFields = prev.data.extraFields
  }
  if (typeof next._id === 'string' && next._id.startsWith('agentdeck_config_') && next.key === '' && typeof prev.key === 'string') {
    next.key = prev.key
  }
  if (Array.isArray(next.extraFields) && next.extraFields.length === 0 && Array.isArray(prev.extraFields)) {
    next.extraFields = prev.extraFields
  }
  if (Array.isArray(next.order) && next.order.length === 0 && Array.isArray(prev.order)) {
    next.order = prev.order
  }
  if (isObject(next.data) && Array.isArray(next.data.order) && next.data.order.length === 0 && Array.isArray(prev.data?.order)) {
    next.data.order = prev.data.order
  }
  return next
}

// uTools 的脱敏镜像和历史默认壳都可能把主档写成空集合。删除单项仍会正常同步，
// 但“整份主档从非空变成空”不能由一次旧宿主导入/云端冲突静默完成：本地已有
// 非空主档时先保留本地，等用户在本机明确清空后本地自身就是空的，不会触发这层保护。
const shouldKeepLocalMaster = (incoming, local) => {
  if (!isObject(incoming) || !isObject(local)) return false
  if (
    incoming._id === 'agentdeck_common_providers' &&
    isEmptyCollection(incoming.data?.providers ?? incoming.providers) &&
    isNonEmptyCollection(local.data?.providers ?? local.providers)
  ) {
    return true
  }
  if (
    incoming._id === 'agentdeck_common_mcp' &&
    isEmptyCollection(incoming.data?.mcpServers ?? incoming.mcpServers) &&
    isNonEmptyCollection(local.data?.mcpServers ?? local.mcpServers)
  ) {
    return true
  }
  if (
    incoming._id === 'agentdeck_group_order' &&
    isEmptyCollection(incoming.order) &&
    isEmptyCollection(incoming.columns) &&
    isNonEmptyCollection(local.order)
  ) {
    return true
  }
  if (
    incoming._id === 'extra_field_keys' &&
    isEmptyCollection(incoming.keys) &&
    isNonEmptyCollection(local.keys)
  ) {
    return true
  }
  return false
}

const preserveNonEmptyMaster = (next, local) => {
  if (!shouldKeepLocalMaster(next, local)) return next
  const out = next
  if (out._id === 'agentdeck_common_providers') {
    if (out.data && Array.isArray(out.data.providers)) out.data.providers = local.data?.providers ?? local.providers
    if (Array.isArray(out.providers)) out.providers = local.providers
  } else if (out._id === 'agentdeck_common_mcp') {
    if (isObject(out.data?.mcpServers)) out.data.mcpServers = local.data?.mcpServers ?? local.mcpServers
    if (isObject(out.mcpServers)) out.mcpServers = local.mcpServers
  } else if (out._id === 'agentdeck_group_order') {
    out.order = local.order
    if (isObject(local.columns)) out.columns = local.columns
  } else if (out._id === 'extra_field_keys') {
    out.keys = local.keys
  }
  return out
}

// 可移植文档从宿主/云端并入本地时的统一入口：先恢复本机凭据，再阻止空主档
// 覆盖非空主档。调用方只应在 incoming 被判定为应采纳时调用。
const mergePortableDoc = (incoming, local) =>
  preserveNonEmptyMaster(mergeLocalSensitive(incoming, local), local)

module.exports = {
  clearSensitiveFields,
  mergeLocalSensitive,
  mergePortableDoc,
  preserveNonEmptyMaster,
  shouldKeepLocalMaster,
}
