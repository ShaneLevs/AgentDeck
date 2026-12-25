<script setup>
// Token 小票组件（通用统计 / 网关统计共用）：
// 1. 点击「导出小票」先弹紧凑设置窗：日期区间（快捷今日 / 近 7 天 / 近 30 天 / 本月 / 全部 + 自定义区间）、
//    金额单位（默认人民币 CNY，可切美元 USD）、小票副标题、是否按 Agent / 来源分类、模型筛选与单价。
// 2. 点「生成小票」后关闭设置窗，在窗口顶层全屏展示出票动效：背景高斯模糊透明、
//    顶部打印机固定、纸面从出纸口向下逐行揭开；动画结束后上下滚动只滚动小票纸面。
// 3. 右下角固定导出 PNG / SVG 与关闭按钮。
// 数据由父组件经 dataProvider 提供（已归一的逐日 groups/models 结构），金额按本地 models.dev
// 模型目录（含映射别名反查）或手动覆盖价的 API 标价估算；人民币按 Frankfurter 公开汇率接口折算。
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, Button, Input, Checkbox, CheckboxGroup, DateRangePicker, RadioGroup, RadioButton, MessagePlugin, Select } from "tdesign-vue-next";
import { DownloadIcon, ReplayIcon, CloseIcon } from "tdesign-icons-vue-next";
import { findModelPreset } from "../utils/modelPresets";
import { loadModelCatalog } from "../utils/modelCatalogState";
import {
  buildReceiptPaperSvg,
  buildReceiptMachineSvg,
  RECEIPT_TOP_PRINTER,
  RECEIPT_THEME_IDS,
} from "../utils/receiptSvg";
import { agentLabel } from "../composables/agentMeta";
import {
  resolveAgentId,
  agentSvgIcon,
  modelBrandIcon,
  clearReceiptIconCache,
  prepareReceiptIcons,
} from "../utils/receiptIcons";

const { t, locale } = useI18n();

const props = defineProps({
  visible: { type: Boolean, default: false },
  // 返回 { since, days }（逐日 groups/models 归一结构）的同步或异步函数
  dataProvider: { type: Function, required: true },
  // source = 网关来源（Claude Code / OpenCode ...）；agent = 通用统计的 Agent id
  groupKind: { type: String, default: "source" },
});
const emit = defineEmits(["update:visible"]);
const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit("update:visible", v),
});

// ==================== 日期工具 ====================
const pad2 = (n) => String(n).padStart(2, "0");
const dateKeyOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseDateKey = (key) => new Date(`${key}T00:00:00`);
const shiftDateKey = (key, delta) => {
  const d = parseDateKey(key);
  d.setDate(d.getDate() + delta);
  return dateKeyOf(d);
};
const todayKey = () => dateKeyOf(new Date());
const toDateKey = (v) => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : dateKeyOf(v);
  const s = String(v == null ? "" : v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
};

// ==================== 数据与状态 ====================
const detail = ref({ since: "", days: {} });
const loading = ref(false);
const loadError = ref("");
const rangePreset = ref("today");
const dateRange = ref([todayKey(), todayKey()]);
const presenting = ref(false);
const printed = ref(false);
const generating = ref(false);
const playNonce = ref(0);
const exportBusy = ref("");
const nowTick = ref(Date.now());
const configCache = ref({});
const providersCache = ref([]);
const scrollRef = ref(null);

let loadSeq = 0;
const loadDetail = async () => {
  const seq = ++loadSeq;
  loading.value = true;
  try {
    clearReceiptIconCache();
    const res = props.dataProvider ? await props.dataProvider() : null;
    if (seq !== loadSeq) return;
    detail.value = {
      since: (res && res.since) || "",
      days: res && res.days && typeof res.days === "object" ? res.days : {},
    };
    loadError.value = "";
  } catch (e) {
    if (seq !== loadSeq) return;
    loadError.value = t("commonApp.autoRoute.receiptLoadFailed", { message: (e && e.message) || String(e) });
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
  if (seq === loadSeq) nowTick.value = Date.now();
};

const loadPriceContext = () => {
  try {
    configCache.value = window.services.readAutoRouteConfig() || {};
  } catch (e) {
    configCache.value = {};
  }
  try {
    const res = window.services.readCommonProviders();
    providersCache.value = (res && res.providers) || [];
  } catch (e) {
    providersCache.value = [];
  }
};

// ==================== 日期快捷筛选（对齐统计弹窗的按钮样式） ====================
const quickRangeOptions = computed(() => [
  { label: t("commonApp.autoRoute.receiptPresetToday"), value: "today" },
  { label: t("commonApp.autoRoute.receiptPreset7d"), value: "7d" },
  { label: t("commonApp.autoRoute.receiptPreset30d"), value: "30d" },
  { label: t("commonApp.autoRoute.receiptPresetMonth"), value: "month" },
  { label: t("commonApp.autoRoute.receiptPresetAll"), value: "all" },
]);

const presetRange = (preset) => {
  const now = new Date();
  const today = dateKeyOf(now);
  const days = { today: 1, "7d": 7, "30d": 30 }[preset];
  if (days) return [shiftDateKey(today, -(days - 1)), today];
  if (preset === "month") {
    return [dateKeyOf(new Date(now.getFullYear(), now.getMonth(), 1)), today];
  }
  if (preset === "all") {
    const since = detail.value.since;
    if (/^\d{4}-\d{2}-\d{2}$/.test(since) && since <= today) return [since, today];
    const keys = Object.keys(detail.value.days || {})
      .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k))
      .sort();
    return [keys[0] || today, today];
  }
  return null;
};

const onPresetChange = (value) => {
  rangePreset.value = value;
  const range = presetRange(value);
  if (range) dateRange.value = range;
  nowTick.value = Date.now();
};

const onRangePickerChange = (value) => {
  const next = Array.isArray(value) && value.length === 2 ? [toDateKey(value[0]), toDateKey(value[1])] : null;
  const current = presetRange(rangePreset.value);
  if (!current || !next || current[0] !== next[0] || current[1] !== next[1]) {
    rangePreset.value = "custom";
  }
};

const rangeKeys = computed(() => {
  const arr = dateRange.value;
  if (!Array.isArray(arr) || arr.length !== 2) return null;
  const a = toDateKey(arr[0]);
  const b = toDateKey(arr[1]);
  if (!a || !b) return null;
  return a <= b ? [a, b] : [b, a];
});

// ==================== 金额单位与汇率（Frankfurter 公开免费接口，无需密钥，支持 CORS） ====================
const CURRENCY_KEY = "agentdeck_receipt_currency_v2";
const RATE_KEY = "agentdeck_receipt_usd_cny_rate";
const RATE_TTL_MS = 12 * 3600 * 1000;
const RATE_ENDPOINT = "https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY";

const readStoredCurrency = () => {
  try {
    return window.localStorage.getItem(CURRENCY_KEY) === "USD" ? "USD" : "CNY";
  } catch (e) {
    return "CNY";
  }
};
const readStoredRate = () => {
  try {
    const raw = window.localStorage.getItem(RATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const rate = Number(parsed && parsed.rate);
    if (!(rate > 0)) return null;
    return { rate, date: parsed.date || "", fetchedAt: Number(parsed.fetchedAt) || 0 };
  } catch (e) {
    return null;
  }
};

const currency = ref(readStoredCurrency());
const cachedRate = ref(readStoredRate());
const rateLoading = ref(false);
const rateError = ref("");
let ratePromise = null;

const storeRate = (next) => {
  cachedRate.value = next;
  try {
    window.localStorage.setItem(RATE_KEY, JSON.stringify(next));
  } catch (e) {
    /* ignore */
  }
};

const fetchRate = async () => {
  rateLoading.value = true;
  let ok = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(RATE_ENDPOINT, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const rate = Number(data && data.rates && data.rates.CNY);
      if (!(rate > 0)) throw new Error("CNY rate missing");
      storeRate({ rate, date: (data && data.date) || "", fetchedAt: Date.now() });
      rateError.value = "";
      ok = true;
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    const message = (e && e.message) || String(e);
    const hasCached = cachedRate.value && cachedRate.value.rate > 0;
    rateError.value = hasCached
      ? t("commonApp.autoRoute.receiptRateCachedWarn", { message })
      : t("commonApp.autoRoute.receiptRateFailed", { message });
  } finally {
    rateLoading.value = false;
  }
  return ok;
};

const ensureRate = async (force = false) => {
  const cur = cachedRate.value;
  if (!force && cur && cur.rate > 0 && Date.now() - (cur.fetchedAt || 0) < RATE_TTL_MS) return true;
  if (ratePromise) return ratePromise;
  ratePromise = fetchRate();
  try {
    return await ratePromise;
  } finally {
    ratePromise = null;
  }
};

watch(currency, (value) => {
  try {
    window.localStorage.setItem(CURRENCY_KEY, value);
  } catch (e) {
    /* ignore */
  }
  if (value === "CNY") {
    ensureRate(false);
  } else {
    rateError.value = "";
  }
});

const rateText = computed(() => {
  const rate = Number(cachedRate.value && cachedRate.value.rate);
  if (!(rate > 0)) return "";
  return rate.toLocaleString("en-US", { maximumFractionDigits: 4 });
});
const rateDateText = computed(() => (cachedRate.value && cachedRate.value.date) || "—");

// ==================== 小票副标题（可自定义，最多 20 个字，存本机） ====================
const SUBTITLE_KEY = "agentdeck_receipt_subtitle";
const SUBTITLE_MAX_CHARS = 20;

const readStoredSubtitle = () => {
  try {
    const raw = window.localStorage.getItem(SUBTITLE_KEY);
    return raw == null ? null : String(raw);
  } catch (e) {
    return null;
  }
};
const truncateSubtitle = (value) => Array.from(String(value == null ? "" : value)).slice(0, SUBTITLE_MAX_CHARS).join("");

const customSubtitle = ref(readStoredSubtitle());
const defaultSubtitle = computed(() => t("commonApp.autoRoute.receiptSubtitle"));
const subtitleDisplay = computed(() => {
  const custom = customSubtitle.value == null ? "" : String(customSubtitle.value).trim();
  return custom || defaultSubtitle.value;
});
const subtitleModel = computed({
  get: () => (customSubtitle.value == null ? defaultSubtitle.value : customSubtitle.value),
  set: (value) => {
    const next = truncateSubtitle(value);
    customSubtitle.value = next;
    try {
      window.localStorage.setItem(SUBTITLE_KEY, next);
    } catch (e) {
      /* ignore */
    }
  },
});
const subtitleCount = computed(() => Array.from(subtitleModel.value || "").length);

// ==================== 价格解析（models.dev 本地目录 + 映射别名 + 主数据模型） ====================
const costFromPreset = (key) => {
  if (!key) return null;
  let res = null;
  try {
    res = findModelPreset(key);
  } catch (e) {
    res = null;
  }
  if (!res || res.ambiguous || !res.preset || !res.preset.cost) return null;
  const c = res.preset.cost;
  const input = Number(c.input) || 0;
  const output = Number(c.output) || 0;
  return {
    input,
    output,
    cacheRead: c.cacheRead != null ? Number(c.cacheRead) || 0 : input,
    cacheWrite: c.cacheWrite != null ? Number(c.cacheWrite) || 0 : input,
    name: res.preset.name || key,
  };
};

const costFromCommonModel = (model) => {
  const c = model && model.cost;
  if (!c) return null;
  const input = Number(c.input) || 0;
  const output = Number(c.output) || 0;
  const cacheRead = Number(c.cacheRead) || 0;
  const cacheWrite = Number(c.cacheWrite) || 0;
  // 主数据模型缺价时会被归一成全 0，没法区分「免费」和「未配置价格」：只认非零价格
  if (!input && !output && !cacheRead && !cacheWrite) return null;
  return {
    input,
    output,
    cacheRead: cacheRead || input,
    cacheWrite: cacheWrite || input,
    name: model.name || model.id || "",
  };
};

const resolvePricing = (key) => {
  if (!key) return null;
  const direct = costFromPreset(key);
  if (direct) return { cost: direct, displayName: direct.name || key };

  // 映射名：按配置里该映射的目标模型估价（取第一个能查到价的目标）
  const mapping = (configCache.value.mappings || []).find((m) => m && m.alias === key);
  if (mapping) {
    for (const target of mapping.models || []) {
      if (!target) continue;
      const byPreset = costFromPreset(target.modelId);
      if (byPreset) return { cost: byPreset, displayName: key };
      const provider = (providersCache.value || []).find((p) => p.name === target.provider);
      const model = ((provider && provider.models) || []).find((m) => m.id === target.modelId);
      const byCommon = costFromCommonModel(model);
      if (byCommon) return { cost: byCommon, displayName: key };
    }
  }

  // 直连模式下统计里就是模型 ID：主数据里同 ID 模型自带价格兜底
  for (const provider of providersCache.value || []) {
    const model = ((provider && provider.models) || []).find((m) => m.id === key);
    const byCommon = costFromCommonModel(model);
    if (byCommon) return { cost: byCommon, displayName: key };
  }
  return null;
};

// ==================== 区间聚合 ====================
const rangeDays = computed(() => {
  const keys = rangeKeys.value;
  if (!keys) return [];
  const out = [];
  for (const [date, day] of Object.entries(detail.value.days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day) continue;
    if (date < keys[0] || date > keys[1]) continue;
    out.push([date, day]);
  }
  out.sort((a, b) => a[0].localeCompare(b[0]));
  return out;
});

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

// ==================== 模型筛选与手动价格 ====================
const PRICE_FIELD_KEYS = ["input", "output", "cacheRead", "cacheWrite"];
const PRICE_OVERRIDES_KEY = "agentdeck_receipt_price_overrides";

const parsePriceValue = (raw) => {
  const s = raw == null ? "" : String(raw).trim();
  if (!s) return null;
  const value = Number(s);
  return Number.isFinite(value) && value >= 0 ? value : null;
};

const readStoredPriceOverrides = () => {
  try {
    const raw = window.localStorage.getItem(PRICE_OVERRIDES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const fields = {};
      for (const field of PRICE_FIELD_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(value, field)) continue;
        const text = value[field] == null ? "" : String(value[field]).trim();
        if (text && parsePriceValue(text) != null) fields[field] = text;
      }
      if (Object.keys(fields).length) out[String(key)] = fields;
    }
    return out;
  } catch (e) {
    return {};
  }
};

// 手动价格只按「模型」保存在本机，和 models.dev 目录一样都是 USD / 百万 tokens；目录已有价格也可覆盖
const priceOverrides = ref(readStoredPriceOverrides());
const persistPriceOverrides = (next) => {
  priceOverrides.value = next;
  try {
    window.localStorage.setItem(PRICE_OVERRIDES_KEY, JSON.stringify(next));
  } catch (e) {
    /* ignore */
  }
};

// 单价目录与本地覆盖价都按 USD 存；界面按当前金额单位显示，人民币按参考汇率即时换算。
const priceRate = computed(() => {
  if (currency.value !== "CNY") return 1;
  const rate = Number(cachedRate.value && cachedRate.value.rate) || 0;
  return rate > 0 ? rate : 0;
});
const priceInputsDisabled = computed(() => currency.value === "CNY" && !(priceRate.value > 0));
const formatUsdPrice = (value) => String(Number((Number(value) || 0).toFixed(6)));
const displayPriceText = (usdText) => {
  const text = usdText == null ? "" : String(usdText).trim();
  if (!text) return "";
  const value = Number(text);
  if (!Number.isFinite(value)) return currency.value === "CNY" ? "" : text;
  if (currency.value !== "CNY") return text;
  const rate = priceRate.value;
  if (!(rate > 0)) return "";
  return String(Number((value * rate).toFixed(4)));
};

const setPriceField = (uiKey, field, raw) => {
  const text = raw == null ? "" : String(raw).trim();
  if (text && parsePriceValue(text) == null) return;
  const next = { ...priceOverrides.value };
  const current = { ...(next[uiKey] || {}) };
  if (!text) {
    delete current[field];
  } else {
    let usdValue = parsePriceValue(text);
    if (currency.value === "CNY") {
      const rate = priceRate.value;
      if (!(rate > 0)) return;
      usdValue /= rate;
    }
    current[field] = formatUsdPrice(usdValue);
  }
  if (Object.keys(current).length === 0) delete next[uiKey];
  else next[uiKey] = current;
  persistPriceOverrides(next);
};

const resetModelPrice = (uiKey) => {
  if (!priceOverrides.value[uiKey]) return;
  const next = { ...priceOverrides.value };
  delete next[uiKey];
  persistPriceOverrides(next);
};

const effectiveCostFor = (uiKey, catalogPricing) => {
  const ov = priceOverrides.value[uiKey];
  if (!ov || !Object.keys(ov).length) return catalogPricing || null;
  const readField = (field, fallback) => {
    if (!Object.prototype.hasOwnProperty.call(ov, field)) return fallback;
    const parsed = parsePriceValue(ov[field]);
    return parsed != null ? parsed : fallback;
  };
  if (catalogPricing) {
    return {
      input: readField("input", catalogPricing.input),
      output: readField("output", catalogPricing.output),
      cacheRead: readField("cacheRead", catalogPricing.cacheRead),
      cacheWrite: readField("cacheWrite", catalogPricing.cacheWrite),
    };
  }
  const entered = PRICE_FIELD_KEYS.some((field) => parsePriceValue(ov[field]) != null);
  if (!entered) return null;
  const input = readField("input", 0);
  const output = readField("output", 0);
  return {
    input,
    output,
    cacheRead: readField("cacheRead", input),
    cacheWrite: readField("cacheWrite", input),
  };
};

const addBucketStat = (buckets, key, src) => {
  if (!src) return;
  const rawKey = String(key == null ? "" : key);
  let b = buckets.get(rawKey);
  if (!b) {
    b = { requests: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    buckets.set(rawKey, b);
  }
  b.requests += num(src.requests);
  b.promptTokens += num(src.promptTokens);
  b.cachedTokens += num(src.cachedTokens);
  b.cacheWriteTokens += num(src.cacheWriteTokens);
  b.outputTokens += num(src.outputTokens);
};

// 把一个 modelKey -> stat 的桶列表解析为带统一价格、token 拆分与排序的模型行
const buildRawModelList = (buckets) => {
  const unknownLabel = t("commonApp.autoRoute.statsUnknownModel");
  const models = [];
  for (const [rawKey, b] of buckets.entries()) {
    const pricing = resolvePricing(rawKey);
    const catalogPricing = pricing && pricing.cost ? pricing.cost : null;
    const prompt = b.promptTokens;
    const cached = Math.min(b.cachedTokens, prompt);
    const cacheWrite = Math.min(b.cacheWriteTokens, Math.max(0, prompt - cached));
    const input = Math.max(0, prompt - cached - cacheWrite);
    const output = b.outputTokens;
    models.push({
      uiKey: rawKey || "__unknown_model__",
      modelKey: rawKey,
      // 模型名只认统计里的原始键：映射模式是用户设置的 alias，直连模式是模型 ID；
      // 不再用 models.dev 预设名覆盖（否则用户设置的「Deepseek - Flash」会被改成带 V4.1 的预设名）
      label: !rawKey ? unknownLabel : rawKey,
      requests: b.requests,
      input,
      output,
      cacheRead: cached,
      cacheWrite,
      tokens: prompt + output,
      catalogPricing,
    });
  }
  models.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.label.localeCompare(b.label));
  return models;
};

const rawModels = computed(() => {
  const buckets = new Map();
  for (const [, day] of rangeDays.value) {
    for (const group of Object.values(day.groups || {})) {
      if (!group) continue;
      for (const [modelKey, modelStat] of Object.entries(group.models || {})) {
        if (!modelStat) continue;
        addBucketStat(buckets, modelKey, modelStat);
      }
    }
  }
  return buildRawModelList(buckets);
});

// 按 Agent / 来源分组的原始聚合（只包含当前日期区间内的模型）
const groupAgentId = (key) => resolveAgentId(props.groupKind, key);
const groupLabel = (key) => {
  const raw = String(key == null ? "" : key);
  if (!raw) {
    return props.groupKind === "agent"
      ? t("commonApp.autoRoute.receiptUnknownAgent")
      : t("commonApp.autoRoute.statsUnknownSource");
  }
  return props.groupKind === "agent" ? agentLabel(raw) : raw;
};
const groupIcon = (key) => {
  const agentId = groupAgentId(key);
  return agentId ? agentSvgIcon(agentId) : null;
};

const groupedRaw = computed(() => {
  const groups = new Map();
  for (const [, day] of rangeDays.value) {
    for (const [groupKey, group] of Object.entries(day.groups || {})) {
      if (!group) continue;
      const key = String(groupKey == null ? "" : groupKey);
      let bucket = groups.get(key);
      if (!bucket) {
        bucket = { key, requests: 0, buckets: new Map() };
        groups.set(key, bucket);
      }
      for (const [modelKey, modelStat] of Object.entries(group.models || {})) {
        if (!modelStat) continue;
        addBucketStat(bucket.buckets, modelKey, modelStat);
        bucket.requests += num(modelStat.requests);
      }
    }
  }
  const rows = [];
  for (const g of groups.values()) {
    const models = buildRawModelList(g.buckets);
    if (!models.length) continue;
    rows.push({
      key: g.key,
      label: groupLabel(g.key),
      icon: groupIcon(g.key),
      requests: g.requests,
      models,
    });
  }
  rows.sort((a, b) => {
    const tokensA = a.models.reduce((sum, m) => sum + m.tokens, 0);
    const tokensB = b.models.reduce((sum, m) => sum + m.tokens, 0);
    return tokensB - tokensA || a.label.localeCompare(b.label);
  });
  return rows;
});

const modelRows = computed(() =>
  rawModels.value.map((m) => {
    const ov = priceOverrides.value[m.uiKey] || null;
    const effectiveCost = effectiveCostFor(m.uiKey, m.catalogPricing);
    const price = {};
    for (const field of PRICE_FIELD_KEYS) {
      let usdText = "";
      if (ov && Object.prototype.hasOwnProperty.call(ov, field)) usdText = ov[field];
      else if (m.catalogPricing && m.catalogPricing[field] != null) usdText = String(m.catalogPricing[field]);
      price[field] = displayPriceText(usdText);
    }
    return { ...m, price, priced: !!effectiveCost, effectiveCost, overridden: !!ov };
  }),
);

const selectedModelKeys = ref([]);
const knownModelKeys = new Set();
const syncModelSelection = () => {
  const keys = rawModels.value.map((m) => m.uiKey);
  const keySet = new Set(keys);
  const prev = selectedModelKeys.value.filter((k) => keySet.has(k));
  for (const key of keys) {
    if (!knownModelKeys.has(key)) prev.push(key);
  }
  knownModelKeys.clear();
  for (const key of keys) knownModelKeys.add(key);
  const next = keys.filter((k) => prev.includes(k));
  if (next.length !== selectedModelKeys.value.length || next.some((k, i) => k !== selectedModelKeys.value[i])) {
    selectedModelKeys.value = next;
  }
};
watch(rawModels, syncModelSelection, { immediate: true });

const selectedKeySet = computed(() => new Set(selectedModelKeys.value));
const resetModelSelection = () => {
  knownModelKeys.clear();
  selectedModelKeys.value = [];
  syncModelSelection();
};
const selectAllModels = () => {
  selectedModelKeys.value = rawModels.value.map((m) => m.uiKey);
};
const selectNoModels = () => {
  selectedModelKeys.value = [];
};

// 价格输入框是 number 类型，滚轮悬停时浏览器会改数值而不是滚动列表：改为手动滚列表
const onModelListWheel = (e) => {
  const target = e.target;
  if (!target || target.tagName !== "INPUT") return;
  e.preventDefault();
  const scroller = e.currentTarget;
  if (scroller) scroller.scrollTop += e.deltaY;
};

const costOfStats = (stat, cost) => {
  if (!cost) return { costRows: null, totalCost: 0 };
  const costRows = {
    input: (stat.input * cost.input) / 1e6,
    output: (stat.output * cost.output) / 1e6,
    cacheRead: (stat.cacheRead * cost.cacheRead) / 1e6,
    cacheWrite: (stat.cacheWrite * cost.cacheWrite) / 1e6,
  };
  return {
    costRows,
    totalCost: costRows.input + costRows.output + costRows.cacheRead + costRows.cacheWrite,
  };
};

// 勾选「按 Agent 来源分类」后每个来源/Agent 下的模型消耗
const groupedReceipt = computed(() => {
  const selected = selectedKeySet.value;
  const groups = [];
  for (const g of groupedRaw.value) {
    const models = [];
    let totalTokens = 0;
    let totalCost = 0;
    let pricedCount = 0;
    for (const raw of g.models) {
      if (!selected.has(raw.uiKey)) continue;
      const cost = effectiveCostFor(raw.uiKey, raw.catalogPricing);
      const { costRows, totalCost: modelCost } = costOfStats(raw, cost);
      models.push({
        key: raw.uiKey,
        modelKey: raw.modelKey,
        label: raw.label,
        icon: modelBrandIcon(raw.modelKey),
        requests: raw.requests,
        tokens: raw.tokens,
        priced: !!cost,
        costRows,
        totalCost: modelCost,
      });
      totalTokens += raw.tokens;
      if (cost) {
        pricedCount += 1;
        totalCost += modelCost;
      }
    }
    if (!models.length) continue;
    models.sort((a, b) => {
      if (a.priced && b.priced) return b.totalCost - a.totalCost || b.tokens - a.tokens || a.label.localeCompare(b.label);
      if (a.priced !== b.priced) return a.priced ? -1 : 1;
      return b.tokens - a.tokens || a.label.localeCompare(b.label);
    });
    groups.push({
      key: g.key,
      label: g.label,
      icon: g.icon,
      requests: g.requests,
      models,
      totalTokens,
      totalCost,
      pricedAny: pricedCount > 0,
      hasUnpriced: pricedCount < models.length,
    });
  }
  groups.sort((a, b) => {
    if (a.pricedAny && b.pricedAny) return b.totalCost - a.totalCost || b.totalTokens - a.totalTokens;
    if (a.pricedAny !== b.pricedAny) return a.pricedAny ? -1 : 1;
    return b.totalTokens - a.totalTokens || a.label.localeCompare(b.label);
  });
  return groups;
});

const receiptData = computed(() => {
  const selected = selectedKeySet.value;
  const models = [];
  let totalRequests = 0;
  for (const m of modelRows.value) {
    if (!selected.has(m.uiKey)) continue;
    totalRequests += m.requests;
    const { costRows, totalCost } = costOfStats(m, m.effectiveCost);
    models.push({
      key: m.uiKey,
      modelKey: m.modelKey,
      label: m.label,
      icon: modelBrandIcon(m.modelKey),
      requests: m.requests,
      input: m.input,
      output: m.output,
      cacheRead: m.cacheRead,
      cacheWrite: m.cacheWrite,
      tokens: m.tokens,
      priced: !!m.effectiveCost,
      costRows,
      totalCost,
    });
  }
  models.sort((a, b) => {
    if (a.priced && b.priced) return b.totalCost - a.totalCost || b.tokens - a.tokens || a.label.localeCompare(b.label);
    if (a.priced !== b.priced) return a.priced ? -1 : 1;
    return b.tokens - a.tokens || a.label.localeCompare(b.label);
  });
  const totalTokens = models.reduce((s, m) => s + m.tokens, 0);
  const pricedModels = models.filter((m) => m.priced);
  const totalCost = pricedModels.reduce((s, m) => s + m.totalCost, 0);
  return {
    models,
    groups: groupedReceipt.value,
    totalTokens,
    totalCost,
    pricedAny: pricedModels.length > 0,
    hasModels: models.length > 0,
    hasUnpriced: models.some((m) => !m.priced),
    totalRequests,
    hasRangeModels: rawModels.value.length > 0,
    noneSelected: rawModels.value.length > 0 && models.length === 0,
  };
});

const groupByAgent = ref(false);

const priceFields = computed(() => [
  { key: "input", label: t("commonApp.autoRoute.logInput"), placeholder: "—" },
  { key: "output", label: t("commonApp.autoRoute.logOutput"), placeholder: "—" },
  { key: "cacheRead", label: t("commonApp.autoRoute.cacheRead"), placeholder: t("commonApp.autoRoute.receiptPriceSameInput") },
  { key: "cacheWrite", label: t("commonApp.autoRoute.cacheWrite"), placeholder: t("commonApp.autoRoute.receiptPriceSameInput") },
]);

// ==================== 格式与小票数据 ====================
const fmtInt = (v) => Math.round(Number(v) || 0).toLocaleString("en-US");
const fmtMoney = (usd) => {
  const value = Number(usd) || 0;
  if (currency.value === "CNY") {
    const rate = Number(cachedRate.value && cachedRate.value.rate) || 0;
    if (!(rate > 0)) return "—";
    const cny = value * rate;
    if (cny > 0 && cny < 0.01) {
      return "¥" + cny.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
    }
    return "¥" + cny.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  if (value > 0 && value < 0.01) {
    return "$" + value.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  }
  return "$" + value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const fmtClock = (ts) => {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const receiptLabels = computed(() => ({
  subtitle: subtitleDisplay.value,
  no: t("commonApp.autoRoute.receiptNo"),
  printed: t("commonApp.autoRoute.receiptPrinted"),
  item: t("commonApp.autoRoute.receiptItem"),
  tokens: t("commonApp.autoRoute.receiptTokens"),
  amount: t("commonApp.autoRoute.receiptAmount", { currency: currency.value }),
  subtotal: t("commonApp.autoRoute.receiptSubtotal"),
  none: receiptData.value.noneSelected
    ? t("commonApp.autoRoute.receiptNoneSelected")
    : t("commonApp.autoRoute.receiptNone"),
  total: t("commonApp.autoRoute.receiptTotal"),
  apiAt: t("commonApp.autoRoute.receiptApiAt"),
  unpriced: t("commonApp.autoRoute.receiptUnpriced"),
  thanks: t("commonApp.autoRoute.receiptThanks"),
}));

const receiptModel = computed(() => {
  const labels = receiptLabels.value;
  const data = receiptData.value;
  const modelSections = data.models.map((m) => {
    const rows = [];
    const pushRow = (labelKey, tokens, amount) => {
      if (!tokens) return;
      rows.push({
        label: t(`commonApp.autoRoute.${labelKey}`),
        tokensText: fmtInt(tokens),
        amountText: m.priced ? fmtMoney(amount) : labels.unpriced,
        amountDim: !m.priced,
      });
    };
    pushRow("logInput", m.input, m.costRows ? m.costRows.input : 0);
    pushRow("logOutput", m.output, m.costRows ? m.costRows.output : 0);
    pushRow("cacheRead", m.cacheRead, m.costRows ? m.costRows.cacheRead : 0);
    pushRow("cacheWrite", m.cacheWrite, m.costRows ? m.costRows.cacheWrite : 0);
    if (!rows.length) {
      rows.push({
        label: t("commonApp.autoRoute.logInput"),
        tokensText: fmtInt(0),
        amountText: m.priced ? fmtMoney(0) : labels.unpriced,
        amountDim: !m.priced,
      });
    }
    return {
      label: m.label,
      icon: m.icon,
      metaText: m.requests > 0 ? t("commonApp.autoRoute.receiptTimes", { count: fmtInt(m.requests) }) : "",
      rows,
      subtotalTokensText: fmtInt(m.tokens),
      subtotalAmountText: m.priced ? fmtMoney(m.totalCost) : labels.unpriced,
      subtotalUnpriced: !m.priced,
    };
  });

  const groupSections = data.groups.map((g) => ({
    label: g.label,
    icon: g.icon,
    metaText: g.requests > 0 ? t("commonApp.autoRoute.receiptTimes", { count: fmtInt(g.requests) }) : "",
    rows: g.models.map((m) => ({
      label: m.label,
      icon: m.icon,
      tokensText: fmtInt(m.tokens),
      amountText: m.priced ? fmtMoney(m.totalCost) : labels.unpriced,
      amountDim: !m.priced,
    })),
    subtotalTokensText: fmtInt(g.totalTokens),
    subtotalAmountText: g.pricedAny ? fmtMoney(g.totalCost) : labels.unpriced,
    subtotalUnpriced: !g.pricedAny,
  }));

  const sections = groupByAgent.value ? groupSections : modelSections;
  const keys = rangeKeys.value || [todayKey(), todayKey()];
  const weekdayOf = (key) => {
    try {
      return parseDateKey(key).toLocaleDateString(locale.value, { weekday: "long" });
    } catch (e) {
      return "";
    }
  };
  const dateText = keys[0] === keys[1] ? `${keys[0]}  ${weekdayOf(keys[0])}` : `${keys[0]} ~ ${keys[1]}`;
  const endKey = keys[1];
  const receiptNo = `#${endKey.replace(/-/g, "")}-${String(data.totalRequests).padStart(4, "0")}`;
  const barcodeText = `${endKey.replace(/-/g, "")}${String(Math.round(data.totalTokens)).padStart(10, "0")}`;

  return {
    dateText,
    receiptNo,
    printedText: fmtClock(nowTick.value),
    sections,
    totalTokensText: fmtInt(data.totalTokens),
    totalAmountText: data.pricedAny ? fmtMoney(data.totalCost) : labels.unpriced,
    hasModels: data.hasModels,
    hasUnpriced: data.hasUnpriced,
    barcodeText,
    labels,
  };
});

// ==================== 小票主题（本机记住上次选择） ====================
const RECEIPT_THEME_KEY = "agentdeck_receipt_theme";
const readStoredReceiptTheme = () => {
  try {
    const raw = window.localStorage.getItem(RECEIPT_THEME_KEY);
    return RECEIPT_THEME_IDS.includes(raw) ? raw : "classic";
  } catch (e) {
    return "classic";
  }
};
const receiptTheme = ref(readStoredReceiptTheme());
watch(receiptTheme, (value) => {
  try {
    window.localStorage.setItem(RECEIPT_THEME_KEY, value);
  } catch (e) {
    /* ignore */
  }
});
const receiptThemeOptions = computed(() => [
  { label: t("commonApp.autoRoute.receiptThemeClassic"), value: "classic" },
  { label: t("commonApp.autoRoute.receiptThemeWhite"), value: "white" },
  { label: t("commonApp.autoRoute.receiptThemeBlue"), value: "blue" },
]);

// ==================== 全屏出票图层 ====================
const paperSvg = computed(() => {
  void playNonce.value;
  void nowTick.value;
  return buildReceiptPaperSvg(receiptModel.value, { theme: receiptTheme.value });
});
const machineSvg = computed(() => {
  void playNonce.value;
  return buildReceiptMachineSvg({ animate: true, theme: receiptTheme.value });
});

const overlayStyle = computed(() => {
  const width = `min(${RECEIPT_TOP_PRINTER.width}px, calc(100vw - 16px))`;
  return {
    "--ar-col-w": width,
    "--ar-printer-offset": `calc(${width} * ${(RECEIPT_TOP_PRINTER.slotTop - 8) / RECEIPT_TOP_PRINTER.width})`,
    "--ar-paper-w": `calc(${width} * ${RECEIPT_TOP_PRINTER.sheetWidth / RECEIPT_TOP_PRINTER.width})`,
    // 整张纸初始藏在机身后面，底边（含纸面投影）刚好停在机身下沿；随后整张向下滑出
    "--ar-paper-slide-offset": `calc(${width} * ${38 / RECEIPT_TOP_PRINTER.width})`,
  };
});

// ==================== 出票层浮动滚动条（不占宽度，滚动时显示） ====================
const SCROLL_EDGE_GAP = 8;
const SCROLL_MIN_THUMB = 36;
const SCROLL_IDLE_MS = 900;
const scrollCanScroll = ref(false);
const scrollActive = ref(false);
const scrollDragging = ref(false);
const scrollThumbTop = ref(SCROLL_EDGE_GAP);
const scrollThumbHeight = ref(SCROLL_MIN_THUMB);
const scrollMetrics = { scrollRange: 0, trackRange: 0 };
let scrollHideTimer = 0;
let scrollRaf = 0;
let scrollHovering = false;
let scrollDragStartY = 0;
let scrollDragStartTop = 0;

const clampNumber = (value, min, max) => Math.min(max, Math.max(min, value));
const clearScrollHideTimer = () => {
  if (!scrollHideTimer) return;
  clearTimeout(scrollHideTimer);
  scrollHideTimer = 0;
};
const scheduleScrollHide = () => {
  clearScrollHideTimer();
  if (!scrollCanScroll.value || scrollDragging.value || scrollHovering) return;
  scrollHideTimer = setTimeout(() => {
    scrollHideTimer = 0;
    if (!scrollDragging.value && !scrollHovering) scrollActive.value = false;
  }, SCROLL_IDLE_MS);
};
const paintReceiptScroll = () => {
  const el = scrollRef.value;
  if (!el || scrollMetrics.trackRange <= 0) return;
  const progress = scrollMetrics.scrollRange > 0 ? el.scrollTop / scrollMetrics.scrollRange : 0;
  scrollThumbTop.value = SCROLL_EDGE_GAP + Math.round(scrollMetrics.trackRange * clampNumber(progress, 0, 1));
};
const measureReceiptScroll = () => {
  const el = scrollRef.value;
  if (!el || !presenting.value) {
    scrollCanScroll.value = false;
    scrollActive.value = false;
    return;
  }
  const scrollHeight = el.scrollHeight;
  const clientHeight = el.clientHeight;
  const canScroll = scrollHeight > clientHeight + 1;
  scrollCanScroll.value = canScroll;
  if (!canScroll) {
    clearScrollHideTimer();
    scrollActive.value = false;
    scrollMetrics.scrollRange = 0;
    scrollMetrics.trackRange = 0;
    return;
  }
  const trackHeight = Math.max(0, window.innerHeight - SCROLL_EDGE_GAP * 2);
  const thumbHeight = Math.min(
    trackHeight,
    Math.max(SCROLL_MIN_THUMB, Math.round((trackHeight * clientHeight) / scrollHeight)),
  );
  scrollMetrics.scrollRange = scrollHeight - clientHeight;
  scrollMetrics.trackRange = Math.max(0, trackHeight - thumbHeight);
  scrollThumbHeight.value = thumbHeight;
  paintReceiptScroll();
};
const revealReceiptScroll = () => {
  if (!scrollCanScroll.value) return;
  scrollActive.value = true;
  scheduleScrollHide();
};
const onReceiptScroll = () => {
  clearScrollHideTimer();
  scrollActive.value = true;
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    measureReceiptScroll();
    if (scrollCanScroll.value) scheduleScrollHide();
    else scrollActive.value = false;
  });
};
const onScrollThumbPointerDown = (e) => {
  if (!scrollCanScroll.value) return;
  scrollDragging.value = true;
  scrollDragStartY = e.clientY;
  scrollDragStartTop = scrollThumbTop.value;
  e.currentTarget.setPointerCapture?.(e.pointerId);
  e.preventDefault();
  revealReceiptScroll();
};
const onScrollThumbPointerMove = (e) => {
  if (!scrollDragging.value || scrollMetrics.trackRange <= 0) return;
  const el = scrollRef.value;
  if (!el) return;
  const top = clampNumber(
    scrollDragStartTop + (e.clientY - scrollDragStartY),
    SCROLL_EDGE_GAP,
    SCROLL_EDGE_GAP + scrollMetrics.trackRange,
  );
  scrollThumbTop.value = top;
  const progress = (top - SCROLL_EDGE_GAP) / scrollMetrics.trackRange;
  el.scrollTop = progress * scrollMetrics.scrollRange;
};
const onScrollThumbPointerUp = (e) => {
  if (!scrollDragging.value) return;
  scrollDragging.value = false;
  e.currentTarget.releasePointerCapture?.(e.pointerId);
  scheduleScrollHide();
};
const onScrollThumbPointerEnter = () => {
  scrollHovering = true;
  revealReceiptScroll();
};
const onScrollThumbPointerLeave = () => {
  scrollHovering = false;
  scheduleScrollHide();
};

const PRINT_ANIM_MS = 2900;
let printTimer = null;
const stopPrintTimer = () => {
  if (printTimer) {
    clearTimeout(printTimer);
    printTimer = null;
  }
};
const startPrintSequence = () => {
  printed.value = false;
  stopPrintTimer();
  printTimer = setTimeout(() => {
    printTimer = null;
    printed.value = true;
  }, PRINT_ANIM_MS);
};

const replay = () => {
  nowTick.value = Date.now();
  playNonce.value += 1;
  startPrintSequence();
  nextTick(() => {
    if (scrollRef.value) scrollRef.value.scrollTop = 0;
    measureReceiptScroll();
  });
};

const closeOverlay = () => {
  stopPrintTimer();
  presenting.value = false;
};

const onOverlayKeydown = (e) => {
  if (e.key === "Escape" && presenting.value) {
    e.preventDefault();
    closeOverlay();
  }
};

// ==================== 导出 ====================
const rangeFileTag = () => {
  const keys = rangeKeys.value || [todayKey(), todayKey()];
  return keys[0] === keys[1] ? keys[0] : `${keys[0]}_${keys[1]}`;
};

const downloadBlob = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 8000);
};

// 优先走 preload 原生保存对话框（uTools / 桌面 sidecar 都会弹出系统保存位置选择）；
// 浏览器预览等没有该服务的环境再回退到 a[download]。
const saveReceiptFile = async (format, filename, data) => {
  const svc = window.services;
  if (svc && typeof svc.exportAutoRouteReceipt === "function") {
    const res = await svc.exportAutoRouteReceipt({ format, filename, data });
    if (res && res.canceled) return { canceled: true };
    if (!res || !res.ok) {
      throw new Error((res && res.error) || t("commonApp.autoRoute.receiptRenderFailed"));
    }
    return { ok: true, path: res.path || "" };
  }
  if (format === "png") {
    const base64 = String(data || "").replace(/^data:image\/png;base64,/i, "");
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    downloadBlob(new Blob([bytes], { type: "image/png" }), filename);
  } else {
    downloadBlob(new Blob([String(data || "")], { type: "image/svg+xml;charset=utf-8" }), filename);
  }
  return { ok: true };
};

// 导出只有小票纸面：不包含打印机、木桌与彩纸，透明背景
const svgToPngDataUrl = async (svg, width, height, scale) => {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error(t("commonApp.autoRoute.receiptRenderFailed")));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
};

const exportSvg = async () => {
  if (exportBusy.value) return;
  exportBusy.value = "svg";
  try {
    const built = buildReceiptPaperSvg(receiptModel.value, { theme: receiptTheme.value });
    const res = await saveReceiptFile("svg", `AgentDeck-token-receipt-${rangeFileTag()}.svg`, built.svg);
    if (res && res.canceled) return;
    MessagePlugin.success(t("commonApp.autoRoute.receiptExported"));
  } catch (e) {
    MessagePlugin.error(t("commonApp.autoRoute.receiptExportFailed", { message: (e && e.message) || String(e) }));
  } finally {
    exportBusy.value = "";
  }
};

const exportPng = async () => {
  if (exportBusy.value) return;
  exportBusy.value = "png";
  try {
    const built = buildReceiptPaperSvg(receiptModel.value, { theme: receiptTheme.value });
    const dataUrl = await svgToPngDataUrl(built.svg, built.width, built.height, 2);
    const res = await saveReceiptFile("png", `AgentDeck-token-receipt-${rangeFileTag()}.png`, dataUrl);
    if (res && res.canceled) return;
    MessagePlugin.success(t("commonApp.autoRoute.receiptExported"));
  } catch (e) {
    MessagePlugin.error(t("commonApp.autoRoute.receiptExportFailed", { message: (e && e.message) || String(e) }));
  } finally {
    exportBusy.value = "";
  }
};

// ==================== 生成小票（关闭设置窗 → 全屏出票） ====================
const generateReceipt = async () => {
  if (generating.value) return;
  generating.value = true;
  try {
    await loadDetail();
    loadPriceContext();
    try {
      loadModelCatalog();
    } catch (e) {
      /* 拿不到本地目录时只列 token、不显示金额 */
    }
    if (loadError.value) return;
    if (!rangeKeys.value) {
      dateRange.value = presetRange(rangePreset.value) || [todayKey(), todayKey()];
    }
    syncModelSelection();
    // 先把当前区间要用的 Agent / 模型图标实时栅格化成黑白像素网格
    await prepareReceiptIcons({
      agentIds: [...new Set(groupedRaw.value.map((g) => groupAgentId(g.key)).filter(Boolean))],
      modelKeys: [...new Set(rawModels.value.map((m) => m.modelKey))],
    });
    if (currency.value === "CNY") {
      await ensureRate(false);
      const rate = Number(cachedRate.value && cachedRate.value.rate);
      if (!(rate > 0)) {
        if (!rateError.value) {
          rateError.value = t("commonApp.autoRoute.receiptRateFailed", { message: "Unavailable" });
        }
        return;
      }
    }
    nowTick.value = Date.now();
    playNonce.value += 1;
    presenting.value = true;
    dialogVisible.value = false;
    startPrintSequence();
    nextTick(() => {
      if (scrollRef.value) scrollRef.value.scrollTop = 0;
      measureReceiptScroll();
    });
  } catch (e) {
    loadError.value = t("commonApp.autoRoute.receiptLoadFailed", { message: (e && e.message) || String(e) });
  } finally {
    generating.value = false;
  }
};

// ==================== 生命周期 ====================
let prevBodyOverflow = "";

watch(presenting, (open) => {
  if (typeof document === "undefined") return;
  if (open) {
    prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onOverlayKeydown);
    window.addEventListener("resize", measureReceiptScroll);
    nextTick(() => {
      if (scrollRef.value) scrollRef.value.scrollTop = 0;
      measureReceiptScroll();
    });
  } else {
    stopPrintTimer();
    clearScrollHideTimer();
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    scrollCanScroll.value = false;
    scrollActive.value = false;
    scrollDragging.value = false;
    document.body.style.overflow = prevBodyOverflow || "";
    window.removeEventListener("keydown", onOverlayKeydown);
    window.removeEventListener("resize", measureReceiptScroll);
  }
});

watch(
  () => props.visible,
  (visible) => {
    if (!visible) return;
    loadDetail();
    loadPriceContext();
    try {
      loadModelCatalog();
    } catch (e) {
      /* ignore */
    }
    if (!Array.isArray(dateRange.value) || dateRange.value.length !== 2) {
      dateRange.value = presetRange(rangePreset.value) || [todayKey(), todayKey()];
    } else if (rangePreset.value !== "custom") {
      const current = presetRange(rangePreset.value);
      if (current) dateRange.value = current;
    }
    resetModelSelection();
    if (currency.value === "CNY") ensureRate(false);
  },
);

watch(rangeKeys, () => {
  nowTick.value = Date.now();
});

onMounted(() => {
  loadPriceContext();
  try {
    loadModelCatalog();
  } catch (e) {
    /* ignore */
  }
  if (currency.value === "CNY") ensureRate(false);
});

onUnmounted(() => {
  stopPrintTimer();
  clearScrollHideTimer();
  if (scrollRaf) {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
  }
  window.removeEventListener("keydown", onOverlayKeydown);
  window.removeEventListener("resize", measureReceiptScroll);
  if (typeof document !== "undefined") document.body.style.overflow = prevBodyOverflow || "";
});

const sinceHint = computed(() => detail.value.since || "");
</script>

<template>
  <Dialog
    v-model:visible="dialogVisible"
    :header="t('commonApp.autoRoute.receiptTitle')"
    width="720px"
    dialog-class-name="ar-receipt-dialog"
  >
    <div class="ar-receipt-setup">
      <div class="ar-receipt-range-row">
        <RadioGroup v-model="rangePreset" variant="default-filled" size="small" @change="onPresetChange">
          <RadioButton v-for="opt in quickRangeOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</RadioButton>
        </RadioGroup>
        <DateRangePicker
          v-model="dateRange"
          mode="date"
          value-type="YYYY-MM-DD"
          allow-input
          :clearable="false"
          size="small"
          :enable-time-picker="false"
          class="ar-receipt-picker"
          :placeholder="t('commonApp.autoRoute.receiptRangePlaceholder')"
          @change="onRangePickerChange"
        />
      </div>
      <div v-if="sinceHint || (!loadError && !receiptData.hasRangeModels) || (!loadError && receiptData.noneSelected)" class="ar-receipt-hint-row">
        <span v-if="!loadError && !receiptData.hasRangeModels">{{ t("commonApp.autoRoute.receiptEmptyHint") }}</span>
        <span v-else-if="!loadError && receiptData.noneSelected">{{ t("commonApp.autoRoute.receiptNoneSelected") }}</span>
        <span v-if="sinceHint" class="ar-receipt-since">{{ t("commonApp.autoRoute.statSince", { date: sinceHint }) }}</span>
      </div>

      <div class="ar-receipt-inline-row">
        <span class="ar-receipt-field-label">{{ t("commonApp.autoRoute.receiptCurrencyLabel") }}</span>
        <RadioGroup v-model="currency" variant="default-filled" size="small">
          <RadioButton value="USD">{{ t("commonApp.autoRoute.receiptCurrencyUsd") }}</RadioButton>
          <RadioButton value="CNY">{{ t("commonApp.autoRoute.receiptCurrencyCny") }}</RadioButton>
        </RadioGroup>
        <div v-if="currency === 'CNY'" class="ar-receipt-rate-inline">
          <span v-if="rateLoading">{{ t("commonApp.autoRoute.receiptRateLoading") }}</span>
          <template v-else-if="rateText">
            <span>{{ t("commonApp.autoRoute.receiptRateInfo", { rate: rateText, date: rateDateText }) }}</span>
            <span v-if="rateError" class="ar-receipt-rate-warn">{{ rateError }}</span>
          </template>
          <span v-else-if="rateError" class="ar-receipt-rate-warn">{{ rateError }}</span>
        </div>
        <div v-else class="ar-receipt-rate-inline">
          <span>{{ t("commonApp.autoRoute.receiptCurrencyUsdHint") }}</span>
        </div>
      </div>

      <div class="ar-receipt-inline-row">
        <span class="ar-receipt-field-label">{{ t("commonApp.autoRoute.receiptSubtitleLabel") }}</span>
        <Input
          v-model="subtitleModel"
          size="small"
          :maxlength="SUBTITLE_MAX_CHARS"
          class="ar-receipt-subtitle-input"
          :placeholder="t('commonApp.autoRoute.receiptSubtitle')"
        />
        <span class="ar-receipt-subtitle-count">{{ subtitleCount }}/{{ SUBTITLE_MAX_CHARS }}</span>
      </div>

      <div class="ar-receipt-inline-row">
        <Checkbox v-model="groupByAgent" class="ar-receipt-group-check">
          {{ t("commonApp.autoRoute.receiptGroupByAgent") }}
        </Checkbox>
      </div>

      <div class="ar-receipt-models">
        <div class="ar-receipt-models-head">
          <span class="ar-receipt-field-label">{{ t("commonApp.autoRoute.receiptModelsLabel") }}</span>
          <span class="ar-receipt-models-count">
            {{ t("commonApp.autoRoute.receiptModelsSelected", { selected: selectedModelKeys.length, total: rawModels.length }) }}
          </span>
          <div class="ar-receipt-models-actions">
            <Button size="small" variant="text" :disabled="!rawModels.length" @click="selectAllModels">
              {{ t("commonApp.autoRoute.receiptSelectAll") }}
            </Button>
            <Button size="small" variant="text" :disabled="!rawModels.length" @click="selectNoModels">
              {{ t("commonApp.autoRoute.receiptSelectNone") }}
            </Button>
          </div>
        </div>
        <div class="ar-receipt-model-grid ar-receipt-model-grid-head">
          <span>{{ t("commonApp.autoRoute.receiptItem") }}</span>
          <span v-for="field in priceFields" :key="field.key">{{ field.label }}</span>
          <span></span>
        </div>
        <div class="ar-receipt-model-list-wrap" @wheel="onModelListWheel">
          <CheckboxGroup v-model="selectedModelKeys" class="ar-receipt-model-list">
            <div v-for="m in modelRows" :key="m.uiKey" class="ar-receipt-model-grid ar-receipt-model-row">
              <Checkbox :value="m.uiKey" class="ar-receipt-model-check">
                <span class="ar-receipt-model-text" :title="m.label">{{ m.label }}</span>
              </Checkbox>
              <Input
                v-for="field in priceFields"
                :key="field.key"
                size="small"
                type="number"
                min="0"
                step="0.01"
                :model-value="m.price[field.key]"
                :placeholder="field.placeholder"
                :aria-label="`${m.label} ${field.label}`"
                :disabled="priceInputsDisabled"
                class="ar-receipt-price-input"
                @update:model-value="(val) => setPriceField(m.uiKey, field.key, val)"
              />
              <button
                v-if="m.overridden"
                type="button"
                class="ar-receipt-price-reset"
                :title="t('commonApp.autoRoute.receiptPriceReset')"
                :aria-label="t('commonApp.autoRoute.receiptPriceReset')"
                @click="resetModelPrice(m.uiKey)"
              >
                ↺
              </button>
              <span v-else></span>
            </div>
          </CheckboxGroup>
        </div>
        <div v-if="rawModels.length" class="ar-receipt-price-note">
          {{ t("commonApp.autoRoute.receiptPriceHint", { currency: currency }) }}
        </div>
      </div>

      <div v-if="loadError" class="ar-receipt-error">{{ loadError }}</div>
    </div>

    <template #footer>
      <div class="ar-receipt-setup-footer">
        <Button variant="outline" @click="dialogVisible = false">{{ t("commonApp.autoRoute.receiptCancel") }}</Button>
        <Button theme="primary" :loading="generating" @click="generateReceipt">
          {{ t("commonApp.autoRoute.receiptGenerate") }}
        </Button>
      </div>
    </template>
  </Dialog>

  <Teleport to="body">
    <div v-if="presenting" class="ar-receipt-overlay" :style="overlayStyle" role="dialog" aria-modal="true">
      <div ref="scrollRef" class="ar-receipt-scroll" @scroll.passive="onReceiptScroll">
        <div :key="playNonce" :class="['ar-receipt-column', { 'is-printed': printed }]">
          <div class="ar-receipt-paper-reveal">
            <div class="ar-receipt-paper-art" v-html="paperSvg.svg"></div>
          </div>
        </div>
      </div>

      <div :key="'m' + playNonce" :class="['ar-receipt-printer', { 'is-printed': printed }]" v-html="machineSvg.svg"></div>

      <div
        v-show="scrollCanScroll"
        class="ar-receipt-scrollbar"
        :class="{ 'is-active': scrollActive }"
        aria-hidden="true"
      >
        <div
          class="ar-receipt-scrollbar__thumb"
          :class="{ 'is-dragging': scrollDragging }"
          :style="{ top: `${scrollThumbTop}px`, height: `${scrollThumbHeight}px` }"
          @pointerdown="onScrollThumbPointerDown"
          @pointermove="onScrollThumbPointerMove"
          @pointerup="onScrollThumbPointerUp"
          @pointercancel="onScrollThumbPointerUp"
          @pointerenter="onScrollThumbPointerEnter"
          @pointerleave="onScrollThumbPointerLeave"
        />
      </div>

      <div class="ar-receipt-fab">
        <Select
          v-model="receiptTheme"
          size="small"
          class="ar-receipt-theme-select"
          :options="receiptThemeOptions"
          :popup-props="{ zIndex: 13000, attach: 'body' }"
          :aria-label="t('commonApp.autoRoute.receiptThemeLabel')"
        />
        <Button size="small" variant="text" class="ar-receipt-fab-text" @click="replay">
          <template #icon><ReplayIcon /></template>
          {{ t("commonApp.autoRoute.receiptReplay") }}
        </Button>
        <Button size="small" variant="outline" :loading="exportBusy === 'svg'" :disabled="!!exportBusy" @click="exportSvg">
          {{ t("commonApp.autoRoute.receiptExportSvg") }}
        </Button>
        <Button size="small" theme="primary" :loading="exportBusy === 'png'" :disabled="!!exportBusy" @click="exportPng">
          <template #icon><DownloadIcon /></template>
          {{ t("commonApp.autoRoute.receiptExportPng") }}
        </Button>
        <Button size="small" variant="outline" @click="closeOverlay">
          <template #icon><CloseIcon /></template>
          {{ t("commonApp.autoRoute.receiptClose") }}
        </Button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
:global(.ar-receipt-dialog.t-dialog--default) {
  max-width: calc(100vw - 32px);
}
:global(.ar-receipt-dialog .t-dialog__body) {
  padding-top: 8px;
}

.ar-receipt-setup {
  display: flex;
  flex-direction: column;
  gap: 10px;
  color: var(--td-text-color-primary);
}
.ar-receipt-range-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ar-receipt-picker {
  width: 224px;
  margin-left: auto;
}
.ar-receipt-hint-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
  line-height: 1.4;
  color: var(--td-text-color-placeholder);
}
.ar-receipt-since {
  margin-left: auto;
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}
.ar-receipt-field-label {
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 600;
  color: var(--td-text-color-secondary);
}
.ar-receipt-inline-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 24px;
}
.ar-receipt-rate-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  font-size: 12px;
  line-height: 1.4;
  color: var(--td-text-color-placeholder);
}
.ar-receipt-rate-warn {
  color: var(--td-warning-color-7);
}
:root[theme-mode="dark"] .ar-receipt-rate-warn {
  color: var(--td-warning-color-5);
}
.ar-receipt-subtitle-input {
  width: 240px;
}
:deep(.ar-receipt-subtitle-input .t-input) {
  height: 24px;
  min-height: 24px;
  padding: 0 8px;
}
:deep(.ar-receipt-subtitle-input .t-input__inner) {
  font-size: 12px;
  height: 22px;
  line-height: 22px;
}
.ar-receipt-subtitle-count {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}
.ar-receipt-group-check {
  margin: 0;
}
.ar-receipt-models {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  border-radius: var(--td-radius-default);
  border: 1px solid var(--td-component-stroke);
  background: var(--td-bg-color-container);
}
.ar-receipt-models-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 24px;
}
.ar-receipt-models-count {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}
.ar-receipt-models-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}
.ar-receipt-models-actions :deep(.t-button) {
  padding: 0 6px;
  height: 24px;
  min-height: 24px;
  font-size: 12px;
}
.ar-receipt-model-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) repeat(4, 72px) 20px;
  align-items: center;
  gap: 6px;
}
.ar-receipt-model-grid-head {
  padding: 0 6px 2px;
  font-size: 11px;
  color: var(--td-text-color-placeholder);
}
.ar-receipt-model-grid-head > span:not(:first-child) {
  text-align: right;
}
.ar-receipt-model-list-wrap {
  max-height: 216px;
  overflow-y: auto;
  overflow-x: hidden;
  border-radius: var(--td-radius-default);
  border: 1px solid var(--td-component-stroke);
  background: var(--td-bg-color-container);
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  scrollbar-width: thin;
}
.ar-receipt-model-list {
  display: block;
  width: 100%;
  padding: 0;
  margin: 0;
  gap: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.ar-receipt-model-row {
  flex: 0 0 auto;
  padding: 4px 6px;
  border-bottom: 1px solid var(--td-component-stroke);
}
.ar-receipt-model-row:last-child {
  border-bottom: none;
}
.ar-receipt-model-row:hover {
  background: var(--td-bg-color-container-hover);
}
.ar-receipt-model-check {
  min-width: 0;
  margin: 0;
}
:deep(.ar-receipt-model-check .t-checkbox__label) {
  min-width: 0;
  padding-left: 6px;
}
.ar-receipt-model-text {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  line-height: 22px;
}
:deep(.ar-receipt-price-input .t-input) {
  padding: 0 6px;
  height: 24px;
  min-height: 24px;
}
:deep(.ar-receipt-price-input .t-input__inner) {
  padding: 0;
  height: 22px;
  line-height: 22px;
  font-size: 12px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
:deep(.ar-receipt-price-input input[type="number"]) {
  -moz-appearance: textfield;
  appearance: textfield;
}
:deep(.ar-receipt-price-input input[type="number"]::-webkit-outer-spin-button),
:deep(.ar-receipt-price-input input[type="number"]::-webkit-inner-spin-button) {
  -webkit-appearance: none;
  margin: 0;
}
.ar-receipt-price-reset {
  width: 20px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--td-text-color-placeholder);
  font-size: 13px;
  line-height: 22px;
  cursor: pointer;
}
.ar-receipt-price-reset:hover {
  color: var(--td-text-color-primary);
  background: var(--td-bg-color-container-hover);
}
.ar-receipt-price-note {
  font-size: 11px;
  line-height: 1.4;
  color: var(--td-text-color-placeholder);
}
.ar-receipt-error {
  padding: 8px 10px;
  border-radius: var(--td-radius-default);
  background: var(--td-error-color-1);
  color: var(--td-error-color-7);
  font-size: 12px;
}
:root[theme-mode="dark"] .ar-receipt-error {
  background: var(--td-error-color-2);
  color: var(--td-error-color-5);
}
.ar-receipt-setup-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* ==================== 全屏出票层 ==================== */
.ar-receipt-overlay {
  position: fixed;
  inset: 0;
  z-index: 12000;
  background: rgba(12, 12, 18, 0.34);
  -webkit-backdrop-filter: blur(18px) saturate(115%);
  backdrop-filter: blur(18px) saturate(115%);
  color: #f4efe2;
}
:root[theme-mode="dark"] .ar-receipt-overlay {
  background: rgba(0, 0, 0, 0.46);
}

.ar-receipt-scroll {
  position: relative;
  z-index: 1;
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  scrollbar-width: none;
  -ms-overflow-style: none;
}
.ar-receipt-scroll::-webkit-scrollbar {
  display: none;
  width: 0;
  height: 0;
}
.ar-receipt-scrollbar {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: 10px;
  z-index: 7;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.25s ease;
}
.ar-receipt-scrollbar.is-active {
  opacity: 1;
}
.ar-receipt-scrollbar__thumb {
  position: absolute;
  right: 3px;
  width: 6px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.3);
  pointer-events: none;
  transition: width 0.15s ease, right 0.15s ease, background-color 0.15s ease;
}
.ar-receipt-scrollbar.is-active .ar-receipt-scrollbar__thumb {
  pointer-events: auto;
}
.ar-receipt-scrollbar__thumb:hover,
.ar-receipt-scrollbar__thumb.is-dragging {
  right: 2px;
  width: 8px;
  background: rgba(255, 255, 255, 0.5);
}
.ar-receipt-column {
  width: var(--ar-col-w);
  margin: 0 auto;
  box-sizing: border-box;
  padding-top: var(--ar-printer-offset);
  padding-bottom: 104px;
  transition: padding-top 0.45s ease;
}
.ar-receipt-column.is-printed {
  padding-top: 12px;
}
.ar-receipt-paper-reveal {
  width: var(--ar-paper-w);
  margin: 0 auto;
  animation: ar-receipt-feed 2.2s steps(52, end) both;
  will-change: transform;
}
.ar-receipt-paper-art {
  line-height: 0;
}
.ar-receipt-paper-art :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
}
@keyframes ar-receipt-feed {
  from {
    transform: translateY(calc(-100% + var(--ar-paper-slide-offset)));
  }
  to {
    transform: translateY(0);
  }
}

.ar-receipt-printer {
  position: fixed;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  width: var(--ar-col-w);
  z-index: 6;
  pointer-events: none;
  line-height: 0;
  transition: opacity 0.45s ease, transform 0.45s ease;
}
.ar-receipt-printer.is-printed {
  opacity: 0;
  transform: translateX(-50%) translateY(-18px);
}
.ar-receipt-printer :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
}

.ar-receipt-fab {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 8;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  max-width: calc(100vw - 32px);
  padding: 8px;
  border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(22, 24, 30, 0.55);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
}
.ar-receipt-theme-select {
  width: 112px;
}
.ar-receipt-fab-text {
  color: #f4efe2;
}
.ar-receipt-fab-text:hover {
  color: #fff;
  background: rgba(255, 255, 255, 0.1);
}

@media (max-width: 640px) {
  .ar-receipt-fab {
    right: 12px;
    bottom: 12px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ar-receipt-paper-reveal {
    animation: none;
  }
  .ar-receipt-printer,
  .ar-receipt-column {
    transition: none;
  }
}
</style>
