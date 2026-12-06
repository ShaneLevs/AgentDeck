// 共享本地文档库：uTools preload 与桌面 sidecar 读写同一份 `~/.agentdeck/db/`。
//
// 存储形态沿用桌面版既有实现：`<slug>-<sha1(id) 前 12 位>.json`，一个文档一个文件。
// 不直接拿文档 ID 当文件名：ID 片段可能来自用户配置，含 `/`、`:`、中文、`..` 都合法；
// macOS 默认的大小写/Unicode 规范化不敏感卷上，slug 只负责可读性，哈希负责唯一性，
// 真正的 `_id` 以文件内容为准。
//
// 读写语义对齐 uTools DB：_rev 冲突校验、单文档 1MB 上限。
// 与旧桌面 shim 的差异：不做进程内缓存、不做防抖，每次读写直接落盘——
// 两个应用进程可能同时访问同一批文件，写穿才能让另一边立刻看到。
// 写入用临时文件 + rename 原子替换；目录 0700、文档 0600。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const legacy = require('./legacy')

const MAX_DOC_BYTES = 1024 * 1024
const RUNTIME_ID_DOC = 'agentdeck_runtime_id'

// 写钩子：uTools 版用它把可移植文档同步到 utools.db；桌面 sidecar 不安装。
let _writeHook = null

const setWriteHook = (fn) => {
  _writeHook = typeof fn === 'function' ? fn : null
}

const notifyWrite = (op, value) => {
  if (!_writeHook) return
  try {
    _writeHook(op, value)
  } catch (e) {
    console.error(`[local-db] 写钩子失败: ${e && e.message ? e.message : e}`)
  }
}

// ==================== 数据目录 ====================
// 默认 ~/.agentdeck（与 .claude / .dsh / .codex 等 agent 配置同层）。
// 环境变量给测试与特殊部署用，历史变量名由 legacy.readEnv 依次回退。

// 递归复制并逐文件校验大小；任何一步失败都抛出，调用方据此保留旧目录。
const copyDirVerified = (from, to) => {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name)
    const dest = path.join(to, entry.name)
    if (entry.isDirectory()) {
      copyDirVerified(src, dest)
      continue
    }
    if (entry.isSymbolicLink()) {
      // 按链接本身复制：跟随目标可能复制出越界文件或无限递归
      fs.symlinkSync(fs.readlinkSync(src), dest)
      continue
    }
    fs.copyFileSync(src, dest)
    const a = fs.statSync(src).size
    const b = fs.statSync(dest).size
    if (a !== b) throw new Error(`复制后大小不一致: ${src} (${a} != ${b})`)
  }
}

/**
 * 目录里是否已经有真正的数据（不是只留一个空壳或一把密钥）。
 * 判据与 `src-tauri/src/main.rs` 的 `data_dir_has_data()` 保持一致。
 */
const dataDirHasData = (dir) => {
  const isDir = (name) => {
    try { return fs.statSync(path.join(dir, name)).isDirectory() } catch (e) { return false }
  }
  const isFile = (name) => {
    try { return fs.statSync(path.join(dir, name)).isFile() } catch (e) { return false }
  }
  return isDir('db') || isFile('runtime.json') || isFile('client.json')
}

/**
 * 上一代数据目录 → `~/.agentdeck`（只在 uTools 渠道生效：桌面版的 Rust 壳
 * 在 setup() 里已先搬过，这里会看到目标目录已存在并直接跳过）。
 *
 * - 目标已有数据（`db/`、`runtime.json` 或 `client.json`）：跳过，不覆盖、不合并。
 * - 目标存在但只是残壳（早期启动只写了一把 crypto.key 之类）：整体挪到
 *   `<target>.pre-migrate-<unix 秒>` 后再正常迁移，避免用户升级后看到空库。
 * - 同卷：rename 一次搬完。
 * - 跨卷 / 权限等 rename 失败：递归复制 + 校验，全部成功后才删旧目录；
 *   任何一步失败都保留旧目录并记日志。
 */
const migrateLegacyDataDir = (target) => {
  if (legacy.readEnv('dataDir')) return { skipped: true, reason: 'env' }
  const home = os.homedir()
  const legacyDir = path.join(home, legacy.LEGACY_DATA_DIR_NAME)
  if (!fs.existsSync(legacyDir) || !fs.statSync(legacyDir).isDirectory()) {
    return { skipped: true, reason: 'no-legacy' }
  }
  if (fs.existsSync(target)) {
    if (dataDirHasData(target)) return { skipped: true, reason: 'exists' }
    // 残壳：先整体挪开再迁。挪不动就放弃本次迁移（宁可继续用旧目录，也不静默给空库）
    const aside = `${target}.pre-migrate-${Math.floor(Date.now() / 1000)}`
    try {
      fs.renameSync(target, aside)
      console.log(`[local-db] 目标数据目录只有空壳，已挪到 ${aside} 后再迁移`)
    } catch (e) {
      console.error(
        `[local-db] 目标数据目录 ${target} 不完整，但挪开失败（${e.message}）；` +
          `本次不迁移，继续使用旧目录 ${legacyDir}`,
      )
      return { skipped: true, reason: 'partial-blocked' }
    }
  }

  try {
    fs.renameSync(legacyDir, target)
    console.log(`[local-db] 已迁移数据目录 ${legacyDir} → ${target}（rename）`)
    return { skipped: false, method: 'rename' }
  } catch (e) {
    console.error(`[local-db] rename 数据目录失败（${e.message}），改为复制：${legacyDir} → ${target}`)
  }

  try {
    copyDirVerified(legacyDir, target)
  } catch (e) {
    console.error(
      `[local-db] 复制数据目录失败：${e.message}；旧目录 ${legacyDir} 保留，本次继续使用旧目录`,
    )
    // 半截副本里可能已经有 db/，留着会让下次启动误判「目标已有数据」而跳过迁移。
    // 目标是这里自己建的（走到这一步时它原本不存在或是被挪走的残壳），删掉是安全的。
    try {
      fs.rmSync(target, { recursive: true, force: true })
    } catch (e2) {
      console.error(`[local-db] 清理未完成的迁移目录 ${target} 失败：${e2.message}`)
    }
    return { skipped: true, reason: 'copy-failed' }
  }
  try {
    fs.rmSync(legacyDir, { recursive: true, force: true })
    console.log(`[local-db] 已迁移数据目录 ${legacyDir} → ${target}（复制后删除旧目录）`)
  } catch (e) {
    console.error(
      `[local-db] 已复制到 ${target}，但删除旧目录 ${legacyDir} 失败：${e.message}；旧目录保留，可手动清理`,
    )
  }
  return { skipped: false, method: 'copy' }
}

// 只解析一次：迁移与目录创建必须基于同一个结果，否则先读到旧目录再写到新目录
let _dataDir = null
const dataDir = () => {
  if (_dataDir) return _dataDir
  const override = legacy.readEnv('dataDir')
  if (override) {
    _dataDir = override
    return _dataDir
  }
  const home = os.homedir()
  const target = path.join(home, legacy.DATA_DIR_NAME)
  const result = migrateLegacyDataDir(target)
  // 复制失败、或残壳挪不开导致本次没迁移时，继续用旧目录（数据可读），下次启动重试。
  // 不能回落到 target：那里只有空壳，用户会看到空库。
  _dataDir = result.reason === 'copy-failed' || result.reason === 'partial-blocked'
    ? path.join(home, legacy.LEGACY_DATA_DIR_NAME)
    : target
  return _dataDir
}

const dbDir = () => path.join(dataDir(), 'db')

const ensureDir = () => {
  const dir = dbDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

const docFile = (id) => {
  const hash = crypto
    .createHash('sha1')
    .update(String(id), 'utf8')
    .digest('hex')
    .slice(0, 12)
  const slug =
    String(id)
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'doc'
  return path.join(dbDir(), `${slug}-${hash}.json`)
}

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value))

const nextRev = (prevRev) => {
  const n = prevRev ? parseInt(String(prevRev).split('-')[0], 10) + 1 : 1
  return `${Number.isFinite(n) ? n : 1}-${crypto.randomBytes(8).toString('hex')}`
}

const writeDocFile = (file, doc) => {
  ensureDir()
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file) // 原子替换，避免进程被打断时留下半截文件
    // 库里含 AES 加密后的 API Key 与网关 key，收紧为仅本人可读
    try {
      fs.chmodSync(file, 0o600)
    } catch (e) {
      /* 非 unix 文件系统忽略 */
    }
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch (e2) {
      /* 忽略 */
    }
    throw e
  }
}

// 每次都从磁盘读：另一个进程（uTools / 桌面 sidecar）可能刚刚改过同一文档
const readDoc = (id) => {
  try {
    const parsed = JSON.parse(fs.readFileSync(docFile(id), 'utf8'))
    if (parsed && parsed._id === id) return parsed
    if (parsed && typeof parsed._id === 'string') {
      console.error(`[local-db] 文件名哈希撞车，忽略 ${parsed._id}`)
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`[local-db] 读取文档 ${id} 失败: ${e.message}`)
    }
  }
  return null
}

const get = (id) => {
  const doc = readDoc(String(id))
  return doc ? clone(doc) : null
}

const put = (doc) => {
  if (!doc || typeof doc !== 'object' || typeof doc._id !== 'string' || !doc._id) {
    return { error: true, name: 'bad_request', message: 'doc._id 必须是非空字符串' }
  }
  const id = doc._id
  let size = 0
  try {
    size = Buffer.byteLength(JSON.stringify(doc), 'utf8')
  } catch (e) {
    return { error: true, name: 'bad_request', message: `文档无法序列化: ${e.message}`, id }
  }
  if (size > MAX_DOC_BYTES) {
    return { error: true, name: 'too_large', message: `文档 ${size} 字节，超过 1MB 上限`, id }
  }

  const cur = readDoc(id)
  if (cur && cur._rev && doc._rev !== cur._rev) {
    return {
      error: true,
      name: doc._rev ? 'conflict' : 'missing_rev',
      message: doc._rev ? 'Document update conflict' : '更新已有文档必须提供 _rev',
      id,
    }
  }

  const rev = nextRev(cur && cur._rev)
  const stored = clone(doc)
  stored._rev = rev
  try {
    writeDocFile(docFile(id), stored)
  } catch (e) {
    return { error: true, name: 'io_error', message: e.message, id }
  }
  notifyWrite('put', stored)
  return { ok: true, id, rev }
}

// 忽略 _rev 的写入，仅用于迁移/导入（旧库文档的 rev 与本地库无关）
const putForce = (doc) => {
  if (!doc || typeof doc !== 'object' || typeof doc._id !== 'string' || !doc._id) {
    return { error: true, name: 'bad_request', message: 'doc._id 必须是非空字符串' }
  }
  const id = doc._id
  let size = 0
  try {
    size = Buffer.byteLength(JSON.stringify(doc), 'utf8')
  } catch (e) {
    return { error: true, name: 'bad_request', message: `文档无法序列化: ${e.message}`, id }
  }
  if (size > MAX_DOC_BYTES) {
    return { error: true, name: 'too_large', message: `文档 ${size} 字节，超过 1MB 上限`, id }
  }
  const cur = readDoc(id)
  const stored = clone(doc)
  delete stored._rev
  stored._rev = nextRev(cur && cur._rev)
  try {
    writeDocFile(docFile(id), stored)
  } catch (e) {
    return { error: true, name: 'io_error', message: e.message, id }
  }
  notifyWrite('put', stored)
  return { ok: true, id, rev: stored._rev }
}

const remove = (idOrDoc, maybeRev) => {
  const isDoc = idOrDoc && typeof idOrDoc === 'object'
  const id = String(isDoc ? idOrDoc._id : idOrDoc || '')
  const rev = isDoc ? idOrDoc._rev : maybeRev
  if (!id) return { error: true, name: 'bad_request', message: '缺少 _id' }
  const cur = readDoc(id)
  if (!cur) return { error: true, name: 'not_found', message: '文档不存在', id }
  if (rev && cur._rev && rev !== cur._rev) {
    return { error: true, name: 'conflict', message: 'Document update conflict', id }
  }
  try {
    fs.unlinkSync(docFile(id))
  } catch (e) {
    if (e.code !== 'ENOENT') return { error: true, name: 'io_error', message: e.message, id }
  }
  notifyWrite('remove', id)
  return { ok: true, id }
}

// 对齐 uTools：无参返回全部、字符串按 ID 前缀过滤、数组按 ID 取
const allDocs = (arg) => {
  if (Array.isArray(arg)) {
    const docs = []
    for (const id of arg) {
      const doc = readDoc(String(id))
      if (doc) docs.push(clone(doc))
    }
    return docs
  }
  const prefix = typeof arg === 'string' ? arg : ''
  const docs = []
  const seen = new Set()
  let names = []
  try {
    names = fs.readdirSync(dbDir())
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[local-db] 读取文档目录失败: ${e.message}`)
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue // 跳过 .DS_Store、残留 .tmp 等
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(dbDir(), name), 'utf8'))
    } catch (e) {
      console.error(`[local-db] 跳过无法解析的文档文件 ${name}: ${e.message}`)
      continue
    }
    if (!parsed || typeof parsed._id !== 'string') continue
    if (prefix && !parsed._id.startsWith(prefix)) continue
    if (seen.has(parsed._id)) continue
    seen.add(parsed._id)
    docs.push(clone(parsed))
  }
  return docs
}

// ==================== 设备 ID ====================
// 与桌面版既有算法保持一致：uTools 与桌面端必须算出同一个 nativeId，
// 所有 `_<nativeId>` 文档才能指向同一批数据。种子与旧文档名绝不能改。
const firstMacAddress = () => {
  const ifaces = os.networkInterfaces()
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (!info.internal && info.mac && info.mac !== '00:00:00:00:00:00') {
        return `${name}:${info.mac}`
      }
    }
  }
  return 'no-mac'
}

const getNativeId = () => {
  // 旧文档名只作只读回退：db-migrate 会把它们改名到 RUNTIME_ID_DOC。
  // 设备 ID 算出来的值必须与 2.x 一致，否则所有 `_<nativeId>` 文档都会孤儿化。
  const cached = get(RUNTIME_ID_DOC) || get(legacy.CCCONFIG_RUNTIME_ID_DOC) || get(legacy.RUNTIME_ID_DOC)
  if (cached && typeof cached.value === 'string' && cached.value) return cached.value

  const seed = `${os.hostname()}|${firstMacAddress()}|${legacy.NATIVE_ID_SEED_SUFFIX}`
  const value = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)
  putForce({ _id: RUNTIME_ID_DOC, value, createdAt: Date.now() })
  return value
}

// 写穿模式没有待落盘队列；保留给 sidecar 生命周期调用，行为为空操作
const flushNow = () => {}

module.exports = {
  db: { get, put, remove, allDocs },
  get,
  put,
  putForce,
  remove,
  allDocs,
  getNativeId,
  setWriteHook,
  dataDir,
  migrateLegacyDataDir,
  dataDirHasData,
  dbDir,
  flushNow,
  MAX_DOC_BYTES,
  RUNTIME_ID_DOC,
}
