// 统一 DB 访问入口，按存储策略分流：
//
// 需要同步的文档（portable-docs.js 白名单）才允许落到 `window.utools.db`；
// 不需要同步的本地专属文档（订阅凭证、用量统计/缓存、机器档偏好等）只写本地库
// `~/.agentdeck/db`，即使本地库初始化失败也绝不回退到 uTools 同步库。
//
// 三种运行态：
//   - 本地库正常（__AGENTDECK_USE_LOCAL_DB__ === true）：所有文档走本地库，
//     可同步文档再由 utools-sync 镜像到宿主库。
//   - 本地库不可用（=== false）：可同步文档可临时使用宿主库；本地专属文档的
//     读取视为不存在、写入抛 LOCAL_DB_UNAVAILABLE（调用方暂停保存并提示用户）。
//   - 未设置（单测 / usage-worker 直接 require service 模块）：沿用注入的
//     `window.utools.db`（内存 mock / worker 写队列 stub），保持既有测试语义。
const { isPortableDoc, isLocalOnlyDoc, isSyncDoc } = require('./portable-docs')

const LOCAL_UNAVAILABLE_CODE = 'local_db_unavailable'

const local = () => require('./local-db')

// 走 legacy.readGlobal：旧版注入的全局名也能认
const localState = () => require('./legacy').readGlobal('useLocalDb')
const useLocal = () => localState() === true

const localUnavailableError = (id) => {
  const err = new Error(`本地数据库不可用，拒绝写入本地专属文档: ${id || ''}`)
  err.code = LOCAL_UNAVAILABLE_CODE
  return err
}

const isLocalUnavailable = (err) => !!err && err.code === LOCAL_UNAVAILABLE_CODE

// 本地专属文档当前是否允许写入：
//   true（本地库正常）或 undefined（单测 mock / worker）→ 允许；
//   false（本地库初始化失败）→ 不允许，必须跳过或抛错，禁止转写宿主同步库。
const canWriteLocalOnly = () => localState() !== false

const hostDb = () => {
  if (typeof window !== 'undefined' && window.utools && window.utools.db) return window.utools.db
  return null
}

const backendFor = (id) => {
  const state = localState()
  if (state === true) return local().db
  if (state === false) {
    // 只有需要同步的文档才允许在本地库不可用时落到云同步库
    if (isPortableDoc(id)) {
      const host = hostDb()
      if (host) return host
    }
    throw localUnavailableError(id)
  }
  const host = hostDb()
  if (host) return host
  throw localUnavailableError(id)
}

// 兼容旧调用：不带 ID 的后端只返回当前主后端（本地库正常时是本地库，
// 否则是宿主库；测试 mock 语义不变）。业务读写请走下面的按 ID 分流方法。
const backend = () => {
  const state = localState()
  if (state === true) return local().db
  if (state === false) {
    const host = hostDb()
    if (host) return host
    throw localUnavailableError('')
  }
  const host = hostDb()
  if (host) return host
  throw localUnavailableError('')
}

const get = (id) => {
  const key = String(id)
  // 本地库不可用时，本地专属文档不允许从宿主同步库读出旧数据（视为不存在）
  if (localState() === false && isLocalOnlyDoc(key)) return null
  return backendFor(key).get(key)
}

const put = (doc) => {
  const id = doc && typeof doc === 'object' ? doc._id : undefined
  const key = typeof id === 'string' ? id : ''
  if (localState() === false && !isSyncDoc(key)) throw localUnavailableError(key)
  return backendFor(key).put(doc)
}

const remove = (idOrDoc, rev) => {
  const isDoc = idOrDoc && typeof idOrDoc === 'object'
  const key = String(isDoc ? idOrDoc._id : idOrDoc || '')
  if (localState() === false && !isSyncDoc(key)) throw localUnavailableError(key)
  return backendFor(key).remove(idOrDoc, rev)
}

const allDocs = (arg) => {
  const state = localState()
  if (state === true) return local().db.allDocs(arg)
  const host = hostDb()
  if (!host) throw localUnavailableError('')
  const docs = host.allDocs(arg) || []
  if (state !== false) return docs
  // 降级态只暴露可同步文档，避免把宿主里历史遗留的本地专属文档当成可用数据
  if (Array.isArray(arg)) {
    return docs.filter((doc) => doc && isPortableDoc(doc._id))
  }
  const prefix = typeof arg === 'string' ? arg : ''
  return docs.filter((doc) => doc && isPortableDoc(doc._id) && (!prefix || doc._id.startsWith(prefix)))
}

// 迁移/导入专用：本地库忽略 _rev 强制写入；mock 环境退化为普通 put。
// 降级态下本地专属文档同样拒绝写入。
const putForce = (doc) => {
  const id = doc && typeof doc === 'object' ? doc._id : undefined
  const key = typeof id === 'string' ? id : ''
  if (localState() === false) {
    if (!isSyncDoc(key)) throw localUnavailableError(key)
    const host = hostDb()
    if (!host) throw localUnavailableError(key)
    return host.put(doc)
  }
  return useLocal() ? local().putForce(doc) : backendFor(key).put(doc)
}

const getNativeId = () =>
  useLocal()
    ? local().getNativeId()
    : window.utools.getNativeId()

// 渲染层白名单后端：同样经过存储策略分流，不能绕过本地专属限制。
// 正常本地模式下全部落本地库；降级态下可同步文档走宿主库、本地专属文档拒绝写入。
const rendererBackend = {
  get,
  put,
  remove,
  allDocs,
}

module.exports = {
  backend,
  get,
  put,
  remove,
  allDocs,
  putForce,
  getNativeId,
  useLocal,
  isSyncDoc,
  isLocalOnlyDoc,
  canWriteLocalOnly,
  isLocalUnavailable,
  LOCAL_UNAVAILABLE_CODE,
  rendererBackend,
}
