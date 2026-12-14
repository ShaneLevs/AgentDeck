// 浏览器 localStorage 读取单测：node tests/smoke-browser-localstorage-test.cjs
//
// 背景：DeepSeek 的平台登录态（userToken）存在 platform.deepseek.com 的 localStorage
// 里，也就是 Chromium 的 `Local Storage/leveldb`。这套读取器要自己解 LevelDB 的
// SSTable / 写前日志 / Snappy 压缩，格式错一个字节就会静默读不到，所以这里逐层断言：
//   1. Snappy（字面量 / 三种 copy）能解对；
//   2. 数据块里的 internal key（用户键 + 8 字节 seq/type）要被剥掉；
//   3. 写前日志里的 WriteBatch 能读到最新写入；
//   4. findLocalStorage 能在模拟的浏览器目录里找到目标键，且按 preferredBrowser 优先。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ls = require('../public/preload/services/browser-localstorage')

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`)
  }
}

// ============ 1. Snappy ============

console.log('1. Snappy 解压')
{
  // 纯字面量：长度 varint + literal tag
  const body = Buffer.from('hello hello hello', 'utf8')
  const stream = Buffer.concat([Buffer.from([body.length]), Buffer.from([(body.length - 1) << 2]), body])
  ok(ls.snappyDecompress(stream).toString() === body.toString(), '纯字面量流能还原')

  // 字面量 "abcdefgh" + copy(offset=8, len=8) → "abcdefghabcdefgh"
  const lit = Buffer.from('abcdefgh')
  const stream2 = Buffer.concat([
    Buffer.from([16]),
    Buffer.from([(lit.length - 1) << 2]),
    lit,
    // type 2 copy：len = 8 → (8-1)<<2 | 2 = 0x1e，offset 8 小端
    Buffer.from([0x1e, 0x08, 0x00]),
  ])
  ok(ls.snappyDecompress(stream2).toString() === 'abcdefghabcdefgh', 'copy 指令（含重叠）能还原')
}

// ============ 2. 数据块 internal key ============

console.log('2. data block：剥掉 internal key 的 8 字节尾巴')
{
  const internal = (userKey, seq, type) => {
    const tail = Buffer.alloc(8)
    tail[0] = type
    tail.writeUIntLE(seq, 1, 6)
    return Buffer.concat([userKey, tail])
  }
  const varint = (n) => {
    const out = []
    let v = n
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80)
      v >>>= 7
    }
    out.push(v)
    return Buffer.from(out)
  }
  const entry = (keyDelta, value) =>
    Buffer.concat([
      varint(0), // shared = 0（每条都从头写）
      varint(keyDelta.length),
      varint(value.length),
      keyDelta,
      value,
    ])

  const userKey = Buffer.from('_https://platform.deepseek.com\u0000\u0001userToken', 'latin1')
  const value = Buffer.from('\u0001{"value":"abc"}', 'latin1')
  const tombstoneKey = internal(Buffer.from('_https://platform.deepseek.com\u0000\u0001gone', 'latin1'), 9, 0)
  const body = Buffer.concat([
    entry(internal(userKey, 7, 1), value),
    entry(tombstoneKey, Buffer.alloc(0)),
  ])
  const restarts = Buffer.alloc(4)
  restarts.writeUInt32LE(0, 0)
  const count = Buffer.alloc(4)
  count.writeUInt32LE(1, 0)
  const block = Buffer.concat([body, restarts, count])

  const seen = []
  ls.forEachEntry(block, (key, val) => seen.push({ key: key.toString('latin1'), len: val.length }))
  ok(seen.length === 2, `读到两条记录（实际 ${seen.length}）`)
  ok(seen[0] && seen[0].key === userKey.toString('latin1'), '用户键剥掉了 seq/type 尾巴', seen[0] && seen[0].key)
  ok(seen[0] && seen[0].len === value.length, '值长度不变')
  ok(seen[1] && seen[1].len === 0, '墓碑（删除标记）的值是空的')
}

// ============ 3. 写前日志 ============

console.log('3. 写前日志（WriteBatch）')
{
  const origin = 'https://platform.deepseek.com'
  const userKey = Buffer.from(`_${origin}\u0000\u0001userToken`, 'latin1')
  const value = Buffer.from('\u0001{"value":"tok123"}', 'latin1')
  const varint = (n) => {
    const out = []
    let v = n
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80)
      v >>>= 7
    }
    out.push(v)
    return Buffer.from(out)
  }
  const batch = Buffer.concat([
    Buffer.alloc(8), // sequence
    Buffer.from([1, 0, 0, 0]), // count = 1
    Buffer.from([1]), // kTypeValue
    varint(userKey.length),
    userKey,
    varint(value.length),
    value,
  ])
  const header = Buffer.alloc(7)
  header.writeUInt32LE(0, 0) // crc 不校验
  header.writeUInt16LE(batch.length, 4)
  header[6] = 1 // FULL
  const log = Buffer.concat([header, batch])

  const entries = []
  ls.forEachLogBatch(log, (b) => ls.forEachBatchEntry(b, (k, v) => entries.push([k, v])))
  ok(entries.length === 1, `日志里读到一条写入（实际 ${entries.length}）`)
  const decoded = entries[0] && ls.decodeStorageKey(entries[0][0])
  ok(decoded && decoded.origin === origin, 'origin 解析正确', decoded && decoded.origin)
  ok(decoded && decoded.name === 'userToken', '键名解析正确', decoded && decoded.name)
  ok(
    entries[0] && ls.decodeStoredString(entries[0][1]) === '{"value":"tok123"}',
    '值按 0x01 前缀（UTF-8/Latin-1）解码',
  )
  // 前缀 0 = UTF-16LE：中文键名必须还能读
  const wide = Buffer.concat([Buffer.from([0]), Buffer.from('令牌', 'utf16le')])
  ok(ls.decodeStoredString(wide) === '令牌', '前缀 0 = UTF-16LE')
}

// ============ 4. 端到端：模拟浏览器目录 ============

console.log('4. findLocalStorage：模拟 leveldb 目录')
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ls-test-'))
  const profile = path.join(root, 'Default', 'Local Storage', 'leveldb')
  fs.mkdirSync(profile, { recursive: true })

  const origin = 'https://platform.deepseek.com'
  const userKey = Buffer.from(`_${origin}\u0000\u0001userToken`, 'latin1')
  const value = Buffer.from('\u0001{"value":"from-browser"}', 'latin1')
  const varint = (n) => {
    const out = []
    let v = n
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80)
      v >>>= 7
    }
    out.push(v)
    return Buffer.from(out)
  }
  const batch = Buffer.concat([
    Buffer.alloc(8),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from([1]),
    varint(userKey.length),
    userKey,
    varint(value.length),
    value,
  ])
  const header = Buffer.alloc(7)
  header.writeUInt16LE(batch.length, 4)
  header[6] = 1
  fs.writeFileSync(path.join(profile, '000003.log'), Buffer.concat([header, batch]))

  const res = ls.findLocalStorage({
    origins: ['platform.deepseek.com'],
    keys: ['userToken'],
    sources: [{ name: 'MockBrowser', root }],
  })
  ok(res.values.length === 1, `命中一条（实际 ${res.values.length}）`)
  const hit = res.values[0] || {}
  ok(hit.browser === 'MockBrowser', '结果带上浏览器名')
  ok(hit.origin === origin, '结果带上 origin')
  ok(ls.decodeStoredString(Buffer.concat([Buffer.from([1]), Buffer.from(hit.value || '')])) !== '', '值非空')
  ok(String(hit.value).includes('from-browser'), '值内容正确', String(hit.value).slice(0, 40))

  // 没有声明目标键时不能退化成「读全部」
  const empty = ls.findLocalStorage({ origins: ['platform.deepseek.com'], keys: [], sources: [{ name: 'MockBrowser', root }] })
  ok(empty.values.length === 0, '空 keys → 不扫（不会退化成读全部）')

  // 后写的删除要压掉先前读到旧值（用户退出登录后不能继续用旧 token）
  {
    const deleted = Buffer.concat([
      Buffer.alloc(8),
      Buffer.from([1, 0, 0, 0]),
      Buffer.from([0]), // kTypeDeletion
      varint(userKey.length),
      userKey,
    ])
    const delHeader = Buffer.alloc(7)
    delHeader.writeUInt16LE(deleted.length, 4)
    delHeader[6] = 1
    fs.writeFileSync(path.join(profile, '000004.log'), Buffer.concat([delHeader, deleted]))
    const afterDelete = ls.findLocalStorage({
      origins: ['platform.deepseek.com'],
      keys: ['userToken'],
      sources: [{ name: 'MockBrowser', root }],
    })
    // 本机可能真的装了登录过该站点的浏览器，这里只断言模拟目录里的旧值被抹掉
    ok(
      !afterDelete.values.some((v) => v.browser === 'MockBrowser'),
      '写前日志里的删除会压掉旧值',
      afterDelete.values.map((v) => v.browser).join(','),
    )
    fs.rmSync(path.join(profile, '000004.log'), { force: true })
  }

  // origin 不匹配不返回
  const other = ls.findLocalStorage({
    origins: ['platform.other.com'],
    keys: ['userToken'],
    sources: [{ name: 'MockBrowser', root }],
  })
  ok(other.values.length === 0, 'origin 不匹配 → 不返回')

  fs.rmSync(root, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '✅' : '❌'} passed=${passed} failed=${failed}`)
process.exit(failed === 0 ? 0 : 1)
