// 模型预设匹配：不依赖 Vue / 网络，供各模型弹窗和测试复用。
// 输入是用户填写的模型 ID，输出是预设表中最匹配的一条记录。
//
// 这个文件是 CommonJS：渲染层（src/utils/modelPresetMatch.js）与 preload / 托盘面板
// 共用同一份实现，只在这里维护匹配规则。
const CONTEXT_HINT_RE = /\[\s*(\d+(?:\.\d+)?)\s*(k|m)\s*\]/gi;

// 允许出现在预设 ID 后面的“版本/日期/渠道”类 token。
// 不在这里的后缀（例如 gpt-5.4-turbo 的 turbo）不参与匹配，避免把未知变体误判成基础模型。
const ALLOWED_SUFFIX_TOKENS = new Set([
  "latest",
  "preview",
  "beta",
  "exp",
  "experimental",
  "thinking",
  "nonthinking",
  "free",
  "online",
  "instruct",
  "chat",
  "batch",
  "extended",
  "nitro",
  "floor",
  "exacto",
  "tee",
  "v",
  "1m",
  "200k",
  "400k",
  "600k",
  "1k",
]);

// OpenRouter 的冒号后缀：catalog variant（:free / :batch / :thinking / :extended）
// 与 routing variant（:nitro / :floor / :exacto / :online）。预设表里没有单独的
// 路由条目，匹配时应回到基础模型；:free 例外，因为免费版可能在表里独立成条。
const OPENROUTER_VARIANT_TOKENS = new Set([
  "batch",
  "thinking",
  "extended",
  "nitro",
  "floor",
  "exacto",
  "online",
  "tee",
]);

const stripOpenRouterVariants = (value) => {
  const text = String(value || "");
  if (!text.includes(":")) return text;
  const [base, ...rest] = text.split(":");
  const kept = [];
  for (const segment of rest) {
    const token = segment.trim().toLowerCase();
    if (token === "free") kept.push(segment);
    else if (!OPENROUTER_VARIANT_TOKENS.has(token)) kept.push(segment);
  }
  return [base, ...kept].join(":");
};

const isNoiseToken = (token) =>
  /^\d+$/.test(token) || /^[a-z]$/.test(token) || ALLOWED_SUFFIX_TOKENS.has(token);

// models.dev 的 lab 与渠道前缀写法不完全一致：x-ai → xai、z-ai → zhipuai。
// 比较前只留字母数字，能抹平连字符差异；抹不平的交给「忽略 lab 再试一次」。
const normalizeLabKey = (value) => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// 拆成纯字母 / 纯数字 token：claude-sonnet-4.5、claude_sonnet_4_5、claude-sonnet-4-5
// 都会得到 [claude, sonnet, 4, 5]；qwen3.5-plus 会得到 [qwen, 3, 5, plus]。
const tokenizeModelId = (value) =>
  String(value || "").toLowerCase().match(/[a-z]+|\d+/g) || [];

const stripContextHints = (value) => String(value || "").replace(CONTEXT_HINT_RE, " ");

const extractContextHint = (value) => {
  const matches = [...String(value || "").matchAll(CONTEXT_HINT_RE)];
  if (matches.length === 0) return null;
  let result = null;
  for (const match of matches) {
    const size = Number(match[1]) * (match[2].toLowerCase() === "m" ? 1_000_000 : 1_000);
    if (Number.isFinite(size) && (!result || size > result)) result = size;
  }
  return result;
};

const suffixIsAllowed = (tokens, from) => {
  for (let i = from; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (/^\d+$/.test(token)) continue;
    if (/^v\d*$/.test(token)) continue;
    if (ALLOWED_SUFFIX_TOKENS.has(token)) continue;
    return false;
  }
  return true;
};

// 歧义结果没有 preset，所有调用方都必须先判 ambiguous 再取值。
const makeResult = (entry, confidence, matchedInput, contextHint) => ({
  preset: entry.model,
  confidence,
  matchedKey: entry.key,
  matchedInput,
  contextWindowOverride: contextHint,
});

// models 为运行时目录缓存里预设表的 models 数组；返回 findModelPreset(modelId)。
const createModelPresetMatcher = (models) => {
  const entries = [];
  const exact = new Map();

  for (const model of models || []) {
    if (!model || !model.id) continue;
    const keys = [model.id, ...(Array.isArray(model.aliases) ? model.aliases : [])];
    for (const key of keys) {
      if (!key) continue;
      const entry = { model, key, tokens: tokenizeModelId(key) };
      entries.push(entry);
      const lower = String(key).toLowerCase();
      if (!exact.has(lower)) exact.set(lower, entry);
    }
  }

  // 长 ID 优先，确保 gpt-5.4-mini 不会被 gpt-5.4 抢先匹配。
  entries.sort(
    (a, b) => b.tokens.length - a.tokens.length || String(a.key).length - String(b.key).length,
  );

  // 模型作者（lab）也常被写成前缀：google/gemini-…、openai/gpt-…。
  // 滚动别名（~xxx-latest）解析时先把它剥掉，再按模型家族匹配。
  const labSequences = [];
  const seenLabs = new Set();
  for (const model of models || []) {
    const lab = String((model && model.lab) || "").trim().toLowerCase();
    if (!lab || seenLabs.has(lab)) continue;
    const key = normalizeLabKey(lab);
    if (!key) continue;
    seenLabs.add(lab);
    labSequences.push({ lab: key, tokens: tokenizeModelId(lab).length });
  }
  labSequences.sort(
    (a, b) => b.lab.length - a.lab.length || a.lab.localeCompare(b.lab),
  );

  // OpenRouter 的 ~xxx-latest 是「指向该家族最新稳定版」的滚动别名。
  // 数据源（models.dev）没有 alias_target，只能按 lab + token 顺序回落到预设表里
  // 最近的家族成员：核心 token 必须按顺序出现，其余 token 只能是版本数字或允许的后缀。
  const resolveRollingAlias = (raw, tokens) => {
    const tilde = raw.startsWith("~");
    const endsLatest = tokens[tokens.length - 1] === "latest";
    if (!tilde && !endsLatest) return null;

    let core = endsLatest ? tokens.slice(0, -1) : tokens;
    let lab = null;
    for (const item of labSequences) {
      const limit = Math.min(core.length - 1, Math.max(item.tokens, 2));
      for (let take = 1; take <= limit; take += 1) {
        if (core.slice(0, take).join("") !== item.lab) continue;
        lab = item.lab;
        core = core.slice(take);
        break;
      }
      if (lab) break;
    }
    // 前缀认不出（z-ai 不是 models.dev 的 lab 名）时，仍按斜杠位置把它剥掉。
    if (!lab) {
      const slash = raw.indexOf("/");
      if (slash > 0) {
        const prefix = tokenizeModelId(raw.slice(0, slash));
        if (
          prefix.length > 0 &&
          core.length > prefix.length &&
          prefix.every((token, index) => core[index] === token)
        ) {
          core = core.slice(prefix.length);
        }
      }
    }
    if (core.length === 0) return null;

    const pick = (labFilter) => {
      let best = null;
      let bestExtra = Number.POSITIVE_INFINITY;
      let bestDate = "";
      for (const entry of entries) {
        // 只按主 ID 解析：别名里的家族短名（glm-flash）会把滚动别名又抢回变体。
        if (String(entry.key) !== String(entry.model.id)) continue;
        if (labFilter && normalizeLabKey(entry.model.lab) !== labFilter) continue;
        // 滚动别名指向“最新稳定版”，预览 / 实验 / 思考版不参与。
        if (/-preview|-next|-exp\b|-experimental|-thinking|-highspeed/.test(entry.model.id)) continue;
        const positions = [];
        let cursor = 0;
        for (const token of core) {
          const index = entry.tokens.indexOf(token, cursor);
          if (index === -1) break;
          positions.push(index);
          cursor = index + 1;
        }
        if (positions.length !== core.length) continue;

        const matched = new Set(positions);
        let extra = 0;
        let valid = true;
        for (let i = 0; i < entry.tokens.length; i += 1) {
          if (matched.has(i)) continue;
          if (!isNoiseToken(entry.tokens[i])) {
            valid = false;
            break;
          }
          extra += 1;
        }
        if (!valid) continue;

        const date = String(entry.model.releaseDate || "");
        // “latest”语义优先取发布时间最新的具体版本；日期相同或缺失时再取噪声更少的条目。
        if (date > bestDate || (date === bestDate && extra < bestExtra)) {
          best = entry;
          bestExtra = extra;
          bestDate = date;
        }
      }
      return best;
    };

    // OpenRouter 的渠道前缀不总等于 models.dev 的 lab（z-ai → zhipuai），
    // 前缀认不出时按 token 家族兜底，不再限制 lab。
    const best = pick(lab) || (lab ? pick(null) : null);
    if (!best) return null;
    return makeResult(best, "alias", raw, extractContextHint(raw));
  };

  return (value) => {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw) return null;

    // 先按 OpenRouter 变体后缀归一（:batch / :nitro / …），
    // 再查 exact：openai/gpt-6.3-astra:batch 应命中 openai/gpt-6.3-astra。
    const normalizedRaw = stripOpenRouterVariants(raw);
    const exactEntry = exact.get(raw) || exact.get(normalizedRaw);
    if (exactEntry) {
      const isId = String(exactEntry.key).toLowerCase() === String(exactEntry.model.id).toLowerCase();
      return makeResult(exactEntry, isId ? "exact" : "alias", raw, extractContextHint(raw));
    }

    const contextHint = extractContextHint(raw);
    const cleaned = stripContextHints(normalizedRaw);
    const tokens = tokenizeModelId(cleaned);
    if (tokens.length === 0) return null;

    // ~ 是 OpenRouter 明确的滚动别名语义，优先按家族解析：
    // 否则预设表里像 glm-flash 这样的家族短名会先把 ~z-ai/glm-flash-latest 抢走。
    if (normalizedRaw.startsWith("~")) {
      const rolling = resolveRollingAlias(normalizedRaw, tokens);
      if (rolling) return rolling;
    }

    let bestLength = 0;
    // 同样长度时优先「从开头就命中」的条目：inclusionai/ling-3.1-flash-1019
    // 既匹配整条别名，也匹配去掉日期的短名，前者才是用户真正输入的模型。
    let bestStart = Number.POSITIVE_INFINITY;
    let bestEntries = [];
    for (const entry of entries) {
      const length = entry.tokens.length;
      if (length === 0 || length < bestLength) continue;
      for (let start = 0; start + length <= tokens.length; start += 1) {
        let matched = true;
        for (let offset = 0; offset < length; offset += 1) {
          if (tokens[start + offset] !== entry.tokens[offset]) {
            matched = false;
            break;
          }
        }
        if (!matched) continue;
        if (!suffixIsAllowed(tokens, start + length)) continue;
        if (length > bestLength || (length === bestLength && start < bestStart)) {
          bestLength = length;
          bestStart = start;
          bestEntries = [entry];
        } else if (length === bestLength && start === bestStart) {
          bestEntries.push(entry);
        }
      }
    }

    const unique = [];
    const seen = new Set();
    for (const entry of bestEntries) {
      if (!entry || seen.has(entry.model.id)) continue;
      seen.add(entry.model.id);
      unique.push(entry);
    }
    if (unique.length === 0) return resolveRollingAlias(normalizedRaw, tokens);
    if (unique.length > 1) {
      const rolling = resolveRollingAlias(normalizedRaw, tokens);
      if (rolling) return rolling;
      return {
        ambiguous: true,
        candidates: unique.map((entry) => entry.model),
        contextWindowOverride: contextHint,
      };
    }

    const entry = unique[0];
    const normalizedExact =
      tokens.length === entry.tokens.length &&
      tokens.every((token, index) => token === entry.tokens[index]);
    return makeResult(
      entry,
      normalizedExact ? "normalized" : "token",
      raw,
      contextHint,
    );
  };
};

const getPresetValues = (preset, contextWindowOverride = null) => ({
  name: preset.name || "",
  contextWindow: contextWindowOverride || Number(preset.contextWindow) || 0,
  maxInputTokens: Number(preset.maxInputTokens) || 0,
  maxTokens: Number(preset.maxTokens) || 0,
  input: Array.isArray(preset.input) ? [...preset.input] : ["text"],
  output: Array.isArray(preset.output) ? [...preset.output] : ["text"],
  reasoning: !!preset.reasoning,
  reasoningEfforts: Array.isArray(preset.reasoningEfforts) ? [...preset.reasoningEfforts] : [],
  reasoningBudget: preset.reasoningBudget ? { ...preset.reasoningBudget } : null,
  reasoningToggle: !!preset.reasoningToggle,
  capabilities: Array.isArray(preset.capabilities) ? [...preset.capabilities] : [],
  cost: preset.cost
    ? {
        input: Number(preset.cost.input) || 0,
        output: Number(preset.cost.output) || 0,
        cacheRead: Number(preset.cost.cacheRead) || 0,
        cacheWrite: Number(preset.cost.cacheWrite) || 0,
      }
    : null,
  free: !!preset.free,
});

module.exports = {
  tokenizeModelId,
  extractContextHint,
  createModelPresetMatcher,
  getPresetValues,
};
