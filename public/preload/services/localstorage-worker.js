// 订阅「平台登录态」采集 worker（Chromium localStorage 扫描）。
//
// 为什么单独一个 worker：DeepSeek 的 userToken 存在 localStorage 的 LevelDB 里，
// 读取要遍历每个 profile 的 `Local Storage/leveldb`、复制后解 Snappy/Zstd 压缩的
// block（实测单个 profile 约 90ms，含 20MB 文件），全在主线程跑会卡住弹窗。
// Cookie 那份扫描走 cookie-worker.js，两者互不影响。
//
// 协议：主线程 postMessage({ id, origins, keys, customDirs, preferredBrowser })；
// worker 回 { id, ok:true, result } 或 { id, ok:false, error }。
// result 是 browser-localstorage.findLocalStorage 的返回值（纯 JSON）。
//
// 宿主兼容与 cookie-worker.js 相同：worker_threads 优先，被裁剪的宿主由
// worker-runner 改成 Electron Node 子进程 fork 本文件，此时走 process IPC。
const { parentPort } = require('node:worker_threads')

const childProcessIpc = !parentPort && typeof process.send === 'function'
if (!parentPort && !childProcessIpc) {
  throw new Error('localStorage 采集 worker 缺少可用的 IPC 通道')
}

const send = (message) => {
  if (parentPort) parentPort.postMessage(message)
  else process.send(message)
}

// 按需加载：worker 起进程要快，真正扫描时才碰 fs / 压缩库
const scan = (payload) => {
  const { findLocalStorage } = require('./browser-localstorage')
  return findLocalStorage({
    origins: Array.isArray(payload.origins) ? payload.origins : [],
    keys: Array.isArray(payload.keys) ? payload.keys : [],
    customDirs: Array.isArray(payload.customDirs) ? payload.customDirs : [],
    preferredBrowser: typeof payload.preferredBrowser === 'string' ? payload.preferredBrowser : '',
  })
}

const handleMessage = (payload) => {
  const id = payload && payload.id
  try {
    const result = scan(payload || {})
    send({ id, ok: true, result })
  } catch (e) {
    send({ id, ok: false, error: String((e && e.message) || e) })
  }
}

if (parentPort) parentPort.on('message', handleMessage)
else process.on('message', handleMessage)
