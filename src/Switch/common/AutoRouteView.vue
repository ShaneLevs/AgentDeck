<script setup>
import { ref, computed, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { MessagePlugin, Button, Switch, Tag, Tooltip, Dialog, CheckboxGroup, Checkbox, Input, RadioGroup, RadioButton, Select, Alert } from "tdesign-vue-next";
import { CopyIcon, SendIcon, AddIcon, DeleteIcon, ChevronDownIcon, DragMoveIcon, InfoCircleIcon, RefreshIcon, PrintIcon } from "tdesign-icons-vue-next";
import { useAutoRouteStatus } from "../../composables/useAutoRouteStatus";
import { useAgentVisibility } from "../../composables/useAgentVisibility";
import { usePageRefresh } from "../../composables/usePageRefresh";
import { useUnitFormat } from "../../composables/useUnitFormat";
import { agentLabel, AGENT_META } from "../../composables/agentMeta";
import { modelBrandFor, modelBrandFromName } from "../../utils/modelBrands";
import { formatDuration } from "../../utils/duration";
import ModelCascader from "../../components/ModelCascader.vue";
import BrandMark from "../../components/BrandMark.vue";
import AgentIcon from "../../components/AgentIcon.vue";
import AutoRouteStatsDialog from "./components/AutoRouteStatsDialog.vue";
import TokenReceiptDialog from "../../components/TokenReceiptDialog.vue";
import { buildGatewayReceiptData } from "../../utils/receiptData";
import SpecularButton from "../../components/SpecularButton.vue";
import "./styles/AutoRouteView.css";

const { t } = useI18n();
const { formatStat } = useUnitFormat();

// 网关下发的 Agent 持续接管：只读托管记录（不读 agent 文件），
// 真正的指纹校验只在对应 agent 页 / 下发时发生，避免这里每次轮询读 15 个配置文件
// 自动网关：本地模型网关 — 勾选主数据模型，经本地 HTTP 服务暴露给本机任意 agent（跨协议自动转换）
// 开启状态同步到共享 ref，驱动 index.vue「网关」tab 按钮的绿点标识
const { autoRouteEnabled, refreshAutoRouteEnabled } = useAutoRouteStatus();
// 下发目标的顺序与显隐都跟随设置里的 Agent 管理（与切换器 / 侧栏一致）
const { visibleAgentOptions } = useAgentVisibility();
const AGENT_DISPATCH_OPTIONS = visibleAgentOptions;

const loading = ref(false);
const config = ref({ enabled: false, port: 17877, key: "", selection: [], mode: "direct", mappings: [], rewriteModel: true });
const status = ref({ running: false, port: 17877, baseUrl: "", logs: [], stats: null, history: null });
const providers = ref([]);
const selectionKeys = ref([]);
const portDraft = ref(17877); // 端口输入框草稿值，失焦/回车时校验并保存
const endpointsExpanded = ref(false); // 「支持的接口」默认收起，点标题展开
const takeoverExpanded = ref(false); // 「已接管的 Agent」默认折叠，折叠栏显示同步进度；有失败项时点标题展开看明细
const now = ref(Date.now()); // 轮询时间戳，用于「进行中」行的实时耗时
const takeoverInfo = ref({ enabled: false, apps: {}, syncRetryPending: false });
const lastSyncAt = ref(0);
const lastSyncResult = ref(null);

const refreshTakeover = () => {
  try {
    const hadFailed = Object.values(takeoverInfo.value.apps || {}).some((r) => r.state === 'error');
    const res = window.services.getAutoRouteTakeover();
    takeoverInfo.value = res || { enabled: false, apps: {}, syncRetryPending: false };
    const times = Object.values(takeoverInfo.value.apps || {}).map((r) => Number(r.at) || 0);
    lastSyncAt.value = times.length ? Math.max(...times) : 0;
    // 自动重试（或手动重试）把最后一项失败转好后，旧的失败提示不再成立，改成当前全量成功口径
    //（直接数清单而不引用下方 takeoverRows，避免函数定义在 computed 之前时的初始化顺序问题）
    const appsNow = Object.values(takeoverInfo.value.apps || {});
    const okNow = appsNow.filter((r) => r.state !== 'error').length;
    if (hadFailed && appsNow.length && okNow === appsNow.length) {
      lastSyncResult.value = { count: okNow, failed: 0, at: Date.now() };
    }
  } catch (e) {
    /* 读失败保持上一次展示 */
  }
};

const takeoverRows = computed(() =>
  Object.entries(takeoverInfo.value.apps || {})
    .map(([app, record]) => ({
      app,
      label: agentLabel(app),
      state: record.state === 'error' ? 'error' : 'ok',
      error: record.error || '',
      models: Number(record.models) || 0,
      at: Number(record.at) || 0,
    }))
    // 按设置里的 Agent 顺序排，未收录的排在末尾
    .sort((a, b) => {
      const order = AGENT_DISPATCH_OPTIONS.value.map((o) => o.value);
      const ia = order.indexOf(a.app);
      const ib = order.indexOf(b.app);
      return (ia < 0 ? Number.MAX_SAFE_INTEGER : ia) - (ib < 0 ? Number.MAX_SAFE_INTEGER : ib);
    })
);
const managedCount = computed(() => takeoverRows.value.filter((r) => r.state === 'ok').length);
const failedCount = computed(() => takeoverRows.value.filter((r) => r.state === 'error').length);
// 自动同步失败后 preload 已排延时自动重试（有界退避）；折叠栏据此提示「自动重试中」
const syncRetryPending = computed(() => !!takeoverInfo.value.syncRetryPending);

// 网关配置写入 + 自动同步结果统计：写配置立即落库，agent 重建由 preload 合并 250ms 后统一执行。
// 页面不驱动重建，只在合并窗口结束后比对托管记录的 at：变化的 app 就是这一轮被重建的，
// 所以连续按键只计一次，提示文案与真实重建次数一致。
const AUTO_ROUTE_SYNC_SETTLE_MS = 400;
let syncSettleTimer = null;
let syncBaseline = null;

const takeSyncBaseline = () => {
  const snapshot = {};
  for (const [app, record] of Object.entries(takeoverInfo.value.apps || {})) {
    snapshot[app] = { at: Number(record.at) || 0, state: record.state };
  }
  return snapshot;
};

const settleSyncResult = () => {
  syncSettleTimer = null;
  const baseline = syncBaseline;
  syncBaseline = null;
  refreshTakeover();
  if (!baseline) return;
  let synced = 0;
  let failed = 0;
  for (const [app, record] of Object.entries(takeoverInfo.value.apps || {})) {
    const prev = baseline[app];
    if (!prev || prev.state !== 'ok') continue;
    if (record.state === 'error') failed += 1;
    else if ((Number(record.at) || 0) > prev.at) synced += 1;
  }
  if (synced || failed) lastSyncResult.value = { count: synced, failed, at: Date.now() };
};

// 手动下发 / 离开页面时丢弃这次的统计：下发有自己的结果提示，也不必再等一轮
const cancelPendingSync = () => {
  if (syncSettleTimer) {
    clearTimeout(syncSettleTimer);
    syncSettleTimer = null;
  }
  syncBaseline = null;
};

const writeGatewayConfig = (patch) => {
  // 写配置立即落库并返回写后的完整配置；连续按键只会在停下后统计一次
  if (!syncBaseline) syncBaseline = takeSyncBaseline();
  const saved = window.services.writeAutoRouteConfig(patch);
  if (syncSettleTimer) clearTimeout(syncSettleTimer);
  syncSettleTimer = setTimeout(settleSyncResult, AUTO_ROUTE_SYNC_SETTLE_MS);
  return saved;
};

const refreshTakeoverRow = async (app) => {
  try {
    const results = await window.services.dispatchAutoRoute([{ app }]);
    const ok = results.filter((r) => r.ok).length;
    const fail = results.find((r) => !r.ok);
    refreshTakeover();
    const label = agentLabel(app);
    if (!fail) MessagePlugin.success(t('commonApp.autoRoute.takeoverRetryOk', { label, count: ok }));
    else MessagePlugin.warning(t('commonApp.autoRoute.takeoverRetryFailed', { label, error: fail.message }));
  } catch (e) {
    MessagePlugin.error(t('commonApp.autoRoute.takeoverRetryFailed', { label: agentLabel(app), error: e.message }));
  }
};

const releaseTakeover = (app) => {
  try {
    window.services.releaseAutoRouteTakeover(app);
    refreshTakeover();
    MessagePlugin.success(t('commonApp.autoRoute.takeoverReleased', { label: agentLabel(app) }));
  } catch (e) {
    MessagePlugin.error(e.message);
  }
};

// 「最近同步」用本地时间展示；记录缺失时显示占位符
const formatSyncTime = (ts) => {
  if (!Number(ts)) return t('commonApp.autoRoute.takeoverTimeUnknown');
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};


const isMappingMode = computed(() => config.value.mode === "mapping");
const mappingRows = computed(() => config.value.mappings || []);
// 一个映射名最多关联 5 个模型；旧配置读入时由 preload 迁移成 models 数组
const MAX_MODELS_PER_MAPPING = 5;
const MAPPING_STRATEGIES = ["failover", "random", "round-robin"];
const DEFAULT_MAPPING_STRATEGY = "failover";
const mappingTargets = (m) => (Array.isArray(m.models) && m.models.length ? m.models : [{ provider: "", modelId: "" }]);
const mappingStrategy = (m) => (MAPPING_STRATEGIES.includes(m.strategy) ? m.strategy : DEFAULT_MAPPING_STRATEGY);
const strategyOptions = computed(() => [
  { label: t('commonApp.autoRoute.strategyFailover'), value: "failover" },
  { label: t('commonApp.autoRoute.strategyRandom'), value: "random" },
  { label: t('commonApp.autoRoute.strategyRoundRobin'), value: "round-robin" },
]);
// 只有映射名 + 至少一个有效目标都填好的行才算可用（预置行未选目标时不计入模型数）
const readyMappings = computed(() =>
  mappingRows.value.filter((m) => m.alias && mappingTargets(m).some((target) => target.provider && target.modelId)).length
);
// 引用已失效的网关模型：供应商或模型在通用配置里被删除 / 改名前的旧引用。
// 网关会按名字找不到目标并返回 404，但配置本身还留着，这里列出来让用户知道要重选。
// 只检查当前模式的引用——另一种模式的钩选切换到那里时才提示，避免现在报一堆无关项。
const invalidRefs = computed(() => {
  // 供应商列表还没读出来时不判定：否则首帧会把所有引用都当成失效
  if (!providers.value.length) return [];
  const alive = (providerName, modelId) => {
    const provider = providers.value.find((p) => p.name === providerName);
    return !!provider && (provider.models || []).some((m) => m.id === modelId);
  };
  const refs = [];
  const push = (providerName, modelId) => {
    if (!providerName || !modelId || alive(providerName, modelId)) return;
    refs.push(`${providerName} / ${modelId}`);
  };
  if (isMappingMode.value) {
    for (const mapping of mappingRows.value) {
      for (const target of mappingTargets(mapping)) push(target.provider, target.modelId);
    }
  } else {
    for (const sel of config.value.selection || []) push(sel.provider, sel.modelId);
  }
  return [...new Set(refs)];
});
// 没有任何一行配置第二个模型时沿用原来的紧凑单模型界面，不显示策略与多模型提示
const hasMultiModelMappings = computed(() => mappingRows.value.some((m) => mappingTargets(m).length > 1));
// 「当前在用」标记：failover（默认策略）有稳定事实，读取网关进程记住的自动切换 / 手动切换结果；
// 没有记住时按第 1 个算。random / round-robin 每次请求都换，不标。
const failoverActive = computed(() => {
  const map = new Map();
  const list = (status.value && status.value.mappingActive) || [];
  for (const item of list) {
    if (item && item.alias && item.provider && item.modelId) map.set(item.alias, `${item.provider}::${item.modelId}`);
  }
  return map;
});
// 返回该映射行当前在用模型在 targets 中的下标；无标记（未运行 / 不支持标注 / 目标未选）返回 -1。
// 收 targets 而不是内部再取 mappingTargets：行内拖动期间渲染的是草稿顺序，标记得跟着草稿走
const activeModelSlot = (targets, mapping) => {
  if (!status.value.running) return -1;
  if (mappingStrategy(mapping) !== "failover") return -1;
  let index = 0;
  const active = mapping.alias ? failoverActive.value.get(mapping.alias) : null;
  if (active) {
    const found = targets.findIndex((target) => target.provider && target.modelId && `${target.provider}::${target.modelId}` === active);
    // 用户刚改掉/删掉被记住的模型时不留标记，等下一次切换
    if (found < 0) return -1;
    index = found;
  }
  const target = targets[index];
  return target && target.provider && target.modelId ? index : -1;
};
// failover 且网关运行、映射名已填时，点序号可手动切换；其余情况只说明拖动排序
const canSwitchModel = (mapping) =>
  !!mapping.alias && status.value.running && mappingStrategy(mapping) === "failover";
// 模型序号悬停说明
const modelIndexHint = (targets, mapping, modelIndex) => {
  if (targets.length <= 1) return undefined;
  if (canSwitchModel(mapping)) {
    return activeModelSlot(targets, mapping) === modelIndex
      ? t('commonApp.autoRoute.modelInUseSortable')
      : t('commonApp.autoRoute.switchModelHint');
  }
  return t('commonApp.autoRoute.dragModelHint');
};
const modelCount = computed(() => (isMappingMode.value ? readyMappings.value : config.value.selection.length));
const baseUrl = computed(() => (status.value.running ? status.value.baseUrl : `http://127.0.0.1:${config.value.port}`));
// 下发弹窗说明里的模型范围随模式变化
const dispatchHint = computed(() => {
  const scope = isMappingMode.value
    ? t('commonApp.autoRoute.scopeMappings', { count: modelCount.value })
    : t('commonApp.autoRoute.scopeModels', { count: modelCount.value });
  return t('commonApp.autoRoute.dispatchHint', { baseUrl: baseUrl.value, scope });
});

const modelOptionLabel = (model) =>
  `${model.name || model.id}${model.contextWindow ? `（${formatNumber(model.contextWindow)} ctx）` : ""}`;
// 级联框选中后显示完整路径，历史日志也复用同一格式，避免把模型 ID 当成用户选择的目标名
const routeTargetLabel = (providerName, modelId) => {
  if (!providerName || !modelId) return modelId || providerName || "-";
  const provider = providers.value.find((item) => item.name === providerName);
  const model = ((provider && provider.models) || []).find((item) => item.id === modelId);
  return `${providerName} / ${model ? modelOptionLabel(model) : modelId}`;
};

// 供应商 → 模型 两级级联选项，直连多选与映射目标单选共用；
// 没有模型的供应商不出现（否则会渲染成一个可选却无模型 ID 的父节点）。
// brand 只给模型节点：供应商父节点与映射别名都不显示图标。
const routeOptions = computed(() =>
  providers.value
    .filter((p) => (p.models || []).length > 0)
    .map((p) => ({
      label: p.name,
      value: p.name,
      children: (p.models || []).map((m) => ({
        label: modelOptionLabel(m),
        value: `${p.name}::${m.id}`,
        brand: modelBrandFor(m.id),
        markName: m.name || m.id,
      })),
    }))
);

// value → 品牌：映射目标输入框里只剩 "供应商::模型ID"，用它反查所属供应商再判定。
const routeBrandOf = (value) => {
  const [, modelId] = String(value || "").split("::");
  return modelId ? modelBrandFor(modelId) : null;
};

// 模型级联的选项来自通用配置的供应商主数据，可能在其他页签里刚改过
const loadProviders = () => {
  providers.value = window.services.readCommonProviders().providers;
};

const loadAll = () => {
  try {
    config.value = window.services.readAutoRouteConfig();
    autoRouteEnabled.value = !!config.value.enabled;
    loadProviders();
    refreshStatus();
    refreshTakeover();
    // 首次进入默认看今日；用户手动切过口径后，后续刷新保留其选择
    if (!statsScopeTouched.value) {
      statsScopeTouched.value = true;
      statsScope.value = "today";
    }
    selectionKeys.value = (config.value.selection || []).map((s) => `${s.provider}::${s.modelId}`);
    portDraft.value = config.value.port;
  } catch (e) {
    MessagePlugin.error(t('commonApp.autoRoute.loadFailed', { message: e.message }));
  }
};

const refreshStatus = () => {
  status.value = window.services.getAutoRouteStatus();
  now.value = Date.now();
};

// 桌面版托盘弹窗也能改网关配置（接入模式 / 模型 / 映射）：主窗口重新获得焦点时
// 重读一次配置，避免托盘改完后这里的表单还是旧值。只读库，不重启网关。
const reloadConfig = () => {
  try {
    config.value = window.services.readAutoRouteConfig();
    autoRouteEnabled.value = !!config.value.enabled;
    loadProviders();
    selectionKeys.value = (config.value.selection || []).map((s) => `${s.provider}::${s.modelId}`);
    portDraft.value = config.value.port;
    refreshTakeover();
  } catch (e) {
    /* 读失败保持当前表单，下一次进入页面会再读 */
  }
};

// 级联选中（含父级=供应商）→ 扁平 selection；父级展开为该供应商当前全部模型
const flattenSelection = (keys) => {
  const entries = [];
  const seen = new Set();
  for (const key of keys || []) {
    const [pName, mId] = String(key).split("::");
    if (!pName) continue;
    if (mId) {
      if (!seen.has(`${pName}::${mId}`)) {
        seen.add(`${pName}::${mId}`);
        entries.push({ provider: pName, modelId: mId });
      }
    } else {
      const provider = providers.value.find((p) => p.name === pName);
      for (const m of (provider && provider.models) || []) {
        if (!seen.has(`${pName}::${m.id}`)) {
          seen.add(`${pName}::${m.id}`);
          entries.push({ provider: pName, modelId: m.id });
        }
      }
    }
  }
  return entries;
};

const saveSelection = () => {
  try {
    config.value = writeGatewayConfig({ selection: flattenSelection(selectionKeys.value) });
  } catch (e) {
    MessagePlugin.error(t('commonApp.autoRoute.saveModelsFailed', { message: e.message }));
  }
};

const onModeChange = (val) => {
  try {
    config.value = writeGatewayConfig({ mode: val });
    MessagePlugin.success(val === "mapping" ? t('commonApp.autoRoute.modeMappingOn') : t('commonApp.autoRoute.modeDirectOn'));
  } catch (e) {
    config.value.mode = val === "mapping" ? "direct" : "mapping";
    MessagePlugin.error(e.message);
  }
};

// ==================== 模型映射（mapping 模式） ====================

const MAX_MAPPINGS = 10;

// 映射名是可编辑的普通输入框，目标模型默认为空，用户自己选或删行；
// 选模型时若映射名还是空的，自动用所选模型名填充（空格转短横线，见 mappingAliasFromModel）

// 保存后保留本地行对象（不换成服务返回的新克隆）：行的 key 由对象身份决定，
// 每次写库都换一批新对象会让整张表重渲染，拖动/输入过程中输入框会被重建掉（丢焦点、丢半截输入）
const saveMappings = (mappings) => {
  try {
    const saved = writeGatewayConfig({ mappings });
    config.value = { ...saved, mappings };
  } catch (e) {
    MessagePlugin.error(t('commonApp.autoRoute.saveMappingsFailed', { message: e.message }));
    loadAll();
  }
};

const removeMapping = (index) => {
  saveMappings(mappingRows.value.filter((_, i) => i !== index));
};

// 所选模型 → 默认映射名：取模型显示名（无显示名时用模型 ID），空格转短横线；查不到模型时退回模型 ID 本身
const mappingAliasFromModel = (providerName, modelId) => {
  if (!modelId) return "";
  const provider = providers.value.find((p) => p.name === providerName);
  const model = ((provider && provider.models) || []).find((m) => m.id === modelId);
  return String((model && (model.name || model.id)) || modelId).trim().replace(/\s+/g, "-");
};

// 新增映射行：映射名与目标都留空；先选模型时若映射名仍为空，会自动填入模型名（见 onMappingTargetChange）
const addMapping = () => {
  const mappings = mappingRows.value;
  if (mappings.length >= MAX_MAPPINGS) {
    MessagePlugin.warning(t('commonApp.autoRoute.maxMappings', { max: MAX_MAPPINGS }));
    return;
  }
  saveMappings([...mappings, {
    alias: "",
    models: [{ provider: "", modelId: "" }],
    strategy: DEFAULT_MAPPING_STRATEGY,
  }]);
};

const onAliasChange = (index, val) => {
  const mappings = mappingRows.value.map((m, i) => (i === index ? { ...m, alias: String(val || "").trim() } : m));
  saveMappings(mappings);
};

const updateMapping = (index, patch) => {
  const mappings = mappingRows.value.map((m, i) => (i === index ? { ...m, ...patch(m) } : m));
  saveMappings(mappings);
};

const onMappingTargetChange = (index, modelIndex, val) => {
  const [provider = "", modelId = ""] = String(val || "").split("::");
  updateMapping(index, (m) => {
    const patch = {
      models: mappingTargets(m).map((target, i) => (i === modelIndex ? { provider, modelId } : { ...target })),
    };
    // 映射名没填时用所选模型名自动填充（空格转短横线）；已填的名字（含用户手改过的）不覆盖
    if (!String(m.alias || "").trim() && modelId) {
      const alias = mappingAliasFromModel(provider, modelId);
      if (alias) patch.alias = alias;
    }
    return patch;
  });
};

const onMappingStrategyChange = (index, val) => {
  updateMapping(index, () => ({ strategy: MAPPING_STRATEGIES.includes(val) ? val : DEFAULT_MAPPING_STRATEGY }));
};

// 在第 index 行的第 afterIndex 个模型下面插入一个空模型（afterIndex 缺省 = 追加到行尾）
const addMappingModel = (index, afterIndex = -1) => {
  const row = mappingRows.value[index];
  if (!row) return;
  if (mappingTargets(row).length >= MAX_MODELS_PER_MAPPING) {
    MessagePlugin.warning(t('commonApp.autoRoute.maxMappingModels', { max: MAX_MODELS_PER_MAPPING }));
    return;
  }
  updateMapping(index, (m) => {
    const models = mappingTargets(m);
    const at = afterIndex >= 0 ? Math.min(afterIndex + 1, models.length) : models.length;
    const next = [...models];
    next.splice(at, 0, { provider: "", modelId: "" });
    return { models: next };
  });
};

const removeMappingModel = (index, modelIndex) => {
  updateMapping(index, (m) => {
    const models = mappingTargets(m);
    if (models.length <= 1) return {};
    return { models: models.filter((_, i) => i !== modelIndex) };
  });
};

// ==================== 映射行手动排序 ====================
// mappings 数组顺序就是下发顺序：dispatchAutoRoute 按 resolveAutoRouteModels 的返回顺序
// 逐个模型写入 agent（数组顺序的 agent 保留原顺序，字典类的按写入先后排列），所以这里
// 拖拽重排后直接落库，agent 侧的模型清单顺序与页面一致。
// 用 Pointer Events 而不是 HTML5 DnD：桌面版（Tauri 窗口接管原生拖放）收不到 drag 事件，
// 与设置里的 Agent 排序同一套做法。拖动期间渲染草稿顺序，松手才写库。
const mappingDraft = ref(null);
const draggingIndex = ref(-1);
const dragRows = computed(() => mappingDraft.value || mappingRows.value);
let mappingPress = null;
// 拖拽重排时行不能按数组下标做 key，否则复用的输入框会串值（拖动中每一行的下标都在变）。
// 行 id 挂在映射对象上（ROW_ID 键）：`{...m}` 克隆自动带上，写库前的 sanitizeConfig 只保留
// alias/models/strategy，所以它不会落库；从库读回来的行没有这个键 → 首次渲染时分配新 id。
const ROW_ID = "__rowId";
let rowSeq = 0;
const rowKey = (row) => {
  if (!row[ROW_ID]) row[ROW_ID] = ++rowSeq;
  return row[ROW_ID];
};

const indexAtPoint = (x, y) => {
  const el = document.elementFromPoint(x, y);
  const row = el && el.closest ? el.closest(".autoroute-mapping-row") : null;
  if (!row || row.dataset.index === undefined) return -1;
  return Number(row.dataset.index);
};

const detachMappingDrag = () => {
  window.removeEventListener("pointermove", onMappingPointerMove);
  window.removeEventListener("pointerup", onMappingPointerUp);
  window.removeEventListener("pointercancel", onMappingPointerUp);
  const press = mappingPress;
  if (press && press.handle.hasPointerCapture && press.handle.hasPointerCapture(press.pointerId)) {
    try { press.handle.releasePointerCapture(press.pointerId); } catch (e) { /* ignore */ }
  }
  const draft = mappingDraft.value;
  const moved = draggingIndex.value >= 0;
  mappingPress = null;
  mappingDraft.value = null;
  draggingIndex.value = -1;
  document.body.classList.remove("autoroute-sorting");
  return moved ? draft : null;
};

const onMappingPointerUp = () => {
  // 只有真正拖动过才落库：单击手柄不应触发一次写库
  const draft = detachMappingDrag();
  if (draft) saveMappings(draft);
};

const onMappingPointerMove = (event) => {
  if (!mappingPress || event.pointerId !== mappingPress.pointerId) return;
  if (draggingIndex.value < 0) {
    // 超过 4px 才算拖动，避免误触打乱顺序
    if (Math.hypot(event.clientX - mappingPress.x, event.clientY - mappingPress.y) < 4) return;
    mappingDraft.value = [...mappingRows.value];
    draggingIndex.value = mappingPress.index;
    document.body.classList.add("autoroute-sorting");
  }
  event.preventDefault();
  const target = indexAtPoint(event.clientX, event.clientY);
  if (target < 0 || target === draggingIndex.value) return;
  const order = [...mappingDraft.value];
  const [moved] = order.splice(draggingIndex.value, 1);
  order.splice(target, 0, moved);
  mappingDraft.value = order;
  draggingIndex.value = target;
};

const startMappingDrag = (event, index) => {
  if (event.button !== 0) return;
  event.preventDefault();
  try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
  mappingPress = { index, x: event.clientX, y: event.clientY, pointerId: event.pointerId, handle: event.currentTarget };
  window.addEventListener("pointermove", onMappingPointerMove);
  window.addEventListener("pointerup", onMappingPointerUp);
  window.addEventListener("pointercancel", onMappingPointerUp);
};

// 键盘等价操作：手柄可聚焦，↑/↓ 上下移动一行（纯鼠标排序会让键盘用户没法调整）
const onMappingIndexKeydown = (event, index) => {
  const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (!delta) return;
  const target = index + delta;
  if (target < 0 || target >= mappingRows.value.length) return;
  event.preventDefault();
  const mappings = [...mappingRows.value];
  const [moved] = mappings.splice(index, 1);
  mappings.splice(target, 0, moved);
  saveMappings(mappings);
};

// ==================== 行内多模型手动排序 ====================
// 一行内最多 5 个目标模型，数组顺序就是调配顺序（failover 是降级链；
// round-robin 按序轮换），所以重排后直接落库。只在本行内重排：跟行拖拽不同，
// 跨行搬运会牵扯 alias / strategy 语义，不提供。
// 同样用 Pointer Events（Tauri 桌面窗口接管了原生拖放，收不到 HTML5 DnD）。
const modelDraft = ref(null); // { row, models } 行内拖动中的草稿顺序
const modelDragRow = ref(-1); // 正在拖的映射行下标（高亮用）
const dragModelIndex = ref(-1); // 正在拖的模型在该行内的位置
let modelPress = null;
// 模板统一走这里取目标列表：拖动中返回草稿顺序，否则就是落库顺序
const rowTargets = (m, i) => (modelDraft.value && modelDraft.value.row === i ? modelDraft.value.models : mappingTargets(m));

// 命中哪个模型行：必须属于同一个映射行（dataset.index 相同），否则不重排
const modelIndexAtPoint = (x, y, rowIndex) => {
  const el = document.elementFromPoint(x, y);
  const row = el && el.closest ? el.closest(".autoroute-mapping-model-row") : null;
  if (!row || row.dataset.modelIndex === undefined) return -1;
  const parent = row.closest ? row.closest(".autoroute-mapping-row") : null;
  if (!parent || Number(parent.dataset.index) !== rowIndex) return -1;
  return Number(row.dataset.modelIndex);
};

const detachModelDrag = () => {
  window.removeEventListener("pointermove", onModelPointerMove);
  window.removeEventListener("pointerup", onModelPointerUp);
  window.removeEventListener("pointercancel", onModelPointerUp);
  const press = modelPress;
  if (press && press.handle.hasPointerCapture && press.handle.hasPointerCapture(press.pointerId)) {
    try { press.handle.releasePointerCapture(press.pointerId); } catch (e) { /* ignore */ }
  }
  const draft = modelDraft.value;
  const moved = modelDragRow.value >= 0;
  modelPress = null;
  modelDraft.value = null;
  modelDragRow.value = -1;
  dragModelIndex.value = -1;
  document.body.classList.remove("autoroute-sorting");
  return moved ? draft : null;
};

const onModelPointerUp = (event) => {
  // 只有真正拖动过才落库：单击序号不排序，而是切换当前在用模型（failover 策略）。
  // pointercancel 代表手势被系统接管，不当作点击。
  const press = modelPress;
  const draft = detachModelDrag();
  if (draft) {
    saveMappings(mappingRows.value.map((m, i) => (i === draft.row ? { ...m, models: draft.models } : m)));
    return;
  }
  if (press && (!event || event.type !== "pointercancel")) {
    switchActiveModel(press.rowIndex, press.modelIndex);
  }
};

const onModelPointerMove = (event) => {
  if (!modelPress || event.pointerId !== modelPress.pointerId) return;
  const rowIndex = modelPress.rowIndex;
  if (!modelDraft.value) {
    // 超过 4px 才算拖动，避免误触打乱顺序
    if (Math.hypot(event.clientX - modelPress.x, event.clientY - modelPress.y) < 4) return;
    const mapping = mappingRows.value[rowIndex];
    if (!mapping) return;
    modelDraft.value = { row: rowIndex, models: [...mappingTargets(mapping)] };
    modelDragRow.value = rowIndex;
    dragModelIndex.value = modelPress.modelIndex;
    document.body.classList.add("autoroute-sorting");
  }
  event.preventDefault();
  const target = modelIndexAtPoint(event.clientX, event.clientY, rowIndex);
  if (target < 0 || target === dragModelIndex.value) return;
  const order = [...modelDraft.value.models];
  const [moved] = order.splice(dragModelIndex.value, 1);
  order.splice(target, 0, moved);
  modelDraft.value = { row: rowIndex, models: order };
  dragModelIndex.value = target;
};

// 手动切换当前在用模型（仅 failover + 网关运行中）：把点选的模型交给网关进程记住，
// 下一次请求从它开始；它报错时网关仍按行内顺序继续向后自动切换。
const switchActiveModel = (rowIndex, modelIndex) => {
  const mapping = mappingRows.value[rowIndex];
  if (!mapping || !canSwitchModel(mapping)) return;
  const targets = rowTargets(mapping, rowIndex);
  const target = targets[modelIndex];
  if (!target || !target.provider || !target.modelId) return;
  if (activeModelSlot(targets, mapping) === modelIndex) return;
  try {
    status.value = window.services.setAutoRouteMappingActive(mapping.alias, target.provider, target.modelId);
  } catch (e) {
    MessagePlugin.error(t('commonApp.autoRoute.switchModelFailed', { message: e.message }));
    refreshStatus();
  }
};

const startModelDrag = (event, rowIndex, modelIndex) => {
  if (event.button !== 0) return;
  // 单模型行没有可调整的顺序，直接放过（不拦事件，保留默认行为）
  if (mappingTargets(mappingRows.value[rowIndex] || {}).length < 2) return;
  event.preventDefault();
  try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) { /* ignore */ }
  modelPress = { rowIndex, modelIndex, x: event.clientX, y: event.clientY, pointerId: event.pointerId, handle: event.currentTarget };
  window.addEventListener("pointermove", onModelPointerMove);
  window.addEventListener("pointerup", onModelPointerUp);
  window.addEventListener("pointercancel", onModelPointerUp);
};

// 键盘等价：模型序号可聚焦，↑/↓ 在本行内移动一位；Enter / 空格手动切换为当前在用模型
const onModelIndexKeydown = (event, rowIndex, modelIndex, total) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    switchActiveModel(rowIndex, modelIndex);
    return;
  }
  const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
  if (!delta) return;
  const target = modelIndex + delta;
  if (target < 0 || target >= total) return;
  const mapping = mappingRows.value[rowIndex];
  if (!mapping) return;
  event.preventDefault();
  const models = [...mappingTargets(mapping)];
  const [moved] = models.splice(modelIndex, 1);
  models.splice(target, 0, moved);
  saveMappings(mappingRows.value.map((m, i) => (i === rowIndex ? { ...m, models } : m)));
};

// 响应 model 改写开关（映射模式）：agent 的用量统计读的是它自己会话记录里的模型名，
// 这个开关决定记录的是映射名还是上游真实模型名
const onRewriteModelChange = (val) => {
  try {
    config.value = window.services.writeAutoRouteConfig({ rewriteModel: !!val });
  } catch (e) {
    config.value.rewriteModel = !val;
    MessagePlugin.error(e.message);
  }
};

const onToggleEnabled = async (val) => {
  try {
    status.value = await window.services.setAutoRouteEnabled(!!val);
    autoRouteEnabled.value = !!val;
    MessagePlugin.success(val ? t('commonApp.autoRoute.enabledOn') : t('commonApp.autoRoute.enabledOff'));
  } catch (e) {
    config.value.enabled = !val;
    // 启动失败时 preload 已回写 enabled=false，从 DB 重读保持绿点一致
    refreshAutoRouteEnabled();
    MessagePlugin.error(e.message);
  }
};

const onPortChange = async (val) => {
  const port = Number(val);
  if (!port || port < 1 || port > 65535 || port === config.value.port) {
    portDraft.value = config.value.port;
    return;
  }
  try {
    config.value = writeGatewayConfig({ port });
    portDraft.value = port;
    if (status.value.running) {
      await window.services.stopAutoRoute();
      status.value = await window.services.startAutoRoute();
      MessagePlugin.success(t('commonApp.autoRoute.portRestarted', { port }));
    } else {
      MessagePlugin.success(t('commonApp.autoRoute.portSaved', { port }));
    }
  } catch (e) {
    portDraft.value = config.value.port;
    MessagePlugin.error(e.message);
    loadAll();
  }
};

const copy = (text) => {
  window.utools.copyText(text);
  MessagePlugin.success(t('common.copied'));
};

// 下发到 Agent：虚拟供应商「router」写入各 agent（Claude 走 anthropic 协议，其余 openai 兼容；
// 名称用英文，因为它同时作为 Codex model_providers 的 ID，仅支持英文）
const dispatchDialog = ref(false);
const dispatchSubmitting = ref(false);
const dispatchTargets = ref([]);
const dispatchTargetValues = computed(() => AGENT_DISPATCH_OPTIONS.value.map((opt) => opt.value));
const allDispatchTargetsSelected = computed(
  () =>
    dispatchTargetValues.value.length > 0 &&
    dispatchTargetValues.value.every((app) => dispatchTargets.value.includes(app))
);

const toggleAllDispatchTargets = () => {
  dispatchTargets.value = allDispatchTargetsSelected.value ? [] : [...dispatchTargetValues.value];
};

const openDispatchDialog = () => {
  if (modelCount.value === 0)
    return MessagePlugin.warning(isMappingMode.value ? t('commonApp.autoRoute.mappingRequired') : t('commonApp.autoRoute.modelsRequired'));
  dispatchTargets.value = [];
  dispatchDialog.value = true;
};

const handleDispatch = async () => {
  if (dispatchTargets.value.length === 0) return MessagePlugin.warning(t('commonApp.autoRoute.targetRequired'));
  // 下发有自己的结果提示，丢弃这次的统计；排队中的同步由 dispatchAutoRoute 内部先行 flush
  cancelPendingSync();
  dispatchSubmitting.value = true;
  try {
    const results = await window.services.dispatchAutoRoute(dispatchTargets.value.map((app) => ({ app })));
    const byApp = {};
    results.forEach((r) => {
      if (!byApp[r.app]) byApp[r.app] = { ok: 0, fail: 0, err: "" };
      if (r.ok) byApp[r.app].ok++;
      else {
        byApp[r.app].fail++;
        if (!byApp[r.app].err) byApp[r.app].err = r.message;
      }
    });
    Object.entries(byApp).forEach(([app, s]) => {
      const label = (AGENT_DISPATCH_OPTIONS.value.find((o) => o.value === app) || {}).label || app;
      if (s.fail === 0) MessagePlugin.success(t('commonApp.autoRoute.dispatchSuccess', { label, count: s.ok }));
      else MessagePlugin.warning(t('commonApp.autoRoute.dispatchPartial', { label, ok: s.ok, fail: s.fail, error: s.err }));
    });
    dispatchDialog.value = false;
    refreshTakeover();
  } catch (e) {
    MessagePlugin.error(t('commonApp.autoRoute.dispatchFailed', { message: e.message }));
  } finally {
    dispatchSubmitting.value = false;
  }
};

// 网关支持的入站接口
const endpoints = [
  { method: "POST", path: "/v1/chat/completions", desc: "OpenAI Chat Completions" },
  { method: "POST", path: "/v1/messages", desc: "Anthropic Messages" },
  { method: "POST", path: "/v1/responses", desc: "OpenAI Responses" },
  { method: "GET", path: "/v1/models", descKey: "commonApp.autoRoute.modelsListDesc" },
  { method: "GET", path: "/v1/codex/models", descKey: "commonApp.autoRoute.codexCatalogDesc" },
];
const endpointDesc = (ep) => (ep.descKey ? t(ep.descKey) : ep.desc);

// 日志协议显示名：源为适配器标识（anthropic/chat/responses），目标为供应商 api 标识（anthropic-messages 等）
const PROTO_LABELS = {
  anthropic: "Anthropic", chat: "Chat", responses: "Responses",
  "anthropic-messages": "Anthropic", "openai-completions": "Chat", "openai-responses": "Responses",
};
const protoLabel = (p) =>
  p === "models" ? t("commonApp.autoRoute.modelsListDesc") : (PROTO_LABELS[p] || p || "-");

const formatTime = (ts) => {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

// 进行中的请求行（preload 在解析出目标模型时就插行，finish 时补 status/ms）
const isPending = (log) => log.status === null || log.status === undefined;
const elapsedMs = (log) => (isPending(log) ? now.value - log.time : log.ms);
// 耗时按量级换单位：毫秒级保留 ms，秒级一位小数，分钟级拆成分秒，避免 123456ms 这种读不出量级的数字
const fmtElapsed = (ms) => {
  const value = Math.max(0, Math.round(Number(ms) || 0));
  if (value < 1000) return `${value}ms`;
  if (value < 60000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.floor(value / 60000)}m${String(Math.round((value % 60000) / 1000)).padStart(2, "0")}s`;
};
const firstTokenMs = (log) => {
  if (!log || log.firstTokenMs === null || log.firstTokenMs === undefined) return null;
  const value = Number(log.firstTokenMs);
  return Number.isFinite(value) && value >= 0 ? value : null;
};
const fmtFirstToken = (log) => {
  const value = firstTokenMs(log);
  return value === null ? "—" : formatDuration(value);
};
const firstTokenTitle = (log) => {
  const value = firstTokenMs(log);
  return value === null
    ? t("commonApp.autoRoute.logFirstTokenUnavailable")
    : `${t("commonApp.autoRoute.logFirstToken")} ${value}ms — ${t("commonApp.autoRoute.logFirstTokenHint")}`;
};
// 映射日志展示用户在下拉框里看到的完整目标路径；直连模式仍展示网关实际使用的模型 ID
const logModelLabel = (log) => (log.alias ? routeTargetLabel(log.provider, log.model) : log.model || "-");
// 映射日志里的模型图标与供应商无关：同一个模型 ID 恒对应同一个品牌。
// modelBrandFor 自带按 ID 的缓存，500ms 轮询同一批日志不会重复计算。
const logModelBrand = (log) => (log.model ? modelBrandFor(log.model) : null);
const logModelName = (log) => log.model || "";

const fmtTokensK = (n) => formatStat(n, { decimals: 1, trimZero: true });
const fmtPct = (ratio) => {
  const v = Math.round(ratio * 1000) / 10;
  return (v % 1 ? v.toFixed(1) : String(v)) + "%";
};
// 总输入 = 未缓存输入 + 缓存读 + 缓存写。canonical.normalizeUsage 把三种协议的 inputTokens
// 统一归成「未缓存输入」，所以这里不必按 target 协议分支；旧的 anthropic 分支会漏掉其他协议
// 的缓存，导致同一条请求换个上游协议就少算输入。
const logPromptTokens = (u) =>
  (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0);
// 缓存命中率 = 缓存读 token ÷ 总输入 token（与 preload recordStats、上方统计区同一口径）。
// 上游没报缓存字段时（多数 OpenAI 兼容供应商不带 cached_tokens）区分不出「真没命中」和
// 「不支持统计」，一律返回 null 显示占位符，不把缺失数据写成 0%。
const logCacheHit = (log) => {
  const u = log.usage;
  if (!u) return null;
  const prompt = logPromptTokens(u);
  const cached = u.cacheReadTokens || 0;
  if (!prompt || (!cached && !(u.cacheWriteTokens || 0))) return null;
  return cached / prompt;
};

// 「最近请求」第二行的信息块：来源 / 输入 / 输出 / 缓存读 / 缓存写 / 缓存命中，悬停看精确值。
// 没有 usage 或上游还没回 token 时只留能确定的项，避免一排 0。
// tone 驱动第二行的配色（来源灰、输入蓝、输出橙、缓存读青、缓存写紫、命中绿），
// 让一眼扫过去能分清单指标，而不是整行同一档灰字。
// 来源标签与 agentMeta 里的展示名同名（preload 的 CLIENT_UA_LABELS 就是这么写的），
// 反查一次就能给已接入的 Agent 配图标；认不出的 UA 只显示文字。
const AGENT_ID_BY_LABEL = new Map(
  Object.entries(AGENT_META).map(([id, meta]) => [meta.name.toLowerCase(), id]),
);
const logClientAgent = (label) => AGENT_ID_BY_LABEL.get(String(label || "").toLowerCase()) || "";

const logParts = (log) => {
  const parts = [];
  if (log.client) {
    parts.push({
      key: "client",
      tone: "client",
      agent: logClientAgent(log.client),
      text: log.client,
      title: log.client,
    });
  }
  const u = log.usage;
  if (!u) return parts;
  const prompt = logPromptTokens(u);
  const out = u.outputTokens || 0;
  if (!prompt && !out) return parts;
  const cached = u.cacheReadTokens || 0;
  parts.push({
    key: "input",
    tone: "input",
    text: `${t('commonApp.autoRoute.logInput')} ${fmtTokensK(prompt)}`,
    // 输入是含缓存的总量（与上方统计区的 promptTokens 同口径），缓存读/写是它的子集
    title: `${t('commonApp.autoRoute.logInput')} ${prompt}（${t('commonApp.autoRoute.logInputHint')}）`,
  });
  parts.push({
    key: "output",
    tone: "output",
    text: `${t('commonApp.autoRoute.logOutput')} ${fmtTokensK(out)}`,
    title: `${t('commonApp.autoRoute.logOutput')} ${out}`,
  });
  if (cached) {
    parts.push({
      key: "cacheRead",
      tone: "cache-read",
      text: `${t('commonApp.autoRoute.cacheRead')} ${fmtTokensK(cached)}`,
      title: `${t('commonApp.autoRoute.cacheRead')} ${cached}`,
    });
  }
  if (u.cacheWriteTokens) {
    parts.push({
      key: "cacheWrite",
      tone: "cache-write",
      text: `${t('commonApp.autoRoute.cacheWrite')} ${fmtTokensK(u.cacheWriteTokens)}`,
      title: `${t('commonApp.autoRoute.cacheWrite')} ${u.cacheWriteTokens}`,
    });
  }
  const hit = logCacheHit(log);
  parts.push({
    key: "cacheHit",
    tone: "cache-hit",
    text: `${t('commonApp.autoRoute.logCacheHit')} ${hit === null ? "—" : fmtPct(hit)}`,
    title: hit === null
      ? t('commonApp.autoRoute.logCacheHitNoData')
      : `${t('commonApp.autoRoute.logCacheHitHint')} ${fmtPct(hit)}`,
  });
  // 单条请求平均输出速率：输出 token ÷ 纯 Token 输出耗时（preload 已扣除等待与工具执行时间）
  if (log.avgTps > 0) {
    const rate = Number(log.avgTps);
    const rateText = `${rate >= 100 ? Math.round(rate) : rate.toFixed(1)} tps`;
    parts.push({
      key: "speed",
      tone: "speed",
      text: `${t('commonApp.autoRoute.logAvgTps')} ${rateText}`,
      title: `${t('commonApp.autoRoute.logAvgTps')} ${rateText}（${t('commonApp.autoRoute.logAvgTpsHint')}）`,
    });
  }
  return parts;
};

const formatNumber = (n) => {
  if (!n) return t('common.default');
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return String(n);
};

// 网关统计口径：本次来自 preload 内存（getAutoRouteStatus.stats），
// 今日 / 本月 / 累积来自按天落库的 history（随轮询刷新，间隔 1s）
const statsScope = ref("today");
const statsScopeTouched = ref(false);
const statsDialog = ref(false);
const receiptDialog = ref(false);
const receiptDataProvider = () => {
  const res =
    window.services && typeof window.services.getAutoRouteStatsDetail === "function"
      ? window.services.getAutoRouteStatsDetail()
      : { since: "", days: {} };
  return buildGatewayReceiptData(res);
};
const onStatsScopeChange = () => {
  statsScopeTouched.value = true;
};
const statsScopeOptions = computed(() => [
  { label: t("commonApp.autoRoute.statScopeSession"), value: "session" },
  { label: t("commonApp.autoRoute.statScopeToday"), value: "today" },
  { label: t("commonApp.autoRoute.statScopeMonth"), value: "month" },
  { label: t("commonApp.autoRoute.statScopeTotal"), value: "total" },
]);
const historyInfo = computed(() => status.value.history || {});
const statsSource = computed(() => {
  if (statsScope.value === "session") return status.value.stats || {};
  if (statsScope.value === "today") return historyInfo.value.today || {};
  if (statsScope.value === "month") return historyInfo.value.month || {};
  return historyInfo.value.total || {};
});
// 网关运行时就展示统计区：首次请求完成前 stats.requests 仍为 0，但实时 TPS 应立即可见。
// 网关没运行时，只要本次或历史有数据仍保留统计（否则切不回累积）。
const hasStats = computed(
  () =>
    !!status.value.running ||
    ((status.value.stats && status.value.stats.requests) || 0) > 0 ||
    ((historyInfo.value.total && historyInfo.value.total.requests) || 0) > 0
);
const statsSince = computed(() => historyInfo.value.since || "");
const statsSummary = computed(() => {
  const s = statsSource.value;
  const requests = s.requests || 0;
  const prompt = s.promptTokens || 0;
  const output = s.outputTokens || 0;
  const cached = s.cachedTokens || 0;
  const pct = (r) => {
    const v = Math.round(r * 1000) / 10;
    return (v % 1 ? v.toFixed(1) : String(v)) + "%";
  };
  const tokens = (n) => formatStat(n, { decimals: 1 });
  return {
    requests,
    successRate: requests ? pct((s.successes || 0) / requests) : "—",
    tokens: prompt || output ? tokens(prompt + output) : "—",
    cacheHit: prompt ? pct(cached / prompt) : "—",
    // TPS 是当前在途流式输出的实时值，不随「本次 / 今日 / 本月 / 累积」切换。
    outputTps: Math.round(Number((status.value.stats && status.value.stats.outputTps) || 0)) + " tps",
  };
});

let logTimer = null;
let takeoverTimer = null;
// 页面用 v-show 保活，只在首次挂载读一次会看不到「配置」里新加的模型：
// 每次切回本页签重读配置与供应商模型清单（只读库，不重启网关）
usePageRefresh("common", "autoroute", loadAll);
onMounted(() => {
  loading.value = true;
  loadAll();
  loading.value = false;
  window.addEventListener("focus", reloadConfig);
  // 500ms 轮询：getAutoRouteStatus 是 preload 内存读取，开销可忽略；配合「进行中」行与实时 TPS
  logTimer = setInterval(refreshStatus, 500);
  // 2s 轮询接管清单：自动同步的延时重试在 preload 里发生，页面不操作也要能看到进度回升
  takeoverTimer = setInterval(refreshTakeover, 2000);
});
onUnmounted(() => {
  window.removeEventListener("focus", reloadConfig);
  if (logTimer) clearInterval(logTimer);
  if (takeoverTimer) clearInterval(takeoverTimer);
  cancelPendingSync();
  detachMappingDrag();
  detachModelDrag();
});
</script>

<template>
  <div class="autoroute-container">
    <div class="autoroute-header">
      <span class="autoroute-tip">{{ t('commonApp.autoRoute.tip') }}</span>
      <div class="autoroute-actions">
        <Tooltip :content="t('commonApp.autoRoute.dispatchTooltip')" placement="top">
          <Button size="small" variant="outline" :disabled="modelCount === 0" @click="openDispatchDialog">
            <template #icon><SendIcon /></template> {{ t('commonApp.config.dispatchToAgent') }}
          </Button>
        </Tooltip>
      </div>
    </div>

    <div class="autoroute-card">
      <div class="autoroute-status-row">
        <Switch v-model="config.enabled" @change="onToggleEnabled" />
        <Tooltip :content="t('commonApp.autoRoute.runningHint')" placement="top" overlay-class-name="autoroute-tip-popup">
          <InfoCircleIcon class="autoroute-info-icon" />
        </Tooltip>
        <Tag v-if="status.running" theme="success" size="small">{{ t('commonApp.autoRoute.running') }}</Tag>
        <Tag v-else theme="default" size="small">{{ t('commonApp.autoRoute.stopped') }}</Tag>
        <template v-if="status.running">
          <code class="autoroute-url">{{ status.baseUrl }}</code>
          <Button size="small" variant="text" @click="copy(status.baseUrl)">
            <template #icon><CopyIcon /></template>
          </Button>
        </template>
      </div>

      <Alert
        v-if="invalidRefs.length"
        theme="warning"
        class="autoroute-invalid-alert"
        :message="t('commonApp.autoRoute.invalidRefs') + ' ' + invalidRefs.join(' · ')"
      />

      <div class="autoroute-form-row">
        <span class="autoroute-label">{{ t('commonApp.autoRoute.port') }}</span>
        <Input v-model="portDraft" type="number" size="small" class="autoroute-port" placeholder="1-65535" @change="onPortChange" />
        <span class="autoroute-label">{{ t('commonApp.autoRoute.gatewayKey') }}</span>
        <code class="autoroute-key">{{ config.key }}</code>
        <Tooltip :content="t('common.copy')" placement="top">
          <Button size="small" variant="text" @click="copy(config.key)">
            <template #icon><CopyIcon /></template>
          </Button>
        </Tooltip>
        <Tooltip :content="t('commonApp.autoRoute.keyHint')" placement="top" overlay-class-name="autoroute-tip-popup">
          <InfoCircleIcon class="autoroute-info-icon" />
        </Tooltip>
      </div>

      <div class="autoroute-form-row">
        <span class="autoroute-label">{{ t('commonApp.autoRoute.mode') }}</span>
        <RadioGroup v-model="config.mode" variant="default-filled" size="small" @change="onModeChange">
          <RadioButton value="direct">{{ t('commonApp.autoRoute.modeDirect') }}</RadioButton>
          <RadioButton value="mapping">{{ t('commonApp.autoRoute.modeMapping') }}</RadioButton>
        </RadioGroup>
        <Tooltip :content="t('commonApp.autoRoute.mappingHint')" placement="top" overlay-class-name="autoroute-tip-popup">
          <InfoCircleIcon class="autoroute-info-icon" />
        </Tooltip>
      </div>

      <template v-if="!isMappingMode">
        <div class="autoroute-form-row">
          <span class="autoroute-label">{{ t('commonApp.autoRoute.gatewayModels') }}</span>
          <ModelCascader
            v-model="selectionKeys"
            :options="routeOptions"
            multiple
            filterable
            clearable
            :popup-props="{ overlayClassName: 'autoroute-cascader-popup' }"
            class="autoroute-cascader"
            :placeholder="t('commonApp.autoRoute.selectModelsPlaceholder')"
            @change="saveSelection"
          />
          <Tooltip :content="t('commonApp.autoRoute.enabledModelsHint', { count: modelCount })" placement="top" overlay-class-name="autoroute-tip-popup">
            <InfoCircleIcon class="autoroute-info-icon" />
          </Tooltip>
        </div>
      </template>

      <template v-else>
        <template v-for="(m, i) in dragRows" :key="rowKey(m)">
          <div
            v-if="mappingTargets(m).length === 1"
            class="autoroute-mapping-row is-single"
            :class="{ 'is-dragging': draggingIndex === i }"
            :data-index="i"
          >
            <span
              class="autoroute-mapping-index"
              role="button"
              tabindex="0"
              :title="t('commonApp.autoRoute.dragMappingHint')"
              :aria-label="t('commonApp.autoRoute.dragMappingHint')"
              @pointerdown="startMappingDrag($event, i)"
              @keydown="onMappingIndexKeydown($event, i)"
            >
              <span class="autoroute-mapping-index-num">{{ i + 1 }}</span>
              <DragMoveIcon class="autoroute-mapping-index-handle" />
            </span>
            <Input
              :value="m.alias"
              size="small"
              class="autoroute-mapping-alias"
              :placeholder="t('commonApp.autoRoute.mappingAliasPlaceholder')"
              @change="(val) => onAliasChange(i, val)"
            />
            <span class="autoroute-mapping-arrow">→</span>
            <ModelCascader
              :model-value="mappingTargets(m)[0].provider && mappingTargets(m)[0].modelId ? `${mappingTargets(m)[0].provider}::${mappingTargets(m)[0].modelId}` : undefined"
              :options="routeOptions"
              size="small"
              filterable
              clearable
              :popup-props="{ overlayClassName: 'autoroute-cascader-popup' }"
              class="autoroute-mapping-target"
              :placeholder="t('commonApp.autoRoute.selectTargetPlaceholder')"
              @change="(val) => onMappingTargetChange(i, 0, val)"
            />
            <div class="autoroute-mapping-actions">
              <Tooltip :content="t('commonApp.autoRoute.addMappingModel')" placement="top">
                <Button size="small" variant="text" class="autoroute-mapping-add" @click="addMappingModel(i, 0)">
                  <template #icon><AddIcon /></template>
                </Button>
              </Tooltip>
              <Tooltip :content="t('commonApp.autoRoute.removeMapping')" placement="top">
                <Button size="small" variant="text" theme="danger" @click="removeMapping(i)">
                  <template #icon><DeleteIcon /></template>
                </Button>
              </Tooltip>
            </div>
          </div>
          <div
            v-else
            class="autoroute-mapping-row"
            :class="{ 'is-dragging': draggingIndex === i }"
            :data-index="i"
          >
            <div class="autoroute-mapping-head">
              <span
                class="autoroute-mapping-index"
                role="button"
                tabindex="0"
                :title="t('commonApp.autoRoute.dragMappingHint')"
                :aria-label="t('commonApp.autoRoute.dragMappingHint')"
                @pointerdown="startMappingDrag($event, i)"
                @keydown="onMappingIndexKeydown($event, i)"
              >
                <span class="autoroute-mapping-index-num">{{ i + 1 }}</span>
                <DragMoveIcon class="autoroute-mapping-index-handle" />
              </span>
              <Input
                :value="m.alias"
                size="small"
                class="autoroute-mapping-alias"
                :placeholder="t('commonApp.autoRoute.mappingAliasPlaceholder')"
                @change="(val) => onAliasChange(i, val)"
              />
              <Select
                :value="mappingStrategy(m)"
                :options="strategyOptions"
                size="small"
                class="autoroute-mapping-strategy"
                @change="(val) => onMappingStrategyChange(i, val)"
              />
              <Tooltip :content="t('commonApp.autoRoute.strategyHint')" placement="top" overlay-class-name="autoroute-tip-popup">
                <InfoCircleIcon class="autoroute-info-icon" />
              </Tooltip>
              <Tooltip :content="t('commonApp.autoRoute.removeMapping')" placement="top">
                <Button size="small" variant="text" theme="danger" @click="removeMapping(i)">
                  <template #icon><DeleteIcon /></template>
                </Button>
              </Tooltip>
            </div>
            <div class="autoroute-mapping-models">
              <div
                v-for="(target, mi) in rowTargets(m, i)"
                :key="mi"
                class="autoroute-mapping-model-row"
                :class="{ 'is-model-dragging': modelDragRow === i && dragModelIndex === mi }"
                :data-model-index="mi"
              >
                <span
                  class="autoroute-mapping-model-index"
                  :class="{
                    'is-active': activeModelSlot(rowTargets(m, i), m) === mi,
                    'is-sortable': rowTargets(m, i).length > 1,
                    'is-switchable': canSwitchModel(m),
                  }"
                  :role="rowTargets(m, i).length > 1 ? 'button' : undefined"
                  :tabindex="rowTargets(m, i).length > 1 ? 0 : undefined"
                  :title="modelIndexHint(rowTargets(m, i), m, mi)"
                  :aria-label="modelIndexHint(rowTargets(m, i), m, mi)"
                  @pointerdown="startModelDrag($event, i, mi)"
                  @keydown="onModelIndexKeydown($event, i, mi, rowTargets(m, i).length)"
                >{{ mi + 1 }}</span>
                <ModelCascader
                  :model-value="target.provider && target.modelId ? `${target.provider}::${target.modelId}` : undefined"
                  :options="routeOptions"
                  size="small"
                  filterable
                  clearable
                  :popup-props="{ overlayClassName: 'autoroute-cascader-popup' }"
                  class="autoroute-mapping-target"
                  :placeholder="t('commonApp.autoRoute.selectTargetPlaceholder')"
                  @change="(val) => onMappingTargetChange(i, mi, val)"
                />
                <div class="autoroute-mapping-actions">
                  <Tooltip :content="t('commonApp.autoRoute.addMappingModel')" placement="top">
                    <Button size="small" variant="text" class="autoroute-mapping-add" @click="addMappingModel(i, mi)">
                      <template #icon><AddIcon /></template>
                    </Button>
                  </Tooltip>
                  <Tooltip v-if="rowTargets(m, i).length > 1" :content="t('commonApp.autoRoute.removeMappingModel')" placement="top">
                    <Button size="small" variant="text" theme="danger" @click="removeMappingModel(i, mi)">
                      <template #icon><DeleteIcon /></template>
                    </Button>
                  </Tooltip>
                </div>
              </div>
            </div>
          </div>
        </template>
        <div class="autoroute-form-row">
          <Button
            size="small"
            variant="outline"
            :disabled="mappingRows.length >= MAX_MAPPINGS"
            @click="addMapping"
          >
            <template #icon><AddIcon /></template> {{ t('commonApp.autoRoute.addMapping') }}
          </Button>
          <Tooltip
            :content="t(hasMultiModelMappings ? 'commonApp.autoRoute.mappingStatus' : 'commonApp.autoRoute.mappingStatusSimple', { ready: readyMappings, total: mappingRows.length, max: MAX_MAPPINGS })"
            placement="top"
            overlay-class-name="autoroute-tip-popup"
          >
            <InfoCircleIcon class="autoroute-info-icon" />
          </Tooltip>
        </div>
        <div class="autoroute-form-row">
          <span class="autoroute-label">{{ t('commonApp.autoRoute.rewriteModel') }}</span>
          <Switch v-model="config.rewriteModel" @change="onRewriteModelChange" />
          <Tooltip :content="t('commonApp.autoRoute.rewriteModelHint')" placement="top" overlay-class-name="autoroute-tip-popup">
            <InfoCircleIcon class="autoroute-info-icon" />
          </Tooltip>
        </div>
      </template>
    </div>

    <div class="autoroute-card autoroute-takeover">
      <div
        class="autoroute-takeover-head"
        role="button"
        tabindex="0"
        :aria-expanded="takeoverExpanded"
        :title="takeoverExpanded ? t('commonApp.autoRoute.takeoverCollapse') : t('commonApp.autoRoute.takeoverExpand')"
        @click="takeoverExpanded = !takeoverExpanded"
        @keydown.enter.prevent="takeoverExpanded = !takeoverExpanded"
        @keydown.space.prevent="takeoverExpanded = !takeoverExpanded"
      >
        <ChevronDownIcon class="autoroute-takeover-chevron" :class="{ 'is-expanded': takeoverExpanded }" />
        <span class="autoroute-takeover-title">{{ t('commonApp.autoRoute.takeoverTitle') }}</span>
        <span v-if="takeoverRows.length" class="autoroute-takeover-meta">
          {{ t('commonApp.autoRoute.takeoverManagedCount', { count: managedCount }) }}
          · <span class="autoroute-takeover-progress">{{ t('commonApp.autoRoute.takeoverSyncProgress', { done: managedCount, total: takeoverRows.length }) }}</span>
          <template v-if="failedCount">
            · <span class="autoroute-takeover-failed">{{ t('commonApp.autoRoute.takeoverSyncFailedCount', { count: failedCount }) }}</span>
          </template>
          <template v-if="failedCount && syncRetryPending">
            · <span class="autoroute-takeover-retry-pending">{{ t('commonApp.autoRoute.takeoverAutoRetryPending') }}</span>
          </template>
          <template v-if="lastSyncAt">· {{ t('commonApp.autoRoute.takeoverLastSync', { time: formatSyncTime(lastSyncAt) }) }}</template>
        </span>
      </div>
      <template v-if="takeoverExpanded">
        <div v-if="lastSyncResult" class="autoroute-takeover-notice" :class="{ 'is-partial': lastSyncResult.failed }">
          {{ lastSyncResult.failed
            ? t('commonApp.autoRoute.takeoverSyncNoticePartial', { count: lastSyncResult.count, failed: lastSyncResult.failed })
            : t('commonApp.autoRoute.takeoverSyncNotice', { count: lastSyncResult.count }) }}
        </div>
        <div v-if="takeoverRows.length === 0" class="autoroute-takeover-empty">{{ t('commonApp.autoRoute.takeoverEmpty') }}</div>
        <template v-else>
          <div v-for="row in takeoverRows" :key="row.app" class="autoroute-takeover-row">
            <span class="autoroute-takeover-name">{{ row.label }}</span>
            <Tag size="small" :theme="row.state === 'error' ? 'danger' : 'success'" variant="light">
              {{ row.state === 'error' ? t('commonApp.autoRoute.takeoverStateError') : t('commonApp.autoRoute.takeoverStateOk') }}
            </Tag>
            <span class="autoroute-takeover-models">{{ t('commonApp.autoRoute.takeoverModels', { count: row.models }) }}</span>
            <span v-if="row.state === 'error'" class="autoroute-takeover-error" :title="row.error">{{ row.error }}</span>
            <span v-else class="autoroute-takeover-time">{{ formatSyncTime(row.at) }}</span>
            <span class="autoroute-takeover-actions">
              <Button v-if="row.state === 'error'" size="small" variant="text" @click="refreshTakeoverRow(row.app)">
                <template #icon><RefreshIcon /></template> {{ t('commonApp.autoRoute.takeoverRetry') }}
              </Button>
              <Button size="small" variant="text" theme="danger" @click="releaseTakeover(row.app)">
                {{ t('commonApp.autoRoute.takeoverRelease') }}
              </Button>
            </span>
          </div>
        </template>
      </template>
    </div>

    <div class="autoroute-card autoroute-endpoints">
      <div class="autoroute-endpoints-header" @click="endpointsExpanded = !endpointsExpanded">
        <ChevronDownIcon class="autoroute-endpoints-chevron" :class="{ 'is-expanded': endpointsExpanded }" />
        <span class="autoroute-endpoints-title">{{ t('commonApp.autoRoute.supportedEndpoints') }}</span>
        <span class="autoroute-endpoints-count">{{ endpoints.length }}</span>
      </div>
      <template v-if="endpointsExpanded">
        <div v-for="ep in endpoints" :key="ep.path" class="autoroute-endpoint-row">
          <Tag size="small" variant="outline" :theme="ep.method === 'POST' ? 'primary' : 'default'" class="autoroute-endpoint-method">{{ ep.method }}</Tag>
          <code class="autoroute-endpoint-path">{{ ep.path }}</code>
          <span class="autoroute-endpoint-desc">{{ endpointDesc(ep) }}</span>
        </div>
      </template>
    </div>

    <div v-if="hasStats" class="autoroute-stats-block">
      <div class="autoroute-stats-head">
        <RadioGroup v-model="statsScope" variant="default-filled" size="small" @change="onStatsScopeChange">
          <RadioButton v-for="opt in statsScopeOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</RadioButton>
        </RadioGroup>
        <div class="autoroute-stats-head-right">
          <span v-if="statsScope === 'total' && statsSince" class="autoroute-stats-since">
            {{ t('commonApp.autoRoute.statSince', { date: statsSince }) }}
          </span>
          <Button size="small" variant="outline" @click="statsDialog = true">
            {{ t('commonApp.autoRoute.moreStats') }}
          </Button>
          <SpecularButton
            size="xs"
            class="autoroute-receipt-trigger"
            :radius="6"
            tint="#1f2228"
            :tint-opacity="0.94"
            :blur="6"
            text-color="#f8f8f5"
            line-color="#ffffff"
            base-color="#a8adb6"
            :intensity="1.15"
            :idle-intensity="0.45"
            :shine-size="8"
            :shine-fade="28"
            :thickness="1.1"
            :proximity="220"
            @click="receiptDialog = true"
          >
            <PrintIcon class="autoroute-receipt-trigger-icon" />
            <span>{{ t('commonApp.autoRoute.exportReceipt') }}</span>
          </SpecularButton>
        </div>
      </div>
      <div class="autoroute-stats">
        <div class="autoroute-stat">
          <span class="autoroute-stat-label">{{ t('commonApp.autoRoute.statRequests') }}</span>
          <span class="autoroute-stat-value">{{ statsSummary.requests }}</span>
        </div>
        <div class="autoroute-stat">
          <span class="autoroute-stat-label">{{ t('commonApp.autoRoute.statSuccessRate') }}</span>
          <span class="autoroute-stat-value">{{ statsSummary.successRate }}</span>
        </div>
        <div class="autoroute-stat">
          <span class="autoroute-stat-label">{{ t('commonApp.autoRoute.statOutputTps') }}</span>
          <span class="autoroute-stat-value">{{ statsSummary.outputTps }}</span>
        </div>
        <div class="autoroute-stat">
          <span class="autoroute-stat-label">{{ t('commonApp.autoRoute.statTokens') }}</span>
          <span class="autoroute-stat-value">{{ statsSummary.tokens }}</span>
        </div>
        <div class="autoroute-stat">
          <span class="autoroute-stat-label">{{ t('commonApp.autoRoute.statCacheHit') }}</span>
          <span class="autoroute-stat-value">{{ statsSummary.cacheHit }}</span>
        </div>
      </div>
    </div>

    <div class="autoroute-logs">
      <div class="autoroute-logs-title">{{ t('commonApp.autoRoute.recentRequests') }}</div>
      <div v-if="!status.logs.length" class="autoroute-logs-empty">{{ t('commonApp.autoRoute.noRequests') }}</div>
      <div v-for="log in status.logs" :key="log.seq" class="autoroute-log-row">
        <div class="autoroute-log-main">
          <span class="autoroute-log-time">{{ formatTime(log.time) }}</span>
          <Tag size="small" variant="outline">{{ protoLabel(log.protocol) }}</Tag>
          <template v-if="log.converted && log.target">
            <span class="autoroute-log-arrow">→</span>
            <Tag size="small" variant="outline" theme="warning">{{ protoLabel(log.target) }}</Tag>
          </template>
          <div class="autoroute-log-route">
            <span v-if="log.alias" class="autoroute-log-alias" :title="t('commonApp.autoRoute.mappingTitle', { alias: log.alias, model: logModelLabel(log) })">{{ log.alias }}</span>
            <span v-if="log.alias" class="autoroute-log-arrow">→</span>
            <span class="autoroute-log-model" :title="logModelLabel(log)" :class="{ 'is-mapped-target': log.alias }">
              <BrandMark
                v-if="logModelBrand(log)"
                :brand="logModelBrand(log)"
                :name="logModelName(log)"
                :size="14"
                class="autoroute-log-model-mark"
              />
              <span class="autoroute-log-model-text">{{ logModelLabel(log) }}</span>
            </span>
          </div>
          <span v-if="log.passthrough" class="autoroute-log-flag">{{ t('commonApp.autoRoute.passthrough') }}</span>
          <Tag v-if="log.switches" size="small" variant="light" theme="warning">{{ t('commonApp.autoRoute.switchedTimes', { count: log.switches }) }}</Tag>
        </div>
        <div class="autoroute-log-meta">
          <Tag v-if="isPending(log)" size="small" theme="primary" variant="light">{{ t('commonApp.autoRoute.pending') }}</Tag>
          <Tag v-else size="small" :theme="log.status < 400 ? 'success' : 'danger'">{{ log.status }}</Tag>
          <span class="autoroute-log-elapsed" :title="`${t('commonApp.autoRoute.logElapsed')} ${elapsedMs(log)}ms`">
            {{ t('commonApp.autoRoute.logElapsed') }} {{ fmtElapsed(elapsedMs(log)) }}
          </span>
          <span class="autoroute-log-fact is-first-token" :title="firstTokenTitle(log)">
            {{ t('commonApp.autoRoute.logFirstToken') }} {{ fmtFirstToken(log) }}
          </span>
          <span
            v-for="part in logParts(log)"
            :key="part.key"
            class="autoroute-log-fact"
            :class="part.tone ? `is-${part.tone}` : ''"
            :title="part.title"
          >
            <AgentIcon
              v-if="part.agent"
              :src="AGENT_META[part.agent].icon"
              :size="13"
              :alt="part.text"
              class="autoroute-log-client-icon"
            />
            {{ part.text }}
          </span>
          <span v-if="log.error" class="autoroute-log-error" :title="log.error">{{ log.error }}</span>
        </div>
      </div>
    </div>

    <!-- 下发到 Agent 弹窗 -->
    <Dialog
      v-model:visible="dispatchDialog"
      width="520px"
      dialog-class-name="autoroute-dispatch-dialog"
      :confirm-btn="{ content: t('commonApp.autoRoute.dispatch'), theme: 'primary', loading: dispatchSubmitting }"
      @confirm="handleDispatch"
    >
      <template #header>
        <span class="autoroute-dispatch-title">
          {{ t('commonApp.autoRoute.dispatchTitle') }}
          <Tooltip :content="dispatchHint" placement="bottom" overlay-class-name="autoroute-tip-popup">
            <Button
              shape="circle"
              variant="text"
              theme="default"
              size="small"
              class="autoroute-dispatch-info-button"
              :aria-label="t('commonApp.autoRoute.dispatchHintLabel')"
            >
              <template #icon><InfoCircleIcon /></template>
            </Button>
          </Tooltip>
        </span>
      </template>
      <div class="autoroute-dispatch-form">
        <Alert
          theme="info"
          class="autoroute-dispatch-takeover-alert"
          :message="t('commonApp.autoRoute.dispatchTakeoverHint')"
        />
        <div class="autoroute-dispatch-target-row">
          <span>{{ t('commonApp.dispatch.targetAgentLabel') }}</span>
          <Button size="small" variant="text" @click="toggleAllDispatchTargets">
            {{ allDispatchTargetsSelected ? t('commonApp.dispatch.clearAll') : t('commonApp.dispatch.selectAll') }}
          </Button>
        </div>
        <CheckboxGroup v-model="dispatchTargets" class="autoroute-dispatch-agents">
          <label v-for="opt in AGENT_DISPATCH_OPTIONS" :key="opt.value" class="autoroute-dispatch-agent">
            <Checkbox :value="opt.value">{{ opt.label }}</Checkbox>
          </label>
        </CheckboxGroup>
      </div>
    </Dialog>

    <AutoRouteStatsDialog v-model:visible="statsDialog" />
    <TokenReceiptDialog
      v-model:visible="receiptDialog"
      :data-provider="receiptDataProvider"
      group-kind="source"
    />
  </div>
</template>
