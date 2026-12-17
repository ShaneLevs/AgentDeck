// 组装 Tauri 的 sidecar 资源目录：把 preload 构建产物与 sidecar 源码放到同一目录。
//
// 三者必须同级：
//   server.js  require('./services.js')、require('./utools-shim')
//   services.js 里 usage-async 用 __dirname 拼 services/usage-worker.js 的路径

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')

const dest = path.join(root, 'src-tauri/resources/sidecar')

const files = [
  // preload 源码入口（services/ 与 node_modules 在下面整体复制）
  [path.join(root, 'dist/preload/services.js'), 'services.js'],
  // sidecar 自身
  [path.join(root, 'desktop/sidecar/server.js'), 'server.js'],
  [path.join(root, 'desktop/sidecar/utools-shim.js'), 'utools-shim.js'],
  [path.join(root, 'desktop/sidecar/package.json'), 'package.json'],
  // 共享本地文档库（与 uTools preload 同一份实现）；同时覆盖开发期的转发文件。
  // local-db.js 放在 sidecar 根目录，它用相对路径 require 的同级依赖也必须一并复制到根目录，
  // 否则启动时会 MODULE_NOT_FOUND（services/ 里虽有同名文件，但 Node 不会去那里解析 ./xxx）。
  [path.join(root, 'public/preload/services/local-db.js'), 'local-db.js'],
  [path.join(root, 'public/preload/services/legacy.js'), 'legacy.js'],
  [path.join(root, 'public/preload/services/portable-docs.js'), 'portable-docs.js'],
  [path.join(root, 'public/preload/services/sync-manifest.js'), 'sync-manifest.js'],
  [path.join(root, 'public/preload/services/portable-sanitize.js'), 'portable-sanitize.js'],
  [path.join(root, 'public/preload/services/sync-key.js'), 'sync-key.js'],
  [path.join(root, 'public/preload/services/crypto.js'), 'crypto.js'],
]

fs.mkdirSync(dest, { recursive: true })

for (const [src, name] of files) {
  if (!fs.existsSync(src)) {
    console.error(`[prepare-sidecar] 缺少 ${src}；请先执行 npm run build 生成 dist/preload`)
    process.exit(1)
  }
  fs.copyFileSync(src, path.join(dest, name))
  const size = (fs.statSync(src).size / 1024).toFixed(0)
  console.log(`[prepare-sidecar] ${name}  ${size} KB`)
}

// preload 现在按源码模块加载：services.js 会 require ./services/* 和随包 node_modules。
for (const [src, name] of [
  [path.join(root, 'dist/preload/services'), 'services'],
  [path.join(root, 'dist/preload/node_modules'), 'node_modules'],
  [path.join(root, 'dist/preload/shared'), 'shared'],
]) {
  if (!fs.existsSync(src)) {
    console.error(`[prepare-sidecar] 缺少 ${src}；请先执行 npm run build 生成 dist/preload`)
    process.exit(1)
  }
  fs.rmSync(path.join(dest, name), { recursive: true, force: true })
  fs.cpSync(src, path.join(dest, name), { recursive: true })
  console.log(`[prepare-sidecar] ${name}/  已复制`)
}

// 静态校验 sidecar 根目录入口的本地 require 闭包是否都已在产物目录中。
// 防止以后共享模块新增相对依赖，却忘了在 files 清单里补拷贝，导致桌面版启动即 MODULE_NOT_FOUND。
const visited = new Set()
const missing = []
const resolveLocal = (base) => {
  const candidates = [
    `${base}.js`,
    `${base}.json`,
    path.join(base, 'index.js'),
    base,
  ]
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
}
const checkRequires = (file) => {
  if (visited.has(file) || !fs.existsSync(file)) return
  visited.add(file)
  const dir = path.dirname(file)
  const source = fs.readFileSync(file, 'utf8')
  const localRequires = new Set()
  for (const match of source.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const base = path.resolve(dir, match[1])
    // 只校验落在 sidecar 产物目录内的相对依赖；共享根目录以外的不归这里管
    if (!base.startsWith(dest + path.sep)) continue
    const resolved = resolveLocal(base)
    if (!resolved) {
      missing.push(`${path.relative(dest, file)} → ${match[1]}`)
      continue
    }
    localRequires.add(resolved)
  }
  for (const next of localRequires) {
    if (next.endsWith('.js')) checkRequires(next)
  }
}

for (const [, name] of files) {
  if (name.endsWith('.js')) checkRequires(path.join(dest, name))
}
if (missing.length > 0) {
  console.error('[prepare-sidecar] 以下本地 require 在产物目录中找不到对应文件：')
  for (const item of missing) console.error(`  - ${item}`)
  process.exit(1)
}

console.log(`[prepare-sidecar] 输出目录 ${path.relative(root, dest)}`)
