// 从 models.dev 生成模型预设与品牌图标数据（仓库 fixture）。
//
//   npm run models:update            # 联网拉取 catalog.json / labs 页 / 品牌 SVG 后重写两份 JSON
//   npm run models:update -- --offline   # 只用 .cache/models-dev 里的缓存（无网络时改生成逻辑）
//
// 产物（不进仓库、只供维护者检查生成结果）：
//   .cache/models-dev/output/modelPresets.json  模型预设
//   .cache/models-dev/output/brandData.json   lab / 供应商品牌名与单色 SVG 图标
// 运行时数据由 preload 每日拉取后在本机生成缓存（~/.agentdeck/cache/model-catalog/），不分发整表；
// 测试用的是 tests/fixtures/model-catalog.json 蒸馏样本，与本脚本产物不是同一份文件。
//
// 加工逻辑不在本脚本维护：统一在 shared/modelBrands/catalogBuild.cjs，
// 与 preload 共用同一份实现（见 services/model-catalog.js）。
// 本脚本只负责抓取（带 .cache/models-dev 文件缓存）与写出检查产物。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import catalogBuild from '../shared/modelBrands/catalogBuild.cjs'

const { CATALOG_URL, LABS_URL, buildCatalog } = catalogBuild

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const CACHE_DIR = path.join(ROOT, '.cache/models-dev')
const PRESETS_PATH = path.join(CACHE_DIR, 'output', 'modelPresets.json')
const BRANDS_PATH = path.join(CACHE_DIR, 'output', 'brandData.json')
const MODEL_LOGOS_DIR = (logo) => path.join(ROOT, 'shared/modelBrands/modelLogos', `${logo}.svg`)

const OFFLINE = process.argv.includes('--offline')
const REFRESH = process.argv.includes('--refresh')

const log = (...args) => console.log('[models:update]', ...args)

// ==================== 抓取（带本地文件缓存） ====================

const cachePath = (name) => path.join(CACHE_DIR, name)

const readCache = (file) => {
  try {
    return fs.readFileSync(cachePath(file), 'utf8')
  } catch (e) {
    return null
  }
}

const writeCache = (file, text) => {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  fs.writeFileSync(cachePath(file), text, 'utf8')
}

const request = async (url, timeoutMs = 120000) => {
  if (OFFLINE) throw new Error(`--offline 模式缺少缓存：${url}`)
  let lastError
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } catch (e) {
      lastError = e
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500))
    }
  }
  throw new Error(`抓取失败 ${url}: ${lastError && lastError.message}`)
}

const fetchText = async (url, cacheFile) => {
  const cached = !REFRESH && readCache(cacheFile)
  if (cached) return cached
  const text = await request(url)
  writeCache(cacheFile, text)
  return text
}

// catalogBuild 只按 URL 抓取；缓存文件名沿用旧命名（provider id / lab-<lab>）便于复用既有缓存。
const fetchByUrl = async (url) => {
  if (url === LABS_URL) return fetchText(url, 'labs.html')
  const lab = url.match(/\/logos\/labs\/([^/]+)\.svg$/)
  if (lab) return fetchText(url, `logo-lab-${lab[1].replace(/[^\w.-]/g, '_')}.svg`)
  const provider = url.match(/\/logos\/([^/]+)\.svg$/)
  if (provider) return fetchText(url, `logo-${provider[1].replace(/[^\w.-]/g, '_')}.svg`)
  return request(url)
}

const readLocalLogo = (logo) => {
  try {
    return fs.readFileSync(MODEL_LOGOS_DIR(logo), 'utf8')
  } catch (e) {
    return null
  }
}

// ==================== 主流程 ====================

const main = async () => {
  log(OFFLINE ? '离线模式：使用 .cache/models-dev 缓存' : '拉取 models.dev catalog…')
  const catalogText = await fetchText(CATALOG_URL, 'catalog.json')
  const catalog = JSON.parse(catalogText)
  if (!catalog || !catalog.models || !catalog.providers) throw new Error('catalog.json 结构不符合预期')
  log(`catalog：${Object.keys(catalog.providers).length} 个供应商、${Object.keys(catalog.models).length} 个 canonical 模型`)

  let labsHtml = ''
  try {
    labsHtml = await fetchByUrl(LABS_URL)
  } catch (e) {
    log(`labs 展示名抓取失败，回退 id 推断：${e.message}`)
  }

  log('构建预设与品牌数据…')
  const { presets: data, brands } = await buildCatalog({
    catalog,
    labsHtml,
    fetchText: fetchByUrl,
    readLocalLogo,
    logger: (...args) => log(...args),
  })

  fs.mkdirSync(path.dirname(PRESETS_PATH), { recursive: true })
  // 预设表逐条一行：几百条记录按两空格缩进会多占约 150 KB，逐条一行也让 diff 只落在改动的模型上。
  const modelsJson = data.models.map((model) => JSON.stringify(model)).join(',\n')
  const presetsText = `{\n${Object.entries(data)
    .filter(([key]) => key !== 'models')
    .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`)
    .join('\n')}\n  "models": [\n${modelsJson}\n  ]\n}\n`
  fs.writeFileSync(PRESETS_PATH, presetsText, 'utf8')
  // 图标同样是逐条一行：单条 body 很长，缩进对可读性没有帮助。
  const brandsJson = Object.entries(brands)
    .map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`)
    .join(',\n')
  fs.writeFileSync(BRANDS_PATH, `{\n${brandsJson}\n}\n`, 'utf8')

  const kb = (value) => `${(Buffer.byteLength(value) / 1024).toFixed(0)} KB`
  log(`写入 .cache/models-dev/output/modelPresets.json：${data.models.length} 条（${kb(fs.readFileSync(PRESETS_PATH, 'utf8'))}）`)
  log(
    `写入 .cache/models-dev/output/brandData.json：${Object.keys(brands.logos).length} 个图标、` +
      `${Object.keys(brands.labs).length} 个 lab、${Object.keys(brands.providers).length} 个供应商（${kb(fs.readFileSync(BRANDS_PATH, 'utf8'))}）`,
  )
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error)
  process.exit(1)
})
