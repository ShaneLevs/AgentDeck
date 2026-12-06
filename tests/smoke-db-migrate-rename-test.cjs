// db-migrate.js 第二阶段冒烟测试：node tests/smoke-db-migrate-rename-test.cjs
// 专项验证 2.x → 3.0.0 的文档 ID 改名（上一代前缀 → agentdeck_*）：
//   1. 内容原样保留（只改 _id，_rev 由库重新生成），旧档删除
//   2. 目标档已存在时不覆盖，只删旧档
//   3. 二级链式迁移（一代前缀 → 二代前缀 → agentdeck_*）一次跑通
//   4. 幂等：第二次执行零改动
//   5. `_<nativeId>` 后缀的机器档也一起改名
// 放在 tests/ 而非 public/：public 下文件会被 Vite 原样复制进 dist 随插件打包。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// ==================== 最小 uTools 环境（内存 DB，带 _rev 语义） ====================
// 旧前缀从 legacy.js 取：测试里不再重复写旧命名字面量
const legacy = require('../public/preload/services/legacy')
const OLD = legacy.CCCONFIG_DOC_ID_PREFIX // 2.x
const OLDEST = legacy.DOC_ID_PREFIX // 1.x

const store = new Map()
let rev = 0
const nextRev = () => `${++rev}-fake`
const keyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-rename-home-'))

global.window = {
  utools: {
    db: {
      get: (id) => {
        const d = store.get(String(id))
        return d ? JSON.parse(JSON.stringify(d)) : null
      },
      put: (doc) => {
        if (!doc || !doc._id) return { error: true, message: 'bad doc' }
        const cur = store.get(doc._id)
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, message: 'conflict' }
        store.set(doc._id, { ...JSON.parse(JSON.stringify(doc)), _rev: nextRev() })
        return { ok: true, id: doc._id }
      },
      remove: (idOrDoc, maybeRev) => {
        const isDoc = idOrDoc && typeof idOrDoc === 'object'
        const id = isDoc ? idOrDoc._id : idOrDoc
        const r = isDoc ? idOrDoc._rev : maybeRev
        const cur = store.get(String(id))
        if (!cur) return { error: true, message: 'not_found' }
        if (r && cur._rev !== r) return { error: true, message: 'conflict' }
        store.delete(String(id))
        return { ok: true }
      },
      allDocs: () => Array.from(store.values()).map((d) => JSON.parse(JSON.stringify(d))),
    },
  },
}
global.window.utools.getPath = () => keyHome

// 每个用例用一块干净的模块状态（_done 是模块级缓存）
const freshMigrate = () => {
  delete require.cache[require.resolve('../public/preload/services/db-migrate')]
  return require('../public/preload/services/db-migrate')
}

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}

// 去掉 _id / _rev 后比较：迁移只应改这两个字段
const payload = (doc) => {
  const copy = { ...doc }
  delete copy._id
  delete copy._rev
  return JSON.stringify(copy)
}

const seedCcconfig = () => {
  store.clear()
  store.set(OLD + 'active_config_id', {
    _id: OLD + 'active_config_id', _rev: 'r1', configId: 'abc',
  })
  store.set(OLD + 'common_providers', {
    _id: OLD + 'common_providers', _rev: 'r1',
    providers: [{ name: 'p1', apiKey: 'v3:aa:bb' }],
  })
  store.set(OLD + 'config_1_x', {
    _id: OLD + 'config_1_x', _rev: 'r1', name: '生产', key: 'v3:01:02', baseUrl: 'https://a',
  })
  // `_<nativeId>` 机器档：统计、外观、语言、显隐、单位、MCP 本地状态
  store.set(OLD + 'agent_usage_claude_0123456789abcdef0123456789abcdef', {
    _id: OLD + 'agent_usage_claude_0123456789abcdef0123456789abcdef',
    _rev: 'r1', agent: 'claude', nativeId: '0123456789abcdef0123456789abcdef',
    days: { '2026-01-01': { tokens: 42 } },
  })
  store.set(OLD + 'dark_background_0123456789abcdef0123456789abcdef', {
    _id: OLD + 'dark_background_0123456789abcdef0123456789abcdef',
    _rev: 'r1', theme: 'dark', effect: 'galaxy',
  })
  store.set(OLD + 'locale_0123456789abcdef0123456789abcdef', {
    _id: OLD + 'locale_0123456789abcdef0123456789abcdef', _rev: 'r1', locale: 'en-US',
  })
  // 无前缀文档：不属于任何一代命名，不能动
  store.set('extra_field_keys', { _id: 'extra_field_keys', _rev: 'r1', keys: ['FOO'] })
}

;(() => {
  // ==================== 1. 内容保留 + 旧档删除 ====================
  seedCcconfig()
  const before = new Map()
  for (const [id, doc] of store) before.set(id, payload(doc))

  const first = freshMigrate().migrateLegacyData()
  ok(first.docIds === 6, `迁移 6 个文档（got=${first.docIds}）`)
  for (const id of [...before.keys()]) {
    if (!id.startsWith(OLD + '')) continue // 无前缀文档本就不该动
    ok(!store.has(id), `旧档已删除：${id}`)
  }
  for (const [id, body] of before) {
    const nextId = id.replace(new RegExp(`^${OLD}`), 'agentdeck_')
    const doc = store.get(nextId)
    ok(!!doc, `新档存在：${nextId}`)
    ok(doc && payload(doc) === body, `内容完整保留（忽略 _id/_rev）：${nextId}`)
  }
  ok(store.get('agentdeck_active_config_id')?.configId === 'abc', 'active_config_id 内容可读')
  ok(
    store.get('agentdeck_agent_usage_claude_0123456789abcdef0123456789abcdef')?.days?.['2026-01-01']?.tokens === 42,
    '`_<nativeId>` 统计档一起改名',
  )
  ok(store.get('extra_field_keys')?.keys?.[0] === 'FOO', '无前缀文档不动')
  ok(store.get('agentdeck_config_1_x')?._rev !== 'r1', '迁移后的文档是新建的（新 _rev）')

  // ==================== 2. 目标已存在时不覆盖 ====================
  store.clear()
  store.set(OLD + 'common_mcp', { _id: OLD + 'common_mcp', _rev: 'r1', mcpServers: { old: {} } })
  store.set('agentdeck_common_mcp', { _id: 'agentdeck_common_mcp', _rev: 'r1', mcpServers: { fresh: {} } })
  freshMigrate().migrateLegacyData()
  ok(!store.has(OLD + 'common_mcp'), '目标已存在时旧档也删除')
  ok(
    !!store.get('agentdeck_common_mcp')?.mcpServers?.fresh && !store.get('agentdeck_common_mcp')?.mcpServers?.old,
    '目标档已存在时保留新档、不覆盖',
  )

  // ==================== 3. 二级链式迁移：ccswitch_* 一次跑到 agentdeck_* ====================
  store.clear()
  store.set(OLDEST + 'config_a', { _id: OLDEST + 'config_a', _rev: 'r1', name: '一代配置' })
  store.set(OLDEST + 'locale_0123456789abcdef0123456789abcdef', {
    _id: OLDEST + 'locale_0123456789abcdef0123456789abcdef', _rev: 'r1', locale: 'zh-CN',
  })
  store.set(OLD + 'config_b', { _id: OLD + 'config_b', _rev: 'r1', name: '二代配置' })
  store.set('agentdeck_config_c', { _id: 'agentdeck_config_c', _rev: 'r1', name: '当前配置' })
  freshMigrate().migrateLegacyData()
  ok(store.get('agentdeck_config_a')?.name === '一代配置', OLDEST + '* 一次迁到 agentdeck_*')
  ok(
    store.get('agentdeck_locale_0123456789abcdef0123456789abcdef')?.locale === 'zh-CN',
    '一代机器档也走完整条链',
  )
  ok(store.get('agentdeck_config_b')?.name === '二代配置', OLD + '* 迁到 agentdeck_*')
  ok(store.get('agentdeck_config_c')?.name === '当前配置', '已经是新前缀的文档不动')
  ok(
    ![...store.keys()].some((id) => id.startsWith(OLDEST + '') || id.startsWith(OLD + '')),
    '迁移后不再有旧前缀文档',
  )

  // ==================== 4. 幂等：第二次执行零改动 ====================
  const snapshot = JSON.stringify(Array.from(store.entries()))
  const second = freshMigrate().migrateLegacyData()
  ok(second.docIds === 0 && second.ciphertexts === 0, '再跑一次无事可做（幂等）')
  ok(JSON.stringify(Array.from(store.entries())) === snapshot, '幂等重跑不改动任何数据')

  // ==================== 5. 单条失败不阻断其余文档 ====================
  store.clear()
  store.set(OLD + 'big', { _id: OLD + 'big', _rev: 'r1', payload: 'x'.repeat(64) })
  store.set(OLD + 'small', { _id: OLD + 'small', _rev: 'r1', payload: 'ok' })
  const realPut = global.window.utools.db.put
  global.window.utools.db.put = (doc) => (
    doc && doc._id === 'agentdeck_big'
      ? { error: true, message: 'too_large' }
      : realPut(doc)
  )
  freshMigrate().migrateLegacyData()
  global.window.utools.db.put = realPut
  ok(store.has(OLD + 'big'), '单条写失败时旧档保留（下次启动重试）')
  ok(!store.has('agentdeck_big'), '写失败的那条不会凭空出现新档')
  ok(store.get('agentdeck_small')?.payload === 'ok', '其余文档照常迁移（失败不阻断）')

  console.log(`\n${passed} passed, ${failed} failed`)
  fs.rmSync(keyHome, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
})()
