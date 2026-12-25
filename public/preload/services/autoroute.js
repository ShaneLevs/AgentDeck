// 自动网关 · 本地模型服务
// 把通用配置主数据中勾选的供应商+模型，通过本地 HTTP 服务（默认 http://127.0.0.1:17877）暴露给本机 agent：
//   POST /v1/messages        → Anthropic Messages 入站
//   POST /v1/chat/completions → OpenAI Chat Completions 入站
//   POST /v1/responses       → OpenAI Responses 入站
//   GET  /v1/models          → 启用模型列表
//   GET  /v1/codex/models    → 同一批模型，Codex 自己的 models.json 形状（供 model_catalog_url）
//   GET  /health             → 健康检查
// 两种模式：direct（勾选主数据模型，按模型 ID 直连）/ mapping（模型映射：自定义模型名 alias → 主数据模型，
//   /v1/models 只返回映射名，请求仅接受映射名；换上游模型只需改映射，agent 侧配置不动）
// 入站协议与目标供应商协议一致时原样透传（仅重写 model；Responses custom tool 被上游拒收时
// 经 autoroute-convert/responses-tools 降级重试并翻译响应），否则经 autoroute-convert 自动转换（含流式 SSE）。
// 映射模式下响应里的 model 也改写成映射名（autoroute-convert/model-alias.js，配置 rewriteModel 可关）：
// agent 会把响应 model 记进自己的会话记录，不改的话各 agent 的使用统计里只看到上游真实模型名。
// 随机 key 校验 Authorization Bearer / x-api-key，防止本机其他进程滥用主数据里的真实供应商密钥。
// 生命周期：uTools 运行期间存活（preload 装载 + onPluginEnter 幂等自启动），uTools 退出即停止。

const db = require('./db')
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { StringDecoder } = require("string_decoder");
const { t } = require("./i18n");
const legacy = require("./legacy");
const { readCommonProviders } = require("./common");
const codexCatalog = require("./codex");
const { getSource } = require("./autoroute-convert/source");
const { getTarget } = require("./autoroute-convert/target");
const { pipeStream, collectBody } = require("./autoroute-convert/stream");
const { rewriteJsonModel, createSseModelRewriter } = require("./autoroute-convert/model-alias");
const { needsCustomToolAdaptation, downgradeCustomToolsRequest, rewriteResponsesJson, createResponsesToolSseRewriter } = require("./autoroute-convert/responses-tools");
const { buildUpstreamUrl, buildUpstreamHeaders, errorBody, extractUpstreamErrorMessage, scanUsageFromText, retryAfterMs, isRetryableStatus, refusedOptionalFields, refusedBetaHeader } = require("./autoroute-convert/canonical");
const { createSseOutputTokenProbe, createOutputRateMeter, createOutputTiming } = require("./output-rate");

// 网关配置按「电脑 + 运行形态」隔离：网关是本机服务（开关/端口/key/模型勾选都只对本机有意义），
// 而同一台电脑上桌面版与 uTools 版可以同时运行、各自监听不同端口，所以文档 ID 在设备码之后再
// 追加 desktop / utools。旧版机器档与更早的共用档只作为升级种子：首次读取时继承一次，
// 之后两种运行形态各自独立演进；旧文档保留不删（另一形态可能还没迁移过）。
const LEGACY_DOC_ID = "agentdeck_autoroute_config";
const runtimeKey = () => (legacy.readGlobal("desktop") === true ? "desktop" : "utools");
const getDocId = () => `agentdeck_autoroute_config_${db.getNativeId()}_${runtimeKey()}`;
const getLegacyMachineDocId = () => `agentdeck_autoroute_config_${db.getNativeId()}`;

const DEFAULT_CONFIG = { enabled: false, port: 17877, key: "", selection: [], mode: "direct", mappings: [], rewriteModel: true, takeover: {} };
// 网关「持续接管」记录的合法 agent id（下发与校验共用；dispatch.js 从这里取，避免反向 require 成环）。
// 记录形如 { [app]: { fingerprint, at, state: 'ok' | 'error', error, models } }。
const TAKEOVER_APP_IDS = [
  "claude", "opencode", "pi", "omp", "codex", "kimi", "minimax", "qoder",
  "zcode", "hermes", "dsh", "grok", "cline", "commandcode",
];
const MAX_MAPPINGS = 10; // 模型映射上限：固定模型名写给 agent，换上游只需在此改映射
const MAX_MODELS_PER_MAPPING = 5; // 一个映射名最多关联 5 个模型：主用 + 最多四个备选/轮换
// 多模型调配策略：failover 按顺序失败切换（默认）；random 每次随机一个；round-robin 依次轮换。
// 多模型映射不再提供「只使用第一个」：只用一个模型时直接把行内目标留一个即可，多模型一律允许报错切换。
const MAPPING_STRATEGIES = ["failover", "random", "round-robin"];
const DEFAULT_MAPPING_STRATEGY = "failover";
const SOURCE_OF_API = { "anthropic-messages": "anthropic", "openai-completions": "chat", "openai-responses": "responses" };

// 下发给 agent 的随机 key：所有消耗供应商额度的请求都必须携带它。
// 部分 agent（Codex / Claude）还要求 apiKey / auth token 非空，因此同时用于 dispatch.js 写配置。
const generateKey = () => "sk-ccr-" + crypto.randomBytes(16).toString("hex");

const gatewayTokenOf = (req) => {
  const auth = String((req.headers && req.headers.authorization) || "");
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const apiKey = req.headers && req.headers["x-api-key"];
  return typeof apiKey === "string" ? apiKey.trim() : "";
};

const gatewayAuthorized = (req, config) => {
  const expected = String((config && config.key) || "");
  const actual = gatewayTokenOf(req);
  if (!expected || !actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// 请求来源：按客户端 User-Agent 折叠成一个短标签（Claude Code / Codex / OpenCode …），
// 供「最近请求」第二行排查「这条是谁发的」。只做前缀识别，认不出就保留 UA 首段。
const CLIENT_UA_LABELS = [
  ["claude-cli", "Claude Code"],
  ["pi", "Pi Agent"],
  ["codex_cli", "Codex"],
  ["codex-cli", "Codex"],
  ["opencode", "OpenCode"],
  ["kimi", "Kimi Code"],
  ["minimax", "MiniMax Code"],
  ["qoder", "Qoder"],
  ["zcode", "ZCode"],
  ["hermes", "Hermes"],
  ["dsh", "DSH"],
  ["grok", "Grok Build"],
  ["cline", "Cline"],
  ["command-code", "Command Code"],
  ["commandcode", "Command Code"],
];
const clientLabelOf = (req) => {
  const ua = String((req.headers && req.headers["user-agent"]) || "").trim();
  if (!ua) return "";
  const lower = ua.toLowerCase();
  for (const [prefix, label] of CLIENT_UA_LABELS) {
    if (lower.startsWith(prefix)) return label;
  }
  // 认不出：取 UA 的产品段（第一个空白前）。版本号（`Mozilla/5.0`、`curl/8.7`）去掉，
  // 但斜杠后不是版本号时保留整段（`ShaneLevs/GoodJob` 这种产品名自带斜杠，不能按斜杠一刀切）；
  // 限长避免撑破日志行
  const product = ua.split(/\s+/)[0] || "";
  const slash = product.indexOf("/");
  const suffix = slash >= 0 ? product.slice(slash + 1) : "";
  const head = suffix && /^v?\d/i.test(suffix) ? product.slice(0, slash) : product;
  return head.slice(0, 24);
};

// ==================== 配置（uTools DB，按电脑隔离） ====================

const sanitizeMappingTarget = (target) => ({
  provider: target && typeof target.provider === "string" ? target.provider : "",
  modelId: target && typeof target.modelId === "string" ? target.modelId : "",
});

// 清洗模式与映射列表：映射行允许不完整（前端空行是草稿，填写过程中实时保存），
// 仅丢弃非对象行；无效行在路由解析时（resolveOne）自动跳过，不影响网关运行。
// 旧版本映射行是顶层 { provider, modelId }（单模型）；读取时迁移成 models 数组，写回新结构。
const sanitizeConfig = (config) => {
  if (config.mode !== "direct" && config.mode !== "mapping") config.mode = "direct";
  if (!Array.isArray(config.mappings)) config.mappings = [];
  config.mappings = config.mappings
    .filter((m) => m && typeof m === "object")
    .slice(0, MAX_MAPPINGS)
    .map((m) => {
      let models = Array.isArray(m.models) ? m.models : [];
      // 旧配置/旧调用方只给顶层 provider + modelId：视为第一个模型
      if (models.length === 0 && (typeof m.provider === "string" || typeof m.modelId === "string")) {
        models = [{ provider: m.provider, modelId: m.modelId }];
      }
      models = models
        .filter((target) => target && typeof target === "object")
        .slice(0, MAX_MODELS_PER_MAPPING)
        .map(sanitizeMappingTarget);
      if (models.length === 0) models = [{ provider: "", modelId: "" }];
      return {
        alias: typeof m.alias === "string" ? m.alias.trim() : "",
        models,
        strategy: MAPPING_STRATEGIES.includes(m.strategy) ? m.strategy : DEFAULT_MAPPING_STRATEGY,
      };
    });
  // 映射模式把响应里的 model 改写成映射名（见 autoroute-convert/model-alias.js），默认开；
  // 只有显式关掉才停用，旧配置缺字段即视为开（用户要的正是「统计显示映射名」这个行为）
  config.rewriteModel = config.rewriteModel !== false;
  config.takeover = sanitizeTakeover(config.takeover);
  return config;
};

// 托管记录：只保留已知 app id，字段类型收敛；旧配置缺该字段时视为空表。
// 不校验 fingerprint 是否有效（那是 dispatch.js 校验时的职责），这里只管结构。
// api 记录本次下发用的协议（网关入站三选一）：协议随版本升级变化时要能识别出
// 「agent 侧是旧协议」并重建，否则指纹一变就会被当成手动编辑、接管静默解除。
const sanitizeTakeover = (raw) => {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const app of TAKEOVER_APP_IDS) {
    const entry = raw[app];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const at = Number(entry.at);
    const models = Number(entry.models);
    out[app] = {
      fingerprint: typeof entry.fingerprint === "string" ? entry.fingerprint : "",
      at: Number.isFinite(at) && at > 0 ? at : 0,
      state: entry.state === "error" ? "error" : "ok",
      error: typeof entry.error === "string" ? entry.error : "",
      models: Number.isFinite(models) && models > 0 ? Math.floor(models) : 0,
      api: typeof entry.api === "string" ? entry.api : "",
    };
  }
  return out;
};

const persistConfig = (config) => {
  const docId = getDocId();
  const doc = db.get(docId);
  const payload = { _id: docId, data: config };
  if (doc && doc._rev) payload._rev = doc._rev;
  let res;
  try {
    res = db.put(payload);
  } catch (e) {
    throw new Error(t("serviceAgent.autoroute.saveConfigFailedWithMessage", { message: e.message || e }));
  }
  if (!res || !res.ok) {
    throw new Error(res && res.message
      ? t("serviceAgent.autoroute.saveConfigFailedReason", { message: res.message })
      : t("serviceAgent.autoroute.saveConfigFailed"));
  }
  return config;
};

const readAutoRouteConfig = () => {
  let data = {};
  let needsPersist = false;
  try {
    let doc = db.get(getDocId());
    if (!doc) {
      // 升级迁移：先继承旧机器档，再回退到更早的跨设备共用档；继承后立即写入本运行形态的文档
      doc = db.get(getLegacyMachineDocId()) || db.get(LEGACY_DOC_ID);
      needsPersist = !!doc;
    }
    if (doc && doc.data) data = doc.data;
  } catch (e) {
    /* ignore */
  }
  // 旧映射行（无 models 数组、只有顶层 provider + modelId）迁移一次并落库；
  // 「只使用第一个」已从多模型策略里移除，旧值统一迁移成 failover 并写回。
  const rawMappings = Array.isArray(data.mappings) ? data.mappings : [];
  if (rawMappings.some((m) => m && typeof m === "object" && (
    (!Array.isArray(m.models) && (typeof m.provider === "string" || typeof m.modelId === "string"))
    || m.strategy === "first"
  ))) {
    needsPersist = true;
  }
  const config = sanitizeConfig({ ...DEFAULT_CONFIG, ...data });
  if (!Array.isArray(config.selection)) config.selection = [];
  if (typeof config.port !== "number" || config.port < 1 || config.port > 65535) config.port = DEFAULT_CONFIG.port;
  if (!config.key) {
    config.key = generateKey(); // 旧配置补随机 key
    needsPersist = true; // 必须写回：否则每次读取都会换 key，已下发的 Agent 会立刻鉴权失败
  }
  if (needsPersist) {
    try {
      persistConfig(config);
    } catch (e) {
      /* 读取路径的迁移失败不阻塞：本次返回的 config 已完成清洗，下次读取会再试 */
    }
  }
  return config;
};

const writeAutoRouteConfig = (patch) =>
  persistConfig(sanitizeConfig({ ...readAutoRouteConfig(), ...patch, updatedAt: Date.now() }));

// ==================== 身份变更后的引用改写 ====================
// 供应商的身份就是 name、模型的身份是（供应商 name, 模型 id）——没有独立 ID 字段。
// 改名 / 改模型 ID 之后，配置里指向旧字面量的 selection 与映射目标会静默失效（请求 404），
// 所以在改名入口（services/rename.js）里把本机网关配置一起改写。
// 只在配置文档已存在时动手：用户没开过网关，就不该在改名时顺手建一份配置（也不会生成 key）。
const gatewayConfigDocExists = () => {
  for (const id of [getDocId(), getLegacyMachineDocId(), LEGACY_DOC_ID]) {
    try {
      const doc = db.get(id);
      if (doc && doc.data) return true;
    } catch (e) {
      /* 读失败按「不存在」处理，调用方不该被存储错误挡住改名 */
    }
  }
  return false;
};

// mapSelection / mapTarget 命中时返回新对象，未命中必须原样返回入参，用引用相等统计改动条数。
const rewriteAutoRouteRefs = (mapSelection, mapTarget) => {
  if (!gatewayConfigDocExists()) return 0;
  const config = readAutoRouteConfig();
  let changed = 0;
  const selection = (config.selection || []).map((sel) => {
    const next = mapSelection(sel);
    if (next !== sel) changed += 1;
    return next;
  });
  const mappings = (config.mappings || []).map((mapping) => {
    if (!mapping || !Array.isArray(mapping.models)) return mapping;
    let rowChanged = false;
    const models = mapping.models.map((target) => {
      const next = mapTarget(target);
      if (next !== target) {
        changed += 1;
        rowChanged = true;
      }
      return next;
    });
    return rowChanged ? { ...mapping, models } : mapping;
  });
  if (!changed) return 0;
  writeAutoRouteConfig({ selection, mappings });
  return changed;
};

const renameAutoRouteProviderRefs = (oldName, newName) => {
  if (!oldName || !newName || oldName === newName) return 0;
  const patch = (entry) => (entry && entry.provider === oldName ? { ...entry, provider: newName } : entry);
  return rewriteAutoRouteRefs(patch, patch);
};

const renameAutoRouteModelRefs = (providerName, oldId, newId) => {
  if (!providerName || !oldId || !newId || oldId === newId) return 0;
  const patch = (entry) =>
    entry && entry.provider === providerName && entry.modelId === oldId ? { ...entry, modelId: newId } : entry;
  return rewriteAutoRouteRefs(patch, patch);
};

// ==================== 运行状态 ====================

const outputRateMeter = createOutputRateMeter();
const serverState = { server: null, port: 0, startedAt: 0, logs: [], logSeq: 0, activeStreams: 0, stats: emptyStats() };

const beginStreamRate = () => {
  serverState.activeStreams++;
};

const endStreamRate = () => {
  if (serverState.activeStreams > 0) serverState.activeStreams--;
  if (serverState.activeStreams === 0) outputRateMeter.reset();
};

// 本次运行统计（随网关重启清零）：仅统计已路由转发的模型调用（entry.target 非空），
// 模型未启用 / /v1/models 等控制面请求不计入。
function emptyStats() {
  return { requests: 0, successes: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0 };
}

// ==================== 历史统计（按天落库） ====================
// 与 agent 统计落库同思路，但网关是独立口径：经过网关的调用可能同时出现在某个 agent 的
// 本地日志里，不能并进「通用统计」求和。这里只存每日聚合计数，不存请求日志。
// 文档按「电脑 + 运行形态」隔离：桌面版与 uTools 版可以各跑一个网关（不同端口），
// 共用一份历史档会在并发写入时互相覆盖 _rev / 天数，因此再追加 desktop / utools。
// 旧机器档 agentdeck_autoroute_usage_<nativeId> 作为首次读取的种子。
const HISTORY_DOC_PREFIX = "agentdeck_autoroute_usage_";

let historyState = null; // { days, rev }
let historyDirty = false;

const getHistoryDocId = () => `${HISTORY_DOC_PREFIX}${db.getNativeId()}_${runtimeKey()}`;
const getLegacyHistoryDocId = () => `${HISTORY_DOC_PREFIX}${db.getNativeId()}`;

// 本地日期：页面上的「今日」按用户时区理解，不与 agent 统计的 UTC 日期混用
const localDateKey = (time) => {
  const d = new Date(typeof time === "number" ? time : Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const statNum = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
// 来源 / 模型名来自 User-Agent 和配置，需防御 "__proto__" 这类特殊键污染原型
const setOwn = (obj, key, value) => {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
  } else {
    obj[key] = value;
  }
  return value;
};
const ownGet = (obj, key) => (obj && hasOwn(obj, key) ? obj[key] : undefined);
const normalizeCounts = (raw) => ({
  requests: statNum(raw && raw.requests),
  successes: statNum(raw && raw.successes),
  promptTokens: statNum(raw && raw.promptTokens),
  cachedTokens: statNum(raw && raw.cachedTokens),
  // 新增字段（旧档没有时归一为 0）：缓存写入单列，用于小票按 cacheWrite 单价精确计价。
  // promptTokens 仍保持「未缓存输入 + 缓存读 + 缓存写」口径不变。
  cacheWriteTokens: statNum(raw && raw.cacheWriteTokens),
  outputTokens: statNum(raw && raw.outputTokens),
});
const normalizeSourceStat = (raw) => {
  const out = normalizeCounts(raw);
  out.models = {};
  if (raw && raw.models && typeof raw.models === "object" && !Array.isArray(raw.models)) {
    for (const [model, modelRaw] of Object.entries(raw.models)) {
      setOwn(out.models, model, normalizeCounts(modelRaw));
    }
  }
  return out;
};
// 兼容旧版每日档：只有顶层计数、没有 sources 时仍按原值保留，明细留空
const normalizeDay = (raw) => {
  const day = normalizeCounts(raw);
  day.sources = {};
  if (raw && raw.sources && typeof raw.sources === "object" && !Array.isArray(raw.sources)) {
    for (const [source, sourceRaw] of Object.entries(raw.sources)) {
      setOwn(day.sources, source, normalizeSourceStat(sourceRaw));
    }
  }
  return day;
};

const loadHistory = () => {
  if (historyState) return historyState;
  const days = {};
  let rev;
  try {
    // 兼容从旧机器档（agentdeck_autoroute_usage_<nativeId>）首次读取；
    // _rev 只认本运行形态自己的文档，避免把旧文档的版本号写到新文档上。
    const ownDoc = db.get(getHistoryDocId());
    const doc = ownDoc || db.get(getLegacyHistoryDocId());
    if (doc && doc.days && typeof doc.days === "object") {
      for (const [date, raw] of Object.entries(doc.days)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(date)) setOwn(days, date, normalizeDay(raw));
      }
    }
    if (ownDoc && ownDoc._rev) rev = ownDoc._rev;
  } catch (e) {
    console.error("[autoroute] 读取历史统计失败:", e.message || e);
  }
  historyState = { days, rev };
  return historyState;
};

const flushHistory = () => {
  if (!historyDirty) return;
  historyDirty = false;
  const state = loadHistory();
  const nativeId = db.getNativeId();
  const payload = { _id: getHistoryDocId(), nativeId, days: state.days, updatedAt: Date.now() };
  if (state.rev) payload._rev = state.rev;
  try {
    const res = db.put(payload);
    if (res && res.ok) {
      state.rev = res.rev || state.rev;
      return;
    }
    historyDirty = true;
    // 文档被别处改过时刷新 _rev，下一次请求完成时即可继续写；其他错误同样留给下一次
    if (res && res.name === "conflict") {
      try {
        const cur = db.get(getHistoryDocId());
        if (cur && cur._rev) state.rev = cur._rev;
      } catch (e) {
        /* ignore */
      }
    }
    console.error("[autoroute] 保存历史统计失败:", (res && res.message) || "unknown error");
  } catch (e) {
    historyDirty = true;
    console.error("[autoroute] 保存历史统计失败:", e.message || e);
  }
};

const addCounts = (target, success, promptTokens, cachedTokens, outputTokens, cacheWriteTokens = 0) => {
  target.requests++;
  if (success) target.successes++;
  target.promptTokens += promptTokens;
  target.cachedTokens += cachedTokens;
  target.cacheWriteTokens += cacheWriteTokens;
  target.outputTokens += outputTokens;
};

const recordHistoryStats = (
  time, success, promptTokens, cachedTokens, outputTokens, source = "", model = "", cacheWriteTokens = 0
) => {
  const state = loadHistory();
  const date = localDateKey(time);
  const day = state.days[date] || setOwn(state.days, date, normalizeDay(null));
  addCounts(day, success, promptTokens, cachedTokens, outputTokens, cacheWriteTokens);

  // 分层明细：日期 → 来源（client）→ 模型（映射模式优先记映射名，与日志统计口径一致）
  const sourceKey = typeof source === "string" ? source : "";
  let sourceStat = ownGet(day.sources, sourceKey);
  if (!sourceStat) sourceStat = setOwn(day.sources, sourceKey, normalizeSourceStat(null));
  addCounts(sourceStat, success, promptTokens, cachedTokens, outputTokens, cacheWriteTokens);
  const modelKey = typeof model === "string" ? model : "";
  let modelStat = ownGet(sourceStat.models, modelKey);
  if (!modelStat) modelStat = setOwn(sourceStat.models, modelKey, normalizeCounts(null));
  addCounts(modelStat, success, promptTokens, cachedTokens, outputTokens, cacheWriteTokens);

  historyDirty = true;
  // 请求完成就落库：调用频率低（一次 API 调用一行），避免退出/崩溃时丢最后几条；
  // 桌面 sidecar 的 db.put 只改内存、磁盘写入由 shim 自己 debounce
  flushHistory();
};

const getHistorySummary = () => {
  const { days } = loadHistory();
  const todayKey = localDateKey(Date.now());
  const monthKey = todayKey.slice(0, 7);
  const total = emptyStats();
  const month = emptyStats();
  let since = "";
  const addDay = (target, day) => {
    target.requests += day.requests;
    target.successes += day.successes;
    target.promptTokens += day.promptTokens;
    target.cachedTokens += day.cachedTokens;
    target.outputTokens += day.outputTokens;
  };
  for (const [date, day] of Object.entries(days)) {
    addDay(total, day);
    if (date.startsWith(monthKey)) addDay(month, day);
    if (!since || date < since) since = date;
  }
  const todayStats = emptyStats();
  if (days[todayKey]) addDay(todayStats, days[todayKey]);
  return {
    // today 只返回顶层计数，不把 sources/models 明细带进 500ms 状态轮询
    today: todayStats,
    // 本月同样按本地日期聚合，跨月第一天自然从 0 起
    month,
    total,
    since,
  };
};

const cloneCounts = (s) => ({
  requests: s.requests,
  successes: s.successes,
  promptTokens: s.promptTokens,
  cachedTokens: s.cachedTokens,
  cacheWriteTokens: s.cacheWriteTokens,
  outputTokens: s.outputTokens,
});
const cloneDayDetail = (day) => {
  const out = cloneCounts(day);
  out.sources = {};
  for (const [source, sourceStat] of Object.entries(day.sources || {})) {
    const sourceOut = cloneCounts(sourceStat);
    sourceOut.models = {};
    for (const [model, modelStat] of Object.entries(sourceStat.models || {})) {
      setOwn(sourceOut.models, model, cloneCounts(modelStat));
    }
    setOwn(out.sources, source, sourceOut);
  }
  return out;
};

// 详细统计与 getAutoRouteStatus 分开按需读取：网关页 500ms 轮询只拿轻量汇总，
// 只有打开「更多统计数据」弹窗时才返回按日期 → 来源 → 模型的完整分层数据。
// 返回结构兼容旧数据：较早的日期可能只有顶层计数，sources 为空对象。
const getAutoRouteStatsDetail = () => {
  const { days } = loadHistory();
  const out = {};
  let since = "";
  for (const date of Object.keys(days).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    setOwn(out, date, cloneDayDetail(days[date]));
    if (!since) since = date;
  }
  return { since, days: out };
};

// 导出小票：由 preload / sidecar 弹原生保存对话框并落盘，跨 uTools 与桌面版都能选保存位置。
// 只接受小票 png（dataURL / base64）或 svg 文本，文件名做基础清洗，不提供任意文件读写入口。
const sanitizeReceiptFileName = (name, ext) => {
  let base = String(name == null ? "" : name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim();
  if (!base) base = "AgentDeck-token-receipt";
  if (!base.toLowerCase().endsWith(ext)) base += ext;
  return base;
};

const exportAutoRouteReceipt = async (payload) => {
  const format = payload && payload.format === "svg" ? "svg" : "png";
  const ext = `.${format}`;
  const filename = sanitizeReceiptFileName(payload && payload.filename, ext);
  const data = payload && typeof payload.data === "string" ? payload.data : "";
  if (!data) throw new Error(t("service.common.receiptEmptyData"));
  let dir = "";
  try {
    dir = window.utools.getPath("downloads") || "";
  } catch (e) {
    dir = "";
  }
  if (!dir) {
    try {
      dir = window.utools.getPath("home") || "";
    } catch (e) {
      dir = "";
    }
  }
  const defaultPath = dir ? path.join(dir, filename) : filename;
  // uTools 的 showSaveDialog 同步返回路径；桌面 sidecar shim 返回 Promise，统一 await。
  const picked = await Promise.resolve(
    window.utools.showSaveDialog({
      title: t("service.common.receiptSaveTitle"),
      defaultPath,
      buttonLabel: t("service.common.receiptSaveButton"),
      filters: [
        {
          name: t(format === "svg" ? "service.common.receiptFilterSvg" : "service.common.receiptFilterPng"),
          extensions: [format],
        },
      ],
      properties: ["showOverwriteConfirmation"],
    }),
  );
  if (!picked) return { ok: false, canceled: true };
  let target = String(picked).trim();
  if (!target) return { ok: false, canceled: true };
  if (path.extname(target).toLowerCase() !== ext) target += ext;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (format === "png") {
      const base64 = data.replace(/^data:image\/png;base64,/i, "");
      fs.writeFileSync(target, Buffer.from(base64, "base64"));
    } else {
      fs.writeFileSync(target, data, { encoding: "utf8" });
    }
  } catch (e) {
    throw new Error(t("service.common.receiptSaveFailed", { message: (e && e.message) || String(e) }));
  }
  return { ok: true, path: target };
};

// usage 语义归一：canonical / scanUsageFromText 输出的 inputTokens 一律是「未缓存输入」
// （缓存单列在 cacheReadTokens / cacheWriteTokens，与上游协议无关，见 canonical.normalizeUsage），
// 这里统一折成 promptTokens（含缓存）+ cachedTokens 记入网关统计与历史。
// 以前按 entry.target 分支处理，转换路径拿到的已经是归一值，anthropic 分支会再把缓存加一遍。
const recordStats = (entry) => {
  if (!entry || !entry.target || typeof entry.status !== "number") return;
  const u = entry.usage;
  const cached = (u && u.cacheReadTokens) || 0;
  const cacheWrite = (u && u.cacheWriteTokens) || 0;
  const prompt = u ? (u.inputTokens || 0) + cached + cacheWrite : 0;
  const output = (u && u.outputTokens) || 0;
  const success = entry.status < 400;

  const s = serverState.stats;
  s.requests++;
  if (success) s.successes++;
  s.promptTokens += prompt;
  s.cachedTokens += cached;
  s.outputTokens += output;

  // 历史统计与会话统计同口径：请求 / 成功 / token 都记，响应没有 usage 时 token 部分记 0
  recordHistoryStats(
    entry.time,
    success,
    prompt,
    cached,
    output,
    entry.client || "",
    entry.alias || entry.model || "",
    cacheWrite,
  );
};

// 请求日志存内存，仅保留最近 10 条（新条目插头部；多了渲染/轮询拷贝会卡）。
// 解析出目标模型就插入一条 status=null 的「进行中」行，完成时原地补全状态/耗时/usage，
// 渲染端轮询即可看到「实时出现 → 流式期间 token 边涨 → 收尾」，不用等响应结束才有行。
const MAX_LOGS = 10;

const trimLogs = () => {
  if (serverState.logs.length > MAX_LOGS) serverState.logs.length = MAX_LOGS;
};

const pushLog = (entry) => {
  const log = { seq: ++serverState.logSeq, time: Date.now(), ...entry };
  serverState.logs.unshift(log);
  trimLogs();
  recordStats(log);
  return log;
};

const beginLog = (entry) => {
  const log = { seq: ++serverState.logSeq, time: Date.now(), status: null, ms: 0, firstTokenMs: null, ...entry };
  serverState.logs.unshift(log);
  trimLogs();
  return log;
};

const getAutoRouteStatus = () => ({
  running: !!serverState.server,
  port: serverState.server ? serverState.port : readAutoRouteConfig().port,
  baseUrl: serverState.server ? `http://127.0.0.1:${serverState.port}` : "",
  logs: [...serverState.logs],
  // outputTps 是最近一秒所有在途流式请求的聚合输出速率；流结束即归零，不属于历史统计。
  stats: {
    ...serverState.stats,
    outputTps: outputRateMeter.rate(),
    activeStreams: serverState.activeStreams,
  },
  // 历史统计（按本地日期聚合）：today 今日、month 本月、total 累积、since 最早一天。
  // 网关页与托盘共用「本次 / 今日 / 本月 / 累积」四个口径。
  history: getHistorySummary(),
  // 映射多模型的「当前在用」：failover（默认策略）会记住自动切换或用户手动点选的结果；
  // random / round-robin 每次请求都换，不做标注。这里暴露进程内的当前模型（网关重启即清空）；
  // Map 必须转成数组，桌面版要过 /rpc 的 JSON 往返。
  mappingActive: [...mappingFailoverActive].map(([alias, active]) => ({ alias, provider: active.provider, modelId: active.modelId })),
});

// ==================== 模型解析 ====================

// 单个 { provider, modelId } → { provider, model }（过滤掉已被删除的供应商/模型）
const resolveProviderModel = (providers, sel) => {
  if (!sel || !sel.provider || !sel.modelId) return null;
  const provider = providers.find((p) => p.name === sel.provider);
  if (!provider) return null;
  const model = (provider.models || []).find((m) => m.id === sel.modelId);
  return model ? { provider, model } : null;
};

// mapping 模式：按映射行汇总为 [{ alias, strategy, models: [{ provider, model }] }]。
// 同名映射取靠前的完整行；没有任何有效模型的映射行直接跳过。
const resolveAutoRouteMappings = (config, providerList) => {
  const providers = providerList || readCommonProviders().providers;
  const list = [];
  for (const mapping of config.mappings || []) {
    const alias = typeof mapping.alias === "string" ? mapping.alias.trim() : "";
    if (!alias) continue;
    // 兼容未经 sanitizeConfig 的旧调用方：顶层 provider/modelId 视为唯一目标
    const targets = Array.isArray(mapping.models) && mapping.models.length
      ? mapping.models
      : (mapping.provider || mapping.modelId ? [mapping] : []);
    const models = [];
    for (const target of targets) {
      const entry = resolveProviderModel(providers, target);
      if (entry) models.push(entry);
    }
    if (models.length === 0) continue;
    const strategy = MAPPING_STRATEGIES.includes(mapping.strategy) ? mapping.strategy : DEFAULT_MAPPING_STRATEGY;
    list.push({ alias, strategy, models });
  }
  return list;
};

// selection → [{ provider, model, alias? }]（过滤掉已被删除的供应商/模型）
// direct 模式：返回勾选的模型；mapping 模式：展开每个映射的全部模型（供列表展示/下发，同名映射由调用方去重）
const resolveAutoRouteModels = (config, providerList) => {
  const providers = providerList || readCommonProviders().providers;
  const list = [];
  if (config.mode === "mapping") {
    for (const mapping of resolveAutoRouteMappings(config, providers)) {
      for (const entry of mapping.models) {
        list.push({ ...entry, alias: mapping.alias, strategy: mapping.strategy });
      }
    }
    return list;
  }
  for (const sel of config.selection || []) {
    const entry = resolveProviderModel(providers, sel);
    if (entry) list.push(entry);
  }
  return list;
};

// model 字段 → 网关目标。direct 模式：模型 ID 精确匹配（按勾选顺序取第一个），
// 兼容「供应商/模型ID」消歧；mapping 模式：仅匹配映射名（alias），返回整行多模型配置
const resolveRoute = (enabled, requested, config, mappingList) => {
  const name = typeof requested === "string" ? requested.trim() : "";
  if (!name) return null;
  if (config.mode === "mapping") {
    for (const mapping of mappingList || resolveAutoRouteMappings(config)) {
      if (mapping.alias === name) return mapping;
    }
    return null;
  }
  for (const entry of enabled) {
    if (entry.model.id === name) return entry;
  }
  for (const entry of enabled) {
    if (`${entry.provider.name}/${entry.model.id}` === name) return entry;
  }
  return null;
};

// 映射行的多模型调配：failover 从当前默认模型开始按顺序尝试；random 每次随机选一个；
// round-robin 用进程内游标依次轮换（网关重启后从头开始）。
// failover 是默认策略：自动切换成功或用户手动点选后，本次网关运行期间记住当前模型，
// 后续请求从该模型开始，直到网关重新启动（进程级状态，不落库）。游标/当前模型都按映射名保存。
const mappingRoundRobinCursors = new Map();
const mappingFailoverActive = new Map(); // alias -> { provider, modelId }
const resetMappingStrategyState = () => {
  mappingRoundRobinCursors.clear();
  mappingFailoverActive.clear();
};
const rememberFailoverActive = (alias, provider, model) => {
  if (alias && provider && model) mappingFailoverActive.set(alias, { provider: provider.name, modelId: model.id });
};
// 手动切换：把用户点选的模型设为该映射的当前在用模型。下一次请求从它开始，
// 它报错时 selectMappingCandidates 仍会按行内顺序继续向后尝试（与自动切换同一条降级链）。
const setMappingActive = (alias, providerName, modelId) => {
  if (!serverState.server) throw new Error(t("serviceAgent.autoroute.mappingNotRunning"));
  const config = readAutoRouteConfig();
  if (config.mode !== "mapping") throw new Error(t("serviceAgent.autoroute.mappingNotRunning"));
  const mapping = resolveAutoRouteMappings(config).find((item) => item.alias === alias);
  if (!mapping) throw new Error(t("serviceAgent.autoroute.mappingNotFound", { alias }));
  if (mapping.strategy !== "failover") {
    throw new Error(t("serviceAgent.autoroute.mappingStrategyInvalid"));
  }
  const target = mapping.models.find(({ provider, model }) => provider.name === providerName && model.id === modelId);
  if (!target) throw new Error(t("serviceAgent.autoroute.mappingTargetInvalid"));
  mappingFailoverActive.set(alias, { provider: providerName, modelId });
  return getAutoRouteStatus();
};
const selectMappingCandidates = (mapping) => {
  const models = mapping.models || [];
  if (!models.length) return [];
  switch (mapping.strategy) {
    case "random":
      return [models[Math.floor(Math.random() * models.length)]];
    case "round-robin": {
      const cursor = mappingRoundRobinCursors.get(mapping.alias) || 0;
      mappingRoundRobinCursors.set(mapping.alias, (cursor + 1) % models.length);
      return [models[cursor % models.length]];
    }
    case "failover":
    default: {
      const active = mappingFailoverActive.get(mapping.alias);
      if (!active) return models;
      const index = models.findIndex(({ provider, model }) =>
        provider.name === active.provider && model.id === active.modelId);
      if (index < 0) {
        // 用户已删掉/改掉当前模型：回到第一个，避免继续把请求发给不存在的目标
        mappingFailoverActive.delete(mapping.alias);
        return models;
      }
      // 当前模型排到首位，其余按原顺序接在后面（失败时仍可继续向后切换）
      return [...models.slice(index), ...models.slice(0, index)];
    }
  }
};

// 已启用模型 → 对外的模型 ID 列表（/v1/models 与 /v1/codex/models 共用，保证两边 ID 一致）：
// direct 模式仅多供应商重名的模型加「供应商/」前缀供消歧，其余返回裸模型 ID；
// mapping 模式返回映射名（alias），owned_by / description 标注实际指向的供应商
const listGatewayModels = (enabled, config) => {
  const counts = new Map();
  if (config.mode !== "mapping") {
    for (const { model } of enabled) counts.set(model.id, (counts.get(model.id) || 0) + 1);
  }
  const seen = new Set();
  const out = [];
  for (const { provider, model, alias } of enabled) {
    const id = config.mode === "mapping" ? alias : counts.get(model.id) > 1 ? `${provider.name}/${model.id}` : model.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, provider, model });
  }
  return out;
};

// Codex 读模型目录（model_catalog_url / model_catalog_json）最多 1 MiB，超了整份目录加载失败。
// 条目自带 Codex 提示词（十几 KB），所以只留装得下的那些，其余在响应头里报数量
const CODEX_CATALOG_MAX_BYTES = 1024 * 1024;

// ==================== HTTP 细节 ====================

// 客户端断开（agent 取消/超时）后不能再写响应：向已销毁的 socket 写会抛 ERR_STREAM_DESTROYED
const canWrite = (res) => !res.headersSent && !res.writableEnded && !res.destroyed;

const sendJson = (res, status, body) => {
  if (!canWrite(res)) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

// 错误响应：错误体按入站协议归一（type 跟着状态码走，agent SDK 据此决定是否重试），
// 上游给了 Retry-After 就带下去
const sendError = (res, sourceProtocol, status, message, headers) => {
  if (!canWrite(res)) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...(headers || {}) });
  res.end(JSON.stringify(errorBody(sourceProtocol, status, message)));
};

const detectProtocol = (path) => {
  if (path === "/messages" || path.endsWith("/v1/messages")) return "anthropic";
  if (path === "/chat/completions" || path.endsWith("/v1/chat/completions")) return "chat";
  if (path === "/responses" || path.endsWith("/v1/responses")) return "responses";
  return null;
};

// 等上游响应头的上限：兜住「请求已发出、上游卡死 / 连接半开」这种情况。
// 只覆盖响应头到达之前，不影响已开始的流式响应（长流可能长时间没有新分片）。
// 注意两种模式的语义不同：流式的响应头 = 首字节（TTFT）；非流式要等上游整段生成完才发响应头，
// 所以它约束的是整次生成耗时。目前统一 10 分钟，需要放宽非流式时在这里按 stream 拆开。
const UPSTREAM_HEADERS_TIMEOUT_MS = 10 * 60 * 1000;

const clientGoneError = () => {
  const err = new Error(t("serviceAgent.autoroute.clientDisconnected"));
  err.aborted = true;
  return err;
};

// 在途上游请求 / 响应全局登记：停网关时一并销毁。
// server.closeAllConnections() 只管入站连接，出站 socket 不归它管。
const pendingUpstreams = new Set();
let upstreamsStopping = false; // 停网关期间被主动断掉的上游：按「已中止」处理，不再重试

const untrackUpstream = (guard, up) => {
  if (guard) guard.pending.delete(up);
  pendingUpstreams.delete(up);
};

const trackUpstream = (guard, up) => {
  if (guard) guard.pending.add(up);
  pendingUpstreams.add(up);
  up.once("close", () => untrackUpstream(guard, up));
};

// 每个入站请求一个守卫：客户端断开时立刻销毁它名下所有在途上游（含只发出请求、还没收到响应头的）。
// 没有这条链路时，上游卡死 + 客户端取消 = 每条请求漏一个 socket，且网关停止也清不掉。
const createUpstreamGuard = (res) => {
  const guard = { gone: false, pending: new Set() };
  res.once("close", () => {
    if (res.writableFinished) return;
    guard.gone = true;
    for (const up of guard.pending) {
      try {
        up.destroy();
      } catch (e) {
        /* ignore */
      }
    }
    guard.pending.clear();
  });
  return guard;
};

// POST JSON 到上游，返回 IncomingMessage。
// guard：本次入站请求的守卫（客户端断开即中止）；响应头超过 UPSTREAM_HEADERS_TIMEOUT_MS 未到即销毁请求。
const forwardUpstream = (url, headers, bodyObj, guard) =>
  new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      reject(new Error(t("serviceAgent.autoroute.invalidUpstreamUrl", { url })));
      return;
    }
    if (guard && guard.gone) {
      reject(clientGoneError());
      return;
    }
    const mod = u.protocol === "https:" ? https : http;
    const payload = Buffer.from(JSON.stringify(bodyObj));
    let settled = false;
    let headersTimer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (headersTimer) clearTimeout(headersTimer);
      fn(value);
    };
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "POST",
        headers: { ...headers, "content-length": payload.length },
      },
      (res) => {
        if (settled) {
          // 已被守卫销毁或已超时：迟到的响应直接丢掉
          try {
            res.destroy();
          } catch (e) {
            /* ignore */
          }
          return;
        }
        untrackUpstream(guard, req);
        trackUpstream(guard, res);
        settle(resolve, res);
      }
    );
    trackUpstream(guard, req);
    req.on("error", (e) => settle(reject, e));
    // 没拿到响应就 close：守卫销毁（客户端断开 / 网关停止）只发 close 不发 error，按已中止处理；
    // 其他情况（上游干净地关了连接）当成普通失败，交给 sendUpstream 重试
    req.once("close", () => settle(reject, (guard && guard.gone) || upstreamsStopping
      ? clientGoneError()
      : new Error(t("serviceAgent.autoroute.upstreamRequestFailed"))));
    headersTimer = setTimeout(() => {
      const err = new Error(t("serviceAgent.autoroute.upstreamTimeout", { seconds: Math.round(UPSTREAM_HEADERS_TIMEOUT_MS / 1000) }));
      err.code = "UPSTREAM_TIMEOUT";
      req.destroy(err);
    }, UPSTREAM_HEADERS_TIMEOUT_MS);
    if (headersTimer.unref) headersTimer.unref();
    req.write(payload);
    req.end();
  });

// 上游拒收过的可选字段（「这家不收 stream_options」等）：进程内记住，后续请求直接去掉，
// 不必每次都先撞一次 400。仅内存，网关重启即清空。
const refusedFieldsByProvider = new Map();
const refusedKey = (provider) => `${provider.name}\u0000${provider.api}`;
const knownRefusedFields = (provider) => refusedFieldsByProvider.get(refusedKey(provider)) || null;
const rememberRefusedFields = (provider, fields) => {
  if (!fields || !fields.length) return;
  const key = refusedKey(provider);
  const set = refusedFieldsByProvider.get(key) || new Set();
  for (const f of fields) set.add(f);
  refusedFieldsByProvider.set(key, set);
};

// 上游不支持 Responses custom tool（CommandCode / wylon 等只收 function 工具）：进程内记住，
// 后续请求直接走工具降级；仅内存，网关每次重新启动清空（供应商能力可能会变，不能长期固化）。
const customToolFallbackByProvider = new Map();
const providerNeedsCustomToolFallback = (provider) => customToolFallbackByProvider.has(refusedKey(provider));
const rememberCustomToolFallback = (provider) => {
  customToolFallbackByProvider.set(refusedKey(provider), true);
};
const resetCustomToolFallbacks = () => customToolFallbackByProvider.clear();
const stripFields = (bodyObj, fields) => {
  if (!fields || !fields.size) return bodyObj;
  let out = null;
  for (const f of fields) {
    if (!(f in bodyObj)) continue;
    if (!out) out = { ...bodyObj };
    delete out[f];
  }
  return out || bodyObj;
};

// anthropic-beta / openai-beta 这类头也可能被上游拒收：同样记忆并去掉
const HEADER_FIELDS = ["anthropic-beta", "openai-beta"];
const stripHeaderFields = (headers, fields) => {
  if (!fields || !fields.size) return headers;
  let out = null;
  for (const f of HEADER_FIELDS) {
    if (!fields.has(f) || !(f in headers)) continue;
    if (!out) out = { ...headers };
    delete out[f];
  }
  return out || headers;
};

const REQUEST_ATTEMPTS = 3; // 首次 + 2 次重试
const RETRY_BASE_MS = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 向上游发请求（带容错）：
//  1) 429 / 5xx / 过载 / 网络抖动 → 按上游 Retry-After（上限 15s）或指数退避重试，共 2 次
//  2) 400/422 且错误信息点名某个可选字段（stream_options / reasoning_effort / response_format …）
//     或点名 beta 头 → 去掉它（并记住这家不收）立即重试，而不是让整轮对话失败
//  3) 请求含 Responses custom tool（Codex 的 freeform apply_patch）而上游 400/422 →
//     降级为 function 工具立即重试一次；成功后本次网关运行期间记住这家需要降级
// 成功：{ ok: true, upstreamRes, body, customTools }（customTools 非空表示请求已走降级路径，
//       响应方向需要把 function_call 翻译回 custom_tool_call）
// 失败：{ ok: false, status, text, error, headers }（错误体已读完，text 为空表示连接层失败）
const sendUpstream = async ({ url, headers, body, provider, guard }) => {
  const known = knownRefusedFields(provider);
  let payload = stripFields(body, known);
  let sendHeaders = stripHeaderFields(headers, known);
  let customAdapted = false;
  let customTools = null;
  let pendingRememberCustomFallback = false;
  if (needsCustomToolAdaptation(payload) && providerNeedsCustomToolFallback(provider)) {
    const adapted = downgradeCustomToolsRequest(payload);
    if (adapted) {
      payload = adapted.body;
      customTools = adapted.names;
      customAdapted = true;
    }
  }
  let last = null;
  for (let attempt = 0; attempt < REQUEST_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      const wait = last && last.immediate ? 0 : (last && last.wait) || RETRY_BASE_MS * 2 ** (attempt - 1);
      if (wait) await sleep(wait);
    }
    let upstreamRes;
    try {
      upstreamRes = await forwardUpstream(url, sendHeaders, payload, guard);
    } catch (e) {
      // 客户端已断开 / 上游响应头超时：重试没有意义（客户端不再等，超时重试只会再堵十分钟）
      if (e && (e.aborted || (guard && guard.gone))) {
        return { ok: false, status: 499, text: "", error: (e && e.message) || t("serviceAgent.autoroute.clientDisconnected"), headers: null };
      }
      if (e && e.code === "UPSTREAM_TIMEOUT") {
        return { ok: false, status: 504, text: "", error: (e && e.message) || t("serviceAgent.autoroute.upstreamRequestFailed"), headers: null };
      }
      last = { error: (e && e.message) || String(e), wait: 0 };
      continue;
    }
    const status = upstreamRes.statusCode || 502;
    if (status < 400) {
      if (pendingRememberCustomFallback) rememberCustomToolFallback(provider);
      return { ok: true, upstreamRes, body: payload, customTools: customAdapted ? customTools : null };
    }
    const text = await collectBody(upstreamRes);
    const message = extractUpstreamErrorMessage(text, status);
    const dropped = [...refusedOptionalFields(status, message), ...refusedBetaHeader(status, message)];
    if (dropped.length) {
      const nextBody = stripFields(payload, new Set(dropped));
      const nextHeaders = stripHeaderFields(sendHeaders, new Set(dropped));
      if (nextBody !== payload || nextHeaders !== sendHeaders) {
        payload = nextBody;
        sendHeaders = nextHeaders;
        rememberRefusedFields(provider, dropped);
        last = { error: message, wait: 0, immediate: true };
        continue;
      }
    }
    if ((status === 400 || status === 422) && !customAdapted && needsCustomToolAdaptation(payload)) {
      const adapted = downgradeCustomToolsRequest(payload);
      if (adapted) {
        payload = adapted.body;
        customTools = adapted.names;
        customAdapted = true;
        pendingRememberCustomFallback = true;
        last = { error: message, wait: 0, immediate: true };
        continue;
      }
    }
    if (isRetryableStatus(status) && attempt < REQUEST_ATTEMPTS - 1) {
      last = { error: message, wait: retryAfterMs(upstreamRes.headers) };
      continue;
    }
    return { ok: false, status, text, error: message, headers: upstreamRes.headers };
  }
  return { ok: false, status: 502, text: "", error: (last && last.error) || t("serviceAgent.autoroute.upstreamRequestFailed"), headers: null };
};

// ==================== 请求处理 ====================

const handleRequest = async (req, res) => {
  const started = Date.now();
  const guard = createUpstreamGuard(res); // 客户端断开 → 立刻中止这次请求的在途上游
  let logged = false;
  let targetApi = ""; // 出站协议，进入转发阶段才记录（供日志展示转换链路）
  let liveLog = null; // 进行中的日志行：解析出目标模型时创建，finish 原地补全
  let outputTiming = null; // 本次请求的纯 Token 输出耗时（流式路径按 Token 增量时间戳累计）
  const getOutputTiming = () => outputTiming || (outputTiming = createOutputTiming());
  const client = clientLabelOf(req); // 客户端来源标签（认不出为空串，日志行不展示）
  // 首个输出 Token 到达时立刻写进进行中日志行，页面无需等请求结束就能看到首字耗时。
  const recordOutputTokens = (tokens) => {
    const at = Date.now();
    getOutputTiming().record(at);
    if (liveLog && liveLog.firstTokenMs == null) {
      liveLog.firstTokenMs = Math.max(0, Math.round(at - started));
    }
    outputRateMeter.record(tokens, at);
  };
  const finish = (entry) => {
    if (logged) return;
    logged = true;
    const done = { status: entry.status, ms: Date.now() - started, target: targetApi, firstTokenMs: null, ...entry };
    if (client && !done.client) done.client = client;
    // 客户端已经走了（上游被守卫中止）：对客户端来说这次调用就是 499，不计成功
    if (guard.gone) {
      done.status = 499;
      done.error = t("serviceAgent.autoroute.clientDisconnected");
    }
    if (done.firstTokenMs == null) {
      const firstAt = outputTiming ? outputTiming.firstTokenAt() : 0;
      if (firstAt) done.firstTokenMs = Math.max(0, Math.round(firstAt - started));
      // 非流式成功响应没有中途 Token 信号，用完整响应耗时作为首字耗时；
      // 模型列表、失败请求与尚未出字的进行中请求保持 null，界面显示占位。
      else if (liveLog && done.status < 400) done.firstTokenMs = done.ms;
    }
    // 单条请求平均输出速率：输出 token ÷ 纯 Token 输出耗时（不含首 Token 等待与工具执行时间）；
    // 非流式没有增量时间戳，退回请求总耗时。失败请求不计算。
    const outputTokens = done.usage && Number(done.usage.outputTokens);
    if (done.status < 400 && outputTokens > 0) {
      const duration = outputTiming ? outputTiming.durationMs(done.ms) : done.ms;
      if (duration > 0) done.avgTps = Math.round((outputTokens * 1000 / duration) * 10) / 10;
    }
    if (liveLog) {
      Object.assign(liveLog, done);
      recordStats(liveLog);
    } else {
      pushLog(done);
    }
  };

  // 错误统一走这里：错误响应发给客户端，原因同时记入请求日志（error 字段供「最近请求」展示）
  const fail = (protocol, status, message, model = "", retryAfter) => {
    sendError(res, protocol, status, message, retryAfter ? { "retry-after": retryAfter } : undefined);
    finish({ protocol, model, status, error: message });
  };

  const path = (req.url || "").split("?")[0].replace(/\/+$/, "") || "/";
  const method = (req.method || "GET").toUpperCase();
  try {
    const config = readAutoRouteConfig();
    const sourceProtocol = detectProtocol(path);

    // 健康检查
    if (method === "GET" && (path === "/" || path === "/health")) {
      sendJson(res, 200, { status: "ok", service: "agentdeck-autoroute" });
      return;
    }

    // 健康检查和模型列表不消耗供应商额度，保持放行；推理接口要求下发给 agent 的随机 key。
    // 这样同机其他进程即使知道端口，也不能直接调用并消耗用户额度。
    const isPublicRead =
      method === "GET" &&
      ["/v1/models", "/models", "/v1/codex/models", "/codex/models"].includes(path);
    if (!isPublicRead && !gatewayAuthorized(req, config)) {
      fail(sourceProtocol, 401, t("serviceAgent.autoroute.unauthorized"));
      return;
    }

    if (method === "GET" && (path === "/v1/models" || path === "/models")) {
      const data = listGatewayModels(resolveAutoRouteModels(config), config).map(({ id, provider }) => ({
        id,
        object: "model",
        created: Math.floor((serverState.startedAt || Date.now()) / 1000),
        owned_by: provider.name,
      }));
      sendJson(res, 200, { object: "list", data });
      finish({ protocol: "models", model: "", status: 200 });
      return;
    }

    // Codex 的模型目录（Codex 自己的 models.json 结构）：配在 [model_providers.<id>] 的
    // model_catalog_url 上，Codex ≥ 0.161 直接拉取——用 API key 的 Codex 不会自己去 GET /v1/models，
    // 没有目录它选不到网关里的模型。与 /v1/models 共用 ID 解析，两边名字一致。
    if (method === "GET" && (path === "/v1/codex/models" || path === "/codex/models")) {
      const entries = listGatewayModels(resolveAutoRouteModels(config), config).map(({ id, provider, model }, i) =>
        codexCatalog.buildCatalogEntry(provider.name, id, i + 1, {
          name: model?.name,
          contextWindow: model?.contextWindow,
          input: model?.input,
        }),
      );
      if (!entries.length) {
        // Codex 会拒绝空目录；与本地目录开关同口径，宁可返回错误也不写入“成功但不可用”的引用。
        sendJson(res, 409, { error: { message: t("serviceAgent.codex.catalogEmpty"), type: "invalid_request_error" } });
        finish({ protocol: "models", model: "", status: 409 });
        return;
      }
      const models = [];
      let bytes = 2; // {"models":[]}
      let leftOut = 0;
      for (const entry of entries) {
        // 同一份系统提示词不必写两遍（model_messages 优先于 base_instructions），省一半体积
        const { base_instructions: _omit, ...entryWithoutBase } = entry;
        const raw = JSON.stringify(entryWithoutBase);
        const size = Buffer.byteLength(raw, "utf8") + 1;
        if (bytes + size > CODEX_CATALOG_MAX_BYTES) {
          leftOut++;
          continue;
        }
        bytes += size;
        models.push(entryWithoutBase);
      }
      if (leftOut) {
        // 三代并存：外部脚本 / 日志解析可能仍读旧名
        res.setHeader("x-agentdeck-left-out", String(leftOut));
        res.setHeader(legacy.GATEWAY_LEFT_OUT_HEADER, String(leftOut)); // 2.x 的旧头
        res.setHeader(legacy.GATEWAY_LEFT_OUT_HEADER_1X, String(leftOut)); // 1.x 的旧头
      }
      sendJson(res, 200, { models });
      finish({ protocol: "models", model: "", status: 200 });
      return;
    }

    if (method !== "POST" || !sourceProtocol) {
      fail(sourceProtocol, 404, t("serviceAgent.autoroute.unknownEndpoint", { method, path }));
      return;
    }

    let body;
    try {
      body = JSON.parse(await collectBody(req));
    } catch (e) {
      fail(sourceProtocol, 400, t("serviceAgent.autoroute.invalidJsonBody"));
      return;
    }

    const providers = readCommonProviders().providers;
    const mappingList = config.mode === "mapping" ? resolveAutoRouteMappings(config, providers) : null;
    const enabled = resolveAutoRouteModels(config, providers);
    const route = resolveRoute(enabled, body.model, config, mappingList);
    if (!route) {
      const hint = config.mode === "mapping"
        ? t("serviceAgent.autoroute.modelNotMapped", { model: body.model || t("serviceAgent.common.emptyValue") })
        : t("serviceAgent.autoroute.modelNotEnabled", { model: body.model || t("serviceAgent.common.emptyValue") });
      fail(sourceProtocol, 404, hint, body.model || "");
      return;
    }
    // 映射模式下不同映射名可能指向同一底层模型，日志里一并记映射名（alias）才能区分是哪个映射
    const alias = config.mode === "mapping" ? route.alias || "" : "";
    // 响应 model 改写（映射模式默认开）：agent 会把响应里的 model 记进自己的会话记录，
    // 不改的话各 agent 的「使用统计」里永远显示上游真实模型名而不是映射名（见 model-alias.js）
    const displayModel = alias && config.rewriteModel !== false ? alias : "";
    // 映射模式按策略选出本次要尝试的模型序列（failover 为整条顺序，其余只有一个）；
    // 直连模式永远只有一个目标。已确定首个模型时先落一条进行中日志行，页面轮询立刻能看到。
    const candidates = config.mode === "mapping"
      ? selectMappingCandidates(route)
      : [{ provider: route.provider, model: route.model }];
    if (candidates.length === 0) {
      fail(sourceProtocol, 404, t("serviceAgent.autoroute.modelNotMapped", { model: body.model || "" }), body.model || "");
      return;
    }
    liveLog = beginLog({
      protocol: sourceProtocol,
      provider: candidates[0].provider.name,
      model: candidates[0].model.id,
      ...(alias ? { alias } : {}),
      ...(client ? { client } : {}),
    });

    // 单次上游尝试：成功时自行写响应并 finish；失败且尚未向客户端写任何字节时返回结构化错误，
    // 由下面的候选循环决定是否切换到下一个模型（映射 failover 策略）。
    const forwardAttempt = async ({ provider, model }) => {
      targetApi = provider.api;
      if (!getTarget(provider.api)) {
        return { done: false, status: 400, error: t("serviceAgent.autoroute.providerProtocolUnsupported", { name: provider.name, api: provider.api }), model: model.id };
      }
      const url = buildUpstreamUrl(provider.baseUrl, provider.api);
      if (!url) {
        return { done: false, status: 400, error: t("serviceAgent.autoroute.providerBaseUrlInvalid", { name: provider.name }), model: model.id };
      }

      const wantsStream = body.stream === true;
      const isPassthrough = SOURCE_OF_API[provider.api] === sourceProtocol;
      // 客户端协议头（anthropic-beta / openai-beta / anthropic-version / 可选 UA）与会话亲和头透传给上游：
      // 1M 上下文、interleaved thinking 等 beta 特性都靠 anthropic-beta 点名，漏发等于特性失效；
      // Command Code Provider API 要求每段对话带 session ID（客户端没带时按对话内容生成稳定兜底）
      const headers = buildUpstreamHeaders(provider, req.headers, body, model);

      if (isPassthrough) {
        // 同协议直通：仅重写 model，原样转发（保留图片、cache_control 等全部字段）；
        // 若上游拒收 Codex 的 custom tool，sendUpstream 会降级重试并返回 customTools，
        // 这时响应方向需要把 function_call 翻译回 custom_tool_call。
        const up = await sendUpstream({ url, headers, body: { ...body, model: model.id }, provider, guard });
        if (!up.ok) {
          return {
            done: false,
            status: up.status,
            error: up.error,
            model: model.id,
            retryAfter: up.headers && up.headers["retry-after"],
            rawText: up.text,
            rawHeaders: up.headers,
          };
        }
        const upstreamRes = up.upstreamRes;
        const customTools = up.customTools || null;
        if (wantsStream) {
          // 客户端在等待上游的这段时间里已经断开：直接释放上游，别往销毁的 socket 写
          if (!canWrite(res)) {
            try {
              upstreamRes.destroy();
            } catch (e) {
              /* ignore */
            }
            finish({ protocol: sourceProtocol, model: model.id, status: 499, passthrough: true });
            return { done: true, status: 499 };
          }
          res.writeHead(200, { "content-type": upstreamRes.headers["content-type"] || "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
          // 旁路采集：扫原始 SSE 分片里的 usage 数值字段供统计（不影响转发的字节流）；
          // 流结束（end/close/error）才记日志，成功时 usage = 扫描到的各字段最大值
          const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
          const outputProbe = createSseOutputTokenProbe(
            recordOutputTokens,
            (active) => getOutputTiming().setToolWait(active),
          );
          beginStreamRate();
          if (liveLog) liveLog.usage = usage; // 与旁路扫描共用同一对象 → 流式期间 token 数可见地累加
          let pending = "";
          let clientGone = false;
          // 映射模式：按行改写 SSE 里的 model（其余字节原样），改写器内部缓冲半行；
          // 降级 custom tool 时还需要翻译 function_call → custom_tool_call，由专用改写器同时处理两项。
          const sse = customTools
            ? createResponsesToolSseRewriter({ customToolNames: customTools, displayModel })
            : displayModel
              ? createSseModelRewriter(displayModel)
              : null;
          // 上游分片可能切在多字节字符中间：直接 chunk.toString() 会把中文 / emoji 变成 U+FFFD。
          // 以前这里只是旁路扫描（错一个字符不影响转发），现在改写路径要自己写出去，必须用
          // StringDecoder 把不完整的字节留到下一片拼回去。
          const decoder = new StringDecoder("utf8");
          let waitingDrain = false;
          const writeOut = (out) => {
            if (!out || clientGone || res.destroyed || res.writableEnded) return;
            // 客户端读得慢时回压：暂停上游，drain 后恢复（不这样做会无限堆在内存里）
            if (res.write(out) || waitingDrain) return;
            waitingDrain = true;
            upstreamRes.pause();
            res.once("drain", () => {
              waitingDrain = false;
              if (!upstreamRes.destroyed) upstreamRes.resume();
            });
          };
          const tapText = (text) => {
            if (!text) return;
            try {
              outputProbe.push(text);
              pending += text;
              const found = scanUsageFromText(pending);
              for (const k of Object.keys(usage)) if (found[k] > usage[k]) usage[k] = found[k];
              if (pending.length > 8192) pending = pending.slice(-2048); // 只留尾部，防数字被分片切开漏匹配；不截断长流内存
            } catch (e) {
              /* 统计旁路异常不影响转发 */
            }
            if (sse) writeOut(sse.push(text));
          };
          // 流关闭时只冲刷一次，避免 end + close 双触发同一残帧。
          let outputProbeFlushed = false;
          const flushOutputProbe = () => {
            if (outputProbeFlushed) return;
            outputProbeFlushed = true;
            outputProbe.flush();
          };
          const settle = (error) => {
            flushOutputProbe();
            endStreamRate();
            finish({
              protocol: sourceProtocol,
              model: model.id,
              status: clientGone ? 499 : error ? 502 : 200,
              passthrough: true,
              usage,
              ...(clientGone ? { error: t("serviceAgent.autoroute.clientDisconnected") } : error ? { error } : {}),
            });
          };
          // 客户端断开（Codex/Claude Code 取消）→ 立即中止上游，避免白烧 token
          res.once("close", () => {
            if (res.writableFinished) return;
            clientGone = true;
            try {
              upstreamRes.destroy();
            } catch (e) {
              /* ignore */
            }
            settle();
          });
          upstreamRes.on("data", (chunk) => tapText(decoder.write(chunk)));
          upstreamRes.once("end", () => {
            tapText(decoder.end());
            flushOutputProbe();
            // 改写路径要自己吐残行 + 收尾（原样透传由 pipe 负责 end）
            if (sse) {
              writeOut(sse.flush());
              if (!res.destroyed && !res.writableEnded) res.end();
            }
            settle();
          });
          upstreamRes.once("close", () => {
            // 上游没发 end 就断了（异常中断）：同样把响应收尾，否则客户端会挂到自己的超时
            if (sse && !res.destroyed && !res.writableEnded) {
              writeOut(sse.flush());
              res.end();
            }
            settle();
          });
          upstreamRes.once("error", (e) => {
            flushOutputProbe();
            if (sse && !res.destroyed && !res.writableEnded) {
              writeOut(sse.flush());
              res.end();
            }
            settle((e && e.message) || t("serviceAgent.autoroute.upstreamStreamInterrupted"));
          });
          if (!sse) upstreamRes.pipe(res);
          return { done: true, status: 200 };
        }
        const text = await collectBody(upstreamRes);
        const status = upstreamRes.statusCode || 502;
        // 原样转发上游错误体给客户端，同时把可读原因记入日志；响应体里抓 usage 供统计
        finish({
          protocol: sourceProtocol,
          model: model.id,
          status,
          passthrough: true,
          usage: scanUsageFromText(text),
          ...(status >= 400 ? { error: extractUpstreamErrorMessage(text, status) } : {}),
        });
        if (canWrite(res)) {
          res.writeHead(status, { "content-type": upstreamRes.headers["content-type"] || "application/json; charset=utf-8" });
          // 成功响应把 model 换成映射名（失败体不动：错误体里的模型名是上游的真实信息，方便排查）；
          // 降级 custom tool 时成功响应还要把 function_call 翻译回 custom_tool_call。
          const outText = status < 400
            ? customTools
              ? rewriteResponsesJson(text, customTools, displayModel)
              : rewriteJsonModel(text, displayModel)
            : text;
          res.end(outText);
        }
        return { done: true, status };
      }

      // 跨协议转换
      const source = getSource(sourceProtocol);
      const target = getTarget(provider.api);
      const canonical = source.parseRequest(body, model.id);
      // 入站没给输出上限时，用主数据模型自己配的 maxTokens（Anthropic 必须带 max_tokens）
      canonical.fallbackMaxTokens = Number(model.maxTokens) || 0;
      const upstreamBody = target.buildRequest(canonical);
      const up = await sendUpstream({ url, headers, body: upstreamBody, provider, guard });
      if (!up.ok) {
        return {
          done: false,
          status: up.status,
          error: up.error,
          model: model.id,
          retryAfter: up.headers && up.headers["retry-after"],
        };
      }
      const upstreamRes = up.upstreamRes;

      if (wantsStream) {
        let clientGone = false;
        beginStreamRate();
        let usage = null;
        try {
          usage = await pipeStream({
            upstreamRes,
            target,
            source,
            res,
            onClientGone: () => (clientGone = true),
            onOutputTokens: recordOutputTokens,
            onToolWait: (active) => getOutputTiming().setToolWait(active),
            modelOverride: displayModel,
          });
        } finally {
          endStreamRate();
        }
        finish({
          protocol: sourceProtocol,
          model: model.id,
          status: clientGone ? 499 : 200,
          converted: true,
          usage,
          ...(clientGone ? { error: t("serviceAgent.autoroute.clientDisconnected") } : {}),
        });
        return { done: true, status: clientGone ? 499 : 200 };
      }

      const text = await collectBody(upstreamRes);
      let upstreamJson;
      try {
        upstreamJson = JSON.parse(text);
      } catch (e) {
        return { done: false, status: 502, error: t("serviceAgent.autoroute.invalidUpstreamResponse"), model: model.id };
      }
      const canonicalRes = target.parseResponse(upstreamJson);
      const out = source.formatResponse(canonicalRes);
      // 映射模式：响应 model 换成映射名（三个入站协议的 formatResponse 都带顶层 model）
      if (displayModel && out && typeof out === "object") out.model = displayModel;
      sendJson(res, 200, out);
      finish({ protocol: sourceProtocol, model: model.id, status: 200, converted: true, usage: canonicalRes.usage });
      return { done: true, status: 200 };
    };

    let lastFailure = null;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (i > 0 && liveLog) {
        liveLog.provider = candidate.provider.name;
        liveLog.model = candidate.model.id;
        liveLog.switches = i;
      }
      const result = await forwardAttempt(candidate);
      if (result.done) {
        // 失败切换成功落到后面的模型：本次网关运行期间把它作为该映射名的默认首选
        if (result.status < 400 && i > 0 && config.mode === "mapping" && route.strategy === "failover") {
          rememberFailoverActive(alias, candidate.provider, candidate.model);
        }
        return;
      }
      if (result.status === 499 || guard.gone) {
        fail(sourceProtocol, 499, result.error || t("serviceAgent.autoroute.clientDisconnected"), candidate.model.id);
        return;
      }
      lastFailure = result;
    }

    // 所有候选模型都失败：最后一条带原始错误体时按原样转发（agent SDK 认得上游错误格式），
    // 否则按入站协议生成错误响应。
    const failure = lastFailure || {
      status: 502,
      error: t("serviceAgent.autoroute.upstreamRequestFailed"),
      model: candidates[0].model.id,
    };
    if (failure.rawText && canWrite(res)) {
      const h = { "content-type": (failure.rawHeaders && failure.rawHeaders["content-type"]) || "application/json; charset=utf-8" };
      if (failure.retryAfter) h["retry-after"] = failure.retryAfter;
      res.writeHead(failure.status, h);
      res.end(failure.rawText);
      finish({ protocol: sourceProtocol, model: failure.model, status: failure.status, passthrough: true, error: failure.error });
    } else {
      fail(sourceProtocol, failure.status, failure.error, failure.model, failure.retryAfter);
    }
  } catch (e) {
    const message = (e && e.message) || String(e);
    try {
      sendError(res, detectProtocol(path), 500, t("serviceAgent.autoroute.internalError", { message }));
    } catch (e2) {
      /* ignore */
    }
    finish({ protocol: detectProtocol(path), model: "", status: 500, error: message });
  }
};

// ==================== 启停 ====================

// 更新 / 重装后旧进程可能还占着网关端口几秒：桌面 sidecar 靠 3s × 2 次的父进程探活退出，
// 新实例若在旧 sidecar 释放端口前启动，单次 bind 必然 EADDRINUSE。这里给足 9s 左右的重试窗口，
// 旧进程退出后自动接管，不需要用户手动「重启网关」。真正被其他程序长期占用时才会报错。
const BIND_RETRY_DELAYS = [300, 600, 1200, 1800, 2400, 3000];
const CANCELED = "ECANCELED";

let startPromise = null;
let startToken = 0;

const listenGatewayOnce = (config) => new Promise((resolve, reject) => {
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      /* handleRequest 内部已兜底，此处防御未预期异常 */
      try {
        if (!res.headersSent) sendError(res, "anthropic", 500, t("serviceAgent.autoroute.internalErrorShort"));
      } catch (e) {
        /* ignore */
      }
    });
  });
  const onListenError = (e) => reject(e);
  server.once("error", onListenError);
  server.listen(config.port, "127.0.0.1", () => {
    // bind 阶段结束：后续 error 只记日志，不能再 reject（Promise 已结算）
    server.removeListener("error", onListenError);
    server.on("error", (e) => {
      console.error("[autoroute] 网关服务错误:", (e && e.message) || e);
      if (serverState.server === server) serverState.server = null;
    });
    serverState.server = server;
    serverState.port = config.port;
    serverState.startedAt = Date.now();
    upstreamsStopping = false;
    // 新一次网关运行：failover 记住的成功模型、round-robin 游标与上游能力记录都从头开始
    resetMappingStrategyState();
    resetCustomToolFallbacks();
    // 新一次运行：请求日志与本次统计从零开始（历史统计不重置）
    serverState.logs = [];
    serverState.stats = emptyStats();
    serverState.activeStreams = 0;
    outputRateMeter.reset();
    resolve(getAutoRouteStatus());
  });
});

const startAutoRoute = () => {
  if (serverState.server) return Promise.resolve(getAutoRouteStatus());
  if (startPromise) return startPromise;
  const config = readAutoRouteConfig();
  const token = ++startToken;
  startPromise = (async () => {
    for (let attempt = 0; ; attempt++) {
      if (token !== startToken) {
        const e = new Error("gateway start canceled");
        e.code = CANCELED;
        throw e;
      }
      try {
        return await listenGatewayOnce(config);
      } catch (e) {
        if (!e || e.code !== "EADDRINUSE") throw e;
        const delay = BIND_RETRY_DELAYS[attempt];
        if (delay === undefined) {
          throw new Error(t("serviceAgent.autoroute.portInUse", { port: config.port }));
        }
        console.error(`[autoroute] 端口 ${config.port} 暂被占用，${delay}ms 后重试（${attempt + 1}/${BIND_RETRY_DELAYS.length}）`);
        await sleep(delay);
      }
    }
  })().finally(() => { startPromise = null; });
  return startPromise;
};

const stopAutoRoute = () => {
  // 取消尚未完成的重试：可能在退避等待，也可能刚 bind 成功
  startToken += 1;
  if (startPromise) {
    const pending = startPromise;
    return pending.catch(() => {}).then(() => stopAutoRoute());
  }
  serverState.activeStreams = 0;
  outputRateMeter.reset();
  resetMappingStrategyState();
  resetCustomToolFallbacks();
  // 停止前把尚未落库的历史统计写掉，避免关网关/退出时丢最后几条
  try { flushHistory(); } catch (e) { console.error("[autoroute] 停止时保存历史统计失败:", e.message || e); }
  return new Promise((resolve) => {
    const server = serverState.server;
    if (!server) {
      resolve(getAutoRouteStatus());
      return;
    }
    serverState.server = null;
    try {
      server.closeAllConnections();
    } catch (e) {
      /* node 版本兜底 */
    }
    // 出站上游 socket 不归 server 管：停网关时一并断掉，避免挂起的请求继续占着连接
    upstreamsStopping = true;
    for (const up of pendingUpstreams) {
      try {
        up.destroy();
      } catch (e) {
        /* ignore */
      }
    }
    pendingUpstreams.clear();
    server.close(() => resolve(getAutoRouteStatus()));
  });
};

// 生命周期自愈：装载/进入插件时 enabled=true 则幂等拉起
const startAutoRouteIfEnabled = () => {
  try {
    if (readAutoRouteConfig().enabled) {
      startAutoRoute().catch((e) => console.error("[autoroute] 自启动失败:", e.message || e));
    }
  } catch (e) {
    console.error("[autoroute] 读取配置失败:", e.message || e);
  }
};

// 切换开关：enabled=true 拉起服务，false 停止；失败时回写 enabled=false
const setAutoRouteEnabled = async (enabled) => {
  writeAutoRouteConfig({ enabled });
  if (enabled) {
    try {
      await startAutoRoute();
    } catch (e) {
      writeAutoRouteConfig({ enabled: false });
      throw e;
    }
  } else {
    await stopAutoRoute();
  }
  return getAutoRouteStatus();
};

module.exports = {
  readAutoRouteConfig,
  writeAutoRouteConfig,
  resolveAutoRouteModels,
  resolveAutoRouteMappings,
  startAutoRoute,
  stopAutoRoute,
  startAutoRouteIfEnabled,
  setAutoRouteEnabled,
  setAutoRouteMappingActive: setMappingActive,
  getAutoRouteStatus,
  getAutoRouteStatsDetail,
  exportAutoRouteReceipt,
  renameAutoRouteProviderRefs,
  renameAutoRouteModelRefs,
  TAKEOVER_APP_IDS,
};
