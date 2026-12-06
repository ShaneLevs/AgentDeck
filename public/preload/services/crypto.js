const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const legacy = require('./legacy')

// 密文格式：`v3:<ivHex>:<ctHex>`（本机随机密钥）
// `v2:` 是源码固定盐时代；无前缀是改名前的旧格式。两者只用于兼容解密与迁移。
// 带版本前缀而不是「先试新盐、失败再试旧盐」来判定：AES-CBC 用错钥匙解密有约 1/256
// 的概率填充恰好合法，会静默返回乱码而完全不抛错 —— 那会把乱码当 API Key 用。
const VERSION_PREFIX = 'v3:'
const V2_PREFIX = 'v2:'
const IV_LENGTH = 16

const keyFrom = (salt) => crypto.createHash('sha256').update(salt).digest()

const V2_KEY = keyFrom(legacy.CONFIG_ENCRYPTION_SALT)
const LEGACY_KEY = keyFrom(legacy.ENCRYPTION_SALT)

const keyFile = () => {
  try {
    if (legacy.readGlobal('useLocalDb') === true) {
      return path.join(require('./local-db').dataDir(), 'crypto.key')
    }
  } catch (e) {
    /* fall through */
  }
  try {
    const userData = window.utools.getPath('userData')
    if (userData) return path.join(userData, 'crypto.key')
  } catch (e) {
    /* fall through */
  }
  // 纯 Node / 未装载本地库时也要落在真实数据目录（含 2.x 目录的搬迁结果）
  try {
    return path.join(require('./local-db').dataDir(), 'crypto.key')
  } catch (e) {
    return path.join(os.homedir(), require('./legacy').DATA_DIR_NAME, 'crypto.key')
  }
}

const parseKey = (file) => {
  const encoded = fs.readFileSync(file, 'utf8').trim()
  const key = Buffer.from(encoded, 'hex')
  if (key.length === 32 && /^[0-9a-f]{64}$/i.test(encoded)) return key
  throw new Error('本机密钥文件格式无效，请恢复备份或重新登录各服务')
}

/** 密钥不存在时抛的错误码：调用方据此决定「是否创建」。 */
const NO_KEY = 'ENOKEY'

const noKeyError = () => {
  const err = new Error('本机密钥文件不存在，请恢复备份或重新登录各服务')
  err.code = NO_KEY
  return err
}

/** 只读密钥；缺文件时返回 null。**绝不创建目录或文件。** */
const tryReadKey = () => {
  let file
  try {
    file = keyFile()
  } catch (e) {
    return null
  }
  try {
    return parseKey(file)
  } catch (e) {
    if (e.code === 'ENOENT') return null
    throw e
  }
}

/**
 * 只读密钥，缺文件时抛 `code === 'ENOKEY'`。
 *
 * 之所以不在这里顺手生成：任何探测脚本（或迁移里的只读步骤）都会因此往用户家目录
 * 钉一把假密钥，而空壳目录会让「目标目录已存在」的判断成立，真正的迁移于是被跳过、
 * 用户升级后看到空库。创建只发生在 encrypt 路径（createKey）。
 */
const readKey = () => {
  const key = tryReadKey()
  if (!key) throw noKeyError()
  return key
}

/** 生成并落盘一把新密钥（仅在确实要加密时调用）。已存在则以磁盘上的为准。 */
const createKey = () => {
  const file = keyFile()
  const key = crypto.randomBytes(32)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(file, key.toString('hex'), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    return parseKey(file)
  }
  try { fs.chmodSync(file, 0o600) } catch (e) { /* Windows 忽略 */ }
  return key
}

let currentKey = null
/** 加密专用：没有密钥时创建一把并缓存。 */
const getCurrentKey = () => {
  if (!currentKey) currentKey = tryReadKey() || createKey()
  return currentKey
}

const HEX_IV_RE = /^[0-9a-f]{32}:[0-9a-f]+$/i

/** 是否为改名前的旧密文（需要旧盐才能解开，也是迁移要重加密的对象） */
const isLegacyCiphertext = (value) =>
  typeof value === 'string' && !value.startsWith(VERSION_PREFIX) && HEX_IV_RE.test(value)

const aesEncrypt = (key, text) => {
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv)
  let encrypted = cipher.update(text, 'utf8', 'hex')
  encrypted += cipher.final('hex')
  return VERSION_PREFIX + iv.toString('hex') + ':' + encrypted
}

const aesDecrypt = (key, ivHex, encryptedHex) => {
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'))
  let decrypted = decipher.update(encryptedHex, 'hex', 'utf8')
  decrypted += decipher.final('utf8')
  return decrypted
}

const encrypt = (text) => {
  if (!text) return ''
  return aesEncrypt(getCurrentKey(), String(text))
}

let warnedMissingKey = false
const warnMissingKeyOnce = () => {
  if (warnedMissingKey) return
  warnedMissingKey = true
  console.warn('[crypto] 本机密钥文件不存在，v3 密文暂时无法解开（不会自动创建，需恢复备份或重新填写）')
}

const decryptV2 = (encryptedText) => {
  if (typeof encryptedText !== 'string' || !encryptedText.startsWith(V2_PREFIX)) return encryptedText
  const parts = encryptedText.slice(V2_PREFIX.length).split(':')
  if (parts.length !== 2) return encryptedText
  try {
    return aesDecrypt(V2_KEY, parts[0], parts[1])
  } catch (error) {
    return encryptedText
  }
}

/**
 * 解密。v3 密文需要本机密钥，**缺密钥时抛 `code === 'ENOKEY'`，绝不顺手创建**。
 *
 * 读路径上创建密钥会往用户家目录钉一把假密钥，那个「只有 crypto.key 的残壳」随后
 * 会让数据目录迁移误判成「目标已有数据」而跳过，升级后配置、统计、订阅全空。
 * 需要「解不开就当空值」的调用方用 decryptSafe()。
 */
const decrypt = (encryptedText) => {
  if (!encryptedText) return ''
  if (typeof encryptedText !== 'string') return encryptedText
  let body = encryptedText
  let key = null
  if (body.startsWith(VERSION_PREFIX)) {
    key = currentKey || tryReadKey()
    if (!key) throw noKeyError()
    body = body.slice(VERSION_PREFIX.length)
  } else if (body.startsWith(V2_PREFIX)) {
    return decryptV2(body)
  } else if (isLegacyCiphertext(body)) {
    key = LEGACY_KEY
  } else {
    return encryptedText // 明文（历史遗留/手工写入），原样返回
  }
  const parts = body.split(':')
  if (parts.length !== 2) return encryptedText
  try {
    return aesDecrypt(key, parts[0], parts[1])
  } catch (error) {
    return encryptedText
  }
}

/** 解密但把「缺密钥」当空值：只用于展示/装配这类不该因缺钥崩掉的读路径。 */
const decryptSafe = (encryptedText) => {
  try {
    return decrypt(encryptedText)
  } catch (e) {
    if (e && e.code === NO_KEY) {
      warnMissingKeyOnce()
      return ''
    }
    throw e
  }
}

// 简单字符替换加密（Base64字符集 → 打乱字符集）
const encryptString = (str) => {
  if (!str) return ''
  const fromChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/='
  const toChars =   'QWERTYUIOPASDFGHJKLZXCVBNMqwertyuiopasdfghjklzxcvbnm9876543210-_='
  return str.split('').map(c => {
    const idx = fromChars.indexOf(c)
    return idx >= 0 ? toChars[idx] : c
  }).join('')
}

const decryptString = (str) => {
  if (!str) return ''
  const fromChars = 'QWERTYUIOPASDFGHJKLZXCVBNMqwertyuiopasdfghjklzxcvbnm9876543210-_='
  const toChars =   'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/='
  return str.split('').map(c => {
    const idx = fromChars.indexOf(c)
    return idx >= 0 ? toChars[idx] : c
  }).join('')
}

/** 旧密文 → 当前密文；已是新格式或明文则原样返回。迁移与写回共用。 */
const reencrypt = (value) => {
  if (typeof value !== 'string') return value
  if (!isLegacyCiphertext(value) && !value.startsWith(V2_PREFIX)) return value
  const plain = decrypt(value)
  if (plain === value) return value // 解不开就别动，留待人工排查
  return encrypt(plain)
}

module.exports = {
  encrypt,
  decrypt,
  decryptSafe,
  encryptString,
  decryptString,
  isLegacyCiphertext,
  reencrypt,
  /** 显式确保密钥存在（迁移/首次写入前调用）。只读场景不要用这个。 */
  ensureCurrentKey: () => { getCurrentKey(); return true },
  readKey,
  tryReadKey,
  keyFile,
  NO_KEY,
}
