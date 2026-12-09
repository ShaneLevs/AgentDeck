// 通用 Skill 分类冒烟测试：node tests/smoke-skill-categories-test.cjs（仓库根目录运行）
// 验证：
//   1. 分类 CRUD（新建 / 重名与非法名拒绝 / 删除）
//   2. 多选分类 = 并集生效：绑定的启用、未绑定的移入 .disabled；空选择不限制
//   3. 逐个启停只改本次并集（extra / excluded），不写回分类绑定
//   4. 删除 Skill 从分类与临时增删里清理
//   5. 分类指令动态注册（cmds 仅中文，只有「分类：」；最后一个删除后移除）
//   6. 绑定但未安装的 Skill 记入 missing
//   7. 旧版「场景」文档迁移成「选中该分类」
// 放在 tests/ 而非 public/：public 下文件会被 Vite 原样复制进 dist 随插件打包。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// ==================== 最小 uTools 环境（临时 home + 内存 DB + 功能注册表） ====================
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-skill-category-'))
const skillsDir = path.join(home, '.agents', 'skills')
const disabledDir = path.join(home, '.agents', '.disabled')

for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
  const dir = path.join(skillsDir, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n`,
    'utf-8',
  )
}

const store = new Map()
let rev = 0
const features = new Map()
global.window = {
  utools: {
    getPath: () => home,
    getNativeId: () => 'test-native',
    db: {
      get: (id) => {
        const doc = store.get(String(id))
        return doc ? JSON.parse(JSON.stringify(doc)) : null
      },
      put: (doc) => {
        if (!doc || !doc._id) return { error: true, message: 'bad doc' }
        const cur = store.get(doc._id)
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, message: 'conflict' }
        store.set(doc._id, { ...JSON.parse(JSON.stringify(doc)), _rev: `${++rev}-fake` })
        return { ok: true, id: doc._id }
      },
      remove: (doc, maybeRev) => {
        const id = doc && typeof doc === 'object' ? doc._id : doc
        const r = doc && typeof doc === 'object' ? doc._rev : maybeRev
        const cur = store.get(String(id))
        if (!cur) return { error: true, message: 'not_found' }
        if (r && cur._rev !== r) return { error: true, message: 'conflict' }
        store.delete(String(id))
        return { ok: true }
      },
    },
    setFeature: (feature) => features.set(feature.code, feature),
    removeFeature: (code) => features.delete(code),
    shellOpenPath: () => {},
  },
}

const common = require('../public/preload/services/common')
const commands = require('../public/preload/services/commands')

// 模拟升级：旧版本给同一个 code 注册了「分类：<名>」+「场景：<名>」两条指令
const seedLegacySceneFeature = () => {
  features.set('switchSkillScene', {
    code: 'switchSkillScene',
    explain: 'old',
    cmds: ['分类：写作', '场景：写作', '分类：前端', '场景：前端'],
  })
}

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`) }
}
const enabled = (name) => fs.existsSync(path.join(skillsDir, name, 'SKILL.md'))
const disabled = (name) => fs.existsSync(path.join(disabledDir, name, 'SKILL.md'))
const categoryFeature = () => features.get('switchSkillScene')

console.log('1. 初始状态')
ok(common.getSkillCategories().categories.length === 0, '没有分类')
ok(common.getSkillCategories().activeIds.length === 0, 'activeIds 为空')
ok(common.getSkillCategories().enabled === false, '未启用分类（不限制）')
ok(enabled('alpha') && enabled('beta') && enabled('gamma') && enabled('delta'), '四个 Skill 默认启用')

console.log('\n2. 新建分类与指令注册')
const writing = common.saveSkillCategory({ name: '写作', skillDirs: ['alpha', 'beta'] })
const frontend = common.saveSkillCategory({ name: '前端', skillDirs: ['beta', 'gamma'] })
const writingId = writing.category.id
const frontendId = frontend.category.id
ok(!!writingId && !!frontendId, '两个分类已创建')
ok(common.getSkillCategories().categories.length === 2, '分类列表有 2 条')
const feature = categoryFeature()
ok(!!feature, '注册了分类指令')
ok(feature && feature.cmds.includes('分类：写作'), '指令含中文分类名')
ok(feature && feature.cmds.every((cmd) => !String(cmd).startsWith('场景：')), '不再注册旧「场景」别名')
ok(feature && !feature.cmds.some((cmd) => /^Category:/i.test(cmd)), '不再注册英文分类名')

console.log('\n3. 单选一个分类只启用它绑定的 Skill')
const single = common.setActiveSkillCategories([writingId])
ok(single.activeIds.length === 1 && single.activeIds[0] === writingId, 'activeIds 指向写作')
ok(enabled('alpha') && enabled('beta'), '写作绑定项启用')
ok(disabled('gamma') && disabled('delta'), '未绑定项移入 .disabled')
ok(single.applied.enabled.length === 2, '返回启用列表')

console.log('\n4. 多选分类 = 并集生效')
const union = common.setActiveSkillCategories([writingId, frontendId])
ok(union.activeIds.length === 2, '两个分类同时选中')
ok(union.enabled === true, '分类模式生效')
ok(enabled('alpha') && enabled('beta') && enabled('gamma'), '并集 {alpha,beta,gamma} 启用')
ok(disabled('delta'), '并集之外的 delta 移入 .disabled')
ok(union.applied.enabled.length === 3, '并集启用 3 个')

console.log('\n5. 去掉一个分类，并集随之缩小')
const narrowed = common.setActiveSkillCategories([writingId])
ok(enabled('alpha') && enabled('beta'), '写作绑定项仍启用')
ok(disabled('gamma') && disabled('delta'), '被移除分类独有的 gamma 被禁用')

console.log('\n6. 清空分类选择 = 不限制，不动目录')
common.setActiveSkillCategories([])
const relaxed = common.getSkillCategories()
ok(relaxed.activeIds.length === 0, 'activeIds 清空')
ok(relaxed.enabled === false, '回到不限制模式')
ok(enabled('alpha') && enabled('beta') && disabled('gamma') && disabled('delta'), '目录状态保持不变')

console.log('\n6b. 升级后重放指令：旧版残留的「场景：」别名被整体清掉')
seedLegacySceneFeature()
ok(categoryFeature().cmds.includes('场景：写作'), '先模拟旧版残留指令')
commands.syncSkillCategoryFeature()
const upgradedFeature = categoryFeature()
ok(upgradedFeature && upgradedFeature.cmds.includes('分类：写作'), '重放后保留「分类：」指令')
ok(
  upgradedFeature && upgradedFeature.cmds.every((cmd) => !String(cmd).startsWith('场景：')),
  '重放后不再出现「场景：」指令',
)
ok(
  upgradedFeature && upgradedFeature.cmds.length === common.getSkillCategories().categories.length,
  '每个分类只注册一条指令',
)

console.log('\n7. 逐个启停只改本次并集，不写回分类绑定')
common.setActiveSkillCategories([writingId, frontendId])
common.setCommonSkillEnabled('delta', true)
let state = common.getSkillCategories()
ok(enabled('delta'), 'delta 手动启用')
ok(state.extraSkillDirs.includes('delta'), '记入临时增加')
ok(
  !state.categories.find((c) => c.id === writingId).skillDirs.includes('delta'),
  '不写回分类绑定',
)

common.setCommonSkillEnabled('alpha', false)
state = common.getSkillCategories()
ok(disabled('alpha'), 'alpha 手动禁用')
ok(state.excludedSkillDirs.includes('alpha'), '记入临时排除')
ok(
  state.categories.find((c) => c.id === writingId).skillDirs.includes('alpha'),
  '分类绑定保留 alpha',
)

// 重新选择分类会清空临时增删
const reselected = common.setActiveSkillCategories([writingId, frontendId])
ok(reselected.applied && enabled('alpha') && disabled('delta'), '重选分类恢复并集（清空临时增删）')

console.log('\n8. 删除 Skill 清理分类与临时增删')
common.setCommonSkillEnabled('beta', true)  // beta 已在并集里，不应产生临时项
common.deleteCommonSkill('beta')
state = common.getSkillCategories()
ok(!state.categories.some((c) => c.skillDirs.includes('beta')), '所有分类都不再含 beta')
ok(!state.extraSkillDirs.includes('beta') && !state.excludedSkillDirs.includes('beta'), '临时增删里也不含 beta')
ok(!fs.existsSync(path.join(skillsDir, 'beta')), 'beta 目录已删除')
ok(!enabled('beta'), 'beta 已不存在')

console.log('\n9. 名称校验')
let dupError = ''
try { common.saveSkillCategory({ name: '写作', skillDirs: [] }) } catch (e) { dupError = e.message }
ok(/写作/.test(dupError), '重名被拒绝')
let reservedError = ''
try { common.saveSkillCategory({ name: '全部', skillDirs: [] }) } catch (e) { reservedError = e.message }
ok(!!reservedError, '保留名「全部」被拒绝')

console.log('\n10. 绑定但未安装的 Skill 记入 missing')
const ghost = common.saveSkillCategory({ name: '缺件', skillDirs: ['ghost'] })
const ghostSelect = common.setActiveSkillCategories([ghost.category.id])
ok(ghostSelect.applied.missing.includes('ghost'), 'missing 包含 ghost')

console.log('\n11. 删除分类与指令回收')
ok(common.deleteSkillCategory(ghost.category.id).success, '删除缺件分类')
ok(common.deleteSkillCategory(frontendId).success, '删除前端分类')
ok(common.deleteSkillCategory(writingId).success, '删除写作分类')
ok(common.getSkillCategories().categories.length === 0, '分类列表清空')
ok(!categoryFeature(), '没有分类时移除动态指令')

console.log('\n12. 旧版「场景」文档迁移成「选中该分类」')
{
  // 清空分类，模拟旧版本只写过场景文档的机器
  store.clear()
  features.clear()
  for (const name of ['alpha', 'beta', 'gamma']) {
    const dir = path.join(skillsDir, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n`, 'utf-8')
  }
  const legacyDocId = 'agentdeck_skill_scenes_test-native'
  store.set(legacyDocId, {
    _id: legacyDocId,
    _rev: '1-legacy',
    data: {
      scenes: [
        { id: 'scene_old_1', name: '旧场景', skillDirs: ['alpha'] },
      ],
      activeId: 'scene_old_1',
    },
  })
  const migrated = common.getSkillCategories()
  ok(migrated.categories.length === 1, '旧场景转成分类')
  ok(migrated.categories[0].name === '旧场景', '分类名沿用旧场景名')
  ok(migrated.enabled === true, '原本生效的场景迁移后仍是启用状态')
  ok(migrated.activeIds.includes('scene_old_1'), '旧场景的 id 进入 activeIds')
  ok(!!store.get('agentdeck_skill_scenes_test-native'), '旧场景文档保留不删')

  const applied = common.setActiveSkillCategories(['scene_old_1'])
  ok(applied.applied && applied.applied.enabled.includes('alpha'), '迁移后按旧场景绑定生效')
  ok(disabled('beta') && disabled('gamma'), '旧场景之外的 Skill 被禁用')

  // 迁移只发生一次：迁完再「全部取消」，不能被旧场景的 activeId 复活
  common.setActiveSkillCategories([])
  const afterClear = common.getSkillCategories()
  ok(afterClear.activeIds.length === 0, '取消全部后不回退到旧场景')
  ok(afterClear.enabled === false, '取消全部后保持不限制模式')
  ok(!!store.get('agentdeck_skill_categories_test-native'), '迁移结果已写入新文档')
  ok(!!store.get('agentdeck_skill_scenes_test-native'), '旧场景文档仍然保留')
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败`)
fs.rmSync(home, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
