// 从本机 Chromium 系浏览器里读 localStorage 的值。
//
// 与 browser-cookies.js 的分工：Cookie 走 SQLite（值可能被钥匙串加密），
// localStorage 走 LevelDB（`<profile>/Local Storage/leveldb`，Chromium 只加密 Cookie
// 和密码，localStorage 的值是明文），所以这里不碰钥匙串，只做「解容器」：
//   1. `.ldb`：LevelDB 的 SSTable（footer → index block → data block，block 内 key 前缀压缩）
//   2. `.log`：写前日志（32KB 一块、7 字节记录头，背后是 WriteBatch）
//   3. 两类文件里的 block / batch 都可能被 Snappy（Chrome 默认）或 Zstd 压过
//
// 为什么需要它：DeepSeek 的平台登录态（userToken）存在 platform.deepseek.com 的
// localStorage 里，不是 Cookie，用户以前只能在 DevTools 里手抄。
//
// 回顾一下 Chromium 的存储编码（LocalStorageDatabase）：
//   key   = "_" + origin + "\x00" + （0x00 表示 Latin-1 / 0x01 表示 UTF-16 的编码前缀）+ 名称
//   value = 同上编码前缀 + 内容
// 老版本（M66 之前）没有编码前缀，整段按 UTF-8；这里按第一个字节兜底。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { decompress: zstdDecompress } = require('fzstd')
const { chromium } = require('./browser-cookies')

// 单个 leveldb 文件的上限：正常浏览器 10~30MB，超过这个量级说明选到了奇怪的东西，
// 读进来只会白吃内存（还是要解压，等于白算一遍）
const MAX_FILE_BYTES = 96 * 1024 * 1024
const LEVELDB_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb])
const FOOTER_SIZE = 48
const LOG_BLOCK_SIZE = 32 * 1024
const LOG_HEADER_SIZE = 7

// ============ Snappy ============

// Snappy 的「块格式」：解压逻辑很短，没必要为它引原生依赖（preload 只装纯 JS 依赖）。
// 三种 copy 类型都按字节逐个回填，因为 offset 可能小于拷贝长度（重叠拷贝）。
const snappyDecompress = (input) => {
  let pos = 0
  let size = 0
  let shift = 0
  // 起始 varint 是解压后的总长度
  for (;;) {
    if (pos >= input.length || shift > 28) throw new Error('snappy: bad length header')
    const byte = input[pos++]
    size |= (byte & 0x7f) << shift
    shift += 7
    if (!(byte & 0x80)) break
  }
  const out = Buffer.allocUnsafe(size)
  let op = 0
  while (pos < input.length) {
    const tag = input[pos++]
    const type = tag & 0x03
    if (type === 0) {
      // 字面量：长度低位是 (tag >> 2) + 1，60~63 时后面再跟 1~4 字节的真实长度
      let len = tag >>> 2
      if (len < 60) {
        len += 1
      } else {
        const extra = len - 59
        len = 0
        for (let i = 0; i < extra; i++) {
          if (pos >= input.length) throw new Error('snappy: truncated literal length')
          len |= input[pos++] << (8 * i)
        }
        len = (len >>> 0) + 1
      }
      if (pos + len > input.length || op + len > size) throw new Error('snappy: literal out of range')
      input.copy(out, op, pos, pos + len)
      pos += len
      op += len
      continue
    }
    let len
    let offset
    if (type === 1) {
      if (pos >= input.length) throw new Error('snappy: truncated copy')
      len = ((tag >>> 2) & 0x07) + 4
      offset = ((tag >>> 5) << 8) | input[pos++]
    } else if (type === 2) {
      if (pos + 2 > input.length) throw new Error('snappy: truncated copy')
      len = (tag >>> 2) + 1
      offset = input[pos] | (input[pos + 1] << 8)
      pos += 2
    } else {
      if (pos + 4 > input.length) throw new Error('snappy: truncated copy')
      len = (tag >>> 2) + 1
      offset = input.readUInt32LE(pos)
      pos += 4
    }
    if (!offset || offset > op || op + len > size) throw new Error('snappy: copy out of range')
    for (let i = 0; i < len; i++) {
      out[op] = out[op - offset]
      op++
    }
  }
  if (op !== size) throw new Error('snappy: length mismatch')
  return out
}

// ============ LevelDB 基础格式 ============

// varint32/64（LevelDB 全用它）：最多 10 字节，解出来当 JS number 用（block 偏移在这个量级内）
const readVarint = (buf, offset) => {
  let value = 0
  let shift = 0
  let pos = offset
  for (;;) {
    if (pos >= buf.length || shift > 63) throw new Error('leveldb: bad varint')
    const byte = buf[pos++]
    value += (byte & 0x7f) * Math.pow(2, shift)
    shift += 7
    if (!(byte & 0x80)) return { value, next: pos }
  }
}

// block handle = { offset, size }，两个 varint 连着写
const readHandle = (buf, offset) => {
  const off = readVarint(buf, offset)
  const size = readVarint(buf, off.next)
  return { handle: { offset: off.value, size: size.value }, next: size.next }
}

// 块尾：1 字节压缩类型 + 4 字节 crc（crc 不校验，坏块交给上层 try/catch 跳过）
const readBlock = (buf, handle) => {
  const { offset, size } = handle
  if (offset < 0 || size < 0 || offset + size + 5 > buf.length) throw new Error('leveldb: block out of range')
  const raw = buf.subarray(offset, offset + size)
  const type = buf[offset + size]
  if (type === 0) return raw
  if (type === 1) return snappyDecompress(raw)
  if (type === 2) return Buffer.from(zstdDecompress(raw))
  throw new Error(`leveldb: unsupported compression ${type}`)
}

// block 内条目：shared/非 shared/value 长度都是 varint，key 用「与上一条共享的前缀」压缩。
// 顺序扫一遍即可（restart 数组只影响随机读，这里不需要）。
//
// 注意：data block 里的 key 是 LevelDB 的 **internal key** = 用户键 + 8 字节
// `(sequence << 8) | type`（小端，type 0 = 删除墓碑 / 1 = 值）。浏览器在这里写的是
// 真实键名加 8 字节尾巴，不剥掉就会把 userToken 认成 "userToken\x01…"（实测踩过）。
// 墓碑的 value 为空，交给上层按「空值 = 已删除」处理。
const forEachEntry = (block, visit) => {
  if (block.length < 4) return
  const restarts = block.readUInt32LE(block.length - 4)
  const end = block.length - 4 - restarts * 4
  if (end <= 0) return
  let pos = 0
  let lastKey = Buffer.alloc(0)
  while (pos < end) {
    const shared = readVarint(block, pos)
    const nonShared = readVarint(block, shared.next)
    const valueLen = readVarint(block, nonShared.next)
    pos = valueLen.next
    if (shared.value > lastKey.length || pos + nonShared.value + valueLen.value > end) return
    const key = Buffer.concat([lastKey.subarray(0, shared.value), block.subarray(pos, pos + nonShared.value)])
    pos += nonShared.value
    const value = block.subarray(pos, pos + valueLen.value)
    pos += valueLen.value
    lastKey = key
    // 键长不足 8 字节说明不是标准 internal key（比如 index block 的分隔键），原样交出去
    if (key.length > 8) visit(key.subarray(0, key.length - 8), value)
    else visit(key, value)
  }
}

// SSTable：footer 里有两个 block handle（metaindex / index），index 的每个值是一个 data block 的 handle
const forEachSstEntry = (buf, visit) => {
  if (buf.length < FOOTER_SIZE) return
  const footer = buf.subarray(buf.length - FOOTER_SIZE)
  if (!footer.subarray(40, 48).equals(LEVELDB_MAGIC)) throw new Error('leveldb: bad magic')
  const indexHandle = readHandle(footer, readHandle(footer, 0).next).handle
  const indexBlock = readBlock(buf, indexHandle)
  forEachEntry(indexBlock, (_key, value) => {
    let handle
    try {
      handle = readHandle(value, 0).handle
    } catch {
      return
    }
    forEachEntry(readBlock(buf, handle), visit)
  })
}

// 写前日志：每 32KB 一块，块内是 [crc(4) len(2) type(1) payload]，大记录跨块拼起来（FIRST/MIDDLE/LAST）
const forEachLogBatch = (buf, visit) => {
  let pos = 0
  let pending = []
  while (pos + LOG_HEADER_SIZE <= buf.length) {
    const blockLeft = LOG_BLOCK_SIZE - (pos % LOG_BLOCK_SIZE)
    if (blockLeft < LOG_HEADER_SIZE) {
      pos += blockLeft
      continue
    }
    const length = buf.readUInt16LE(pos + 4)
    const type = buf[pos + 6]
    if (type === 0) {
      // 块尾的零填充
      pos += blockLeft
      continue
    }
    if (length > blockLeft - LOG_HEADER_SIZE) break
    const start = pos + LOG_HEADER_SIZE
    const chunk = buf.subarray(start, start + length)
    if (type === 1) {
      visit(chunk)
      pending = []
    } else if (type === 2) {
      pending = [chunk]
    } else if (type === 3) {
      pending.push(chunk)
    } else if (type === 4) {
      pending.push(chunk)
      visit(Buffer.concat(pending))
      pending = []
    }
    pos = start + length
  }
}

// WriteBatch：8 字节 sequence + 4 字节 count，之后每条 [type(1) keylen key vallen value]
const forEachBatchEntry = (batch, visit) => {
  if (batch.length < 12) return
  let pos = 12
  while (pos < batch.length) {
    const kind = batch[pos++]
    const keyLen = readVarint(batch, pos)
    pos = keyLen.next
    if (pos + keyLen.value > batch.length) return
    const key = batch.subarray(pos, pos + keyLen.value)
    pos += keyLen.value
    // 删除记录没有 value 段（LevelDB 的 WriteBatch 只在 type=1 时写值长度）
    if (kind !== 1) {
      visit(key, null)
      continue
    }
    const valueLen = readVarint(batch, pos)
    pos = valueLen.next
    if (pos + valueLen.value > batch.length) return
    const value = batch.subarray(pos, pos + valueLen.value)
    pos += valueLen.value
    visit(key, value)
  }
}

// ============ Chromium localStorage 键值 ============

const decodeStoredString = (buf) => {
  if (!buf || !buf.length) return ''
  const enc = buf[0]
  // 前缀语义（与直觉相反，别写反）：0x00 = UTF-16LE，0x01 = 8 位编码。
  // 0x01 的名字叫 Latin-1，但实际上多数站点存的是 UTF-8，所以先按 UTF-8 解，
  // 只有字节序列不是合法 UTF-8 时才退回 Latin-1（逐字节映射，不会丢内容）。
  if (enc === 0) return buf.subarray(1).toString('utf16le')
  if (enc === 1) {
    const body = buf.subarray(1)
    const utf8 = body.toString('utf8')
    return Buffer.from(utf8, 'utf8').equals(body) ? utf8 : body.toString('latin1')
  }
  // 没有编码前缀的旧格式：整段当 UTF-8
  return buf.toString('utf8')
}

// key → { origin, name }。认不出形状（不是 "_origin" 开头）返回 null。
const decodeStorageKey = (key) => {
  if (key.length < 3 || key[0] !== 0x5f) return null
  const nul = key.indexOf(0x00, 1)
  if (nul < 0) return null
  const origin = key.subarray(1, nul).toString('utf8')
  const rest = key.subarray(nul + 1)
  if (!origin) return null
  const name = rest.length && rest[0] <= 1 ? decodeStoredString(rest) : rest.toString('utf8')
  return { origin, name }
}

const normalizeOrigin = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/\/+$/, '')

// origin 可能是 https://host、https://host:8080，甚至 file://；这里只比对 host 段
const originMatches = (origin, wanted) => {
  const got = normalizeOrigin(origin)
  return wanted.some((w) => got === w || got.startsWith(`${w}:`))
}

const readFileMaybeLocked = (file) => {
  try {
    return fs.readFileSync(file)
  } catch (e) {
    // 浏览器正在写这个 log 时 Windows 可能拒绝直接读：复制一份再读（macOS/Linux 不会走到）
    if (!/^E(BUSY|PERM|ACCES|AGAIN|USERS)$/.test(String(e && e.code))) throw e
    const tmp = path.join(os.tmpdir(), `agentdeck-ls-${process.pid}-${path.basename(file)}`)
    fs.copyFileSync(file, tmp)
    try {
      return fs.readFileSync(tmp)
    } finally {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 读一个 leveldb 目录，把命中 (origin, name) 的值交给 onMatch。
 *
 * 覆盖顺序：先按编号扫 `.ldb`（旧数据），再扫 `.log`（新写入）——同一个键后写的覆盖先写的，
 * 所以用户刚登录完（只写进 log、还没 compaction）时能拿到最新值。
 */
const readLevelDbDir = (dir, wanted, onMatch) => {
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return false
  }
  const tables = names.filter((n) => n.endsWith('.ldb')).sort()
  const logs = names.filter((n) => n.endsWith('.log')).sort()
  if (!tables.length && !logs.length) return false
  let read = false
  for (const name of [...tables, ...logs]) {
    const file = path.join(dir, name)
    let buf
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue
      buf = readFileMaybeLocked(file)
    } catch (e) {
      console.warn(`[subscriptions] 读取 localStorage 文件失败（${name}）:`, e.message)
      continue
    }
    read = true
    const visit = (key, value) => {
      const decoded = decodeStorageKey(key)
      if (!decoded) return
      if (!wanted.keys.includes(decoded.name)) return
      if (!originMatches(decoded.origin, wanted.origins)) return
      // value 为 null（写前日志里的删除）或空 Buffer（SSTable 里的墓碑）都表示「这个键没了」：
      // 真实空字符串是 1 字节编码前缀（0x01），不会长这样。按删除上报，让上层抹掉旧值。
      const empty = !value || !value.length
      onMatch({
        origin: decoded.origin,
        key: decoded.name,
        value: empty ? null : decodeStoredString(value),
      })
    }
    try {
      if (name.endsWith('.log')) forEachLogBatch(buf, (batch) => forEachBatchEntry(batch, visit))
      else forEachSstEntry(buf, visit)
    } catch (e) {
      // 单个文件坏了不影响其它文件（Chrome 正在写的 log 可能是半截记录）
      console.warn(`[subscriptions] 解析 localStorage 文件失败（${name}）:`, e.message)
    }
  }
  return read
}

// 用户手选目录 / 单测数据根的三种可能：数据根、profile 目录、leveldb 目录本身
const dirsUnder = (dir) => {
  const resolved = path.resolve(chromium.expandHome(String(dir || '')))
  const out = []
  if (path.basename(resolved) === 'leveldb' && path.basename(path.dirname(resolved)) === 'Local Storage') {
    out.push(resolved)
  }
  for (const { db } of chromium.localStorageDirs(resolved)) out.push(db)
  return out
}

/**
 * 在本机 Chromium 系浏览器里找 localStorage 里的值。
 *
 * @param {object} [options]
 * @param {string[]} [options.origins] 目标 origin（host 或带协议的 URL 都行）
 * @param {string[]} [options.keys] 目标键名（空列表直接返回，不会退化成读全部）
 * @param {string[]} [options.customDirs] 用户手选的目录（优先级最高）
 * @param {string} [options.preferredBrowser] 上次命中的浏览器显示名
 * @param {Array<{name:string, root:string}>} [options.sources] 直接指定数据根（单测注入用）
 * @returns {{ values: Array<{browser:string,origin:string,key:string,value:string}>, scanned: string[] }}
 */
const findLocalStorage = ({
  origins = [],
  keys = [],
  customDirs = [],
  preferredBrowser = '',
  sources = [],
} = {}) => {
  const wanted = {
    origins: (Array.isArray(origins) ? origins : []).map(normalizeOrigin).filter(Boolean),
    keys: (Array.isArray(keys) ? keys : []).map(String).filter(Boolean),
  }
  const scanned = []
  const found = new Map() // `${browser}|${origin}|${key}` -> 最新值
  if (!wanted.origins.length || !wanted.keys.length) return { values: [], scanned }

  const scan = (browser, dirs) => {
    const label = String(browser || '') || 'unknown'
    scanned.push(label)
    for (const dir of dirs) {
      readLevelDbDir(dir, wanted, (hit) => {
        const key = `${label}|${hit.origin}|${hit.key}`
        // value 为 null = 删除墓碑：后写的删除要压掉先前文件里的旧值
        if (hit.value === null) found.delete(key)
        else found.set(key, { browser: label, origin: hit.origin, key: hit.key, value: hit.value })
      })
    }
    return dirs.length > 0
  }

  // 1) 手选目录：用户明确指定的位置先试
  for (const dir of Array.isArray(customDirs) ? customDirs : []) {
    const dirs = dirsUnder(dir)
    if (dirs.length) scan(chromium.displayName(dir), dirs)
  }

  // 2) 单测注入的数据根（同样支持数据根 / profile / leveldb 目录三种层级）
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source) continue
    const dirs = dirsUnder(source.root)
    if (dirs.length) scan(source.name, dirs)
  }

  // 3) 已知浏览器清单：上次命中的排最前。命中即止 —— 每多扫一个 profile 就要解压几十 MB。
  //    自动发现（扫描 ~/Library/Application Support 下 1500+ 目录，实测 330ms）只在清单全都没
  //    命中时才跑，正常路径（Chrome 里登录过）不应该付这笔钱。
  const preferred = String(preferredBrowser || '').trim().toLowerCase()
  const known = chromium.sources
    .map((source) => ({ name: source.name, root: chromium.rootOf(source) }))
    .filter((c) => c.root && chromium.exists(c.root))
    .sort((a, b) => (a.name.toLowerCase() === preferred ? 0 : 1) - (b.name.toLowerCase() === preferred ? 0 : 1))
  for (const candidate of known) {
    if (found.size) break
    const dirs = chromium.localStorageDirs(candidate.root).map((d) => d.db)
    if (!dirs.length) continue
    scan(candidate.name, dirs)
  }

  // 4) 自动发现清单之外的 Chromium 系应用（壳浏览器 / Electron 应用）
  if (!found.size) {
    const discovered = chromium
      .discoverRoots()
      .map((root) => ({ name: chromium.displayName(root), root }))
      .filter((c) => !known.some((k) => path.resolve(k.root) === path.resolve(c.root)))
      .sort((a, b) => (a.name.toLowerCase() === preferred ? 0 : 1) - (b.name.toLowerCase() === preferred ? 0 : 1))
    for (const candidate of discovered) {
      if (found.size) break
      const dirs = chromium.localStorageDirs(candidate.root).map((d) => d.db)
      if (!dirs.length) continue
      scan(candidate.name, dirs)
    }
  }

  return { values: [...found.values()], scanned }
}

module.exports = {
  findLocalStorage,
  // 单测直接用
  snappyDecompress,
  forEachEntry,
  forEachSstEntry,
  forEachLogBatch,
  forEachBatchEntry,
  readLevelDbDir,
  decodeStorageKey,
  decodeStoredString,
  normalizeOrigin,
}
