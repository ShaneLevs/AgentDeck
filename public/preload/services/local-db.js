// 共享本地文档库：uTools preload 与桌面 sidecar 读写同一份 `~/.capypara/db/`。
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
const { isPortableDoc, SYNC_MANIFEST_ID } = require('./portable-docs')
const {
  buildEntriesFromDocs,
  normalizeManifest,
  makeManifest,
  nextVersion,
} = require('./sync-manifest')

const MAX_DOC_BYTES = 1024 * 1024
const RUNTIME_ID_DOC = 'runtime_id'

// 写钩子：uTools 版用它把可移植文档同步到 utools.db；桌面 sidecar 不安装。
let _writeHook = null

const setWriteHook = (fn) => {
  _writeHook = typeof fn === 'function' ? fn : null
}

// 静默应用模式：utools-sync 用云端清单覆盖本地时，写入既不推进本地清单版本，
// 也不触发写钩子（避免拉取过程中再次触发 reconcile / 镜像）。
let _syncApplyingDepth = 0

const withSyncApplying = (fn) => {
  _syncApplyingDepth += 1
  try {
    return fn()
  } finally {
    _syncApplyingDepth -= 1
  }
}

const isSyncApplying = () => _syncApplyingDepth > 0

const notifyWrite = (op, value) => {
  if (!_writeHook || isSyncApplying()) return
  try {
    _writeHook(op, value)
  } catch (e) {
    console.error(`[local-db] 写钩子失败: ${e && e.message ? e.message : e}`)
  }
}

// ==================== 数据目录 ====================
// 默认 ~/.capypara（与 .claude / .dsh / .codex 等 agent 配置同层）。
// 环境变量给测试与特殊部署用，历史变量名由 legacy.readEnv 依次回退。

const sleepSync = (ms) => {
  try {
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, ms)
  } catch (e) {
    const end = Date.now() + ms
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

/**
 * 递归复制并逐文件校验（大小 + SHA-256；符号链接比对目标），任何一步失败都抛出，
 * 调用方据此保留旧目录、不删除原数据。
 */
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
      const link = fs.readlinkSync(src)
      fs.symlinkSync(link, dest)
      if (fs.readlinkSync(dest) !== link) throw new Error(`复制后软链不一致: ${src}`)
      continue
    }
    fs.copyFileSync(src, dest)
    const a = fs.statSync(src).size
    const b = fs.statSync(dest).size
    if (a !== b) throw new Error(`复制后大小不一致: ${src} (${a} != ${b})`)
    if (sha256File(src) !== sha256File(dest)) throw new Error(`复制后校验不一致: ${src}`)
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

const MIGRATE_LOCK_NAME = '.capypara.migrate.lock'
const MIGRATE_LOCK_STALE_MS = 30 * 1000
const MIGRATE_LOCK_TIMEOUT_MS = 2500

const acquireMigrateLock = (home) => {
  const file = path.join(home, MIGRATE_LOCK_NAME)
  const deadline = Date.now() + MIGRATE_LOCK_TIMEOUT_MS
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600)
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() })) } catch (e) { /* diagnostics */ }
      fs.closeSync(fd)
      return () => {
        try { fs.unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') console.error(`[local-db] 释放迁移锁失败: ${e.message}`) }
      }
    } catch (e) {
      if (e.code !== 'EEXIST') {
        console.error(`[local-db] 创建迁移锁失败: ${e.message}`)
        return null
      }
      try {
        const st = fs.statSync(file)
        if (Date.now() - st.mtimeMs > MIGRATE_LOCK_STALE_MS) {
          fs.unlinkSync(file)
          continue
        }
      } catch (e2) {
        if (e2.code === 'ENOENT') continue
      }
      if (Date.now() >= deadline) return null
      sleepSync(20)
    }
  }
}

const legacyDataDirCandidates = (home) =>
  (legacy.LEGACY_DATA_DIR_NAMES || [legacy.LEGACY_DATA_DIR_NAME])
    .map((name) => path.join(home, name))
    .filter((dir) => {
      try { return fs.statSync(dir).isDirectory() } catch (e) { return false }
    })

const moveShellAside = (target) => {
  const stamp = Math.floor(Date.now() / 1000)
  for (let n = 0; n < 100; n++) {
    const aside = `${target}.pre-migrate-${stamp}${n ? `-${n}` : ''}`
    if (fs.existsSync(aside)) continue
    fs.renameSync(target, aside)
    return aside
  }
  throw new Error('找不到可用的 .pre-migrate-* 名字')
}

/**
 * 上一代数据目录 → `~/.capypara`（只在 uTools 渠道生效：桌面版的 Rust 壳
 * 在 setup() 里已先搬过，这里会看到目标目录已存在并直接跳过）。
 *
 * 来源按新到旧依次检查：`.agentdeck`（3.x）、`.ccconfig`（2.x）。只迁第一个存在的。
 *
 * - 目标已有数据（`db/`、`runtime.json` 或 `client.json`）：跳过，不覆盖、不合并、不删旧目录。
 * - 目标存在但只是残壳（早期启动只写了一把 crypto.key 之类）：整体挪到
 *   `<target>.pre-migrate-<unix 秒>` 后再正常迁移，避免用户升级后看到空库。
 * - 同卷：rename 一次搬完，旧目录自然消失。
 * - 跨卷 / 权限等 rename 失败：复制到临时目录并逐文件校验（大小 + SHA-256），
 *   通过后原子改名为目标目录，再删除旧目录；任何一步失败都保留旧目录并回退旧目录。
 * - 跨进程迁移锁避免桌面版与 uTools 同时迁移；拿不到锁时本次不迁移，继续用旧目录。
 */
const migrateLegacyDataDir = (target) => {
  if (legacy.readEnv('dataDir')) return { skipped: true, reason: 'env' }
  const home = os.homedir()
  const sources = legacyDataDirCandidates(home)
  if (sources.length === 0) return { skipped: true, reason: 'no-legacy' }
  const legacyDir = sources[0]

  const release = acquireMigrateLock(home)
  if (!release) {
    if (dataDirHasData(target)) return { skipped: true, reason: 'exists' }
    return { skipped: true, reason: 'lock-busy', fallbackDir: legacyDir }
  }

  let migrated = false
  let method = 'rename'
  let tempDir = ''
  try {
    if (fs.existsSync(target)) {
      if (dataDirHasData(target)) return { skipped: true, reason: 'exists' }
      try {
        const aside = moveShellAside(target)
        console.log(`[local-db] 目标数据目录只有空壳，已挪到 ${aside} 后再迁移`)
      } catch (e) {
        console.error(
          `[local-db] 目标数据目录 ${target} 不完整，但挪开失败（${e.message}）；` +
            `本次不迁移，继续使用旧目录 ${legacyDir}`,
        )
        return { skipped: true, reason: 'partial-blocked', fallbackDir: legacyDir }
      }
    }

    try {
      fs.renameSync(legacyDir, target)
      migrated = true
      method = 'rename'
      console.log(`[local-db] 已迁移数据目录 ${legacyDir} → ${target}（rename）`)
    } catch (e) {
      console.error(`[local-db] rename 数据目录失败（${e.message}），改为复制：${legacyDir} → ${target}`)
      tempDir = `${target}.migrating-${process.pid}-${Math.floor(Date.now() / 1000)}`
      try {
        fs.rmSync(tempDir, { recursive: true, force: true })
        copyDirVerified(legacyDir, tempDir)
        fs.renameSync(tempDir, target)
        migrated = true
        method = 'copy'
        console.log(`[local-db] 已复制校验数据目录 ${legacyDir} → ${target}`)
      } catch (e2) {
        console.error(
          `[local-db] 复制数据目录失败：${e2.message}；旧目录 ${legacyDir} 保留，本次继续使用旧目录`,
        )
        try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch (e3) { /* ignore */ }
        // 目标可能是本次之前创建的残壳已被挪走；清理半截目标，避免下次误判已有数据
        if (!dataDirHasData(target)) {
          try { fs.rmSync(target, { recursive: true, force: true }) } catch (e4) {
            console.error(`[local-db] 清理未完成的迁移目录 ${target} 失败：${e4.message}`)
          }
        }
        return { skipped: true, reason: 'copy-failed', fallbackDir: legacyDir }
      }
    }

    if (migrated && method === 'copy') {
      try {
        fs.rmSync(legacyDir, { recursive: true, force: true })
        console.log(`[local-db] 迁移校验完成，已删除旧数据目录 ${legacyDir}`)
      } catch (e) {
        console.error(
          `[local-db] 已复制到 ${target}，但删除旧目录 ${legacyDir} 失败：${e.message}；旧目录保留，可手动清理`,
        )
      }
    }
    return { skipped: false, method, legacyDir }
  } finally {
    if (release) release()
  }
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
  // 复制失败、残壳挪不开或迁移锁被占用时，继续用旧目录（数据可读），下次启动重试。
  // 不能回落到 target：那里可能只有空壳，用户会看到空库。
  _dataDir = result.fallbackDir || target
  return _dataDir
}

const dbDir = () => path.join(dataDir(), 'db')

const ensureDir = () => {
  const dir = dbDir()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

// ==================== 跨进程共享锁 ====================
// 桌面端与 uTools 端可能同时写同一数据目录：保护「读当前清单 → 重算 entries /
// 推进 version → 写回清单」以及 pull 的「复核本地清单 → 应用云端快照 → 写本地清单」。
// 锁文件 `~/.capypara/sync.lock`，open(..., 'wx') 原子创建；超时清理陈旧锁。
// 同步等待很短（默认 1.5s），超时后仍然执行回调：entries 每次从磁盘重算，
// 版本在锁内基于最新值递增，并发下最终状态仍能收敛。

const SYNC_LOCK_NAME = 'sync.lock'
const SYNC_LOCK_STALE_MS = 10 * 1000
const SYNC_LOCK_DEFAULT_TIMEOUT_MS = 1500

const lockFile = () => path.join(dataDir(), SYNC_LOCK_NAME)

const acquireSyncLock = ({ timeoutMs = SYNC_LOCK_DEFAULT_TIMEOUT_MS, staleMs = SYNC_LOCK_STALE_MS } = {}) => {
  const file = lockFile()
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  for (;;) {
    try {
      fs.mkdirSync(dataDir(), { recursive: true, mode: 0o700 })
      const fd = fs.openSync(file, 'wx', 0o600)
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }))
      } catch (e) { /* 锁内容只用于排查 */ }
      fs.closeSync(fd)
      return () => {
        try {
          fs.unlinkSync(file)
        } catch (e) {
          if (e.code !== 'ENOENT') console.error(`[local-db] 释放同步锁失败: ${e.message}`)
        }
      }
    } catch (e) {
      if (e.code !== 'EEXIST') {
        console.error(`[local-db] 创建同步锁失败: ${e.message}`)
        return null
      }
      try {
        const st = fs.statSync(file)
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(file)
          continue
        }
      } catch (e2) {
        if (e2.code === 'ENOENT') continue
      }
      if (Date.now() >= deadline) return null
      sleepSync(15)
    }
  }
}

// 返回 { acquired, value }；拿不到锁时 acquired=false 但仍执行 fn。
const withSyncLock = (fn, options = {}) => {
  const release = acquireSyncLock(options)
  const acquired = !!release
  try {
    return { acquired, value: fn(acquired) }
  } finally {
    if (release) release()
  }
}

/**
 * 文档文件名（不含目录）：可读 slug + `_id` 的 sha1 前 12 位。
 *
 * 命名迁移与文件修复都按它计算，所以「把 `_id` 改成新前缀」时必须把文件也搬到
 * 新名字上，不能只改 JSON 里的 `_id` 而留下旧文件名——`allDocs()` 按文件枚举，
 * 残留的旧文件会被当成另一份文档再次读出来。
 */
const canonicalDocName = (id) => {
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
  return `${slug}-${hash}.json`
}

const docFile = (id) => path.join(dbDir(), canonicalDocName(id))

/**
 * 扫描 db 目录，返回 `[{ name, file, doc }]`。
 *
 * 以文件内容里的 `_id` 为准（文件名只保证唯一与可读），无法解析的文件跳过。
 */
const listDocFiles = () => {
  let names = []
  try {
    names = fs.readdirSync(dbDir())
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[local-db] 读取文档目录失败: ${e.message}`)
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue // 跳过 .DS_Store、残留 .tmp 等
    const file = path.join(dbDir(), name)
    let doc
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      console.error(`[local-db] 跳过无法解析的文档文件 ${name}: ${e.message}`)
      continue
    }
    if (!doc || typeof doc._id !== 'string') continue
    out.push({ name, file, doc })
  }
  return out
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

// ==================== 本地同步清单 ====================
// 每次可移植文档成功写入/删除后推进 `sync_manifest`：
// entries 从磁盘实际文档重算，version.ts 单调递增（max(now, prev+1, floor+1)）。
// 清单自身写回走低层写入，不再触发推进或写钩子。

const portableDocsOnDisk = () => {
  const seen = new Map()
  for (const entry of listDocFiles()) {
    const doc = entry.doc
    if (!doc || typeof doc._id !== 'string') continue
    if (!isPortableDoc(doc._id)) continue
    if (!seen.has(doc._id)) seen.set(doc._id, doc)
  }
  return [...seen.values()]
}

const writeSyncManifestRaw = (manifest) => {
  const stored = clone(manifest)
  if (!stored || typeof stored !== 'object') return null
  stored._id = SYNC_MANIFEST_ID
  const cur = readDoc(SYNC_MANIFEST_ID)
  delete stored._rev
  stored._rev = nextRev(cur && cur._rev)
  const file = docFile(SYNC_MANIFEST_ID)
  try {
    writeDocFile(file, stored)
    dropStaleFiles(SYNC_MANIFEST_ID, file)
  } catch (e) {
    console.error(`[local-db] 写入同步清单失败: ${e.message}`)
    return null
  }
  return stored
}

// 从磁盘重算 entries 并推进一个版本（迁移收尾/损坏修复也用它）。
const advanceSyncManifest = ({ floorTs = 0 } = {}) => {
  const { value } = withSyncLock(() => {
    const prev = readDoc(SYNC_MANIFEST_ID)
    const entries = buildEntriesFromDocs(portableDocsOnDisk())
    const version = nextVersion({
      prev: normalizeManifest(prev) || prev,
      device: getNativeId(),
      floorTs,
    })
    const manifest = makeManifest({ version, entries, updatedAt: version.ts })
    return writeSyncManifestRaw(manifest)
  })
  return value ? normalizeManifest(value) : null
}

const readSyncManifest = () => normalizeManifest(readDoc(SYNC_MANIFEST_ID))

// pull 时把本地清单写成与云端完全一致（不带本地 _rev 旧值）；调用方负责加锁/静默。
const writeSyncManifest = (manifest) => {
  const normalized = normalizeManifest(manifest)
  if (!normalized) return null
  const stored = writeSyncManifestRaw(normalized)
  return stored ? normalizeManifest(stored) : null
}

/**
 * 按 `_id` 找到磁盘上的文档文件（返回绝对路径）。
 *
 * 先试规范文件名（正常路径，O(1)）；只有在本进程还没确认过「目录里没有名字不规范
 * 的历史文件」时才扫一遍目录按内容匹配。扫描由 `repairDocFileNames()` 在启动期
 * 做完一次并把 `namesVerified` 置真，之后普通 `get()` 不会再走全目录扫描。
 */
let namesVerified = false

const findDocFile = (id) => {
  const file = docFile(id)
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && parsed._id === id) return file
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[local-db] 读取文档 ${id} 失败: ${e.message}`)
  }
  if (namesVerified) return null
  for (const entry of listDocFiles()) {
    if (entry.doc._id === id) return entry.file
  }
  return null
}

// 每次都从磁盘读：另一个进程（uTools / 桌面 sidecar）可能刚刚改过同一文档
const readDoc = (id) => {
  const file = findDocFile(id)
  if (!file) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && parsed._id === id) return parsed
    console.error(`[local-db] 文件名与 _id 不一致，忽略 ${file}`)
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`[local-db] 读取文档 ${id} 失败: ${e.message}`)
    }
  }
  return null
}

/**
 * 把同一个 `_id` 的其他文件名清掉（只保留刚写的规范名）。
 *
 * 迁移把 `_id` 换成新前缀后，旧文件名的文件必须先消失，否则 `allDocs()` 会把它
 * 当成第二份文档读回来。`keep` 是刚写完的规范文件，永远不删。
 */
const dropStaleFiles = (id, keep) => {
  for (const entry of listDocFiles()) {
    if (entry.doc._id !== id || entry.file === keep) continue
    try {
      fs.unlinkSync(entry.file)
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`[local-db] 删除旧文件名 ${entry.name} 失败：${e.message}`)
    }
  }
}

/**
 * 把目录里所有文档文件名归一到 `canonicalDocName(_id)`。
 *
 * 幂等：名字已经规范时零操作。目标名已存在时保留目标文件（规范名更可信），
 * 只删掉名字不对的那份；文件名不匹配但内容相同的重复档一并收敛。
 */
const repairDocFileNames = () => {
  let renamed = 0
  let removed = 0
  for (const entry of listDocFiles()) {
    const want = canonicalDocName(entry.doc._id)
    if (entry.name === want) continue
    const dest = path.join(dbDir(), want)
    try {
      if (fs.existsSync(dest)) {
        // 规范名那一份已经在了：丢弃名字不对的这份，避免同一 `_id` 两份文件
        fs.unlinkSync(entry.file)
        removed += 1
        continue
      }
      fs.renameSync(entry.file, dest)
      renamed += 1
    } catch (e) {
      console.error(`[local-db] 修正文档文件名 ${entry.name} → ${want} 失败：${e.message}`)
    }
  }
  // 扫过一遍之后目录里不会再有「名字不对」的文件，`findDocFile` 可以走快路径
  namesVerified = true
  if (renamed || removed) {
    console.log(`[local-db] 文档文件名归一：重命名 ${renamed} 个、删除重复 ${removed} 个`)
  }
  return { renamed, removed }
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
  const file = docFile(id)
  try {
    writeDocFile(file, stored)
    // 旧文件名一旦存在，allDocs() 会把它当成第二份文档读出来 → 写完就把它们清掉
    dropStaleFiles(id, file)
  } catch (e) {
    return { error: true, name: 'io_error', message: e.message, id }
  }
  if (!isSyncApplying() && isPortableDoc(id)) advanceSyncManifest()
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
  const file = docFile(id)
  try {
    writeDocFile(file, stored)
    dropStaleFiles(id, file)
  } catch (e) {
    return { error: true, name: 'io_error', message: e.message, id }
  }
  if (!isSyncApplying() && isPortableDoc(id)) advanceSyncManifest()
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
  // 删该 `_id` 的所有文件（含名字不规范的历史文件），否则旧文件会被 allDocs() 再读回来
  const file = findDocFile(id)
  const targets = file ? [file] : []
  for (const entry of listDocFiles()) {
    if (entry.doc._id === id && !targets.includes(entry.file)) targets.push(entry.file)
  }
  try {
    for (const target of targets) fs.unlinkSync(target)
  } catch (e) {
    if (e.code !== 'ENOENT') return { error: true, name: 'io_error', message: e.message, id }
  }
  if (!isSyncApplying() && isPortableDoc(id)) advanceSyncManifest()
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
  for (const entry of listDocFiles()) {
    const parsed = entry.doc
    if (prefix && !parsed._id.startsWith(prefix)) continue
    // 同一个 `_id` 只返回一份（规范名那份优先）：名字不规范的历史文件会在
    // repairDocFileNames() 里被收敛，这里再做一层去重，避免它短暂暴露成两份。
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
  const cached =
    get(RUNTIME_ID_DOC) ||
    get(legacy.AGENTDECK_RUNTIME_ID_DOC) ||
    get(legacy.CCCONFIG_RUNTIME_ID_DOC) ||
    get(legacy.RUNTIME_ID_DOC)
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
  withSyncApplying,
  isSyncApplying,
  withSyncLock,
  readSyncManifest,
  writeSyncManifest,
  advanceSyncManifest,
  syncLockPath: lockFile,
  dataDir,
  migrateLegacyDataDir,
  dataDirHasData,
  canonicalDocName,
  repairDocFileNames,
  dbDir,
  flushNow,
  MAX_DOC_BYTES,
  RUNTIME_ID_DOC,
}
