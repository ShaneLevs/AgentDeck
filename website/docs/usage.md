---
title: 使用统计与订阅
---

# 使用统计与订阅

统计页回答两个问题：这段时间用了多少 Token，以及订阅额度还剩多少。

## Token 统计从哪里来

AgentDeck 不代理 agent 的请求（网关除外），而是读取各 CLI 自己写在磁盘上的会话记录和日志，解析出每次调用的用量后聚合。

| 应用 | 数据来源 |
|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` |
| OpenCode | `~/.local/share/opencode/opencode.db` |
| Pi Agent | `~/.pi/agent/sessions/**/*.jsonl` |
| omp | 会话目录下的 `.jsonl` 与归档的 `.jsonl.gz` |
| Codex | `CODEX_HOME/sessions/**/*.jsonl` |
| Kimi Code | `~/.kimi-code/sessions/**/wire.jsonl` |
| MiniMax Code | `~/.minimax/v2/sessions/**/messages.jsonl` |
| ZCode | `~/.zcode/cli/db/db.sqlite` |
| Grok Build | `~/.grok/sessions/<工作目录>/<会话>/usage.json`（旧版）与 `~/.grok/agent-host/sessions/<会话>/usage.json`（新版） |
| DSH | `<DSH_HOME>/sessions/**/session*.jsonl` |
| Cline | `~/.cline/data/sessions/<会话>/<会话>.json` |
| Command Code | `~/.commandcode/projects/<项目>/<会话>.jsonl` |

Qoder 与 Hermes 不提供逐次调用的用量记录，所以没有统计页。

几个口径上的约定：

- **输入 Token 含缓存**：卡片上的「输入」是未缓存输入 + 缓存读 + 缓存写。模型明细里的输入是未缓存部分。
- **日期按本地时区**：会话时间戳是 UTC，分日时换算成本地日期，否则东八区凌晨的用量会被算到前一天。
- **历史会留存**：每天的汇总落库，源文件被清理或轮转后仍能回放历史，不会归零。
- **解析在后台进行**：首次进入某页可能需要几秒，之后有缓存，再打开很快。

## 页面构成

### 概览卡片

总 Tokens、输入 Tokens（含缓存）、输出 Tokens，可按日期区间筛选（近 7 天、近 30 天或自定义）。

### 热力图

GitHub 贡献墙风格的方格，每格代表一天的用量，颜色越深用得越多。悬浮可以看到当天按 agent 分组的明细。

### Token 柱状图

「通用配置 → 统计」把各 agent 的数据合并展示，可以按天或按周堆叠，并切换「按模型」或「按 Agent」拆分。跨度超过 30 天时自动按周分桶。

分类取区间内用量前 10 名，其余并入「其他」。悬浮某一天的某个分类时，其余分类和其余日期会同步置灰，便于看单项趋势。

### 模型分布

列出各模型的会话数与 Token 占比。同一会话可能用多个模型，所以各模型会话数之和可能大于总会话数。

## 订阅用量

「通用配置 → 订阅」可以添加你自己的第三方订阅，查看 5 小时、每日、每周、月度额度或 credits 余额。

### 支持的服务

| 服务 | 凭证 |
|---|---|
| Open Design | 浏览器会话 Cookie |
| OpenCode Go | API Key |
| Command Code | API Key |
| DeepSeek | API Key（可选补充平台登录态看今日/月度，可直接从浏览器读） |
| Cline | API Key，或读取本机 Cline 客户端登录态 |
| Kimi | Code API Key（可选补充网页 Token） |
| Z.ai / GLM | API Key（可选区域：Global / BigModel CN） |
| GLM Team | API Key + 组织 ID + 项目 ID |
| MiniMax | API Key（Token Plan / 按量计费） |
| Ollama Cloud | API Key |
| Volcengine（火山方舟） | AK/SK（Coding Plan 额度） |
| StepFun（阶跃星辰） | 浏览器 Cookie 里的 Oasis-Token（Coding Plan / Token Plan） |
| Alibaba Cloud 百炼 Token Plan | 控制台 Cookie（团队 / 个人 × 国内 / 国际） |
| Wylon（新云） | 控制台 localStorage 里的登录态 `neo-dashboard-auth-session`（可从本机浏览器读取，或粘贴整段 JSON / accessToken） |
| OpenKodo | API Key（`ok_live_...`，可选从通用配置的 OpenKodo 供应商自动关联） |
| 第三方 API | New API 账号 / Key，Sub2API，或自定义余额端点 |

Cline、Kimi、Z.ai / GLM、GLM Team、MiniMax、Ollama Cloud、Volcengine、StepFun、Alibaba Cloud 百炼 Token Plan 与第三方 API 的额度读取参考了
[Javis603/token-monitor](https://github.com/Javis603/token-monitor)（MIT）。

### 凭证怎么取

**Cookie 型**会扫描本机浏览器的登录态：

- 支持的浏览器：Chrome、Edge、Brave、Chromium、Vivaldi、Arc、ego lite、Quark、QQ 浏览器等 Chromium 系应用，以及 Firefox、Safari。
- 不在清单里的 Chromium 系浏览器会被自动发现。
- macOS 首次读取会弹出钥匙串授权框，点「允许」即可。
- 找不到时可以点「选择目录」，直接指定浏览器的用户数据目录。
- 也可以手动粘贴 Cookie：在浏览器开发者工具的「应用 → Cookie」里复制值即可，只粘值也能识别。
- DeepSeek 的「平台登录态」（今日/月度用量）也在浏览器里，但存的是 localStorage 而不是 Cookie：只要在 Chrome、Edge、Brave、Arc、ego lite 等 Chromium 系浏览器里登录过 platform.deepseek.com，编辑订阅时点「重新读取」就能直接读到。\n- Alibaba Cloud 百炼 Token Plan 不自动扫描：控制台 Cookie 是一整条包含多个名称的请求头，需要在开发者工具的「网络」面板里复制任一请求的完整 Cookie 头后粘贴；个人版要从额度请求里复制，不能只复制仪表盘页面的。
- Wylon（新云）的登录态同样在浏览器 localStorage 里（键名 `neo-dashboard-auth-session`）：登录 dashboard.wylon.cn 后，选到 Wylon 时会自动读取，也可以点「从本机浏览器读取」或按 F12 → Application → Local Storage → https://dashboard.wylon.cn 复制整段值粘贴。适配器会在 accessToken 过期时自动用 refreshToken 换新并保存，不用每次重新获取；如果网页控制台先刷新过、旧 refreshToken 失效，刷新时会自动回读浏览器里最新登录态，不用手动点。StepFun 的 Oasis-Token 换新后也会自动保存。

**API Key 型**直接粘贴 Key，刷新时请求服务商的官方用量接口。

### 自动关联通用供应商

如果通用配置里已经有指向 OpenCode Go、Command Code 或 OpenKodo 的供应商，订阅页会自动出现一条带「来自通用配置」标记的条目。

- 这类条目不复制 Key，每次刷新实时读取通用配置里的 Key，在通用里换 Key 即时生效。
- 在订阅页重新粘贴 Key 会接管这条订阅，之后不再跟随通用配置。
- 删除自动条目后，同一供应商不会再自动出现；把它从通用配置里移除后，这条记录也会清理。

### 展示

每个额度窗口一行：名称、「剩余 N%」和进度条，底部显示已用与上限、重置时间。

全站统一使用「剩余」口径：进度条越长表示越充裕。剩余 ≤ 30% 显示橙色，≤ 10% 显示红色。

凭证失效不会自动删除，重新登录或换 Key 后点刷新即可恢复。

## 桌面版托盘

桌面版托盘面板的「用量」页签展示同一份统计数据，以及每条订阅的额度圆环。

- 左键点击托盘图标打开面板，右键打开主窗口。
- 面板里的订阅卡片右上角有手动刷新按钮，失败时保留缓存，不打扰。
- 还有一个小浮窗形态，一行显示网关 Token 用量、实时输出速率和订阅余量圆环。

## 关闭订阅用量

在「设置 → 通用 → 订阅用量」关闭开关后：

- 不再读取任何浏览器 Cookie。
- 不再调用订阅用量接口。
- 已保存的订阅记录仍在本机，重新开启后可以继续用。

也可以逐条删除订阅，删除时已保存的凭证一并清除。

## 相关阅读

- [数据与隐私](./data-and-privacy)
- [本地网关](./gateway)
- [通用配置](./common-config)
