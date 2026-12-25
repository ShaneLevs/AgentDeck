// 小票统一数据适配：把网关统计（按来源）与通用统计（按 Agent）归一成同一份逐日结构。
// 统一后的 days[date].groups[groupKey].models[modelKey] 都使用 gateway 字段口径：
//   promptTokens 含缓存输入；cachedTokens 缓存读；cacheWriteTokens 缓存写；outputTokens 输出
import { modelTokensOf } from "../composables/usageTokens";

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const emptyStat = () => ({
  requests: 0,
  promptTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
});
const addStat = (target, src) => {
  if (!src) return target;
  target.requests += num(src.requests);
  target.promptTokens += num(src.promptTokens);
  target.cachedTokens += num(src.cachedTokens);
  target.cacheWriteTokens += num(src.cacheWriteTokens);
  target.outputTokens += num(src.outputTokens);
  return target;
};

const addModel = (models, key, stat) => {
  const k = String(key == null ? "" : key);
  if (!models[k]) models[k] = emptyStat();
  return addStat(models[k], stat);
};

const addGroupModel = (groups, groupKey, modelKey, stat) => {
  const g = String(groupKey == null ? "" : groupKey);
  if (!groups[g]) groups[g] = { requests: 0, models: {} };
  addModel(groups[g].models, modelKey, stat);
};

const dayRequests = (day) => {
  let requests = 0;
  for (const group of Object.values((day && day.groups) || {})) {
    for (const model of Object.values((group && group.models) || {})) {
      requests += num(model && model.requests);
    }
  }
  return requests;
};

const finalizeDays = (days) => {
  for (const day of Object.values(days)) day.requests = dayRequests(day);
  const keys = Object.keys(days).sort();
  return { since: keys[0] || "", days };
};

// 网关统计详情：days[date].sources[source].models[model]
export const buildGatewayReceiptData = (detail) => {
  const days = {};
  const res = detail || {};
  for (const [date, day] of Object.entries(res.days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day) continue;
    const groups = {};
    let covered = emptyStat();
    for (const [sourceKey, source] of Object.entries(day.sources || {})) {
      if (!source) continue;
      for (const [modelKey, modelStat] of Object.entries(source.models || {})) {
        if (!modelStat) continue;
        const stat = {
          requests: num(modelStat.requests),
          promptTokens: num(modelStat.promptTokens),
          cachedTokens: num(modelStat.cachedTokens),
          cacheWriteTokens: num(modelStat.cacheWriteTokens),
          outputTokens: num(modelStat.outputTokens),
        };
        addGroupModel(groups, sourceKey, modelKey, stat);
        addStat(covered, stat);
      }
    }
    // 早期版本只存了每日总量、没有来源/模型明细：差额归到未知来源 / 未知模型，避免丢数
    const total = {
      requests: num(day.requests),
      promptTokens: num(day.promptTokens),
      cachedTokens: num(day.cachedTokens),
      cacheWriteTokens: num(day.cacheWriteTokens),
      outputTokens: num(day.outputTokens),
    };
    const rest = {
      requests: Math.max(0, total.requests - covered.requests),
      promptTokens: Math.max(0, total.promptTokens - covered.promptTokens),
      cachedTokens: Math.max(0, total.cachedTokens - covered.cachedTokens),
      cacheWriteTokens: Math.max(0, total.cacheWriteTokens - covered.cacheWriteTokens),
      outputTokens: Math.max(0, total.outputTokens - covered.outputTokens),
    };
    if (rest.requests > 0 || rest.promptTokens > 0 || rest.outputTokens > 0) {
      addGroupModel(groups, "", "", rest);
    }
    days[date] = { requests: 0, groups };
  }
  const out = finalizeDays(days);
  out.since = res.since || out.since;
  return out;
};

// 通用统计：contributions[].agentModels[agent].models[model]
// 也兼容只带 contributions[].models 的旧数据（统一归到未知 Agent）。
export const buildCommonReceiptData = (usage) => {
  const days = {};
  const contributions = Array.isArray(usage && usage.contributions)
    ? usage.contributions
    : Array.isArray(usage)
      ? usage
      : [];
  for (const day of contributions) {
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(String(day.date || ""))) continue;
    const groups = {};
    const agentModels = day.agentModels && typeof day.agentModels === "object" ? day.agentModels : null;
    if (agentModels && Object.keys(agentModels).length) {
      for (const [agent, group] of Object.entries(agentModels)) {
        if (!group) continue;
        const groupTotal = num(group.tokens);
        for (const [modelKey, modelData] of Object.entries(group.models || {})) {
          if (!modelData) continue;
          const t = modelTokensOf(modelData, groupTotal);
          addGroupModel(groups, agent, modelKey, {
            requests: num(modelData.requests),
            promptTokens: t.input,
            cachedTokens: t.cacheRead,
            cacheWriteTokens: t.cacheCreation,
            outputTokens: t.output,
          });
        }
      }
    } else if (day.models) {
      const dayTotal = num(day.tokens);
      for (const [modelKey, modelData] of Object.entries(day.models)) {
        if (!modelData) continue;
        const t = modelTokensOf(modelData, dayTotal);
        addGroupModel(groups, "", modelKey, {
          requests: num(modelData.requests),
          promptTokens: t.input,
          cachedTokens: t.cacheRead,
          cacheWriteTokens: t.cacheCreation,
          outputTokens: t.output,
        });
      }
    }
    days[day.date] = { requests: 0, groups };
  }
  const out = finalizeDays(days);
  out.since = (usage && usage.since) || out.since;
  return out;
};
