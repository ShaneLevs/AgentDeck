// 模型 ID 下拉滚动静态检查：node tests/smoke-autocomplete-popup-scroll-test.cjs（仓库根目录运行）
//
// 背景（回归点）：通用配置「添加模型」的 ModelFormDialog 曾给 TDesign AutoComplete 的
// popup 外层设了 :popup-props="{ overlayStyle: { maxHeight: '280px', overflowY: 'auto' } }"。
// overlayStyle 落在外层 .t-popup（Popper 元素）上，而真正滚动的是内层
// .t-popup__content（TDesign 自带 max-height:300px + overflow-y:auto，margin 上下各 8px）。
// 两层嵌套滚动时，内层滚到绝对底部后，外层 280px 视口仍装不下「8 + 300 + 8」，
// 最后一项被裁掉约 22px；内层又有 overscroll-behavior:contain，滚轮无法链式带动
// 外层，只能靠 macOS 橡皮筋 overscroll 临时露出，松手即弹回。
// 修复：去掉外层 overlayStyle 限高，与其他模型弹窗一致，只用 TDesign 内层默认滚动。
// 本测试静态断言这条约束，避免再把外层限高加回来：
//   1. ModelFormDialog 的 AutoComplete 不再带外层 overlayStyle（限高/滚动）
//   2. src 下任何 Vue 文件都不再对弹窗外层设 maxHeight / overflowY（overlayInnerStyle 不在此列）
//   3. ModelFormDialog 仍是 AutoComplete 拉取模型列表的原有接线（防误删整段）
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

const dialog = read('src/components/ModelFormDialog.vue')

console.log('1. 通用模型弹窗不再给下拉外层限高')
ok(!/overlayStyle\s*:/.test(dialog), 'ModelFormDialog 没有 overlayStyle（外层样式）')
ok(!/popup-props/.test(dialog), 'ModelFormDialog 的 AutoComplete 不再传 popup-props')

console.log('\n2. 全仓没有弹窗外层限高/滚动（overlayInnerStyle 除外）')
const vueFiles = []
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (entry.name.endsWith('.vue')) vueFiles.push(full)
  }
}
walk(path.join(ROOT, 'src'))
const offenders = []
for (const file of vueFiles) {
  const text = fs.readFileSync(file, 'utf-8')
  // 只匹配外层 overlayStyle 的对象字面量；overlayInnerStyle 里带 maxHeight 是单层滚动的正确落点，不算违规，
  // 先把 overlayInnerStyle 片段抹掉再匹配，避免误伤。
  const stripped = text.replace(/overlayInnerStyle\s*:\s*\{[^}]*\}/g, '')
  const re = /\boverlayStyle\s*:\s*\{[^}]*(?:maxHeight|overflow)/
  if (re.test(stripped)) offenders.push(path.relative(ROOT, file))
}
ok(offenders.length === 0, '没有任何 .vue 给 popup 外层设 maxHeight/overflowY', offenders.join(', '))

console.log('\n3. AutoComplete 接线保持')
ok(/<AutoComplete[\s\S]*?v-model="form\.id"[\s\S]*?:options="modelOptions"/.test(dialog), '模型 ID 仍由 AutoComplete + modelOptions 驱动')
ok(/@select="handleModelIdSelect"/.test(dialog), '选中回填 handleModelIdSelect 仍在')

console.log(`\n通过 ${passed} / ${passed + failed}`)
if (failed) process.exit(1)
