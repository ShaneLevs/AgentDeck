// 读密钥路径的只读性冒烟测试：node tests/smoke-crypto-readonly-test.cjs
//
// 事故背景：crypto.js 的读路径（decrypt / readKey）曾在密钥缺失时顺手生成 crypto.key，
// 于是任何一次「只读探测」都会在 ~/.capypara 留下一个只有 crypto.key 的残壳；
// 数据目录迁移随后把「目标已存在」当成用户已经跑过新版，直接跳过，升级后配置、统计、
// 订阅全空。下面用沙箱 HOME 证明读路径零副作用，创建只发生在确实要加密时。
//
// HOME 是进程级环境变量，所以每个用例都起一个子进程跑。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const CRYPTO = path.join(ROOT, 'public/preload/services/crypto.js')
const LOCAL_DB = path.join(ROOT, 'public/preload/services/local-db.js')
const legacy = require(path.join(ROOT, 'public/preload/services/legacy.js'))

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}

/** 文件树指纹：相对路径 + 类型 + 内容摘要，任何新增/删除/改写都会变。 */
const treeOf = (dir) => {
  const out = []
  const walk = (base, rel) => {
    let entries
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch (e) {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(base, entry.name)
      const key = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out.push(`d ${key}`)
        walk(abs, key)
      } else if (entry.isSymbolicLink()) {
        out.push(`l ${key} -> ${fs.readlinkSync(abs)}`)
      } else {
        const body = fs.readFileSync(abs)
        out.push(`f ${key} ${body.length} ${require('node:crypto').createHash('sha256').update(body).digest('hex').slice(0, 16)}`)
      }
    }
  }
  walk(dir, '')
  return out
}

// 子进程里跑一段脚本；脚本用 JSON 输出结果，异常也转成 JSON（断言留在父进程）
const runIn = (home, script, extraEnv = {}) => {
  const wrapper = `
const home = ${JSON.stringify(home)}
try {
  const result = (() => { ${script} })()
  console.log(JSON.stringify({ ok: true, result }))
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e && e.code, message: String(e && e.message || e) }))
}
`
  const res = spawnSync(process.execPath, ['-e', wrapper], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      CAPYPARA_DATA_DIR: '',
      AGENTDECK_DATA_DIR: '',
      CCCONFIG_DATA_DIR: '',
      CCSWITCH_DATA_DIR: '',
      ...extraEnv,
    },
  })
  if (res.status !== 0) throw new Error(res.stderr || `probe failed: ${res.status}`)
  return JSON.parse(res.stdout.trim().split('\n').pop())
}

// ==================== 1. 空 HOME：只读调用前后文件树完全一致 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-crypto-readonly-'))
  const before = treeOf(home)

  const out = runIn(home, `
    const crypto = require(${JSON.stringify(CRYPTO)})
    // 模拟「本地库模式」：密钥落点就是数据目录
    globalThis.__CAPYPARA_USE_LOCAL_DB__ = true
    const results = {}
    // 缺密钥的 v3 密文：必须有明确错误码，而不是空串或新密钥
    try { results.decrypt = crypto.decrypt('v3:' + '0'.repeat(32) + ':' + '0'.repeat(32)) }
    catch (e) { results.decryptCode = e.code }
    try { results.readKey = crypto.readKey() }
    catch (e) { results.readKeyCode = e.code }
    results.tryReadKey = crypto.tryReadKey()
    // 明文与 v2 固定盐密文不需要本机密钥，读它们也不该建目录
    results.plain = crypto.decrypt('sk-plain-text')
    results.empty = crypto.decrypt('')
    try { results.safe = crypto.decryptSafe('v3:' + '0'.repeat(32) + ':' + '0'.repeat(32)) }
    catch (e) { results.safeCode = e.code }
    return results
  `)

  ok(out.ok, `空 HOME 只读探测不抛未捕获异常（got=${JSON.stringify(out)}）`)
  ok(out.result.decryptCode === 'ENOKEY', `decrypt 缺密钥抛 ENOKEY（got=${out.result.decryptCode}）`)
  ok(out.result.readKeyCode === 'ENOKEY', `readKey 缺密钥抛 ENOKEY（got=${out.result.readKeyCode}）`)
  ok(out.result.tryReadKey === null, `tryReadKey 缺密钥返回 null（got=${JSON.stringify(out.result.tryReadKey)}）`)
  ok(out.result.plain === 'sk-plain-text', '明文原样返回')
  ok(out.result.empty === '', '空值原样返回')
  ok(out.result.safe === '', `decryptSafe 缺密钥给空串（got=${JSON.stringify(out.result.safe)}）`)

  const after = treeOf(home)
  ok(after.length === before.length, `空 HOME 前后文件树条目数一致（${before.length} → ${after.length}）`)
  ok(JSON.stringify(after) === JSON.stringify(before), `空 HOME 前后文件树完全一致（${JSON.stringify(after)}）`)
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 2. 迁移成功之后才允许出现新密钥 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-crypto-after-migrate-'))
  const legacyDir = path.join(home, legacy.LEGACY_DATA_DIR_NAME)
  fs.mkdirSync(path.join(legacyDir, 'db'), { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'runtime.json'), '{}')

  const out = runIn(home, `
    globalThis.__CAPYPARA_USE_LOCAL_DB__ = true
    const localDb = require(${JSON.stringify(LOCAL_DB)})
    const crypto = require(${JSON.stringify(CRYPTO)})
    const dir = localDb.dataDir()
    const beforeEncrypt = require('node:fs').existsSync(require('node:path').join(dir, 'crypto.key'))
    const cipher = crypto.encrypt('sk-after-migrate')
    const afterEncrypt = require('node:fs').existsSync(require('node:path').join(dir, 'crypto.key'))
    return {
      dir,
      beforeEncrypt,
      afterEncrypt,
      plain: crypto.decrypt(cipher),
      legacyExists: require('node:fs').existsSync(${JSON.stringify(legacyDir)}),
    }
  `)

  ok(out.ok, `迁移后加密路径可用（got=${JSON.stringify(out)}）`)
  const target = path.join(home, '.capypara')
  ok(out.result.dir === target, `数据目录已迁到 ~/.capypara（got=${out.result.dir}）`)
  ok(out.result.legacyExists === false, '旧目录已搬走')
  ok(out.result.beforeEncrypt === false, '迁移完成时还没有密钥文件（读路径没有偷偷建）')
  ok(out.result.afterEncrypt === true, '第一次 encrypt 之后才出现 crypto.key')
  ok(out.result.plain === 'sk-after-migrate', '新密钥能解回同一明文')
  const mode = fs.statSync(path.join(target, 'crypto.key')).mode & 0o777
  ok((mode & 0o077) === 0, `密钥文件仅本人可读写（mode=${mode.toString(8)}）`)
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 3. 迁移失败（残壳挪不开）时读路径仍不创建密钥 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-crypto-blocked-'))
  const legacyDir = path.join(home, legacy.LEGACY_DATA_DIR_NAME)
  fs.mkdirSync(path.join(legacyDir, 'db'), { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'crypto.key'), 'a'.repeat(64))
  fs.writeFileSync(path.join(legacyDir, 'runtime.json'), '{}')
  // 目标只有一把密钥：残壳。把 home 设成只读后，rename 这个残壳会 EACCES
  const target = path.join(home, '.capypara')
  fs.mkdirSync(target)
  fs.writeFileSync(path.join(target, 'crypto.key'), 'b'.repeat(64))

  const legacyTree = treeOf(legacyDir)
  fs.chmodSync(home, 0o500)
  let out
  try {
    out = runIn(home, `
      globalThis.__CAPYPARA_USE_LOCAL_DB__ = true
      const localDb = require(${JSON.stringify(LOCAL_DB)})
      return { dataDir: localDb.dataDir() }
    `)
  } finally {
    fs.chmodSync(home, 0o700)
  }

  ok(out.ok, `挪不开残壳时不抛异常（got=${JSON.stringify(out)}）`)
  if (out.result) {
    const resolved = out.result.dataDir
    if (resolved === legacyDir) {
      ok(true, '残壳挪不开时回退到旧目录')
      ok(!fs.existsSync(path.join(target, 'db')), '回退时不落到空壳目标上')
      ok(JSON.stringify(treeOf(legacyDir)) === JSON.stringify(legacyTree), '回退时旧目录完全没被改动')
    } else {
      // 以 root 等有权限的身份跑时 rename 会成功：此时必须真的迁移完，不能停在空壳
      ok(resolved === target, `有权限时迁到 ~/.capypara（got=${resolved}）`)
      ok(fs.existsSync(path.join(target, 'db')), '有权限时目标目录已有真实 db/')
    }
  }
  fs.rmSync(home, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
