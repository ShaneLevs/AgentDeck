<script setup>
// 网关详细统计弹窗：按日期 → 来源 → 模型展示历史用量。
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
const shortDate = (key) => {
  const d = parseDateKey(key);
  return `${d.getMonth() + 1}/${d.getDate()}`;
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
const pctText = (value, total) => {
  if (!total) return "0%";
  const p = (value / total) * 100;
  return (p >= 10 ? Math.round(p) : Math.round(p * 10) / 10) + "%";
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
const pinnedDay = ref("");
const hoveredBucket = ref(null);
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

// ==================== 来源 / 模型聚合 ====================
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

const rangeSourceRows = computed(() => buildSourceRows(rangeDays.value));
const rangeModelRows = computed(() => {
  const models = new Map();
  for (const [, day] of rangeDays.value) {
    if (!day || !day.sources) continue;
    for (const sourceStat of Object.values(day.sources)) {
      for (const [modelKey, modelStat] of Object.entries((sourceStat && sourceStat.models) || {})) {
        if (!modelStat) continue;
        let counts = models.get(modelKey);
        if (!counts) {
          counts = emptyCounts();
          models.set(modelKey, counts);
        }
        addCounts(counts, modelStat);
      }
    }
  }
  return [...models.entries()].map(([key, counts]) => rowFromCounts(key, counts)).sort(sortByMetric);
});

const rangeBreakdownRequests = computed(() => rangeSourceRows.value.reduce((sum, row) => sum + row.requests, 0));
// 旧版每日档只有顶层总量、没有 sources；只要区间内总量大于分层明细之和即提示
const hasLegacyRange = computed(() => rangeSummary.value.requests > rangeBreakdownRequests.value);
const rangeSourceTotal = computed(() => rangeSourceRows.value.reduce((sum, row) => sum + row.value, 0));
const rangeModelTotal = computed(() => rangeModelRows.value.reduce((sum, row) => sum + row.value, 0));
const maxRowValue = (rows) => Math.max(1, ...rows.map((row) => row.value));
const sourceMax = computed(() => maxRowValue(rangeSourceRows.value));
const modelMax = computed(() => maxRowValue(rangeModelRows.value));
const barWidth = (value, max) => (value > 0 ? `${Math.max(2, (value / max) * 100)}%` : "0%");
const metricText = (row) => (metric.value === "requests"
  ? t("commonApp.autoRoute.statsCalls", { count: fmtExact(row.requests) })
  : t("commonApp.autoRoute.statsTokensValue", { value: fmtCompact(row.tokens) }));
const secondaryMetricText = (row) => (metric.value === "requests"
  ? t("commonApp.autoRoute.statsTokensValue", { value: fmtCompact(row.tokens) })
  : t("commonApp.autoRoute.statsCalls", { count: fmtExact(row.requests) }));

const pinnedData = computed(() => (pinnedDay.value ? daysByDate.value.get(pinnedDay.value) || null : null));
const pinnedSourceRows = computed(() => (
  pinnedDay.value ? buildSourceRows([[pinnedDay.value, pinnedData.value || {}]]) : []
));
const detailSourceRows = computed(() => (pinnedDay.value ? pinnedSourceRows.value : rangeSourceRows.value));
const detailHasLegacy = computed(() => {
  if (!pinnedDay.value) return hasLegacyRange.value;
  const requests = Number(pinnedData.value && pinnedData.value.requests) || 0;
  return requests > pinnedSourceRows.value.reduce((sum, row) => sum + row.requests, 0);
});
const togglePinnedDay = (date) => {
  if (!date) return;
  const day = daysByDate.value.get(date);
  if (!day || !(Number(day.requests) > 0)) return;
  pinnedDay.value = pinnedDay.value === date ? "" : date;
};

watch([range, metric], () => {
  hoveredBucket.value = null;
});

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
      hasData: requests > 0,
      level: 0,
    });
    if (week.length === 7) {
      all.push(week);
      week = [];
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  if (week.length) {
    while (week.length < 7) week.push({ date: "", requests: 0, tokens: 0, value: 0, hasData: false, level: -1 });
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

// ==================== 每日柱状图 ====================
const bucketRange = computed(() => {
  const today = dateKeyOf(new Date());
  let from = rangeFromKey.value;
  if (range.value === "all") {
    const dates = [...daysByDate.value.entries()]
      .filter(([, day]) => (Number(day.requests) || 0) > 0)
      .map(([date]) => date)
      .sort();
    from = dates[0] || "";
  }
  if (!from) return null;
  if (from > today) return null;
  const span = Math.round((parseDateKey(today) - parseDateKey(from)) / 864e5) + 1;
  const granularity = span <= 31 ? "day" : span <= 180 ? "week" : "month";
  return { from, to: today, granularity, span };
});

const weekStartKey = (dateKey) => {
  const d = parseDateKey(dateKey);
  d.setDate(d.getDate() - d.getDay());
  return dateKeyOf(d);
};

const dailyBuckets = computed(() => {
  const cfg = bucketRange.value;
  if (!cfg) return [];
  const { from, to, granularity } = cfg;
  const map = new Map();
  const buckets = [];
  const ensure = (key, axisLabel, rangeLabel) => {
    const bucket = { key, axisLabel, rangeLabel, counts: emptyCounts(), showLabel: false };
    map.set(key, bucket);
    buckets.push(bucket);
    return bucket;
  };
  const cursor = parseDateKey(from);
  if (granularity === "week") cursor.setDate(cursor.getDate() - cursor.getDay());
  if (granularity === "month") cursor.setDate(1);
  let guard = 0;
  while (dateKeyOf(cursor) <= to && guard++ < 5000) {
    if (granularity === "day") {
      const key = dateKeyOf(cursor);
      ensure(key, shortDate(key), key);
      cursor.setDate(cursor.getDate() + 1);
    } else if (granularity === "week") {
      const key = dateKeyOf(cursor);
      const end = new Date(cursor);
      end.setDate(end.getDate() + 6);
      const endKey = dateKeyOf(end) > to ? to : dateKeyOf(end);
      ensure(key, shortDate(key), `${key} ~ ${endKey}`);
      cursor.setDate(cursor.getDate() + 7);
    } else {
      const y = cursor.getFullYear();
      const m = cursor.getMonth();
      const key = `${y}-${pad2(m + 1)}`;
      ensure(key, `${y}/${m + 1}`, key);
      cursor.setMonth(cursor.getMonth() + 1);
    }
  }
  for (const [date, day] of rangeDays.value) {
    if (date < from || date > to) continue;
    let key;
    if (granularity === "day") key = date;
    else if (granularity === "week") key = weekStartKey(date);
    else key = date.slice(0, 7);
    const bucket = map.get(key);
    if (bucket) addCounts(bucket.counts, day);
  }
  const rows = buckets.map((bucket) => {
    const row = rowFromCounts(bucket.key, bucket.counts);
    return { ...row, axisLabel: bucket.axisLabel, rangeLabel: bucket.rangeLabel, showLabel: false };
  });
  const labelStep = Math.max(1, Math.ceil(rows.length / 6));
  rows.forEach((row, index) => {
    row.showLabel = index === 0 || index === rows.length - 1 || index % labelStep === 0;
  });
  // 最后一个标签与倒数第二个太近时只保留最后一个，避免窄窗口重叠
  if (rows.length > 1) {
    for (let i = rows.length - 2; i >= 0; i--) {
      if (rows[i].showLabel && rows.length - 1 - i < Math.max(1, Math.ceil(labelStep / 2))) {
        rows[i].showLabel = false;
      }
    }
  }
  return rows;
});

const dailyMaxValue = computed(() => Math.max(1, ...dailyBuckets.value.map((row) => row.value)));
const dailyHasData = computed(() => dailyBuckets.value.some((row) => row.requests > 0));
const chartTicks = computed(() => {
  const max = dailyMaxValue.value;
  return [
    { pct: 100, label: fmtCompact(max) },
    { pct: 50, label: fmtCompact(max / 2) },
    { pct: 0, label: "0" },
  ];
});
const dailyBarHeight = (row) => (row.value > 0 ? `${Math.max(2, (row.value / dailyMaxValue.value) * 100)}%` : "0%");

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
      pinnedDay.value = "";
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
      hoveredBucket.value = null;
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
                      :class="[
                        'ar-stats-heat-cell',
                        `level-${cell.level}`,
                        { 'is-pinned': pinnedDay === cell.date, 'is-clickable': cell.hasData },
                      ]"
                      @mouseenter="showHeatTip(cell, $event)"
                      @mouseleave="hideHeatTip"
                      @click="togglePinnedDay(cell.date)"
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
            <span class="ar-stats-section-title">{{ t("commonApp.autoRoute.statsDailyTitle") }}</span>
            <span class="ar-stats-chart-info">
              <template v-if="hoveredBucket">
                {{ hoveredBucket.rangeLabel }} · {{ metricText(hoveredBucket) }} · {{ secondaryMetricText(hoveredBucket) }}
              </template>
              <template v-else>{{ rangeSpanText }}</template>
            </span>
          </div>
          <div v-if="!dailyHasData" class="ar-stats-chart-empty">{{ t("commonApp.autoRoute.statsNoData") }}</div>
          <div v-else class="ar-stats-daily-chart">
            <div class="ar-stats-daily-plot">
              <template v-for="tick in chartTicks" :key="tick.pct">
                <div class="ar-stats-daily-gridline" :style="{ top: tick.pct === 0 ? 'calc(100% - 1px)' : `${100 - tick.pct}%` }"></div>
                <div class="ar-stats-daily-gridlabel" :style="{ top: tick.pct === 0 ? 'calc(100% - 9px)' : `calc(${100 - tick.pct}% - 8px)` }">
                  {{ tick.label }}
                </div>
              </template>
              <div class="ar-stats-daily-bars">
                <div
                  v-for="bucket in dailyBuckets"
                  :key="bucket.key"
                  class="ar-stats-daily-col"
                  @mouseenter="hoveredBucket = bucket"
                  @mouseleave="hoveredBucket = null"
                >
                  <div
                    class="ar-stats-daily-bar"
                    :class="{ 'is-hovered': hoveredBucket && hoveredBucket.key === bucket.key }"
                    :style="{ height: dailyBarHeight(bucket) }"
                  ></div>
                </div>
              </div>
            </div>
            <div class="ar-stats-daily-xaxis">
              <div v-for="bucket in dailyBuckets" :key="bucket.key" class="ar-stats-daily-xlabel">
                <span v-if="bucket.showLabel">{{ bucket.axisLabel }}</span>
              </div>
            </div>
          </div>
        </section>

        <div class="ar-stats-two-col">
          <section class="ar-stats-section">
            <div class="ar-stats-section-head">
              <span class="ar-stats-section-title">{{ t("commonApp.autoRoute.statsBySource") }}</span>
              <span class="ar-stats-section-hint">{{ rangeSpanText }}</span>
            </div>
            <div v-if="!rangeSourceRows.length" class="ar-stats-chart-empty">
              {{ hasLegacyRange ? t("commonApp.autoRoute.statsLegacyHint") : t("commonApp.autoRoute.statsNoData") }}
            </div>
            <div v-else class="ar-stats-rank-list">
              <div v-for="row in rangeSourceRows" :key="row.key" class="ar-stats-rank-row" :title="`${sourceLabel(row.key)} · ${fmtExact(row.requests)} · ${fmtExact(row.tokens)} Tokens`">
                <div class="ar-stats-rank-head">
                  <span class="ar-stats-rank-name">
                    <AgentIcon v-if="sourceAgent(row.key)" :src="AGENT_META[sourceAgent(row.key)].icon" :size="14" :alt="sourceLabel(row.key)" />
                    <span class="ar-stats-rank-text">{{ sourceLabel(row.key) }}</span>
                  </span>
                  <span class="ar-stats-rank-value">{{ metricText(row) }}<span class="ar-stats-rank-share">{{ pctText(row.value, rangeSourceTotal) }}</span></span>
                </div>
                <div class="ar-stats-rank-track">
                  <div class="ar-stats-rank-fill" :style="{ width: barWidth(row.value, sourceMax) }"></div>
                </div>
                <div class="ar-stats-rank-sub">{{ secondaryMetricText(row) }}</div>
              </div>
            </div>
          </section>

          <section class="ar-stats-section">
            <div class="ar-stats-section-head">
              <span class="ar-stats-section-title">{{ t("commonApp.autoRoute.statsByModel") }}</span>
              <span class="ar-stats-section-hint">{{ rangeSpanText }}</span>
            </div>
            <div v-if="!rangeModelRows.length" class="ar-stats-chart-empty">
              {{ hasLegacyRange ? t("commonApp.autoRoute.statsLegacyHint") : t("commonApp.autoRoute.statsNoData") }}
            </div>
            <div v-else class="ar-stats-rank-list">
              <div v-for="row in rangeModelRows" :key="row.key" class="ar-stats-rank-row" :title="`${modelLabel(row.key)} · ${fmtExact(row.requests)} · ${fmtExact(row.tokens)} Tokens`">
                <div class="ar-stats-rank-head">
                  <span class="ar-stats-rank-name">
                    <BrandMark v-if="modelBrand(row.key)" :brand="modelBrand(row.key)" :name="modelLabel(row.key)" :size="14" class="ar-stats-model-mark" />
                    <span class="ar-stats-rank-text">{{ modelLabel(row.key) }}</span>
                  </span>
                  <span class="ar-stats-rank-value">{{ metricText(row) }}<span class="ar-stats-rank-share">{{ pctText(row.value, rangeModelTotal) }}</span></span>
                </div>
                <div class="ar-stats-rank-track">
                  <div class="ar-stats-rank-fill" :style="{ width: barWidth(row.value, modelMax) }"></div>
                </div>
                <div class="ar-stats-rank-sub">{{ secondaryMetricText(row) }}</div>
              </div>
            </div>
          </section>
        </div>

        <section class="ar-stats-section">
          <div class="ar-stats-section-head">
            <span class="ar-stats-section-title">
              {{ pinnedDay ? t("commonApp.autoRoute.statsDayBreakdownTitle", { date: pinnedDay }) : t("commonApp.autoRoute.statsBreakdownTitle") }}
            </span>
            <Button v-if="pinnedDay" size="small" variant="text" @click="pinnedDay = ''">
              {{ t("commonApp.autoRoute.statsShowRange") }}
            </Button>
          </div>
          <div v-if="!detailSourceRows.length" class="ar-stats-chart-empty">
            {{ detailHasLegacy ? t("commonApp.autoRoute.statsLegacyHint") : t("commonApp.autoRoute.statsNoData") }}
          </div>
          <div v-else class="ar-stats-detail-grid">
            <div v-for="group in detailSourceRows" :key="group.key" class="ar-stats-detail-card">
              <div class="ar-stats-detail-head">
                <span class="ar-stats-rank-name">
                  <AgentIcon v-if="sourceAgent(group.key)" :src="AGENT_META[sourceAgent(group.key)].icon" :size="15" :alt="sourceLabel(group.key)" />
                  <span class="ar-stats-rank-text">{{ sourceLabel(group.key) }}</span>
                </span>
                <span class="ar-stats-detail-total">{{ metricText(group) }}</span>
              </div>
              <div class="ar-stats-detail-meta">
                {{ successRateText(group) }} · {{ cacheHitText(group) }}
              </div>
              <div v-if="!group.modelRows.length" class="ar-stats-detail-empty">{{ t("commonApp.autoRoute.statsNoData") }}</div>
              <div v-for="model in group.modelRows" :key="model.key" class="ar-stats-detail-line">
                <span class="ar-stats-rank-name">
                  <BrandMark v-if="modelBrand(model.key)" :brand="modelBrand(model.key)" :name="modelLabel(model.key)" :size="13" class="ar-stats-model-mark" />
                  <span class="ar-stats-rank-text" :title="modelLabel(model.key)">{{ modelLabel(model.key) }}</span>
                </span>
                <span class="ar-stats-detail-value">
                  {{ metricText(model) }}
                  <span class="ar-stats-detail-sub">{{ secondaryMetricText(model) }}</span>
                </span>
              </div>
            </div>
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
.ar-stats-section-hint,
.ar-stats-chart-info {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
}
.ar-stats-chart-info {
  font-variant-numeric: tabular-nums;
}
.ar-stats-chart-empty {
  padding: 18px 0;
  font-size: 12px;
  text-align: center;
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
.ar-stats-heat-cell.is-clickable {
  cursor: pointer;
}
.ar-stats-heat-cell:hover {
  outline: 1px solid var(--td-text-color-primary);
  outline-offset: 1px;
}
.ar-stats-heat-cell.is-pinned {
  outline: 2px solid var(--td-text-color-primary);
  outline-offset: 1px;
}

/* 悬浮浮层采用 fixed 定位，挂在 body 之上，不受弹窗滚动裁切 */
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

/* ---------- 每日柱状图 ---------- */
.ar-stats-daily-chart {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ar-stats-daily-plot {
  position: relative;
  height: 184px;
  padding-left: 48px;
}
.ar-stats-daily-gridline {
  position: absolute;
  left: 48px;
  right: 0;
  border-top: 1px dashed var(--td-component-stroke);
  pointer-events: none;
}
.ar-stats-daily-gridlabel {
  position: absolute;
  left: 0;
  width: 42px;
  text-align: right;
  font-size: 11px;
  line-height: 16px;
  color: var(--td-text-color-placeholder);
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.ar-stats-daily-bars {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: flex-end;
  gap: 4px;
  height: 100%;
}
.ar-stats-daily-col {
  flex: 1 1 0;
  min-width: 2px;
  height: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  cursor: default;
}
.ar-stats-daily-bar {
  width: 100%;
  max-width: 28px;
  min-height: 1px;
  border-radius: 3px 3px 0 0;
  background: var(--td-success-color);
  opacity: 0.82;
  transition: opacity 0.12s ease, filter 0.12s ease;
}
.ar-stats-daily-col:hover .ar-stats-daily-bar,
.ar-stats-daily-bar.is-hovered {
  opacity: 1;
  filter: brightness(1.08);
}
.ar-stats-daily-xaxis {
  display: flex;
  gap: 4px;
  padding-left: 48px;
  min-height: 16px;
}
.ar-stats-daily-xlabel {
  flex: 1 1 0;
  min-width: 0;
  font-size: 11px;
  color: var(--td-text-color-placeholder);
  text-align: center;
  white-space: nowrap;
  overflow: visible;
  font-variant-numeric: tabular-nums;
}

/* ---------- 来源 / 模型排行 ---------- */
.ar-stats-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.ar-stats-rank-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 280px;
  overflow-y: auto;
  padding-right: 2px;
}
.ar-stats-rank-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.ar-stats-rank-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.ar-stats-rank-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  color: var(--td-text-color-primary);
}
.ar-stats-rank-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ar-stats-model-mark {
  flex: 0 0 auto;
}
.ar-stats-rank-value {
  flex-shrink: 0;
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ar-stats-rank-share {
  margin-left: 6px;
  font-weight: 400;
  font-size: 11px;
  color: var(--td-text-color-placeholder);
}
.ar-stats-rank-track {
  height: 6px;
  border-radius: 3px;
  background: var(--td-bg-color-component);
  overflow: hidden;
}
.ar-stats-rank-fill {
  height: 100%;
  border-radius: 3px;
  background: var(--td-success-color);
  opacity: 0.82;
  transition: width 0.25s ease;
}
.ar-stats-rank-sub {
  font-size: 11px;
  color: var(--td-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}

/* ---------- 来源 × 模型明细 ---------- */
.ar-stats-detail-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 10px;
}
.ar-stats-detail-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: var(--td-radius-default);
  background: var(--td-bg-color-container-hover);
  border: 1px solid var(--td-component-stroke);
  min-width: 0;
}
.ar-stats-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.ar-stats-detail-head .ar-stats-rank-name {
  font-weight: 600;
}
.ar-stats-detail-total {
  flex-shrink: 0;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ar-stats-detail-meta {
  font-size: 11px;
  color: var(--td-text-color-placeholder);
  font-variant-numeric: tabular-nums;
}
.ar-stats-detail-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 5px;
  border-top: 1px solid var(--td-component-stroke);
  min-width: 0;
}
.ar-stats-detail-line .ar-stats-rank-name {
  font-size: 12px;
  flex: 1 1 auto;
}
.ar-stats-detail-value {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  flex-shrink: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ar-stats-detail-sub {
  font-size: 10px;
  color: var(--td-text-color-placeholder);
}
.ar-stats-detail-empty {
  font-size: 12px;
  color: var(--td-text-color-placeholder);
  padding: 4px 0;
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
  .ar-stats-two-col {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
