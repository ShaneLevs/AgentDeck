// 渲染层模型目录状态（src/utils/modelCatalogState.js）：
// 主窗口重新可见时同步目录——先换已落盘缓存，后台每日检查拉到新数据再灌入；
// 可见事件连发要有节流，不能反复读盘/重复请求。window.services 用计数 stub 替代，
// 时间用可控的假时钟推进（节流窗口 30s）。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

;(async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/model-catalog.json'), 'utf8'))
  const older = { presets: fixture.presets, brands: fixture.brands, fetchedAt: 111, generatedAt: 'g1' }
  const newer = { presets: fixture.presets, brands: fixture.brands, fetchedAt: 222, generatedAt: 'g2' }

  let fakeNow = 1_000_000_000
  Date.now = () => fakeNow

  let getCalls = 0
  let refreshCalls = 0
  let refreshUpdated = false
  global.window = {
    services: {
      getModelCatalogData: async () => {
        getCalls += 1
        return refreshUpdated ? newer : older
      },
      refreshModelCatalog: async () => {
        refreshCalls += 1
        return { ok: true, updated: refreshUpdated }
      },
    },
  }

  const state = await import(pathToFileURL(path.join(ROOT, 'src/utils/modelCatalogState.js')).href)
  const results = []
  const check = (name, fn) => {
    try {
      fn()
      results.push(['PASS', name])
    } catch (e) {
      results.push(['FAIL', `${name} — ${e.message}`])
    }
  }

  const first = await state.loadModelCatalog()
  check('启动加载：取到缓存并灌入状态', () => {
    assert.strictEqual(first.fetchedAt, 111)
    assert.strictEqual(state.getCatalogState().fetchedAt, 111)
    assert.strictEqual(getCalls, 1)
  })

  await state.loadModelCatalog()
  check('节流：刚灌入的数据不重复读盘', () => {
    assert.strictEqual(getCalls, 1, `getModelCatalogData 被调 ${getCalls} 次`)
  })

  state.syncModelCatalogOnWindowShow()
  await flush()
  check('窗口可见同步：调每日检查，未更新不重复取包', () => {
    assert.strictEqual(refreshCalls, 1)
    assert.strictEqual(getCalls, 1)
    assert.strictEqual(state.getCatalogState().fetchedAt, 111)
  })

  state.syncModelCatalogOnWindowShow()
  await flush()
  check('窗口可见同步：连发事件有节流', () => {
    assert.strictEqual(refreshCalls, 1)
  })

  // 节流窗口过后，后台检查拉到新数据：重新取包并灌入，界面版本号随之刷新
  fakeNow += 31000
  refreshUpdated = true
  const versionBefore = state.catalogVersion.value
  state.syncModelCatalogOnWindowShow()
  await flush()
  check('窗口可见同步：拉到新数据后自动灌入新包', () => {
    assert.strictEqual(refreshCalls, 2)
    assert.strictEqual(state.getCatalogState().fetchedAt, 222)
    assert.ok(state.catalogVersion.value > versionBefore, '版本号应递增以触发重算')
  })

  // 从来没有缓存（首次安装 / 缓存被清）：打开时立即强制拉取，不等每日定时检查。
  // 用带查询串的 URL 再导入一份全新模块实例，避免复用上面的节流与已灌入状态。
  const missingForce = []
  let missingGets = 0
  global.window = {
    services: {
      getModelCatalogData: async () => {
        missingGets += 1
        return missingGets === 1 ? null : newer
      },
      refreshModelCatalog: async (force) => {
        missingForce.push(force)
        return { ok: true, updated: true }
      },
    },
  }
  const missingState = await import(
    `${pathToFileURL(path.join(ROOT, 'src/utils/modelCatalogState.js')).href}?missing=1`
  )
  const realSetTimeout = global.setTimeout
  global.setTimeout = (fn) => realSetTimeout(fn, 0)
  try {
    await missingState.loadModelCatalog()
  } finally {
    global.setTimeout = realSetTimeout
  }
  check('缺少数据：打开时立即强制拉取并灌入', () => {
    assert.deepStrictEqual(missingForce, [true], '应以 force=true 立即拉取一次')
    assert.strictEqual(missingGets, 2, `getModelCatalogData 被调 ${missingGets} 次`)
    assert.strictEqual(missingState.getCatalogState().fetchedAt, 222)
  })

  const failed = results.filter(([s]) => s === 'FAIL')
  for (const [s, name] of results) console.log(`${s === 'PASS' ? '✓' : '✗'} ${name}`)
  if (failed.length) process.exit(1)
  console.log(`\n通过 ${results.length}/${results.length}`)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
