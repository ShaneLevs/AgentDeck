// 数据目录搬迁冒烟测试：node tests/smoke-datadir-migrate-test.cjs
//
// 验证 local-db.js 的 migrateLegacyDataDir()（uTools 渠道没有 Rust 壳，必须由 JS 搬）：
//   1. 只有旧数据目录时，dataDir() 解析到 ~/.capypara，旧目录消失（rename）
//   2. 目标目录已存在：真的数据（db/ 等）跳过不合并；只有 crypto.key / 空目录 / 杂项
//      这类残壳则先挪到 .pre-migrate-* 再迁（残壳挪不开就回退旧目录）
//   3. 设了 CAPYPARA_DATA_DIR → 完全不动真实目录（测试与特殊部署）
//   4. 幂等：第二次启动什么都不做
//
// HOME 是进程级环境变量，所以每个用例都起一个子进程跑，避免互相污染。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const LOCAL_DB = path.join(ROOT, 'public/preload/services/local-db.js')
// 旧目录名与旧文档前缀都从 legacy.js 取：测试里不再重复写旧命名字面量
const legacy = require(path.join(ROOT, 'public/preload/services/legacy.js'))
const LEGACY_DIR = legacy.LEGACY_DATA_DIR_NAME
const OLD = legacy.CCCONFIG_DOC_ID_PREFIX

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}

// 子进程脚本：只打印 dataDir 与目录内容，断言留在父进程做
const probe = `
const path = require('node:path')
const localDb = require(${JSON.stringify(LOCAL_DB)})
console.log(JSON.stringify({ dataDir: localDb.dataDir(), dbDir: localDb.dbDir() }))
`

const runProbe = (home) => {
  const res = spawnSync(process.execPath, ['-e', probe], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      CAPYPARA_DATA_DIR: '',
      AGENTDECK_DATA_DIR: '',
      CCCONFIG_DATA_DIR: '',
      CCSWITCH_DATA_DIR: '',
    },
  })
  if (res.status !== 0) throw new Error(res.stderr || `probe failed: ${res.status}`)
  return JSON.parse(res.stdout.trim().split('\n').pop())
}

// 与 local-db.js 相同的文件名规则：可读 slug + id 的 sha1 前 12 位。
// 直接用 `_id` 当文件名会让 remove() 找不到旧档（它按哈希定位），测试就失真了。
const docFileName = (id) => {
  const hash = require('node:crypto').createHash('sha1').update(String(id), 'utf8').digest('hex').slice(0, 12)
  const slug = String(id).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'doc'
  return `${slug}-${hash}.json`
}

// 文件树指纹（相对路径 + 大小 + 内容摘要），用来断言「完全没被改动」
const listTree = (dir) => {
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
      } else {
        const body = fs.readFileSync(abs)
        out.push(`f ${key} ${body.length} ${require('node:crypto').createHash('sha256').update(body).digest('hex').slice(0, 16)}`)
      }
    }
  }
  walk(dir, '')
  return out
}

/** 造一份 2.x 形态的旧数据目录：真文档（哈希文件名）+ 密钥 + runtime.json */const seedLegacy = (home, docs) => {
  const dir = path.join(home, LEGACY_DIR)
  fs.mkdirSync(path.join(dir, 'db'), { recursive: true })
  for (const doc of docs) {
    fs.writeFileSync(path.join(dir, 'db', docFileName(doc._id)), JSON.stringify(doc))
  }
  fs.writeFileSync(path.join(dir, 'crypto.key'), 'a'.repeat(64))
  fs.writeFileSync(path.join(dir, 'runtime.json'), '{"nodePath":"/usr/bin/node"}')
  return dir
}

// 子进程脚本：加载完整 preload 入口（services.js），模拟 uTools 渠道
const preloadProbe = `
const store = new Map()
global.window = {
  utools: {
    getPath: () => require('node:os').homedir(),
    getNativeId: () => 'utools-host-id',
    shellOpenPath() {}, shellOpenExternal() {}, copyText() {},
    showOpenDialog: () => null,
    setFeature() {}, removeFeature() {}, getFeatures: () => [],
    onPluginEnter() {}, onPluginOut() {},
    db: {
      get: (id) => store.get(id) || null,
      put: (d) => { store.set(d._id, d); return { ok: true } },
      remove: (id) => { store.delete(id); return { ok: true } },
      allDocs: () => [...store.values()],
    },
  },
}
require(${JSON.stringify(path.join(ROOT, 'public/preload/services.js'))})
const localDb = require(${JSON.stringify(LOCAL_DB)})
console.log(JSON.stringify({
  dataDir: localDb.dataDir(),
  ids: localDb.allDocs().map((d) => d._id),
}))
`

// ==================== 1. rename 搬迁 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-rename-'))
  const legacy = seedLegacy(home, [
    { _id: OLD + 'common_providers', _rev: '1-a', providers: [{ name: 'P1' }] },
    { _id: OLD + 'runtime_id', _rev: '1-b', value: 'f'.repeat(32) },
  ])
  const out = runProbe(home)
  ok(out.dataDir === path.join(home, '.capypara'), `dataDir 指向 ~/.capypara（got=${out.dataDir}）`)
  ok(!fs.existsSync(legacy), '旧目录已消失（rename 成功）')
  ok(fs.existsSync(path.join(home, '.capypara', 'crypto.key')), '密钥随目录搬过去')
  ok(fs.existsSync(path.join(home, '.capypara', 'runtime.json')), 'runtime.json 随目录搬过去')
  const docs = fs.readdirSync(path.join(home, '.capypara', 'db'))
  ok(docs.length === 2, `文档数量完整（got=${docs.length} want=2）`)
  const content = JSON.parse(
    fs.readFileSync(path.join(home, '.capypara', 'db', docFileName(OLD + 'common_providers')), 'utf8'),
  )
  ok(content.providers?.[0]?.name === 'P1', '文档内容逐字节保留（此处只核对关键字段）')

  // 幂等：第二次启动不再搬动任何东西
  const before = fs.readdirSync(path.join(home, '.capypara', 'db')).sort()
  const again = runProbe(home)
  ok(again.dataDir === out.dataDir, '第二次启动 dataDir 不变')
  ok(
    JSON.stringify(fs.readdirSync(path.join(home, '.capypara', 'db')).sort()) === JSON.stringify(before),
    '第二次启动不重写文档（幂等）',
  )
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 2. 目标已存在：跳过，不合并 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-exists-'))
  const legacy = seedLegacy(home, [{ _id: OLD + 'old', _rev: '1-a', from: 'legacy' }])
  fs.mkdirSync(path.join(home, '.capypara', 'db'), { recursive: true })
  fs.writeFileSync(
    path.join(home, '.capypara', 'db', docFileName('new')),
    JSON.stringify({ _id: 'new', _rev: '1-b', from: 'new' }),
  )
  const out = runProbe(home)
  ok(out.dataDir === path.join(home, '.capypara'), 'dataDir 仍是 ~/.capypara')
  ok(fs.existsSync(legacy), '旧目录保留（不删除、不合并）')
  ok(
    fs.readdirSync(path.join(home, '.capypara', 'db')).join(',') === docFileName('new'),
    '新目录没有被旧文档污染',
  )
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 2b. 目标目录只有空壳（crypto.key）：挪开后正常迁移 ====================
// 真实升级路径里出现过这种状态：早期启动只在 ~/.capypara 写了一把 crypto.key，
// 没有 db/ → 旧逻辑会判定「目标已存在」直接跳过，用户升级后看到空库。
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-partial-'))
  const legacyDir = seedLegacy(home, [
    { _id: OLD + 'common_providers', _rev: '1-a', providers: [{ name: 'P1' }] },
    { _id: OLD + 'runtime_id', _rev: '1-b', value: 'f'.repeat(32) },
  ])
  // 目标目录只有一把密钥（模拟真实残留）
  const target = path.join(home, '.capypara')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'crypto.key'), 'b'.repeat(64))

  const out = runProbe(home)
  ok(out.dataDir === target, `残缺目标目录也迁到 ~/.capypara（got=${out.dataDir}）`)
  ok(!fs.existsSync(legacyDir), '旧目录已消失（残壳不挡迁移）')
  const docs = fs.readdirSync(path.join(target, 'db'))
  ok(docs.length === 2, `db/ 文档齐全（got=${docs.length} want=2）`)
  const aside = fs
    .readdirSync(home)
    .filter((name) => name.startsWith('.capypara.pre-migrate-'))
  ok(aside.length === 1, `残壳被挪到 .pre-migrate-<时间戳>（got=${JSON.stringify(aside)}）`)
  const asideKey = aside[0] && fs.readFileSync(path.join(home, aside[0], 'crypto.key'), 'utf8')
  ok(asideKey === 'b'.repeat(64), '被挪走的残目录里留着原来那把 crypto.key')
  // 迁移后真实密钥来自旧目录，不是残壳里那把假的
  const keyNow = fs.readFileSync(path.join(target, 'crypto.key'), 'utf8')
  ok(keyNow === 'a'.repeat(64), '迁移后用的是旧目录的密钥（不是残壳里的假密钥）')
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 2c. 目标只有空目录 / 杂项：同样挪开后迁移 ====================
for (const [tag, populate] of [
  ['empty', () => {}],
  ['junk', (target) => {
    fs.mkdirSync(path.join(target, 'logs'))
    fs.writeFileSync(path.join(target, '.DS_Store'), 'junk')
    fs.writeFileSync(path.join(target, 'notes.txt'), 'hello')
  }],
]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `capypara-datadir-${tag}-`))
  const legacyDir = seedLegacy(home, [
    { _id: OLD + 'common_providers', _rev: '1-a', providers: [{ name: 'P1' }] },
  ])
  const target = path.join(home, '.capypara')
  fs.mkdirSync(target, { recursive: true })
  populate(target)

  const out = runProbe(home)
  ok(out.dataDir === target, `[${tag}] 残壳不挡迁移（got=${out.dataDir}）`)
  ok(!fs.existsSync(legacyDir), `[${tag}] 旧目录已消失`)
  ok(fs.readdirSync(path.join(target, 'db')).length === 1, `[${tag}] db/ 文档齐全`)
  const aside = fs.readdirSync(home).filter((n) => n.startsWith('.capypara.pre-migrate-'))
  ok(aside.length === 1, `[${tag}] 残壳被挪到 .pre-migrate-*（got=${JSON.stringify(aside)}）`)
  if (aside[0] && tag === 'junk') {
    ok(fs.existsSync(path.join(home, aside[0], 'notes.txt')), `[${tag}] 残壳里的杂项文件被保留`)
  }
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 2d. 残壳挪不开：回退旧目录，不落到空库 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-blocked-'))
  const legacyDir = seedLegacy(home, [
    { _id: OLD + 'common_providers', _rev: '1-a', providers: [{ name: 'P1' }] },
  ])
  const target = path.join(home, '.capypara')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'crypto.key'), 'b'.repeat(64))

  const legacyBefore = JSON.stringify(listTree(legacyDir))
  // home 只读 → 既挪不动残壳，也建不了新目录
  fs.chmodSync(home, 0o500)
  let out
  try {
    out = runProbe(home)
  } finally {
    fs.chmodSync(home, 0o700)
  }

  if (out.dataDir === legacyDir) {
    ok(true, '残壳挪不开时回退旧目录')
    ok(!fs.existsSync(path.join(target, 'db')), '回退时不落到空壳目标上（不会看到空库）')
    ok(JSON.stringify(listTree(legacyDir)) === legacyBefore, '回退时旧目录内容完全没变')
  } else {
    // root 等有权限身份下 rename 会成功：此时必须真迁移完，不能停在空壳
    ok(out.dataDir === target, `有权限时迁到 ~/.capypara（got=${out.dataDir}）`)
    ok(fs.existsSync(path.join(target, 'db')), '有权限时目标目录已有真实 db/')
  }
  fs.rmSync(home, { recursive: true, force: true })
}

// ==================== 3. 显式数据目录：不动真实目录 ====================
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-env-'))
  const explicit = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-custom-'))
  const legacy = seedLegacy(home, [{ _id: OLD + 'old', _rev: '1-a' }])
  const res = spawnSync(process.execPath, ['-e', probe], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CAPYPARA_DATA_DIR: explicit },
  })
  const out = JSON.parse(res.stdout.trim().split('\n').pop())
  ok(out.dataDir === explicit, `显式 CAPYPARA_DATA_DIR 优先（got=${out.dataDir}）`)
  ok(fs.existsSync(legacy), '显式指定目录时不动旧数据目录')
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(explicit, { recursive: true, force: true })
}

// ==================== 4. 旧环境变量名仍被认（3.x 的 AGENTDECK_DATA_DIR / 2.x 的 CCCONFIG_DATA_DIR） ====================
{
  for (const [name, tag] of [['AGENTDECK_DATA_DIR', '3.x'], ['CCCONFIG_DATA_DIR', '2.x']]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `capypara-datadir-oldenv-${tag}-`))
    const explicit = fs.mkdtempSync(path.join(os.tmpdir(), `capypara-datadir-oldenv-${tag}-data-`))
    const res = spawnSync(process.execPath, ['-e', probe], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        CAPYPARA_DATA_DIR: '',
        AGENTDECK_DATA_DIR: '',
        CCCONFIG_DATA_DIR: '',
        CCSWITCH_DATA_DIR: '',
        [name]: explicit,
      },
    })
    const out = JSON.parse(res.stdout.trim().split('\n').pop())
    ok(out.dataDir === explicit, `旧变量 ${name} 作回退（got=${out.dataDir}）`)
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(explicit, { recursive: true, force: true })
  }
}

// ==================== 5. uTools 完整 preload 入口也走同一套搬迁 ====================
// 只用插件的用户没有 Rust 壳，数据目录与文档 ID 都必须由 JS 自己搬完。
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'capypara-datadir-preload-'))
  seedLegacy(home, [
    { _id: OLD + 'common_providers', _rev: '1-a', providers: [{ name: 'P1' }] },
    { _id: OLD + 'runtime_id', _rev: '1-b', value: 'f'.repeat(32) },
    { _id: OLD + 'locale_0123456789abcdef0123456789abcdef', _rev: '1-c', locale: 'en-US' },
    { _id: 'extra_field_keys', _rev: '1-d', keys: ['FOO'] },
  ])
  const res = spawnSync(process.execPath, ['-e', preloadProbe], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      CAPYPARA_DATA_DIR: '',
      AGENTDECK_DATA_DIR: '',
      CCCONFIG_DATA_DIR: '',
      CCSWITCH_DATA_DIR: '',
      CAPYPARA_LOCALE: '',
    },
  })
  if (res.status !== 0) throw new Error(res.stderr || `preload probe failed: ${res.status}`)
  const out = JSON.parse(res.stdout.trim().split('\n').pop())
  ok(out.dataDir === path.join(home, '.capypara'), `完整 preload 也落到 ~/.capypara（got=${out.dataDir}）`)
  ok(!fs.existsSync(path.join(home, LEGACY_DIR)), '旧目录已消失')
  // 装载 services.js 还会写出网关配置 / 同步状态等运行期文档，只断言种子文档
  const expected = [
    'common_providers',
    'runtime_id',
    'locale_0123456789abcdef0123456789abcdef',
    'extra_field_keys',
  ]
  ok(expected.every((id) => out.ids.includes(id)), `种子文档全部迁到新 ID（got=${JSON.stringify(out.ids)}）`)
  ok(
    !out.ids.some((id) => id.startsWith(OLD + '')),
    `没有残留旧前缀文档（got=${JSON.stringify(out.ids.filter((i) => i.startsWith(OLD + ''))) }）`,
  )
  fs.rmSync(home, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
