// 统计口径（前端唯一实现）：把一天的 models 明细摊成「含缓存输入 / 输出 / 总量」。
//
// 背景：AgentDeck 的统一口径是
//   day.tokens            = 输入（含缓存） + 输出
//   day.inputTokens       = tokens - outputTokens（含缓存输入）
//   day.models[].inputTokens = 该模型的**未缓存**输入（缓存单列在 cacheRead/cacheCreation）
// 但历史落库文档（升级前写入的 Codex 档）里的 models[].inputTokens 是**已含缓存**的协议原生值
// （Codex 的 input_tokens 包含 cached_input_tokens）。此时再叠加 cache 会让模型总量比当天总量
// 大出一个数量级 —— 判据就是「叠加后是否超过当天总量」，超过说明它本来就含缓存。
//
// dayTotal 传当天的 day.tokens；传 0 时不做判定，按未缓存输入处理（与落库口径一致）。
export const modelTokensOf = (modelData, dayTotal) => {
  const raw = (modelData && modelData.inputTokens) || 0;
  const cacheRead = (modelData && modelData.cacheReadTokens) || 0;
  const cacheCreation = (modelData && modelData.cacheCreationTokens) || 0;
  const output = (modelData && modelData.outputTokens) || 0;
  const withCache = raw + cacheRead + cacheCreation;
  // 已经含缓存时，再叠加缓存必然超出当天总量；留一点容差给上游自报不一致的极端情况
  const alreadyIncludesCache = dayTotal > 0 && withCache + output > dayTotal;
  const input = alreadyIncludesCache ? raw : withCache;
  return {
    input,                 // 含缓存输入（页面「输入」列 / 模型维度重算都用它）
    output,
    cacheRead,
    cacheCreation,
    cache: cacheRead + cacheCreation,
    tokens: input + output,
  };
};

// ---------- 模型名展示归一（大小写不敏感） ----------
// 后台落库 / 各 agent 聚合都按模型原始名分开计数：同一模型可能被上游以
// muse-ember-1.1、Muse-Ember-1.1 两种写法上报，统计页就显示成两个模型。
// 落库与聚合口径不变，展示层按「去首尾空白 + 小写」分组求和；展示名取该组里
// 用量最大的写法（平局取先出现的），贴近实际多数写法，汇总总量不受影响。
export const modelNameKey = (name) => String(name ?? "").trim().toLowerCase();

// 逐日 models 明细的近似总量（仅用于在大小写变体间挑展示名，不进展示口径）
const modelDataTokens = (data) => {
  if (!data || typeof data !== "object") return 0;
  return (data.inputTokens || 0) + (data.outputTokens || 0)
    + (data.cacheReadTokens || 0) + (data.cacheCreationTokens || 0) + (data.cacheWriteTokens || 0);
};

// 按小写键分组、组内按写法累计用量，产出 key → 展示名
const buildModelNameCanon = (observations) => {
  const groups = new Map();
  observations.forEach(({ name, weight }, index) => {
    const display = String(name ?? "").trim();
    if (!display) return;
    const key = display.toLowerCase();
    if (!groups.has(key)) groups.set(key, new Map());
    const variants = groups.get(key);
    const prev = variants.get(display);
    if (prev) prev.weight += weight || 0;
    else variants.set(display, { weight: weight || 0, order: index });
  });
  const canon = new Map();
  for (const [key, variants] of groups) {
    let best = null;
    let bestName = "";
    for (const [display, info] of variants) {
      if (!best || info.weight > best.weight || (info.weight === best.weight && info.order < best.order)) {
        best = info;
        bestName = display;
      }
    }
    canon.set(key, bestName);
  }
  return canon;
};

// 把一条记录的数值字段累加进 target（tokens/input/output/cache 及 sessions 等额外口径一并求和）
const addNumericFields = (target, data) => {
  if (!data || typeof data !== "object") return;
  for (const [field, value] of Object.entries(data)) {
    if (typeof value === "number") target[field] = (target[field] || 0) + value;
    else if (target[field] === undefined) target[field] = value;
  }
};

// 单日 models 字典（{ 模型名: { inputTokens, ... } }）按大小写不敏感合并；无 canon 命中时组内首个写法兜底
const mergeDayModels = (models, canon) => {
  if (!models || typeof models !== "object") return models;
  const merged = {};
  const displayByKey = new Map();
  for (const [name, data] of Object.entries(models)) {
    const key = modelNameKey(name);
    if (!displayByKey.has(key)) displayByKey.set(key, canon.get(key) ?? String(name ?? "").trim());
    const display = displayByKey.get(key);
    if (!merged[display]) merged[display] = {};
    addNumericFields(merged[display], data);
  }
  return merged;
};

// 模型分布列表按大小写不敏感合并，保持 tokens 降序（与各 fetcher 的输出口径一致）
const mergeModelStatsByName = (modelStats, canon) => {
  const groups = new Map();
  for (const entry of modelStats || []) {
    if (!entry || typeof entry !== "object") continue;
    const key = modelNameKey(entry.name);
    if (!groups.has(key)) groups.set(key, { name: canon.get(key) ?? String(entry.name ?? "").trim() });
    const merged = groups.get(key);
    for (const [field, value] of Object.entries(entry)) {
      if (field === "name") continue;
      if (typeof value === "number") merged[field] = (merged[field] || 0) + value;
      else if (merged[field] === undefined) merged[field] = value;
    }
  }
  return Array.from(groups.values()).sort((a, b) => (b.tokens || 0) - (a.tokens || 0));
};

// 一次性归一 fetcher 返回的 { modelStats, contributions }：模型分布合并、
// 逐日 models（含通用页按 agent 分组的 agentModels.models）统一改名合并，
// 使日期筛选重算、Token 柱状图与热力图浮层拿到的是同一套模型名；不改原始数据。
export const normalizeUsageModelsForDisplay = ({ modelStats = [], contributions = [] } = {}) => {
  const observations = [];
  for (const entry of modelStats || []) {
    if (entry?.name) observations.push({ name: entry.name, weight: entry.tokens || 0 });
  }
  for (const day of contributions || []) {
    for (const [name, data] of Object.entries(day?.models || {})) {
      observations.push({ name, weight: modelDataTokens(data) });
    }
  }
  const canon = buildModelNameCanon(observations);
  const normalizedContributions = (contributions || []).map((day) => {
    if (!day || typeof day !== "object") return day;
    const hasModels = day.models && Object.keys(day.models).length > 0;
    const hasAgentModels = day.agentModels && Object.keys(day.agentModels).length > 0;
    if (!hasModels && !hasAgentModels) return day;
    const next = { ...day };
    if (day.models) next.models = mergeDayModels(day.models, canon);
    if (day.agentModels) {
      const groups = {};
      for (const [agent, group] of Object.entries(day.agentModels)) {
        groups[agent] = group?.models ? { ...group, models: mergeDayModels(group.models, canon) } : group;
      }
      next.agentModels = groups;
    }
    return next;
  });
  return { modelStats: mergeModelStatsByName(modelStats, canon), contributions: normalizedContributions };
};
