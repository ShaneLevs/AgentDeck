<script setup>
// 网关详细统计弹窗：上方热力图 + 下方堆叠柱状图（展示方式对齐通用统计页）。
// 数据由 preload 的 getAutoRouteStatsDetail 单独按需读取，不参与网关页 500ms 状态轮询。
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { Dialog, Button, RadioGroup, RadioButton, Tooltip, Empty } from "tdesign-vue-next";
import { RefreshIcon } from "tdesign-icons-vue-next";
import { AGENT_META } from "../../../composables/agentMeta";
import { useUnitFormat } from "../../../composables/useUnitFormat";
import BrandMark from "../../../components/BrandMark.vue";
import AgentIcon from "../../../components/AgentIcon.vue";
import { modelBrandFromName } from "../../../utils/modelBrands";
import AutoRouteStatsChart from "./AutoRouteStatsChart.vue";

const { t, locale } = useI18n();
const { formatStat } = useUnitFormat();

const props = defineProps({
  visible: { type: Boolean, default: false },
});
const emit = defineEmits(["update:visible"]);
const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit("update:visible", v),
});

const pad2 = (n) => String(n).padStart(2, "0");
const dateKeyOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseDateKey = (key) => new Date(`${key}T00:00:00`);
const shiftDateKey = (key, delta) => {
  const d = parseDateKey(key);
  d.setDate(d.getDate() + delta);
  return dateKeyOf(d);
};

const emptyCounts = () => ({ requests: 0, successes: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0 });
const addCounts = (target, src) => {
  if (!src) return;
  target.requests += Number(src.requests) || 0;
  target.successes += Number(src.successes) || 0;
  target.promptTokens += Number(src.promptTokens) || 0;
  target.cachedTokens += Number(src.cachedTokens) || 0;
  target.outputTokens += Number(src.outputTokens) || 0;
};
const tokensOf = (s) => (Number(s && s.promptTokens) || 0) + (Number(s && s.outputTokens) || 0);

const fmtCompact = (n) => formatStat(n, { decimals: 1, trimZero: true });
const fmtExact = (n) => Number(n || 0).toLocaleString(locale.value, { maximumFractionDigits: 0 });
const fmtPct = (ratio) => {
  const v = Math.round(ratio * 1000) / 10;
  return (v % 1 ? v.toFixed(1) : String(v)) + "%";
};
const successRateText = (s) => (s && s.requests ? fmtPct((s.successes || 0) / s.requests) : "—");
const cacheHitText = (s) => (s && s.promptTokens ? fmtPct((s.cachedTokens || 0) / s.promptTokens) : "—");

const AGENT_ID_BY_LABEL = new Map(
  Object.entries(AGENT_META).map(([id, meta]) => [meta.name.toLowerCase(), id]),
);
const sourceAgent = (key) => AGENT_ID_BY_LABEL.get(String(key || "").toLowerCase()) || "";
const sourceLabel = (key) => (key ? key : t("commonApp.autoRoute.statsUnknownSource"));
const modelLabel = (key) => (key ? key : t("commonApp.autoRoute.statsUnknownModel"));
const modelBrand = (key) => (key ? modelBrandFromName(key) : null);

// ==================== 数据加载 ====================
const detail = ref({ since: "", days: {} });
const loading = ref(false);
const loadedOnce = ref(false);
const loadError = ref("");
const range = ref("all");
const metric = ref("tokens");
const chartDimension = ref("source");
const tableDimension = ref("source");
let refreshTimer = null;

const loadDetail = () => {
  if (!window.services || typeof window.services.getAutoRouteStatsDetail !== "function") {
    loadError.value = t("commonApp.autoRoute.statsLoadFailed", { message: "getAutoRouteStatsDetail" });
    return;
  }
  if (!loadedOnce.value) loading.value = true;
  try {
    const res = window.services.getAutoRouteStatsDetail();
    detail.value = {
      since: (res && res.since) || "",
      days: res && res.days && typeof res.days === "object" ? res.days : {},
    };
    loadError.value = "";
  } catch (e) {
    loadError.value = t("commonApp.autoRoute.statsLoadFailed", { message: (e && e.message) || String(e) });
  } finally {
    loading.value = false;
    loadedOnce.value = true;
  }
};

const stopTimer = () => {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
};

const daysByDate = computed(() => {
  const map = new Map();
  for (const [date, day] of Object.entries(detail.value.days || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !day) continue;
    map.set(date, day);
  }
  return map;
});
const hasAnyData = computed(() => [...daysByDate.value.values()].some((day) => (Number(day.requests) || 0) > 0));

const rangeOptions = computed(() => [
  { label: t("commonApp.autoRoute.statsRangeToday"), value: "today" },
  { label: t("commonApp.autoRoute.statsRange7d"), value: "7d" },
  { label: t("commonApp.autoRoute.statsRange30d"), value: "30d" },
  { label: t("commonApp.autoRoute.statsRange90d"), value: "90d" },
  { label: t("commonApp.autoRoute.statsRangeAll"), value: "all" },
]);
const metricOptions = computed(() => [
  { label: t("commonApp.autoRoute.statsMetricTokens"), value: "tokens" },
  { label: t("commonApp.autoRoute.statsMetricRequests"), value: "requests" },
]);

const rangeFromKey = computed(() => {
  const days = { today: 1, "7d": 7, "30d": 30, "90d": 90 }[range.value];
  if (!days) return "";
  return shiftDateKey(dateKeyOf(new Date()), -(days - 1));
});

const rangeDays = computed(() => {
  const from = rangeFromKey.value;
  const today = dateKeyOf(new Date());
  const entries = [];
  for (const [date, day] of daysByDate.value) {
    if (date > today) continue;
    if (from && date < from) continue;
    entries.push([date, day]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return entries;
});

const rangeSummary = computed(() => {
  const counts = emptyCounts();
  for (const [, day] of rangeDays.value) addCounts(counts, day);
  return { ...counts, tokens: tokensOf(counts) };
});

const rangeSpanText = computed(() => {
  const today = dateKeyOf(new Date());
  const start = rangeFromKey.value || detail.value.since || "";
  if (!start) return "";
  return start === today ? today : `${start} ~ ${today}`;
});

const metricValue = (counts) => (metric.value === "requests" ? counts.requests : tokensOf(counts));
const rowFromCounts = (key, counts) => {
  const tokens = tokensOf(counts);
  return {
    key,
    requests: counts.requests,
    successes: counts.successes,
    promptTokens: counts.promptTokens,
    cachedTokens: counts.cachedTokens,
    outputTokens: counts.outputTokens,
    tokens,
    value: metric.value === "requests" ? counts.requests : tokens,
  };
};
const sortByMetric = (a, b) =>
  b.value - a.value || b.requests - a.requests || String(a.key).localeCompare(String(b.key));

// 热力图悬浮：某天的来源 → 模型明细
const buildSourceRows = (entries) => {
  const sources = new Map();
  for (const [, day] of entries) {
    if (!day || !day.sources) continue;
    for (const [sourceKey, sourceStat] of Object.entries(day.sources)) {
      if (!sourceStat) continue;
      let source = sources.get(sourceKey);
      if (!source) {
        source = { counts: emptyCounts(), models: new Map() };
        sources.set(sourceKey, source);
      }
      addCounts(source.counts, sourceStat);
      for (const [modelKey, modelStat] of Object.entries(sourceStat.models || {})) {
        if (!modelStat) continue;
        let modelCounts = source.models.get(modelKey);
        if (!modelCounts) {
          modelCounts = emptyCounts();
          source.models.set(modelKey, modelCounts);
        }
        addCounts(modelCounts, modelStat);
      }
    }
  }
  const rows = [];
  for (const [sourceKey, source] of sources) {
    const row = rowFromCounts(sourceKey, source.counts);
    row.modelRows = [...source.models.entries()]
      .map(([modelKey, counts]) => rowFromCounts(modelKey, counts))
      .sort(sortByMetric);
    rows.push(row);
  }
  return rows.sort(sortByMetric);
};

const metricText = (row) => (metric.value === "requests"
  ? t("commonApp.autoRoute.statsCalls", { count: fmtExact(row.requests) })
  : t("commonApp.autoRoute.statsTokensValue", { value: fmtCompact(row.tokens) }));

// 明细表数据：按当前时间范围汇总来源或模型（模型维度跨来源合并）
const tableRows = computed(() => {
  const totals = new Map();
  const addTo = (key, counts) => {
    let target = totals.get(key);
    if (!target) {
      target = emptyCounts();
      totals.set(key, target);
    }
    addCounts(target, counts);
  };
  for (const [, day] of rangeDays.value) {
    if (!day || !day.sources) continue;
    for (const [sourceKey, sourceStat] of Object.entries(day.sources)) {
      if (!sourceStat) continue;
      if (tableDimension.value === "source") {
        addTo(sourceKey, sourceStat);
      } else {
        for (const [modelKey, modelStat] of Object.entries(sourceStat.models || {})) {
          if (modelStat) addTo(modelKey, modelStat);
        }
      }
    }
  }
  return [...totals.entries()]
    .map(([key, counts]) => {
      const tokens = tokensOf(counts);
      return {
        key,
        requests: counts.requests,
        successes: counts.successes,
        promptTokens: counts.promptTokens,
        cachedTokens: counts.cachedTokens,
        outputTokens: counts.outputTokens,
        tokens,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || String(a.key).localeCompare(String(b.key)));
});

// 旧版每日档没有 sources 明细：区间总量大于分层明细之和时提示
const rangeBreakdownRequests = computed(() => {
  let sum = 0;
  for (const [, day] of rangeDays.value) {
    for (const sourceStat of Object.values(day.sources || {})) {
      sum += Number(sourceStat && sourceStat.requests) || 0;
    }
  }
  return sum;
});
const hasLegacyRange = computed(() => rangeSummary.value.requests > rangeBreakdownRequests.value);

// 堆叠柱状图数据：按当前指标把每天拆成来源 / 模型两个维度
const chartDays = computed(() => rangeDays.value.map(([date, day]) => {
  const sources = {};
  const models = {};
  for (const [sourceKey, sourceStat] of Object.entries(day.sources || {})) {
    if (!sourceStat) continue;
    const sourceValue = metricValue({
      requests: Number(sourceStat.requests) || 0,
      promptTokens: Number(sourceStat.promptTokens) || 0,
      outputTokens: Number(sourceStat.outputTokens) || 0,
    });
    if (sourceValue > 0) sources[sourceKey] = (sources[sourceKey] || 0) + sourceValue;
    for (const [modelKey, modelStat] of Object.entries(sourceStat.models || {})) {
      if (!modelStat) continue;
      const modelValue = metricValue({
        requests: Number(modelStat.requests) || 0,
        promptTokens: Number(modelStat.promptTokens) || 0,
        outputTokens: Number(modelStat.outputTokens) || 0,
      });
      if (modelValue > 0) models[modelKey] = (models[modelKey] || 0) + modelValue;
    }
  }
  return { date, sources, models };
}));

// ==================== 热力图 ====================
const CELL_SIZE = 12;
const CELL_GAP = 3;
const WEEK_WIDTH = CELL_SIZE + CELL_GAP;
const LABEL_WIDTH = 24;
const heatmapRef = ref(null);
const heatmapWidth = ref(760);
let resizeObserver = null;

const measureHeatmap = () => {
  const w = (heatmapRef.value && heatmapRef.value.clientWidth) || 0;
  if (w > 0 && w !== heatmapWidth.value) heatmapWidth.value = w;
};
const setupObserver = () => {
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (window.ResizeObserver && heatmapRef.value) {
    resizeObserver = new ResizeObserver(measureHeatmap);
    resizeObserver.observe(heatmapRef.value);
  }
};
const onWindowResize = () => measureHeatmap();

const monthText = (month) => new Date(2000, month, 1).toLocaleDateString(locale.value, { month: "short" });
const weekdayLabels = computed(() => {
  const narrow = (offset) => new Date(2024, 0, 1 + offset).toLocaleDateString(locale.value, { weekday: "narrow" });
  return ["", narrow(0), "", narrow(2), "", narrow(4), ""];
});

const heatmapMaxWeeks = computed(() =>
  Math.max(10, Math.min(53, Math.floor((heatmapWidth.value - LABEL_WIDTH) / WEEK_WIDTH))),
);

const heatmapWeeks = computed(() => {
  const maxWeeks = heatmapMaxWeeks.value;
  const today = new Date();
  const todayKey = dateKeyOf(today);
  const start = new Date(today);
  start.setDate(start.getDate() - (maxWeeks * 7 - 1));
  start.setDate(start.getDate() - start.getDay());
  const cursor = new Date(start);
  const all = [];
  let week = [];
  while (dateKeyOf(cursor) <= todayKey) {
    const key = dateKeyOf(cursor);
    const day = daysByDate.value.get(key) || null;
    const requests = day ? Number(day.requests) || 0 : 0;
    const tokens = day ? tokensOf(day) : 0;
    week.push({
      date: key,
      requests,
      tokens,
      value: metric.value === "requests" ? requests : tokens,
      level: 0,
    });
    if (week.length === 7) {
      all.push(week);
      week = [];
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  if (week.length) {
    while (week.length < 7) week.push({ date: "", requests: 0, tokens: 0, value: 0, level: -1 });
    all.push(week);
  }
  const weeks = all.slice(Math.max(0, all.length - maxWeeks));
  let maxValue = 1;
  for (const w of weeks) for (const cell of w) if (cell.date && cell.value > maxValue) maxValue = cell.value;
  for (const w of weeks) {
    for (const cell of w) {
      if (!cell.date) {
        cell.level = -1;
      } else if (!cell.value) {
        cell.level = 0;
      } else {
        const ratio = cell.value / maxValue;
        cell.level = ratio <= 0.1 ? 1 : ratio <= 0.3 ? 2 : ratio <= 0.6 ? 3 : 4;
      }
    }
  }
  return weeks;
});

const heatmapGridWidth = computed(() => {
  const count = heatmapWeeks.value.length;
  return count ? count * CELL_SIZE + (count - 1) * CELL_GAP : 0;
});

const heatmapMonths = computed(() => {
  const weeks = heatmapWeeks.value;
  if (!weeks.length) return [];
  const labels = [];
  let currentMonth = -1;
  let span = 0;
  for (const week of weeks) {
    const validDay = week.find((cell) => cell.date);
    if (!validDay) {
      span++;
      continue;
    }
    const month = parseDateKey(validDay.date).getMonth();
    if (month !== currentMonth) {
      if (currentMonth !== -1) labels.push({ text: monthText(currentMonth), span });
      currentMonth = month;
      span = 1;
    } else {
      span++;
    }
  }
  if (currentMonth !== -1) labels.push({ text: monthText(currentMonth), span });
  return labels;
});

// 热力图悬浮浮层：fixed 定位避免被弹窗滚动容器裁切
const hover = ref(null);
const tipRef = ref(null);
let tipAnchorRect = null;
let tipSeq = 0;
const hoverDay = computed(() => (hover.value ? daysByDate.value.get(hover.value.date) || null : null));
const hoverRows = computed(() => {
  if (!hover.value) return [];
  const day = daysByDate.value.get(hover.value.date);
  return day ? buildSourceRows([[hover.value.date, day]]) : [];
});

const placeTip = () => {
  const tip = tipRef.value;
  if (!hover.value || !tip || !tipAnchorRect) return;
  const tipRect = tip.getBoundingClientRect();
  const margin = 8;
  const gap = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const anchor = tipAnchorRect;
  const maxLeft = Math.max(margin, vw - tipRect.width - margin);
  const left = Math.min(Math.max(anchor.left + anchor.width / 2 - tipRect.width / 2, margin), maxLeft);
  const above = anchor.top - gap - tipRect.height;
  const below = anchor.bottom + gap;
  let top;
  if (above >= margin) top = above;
  else if (below + tipRect.height <= vh - margin) top = below;
  else top = anchor.top >= vh - anchor.bottom ? above : below;
  top = Math.min(Math.max(top, margin), Math.max(margin, vh - tipRect.height - margin));
  hover.value = { ...hover.value, x: left, y: top, ready: true };
};

const showHeatTip = (cell, event) => {
  if (!cell.date) return;
  tipAnchorRect = event.currentTarget.getBoundingClientRect();
  const seq = ++tipSeq;
  hover.value = { date: cell.date, x: 0, y: 0, ready: false };
  nextTick(() => {
    if (seq === tipSeq && hover.value) placeTip();
  });
};
const hideHeatTip = () => {
  tipSeq++;
  tipAnchorRect = null;
  hover.value = null;
};

// ==================== 打开 / 关闭生命周期 ====================
watch(
  heatmapRef,
  (el) => {
    if (el && props.visible) {
      measureHeatmap();
      setupObserver();
    }
  },
);

watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      hover.value = null;
      tipSeq++;
      loadDetail();
      stopTimer();
      refreshTimer = setInterval(loadDetail, 5000);
      nextTick(() => {
        measureHeatmap();
        requestAnimationFrame(measureHeatmap);
        setupObserver();
      });
    } else {
      stopTimer();
      hover.value = null;
      tipSeq++;
    }
  },
  { immediate: true },
);

onMounted(() => window.addEventListener("resize", onWindowResize));
onUnmounted(() => {
  window.removeEventListener("resize", onWindowResize);
  stopTimer();
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
});
</script>

<template>
  <Dialog
    v-model:visible="dialogVisible"
    :header="t('commonApp.autoRoute.statsDetailTitle')"
    width="940px"
    :footer="false"
    dialog-class-name="autoroute-stats-dialog"
  >
    <div class="ar-stats-body">
      <div v-if="loadError" class="ar-stats-load-error">{{ loadError }}</div>

      <div class="ar-stats-toolbar">
        <RadioGroup v-model="range" variant="default-filled" size="small">
          <RadioButton v-for="opt in rangeOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</RadioButton>
        </RadioGroup>
        <div class="ar-stats-toolbar-right">
          <RadioGroup v-model="metric" variant="default-filled" size="small">
            <RadioButton v-for="opt in metricOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</RadioButton>
          </RadioGroup>
          <Tooltip :content="t('common.refresh')" placement="top">
            <Button size="small" variant="outline" :aria-label="t('common.refresh')" @click="loadDetail">
              <template #icon><RefreshIcon /></template>
            </Button>
          </Tooltip>
        </div>
      </div>

      <div v-if="loading && !hasAnyData" class="ar-stats-empty-wrap">{{ t("common.loading") }}</div>
      <div v-else-if="!hasAnyData" class="ar-stats-empty-wrap">
        <Empty :description="t('commonApp.autoRoute.statsNoData')" size="small" />
      </div>
      <template v-else>
        <div class="ar-stats-summary">
          <div class="ar-stats-card">
            <span class="ar-stats-card-label">{{ t("commonApp.autoRoute.statRequests") }}</span>
            <span class="ar-stats-card-value">{{ fmtExact(rangeSummary.requests) }}</span>
          </div>
          <div class="ar-stats-card">
            <span class="ar-stats-card-label">{{ t("commonApp.autoRoute.statSuccessRate") }}</span>
            <span class="ar-stats-card-value">{{ successRateText(rangeSummary) }}</span>
          </div>
          <div class="ar-stats-card">
            <span class="ar-stats-card-label">{{ t("commonApp.autoRoute.statTokens") }}</span>
            <span class="ar-stats-card-value">{{ rangeSummary.tokens ? formatStat(rangeSummary.tokens, { decimals: 1 }) : "—" }}</span>
          </div>
          <div class="ar-stats-card">
            <span class="ar-stats-card-label">{{ t("commonApp.autoRoute.statCacheHit") }}</span>
            <span class="ar-stats-card-value">{{ cacheHitText(rangeSummary) }}</span>
          </div>
        </div>

        <section class="ar-stats-section">
          <div class="ar-stats-section-head">
            <div class="ar-stats-section-title-wrap">
              <span class="ar-stats-section-title">{{ t("commonApp.autoRoute.statsHeatmapTitle") }}</span>
              <span class="ar-stats-section-hint">{{ t("commonApp.autoRoute.statsHeatmapHint") }}</span>
            </div>
            <div class="ar-stats-heat-legend">
              <span>{{ t("commonApp.autoRoute.statsHeatmapLess") }}</span>
              <i class="ar-stats-heat-swatch level-0"></i>
              <i class="ar-stats-heat-swatch level-1"></i>
              <i class="ar-stats-heat-swatch level-2"></i>
              <i class="ar-stats-heat-swatch level-3"></i>
              <i class="ar-stats-heat-swatch level-4"></i>
              <span>{{ t("commonApp.autoRoute.statsHeatmapMore") }}</span>
            </div>
          </div>
          <div ref="heatmapRef" class="ar-stats-heatmap">
            <div class="ar-stats-heat-months">
              <div class="ar-stats-heat-label-space"></div>
              <div class="ar-stats-heat-month-row" :style="{ width: heatmapGridWidth + 'px' }">
                <div v-for="(label, i) in heatmapMonths" :key="i" class="ar-stats-heat-month" :style="{ flex: label.span }">
                  {{ label.text }}
                </div>
              </div>
            </div>
            <div class="ar-stats-heat-body">
              <div class="ar-stats-heat-day-labels">
                <span v-for="(label, i) in weekdayLabels" :key="i">{{ label }}</span>
              </div>
              <div class="ar-stats-heat-grid" :style="{ width: heatmapGridWidth + 'px' }">
                <div v-for="(week, wi) in heatmapWeeks" :key="wi" class="ar-stats-heat-week">
                  <template v-for="(cell, di) in week" :key="di">
                    <div
                      v-if="cell.date"
                      :class="['ar-stats-heat-cell', `level-${cell.level}`]"
                      @mouseenter="showHeatTip(cell, $event)"
                      @mouseleave="hideHeatTip"
                    ></div>
                    <div v-else class="ar-stats-heat-cell level--1"></div>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section class="ar-stats-section">
          <div class="ar-stats-section-head">
            <div class="ar-stats-section-title-wrap">
              <span class="ar-stats-section-title">{{ t("commonApp.autoRoute.statsChartTitle") }}</span>
              <span class="ar-stats-section-hint">{{ rangeSpanText }}</span>
            </div>
            <RadioGroup v-model="chartDimension" variant="default-filled" size="small">
              <RadioButton value="source">{{ t("commonApp.autoRoute.statsDimensionSource") }}</RadioButton>
              <RadioButton value="model">{{ t("commonApp.autoRoute.statsDimensionModel") }}</RadioButton>
            </RadioGroup>
          </div>
          <AutoRouteStatsChart
            :days="chartDays"
            :dimension="chartDimension"
            :metric="metric"
            :empty-description="hasLegacyRange ? t('commonApp.autoRoute.statsLegacyHint') : t('commonApp.autoRoute.statsNoData')"
          />
        </section>

        <section class="ar-stats-section">
          <div class="ar-stats-section-head">
            <div class="ar-stats-section-title-wrap">
              <span class="ar-stats-section-title">{{ t("commonApp.autoRoute.statsTableTitle") }}</span>
              <span class="ar-stats-section-hint">{{ rangeSpanText }}</span>
            </div>
            <RadioGroup v-model="tableDimension" variant="default-filled" size="small">
              <RadioButton value="source">{{ t("commonApp.autoRoute.statsDimensionSource") }}</RadioButton>
              <RadioButton value="model">{{ t("commonApp.autoRoute.statsDimensionModel") }}</RadioButton>
            </RadioGroup>
          </div>
          <div class="ar-stats-table-wrap">
            <table v-if="tableRows.length" class="ar-stats-table">
              <thead>
                <tr>
                  <th class="ar-stats-col-name">{{ t("commonApp.autoRoute.statsTableName") }}</th>
                  <th>{{ t("commonApp.autoRoute.statRequests") }}</th>
                  <th>{{ t("commonApp.autoRoute.statTokens") }}</th>
                  <th>{{ t("commonApp.autoRoute.statSuccessRate") }}</th>
                  <th>{{ t("commonApp.autoRoute.statCacheHit") }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in tableRows" :key="row.key">
                  <td class="ar-stats-col-name">
                    <span class="ar-stats-rank-name">
                      <template v-if="tableDimension === 'source'">
                        <AgentIcon v-if="sourceAgent(row.key)" :src="AGENT_META[sourceAgent(row.key)].icon" :size="13" :alt="sourceLabel(row.key)" />
                        <span>{{ sourceLabel(row.key) }}</span>
                      </template>
                      <template v-else>
                        <BrandMark v-if="modelBrand(row.key)" :brand="modelBrand(row.key)" :name="modelLabel(row.key)" :size="12" class="ar-stats-model-mark" />
                        <span>{{ modelLabel(row.key) }}</span>
                      </template>
                    </span>
                  </td>
                  <td>{{ fmtExact(row.requests) }}</td>
                  <td>{{ row.tokens ? formatStat(row.tokens, { decimals: 1 }) : "—" }}</td>
                  <td>{{ successRateText(row) }}</td>
                  <td>{{ cacheHitText(row) }}</td>
                </tr>
              </tbody>
            </table>
            <div v-else class="ar-stats-table-empty">{{ t("commonApp.autoRoute.statsNoData") }}</div>
          </div>
        </section>

        <div v-if="hasLegacyRange" class="ar-stats-legacy-hint">{{ t("commonApp.autoRoute.statsLegacyHint") }}</div>
      </template>

      <Teleport to="body">
        <div
          v-if="hover"
          ref="tipRef"
          class="ar-stats-tip"
          :style="{ left: hover.x + 'px', top: hover.y + 'px', visibility: hover.ready ? 'visible' : 'hidden' }"
        >
          <div class="ar-stats-tip-header">
            <span>{{ hover.date }}</span>
            <span v-if="hoverDay">{{ metricText({ requests: hoverDay.requests, tokens: tokensOf(hoverDay) }) }}</span>
          </div>
          <div v-if="hoverDay" class="ar-stats-tip-summary">
            {{ t("commonApp.autoRoute.statsTooltipSummary", { requests: fmtExact(hoverDay.requests), tokens: fmtExact(tokensOf(hoverDay)) }) }}
          </div>
          <div v-for="group in hoverRows" :key="group.key" class="ar-stats-tip-group">
            <div class="ar-stats-tip-group-head">
              <span class="ar-stats-rank-name">
                <AgentIcon v-if="sourceAgent(group.key)" :src="AGENT_META[sourceAgent(group.key)].icon" :size="13" :alt="sourceLabel(group.key)" />
                <span>{{ sourceLabel(group.key) }}</span>
              </span>
              <span>{{ metricText(group) }}</span>
            </div>
            <div v-for="model in group.modelRows" :key="model.key" class="ar-stats-tip-line">
              <span class="ar-stats-rank-name">
                <BrandMark v-if="modelBrand(model.key)" :brand="modelBrand(model.key)" :name="modelLabel(model.key)" :size="12" class="ar-stats-model-mark" />
                <span>{{ modelLabel(model.key) }}</span>
              </span>
              <span>{{ metricText(model) }}</span>
            </div>
          </div>
        </div>
      </Teleport>
    </div>
  </Dialog>
</template>

<style scoped>
:global(.autoroute-stats-dialog.t-dialog--default) {
  max-width: calc(100vw - 32px);
}
:global(.autoroute-stats-dialog .t-dialog__body) {
  padding-top: 8px;
}

.ar-stats-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-height: min(74vh, 780px);
  overflow-y: auto;
  overflow-x: hidden;
  padding-right: 4px;
  color: var(--td-text-color-primary);
}

.ar-stats-load-error {
  padding: 8px 10px;
  border-radius: var(--td-radius-default);
  background: var(--td-error-color-1);
  color: var(--td-error-color-7);
  font-size: 12px;
}
:root[theme-mode="dark"] .ar-stats-load-error {
  background: var(--td-error-color-2);
  color: var(--td-error-color-5);
}

.ar-stats-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.ar-stats-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ar-stats-empty-wrap {
  padding: 36px 0;
  text-align: center;
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}

.ar-stats-summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
.ar-stats-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px;
  border-radius: var(--td-radius-default);
  background: var(--td-bg-color-container-hover);
  border: 1px solid var(--td-component-stroke);
}
.ar-stats-card-label {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}
.ar-stats-card-value {
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.ar-stats-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--td-radius-default);
  border: 1px solid var(--td-component-stroke);
  background: var(--td-bg-color-container);
  min-width: 0;
}
.ar-stats-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  min-height: 20px;
}
.ar-stats-section-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}
.ar-stats-section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--td-text-color-primary);
}
.ar-stats-section-hint {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}

/* ---------- 热力图 ---------- */
.ar-stats-heat-legend {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  color: var(--td-text-color-placeholder);
}
.ar-stats-heat-swatch {
  width: 11px;
  height: 11px;
  border-radius: 2px;
  display: inline-block;
}
.ar-stats-heatmap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.ar-stats-heat-months {
  display: flex;
  align-items: center;
}
.ar-stats-heat-label-space {
  width: 24px;
  flex-shrink: 0;
}
.ar-stats-heat-month-row {
  display: flex;
}
.ar-stats-heat-month {
  font-size: 11px;
  color: var(--td-text-color-placeholder);
  overflow: hidden;
  white-space: nowrap;
}
.ar-stats-heat-body {
  display: flex;
  gap: 4px;
  align-items: flex-start;
}
.ar-stats-heat-day-labels {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 20px;
  flex-shrink: 0;
}
.ar-stats-heat-day-labels span {
  height: 12px;
  line-height: 12px;
  font-size: 10px;
  color: var(--td-text-color-placeholder);
  display: flex;
  align-items: center;
}
.ar-stats-heat-grid {
  display: flex;
  gap: 3px;
  max-width: 100%;
}
.ar-stats-heat-week {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex-shrink: 0;
}
.ar-stats-heat-cell {
  width: 12px;
  height: 12px;
  border-radius: 2px;
  box-sizing: border-box;
  cursor: default;
  transition: outline 0.1s;
}
.ar-stats-heat-cell.level--1 {
  visibility: hidden;
}
.ar-stats-heat-cell.level-0,
.ar-stats-heat-swatch.level-0 {
  background: var(--td-bg-color-component);
}
.ar-stats-heat-cell.level-1,
.ar-stats-heat-swatch.level-1 {
  background: #9be9a8;
}
.ar-stats-heat-cell.level-2,
.ar-stats-heat-swatch.level-2 {
  background: #40c463;
}
.ar-stats-heat-cell.level-3,
.ar-stats-heat-swatch.level-3 {
  background: #30a14e;
}
.ar-stats-heat-cell.level-4,
.ar-stats-heat-swatch.level-4 {
  background: #216e39;
}
:root[theme-mode="dark"] .ar-stats-heat-cell.level-0,
:root[theme-mode="dark"] .ar-stats-heat-swatch.level-0 {
  background: var(--td-bg-color-component);
}
:root[theme-mode="dark"] .ar-stats-heat-cell.level-1,
:root[theme-mode="dark"] .ar-stats-heat-swatch.level-1 {
  background: #0e4429;
}
:root[theme-mode="dark"] .ar-stats-heat-cell.level-2,
:root[theme-mode="dark"] .ar-stats-heat-swatch.level-2 {
  background: #006d32;
}
:root[theme-mode="dark"] .ar-stats-heat-cell.level-3,
:root[theme-mode="dark"] .ar-stats-heat-swatch.level-3 {
  background: #26a641;
}
:root[theme-mode="dark"] .ar-stats-heat-cell.level-4,
:root[theme-mode="dark"] .ar-stats-heat-swatch.level-4 {
  background: #39d353;
}
.ar-stats-heat-cell:hover {
  outline: 1px solid var(--td-text-color-primary);
  outline-offset: 1px;
}

/* 热力图悬浮浮层：fixed 定位，挂在 body 之上，不受弹窗滚动裁切 */
.ar-stats-tip {
  position: fixed;
  z-index: 6000;
  box-sizing: border-box;
  width: max-content;
  min-width: 200px;
  max-width: min(360px, calc(100vw - 16px));
  padding: 8px 10px;
  border-radius: var(--td-radius-medium, 6px);
  color: #fff;
  background: var(--td-gray-color-13, #2c2c2c);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
  pointer-events: none;
  font-size: 12px;
}
.ar-stats-tip-header {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 4px;
  margin-bottom: 4px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
  font-weight: 600;
  white-space: nowrap;
}
.ar-stats-tip-summary {
  opacity: 0.72;
  font-size: 11px;
  margin-bottom: 4px;
  white-space: nowrap;
}
.ar-stats-tip-group + .ar-stats-tip-group {
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px dashed rgba(255, 255, 255, 0.14);
}
.ar-stats-tip-group-head,
.ar-stats-tip-line {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 14px;
  line-height: 1.8;
  white-space: nowrap;
}
.ar-stats-tip-group-head {
  font-weight: 600;
}
.ar-stats-tip-line {
  padding-left: 10px;
  opacity: 0.88;
}
.ar-stats-rank-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.ar-stats-model-mark {
  flex: 0 0 auto;
}

.ar-stats-table-wrap {
  overflow-x: auto;
  min-width: 0;
}
.ar-stats-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.ar-stats-table th,
.ar-stats-table td {
  padding: 7px 10px;
  text-align: right;
  white-space: nowrap;
  border-bottom: 1px solid var(--td-component-stroke);
}
.ar-stats-table th {
  font-weight: 500;
  color: var(--td-text-color-placeholder);
  background: var(--td-bg-color-container-hover);
}
.ar-stats-table th:first-child,
.ar-stats-table td:first-child {
  text-align: left;
}
.ar-stats-table tbody tr:last-child td {
  border-bottom: none;
}
.ar-stats-table tbody tr:hover td {
  background: var(--td-bg-color-container-hover);
}
.ar-stats-col-name {
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ar-stats-table-empty {
  padding: 18px 0;
  text-align: center;
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}

.ar-stats-legacy-hint {
  padding: 8px 10px;
  border-radius: var(--td-radius-default);
  background: var(--td-warning-color-1);
  color: var(--td-warning-color-7);
  font-size: 12px;
  line-height: 1.6;
}
:root[theme-mode="dark"] .ar-stats-legacy-hint {
  background: var(--td-bg-color-container-hover);
  color: var(--td-warning-color-5);
}

@media (max-width: 760px) {
  .ar-stats-summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
