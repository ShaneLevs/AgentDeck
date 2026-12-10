// 模型预设自动填充守卫：命中预设时，显示名称要自动填成预设名，而不是停在模型 ID 或渠道名上。
//
// 背景：多数 /models 接口直接拿模型 ID 当 name，页面又会先把接口显示名写进表单。
// 若这种占位值被当成「用户填过」，预设名就永远填不进去。这里锁定四条行为：
//   1) 显示名称为空、或等于模型 ID（渠道拿 ID 当 name）时 → 填预设名；
//   2) 命中预设时，模型列表的渠道展示名不写进表单，预设名优先；
//   3) 用户手填过名字 → 保留，不被预设覆盖；
//   4) 换成没有预设的模型 → 预设填过的值回滚，保留渠道名。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src')

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

;(async () => {
  const { useModelPresetAutofill } = await import(
    pathToFileURL(path.join(SRC, 'composables/useModelPresetAutofill.js')).href
  )
  const { findModelPreset, getPresetValues, presetNameForModel } = await import(
    pathToFileURL(path.join(SRC, 'utils/modelPresets.js')).href
  )
  // 预设数据不随包分发：测试显式灌入仓库 fixture（真实环境由启动加载从 preload 缓存灌入）
  const { installModelCatalogData } = await import(
    pathToFileURL(path.join(SRC, 'utils/modelCatalogState.js')).href
  )
  installModelCatalogData(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/model-catalog.json'), 'utf8')),
  )

  const results = []
  const check = (name, fn) => {
    try {
      fn()
      results.push(['PASS', name])
    } catch (e) {
      results.push(['FAIL', name + ' — ' + e.message])
    }
  }

  // 取一个一定有名字的预设，避免写死具体版本
  const sample = findModelPreset('glm-5')
  assert.ok(sample && !sample.ambiguous, '预设表里没有 glm-5，测试前提不成立')
  const presetName = getPresetValues(sample.preset).name
  assert.ok(presetName && presetName !== 'glm-5', 'glm-5 的预设名应与 ID 不同')

  // 复刻各页面用法：id 失焦时用预设填 name / contextWindow
  const fillFromPreset = (autofill, form) =>
    autofill.apply(form, form.id, (preset, fill) => {
      fill('name', preset.name)
      fill('contextWindow', preset.contextWindow)
    })

  check('显示名称为空时填入预设名', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: 'glm-5', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, presetName)
    assert.strictEqual(autofill.matchedPreset.value.name, presetName)
    assert.ok(form.contextWindow > 0, '上下文窗口没有填上')
  })

  check('渠道把模型 ID 当 name 时，显示名称被预设名覆盖', () => {
    const autofill = useModelPresetAutofill()
    // 下拉选中：接口返回的 name 就是 ID
    const form = { id: 'glm-5', name: 'glm-5', contextWindow: 0 }
    autofill.resetBaseline(form)
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, presetName)
  })

  check('命中预设时模型列表的渠道名不写进表单，预设名优先', () => {
    const autofill = useModelPresetAutofill()
    // 真实顺序：弹窗打开时名称为空，随后下拉选中——命中预设时不写渠道名
    const form = { id: '', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    form.id = 'glm-5'
    form.name = presetNameForModel('glm-5') ? '' : '智谱官方通道 GLM-5'
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, presetName)
    assert.strictEqual(autofill.matchedPreset.value.name, presetName)
  })

  check('未命中预设时保留渠道展示名', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: '', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    form.id = 'my-private-model'
    form.name = presetNameForModel('my-private-model') ? '' : '中转站私有模型'
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, '中转站私有模型')
    assert.strictEqual(autofill.matchedPreset.value, null)
  })

  check('预设名反查只跳过未命中与歧义', () => {
    assert.strictEqual(presetNameForModel('glm-5'), presetName)
    assert.strictEqual(presetNameForModel(' my-private-model '), '')
    assert.strictEqual(presetNameForModel(''), '')
  })

  check('用户手填的名字不被预设覆盖', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: '', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    form.name = '我自己的名字'
    form.id = 'glm-5'
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, '我自己的名字')
    assert.ok(form.contextWindow > 0, '未手改的字段应继续自动填充')
  })

  check('预设填完后用户改名，再次失焦不会被回滚', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: 'glm-5', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, presetName)
    form.name = '我们的 GLM 通道'
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, '我们的 GLM 通道')
  })

  check('未命中预设时显示名称保持原样', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: '', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    form.id = 'my-private-model'
    form.name = 'my-private-model'
    const result = autofill.apply(form, form.id, (preset, fill) => fill('name', preset.name))
    assert.strictEqual(result, null)
    assert.strictEqual(autofill.matchedPreset.value, null)
    assert.strictEqual(form.name, 'my-private-model')
  })

  check('换成没有预设的模型后，预设填过的值回滚', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: '', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    form.id = 'glm-5'
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, presetName)
    form.id = 'my-private-model'
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, '')
    assert.strictEqual(form.contextWindow, 0)
  })

  check('ID 带首尾空格时也能命中预设', () => {
    const autofill = useModelPresetAutofill()
    const form = { id: ' glm-5 ', name: '', contextWindow: 0 }
    autofill.resetBaseline(form)
    fillFromPreset(autofill, form)
    assert.strictEqual(form.name, presetName)
  })

  // ===== 源文件守卫 =====
  check('没有页面再把模型 ID 当显示名回填', () => {
    const walk = (dir, out = []) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(p, out)
        else if (/\.(vue|js)$/.test(entry.name)) out.push(p)
      }
      return out
    }
    const offenders = []
    for (const file of walk(SRC)) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (/\bname\s*[:=]\s*m\.name\s*\|\|\s*(m\.)?id\b/.test(line)
          || /\bname\s*[:=]\s*fetched\.name\s*\|\|\s*id\b/.test(line)) {
          offenders.push(`${path.relative(ROOT, file)}: ${line.trim()}`)
        }
      }
    }
    assert.deepStrictEqual(offenders, [], '模型 ID 不能直接写进显示名称：\n' + offenders.join('\n'))
  })

  check('批量添加模型优先使用预设名', () => {
    const source = read('src/Switch/common/components/BatchAddModelsDialog.vue')
    assert.ok(/name:\s*preset\?\.name/.test(source), '批量添加没有优先使用预设名')
    assert.ok(!/name:\s*fetched\.name\s*\|\|\s*id/.test(source), '批量添加仍在用 ID 当显示名')
  })

  check('下拉选中模型时先判断是否命中预设（预设名优先于渠道名）', () => {
    const files = [
      'src/composables/useAutoFetchModels.js',
      'src/Switch/opencode/components/OcModelFormDialog.vue',
      'src/Switch/pi/ConfigView.vue',
      'src/Switch/kimi/ConfigView.vue',
    ]
    for (const rel of files) {
      const source = read(rel)
      assert.ok(/presetNameForModel/.test(source), `${rel} 没有在写显示名称前判断预设`)
    }
  })

  let failed = 0
  for (const [status, name] of results) {
    console.log(`${status === 'PASS' ? '✓' : '✗'} ${name}`)
    if (status === 'FAIL') failed += 1
  }
  console.log(`\n通过 ${results.length - failed}/${results.length}`)
  if (failed) process.exit(1)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
