// preload 侧原生确认对话框：确认动作必须由 preload 自己触发，渲染层不能伪造。
// uTools 运行在 Electron 渲染进程，preload 先于页面脚本执行，这里在模块加载时
// 捕获原生 window.confirm 的引用，后续即使页面改写 window.confirm 也不会影响。
// 桌面 sidecar 没有 DOM dialog，退回系统原生对话框（macOS osascript / Windows WinForms）。
const { execFile } = require('node:child_process')

const capturedConfirm =
  typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm.bind(window)
    : null

const confirmWithSystemDialog = (title, message) =>
  new Promise((resolve) => {
    if (process.platform === 'darwin') {
      const script = [
        'on run argv',
        '  set msg to item 1 of argv',
        '  set ttl to item 2 of argv',
        '  try',
        '    set r to display dialog msg buttons {"拒绝", "允许"} default button "拒绝" cancel button "拒绝" with title ttl',
        '    if button returned of r is "允许" then return "allow"',
        '    return "deny"',
        '  on error',
        '    return "deny"',
        '  end try',
        'end run',
      ].join('\n')
      execFile(
        'osascript',
        ['-e', script, message, title],
        { encoding: 'utf8', timeout: 120000 },
        (err, stdout) => resolve(!err && String(stdout || '').trim() === 'allow'),
      )
      return
    }
    if (process.platform === 'win32') {
      const script = [
        'Add-Type -AssemblyName System.Windows.Forms',
        "$r=[System.Windows.Forms.MessageBox]::Show($env:AGENTDECK_DIALOG_MSG,$env:AGENTDECK_DIALOG_TITLE,[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Warning,[System.Windows.Forms.MessageBoxDefaultButton]::Button2)",
        "if($r -eq 'Yes'){ 'allow' } else { 'deny' }",
      ].join('; ')
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
        {
          encoding: 'utf8',
          timeout: 120000,
          windowsHide: true,
          env: {
            ...process.env,
            AGENTDECK_DIALOG_TITLE: String(title || ''),
            AGENTDECK_DIALOG_MSG: String(message || ''),
          },
        },
        (err, stdout) => resolve(!err && String(stdout || '').trim() === 'allow'),
      )
      return
    }
    resolve(false)
  })

/**
 * 弹出原生确认框。返回 true 表示用户明确同意。
 * 测试/嵌入环境可通过 globalThis.__AGENTDECK_NATIVE_CONFIRM__ 注入替代实现，
 * 正常运行时始终走 preload 捕获的原生对话框。
 */
const confirmNative = async (title, message) => {
  const text = `${String(title || '').trim()}\n\n${String(message || '').trim()}`.trim()
  const injected = globalThis.__AGENTDECK_NATIVE_CONFIRM__
  if (typeof injected === 'function') {
    try {
      return !!(await injected({ title: String(title || ''), message: String(message || ''), text }))
    } catch (e) {
      return false
    }
  }
  if (capturedConfirm) {
    try {
      return !!capturedConfirm(text)
    } catch (e) {
      return false
    }
  }
  return confirmWithSystemDialog(String(title || ''), String(message || ''))
}

module.exports = { confirmNative, hasNativeConfirm: () => !!capturedConfirm || process.platform === 'darwin' || process.platform === 'win32' }
