// Token 柱状图分类数量守卫：node tests/smoke-usage-chart-segments-test.cjs（仓库根目录运行）
//
// 背景：通用统计页的「Token 用量」柱状图按区间总量排名给分类着色，其余并入「其他」。
// 规则：前 MAX_SEGMENTS 个分类单独着色，当前为 10 个；调大时若 PALETTE 不够长，
// PALETTE[index % length] 会把同一颜色循环复用给不同分类，图例与堆叠段就对不上了。
// 这里静态校验：
//   1. 分类上限是 10，且 PALETTE 至少有 10 个互不重复的颜色；
//   2. 图例 / 堆叠段都按 MAX_SEGMENTS 截断，剩余量确实并入「其他」；
//   3. 桌面版托盘面板的配色仍是主窗口 PALETTE 的前 8 个（两处共用一套色）。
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

const chart = read('src/Switch/shared/UsageTokenChart.vue')
const panel = read('shared/panel/panel.html')

const colorsOf = (source) => (source.match(/#[0-9a-fA-F]{6}/g) || []).map((c) => c.toLowerCase())

console.log('1. 分类上限与配色')
const segmentMatch = chart.match(/const MAX_SEGMENTS = (\d+);/)
ok(!!segmentMatch, 'UsageTokenChart 定义了 MAX_SEGMENTS')
const maxSegments = segmentMatch ? Number(segmentMatch[1]) : 0
ok(maxSegments === 10, `分类上限为 10（当前 ${maxSegments || '缺失'}）`)

const paletteBlock = chart.match(/const PALETTE = \[([\s\S]*?)\];/)
ok(!!paletteBlock, 'UsageTokenChart 定义了 PALETTE')
const palette = paletteBlock ? colorsOf(paletteBlock[1]) : []
ok(palette.length >= maxSegments, `PALETTE 颜色数 ≥ ${maxSegments}（当前 ${palette.length}）`)
ok(new Set(palette).size === palette.length, 'PALETTE 没有重复颜色', palette.join(', '))

console.log('\n2. 超出上限的分类并入「其他」')
ok(/\.slice\(0, MAX_SEGMENTS\)/.test(chart), '图例按 MAX_SEGMENTS 截断')
ok(/categoryRank\.value\.slice\(MAX_SEGMENTS\)/.test(chart), '图例把剩余分类合并成「其他」')
ok(/index >= MAX_SEGMENTS/.test(chart), '堆叠段把超出排名的分类归到「其他」')
ok(/t\("usage\.chartOther"\)/.test(chart), '「其他」文案走 i18n')

console.log('\n3. 托盘面板配色与主窗口一致')
const panelPaletteBlock = panel.match(/const PALETTE = \[([\s\S]*?)\]/)
ok(!!panelPaletteBlock, '托盘面板定义了 PALETTE')
const panelPalette = panelPaletteBlock ? colorsOf(panelPaletteBlock[1]) : []
ok(
  panelPalette.length === 8 && panelPalette.every((c, i) => c === palette[i]),
  '托盘面板取主窗口 PALETTE 的前 8 个',
  panelPalette.join(', '),
)

console.log(`\n通过 ${passed} / ${passed + failed}`)
if (failed) process.exit(1)
