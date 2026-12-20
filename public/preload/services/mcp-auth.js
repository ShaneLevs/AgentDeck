// MCP 本地命令执行授权：保存配置本身不授予执行权限，只有用户在原生对话框里
// 确认过「程序 + 参数 + 环境变量」的当前配置后才允许启动子进程。
// 授权记录只存本机不可移植文档（按机器隔离），并绑定配置指纹：
// 配置一改（页面保存、文件被外部修改、云端覆盖）指纹即失效，需要重新确认。
const crypto = require('node:crypto')
const db = require('./db')

const DOC_PREFIX = 'agentdeck_mcp_exec_auth_'

const docId = () => `${DOC_PREFIX}${db.getNativeId() || ''}`

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

const stableStringify = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

// 只把影响执行的内容纳入指纹；类型、名称等展示字段变化不改变授权语义。
const normalizeExecConfig = (config) => {
  const args = Array.isArray(config?.args) ? config.args.map((item) => String(item)) : []
  const env = {}
  if (isObject(config?.env)) {
    for (const key of Object.keys(config.env).sort()) {
      const value = config.env[key]
      if (key && value != null) env[String(key)] = String(value)
    }
  }
  return {
    type: 'stdio',
    command: String(config?.command || ''),
    args,
    env,
  }
}

const fingerprintOf = (config) =>
  crypto.createHash('sha256').update(stableStringify(normalizeExecConfig(config))).digest('hex')

const grantKey = (scope, name) => `${String(scope || '')}\u0000${String(name || '')}`

const readGrants = () => {
  try {
    const doc = db.get(docId())
    const grants = doc && isObject(doc.data) ? doc.data.grants : null
    return isObject(grants) ? { ...grants } : {}
  } catch (e) {
    console.error('[mcp-auth] 读取执行授权失败:', e && e.message ? e.message : e)
    return {}
  }
}

const writeGrants = (grants) => {
  const id = docId()
  try {
    const doc = { _id: id, data: { grants }, updatedAt: Date.now() }
    const existing = db.get(id)
    if (existing && existing._rev) doc._rev = existing._rev
    let res = db.put(doc)
    if (res && res.error && res.name === 'conflict') {
      const latest = db.get(id)
      if (latest && latest._rev) doc._rev = latest._rev
      res = db.put(doc)
    }
    if (res && res.error) throw new Error(res.name || res.message || 'put failed')
    return true
  } catch (e) {
    console.error('[mcp-auth] 保存执行授权失败:', e && e.message ? e.message : e)
    return false
  }
}

const isAuthorized = (scope, name, config) => {
  const grant = readGrants()[grantKey(scope, name)]
  return !!grant && grant.fingerprint === fingerprintOf(config)
}

const grant = (scope, name, config) => {
  const grants = readGrants()
  grants[grantKey(scope, name)] = {
    fingerprint: fingerprintOf(config),
    authorizedAt: Date.now(),
  }
  return writeGrants(grants)
}

const revoke = (scope, name) => {
  const grants = readGrants()
  const key = grantKey(scope, name)
  if (!Object.prototype.hasOwnProperty.call(grants, key)) return true
  delete grants[key]
  return writeGrants(grants)
}

const revokeAll = () => {
  const grants = readGrants()
  if (Object.keys(grants).length === 0) return true
  return writeGrants({})
}

const formatConfirmText = (title, lines) => `${title}\n\n${lines.join('\n')}`

const buildAuthorizeDialog = ({ scope, name, config, title, labels, maskEnvValue }) => {
  const exec = normalizeExecConfig(config)
  const lines = [
    labels.server(scope, name),
    `${labels.command}: ${exec.command}`,
  ]
  lines.push(`${labels.args}:`)
  if (exec.args.length === 0) lines.push(`  ${labels.empty}`)
  else exec.args.forEach((arg, index) => lines.push(`  ${index + 1}. ${arg}`))
  lines.push(`${labels.env}:`)
  const envEntries = Object.entries(exec.env)
  if (envEntries.length === 0) lines.push(`  ${labels.empty}`)
  else envEntries.forEach(([key, value]) => {
    const shown = typeof maskEnvValue === 'function' ? maskEnvValue(key, value) : value
    lines.push(`  ${key}=${shown}`)
  })
  lines.push('', labels.footer)
  return { title, message: formatConfirmText(title, lines) }
}

module.exports = {
  DOC_PREFIX,
  normalizeExecConfig,
  fingerprintOf,
  isAuthorized,
  grant,
  revoke,
  revokeAll,
  buildAuthorizeDialog,
}
