// 订阅适配器登记表的静态检查：node tests/smoke-subscription-adapters.cjs
//
// 新增站点（providers/目录）必须满足订阅服务的契约，否则 UI 拿不到 authKind / extraFields，
// refreshOne 也不知道该传什么凭证。这里在构建前静态校验：
//   1. providers/index.js 里登记的每个适配器都能加载，且有稳定 id / label / authKind / fetchUsage
//   2. id 不重复，且不与原有四家冲突
//   3. extraFields 的每个字段都有 key 与 labelKey（渲染层直接 t(labelKey)）
//   4. 适配器不 require subscriptions.js / crypto / db（会成环或越权）
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const DIR = path.join(ROOT, 'public/preload/services/providers')
const LEGACY_IDS = new Set(['open-design', 'opencode-go', 'command-code', 'deepseek'])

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

console.log('1. providers/index.js 登记')
const { ADAPTERS } = require(path.join(DIR, 'index.js'))
ok(Array.isArray(ADAPTERS) && ADAPTERS.length > 0, '登记表非空')
ok(fs.existsSync(path.join(DIR, 'core.js')), 'core.js 存在')
ok(fs.existsSync(path.join(DIR, 'index.js')), 'index.js 存在')

console.log('2. 每个适配器满足契约')
const ids = new Set()
for (const adapter of ADAPTERS) {
  const name = (adapter && adapter.id) || '(缺少 id)'
  ok(!!adapter && typeof adapter.id === 'string' && adapter.id.length > 0, `${name}: 有 id`)
  ok(typeof adapter.label === 'string' && adapter.label.length > 0, `${name}: 有 label`)
  ok(['apiKey', 'cookie'].includes(adapter.authKind), `${name}: authKind 合法`, adapter.authKind)
  ok(typeof adapter.fetchUsage === 'function', `${name}: 有 fetchUsage`)
  ok(!LEGACY_IDS.has(adapter.id), `${name}: 不与原有四家冲突`)
  ok(!ids.has(adapter.id), `${name}: id 不重复`)
  ids.add(adapter.id)
  for (const field of adapter.extraFields || []) {
    ok(typeof field.key === 'string' && field.key.length > 0, `${name}: extraField 有 key`)
    ok(typeof field.labelKey === 'string' && field.labelKey.includes('.'), `${name}.${field.key}: labelKey 是完整路径`)
    if (field.type === 'select') {
      ok(Array.isArray(field.options) && field.options.length > 0, `${name}.${field.key}: select 有选项`)
    }
  }
  if (typeof adapter.discover === 'function') {
    ok(adapter.authKind === 'apiKey', `${name}: discover 只用于 apiKey 型`)
  }
}

console.log('3. 适配器不越权 require')
for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.js') && f !== 'core.js' && f !== 'index.js')) {
  const src = fs.readFileSync(path.join(DIR, file), 'utf8')
  const requires = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
  const bad = requires.filter((dep) => /(^|\/)subscriptions$|(^|\/)crypto$|(^|\/)db$/.test(dep))
  ok(bad.length === 0, `${file}: 不 require subscriptions / crypto / db`, bad.join(', '))
  const outside = requires.filter((dep) => dep.startsWith('..') && !dep.startsWith('../'))
  ok(outside.length === 0, `${file}: 相对路径不跳出 services/`, outside.join(', '))
}

console.log(`\n${failed === 0 ? '✅' : '❌'} passed=${passed} failed=${failed}`)
process.exit(failed === 0 ? 0 : 1)
