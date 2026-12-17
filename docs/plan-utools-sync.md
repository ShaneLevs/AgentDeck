# uTools 多设备同步重构方案（全局版本清单 + 整份快照覆盖）

## 1. 背景与结论

uTools 端与桌面端共用本地文档库 `~/.agentdeck/db`，但跨设备唯一的同步通道是
`window.utools.db` 及其 uTools 云同步。本地共享库不参与 uTools 云同步。

现有实现（`utools-sync.js`）采用「宿主 DB ↔ 本地库 ↔ 本地快照」的三向逐文档合并，
依赖每份文档自己的 `updatedAt` 与各设备本地的 `agentdeck_utools_sync_state`。
删除、修改、新增都出现过跨设备不同步：

- 设备 1 删除后只删了本地，云端没有跟着删，设备 2 仍读到旧数据；
- 云端删除了，设备 2 本地没删，甚至因快照缺失把本地旧数据重新推回云端；
- 设备 2 没有重新进入插件时不会拉取云端变化；
- uTools 云同步不是原子同步，多条文档可能分批到达。

本方案改为：

> **在 `utools.db` 和本地库各存一份随云端同步的清单文档
> `agentdeck_sync_manifest`。清单带全局单调版本号与完整快照索引；谁版本新，
> 谁就用整份快照覆盖另一端的可移植文档集合。删除用“清单里没有该文档”表达，
> 不依赖 uTools 云端是否同步单文档删除。**

第一阶段只考虑「两台电脑都只装 uTools」；第二阶段补上同机桌面端共享本地库的场景。

---

## 2. 同步范围

### 2.1 可移植文档（参与同步快照）

沿用 `portable-docs.js` 白名单：

- `agentdeck_common_providers`
- `agentdeck_common_mcp`
- `extra_field_keys`
- `agentdeck_group_order`
- 前缀 `agentdeck_config_*`

### 2.2 机器档（不参与同步）

统计、缓存、外观、语言、显隐、MCP 本地状态、网关配置、active config、runtime id 等，
继续只留本地库，快照覆盖不得触碰。

### 2.3 同步记账文档（特殊处理，不进入业务快照）

- `agentdeck_sync_manifest`：新清单文档，本地一份 + 镜像到 `utools.db`。
- `agentdeck_utools_sync_state`：旧协议快照，迁移完成后废弃。
- `agentdeck_utools_import_v1` / `v2`、`MARKER_ID`：旧导入标记，不导入、不展示。

---

## 3. 清单文档设计

文档 ID：`agentdeck_sync_manifest`

```json
{
  "_id": "agentdeck_sync_manifest",
  "schema": 2,
  "version": { "ts": 1766000000000, "device": "<shared nativeId>" },
  "entries": {
    "agentdeck_common_providers": "<sha1 of canonical mirror payload>",
    "agentdeck_common_mcp": "<sha1 of canonical mirror payload>",
    "agentdeck_config_xxx": "<sha1 of canonical mirror payload>"
  },
  "updatedAt": 1766000000000
}
```

字段约束：

- `schema`：协议版本，当前固定 `2`。用于未来兼容与迁移判断。
- `version.ts`：全局版本时间戳，毫秒级单调递增。
- `version.device`：写入该版本的设备 ID（`localDb.getNativeId()`），用于 `ts` 相同时决胜。
- `entries`：**当前完整快照索引**，key 为可移植文档 `_id`，value 为该文档“镜像形态”内容哈希。
  只要可移植文档存在，就必须出现在 `entries` 中；不在其中即视为已删除。
- `updatedAt`：展示/备份用时间，不参与决策。

### 3.1 版本比较规则

```js
const compareVersion = (a, b) => {
  const ats = Number(a?.ts) || 0
  const bts = Number(b?.ts) || 0
  if (ats !== bts) return ats > bts ? 1 : -1
  const ad = String(a?.device || '')
  const bd = String(b?.device || '')
  if (ad === bd) return 0
  return ad > bd ? 1 : -1
}
```

### 3.2 版本单调递增

本地清单每次因业务写入更新时：

```text
nextTs = max(Date.now(), currentManifest.version.ts + 1)
```

从云端拉取清单时，本地清单直接采用云端版本；因此本地后续再修改时
`nextTs` 一定大于刚拉到的云端版本，避免「本机改完却输给上次拉到的云端旧版本」。

时钟偏差说明：如果某设备时钟超前，它写出的版本会很大；其他设备拉取后会将本地
`version.ts` 高水位抬到该值，下一次本地修改会用 `+1` 覆盖，能够自愈。

### 3.3 内容哈希（镜像形态）

清单中的哈希计算对象是**将要写入 `utools.db` 的镜像 payload**：

1. 对本地业务文档调用 `clearSensitiveFields(doc)`；
2. 删除 `_rev`；
3. 对对象 key 递归排序后 `JSON.stringify`；
4. `sha1`（与现有 `docHash` 算法保持一致）。

这样本地完整文档（含密钥）与宿主脱敏文档都能算出同一个哈希，用于校验云端文档是否传完整、
是否与清单一致。

---

## 4. 删除语义

- **删除 = 快照中缺失**，不使用 tombstone。
- 本地删除某可移植文档：
  1. 本地文档删除成功；
  2. 本地清单 `version.ts` 前进，从 `entries` 去掉该 `_id`；
  3. uTools 侧同步时把新快照推向 `utools.db`：先写新增/修改文档，删除宿主多余文档
     （尽力而为），**最后写宿主清单**。
- 即使 `utools.db` 的 `db.remove` 没有通过云端同步到其他设备，甚至云端残留旧文档：
  - 其他设备拉取到新清单后，按 `entries` 覆盖本地：本地有但清单没有的文档会被删除；
  - 后续某次推送时再把宿主中不在 `entries` 的残留文档清理掉。
- 因此**正确性不依赖 uTools 云同步是否传播单文档删除**，只依赖清单文档能同步过去。
  清单是单条文档，天然只有一个 `_rev`/大小很小，同步确定性高。

---

## 5. 本地清单维护（关键：共享写入层）

桌面端与同机 uTools 端都通过 `local-db.js` 写 `~/.agentdeck/db`。清单推进必须下沉到
`local-db.js` 的成功写入路径，而不是只放在 `utools-sync.js` 的写钩子里
（桌面端 sidecar 不安装 uTools 写钩子，也拿不到 `utools.db`）。

### 5.1 触发点

在 `local-db.js` 的 `put` / `putForce` / `remove` 成功且 id 属于可移植文档时：

- 在该进程内，若未处于 `applyingHostSnapshot` 静默状态：
  - 重新计算本地全部可移植文档的 `entries`（从磁盘实际扫描，避免增量遗漏）；
  - `version = { ts: max(Date.now(), prev.version.ts + 1), device: getNativeId() }`；
  - 写本地清单 `agentdeck_sync_manifest`（内部低层写入，不再次触发清单推进）。
- 清单文档自身、机器档、导入/迁移标记都不触发推进。
- 若写入因 `_rev` 冲突/IO 错误失败，不推进版本。
- 旧数据初始化/强制导入结束后，在事务性收尾处显式推进一次（见迁移章节）。

### 5.2 静默应用模式

`utools-sync` 用云端清单覆盖本地时，必须让本地写入不推进版本、不触发镜像钩子：

- `local-db.js` 提供进程内静默接口（如 `withSyncApplying(fn)` 或计数器）；
- 覆盖完成后直接把本地清单写成与云端完全相同的版本。

### 5.3 进程间锁

桌面端与 uTools 端可能同时写同一数据目录。需要一个轻量共享锁（如
`~/.agentdeck/sync.lock`，`open(..., 'wx')`，带超时与陈旧锁清理）：

- 保护「读当前清单 → 重算 entries/推进 version → 写回清单」整段；
- 保护 uTools 侧「校验本地清单未被别人改过 → 应用云端快照 → 写本地清单」整段。

即使锁超时同时发生，`entries` 每次都从磁盘重算，最终状态也能根据实际本地文档收敛；
版本号在锁内基于最新值递增。

---

## 6. 同步流程（utools-sync 重构）

### 6.1 触发时机

- uTools preload 启动（`syncLifecycle`）；
- `onPluginEnter` 每次进入插件；
- 云端拉取完成后（`replicateStateFromCloud() !== 1`）；
- 本地写入钩子：不再逐条 `mirrorPut/mirrorRemove`，改为 debounce（约 300ms）
  触发一次 reconcile（写本地库后清单已推进，同步会整份快照推送）；
- 定时轮询（约 2s）：同时检查云端清单版本与本地清单版本，覆盖
  「桌面端在同机修改了本地库」「另一台设备更新了云端」「插件保持打开」的实时场景；
- 窗口聚焦时也可补触发一次。

所有触发统一走串行 `reconcile()`：`running` 标记 + `rerun` 合并，避免并发重入。

### 6.2 云端未拉完

`replicateStateFromCloud() === 1` 时：

- 不读信宿主旧副本，不向宿主写任何可移植文档或清单；
- 每 500ms 重试（沿用现有循环上限，超时后继续由后续触发重试）；
- 拉完后执行既有的一次性导入补跑，再进入 reconcile。

### 6.3 reconcile 总流程

```text
1. 若 cloudState == 1：安排等待，结束本次。
2. 读取本地清单 L（缺失/损坏则先修复：按当前本地可移植文档生成快照并推进版本）。
   校验 L.entries 与磁盘当前可移植文档是否一致；不一致则修复 L 并推进版本。
3. 读取宿主清单 H（db.get('agentdeck_sync_manifest')）。
4. 比较 compareVersion(L.version, H.version)：
   - L 新 / 宿主无清单 → pushLocalSnapshot(L)
   - H 新 → pullHostSnapshot(H)
   - 相同 → 校验哈希；一致结束，不一致按第 6.7 处理
```

### 6.4 本地较新：pushLocalSnapshot

按以下顺序，任何一步失败都不得提前写宿主清单：

1. 构建本地可移植快照：所有可移植文档经 `clearSensitiveFields` 脱敏、去 `_rev`；
   计算并确认 `entries` 与 L.entries 一致。
2. 逐份写入 `utools.db`：
   - `db.get(id)` 取当前 `_rev`，无则不带 `_rev`；
   - `db.put(payload)`；遇 `conflict` 时重取最新 `_rev` 重试一次（沿用现有策略）；
   - 写失败则记录日志、结束本次，等下次重试（此时宿主清单仍是旧版，
     其他设备不会应用这份未提交快照）。
3. 清理宿主中不在 L.entries 的可移植文档（`db.remove`，conflict 重取 rev 重试）。
   删除失败只记日志，不作为正确性前提；下次推送或对端校验会忽略这些残留。
4. **最后写宿主清单**：把 L 原样写入 `utools.db`（去掉本地 `_rev`，带宿主当前 `_rev`）。
   - 若写冲突，重读宿主清单；若宿主版本已 ≥ L，放弃本次 push，安排重新 reconcile；
   - 否则用新 `_rev` 重试。
5. 写完后回读宿主清单：若 `version` 不等于 L.version（云端并发覆盖过），安排重新 reconcile。

### 6.5 云端较新：pullHostSnapshot

1. **完整性校验**（防止 uTools 云同步分批到达导致误删）：
   - 对 H.entries 中每个 `id -> hash`：
     - `db.get(id)` 必须存在；
     - 去掉 `_rev` 后按镜像规则计算哈希，必须等于 `hash`；
   - 任一缺失/不一致 → 判定「云端快照还未传完」，不修改本地任何数据，
     延迟（例如 1s）重试，直到后续触发验证通过。
2. 取锁并复核本地清单仍是第 1 步比较时的 L（若被同机桌面端/其他触发改过，放弃本次拉取，
   重新 reconcile）。
3. 删除本地可移植文档中不在 H.entries 的 `_id`（静默模式，不推进版本）。
4. 对 H.entries 中每份文档：
   - 取宿主 payload（去掉 `_rev`）；
   - 调用权威模式的 `mergePortableDoc(hostPayload, localExisting, { authoritative: true })`
     写入本地（静默模式）：
     - 仍用 `mergeLocalSensitive` 恢复本机敏感字段（供应商 apiKey/headers/models extraHeaders、
       MCP env/headers、Claude 配置 `key`、`renamedFrom` 回查等）；
     - **跳过 `shouldKeepLocalMaster` 非空保护**：清单版本已证明这是对方完整快照，
       用户删光供应商/MCP/分组等空集合必须允许覆盖。
5. 把本地清单写成 H（version/entries/updatedAt 完全一致，静默写入）。
6. 释放锁。

### 6.6 版本相同

- 若 `entries` 完全一致：认为已收敛，可顺带清理宿主不在 entries 的残留文档，结束。
- 若 `entries` 不一致（同版本内容异常/并发写入半截）：
  - 若本地可移植文档实际快照与 `L.entries` 一致，则本地推进一个版本并安排 push；
  - 否则按当前本地文档重建清单并推进版本后 push。

### 6.7 失败与重试策略

- 网络/IO/`_rev` 冲突不更新版本，不推进“已同步”标记；所有判断都由两侧清单即时计算得出，
  本身不需要额外“已同步版本”状态。
- push 中断留下的宿主中间态由“宿主清单最后写”保证不会被对端当成完整快照。
- pull 完整性校验失败绝不删除本地文档，只重试。
- 错误统一记录 `[utools-sync]` 日志（版本比较结果、决策方向、校验失败项、重试次数、推送/拉取数量）。

### 6.8 备份（建议）

在 pull 覆盖本地前，可把当前本地可移植文档快照备份到
`~/.agentdeck/sync-backups/<device>-<unix-ms>/`（保留最近 N 份），方便误覆盖恢复。
备份不参与同步。

---

## 7. 场景推演

### 7.1 uTools-only：设备 1 删除配置

1. 设备 1 本地删除 `agentdeck_config_a`；
2. 本地清单版本 +1，`entries` 不再含 `agentdeck_config_a`；
3. 设备 1 uTools reconcile：本地较新 → 推剩余文档到 `utools.db` → 删宿主多余文档
   （即使这一步云端没同步删除也无妨）→ 最后写新宿主清单；
4. 设备 2 云端拉到新清单 → 校验 entries 文档齐全 → 本地快照覆盖：
   删除本地 `agentdeck_config_a`，其余保持；本地清单同步到新版本。
5. 结果：两台设备都删除了该配置。

### 7.2 uTools-only：云端删了、设备 2 本地没删

设备 2 以云端清单为唯一依据：`entries` 不含该文档即删除本地；不再存在
「云端没有 → 用本地 `!stamp` 分支重新 `mirrorPut` 回云端」的复活路径。

### 7.3 uTools-only：新增/修改

设备 1 本地写入后清单版本推进、entries 包含新文档/新哈希；云端清单更新后
设备 2 校验内容哈希一致，整份快照覆盖本地，新增和修改一并生效。

### 7.4 云同步分批到达

设备 2 先收到清单、后收到内容文档：完整性校验发现缺少文档/哈希不符 → 不删除本地任何东西 →
延迟重试；内容全部到达后一次覆盖成功。

### 7.5 同机桌面端修改

1. 桌面端通过共享 `local-db.js` 修改 `~/.agentdeck/db` 中可移植文档；
2. `local-db.js` 写入成功即推进本地清单版本与 entries（桌面端不碰 `utools.db`）；
3. 同机 uTools 端下一次 reconcile（触发或轮询/文件变化检测）发现本地清单比云端新
   → pushLocalSnapshot，把桌面端的增删改整份推到云端；
4. 其他设备按云端新清单覆盖本地，同步完成。

---

## 8. 桌面端与同机共存

- 桌面端无需安装 `utools-sync` 写钩子；清单推进在共享 `local-db.js` 层自动完成。
- 同机 uTools 端是唯一上行出口：桌面端写入后需等该机运行 uTools 插件才会上传云端。
  这是“唯一跨设备通道为 `utools.db`”决定的，不改变。
- 同机 uTools 端拉取云端新快照覆盖本地时，桌面端下次读盘即可看到新数据（local-db 无内存缓存）。
- 并发保护：共享锁 + pull 前复核本地清单，若比较期间桌面端又改过本地（版本变了），
  放弃本次 pull 并重新比较/推送，避免覆盖刚做的桌面修改。
- 纯桌面端、从未运行 uTools 的电脑无法跨设备同步（非本方案目标）。

---

## 9. 代码改动清单

| 位置 | 改动 |
|---|---|
| `public/preload/services/sync-manifest.js`（新增） | 清单常量/ID、schema、版本比较、镜像规范化哈希、深比较、快照 entries 构建与校验、纯函数工具 |
| `public/preload/services/portable-docs.js` | 增加 `SYNC_MANIFEST_ID` 及判定；业务可移植快照构建时排除清单/记账文档 |
| `public/preload/services/local-db.js` | 可移植文档成功写入/删除后推进本地清单（跨进程锁、从磁盘重算 entries、单调版本）；提供 `withSyncApplying` 静默接口、`withSyncLock`、低层清单写入；清单自身与机器档不触发 |
| `public/preload/services/portable-sanitize.js` | 导出镜像规范化 payload/哈希辅助；`mergePortableDoc` 增加 `authoritative` 模式（跳过非空主档保护，保留敏感字段恢复） |
| `public/preload/services/utools-sync.js` | 删除旧三向合并/`changedSince`/`sync_state` 逻辑；实现 reconcile（push/pull/equal）、完整性校验、重试、定时轮询、debounce、锁与复核；保留云 pending 等待与 `mirrorPut` 冲突重试思路 |
| `public/preload/services/db-import.js` | 排除 `SYNC_MANIFEST_ID` 的导入；旧导入/迁移收尾后初始化或推进清单；兼容旧标记 |
| `public/preload/services/renderer-db.js` | 无需暴露清单（白名单本就不含，补测试确认） |
| `public/preload/services.js` | 启动/进入触发沿用；确认云端拉取完成后 reimport 再 reconcile |
| 桌面 sidecar 打包 | 确认 `services/sync-manifest.js` 随 `services/` 一同复制 |

---

## 10. 迁移方案（旧三向合并 → 清单协议）

### 10.1 首次升级

旧设备没有清单文档。首次进入新版本时：

1. 若宿主/本地都没有 `schema: 2` 清单：
   - 先执行现有 `importUtoolsData` / `importLegacyCloudDocs`；
   - 用旧合并规则做最后一次本地与宿主的收敛（或直接基于两侧可移植文档按 updatedAt/
     非空主档保护做一次合并），得到一份合并后的本地快照；
   - 以 `ts = max(Date.now(), 两侧所有可移植文档最大 updatedAt, 旧 state 最大 updatedAt) + 1`
     生成清单 `schema: 2`，推送到宿主（文档先写、清单最后写）并写入本地。
2. 若宿主已有 `schema: 2` 清单（另一台已升级）而本地没有：
   - 先标记旧状态迁移完成；按正常 reconcile 比较：
     - 若本地存在旧协议下未同步的修改（与旧 `sync_state`/文档 `updatedAt` 判断），先按旧合并
       规则并入本地后再以更高版本 push（保证本地未同步修改不丢）；
     - 否则按 H 较新执行 pull。
3. 迁移后不再运行旧三向合并；从 `db-import` 的扫描中过滤清单与旧 state；
   可保留旧 state 文档只读用于迁移判断，之后忽略/清理。

### 10.2 版本共存风险

同步协议 `schema: 2` 需要两台设备都升级到新版本。尚未升级的旧版本写入可移植文档时
不会更新清单，会让新版本无法从清单感知变化（旧版本也不认清单）。因此：

- 发版说明中注明「多设备同步协议升级，请所有设备尽快更新到该版本」；
- 新版本检测到宿主可移植文档与宿主清单不一致且清单版本未变化时，记录日志并按
  「云端脏数据」处理：基于宿主文档重建清单并推进版本，尽量兼容旧设备残留写入
  （但不能识别旧设备单文档删除，升级前仍可能丢一次删除，需在 Release Notes 说明）。

---

## 11. 测试计划

更新/新增冒烟测试：

1. `tests/smoke-utools-sync-test.cjs`（重写/扩展）：
   - 本地新增/修改/删除 → 宿主文档与清单正确，删除体现为 entries 缺项；
   - 宿主清单较新 → 本地整份覆盖，新增/修改/删除全部生效；
   - 宿主清单提示删除但宿主旧文档仍残留（模拟云删除未传播）→ 本地仍按 entries 删除；
   - 宿主清单较新但某文档缺失/哈希不符 → 本地零改动，延迟重试，文档到达后成功；
   - 本地删光供应商/MCP（空集合）→ 推送后对端覆盖为空，不被非空保护挡住；
   - 敏感字段：宿主镜像被剥离；pull 时恢复本机凭据；删除文档时凭据一并消失；
     `renamedFrom` 改名恢复；
   - 版本相同时 `ts` 相等按 `device` 决胜；
   - 云端 pending 期间不读写宿主，就绪后 reconcile；
   - pull 校验期间本地被并发修改（清单版本前进）→ 放弃 pull 并最终以本地新版本 push；
   - push 中途失败宿主清单保持旧版；宿主多余文档在 push 时清理；
   - 同机桌面端式直接写本地（不经过 uTools 钩子）→ 清单版本推进，uTools reconcile 能上传；
   - 备份生成/清理（若实现）。
2. 新增 `tests/smoke-local-sync-manifest-test.cjs`：
   - `local-db` 可移植写入/删除自动推进清单；机器档、清单自身、静默模式不推进；
   - 版本单调递增（同毫秒连续写）；entries 按磁盘实际重算；
   - 锁/并发模拟下版本与 entries 不丢失。
3. `tests/smoke-db-import-test.cjs`：
   - 清单文档不被导入；旧 state 迁移后不再主导同步；升级初始化流程。
4. `tests/smoke-db-shim-test.cjs` / renderer 白名单：
   - 渲染层不可读写清单文档。

全量验证：

```bash
npm run version:check
npm run i18n:check
npm run routes:check
npm run services:check
npm test
npm run build
```

---

## 12. 风险与取舍

- **整份覆盖 = 最后写入者赢**：两台设备离线同时修改，版本较新的一方整体覆盖另一方，
  落败方的并发修改不会合并；这是本方案有意的简化，建议用本地备份降低损失。
- **时钟偏差**：通过单调递增版本与设备 ID 决胜，且设备拉取后高水位自愈；
  极端错误时钟仍可能短暂影响顺序，可在设置里预留「强制本机覆盖 / 强制从云端拉取」兜底（后续）。
- **uTools 云同步非原子**：由 entries 哈希完整性校验 + 清单最后写保证不误删；失败重试。
- **脱敏字段的不同步边界**：`clearSensitiveFields` 会清空 `order` / `extraFields` 等字段，
  这些字段继续只留本机（现有设计边界）；本方案不扩大同步内容。
- **单文档删除依赖**：已改为由清单缺项表达，不再依赖 uTools 是否传播 `db.remove`。

---

## 13. 实施顺序

1. 新增 `sync-manifest.js` 纯函数 + 单测。
2. `local-db.js` 接入清单推进、静默应用与共享锁 + 单测。
3. `portable-sanitize.js` 权威模式与哈希辅助。
4. 重写 `utools-sync.js` 的 reconcile（先 uTools-only，手动测试两台设备增删改）。
5. `db-import.js` 排除清单、迁移初始化。
6. 同机桌面端写入场景验证（共享本地库清单推进 + 并发锁）。
7. 全量冒烟测试 + `npm run build` 验证。
