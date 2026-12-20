// MCP 本地命令执行授权边界：
// 保存配置不授予执行权；启动进程前必须在 preload 侧通过原生对话框确认程序/参数/环境变量，
// 授权绑定到配置指纹，配置变化或云端替换后失效，未授权时禁止启动进程。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-mcp-auth-home-'))
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-mcp-auth-data-'))
process.env.AGENTDECK_DATA_DIR = DATA
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, '.claude')
process.env.OPENCODE_CONFIG_DIR = path.join(HOME, '.config', 'opencode')
process.env.CLINE_DIR = path.join(HOME, '.cline')
process.env.GROK_HOME = path.join(HOME, '.grok')
process.env.COMMANDCODE_HOME = path.join(HOME, '.commandcode')

const store = new Map()
let rev = 0
let nativeConfirmResult = false
const dialogs = []
globalThis.__AGENTDECK_NATIVE_CONFIRM__ = ({ title, message }) => {
  dialogs.push({ title, message })
  return nativeConfirmResult
}

global.window = {
  utools: {
    getPath: () => HOME,
    getNativeId: () => 'mcp-auth-test',
    shellOpenPath() {},
    db: {
      get: (id) => {
        const doc = store.get(String(id))
        return doc ? JSON.parse(JSON.stringify(doc)) : null
      },
      put: (doc) => {
        if (!doc || !doc._id) return { error: true, name: 'bad_request' }
        const cur = store.get(doc._id)
        if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, name: 'conflict' }
        store.set(doc._id, { ...JSON.parse(JSON.stringify(doc)), _rev: `${++rev}-fake` })
        return { ok: true, id: doc._id }
      },
      remove: (doc, maybeRev) => {
        const id = doc && typeof doc === 'object' ? doc._id : doc
        const r = doc && typeof doc === 'object' ? doc._rev : maybeRev
        const cur = store.get(String(id))
        if (!cur) return { error: true, name: 'not_found' }
        if (r && cur._rev !== r) return { error: true, name: 'conflict' }
        store.delete(String(id))
        return { ok: true }
      },
      allDocs: () => [...store.values()].map((doc) => JSON.parse(JSON.stringify(doc))),
    },
  },
}

let passed = 0
let failed = 0
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}${detail ? `（${detail}）` : ''}`) }
}

const waitFor = async (check, timeoutMs = 2000) => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

;(async () => {
  const common = require('../public/preload/services/common')
  const mcp = require('../public/preload/services/mcp')
  const mcpAuth = require('../public/preload/services/mcp-auth')
  const opencode = require('../public/preload/services/opencode')

  const marker = path.join(HOME, 'launched.txt')
  const makeConfig = (extraArg = '') => ({
    type: 'stdio',
    command: process.execPath,
    args: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran${extraArg}")`],
    env: { AGENTDECK_MARKER: 'visible-env-value' },
  })

  console.log('1. 保存配置不等于授权执行；未确认时禁止启动进程')
  common.upsertCommonMcpServer('exec-srv', makeConfig())
  ok(!fs.existsSync(marker), '保存配置后没有启动任何进程')
  ok(!mcpAuth.isAuthorized('common', 'exec-srv', makeConfig()), '保存配置后仍未授权')

  nativeConfirmResult = false
  const denied = await mcp.getMcpServerTools({ scope: 'common', name: 'exec-srv' })
  ok(!denied.success, '用户拒绝确认时返回失败')
  ok(/未授权|not authorized/i.test(denied.error || ''), '失败原因明确为未授权', denied.error)
  ok(dialogs.length === 1, '启动前弹出一次 preload 原生确认框')
  ok(dialogs[0].message.includes(process.execPath), '确认框展示实际程序路径')
  ok(dialogs[0].message.includes('AGENTDECK_MARKER=visible-env-value'), '确认框展示实际环境变量')
  ok(dialogs[0].message.includes('"node:fs"') || dialogs[0].message.includes('writeFileSync'), '确认框展示实际参数')
  ok(!fs.existsSync(marker), '拒绝确认后未启动本地进程')
  ok(!mcpAuth.isAuthorized('common', 'exec-srv', makeConfig()), '拒绝后不写入授权')

  console.log('2. 确认后授权绑定当前配置，相同配置不再重复询问')
  nativeConfirmResult = true
  await mcp.getMcpServerTools({ scope: 'common', name: 'exec-srv' })
  ok(dialogs.length === 2, '确认时再弹出一次确认框')
  ok(mcpAuth.isAuthorized('common', 'exec-srv', makeConfig()), '确认后授权绑定当前配置')
  ok(await waitFor(() => fs.existsSync(marker)), '确认后进程被启动')

  fs.rmSync(marker, { force: true })
  nativeConfirmResult = false
  await mcp.getMcpServerTools({ scope: 'common', name: 'exec-srv' })
  ok(dialogs.length === 2, '相同配置已授权时不重复弹确认框')
  ok(await waitFor(() => fs.existsSync(marker)), '已授权配置可直接启动（不依赖页面再次确认）')

  console.log('3. 配置变化后旧授权失效，必须重新确认')
  const changedConfig = makeConfig('-changed')
  common.upsertCommonMcpServer('exec-srv', changedConfig)
  ok(!mcpAuth.isAuthorized('common', 'exec-srv', makeConfig()), '配置变化后旧指纹授权失效')
  ok(!mcpAuth.isAuthorized('common', 'exec-srv', changedConfig), '新配置尚未授权')
  fs.rmSync(marker, { force: true })
  const deniedAgain = await mcp.getMcpServerTools({ scope: 'common', name: 'exec-srv' })
  ok(!deniedAgain.success, '配置变化后默认拒绝启动')
  ok(dialogs.length === 3, '配置变化后重新弹出确认框')
  ok(dialogs[2].message.includes('-changed'), '确认框展示变化后的新参数')
  ok(!fs.existsSync(marker), '变化后的配置未确认前不启动')

  console.log('4. 环境变量变化同样使授权失效')
  const envChanged = { ...changedConfig, env: { AGENTDECK_MARKER: 'changed-env-value' } }
  common.upsertCommonMcpServer('exec-srv', envChanged)
  ok(!mcpAuth.isAuthorized('common', 'exec-srv', envChanged), '环境变量变化后未授权')
  const envDenied = await mcp.getMcpServerTools({ scope: 'common', name: 'exec-srv' })
  ok(!envDenied.success && dialogs.length === 4, '环境变量变化后重新确认')
  ok(dialogs[3].message.includes('AGENTDECK_MARKER=changed-env-value'), '确认框展示变化后的环境变量')

  console.log('5. 其他作用域写入配置同样撤销授权')
  const ocCfg = { type: 'local', command: ['node', 'a.js'], environment: { A: '1' } }
  ok(mcpAuth.grant('opencode', 'oc-srv', { type: 'stdio', command: 'node', args: ['a.js'], env: { A: '1' } }), '先写入 opencode 授权')
  ok(mcpAuth.isAuthorized('opencode', 'oc-srv', { type: 'stdio', command: 'node', args: ['a.js'], env: { A: '1' } }), 'opencode 授权生效')
  opencode.setOpencodeMcpServer('oc-srv', ocCfg)
  ok(!mcpAuth.isAuthorized('opencode', 'oc-srv', { type: 'stdio', command: 'node', args: ['a.js'], env: { A: '1' } }), '重新保存 opencode MCP 配置后撤销旧授权')

  const claudeCfg = { type: 'stdio', command: 'node', args: ['c.js'], env: {} }
  mcpAuth.grant('claude', 'cl-srv', claudeCfg)
  require('../public/preload/services/config').upsertMcpServer('cl-srv', claudeCfg)
  ok(!mcpAuth.isAuthorized('claude', 'cl-srv', claudeCfg), '保存 Claude MCP 配置后撤销旧授权')

  fs.rmSync(HOME, { recursive: true, force: true })
  fs.rmSync(DATA, { recursive: true, force: true })
  console.log(`\n通过 ${passed} / ${passed + failed}`)
  if (failed) process.exit(1)
})().catch((error) => {
  console.error(error)
  process.exit(1)
})
