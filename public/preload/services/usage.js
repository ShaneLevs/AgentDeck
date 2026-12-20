// 共享 JSONL 处理管线 — Claude / Pi 复用
// 导出处理函数和工具，调用方传入 schema 映射函数适配各自格式

const db = require('./db')
const { getNativeId } = require('./config')
const modelBrands = require('./model-brands')

// 日期键必须是「本地日期」：热力图按本地日期铺格子，而各 agent 的日期口径有两套——
// Claude / Pi 取 ISO 字符串的 UTC 日期，Kimi / MiniMax / Cline / Grok / omp 取本地日期。
// 以前这里用 toISOString 生成 365 天的骨架：东八区 00:00–08:00 之间本地已是新的一天，
// UTC 还在前一天，本地日期那条数据就永远落不进窗口，当天的用量被静默丢弃。
// 现在骨架按本地日期生成，并把窗口外的已有日期一并追加（排序后返回），任何口径的数据都不丢。
//
// localDayKey 是全仓库统一的「日期键」唯一实现：接受 Date / 毫秒时间戳 / ISO 字符串，
// 一律转成本地日期。**不要在 reader 里再写 `ts.split('T')[0]` 或 `toISOString().split('T')[0]`** ——
// 那两条取的是 UTC 日期，东八区 00:00–08:00 会把当天的用量记到「昨天」，热力图「今日」恒为 0。
const localDayKey = (value) => {
  if (!value) return ''
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// 365 天空骨架（本地日期）：各 reader 的空结果兜底共用，避免再各写一份 toISOString 版本
const emptyContributions = (totalDays = 365) => {
  const now = new Date()
  const out = []
  for (let i = totalDays - 1; i >= 0; i--) {
    const d = new Date(now)
    d.setDate(d.getDate() - i)
    out.push({ date: localDayKey(d), tokens: 0, inputTokens: 0, outputTokens: 0, models: {} })
  }
  return out
}

const fillEmptyContributions = (contributions) => {
  const now = new Date()
  const dateMap = new Map()
  for (const d of contributions) dateMap.set(d.date, d)
  const result = []
  const seen = new Set()
  for (let i = 364; i >= 0; i--) {
    const d = new Date(now); d.setDate(d.getDate() - i)
    const key = localDayKey(d)
    seen.add(key)
    result.push(dateMap.get(key) || { date: key, tokens: 0, inputTokens: 0, outputTokens: 0, models: {} })
  }
  // 窗口外的已有日期（UTC 口径在跨时区边界上可能落到前一天）照样保留，不静默丢弃
  const extra = []
  for (const [key, value] of dateMap) {
    if (!seen.has(key)) extra.push(value)
  }
  if (extra.length) {
    extra.sort((a, b) => String(a.date).localeCompare(String(b.date)))
    return [...extra, ...result].sort((a, b) => String(a.date).localeCompare(String(b.date)))
  }
  return result
}

const calculateStats = (messageRecords, sessionMap, options = {}) => {
  const includeCost = options.includeCost || false
  const sessionArr = Array.from(sessionMap.values()).map(s => ({
    ...s, totalTokens: s.inputTokens + s.outputTokens + s.cacheReadTokens + s.cacheCreationTokens + s.cacheWriteTokens,
  }))
  sessionArr.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))

  const summaryInit = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cacheWriteTokens: 0, totalTokens: 0, messageCount: messageRecords.length, sessionCount: sessionMap.size }
  if (includeCost) summaryInit.totalCost = 0

  const summary = messageRecords.reduce((acc, r) => {
    acc.inputTokens += r.inputTokens
    acc.outputTokens += r.outputTokens
    acc.cacheReadTokens += r.cacheReadTokens
    if (r.cacheCreationTokens) acc.cacheCreationTokens += r.cacheCreationTokens
    if (r.cacheWriteTokens) acc.cacheWriteTokens += r.cacheWriteTokens
    acc.totalTokens += r.totalTokens
    if (includeCost && r.cost) acc.totalCost += r.cost
    return acc
  }, summaryInit)

  const modelMap = new Map()
  messageRecords.forEach(r => {
    if (!modelMap.has(r.model)) modelMap.set(r.model, { name: r.model, tokens: 0, inputTokens: 0, outputTokens: 0 })
    const m = modelMap.get(r.model)
    m.tokens += r.totalTokens; m.inputTokens += r.inputTokens; m.outputTokens += r.outputTokens
  })
  const modelStats = Array.from(modelMap.values()).sort((a, b) => b.tokens - a.tokens)

  const contributionMap = new Map()
  messageRecords.forEach(r => {
    if (!contributionMap.has(r.date)) contributionMap.set(r.date, { date: r.date, tokens: 0, inputTokens: 0, outputTokens: 0, models: {} })
    const d = contributionMap.get(r.date)
    d.tokens += r.totalTokens; d.inputTokens += r.inputTokens; d.outputTokens += r.outputTokens
    if (!d.models[r.model]) d.models[r.model] = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
    d.models[r.model].inputTokens += r.inputTokens; d.models[r.model].outputTokens += r.outputTokens
    d.models[r.model].cacheReadTokens += r.cacheReadTokens || 0
    if (r.cacheCreationTokens) d.models[r.model].cacheCreationTokens += r.cacheCreationTokens
  })

  // 双口径归一（全仓库唯一一处，reader 不必各写一遍 aggregate）：
  //   day.inputTokens          = 含缓存输入 = tokens - outputTokens（统计卡片 / 日期区间筛选直接取它）
  //   day.models[].inputTokens = 该模型的未缓存输入（页面重算模型维度时会再叠加 cache 字段）
  // 各 reader 传进来的 inputTokens 语义不同：Claude / Pi / MiniMax / omp 是未缓存输入，
  // Codex / OpenCode / ZCode 是协议原生字段。直接累加会让选日期区间后的「输入」卡片少算缓存，
  // 所以这里不看 record.inputTokens，只用 tokens / outputTokens 反推含缓存输入（幂等）。
  const dayList = Array.from(contributionMap.values())
    .map((d) => ({ ...d, inputTokens: (d.tokens || 0) - (d.outputTokens || 0) }))
    .sort((a, b) => a.date.localeCompare(b.date))

  const contributions = fillEmptyContributions(dayList)
  // summary 同口径：输入（含缓存）+ 输出 = 总量
  summary.inputTokens = summary.totalTokens - summary.outputTokens
  const avgTokensPerSession = sessionMap.size > 0 ? Math.round(summary.totalTokens / sessionMap.size) : 0
  const recentSessions = sessionArr.slice(0, 10)

  return { summary, modelStats, contributions, avgTokensPerSession, recentSessions, messageRecords }
}

// ==================== 跨 agent 统一落库（「通用」统计页数据源） ====================
// 设计：各 agent 统计页计算完成后按 agent 落库（读源文件由 agent 自己的统计页负责，
// 本层只负责存 + 纯 DB 读取聚合，「通用」统计页不重新解析任何源文件）。
// 文档 ID 按机器隔离：agentdeck_agent_usage_<agent>_<nativeId>（同 heatmap/usage_cache 先例，
// 统计派生自本机文件，跨设备同步互相覆盖无意义）。
// days 形状与 heatmap 一致：{ 'YYYY-MM-DD': { tokens, inputTokens, outputTokens, models } }
// 各 agent 统计页打开时在「计算完成」处落库（Claude 另有自己的热力图历史档）。
// 写入一律是「与已有文档合并」而不是整份覆盖（saveAgentUsage → mergeUsageDay）：
// 同一天同一模型取用量较大的一份，日期 / 模型取并集，源日志被清理或 Agent 重装后历史不缩水。

// claude / opencode / pi / codex / omp / dsh / zcode / grok / cline / commandcode / minimax / kimi：
// 「通用」统计页合并这些 agent 的落库文档；落库本身的按天 / 按模型合并对所有 agent 生效
const AGENT_USAGE_IDS = ['claude', 'opencode', 'pi', 'codex', 'omp', 'dsh', 'zcode', 'grok', 'cline', 'commandcode', 'minimax', 'kimi']

const agentUsageDocId = (agent) => `agentdeck_agent_usage_${agent}_${getNativeId()}`

// 单个模型条目的用量总量（与统计页「模型分布」同口径：输入 + 输出 + 缓存读写）。
// 合并时用它判断同一模型的两份数据哪一份更完整。
const modelUsageTotal = (m) => (
  ((m && m.inputTokens) || 0) + ((m && m.outputTokens) || 0) +
  ((m && m.cacheReadTokens) || 0) + ((m && m.cacheCreationTokens) || 0)
)

// 旧版 ZCode / DSH 落库时模型键带过 provider 前缀（provider-x/model），
// 新版本已剥掉；合并时用裸名识别「同一模型的旧写法」。
const bareModelName = (name) => {
  const text = String(name || '')
  const slash = text.indexOf('/')
  return slash >= 0 ? text.slice(slash + 1) : text
}

// 合并「同一天」的两份数据：两侧的模型全部保留，同一模型取用量较大的一份。
// 源文件被清理 / Agent 重装后，新解析出的数字往往比历史小，不能用它覆盖更完整的旧数据。
// 例外：旧前缀键（provider-x/model）遇到同名裸键时以裸键为准，避免读历史时同一模型算两遍。
// 日级 tokens / input / output 同样取较大值（不求和：日志还在时两侧是同一份数据，求和会翻倍）。
const mergeUsageDay = (stored, incoming) => {
  const incomingModels = (incoming && incoming.models) || {}
  const models = {}
  for (const [name, m] of Object.entries((stored && stored.models) || {})) {
    const bare = bareModelName(name)
    if (bare !== name && Object.prototype.hasOwnProperty.call(incomingModels, bare)) continue
    models[name] = m
  }
  for (const [name, m] of Object.entries(incomingModels)) {
    const prev = models[name]
    if (!prev || modelUsageTotal(m) >= modelUsageTotal(prev)) models[name] = m
  }
  const bigger = (key) => Math.max(
    ((stored && stored[key]) || 0),
    ((incoming && incoming[key]) || 0),
  )
  return {
    ...(stored || {}),
    ...(incoming || {}),
    tokens: bigger('tokens'),
    inputTokens: bigger('inputTokens'),
    outputTokens: bigger('outputTokens'),
    models,
  }
}

// 按日期键合并两份 days 映射（文档里的 days 与 contributions 的索引形状一致）
const mergeUsageDays = (storedDays = {}, incomingDays = {}) => {
  const out = {}
  for (const [date, day] of Object.entries(storedDays || {})) out[date] = day
  for (const [date, day] of Object.entries(incomingDays || {})) {
    out[date] = out[date] ? mergeUsageDay(out[date], day) : day
  }
  return out
}

// 落库前先与本机已有文档合并（见 mergeUsageDay）：日志被清理 / Agent 重装后，
// 源文件里已经消失的日期和模型不会被一次「重新统计」覆盖掉。
// 全零结果仍然跳过写入：OpenCode/Pi 读取失败兜底会返回空统计，避免误清历史数据。
const saveAgentUsage = (agent, contributions) => {
  // 用量落库属于本地专属数据：本地库不可用时跳过，不回退到同步库
  if (!db.canWriteLocalOnly()) return false
  try {
    const docId = agentUsageDocId(agent)
    const days = {}
    for (const day of contributions || []) {
      if (!day || !day.date || !(day.tokens > 0)) continue
      days[day.date] = {
        tokens: day.tokens,
        inputTokens: day.inputTokens || 0,
        outputTokens: day.outputTokens || 0,
        models: day.models || {},
      }
    }
    if (Object.keys(days).length === 0) return false
    const existing = db.get(docId)
    let storedDays = existing && existing.days
    // OpenCode 旧版读取器把 session_v2（model 为空）的会话记成了 unknown 模型，
    // 新版按 assistant 消息还原出真实模型后，同一天里残留的旧 unknown 条目必须丢掉，
    // 否则落库合并会永久保留这份错误归属。
    if (agent === 'opencode' && storedDays) {
      const cleaned = {}
      for (const [date, day] of Object.entries(storedDays)) {
        const incomingModels = days[date]?.models || {}
        const hasRealIncoming = Object.keys(incomingModels).some((name) => name !== 'unknown')
        if (!day?.models?.unknown || !hasRealIncoming) {
          cleaned[date] = day
          continue
        }
        const models = { ...day.models }
        delete models.unknown
        cleaned[date] = { ...day, models }
      }
      storedDays = cleaned
    }
    const mergedDays = mergeUsageDays(storedDays, days)
    const doc = { _id: docId, nativeId: getNativeId(), agent, days: mergedDays, updatedAt: Date.now() }
    if (existing) doc._rev = existing._rev
    db.put(doc)
    return true
  } catch (error) {
    console.error('[agent usage] 落库失败:', agent, error)
    return false
  }
}

// 读单个 agent 的落库聚合（DSH 统计页把它当历史档，合并进当天统计）
const readAgentUsage = (agent) => {
  if (!db.canWriteLocalOnly()) return {}
  try {
    const doc = db.get(agentUsageDocId(agent))
    return doc?.days || {}
  } catch (error) {
    console.error('[agent usage] 读库失败:', agent, error)
    return {}
  }
}

// 把落库历史合并进一份刚算出来的逐日贡献（统计页展示用）：日期取并集、同一天同一模型取较大值。
// 日志被清理 / Agent 重装后，页面不会只剩重装后那几天（合并规则与落库同源，见 mergeUsageDay）。
const mergeAgentUsageContributions = (agent, contributions = []) => {
  const stored = readAgentUsage(agent)
  const byDate = new Map()
  for (const [date, day] of Object.entries(stored)) byDate.set(date, { ...day, date })
  for (const day of contributions || []) {
    if (!day || !day.date) continue
    const prev = byDate.get(day.date)
    byDate.set(day.date, prev ? mergeUsageDay(prev, day) : { ...day })
  }
  const merged = Array.from(byDate.values()).sort((a, b) => String(a.date).localeCompare(String(b.date)))
  // 展示口径与 calculateStats 一致：输入（含缓存）= 总量 - 输出（落库里的旧档可能是未缓存输入）
  for (const day of merged) day.inputTokens = (day.tokens || 0) - (day.outputTokens || 0)
  return merged
}

// 读全部已适配 agent 的落库统计，按日期与模型跨 agent 合并。
// 返回 { summary, modelStats, contributions, agents }，形状与 UsagePage fetcher 契约一致
// （agents 为额外元信息：[{ agent, updatedAt }]，供页面展示数据新鲜度）。
// 每天另带 agentModels = { <agent>: { tokens, inputTokens, outputTokens, models } }：
// models 为跨 agent 合并后的并集（模型分布卡片用），agentModels 保留各 agent 自己的归属
// （热力图 tooltip 按 agent 分组展示用），两者口径一致、不重复计数。
const readAllAgentUsage = () => {
  const agents = []
  const dayMap = new Map()
  if (db.canWriteLocalOnly()) {
    for (const agent of AGENT_USAGE_IDS) {
      try {
        const doc = db.get(agentUsageDocId(agent))
        if (!doc?.days) continue
        const dayCount = Object.keys(doc.days).length
        if (dayCount === 0) continue
        agents.push({ agent, updatedAt: doc.updatedAt || 0, dayCount })
        for (const [date, d] of Object.entries(doc.days)) {
          let day = dayMap.get(date)
          if (!day) {
            day = { date, tokens: 0, inputTokens: 0, outputTokens: 0, models: {}, agentModels: {} }
            dayMap.set(date, day)
          }
          day.tokens += d.tokens || 0
          // 落库档的 day.inputTokens 语义随 agent 不同（pi / minimax 历史上存过未缓存输入），
          // 这里不累加它，循环结束后统一按「含缓存输入 = 总量 - 输出」反推（见下方）。
          day.outputTokens += d.outputTokens || 0
          // 每个 agent 每天只出现一次，直接赋值（不用累加）
          day.agentModels[agent] = {
            tokens: d.tokens || 0,
            inputTokens: d.inputTokens || 0,
            outputTokens: d.outputTokens || 0,
            models: d.models || {},
          }
          for (const [model, m] of Object.entries(d.models || {})) {
            let mm = day.models[model]
            if (!mm) {
              mm = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
              day.models[model] = mm
            }
            mm.inputTokens += m.inputTokens || 0
            mm.outputTokens += m.outputTokens || 0
            mm.cacheReadTokens += m.cacheReadTokens || 0
            mm.cacheCreationTokens += m.cacheCreationTokens || 0
          }
        }
      } catch (error) {
        console.error('[agent usage] 读库失败:', agent, error)
      }
    }
  }

  for (const day of dayMap.values()) {
    day.inputTokens = (day.tokens || 0) - (day.outputTokens || 0)
  }
  const merged = Array.from(dayMap.values()).sort((a, b) => a.date.localeCompare(b.date))
  // 完全无落库数据时返回空 contributions（长度 0）——
  // UsagePage 的空态/引导提示以 contributions.length === 0 为判据，填零的 365 天会让引导不显示
  if (merged.length === 0) {
    return {
      summary: { totalTokens: 0, inputTokens: 0, outputTokens: 0 },
      modelStats: [],
      contributions: [],
      agents: [],
    }
  }
  const contributions = fillEmptyContributions(merged)

  // 与 Claude 统计页合并历史后的口径保持一致：
  // summary.inputTokens = total - output；模型 tokens = input + output + cacheRead + cacheCreation
  let totalTokens = 0
  let outputTokens = 0
  const modelMap = new Map()
  for (const day of merged) {
    totalTokens += day.tokens || 0
    outputTokens += day.outputTokens || 0
    for (const [name, m] of Object.entries(day.models || {})) {
      if (!modelMap.has(name)) modelMap.set(name, { name, tokens: 0, inputTokens: 0, outputTokens: 0 })
      const mm = modelMap.get(name)
      const inp = m.inputTokens || 0
      const out = m.outputTokens || 0
      const cacheR = m.cacheReadTokens || 0
      const cacheC = m.cacheCreationTokens || 0
      mm.tokens += inp + out + cacheR + cacheC
      mm.inputTokens += inp + cacheR + cacheC
      mm.outputTokens += out
    }
  }

  return {
    summary: {
      totalTokens,
      inputTokens: totalTokens - outputTokens,
      outputTokens,
    },
    modelStats: Array.from(modelMap.values()).sort((a, b) => b.tokens - a.tokens),
    contributions,
    agents,
  }
}

// 快速路径（统计页进页面先用）：纯读落库历史重建统计，不解析源文件（JSONL/SQLite/日志）；
// 无历史返回 null。返回形状与 UsagePage fetcher 契约一致。
const readAgentUsageFromHistory = (agent) => {
  if (!db.canWriteLocalOnly()) return null
  try {
    const doc = db.get(agentUsageDocId(agent))
    const days = doc?.days || {}
    const dates = Object.keys(days)
    if (dates.length === 0) return null
    // 历史档的 day.inputTokens 可能来自旧版本（pi / minimax 曾存未缓存输入），
    // 一律按「含缓存输入 = 总量 - 输出」重算，避免旧档让日期区间筛选的「输入」少算缓存
    const contributions = fillEmptyContributions(
      dates.sort().map((date) => ({
        ...days[date],
        date,
        inputTokens: (days[date]?.tokens || 0) - (days[date]?.outputTokens || 0),
        models: days[date]?.models || {},
      })),
    )
    // 口径与 readAllAgentUsage 一致：summary.inputTokens = total - output；
    // 模型 tokens = input + output + cacheRead + cacheCreation
    let totalTokens = 0
    let outputTokens = 0
    const modelMap = new Map()
    for (const day of contributions) {
      totalTokens += day.tokens || 0
      outputTokens += day.outputTokens || 0
      for (const [name, m] of Object.entries(day.models || {})) {
        if (!modelMap.has(name)) modelMap.set(name, { name, tokens: 0, inputTokens: 0, outputTokens: 0 })
        const mm = modelMap.get(name)
        const inp = m.inputTokens || 0
        const out = m.outputTokens || 0
        const cacheR = m.cacheReadTokens || 0
        const cacheC = m.cacheCreationTokens || 0
        mm.tokens += inp + out + cacheR + cacheC
        mm.inputTokens += inp + cacheR + cacheC
        mm.outputTokens += out
      }
    }
    return {
      summary: { totalTokens, inputTokens: totalTokens - outputTokens, outputTokens },
      modelStats: Array.from(modelMap.values()).sort((a, b) => b.tokens - a.tokens),
      contributions,
    }
  } catch (error) {
    console.error('[agent usage] 读历史统计失败:', agent, error)
    return null
  }
}

// 桌面版托盘弹窗：只回最近 N 天、按模型 / Agent 拆好的 Token 用量。
// 统计口径与「通用统计」柱状图一致（模型 = input + output + cacheRead + cacheCreation，
// Agent = 该 agent 当天的 tokens），页面直接画柱，不再传 365 天全量贡献。
// 模型名同时给出 markKey（命中品牌时的 logo id）与本次用到的 logos 字典：
// 托盘是原生 JS，拿不到渲染层的品牌解析，判定统一走 shared/modelBrands。
const readCommonUsageForTray = (days = 60) => {
  const range = Math.max(1, Math.min(365, Number(days) || 60))
  const { contributions } = readAllAgentUsage()
  const sliced = contributions.slice(-range)
  const trayTokensOf = (m) =>
    (m.inputTokens || 0) + (m.outputTokens || 0) +
    (m.cacheReadTokens || 0) + (m.cacheCreationTokens || 0)
  // 展示层按大小写不敏感合并模型名（与统计页同口径；落库仍按原始名分开存）：
  // 先在窗口内按小写键累计各写法的用量，取用量最大的写法作展示名，逐日求和。
  // 面板按精确名对窗口总量排名，不先统一名就会把 muse-… / Muse-… 算成两个分类。
  const groups = new Map()
  for (const day of sliced) {
    for (const [name, m] of Object.entries(day.models || {})) {
      const tokens = trayTokensOf(m)
      if (!tokens) continue
      const variant = String(name || '').trim()
      const key = variant.toLowerCase()
      if (!groups.has(key)) groups.set(key, new Map())
      const variants = groups.get(key)
      variants.set(variant, (variants.get(variant) || 0) + tokens)
    }
  }
  const canon = new Map()
  for (const [key, variants] of groups) {
    let best = ''
    let bestTokens = -1
    for (const [variant, tokens] of variants) {
      if (tokens > bestTokens) { bestTokens = tokens; best = variant }
    }
    canon.set(key, best)
  }
  const brands = []
  const rows = sliced.map((day) => {
    const merged = new Map()
    for (const [name, m] of Object.entries(day.models || {})) {
      const tokens = trayTokensOf(m)
      if (tokens > 0) {
        const canonical = canon.get(String(name || '').trim().toLowerCase()) || name
        merged.set(canonical, (merged.get(canonical) || 0) + tokens)
      }
    }
    const models = []
    for (const [name, tokens] of merged) {
      const brand = modelBrands.modelBrandFromName(name)
      if (brand) brands.push(brand)
      models.push([name, tokens, modelBrands.markKeyOf(brand)])
    }
    const agents = []
    for (const [id, group] of Object.entries(day.agentModels || {})) {
      if (group.tokens > 0) agents.push([id, group.tokens])
    }
    return { date: day.date, models, agents }
  })
  return { days: rows, logos: modelBrands.logosFor(brands) }
}

module.exports = { localDayKey, emptyContributions, fillEmptyContributions, calculateStats, saveAgentUsage, readAgentUsage, readAgentUsageFromHistory, mergeAgentUsageContributions, readAllAgentUsage, readCommonUsageForTray }
