// 网关页「已接管的 Agent」折叠栏静态检查：node tests/smoke-autoroute-takeover-collapse-test.cjs（仓库根目录运行）
//
// 背景（需求）：已接管列表默认折叠，避免每次进网关页都被一长串托管行占位；
// 自动同步出现失败项时，折叠栏本身要给出展开入口和同步进度（成功数 / 总数），
// 点开后能看到失败行与手动重试按钮。自动重试本身在 preload（见
// smoke-autoroute-takeover-test.cjs），这里只守渲染层约束：
//   1. takeoverExpanded 初始 false，明细（提示条 + Agent 行）只在展开时渲染
//   2. 折叠栏标题行可点击/可键盘展开，且在折叠状态下就显示进度、失败数与自动重试中状态
//   3. 接管清单有定时轮询（preload 的延时重试发生在页面无操作时，进度要能自动回升）
//   4. 中英文案键齐全，CSS 有折叠箭头与失败/重试状态样式
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8')

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`) }
}

const view = read('src/Switch/common/AutoRouteView.vue')
const css = read('src/Switch/common/styles/AutoRouteView.css')
const headEnd = view.indexOf('<template v-if="takeoverExpanded">')
const head = headEnd > 0 ? view.slice(0, headEnd) : ''
const headBlock = head.slice(head.lastIndexOf('<div\n        class="autoroute-takeover-head"'))

console.log('1. 已接管列表默认折叠')
ok(/const takeoverExpanded = ref\(false\)/.test(view), 'takeoverExpanded 初始为 false')
ok(headEnd > 0 && /class="autoroute-takeover-row"/.test(view.slice(headEnd)), '展开后才渲染 Agent 明细行')
ok(/<template v-if="takeoverExpanded">[\s\S]*autoroute-takeover-notice/.test(view), '同步提示条也在展开区内')

console.log('\n2. 折叠栏有展开入口并显示进度')
ok(/class="autoroute-takeover-head"[\s\S]*?:aria-expanded="takeoverExpanded"/.test(headBlock), '标题行带 aria-expanded')
ok(/@click="takeoverExpanded = !takeoverExpanded"/.test(headBlock), '点击标题行展开/收起')
ok(/@keydown\.(enter|space)/.test(headBlock), '键盘可展开/收起')
ok(/autoroute-takeover-chevron/.test(headBlock) && /is-expanded/.test(headBlock), '标题行有折叠箭头')
ok(/takeoverSyncProgress', \{ done: managedCount, total: takeoverRows\.length \}/.test(headBlock), '折叠栏显示同步进度 done/total')
ok(/takeoverSyncFailedCount/.test(headBlock) && /failedCount/.test(headBlock), '有失败项时折叠栏显示失败数')
ok(/takeoverAutoRetryPending/.test(headBlock) && /syncRetryPending/.test(headBlock), '自动重试排期中时折叠栏显示自动重试状态')

console.log('\n3. 接管状态定时刷新')
ok(/takeoverTimer = setInterval\(refreshTakeover, 2000\)/.test(view), '有 2s 接管清单轮询')
ok(/clearInterval\(takeoverTimer\)/.test(view), '卸载时清理轮询')
ok(/syncRetryPending = computed\(\(\) => !!takeoverInfo\.value\.syncRetryPending\)/.test(view), 'syncRetryPending 来自接管清单返回值')

console.log('\n4. 样式与双语文案')
ok(/\.autoroute-takeover-chevron\.is-expanded/.test(css), 'CSS 有展开箭头旋转')
ok(/\.autoroute-takeover-failed/.test(css), 'CSS 有失败数样式')
ok(/\.autoroute-takeover-retry-pending/.test(css), 'CSS 有自动重试中样式')
for (const locale of ['zh-CN', 'en-US']) {
  const data = JSON.parse(read(`shared/i18n/${locale}/commonApp.json`))
  const ar = data.commonApp.autoRoute
  ok(ar.takeoverSyncProgress.includes('{done}/{total}'), `${locale} 有同步进度文案`, ar.takeoverSyncProgress)
  ok(/\{count\}/.test(ar.takeoverSyncFailedCount), `${locale} 有失败数文案`, ar.takeoverSyncFailedCount)
  ok(!!ar.takeoverAutoRetryPending, `${locale} 有自动重试中文案`)
  ok(!!ar.takeoverExpand && !!ar.takeoverCollapse, `${locale} 有展开/收起文案`)
}

console.log(`\n通过 ${passed} / ${passed + failed}`)
if (failed) process.exit(1)
