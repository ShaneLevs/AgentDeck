// 可移植文档白名单：这些数据属于「用户配置」，通过 uTools 数据库的云同步在设备间保持。
//
// 只有下列文档会参与同步快照（uTools 版会镜像到 `utools.db`），桌面端和 uTools 版都通过
// 本地共享库读写。统计、缓存、外观、语言、Agent 显隐、MCP 本地状态/路径、网关配置、
// active config、runtime id 等属于机器档，继续只存本机 `~/.agentdeck/db`。
//
// 同步记账文档（清单、旧同步快照、旧导入标记）不进入业务快照，也不允许被渲染层访问。
const SYNC_MANIFEST_ID = 'agentdeck_sync_manifest'
const SYNC_KEY_ID = 'agentdeck_sync_key'
const LEGACY_SYNC_STATE_ID = 'agentdeck_utools_sync_state'
const IMPORT_MARKER_PREFIX = 'agentdeck_utools_import_'

const isBookkeepingDoc = (id) =>
  typeof id === 'string' &&
  (id === SYNC_MANIFEST_ID ||
    id === SYNC_KEY_ID ||
    id === LEGACY_SYNC_STATE_ID ||
    id.startsWith(IMPORT_MARKER_PREFIX))

const PORTABLE_IDS = new Set([
  'agentdeck_common_providers', // 通用供应商 + 模型主数据
  'agentdeck_common_mcp', // 通用 MCP 主档
  'extra_field_keys', // 自定义 env 字段候选
  'agentdeck_group_order', // Claude 配置分组顺序
])

const PORTABLE_PREFIXES = [
  'agentdeck_config_', // Claude 配置（含 dispatch 生成的配置）
]

const isPortableDoc = (id) =>
  typeof id === 'string' &&
  !isBookkeepingDoc(id) &&
  (PORTABLE_IDS.has(id) || PORTABLE_PREFIXES.some((prefix) => id.startsWith(prefix)))

module.exports = {
  isPortableDoc,
  isBookkeepingDoc,
  PORTABLE_IDS,
  PORTABLE_PREFIXES,
  SYNC_MANIFEST_ID,
  SYNC_KEY_ID,
  LEGACY_SYNC_STATE_ID,
}
