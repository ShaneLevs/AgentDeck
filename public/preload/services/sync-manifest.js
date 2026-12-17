// 同步清单协议的纯函数工具：清单结构、版本比较、镜像哈希与快照 entries 构建。
//
// 清单文档 `agentdeck_sync_manifest` 同时存在于本地共享库与 uTools 宿主库，
// 由 uTools 云端同步在设备之间流转。版本新的一方用整份快照覆盖另一端；
// 删除用「entries 里没有这个文档」表达，不依赖单文档删除能否跨设备传播。
const { isPortableDoc, SYNC_MANIFEST_ID } = require('./portable-docs')
const {
  mirrorPayload,
  mirrorHash,
  hostMirrorHash,
  canonicalJSON,
  sortDeep,
} = require('./portable-sanitize')

const SYNC_MANIFEST_SCHEMA = 2

const isPlainObject = (value) =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value))

// 版本比较：ts 单调时间戳优先；ts 相同按写入设备 ID 字典序决胜，保证两端结果一致。
const compareVersion = (a, b) => {
  const ats = Number(a?.ts) || 0
  const bts = Number(b?.ts) || 0
  if (ats !== bts) return ats > bts ? 1 : -1
  const ad = String(a?.device || '')
  const bd = String(b?.device || '')
  if (ad === bd) return 0
  return ad > bd ? 1 : -1
}

const sameVersion = (a, b) => compareVersion(a, b) === 0

const isValidManifest = (doc, { requireId = false } = {}) => {
  if (!isPlainObject(doc)) return false
  if (requireId && doc._id !== SYNC_MANIFEST_ID) return false
  if (doc._id !== undefined && doc._id !== SYNC_MANIFEST_ID) return false
  if (Number(doc.schema) !== SYNC_MANIFEST_SCHEMA) return false
  if (!isPlainObject(doc.version)) return false
  const ts = Number(doc.version.ts)
  if (!Number.isFinite(ts) || ts < 0) return false
  if (typeof doc.version.device !== 'string') return false
  if (!isPlainObject(doc.entries)) return false
  for (const [id, hash] of Object.entries(doc.entries)) {
    if (typeof id !== 'string' || !id || !isPortableDoc(id)) return false
    if (typeof hash !== 'string' || !hash) return false
  }
  return true
}

// 读取到的清单统一成干净结构（去掉存储层的 _rev 等无关字段）。
const normalizeManifest = (doc) => {
  if (!isValidManifest(doc)) return null
  return {
    _id: SYNC_MANIFEST_ID,
    schema: SYNC_MANIFEST_SCHEMA,
    version: {
      ts: Number(doc.version.ts) || 0,
      device: String(doc.version.device || ''),
    },
    entries: { ...doc.entries },
    updatedAt: Number(doc.updatedAt) || Number(doc.version.ts) || 0,
  }
}

const deepEqual = (a, b) => canonicalJSON(a) === canonicalJSON(b)

const entriesEqual = (a, b) => deepEqual(isPlainObject(a) ? a : {}, isPlainObject(b) ? b : {})

const sortEntries = (entries) => {
  const out = {}
  for (const key of Object.keys(entries || {}).sort()) out[key] = entries[key]
  return out
}

// 所有可移植文档（排除清单等记账文档）的镜像内容哈希。
// options.host=true 时按宿主镜像文档本身计算（不再二次变换）。
const buildEntriesFromDocs = (docs, options = {}) => {
  const entries = {}
  for (const doc of docs || []) {
    if (!doc || typeof doc._id !== 'string') continue
    if (!isPortableDoc(doc._id)) continue
    entries[doc._id] = options.host ? hostMirrorHash(doc) : mirrorHash(doc, options)
  }
  return sortEntries(entries)
}

const entryIds = (entries) =>
  Object.keys(isPlainObject(entries) ? entries : {}).filter((id) => isPortableDoc(id))

const nextVersion = ({ prev, now = Date.now(), device, floorTs = 0 }) => {
  const prevTs = Number(prev?.version?.ts) || 0
  const floor = Number(floorTs) || 0
  const ts = Math.max(
    Math.floor(Number(now) || Date.now()),
    prevTs + 1,
    floor > 0 ? Math.floor(floor) + 1 : 0,
  )
  return { ts, device: String(device || '') }
}

const makeManifest = ({ version, entries, updatedAt }) => ({
  _id: SYNC_MANIFEST_ID,
  schema: SYNC_MANIFEST_SCHEMA,
  version: { ts: Number(version.ts) || 0, device: String(version.device || '') },
  entries: sortEntries(entries),
  updatedAt: Number(updatedAt) || Number(version.ts) || Date.now(),
})

module.exports = {
  SYNC_MANIFEST_ID,
  SYNC_MANIFEST_SCHEMA,
  compareVersion,
  sameVersion,
  isValidManifest,
  normalizeManifest,
  deepEqual,
  entriesEqual,
  sortEntries,
  buildEntriesFromDocs,
  entryIds,
  nextVersion,
  makeManifest,
  mirrorPayload,
  mirrorHash,
  canonicalJSON,
  sortDeep,
  clone,
  isPlainObject,
}
