// 可移植文档的镜像变换：本地库形态（本机 `crypto.key` 加密的凭据 + 明文结构）
// 与 `utools.db` 镜像形态（共享同步密钥加密成 `s1:` 的敏感值）之间互转。
//
// 镜像包含完整用户配置：供应商 apiKey / headers / 模型 extraHeaders、MCP env/headers、
// Claude 配置 key / extraFields 都会被共享密钥加密后写入宿主库，新设备同步过去后
// 能直接解密并转为本地形态使用。共享密钥文档 `agentdeck_sync_key` 本身是记账文档，
// 不进入业务快照。
//
// 兼容：旧版（无 `agentdeck_sync_key` 文档）写出的脱敏快照仍按遗留规则合并，
// 拉取时保留本机已有凭据（下面的 mergeLocalSensitive / mergePortableDoc）。
const nodeCrypto = require('node:crypto')
const localCrypto = require('./crypto')
const syncKeyStore = require('./sync-key')

const isObject = (value) =>
  value && typeof value === 'object' && !Array.isArray(value)

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value))

const MCP_SENSITIVE_KEYS = ['env', 'headers', 'http_headers', 'httpHeaders', 'request_headers', 'requestHeaders', 'extra_headers', 'extraHeaders']

// ==================== 新协议：完整配置 + 共享密钥加密镜像 ====================

const syncKeyError = (message = '同步密钥缺失或不匹配') => {
  const err = new Error(message)
  err.code = 'ESYNCKEY'
  return err
}

const resolveMirrorKey = (options) => {
  if (options && options.key) {
    const key = syncKeyStore.normalizeKey(options.key)
    if (!key) throw syncKeyError()
    return key
  }
  return syncKeyStore.getOrCreateSyncKey()
}

// 本地 v3/v2/旧格式密文 → 明文；不是密文则原样返回；解不开按空值处理。
const localCipherToPlain = (value) => {
  if (typeof value !== 'string' || !value) return value
  const looksCipher =
    value.startsWith('v3:') ||
    value.startsWith('v2:') ||
    localCrypto.isLegacyCiphertext(value)
  if (!looksCipher) return value
  try {
    const plain = localCrypto.decrypt(value)
    if (plain === value) return ''
    return typeof plain === 'string' ? plain : ''
  } catch (e) {
    return ''
  }
}

const plainToLocalCipher = (plain) => {
  if (typeof plain !== 'string' || !plain) return ''
  return localCrypto.encrypt(plain)
}

const mirrorEncryptPlain = (value, options) => {
  if (typeof value !== 'string' || value === '') return value
  if (syncKeyStore.isSyncCiphertext(value)) return value
  return syncKeyStore.encryptWithSyncKey(resolveMirrorKey(options), value)
}

const mirrorEncryptCipher = (value, options) => {
  if (typeof value !== 'string' || value === '') return value
  if (syncKeyStore.isSyncCiphertext(value)) return value
  const plain = localCipherToPlain(value)
  if (!plain) return ''
  return syncKeyStore.encryptWithSyncKey(resolveMirrorKey(options), plain)
}

const mirrorEncryptMap = (map, options) => {
  if (!isObject(map)) return map
  const out = {}
  for (const [key, value] of Object.entries(map)) {
    out[key] = mirrorEncryptPlain(value, options)
  }
  return out
}

const mirrorEncryptExtraFields = (fields, options) => {
  if (!Array.isArray(fields)) return fields
  return fields.map((field) => {
    if (!isObject(field) || !Object.prototype.hasOwnProperty.call(field, 'value')) return field
    return { ...field, value: mirrorEncryptPlain(field.value, options) }
  })
}

const mirrorEncryptProviders = (providers, options) => {
  if (!Array.isArray(providers)) return providers
  return providers.map((provider) => {
    if (!isObject(provider)) return provider
    const next = { ...provider }
    if (Object.prototype.hasOwnProperty.call(next, 'apiKey')) {
      next.apiKey = mirrorEncryptCipher(next.apiKey, options)
    }
    if (Object.prototype.hasOwnProperty.call(next, 'headers')) {
      next.headers = mirrorEncryptMap(next.headers, options)
    }
    if (Array.isArray(next.models)) {
      next.models = next.models.map((model) => {
        if (!isObject(model)) return model
        if (!Object.prototype.hasOwnProperty.call(model, 'extraHeaders')) return model
        return { ...model, extraHeaders: mirrorEncryptMap(model.extraHeaders, options) }
      })
    }
    return next
  })
}

const mirrorEncryptMcpServers = (servers, options) => {
  if (!isObject(servers)) return servers
  const out = {}
  for (const [name, config] of Object.entries(servers)) {
    if (!isObject(config)) {
      out[name] = config
      continue
    }
    const next = { ...config }
    for (const key of MCP_SENSITIVE_KEYS) {
      if (isObject(next[key])) next[key] = mirrorEncryptMap(next[key], options)
    }
    out[name] = next
  }
  return out
}

// 本地文档 → 镜像文档（不修改入参）。`s1:` 密文原样保留，保证重复变换幂等。
const toMirrorDoc = (data, options = {}) => {
  const next = clone(data)
  if (!isObject(next)) return next
  if (Array.isArray(next.providers)) {
    next.providers = mirrorEncryptProviders(next.providers, options)
  }
  if (isObject(next.mcpServers)) {
    next.mcpServers = mirrorEncryptMcpServers(next.mcpServers, options)
  }
  if (Array.isArray(next.extraFields)) {
    next.extraFields = mirrorEncryptExtraFields(next.extraFields, options)
  }
  if (isObject(next.data)) {
    if (Array.isArray(next.data.providers)) {
      next.data.providers = mirrorEncryptProviders(next.data.providers, options)
    }
    if (isObject(next.data.mcpServers)) {
      next.data.mcpServers = mirrorEncryptMcpServers(next.data.mcpServers, options)
    }
    if (Array.isArray(next.data.extraFields)) {
      next.data.extraFields = mirrorEncryptExtraFields(next.data.extraFields, options)
    }
  }
  if (typeof next._id === 'string' && next._id.startsWith('agentdeck_config_') && next.key !== undefined) {
    next.key = mirrorEncryptCipher(next.key, options)
  }
  return next
}

const restoreDecryptPlain = (value, key) => {
  if (typeof value !== 'string' || value === '') return value
  if (!syncKeyStore.isSyncCiphertext(value)) return value
  const plain = syncKeyStore.decryptWithSyncKey(key, value)
  if (plain === null) throw syncKeyError()
  return plain
}

const restoreDecryptCipher = (value, key) => {
  if (typeof value !== 'string' || value === '') return value
  if (value.startsWith('v3:') || value.startsWith('v2:')) return value
  let plain
  if (syncKeyStore.isSyncCiphertext(value)) {
    plain = syncKeyStore.decryptWithSyncKey(key, value)
    if (plain === null) throw syncKeyError()
  } else {
    plain = value
  }
  return plainToLocalCipher(plain)
}

const restoreDecryptMap = (map, key) => {
  if (!isObject(map)) return map
  const out = {}
  for (const [name, value] of Object.entries(map)) {
    out[name] = restoreDecryptPlain(value, key)
  }
  return out
}

const restoreDecryptExtraFields = (fields, key) => {
  if (!Array.isArray(fields)) return fields
  return fields.map((field) => {
    if (!isObject(field) || !Object.prototype.hasOwnProperty.call(field, 'value')) return field
    return { ...field, value: restoreDecryptPlain(field.value, key) }
  })
}

const restoreDecryptProviders = (providers, key) => {
  if (!Array.isArray(providers)) return providers
  return providers.map((provider) => {
    if (!isObject(provider)) return provider
    const next = { ...provider }
    if (Object.prototype.hasOwnProperty.call(next, 'apiKey')) {
      next.apiKey = restoreDecryptCipher(next.apiKey, key)
    }
    if (Object.prototype.hasOwnProperty.call(next, 'headers')) {
      next.headers = restoreDecryptMap(next.headers, key)
    }
    if (Array.isArray(next.models)) {
      next.models = next.models.map((model) => {
        if (!isObject(model)) return model
        if (!Object.prototype.hasOwnProperty.call(model, 'extraHeaders')) return model
        return { ...model, extraHeaders: restoreDecryptMap(model.extraHeaders, key) }
      })
    }
    return next
  })
}

const restoreDecryptMcpServers = (servers, key) => {
  if (!isObject(servers)) return servers
  const out = {}
  for (const [name, config] of Object.entries(servers)) {
    if (!isObject(config)) {
      out[name] = config
      continue
    }
    const next = { ...config }
    for (const field of MCP_SENSITIVE_KEYS) {
      if (isObject(next[field])) next[field] = restoreDecryptMap(next[field], key)
    }
    out[name] = next
  }
  return out
}

// 镜像文档 → 本地形态：共享密钥密文解密后，凭据字段用本机 crypto.key 重新加密，
// 请求头 / MCP env / extraFields 这类本机明文存储的字段还原为明文。
const restoreMirrorDoc = (data, key) => {
  const normalizedKey = syncKeyStore.normalizeKey(key)
  const next = clone(data)
  if (!isObject(next)) return next
  if (Array.isArray(next.providers)) {
    next.providers = restoreDecryptProviders(next.providers, normalizedKey)
  }
  if (isObject(next.mcpServers)) {
    next.mcpServers = restoreDecryptMcpServers(next.mcpServers, normalizedKey)
  }
  if (Array.isArray(next.extraFields)) {
    next.extraFields = restoreDecryptExtraFields(next.extraFields, normalizedKey)
  }
  if (isObject(next.data)) {
    if (Array.isArray(next.data.providers)) {
      next.data.providers = restoreDecryptProviders(next.data.providers, normalizedKey)
    }
    if (isObject(next.data.mcpServers)) {
      next.data.mcpServers = restoreDecryptMcpServers(next.data.mcpServers, normalizedKey)
    }
    if (Array.isArray(next.data.extraFields)) {
      next.data.extraFields = restoreDecryptExtraFields(next.data.extraFields, normalizedKey)
    }
  }
  if (typeof next._id === 'string' && next._id.startsWith('agentdeck_config_') && next.key !== undefined) {
    next.key = restoreDecryptCipher(next.key, normalizedKey)
  }
  return next
}

const collectSyncKeyIds = (value, out = new Set()) => {
  if (typeof value === 'string') {
    if (syncKeyStore.isSyncCiphertext(value)) {
      out.add(value.slice(3, 11).toLowerCase())
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSyncKeyIds(item, out)
    return out
  }
  if (isObject(value)) {
    for (const item of Object.values(value)) collectSyncKeyIds(item, out)
  }
  return out
}

const hasSyncCiphertext = (doc) => collectSyncKeyIds(doc).size > 0

const syncKeyMatchesDoc = (doc, key) => {
  const ids = collectSyncKeyIds(doc)
  if (ids.size === 0) return true
  const normalized = syncKeyStore.normalizeKey(key)
  if (!normalized) return false
  const id = syncKeyStore.keyIdOf(normalized)
  for (const item of ids) {
    if (item !== id) return false
  }
  return true
}

// 宿主库里已有的镜像文档：只去掉同步库私有 _rev，不做二次变换。
const hostMirrorPayload = (doc) => {
  const next = clone(doc)
  if (next && typeof next === 'object') delete next._rev
  return next
}

const sortDeep = (value) => {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key])
    return out
  }
  return value
}

const canonicalJSON = (value) => JSON.stringify(sortDeep(value))

const hashPayload = (payload) =>
  nodeCrypto.createHash('sha1').update(canonicalJSON(payload)).digest('hex')

// 镜像形态：写入 utools.db 的文档（完整配置，敏感字段为共享密钥密文，去 _rev）。
// 本地完整文档与宿主镜像文档都经过这一步计算哈希，必须得到同一个值。
const mirrorPayload = (doc, options = {}) => {
  const next = toMirrorDoc(doc, options)
  if (next && typeof next === 'object') delete next._rev
  return next
}

const mirrorHash = (doc, options = {}) => hashPayload(mirrorPayload(doc, options))

const hostMirrorHash = (doc) => hashPayload(hostMirrorPayload(doc))

// ==================== 旧协议：脱敏快照兼容（遗留合并） ====================
// 旧版镜像清空敏感字段，本机凭据只留本机；升级过渡期（宿主尚无同步密钥文档）
// 按这里的规则合并，避免旧版脱敏快照覆盖本机已有凭据。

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

// 云端旧档缺少敏感字段时，不能为空值覆盖本机库里的真实配置。
// 供应商改名后云端条目是新名字、本机凭据还挂在旧名字下：按 renamedFrom 回查一次。
const findLocalProvider = (localProviders, provider) => {
  const byName = localProviders.find((item) => item && item.name === provider.name)
  if (byName) return byName
  const history = Array.isArray(provider.renamedFrom) ? provider.renamedFrom : []
  if (!history.length) return null
  return localProviders.find((item) => item && history.includes(item.name)) || null
}

// 模型按 ID 匹配优先（改名后仍能带上 extraHeaders），旧档没有 ID 时退回原下标。
const restoreProviderSecrets = (incoming, localProviders) =>
  incoming.map((provider) => {
    if (!isObject(provider)) return provider
    const current = findLocalProvider(localProviders, provider)
    const headers = Object.keys(provider.headers || {}).length
      ? provider.headers
      : (current && current.headers) || {}
    const models = Array.isArray(provider.models)
      ? provider.models.map((model, index) => {
          if (!isObject(model)) return model
          const localModels = Array.isArray(current?.models) ? current.models : []
          const localModel =
            localModels.find((item) => item && item.id === model.id) || localModels[index] || null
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

const mergeLocalSensitive = (incoming, local) => {
  const next = clone(incoming)
  if (!isObject(next)) return next
  const prev = isObject(local) ? local : {}
  if (Array.isArray(next.providers)) {
    next.providers = restoreProviderSecrets(next.providers, Array.isArray(prev.providers) ? prev.providers : [])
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
    next.data.providers = restoreProviderSecrets(
      next.data.providers,
      Array.isArray(prev.data?.providers) ? prev.data.providers : [],
    )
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

// 旧协议合并入口（db-import、旧快照迁移、尚无同步密钥时拉取）：
// 先恢复本机凭据，再阻止空主档覆盖非空主档。
const mergePortableDoc = (incoming, local, options = {}) => {
  const merged = mergeLocalSensitive(incoming, local)
  if (options && options.authoritative) return merged
  return preserveNonEmptyMaster(merged, local)
}

module.exports = {
  // 新协议
  toMirrorDoc,
  restoreMirrorDoc,
  mirrorPayload,
  mirrorHash,
  hostMirrorPayload,
  hostMirrorHash,
  hasSyncCiphertext,
  syncKeyMatchesDoc,
  canonicalJSON,
  sortDeep,
  // 旧协议兼容
  clearSensitiveFields,
  mergeLocalSensitive,
  mergePortableDoc,
  preserveNonEmptyMaster,
  shouldKeepLocalMaster,
}
