// 跨设备同步密钥：`~/.agentdeck/sync.key`（0600），由 uTools 宿主库的
// `agentdeck_sync_key` 文档在设备之间传递。本地库凭据仍用本机 `crypto.key` 加密，
// 镜像到 `utools.db` 的敏感字段则用这把共享密钥加密成 `s1:<keyId>:<iv>:<ct>`；
// 新设备拉取时读出宿主密钥，把远端密文解密后按本机格式落库。
//
// 读路径绝不创建文件/目录：只有写入/加密路径才生成同步密钥。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const legacy = require('./legacy')

const SYNC_CIPHER_PREFIX = 's1:'
const IV_LENGTH = 16
const KEY_FILE_NAME = 'sync.key'
const CIPHER_RE = /^s1:([0-9a-f]{8}):([0-9a-f]{32}):([0-9a-f]+)$/i

// 与 local-db 的数据目录保持一致（环境变量覆盖优先）；这里不 require local-db，
// 避免 local-db → sync-manifest → portable-sanitize → sync-key → local-db 的循环依赖。
const syncKeyFile = () => {
  const override = legacy.readEnv('dataDir')
  const dir = override || path.join(os.homedir(), legacy.DATA_DIR_NAME)
  return path.join(dir, KEY_FILE_NAME)
}

const normalizeKey = (value) => {
  if (Buffer.isBuffer(value)) return value.length === 32 ? value : null
  if (value instanceof Uint8Array) {
    const buf = Buffer.from(value)
    return buf.length === 32 ? buf : null
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) return null
  return Buffer.from(trimmed, 'hex')
}

const tryReadSyncKey = () => {
  let raw
  try {
    raw = fs.readFileSync(syncKeyFile(), 'utf8')
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[sync-key] 读取同步密钥失败: ${e.message}`)
    return null
  }
  const key = normalizeKey(raw)
  if (!key) {
    console.error('[sync-key] 同步密钥文件格式无效，忽略')
    return null
  }
  return key
}

const writeKeyFile = (key) => {
  const file = syncKeyFile()
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, key.toString('hex'), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch (e) { /* Windows 忽略 */ }
  return key
}

/** 生成并落盘一把新的同步密钥；已存在则沿用磁盘上的。 */
const createSyncKey = () => writeKeyFile(crypto.randomBytes(32))

const getOrCreateSyncKey = () => tryReadSyncKey() || createSyncKey()

/** 写入指定同步密钥（拉取时采用云端密钥）；内容相同则不动磁盘。 */
const setSyncKey = (value) => {
  const key = normalizeKey(value)
  if (!key) throw new Error('同步密钥格式无效')
  const current = tryReadSyncKey()
  if (current && current.equals(key)) return key
  return writeKeyFile(key)
}

const keyIdOf = (value) => {
  const key = normalizeKey(value)
  if (!key) return ''
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8)
}

const isSyncCiphertext = (value) => typeof value === 'string' && CIPHER_RE.test(value)

const encryptWithSyncKey = (key, text) => {
  const normalized = normalizeKey(key)
  if (!normalized) throw new Error('同步密钥格式无效')
  if (text === undefined || text === null) return text
  const raw = String(text)
  if (!raw) return ''
  // IV 由「密钥 + 明文」派生：同一明文始终得到同一密文，清单哈希才能对本地文档与
  // 宿主镜像文档算出同一个值（同步密钥本身就存放在宿主库里，确定性不额外降低保密性）。
  const iv = crypto.createHmac('sha256', normalized).update(raw, 'utf8').digest().subarray(0, IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-cbc', normalized, iv)
  const encrypted = cipher.update(raw, 'utf8', 'hex') + cipher.final('hex')
  return `${SYNC_CIPHER_PREFIX}${keyIdOf(normalized)}:${iv.toString('hex')}:${encrypted}`
}

/** 解密同步密文；格式不符、密钥不匹配或解密失败返回 null。 */
const decryptWithSyncKey = (key, value) => {
  const normalized = normalizeKey(key)
  if (!normalized || typeof value !== 'string') return null
  const match = CIPHER_RE.exec(value)
  if (!match) return null
  if (match[1].toLowerCase() !== keyIdOf(normalized)) return null
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-cbc',
      normalized,
      Buffer.from(match[2], 'hex'),
    )
    return decipher.update(match[3], 'hex', 'utf8') + decipher.final('utf8')
  } catch (e) {
    return null
  }
}

module.exports = {
  SYNC_CIPHER_PREFIX,
  KEY_FILE_NAME,
  syncKeyFile,
  normalizeKey,
  tryReadSyncKey,
  createSyncKey,
  getOrCreateSyncKey,
  setSyncKey,
  keyIdOf,
  isSyncCiphertext,
  encryptWithSyncKey,
  decryptWithSyncKey,
}
