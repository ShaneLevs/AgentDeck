// 完整配置跨设备同步冒烟测试：node tests/smoke-sync-secrets-test.cjs（仓库根目录运行）
// 验证新协议：共享同步密钥加密敏感字段、推送/拉取双向转换、新设备还原完整凭据、
// 旧脱敏快照兼容、以及 db-import 还原宿主镜像文档。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const nodeCrypto = require('node:crypto')

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-sync-home-'))
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-sync-secrets-'))
process.env.HOME = HOME
process.env.USERPROFILE = HOME
process.env.AGENTDECK_DATA_DIR = DATA_DIR
delete process.env.AGENTDECK_LOCALE

const hostStore = new Map()
let hostRev = 0
const hostClone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
const seedHostDoc = (doc) => {
  const cur = hostStore.get(doc._id)
  const stored = hostClone(doc)
  stored._rev = `${cur ? 2 : 1}-${++hostRev}`
  hostStore.set(doc._id, stored)
  return stored
}
const hostDb = {
  get: (id) => (hostStore.has(String(id)) ? hostClone(hostStore.get(String(id))) : null),
  put: (doc) => {
    if (!doc || !doc._id) return { error: true, name: 'bad_request' }
    const cur = hostStore.get(doc._id)
    if (cur && cur._rev && doc._rev !== cur._rev) return { error: true, name: 'conflict' }
    seedHostDoc(doc)
    return { ok: true, id: doc._id }
  },
  remove: (idOrDoc) => {
    const id = typeof idOrDoc === 'object' ? idOrDoc._id : idOrDoc
    hostStore.delete(String(id))
    return { ok: true, id }
  },
  allDocs: () => [...hostStore.values()].map(hostClone),
  replicateStateFromCloud: () => 0,
}
global.window = {
  utools: {
    getPath: () => HOME,
    getNativeId: () => 'host-test',
    db: hostDb,
  },
}

const localDb = require('../public/preload/services/local-db')
const localCrypto = require('../public/preload/services/crypto')
const syncKeyStore = require('../public/preload/services/sync-key')
const utoolsSync = require('../public/preload/services/utools-sync')
const dbImport = require('../public/preload/services/db-import')
const {
  mirrorPayload,
  mirrorHash,
  hostMirrorHash,
  hostMirrorPayload,
  restoreMirrorDoc,
  hasSyncCiphertext,
  syncKeyMatchesDoc,
} = require('../public/preload/services/portable-sanitize')
const { SYNC_MANIFEST_ID, SYNC_KEY_ID, isPortableDoc } = require('../public/preload/services/portable-docs')
const { buildEntriesFromDocs, makeManifest, sameVersion, entriesEqual } = require('../public/preload/services/sync-manifest')

let passed = 0
let failed = 0
const ok = (cond, name) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.error(`  ✗ ${name}`) }
}
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), `${name}（got=${JSON.stringify(a)} want=${JSON.stringify(b)}）`)

const localManifest = () => localDb.readSyncManifest()
const hostManifest = () => hostDb.get(SYNC_MANIFEST_ID)
const hostKeyDoc = () => hostDb.get(SYNC_KEY_ID)
const findHost = (id) => hostDb.get(id)

const resetWorld = () => {
  localDb.setWriteHook(null)
  localDb.withSyncApplying(() => {
    for (const doc of localDb.allDocs()) {
      if (isPortableDoc(doc._id)) localDb.remove(doc._id)
    }
    localDb.remove(SYNC_MANIFEST_ID)
  })
  hostStore.clear()
  hostRev = 0
}

const seedHostManifest = (version, { entries, docs = [] } = {}) => {
  for (const doc of docs) seedHostDoc(doc)
  const computed = entries || buildEntriesFromDocs(
    [...hostStore.values()].filter((doc) => isPortableDoc(doc._id)),
    { host: true },
  )
  const manifest = makeManifest({ version, entries: computed, updatedAt: version.ts })
  seedHostDoc(manifest)
  return manifest
}

console.log('1. 镜像变换：敏感字段共享密钥加密，还原后本地形态可用')
const syncKey1 = syncKeyStore.getOrCreateSyncKey()
const localProviderKey = localCrypto.encrypt('sk-live')
const localConfigKey = localCrypto.encrypt('cfg-live')
const localProvidersDoc = {
  _id: 'agentdeck_common_providers',
  data: {
    providers: [{
      name: 'P1',
      apiKey: localProviderKey,
      headers: { Authorization: 'Bearer live-h' },
      models: [{ id: 'm1', extraHeaders: { 'X-M': 'live-m' } }],
    }],
  },
  updatedAt: 10,
}
const localMcpDoc = {
  _id: 'agentdeck_common_mcp',
  data: {
    mcpServers: {
      srv: {
        type: 'stdio',
        command: 'node',
        env: { TOKEN: 'live-mcp-token' },
        headers: { A: 'live-mcp-h' },
      },
    },
  },
  updatedAt: 10,
}
const localConfigDoc = {
  _id: 'agentdeck_config_live',
  name: 'live',
  key: localConfigKey,
  extraFields: [{ key: 'FOO', value: 'live-extra' }],
  updatedAt: 10,
}
const mirrorProviders = mirrorPayload(localProvidersDoc)
const mirrorMcp = mirrorPayload(localMcpDoc)
const mirrorConfig = mirrorPayload(localConfigDoc)

const mirrorProvider = mirrorProviders.data.providers[0]
ok(syncKeyStore.isSyncCiphertext(mirrorProvider.apiKey), '供应商 apiKey 以 s1 密文进入镜像')
ok(syncKeyStore.isSyncCiphertext(mirrorProvider.headers.Authorization), '供应商请求头值以 s1 密文进入镜像')
ok(syncKeyStore.isSyncCiphertext(mirrorProvider.models[0].extraHeaders['X-M']), '模型 extraHeaders 值以 s1 密文进入镜像')
ok(syncKeyStore.isSyncCiphertext(mirrorMcp.data.mcpServers.srv.env.TOKEN), 'MCP env 值以 s1 密文进入镜像')
ok(syncKeyStore.isSyncCiphertext(mirrorMcp.data.mcpServers.srv.headers.A), 'MCP headers 值以 s1 密文进入镜像')
ok(syncKeyStore.isSyncCiphertext(mirrorConfig.key), 'Claude 配置 key 以 s1 密文进入镜像')
ok(syncKeyStore.isSyncCiphertext(mirrorConfig.extraFields[0].value), 'Claude 配置 extraFields 值以 s1 密文进入镜像')
const mirroredJson = JSON.stringify([mirrorProviders, mirrorMcp, mirrorConfig])
ok(!mirroredJson.includes('sk-live') && !mirroredJson.includes('live-h') && !mirroredJson.includes('live-mcp-token') && !mirroredJson.includes('cfg-live') && !mirroredJson.includes('live-extra'), '镜像文档不含任何明文凭据')
eq(hostMirrorHash(mirrorProviders), mirrorHash(localProvidersDoc), '本地文档与宿主镜像文档的哈希一致')
eq(mirrorHash(localProvidersDoc), mirrorHash(localProvidersDoc), '镜像哈希确定性（重复计算一致）')

const restoredProviders = restoreMirrorDoc(mirrorProviders, syncKey1).data.providers[0]
eq(localCrypto.decrypt(restoredProviders.apiKey), 'sk-live', '供应商 apiKey 还原后可用本机密钥解密')
eq(restoredProviders.headers, { Authorization: 'Bearer live-h' }, '供应商请求头还原为明文')
eq(restoredProviders.models[0].extraHeaders, { 'X-M': 'live-m' }, '模型 extraHeaders 还原为明文')
const restoredMcp = restoreMirrorDoc(mirrorMcp, syncKey1).data.mcpServers.srv
eq(restoredMcp.env, { TOKEN: 'live-mcp-token' }, 'MCP env 还原为明文')
eq(restoredMcp.headers, { A: 'live-mcp-h' }, 'MCP headers 还原为明文')
const restoredConfig = restoreMirrorDoc(mirrorConfig, syncKey1)
eq(localCrypto.decrypt(restoredConfig.key), 'cfg-live', 'Claude 配置 key 还原后可用本机密钥解密')
eq(restoredConfig.extraFields, [{ key: 'FOO', value: 'live-extra' }], 'Claude 配置 extraFields 还原为明文')

const wrongKey = nodeCrypto.randomBytes(32)
ok(syncKeyMatchesDoc(mirrorProviders, syncKey1), '正确同步密钥通过 keyId 校验')
ok(!syncKeyMatchesDoc(mirrorProviders, wrongKey), '错误同步密钥无法通过 keyId 校验')
eq(syncKeyStore.decryptWithSyncKey(wrongKey, mirrorProvider.apiKey), null, '错误同步密钥解不开密文')
ok(hasSyncCiphertext(mirrorProviders) && !hasSyncCiphertext(localProvidersDoc), '密文检测只命中镜像文档')

console.log('2. 推送：完整配置镜像到 utools.db 并写入共享同步密钥文档')
resetWorld()
localDb.setWriteHook(null)
localDb.putForce(localProvidersDoc)
localDb.putForce(localMcpDoc)
localDb.putForce(localConfigDoc)
utoolsSync.syncNow()
const pushedProviders = findHost('agentdeck_common_providers')
const pushedMcp = findHost('agentdeck_common_mcp')
const pushedConfig = findHost('agentdeck_config_live')
const pushedKey = hostKeyDoc()
ok(!!pushedKey && syncKeyStore.normalizeKey(pushedKey.key)?.equals(syncKey1), '宿主同步密钥文档与本地共享密钥一致')
ok(syncKeyStore.isSyncCiphertext(pushedProviders?.data?.providers?.[0]?.apiKey), '供应商 apiKey 随快照推送到宿主（密文）')
ok(syncKeyStore.decryptWithSyncKey(syncKey1, pushedProviders.data.providers[0].apiKey) === 'sk-live', '宿主密文用同步密钥可解出原值')
ok(syncKeyStore.isSyncCiphertext(pushedMcp?.data?.mcpServers?.srv?.env?.TOKEN), 'MCP env 随快照推送到宿主（密文）')
ok(syncKeyStore.isSyncCiphertext(pushedConfig?.extraFields?.[0]?.value), '配置 extraFields 随快照推送到宿主（密文）')
const pushedJson = JSON.stringify([pushedProviders, pushedMcp, pushedConfig])
ok(!pushedJson.includes('sk-live') && !pushedJson.includes('live-extra') && !pushedJson.includes('live-mcp-token'), '宿主业务文档不含明文凭据')
ok(entriesEqual(localManifest().entries, hostManifest().entries), '推送后两侧清单 entries 一致（含凭据密文哈希）')
eq(localCrypto.decrypt(localDb.get('agentdeck_config_live').key), 'cfg-live', '推送后本地凭据保持本机形态')

console.log('3. 新设备拉取：云端快照还原完整配置并采用云端同步密钥')
const peerKey = nodeCrypto.randomBytes(32)
const peerProvidersLocal = {
  _id: 'agentdeck_common_providers',
  data: {
    providers: [{
      name: 'Peer',
      apiKey: localCrypto.encrypt('sk-peer'),
      headers: { Authorization: 'Bearer peer-h' },
      models: [{ id: 'pm', extraHeaders: { 'X-P': 'peer-m' } }],
    }],
  },
  updatedAt: 300,
}
const peerMcpLocal = {
  _id: 'agentdeck_common_mcp',
  data: { mcpServers: { p: { command: 'peer', env: { TOKEN: 'peer-mcp' }, headers: { B: 'peer-mh' } } } },
  updatedAt: 300,
}
const peerConfigLocal = {
  _id: 'agentdeck_config_peer',
  name: 'peer-config',
  key: localCrypto.encrypt('cfg-peer'),
  extraFields: [{ key: 'BAR', value: 'peer-extra' }],
  updatedAt: 300,
}
const peerMirrorDocs = [
  mirrorPayload(peerProvidersLocal, { key: peerKey }),
  mirrorPayload(peerMcpLocal, { key: peerKey }),
  mirrorPayload(peerConfigLocal, { key: peerKey }),
]
hostStore.clear()
hostRev = 0
seedHostDoc({ _id: SYNC_KEY_ID, key: peerKey.toString('hex'), updatedAt: 250 })
const peerEntries = buildEntriesFromDocs(peerMirrorDocs, { host: true })
const peerVersion = { ts: localManifest().version.ts + 1000, device: 'peer-device' }
for (const doc of peerMirrorDocs) seedHostDoc(doc)
seedHostManifest(peerVersion, { entries: peerEntries, docs: [] })

utoolsSync.syncNow()
ok(syncKeyStore.tryReadSyncKey()?.equals(peerKey), '拉取后本地采用云端同步密钥')
const pulledProvider = localDb.get('agentdeck_common_providers')?.data?.providers?.[0]
eq(pulledProvider?.name, 'Peer', '拉取覆盖供应商主档')
eq(localCrypto.decrypt(pulledProvider?.apiKey), 'sk-peer', '新设备还原供应商 apiKey（本机密钥可解）')
eq(pulledProvider?.headers, { Authorization: 'Bearer peer-h' }, '新设备还原供应商请求头')
eq(pulledProvider?.models?.[0]?.extraHeaders, { 'X-P': 'peer-m' }, '新设备还原模型 extraHeaders')
const pulledMcp = localDb.get('agentdeck_common_mcp')?.data?.mcpServers?.p
eq(pulledMcp?.env, { TOKEN: 'peer-mcp' }, '新设备还原 MCP env')
eq(pulledMcp?.headers, { B: 'peer-mh' }, '新设备还原 MCP headers')
const pulledConfig = localDb.get('agentdeck_config_peer')
eq(localCrypto.decrypt(pulledConfig?.key), 'cfg-peer', '新设备还原 Claude 配置 key')
eq(pulledConfig?.extraFields, [{ key: 'BAR', value: 'peer-extra' }], '新设备还原 extraFields')
ok(sameVersion(localManifest().version, peerVersion), '拉取后本地清单采用云端版本')
ok(entriesEqual(localManifest().entries, peerEntries), '拉取后本地清单 entries 与云端一致')
ok(localDb.get(SYNC_KEY_ID) === null, '同步密钥不落入本地业务文档库')

console.log('4. 拉取后本地继续修改并推送：沿用云端同步密钥重新加密')
const currentPeerConfig = localDb.get('agentdeck_config_peer')
localDb.put({ ...currentPeerConfig, name: 'peer-config-edited' })
ok(localManifest().version.ts > peerVersion.ts, '本地修改推进清单版本')
utoolsSync.syncNow()
eq(findHost('agentdeck_config_peer')?.name, 'peer-config-edited', '本地修改推送到宿主')
ok(syncKeyStore.normalizeKey(hostKeyDoc()?.key)?.equals(peerKey), '推送沿用同一把云端同步密钥')
ok(syncKeyStore.decryptWithSyncKey(peerKey, findHost('agentdeck_config_peer')?.key) === 'cfg-peer', '本地修改后的宿主密文仍可用云端同步密钥解开')
ok(syncKeyStore.isSyncCiphertext(findHost('agentdeck_config_peer')?.extraFields?.[0]?.value), '拉取后再推送的 extraFields 仍为密文')

console.log('5. 密钥不匹配：拒绝覆盖本地，等待重试')
const wrongHostKey = nodeCrypto.randomBytes(32)
seedHostDoc({ _id: SYNC_KEY_ID, key: wrongHostKey.toString('hex'), updatedAt: 900 })
const bumpVersion = { ts: localManifest().version.ts + 1000, device: 'bad-key-peer' }
seedHostManifest(bumpVersion, { entries: localManifest().entries })
const beforeLocal = JSON.stringify(localDb.get('agentdeck_config_peer'))
utoolsSync.syncNow()
eq(localDb.get('agentdeck_config_peer')?.name, 'peer-config-edited', '密钥不匹配时本地文档保持不变')
eq(JSON.stringify(localDb.get('agentdeck_config_peer')), beforeLocal, '密钥不匹配时本地文档内容零改动')
ok(sameVersion(localManifest().version, bumpVersion) === false, '密钥不匹配时不采用云端清单版本')
ok(syncKeyStore.tryReadSyncKey()?.equals(peerKey), '密钥不匹配时不覆盖本地同步密钥')

console.log('6. 旧版脱敏快照：无同步密钥文档时仍按遗留规则保留本机凭据')
resetWorld()
localDb.setWriteHook(null)
localDb.putForce({
  _id: 'agentdeck_common_providers',
  data: { providers: [{ name: 'old-shape', apiKey: localCrypto.encrypt('sk-local-legacy'), headers: { A: '1' } }] },
  updatedAt: 10,
})
const legacyHostDoc = {
  _id: 'agentdeck_common_providers',
  data: { providers: [{ name: 'old-shape', apiKey: '', headers: { A: '1' } }] },
  updatedAt: 100,
}
const legacyEntries = buildEntriesFromDocs([legacyHostDoc], { host: true })
seedHostDoc(legacyHostDoc)
const legacyVersion = { ts: localManifest().version.ts + 1000, device: 'legacy-device' }
seedHostManifest(legacyVersion, { entries: legacyEntries })
utoolsSync.syncNow()
eq(localCrypto.decrypt(localDb.get('agentdeck_common_providers')?.data?.providers?.[0]?.apiKey), 'sk-local-legacy', '旧版脱敏快照不清空本机已有 API Key')
ok(sameVersion(localManifest().version, legacyVersion), '旧版脱敏快照正常完成拉取')

console.log('7. db-import：宿主新协议镜像文档还原为本地形态')
resetWorld()
localDb.setWriteHook(null)
const importKey = nodeCrypto.randomBytes(32)
const importLocal = {
  _id: 'agentdeck_common_providers',
  data: {
    providers: [{
      name: 'Imported',
      apiKey: localCrypto.encrypt('sk-import'),
      headers: { Authorization: 'Bearer import-h' },
      models: [{ id: 'im', extraHeaders: { 'X-I': 'import-m' } }],
    }],
  },
  updatedAt: 500,
}
const importMirror = mirrorPayload(importLocal, { key: importKey })
hostStore.clear()
hostRev = 0
seedHostDoc({ _id: SYNC_KEY_ID, key: importKey.toString('hex'), updatedAt: 400 })
seedHostDoc(importMirror)
const importResult = dbImport.importUtoolsData(true)
const importedProvider = localDb.get('agentdeck_common_providers')?.data?.providers?.[0]
ok(importResult.imported >= 1, 'db-import 导入宿主镜像文档')
eq(importedProvider?.name, 'Imported', 'db-import 保留主档结构')
eq(localCrypto.decrypt(importedProvider?.apiKey), 'sk-import', 'db-import 解密并还原供应商 API Key')
eq(importedProvider?.headers, { Authorization: 'Bearer import-h' }, 'db-import 还原请求头明文')
eq(importedProvider?.models?.[0]?.extraHeaders, { 'X-I': 'import-m' }, 'db-import 还原模型 extraHeaders')
ok(localDb.get(SYNC_KEY_ID) === null, 'db-import 不把同步密钥文档导入本地库')

fs.rmSync(HOME, { recursive: true, force: true })
fs.rmSync(DATA_DIR, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
