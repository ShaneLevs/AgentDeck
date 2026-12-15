<script setup>
// 网关统计堆叠柱状图：展示方式对齐通用统计页的 UsageTokenChart。
// - 维度：来源（User-Agent 标签）/ 模型
// - 指标：Tokens / 调用次数
// - 分桶：≤30 天按天、≤180 天按周（周日对齐）、更久按月
// - 分类按区间总量排名前 10 单独着色，其余合并为「其他」
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Empty } from "tdesign-vue-next";
import { AGENT_META } from "../../../composables/agentMeta";
import { useUnitFormat } from "../../../composables/useUnitFormat";
import BrandMark from "../../../components/BrandMark.vue";
import AgentIcon from "../../../components/AgentIcon.vue";
import { modelBrandFromName } from "../../../utils/modelBrands";

const { t, locale } = useI18n();
const { formatStat } = useUnitFormat();

const props = defineProps({
  // [{ date: 'YYYY-MM-DD', sources: { label: value }, models: { name: value } }]，按日期升序
  days: { type: Array, default: () => [] },
  // 'source' | 'model'
  dimension: { type: String, default: "model" },
  // 'tokens' | 'requests'
  metric: { type: String, default: "tokens" },
  emptyDescription: { type: String, default: "" },
});

const MAX_SEGMENTS = 10;
const DAY_THRESHOLD_DAYS = 30;
const WEEK_THRESHOLD_DAYS = 180;
const MAX_X_LABELS = 10;

// 与通用统计页 UsageTokenChart 保持同一套低饱和配色
const PALETTE = [
  "#6366f1", "#14b8a6", "#f59e0b", "#ec4899", "#0ea5e9",
  "#8b5cf6", "#84cc16", "#ef4444", "#22c55e", "#f97316",
];
const OTHER_COLOR = "#94a3b8";
const OTHER_KEY = "__other";

const pad2 = (n) => String(n).padStart(2, "0");
const dateKeyOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseDate = (dateStr) => new Date(`${dateStr}T00:00:00`);
const formatCompact = (num) => formatStat(num, { decimals: "auto", trimZero: true });
const formatExact = (num) => (num || 0).toLocaleString(locale.value, { maximumFractionDigits: 0 });

const AGENT_ID_BY_LABEL = new Map(
  Object.entries(AGENT_META).map(([id, meta]) => [meta.name.toLowerCase(), id]),
);
const categoryLabel = (key) => {
  if (props.dimension === "source") {
    return key || t("commonApp.autoRoute.statsUnknownSource");
  }
  return key || t("commonApp.autoRoute.statsUnknownModel");
};
const sourceAgentOf = (key) => AGENT_ID_BY_LABEL.get(String(key || "").toLowerCase()) || "";
const legendIconOf = (key) => {
  if (props.dimension !== "source" || key === OTHER_KEY) return "";
  const id = sourceAgentOf(key);
  return id ? AGENT_META[id].icon : "";
};
const modelMarkOf = (key) =>
  props.dimension === "model" && key !== OTHER_KEY ? modelBrandFromName(key) : null;

// ==================== 时间分桶 ====================
const weekKeyOf = (dateStr) => {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() - d.getDay());
  return dateKeyOf(d);
};

const catsOf = (day) => {
  const raw = (props.dimension === "source" ? day.sources : day.models) || {};
  return Object.entries(raw).filter(([, value]) => value > 0);
};

const dataRange = computed(() => {
  const withData = props.days.filter((d) => catsOf(d).length > 0);
  if (!withData.length) return null;
  return { from: withData[0].date, to: withData[withData.length - 1].date };
});

const granularity = computed(() => {
  const range = dataRange.value;
  if (!range) return "day";
  const span = Math.round((parseDate(range.to) - parseDate(range.from)) / 864e5) + 1;
  if (span <= DAY_THRESHOLD_DAYS) return "day";
  if (span <= WEEK_THRESHOLD_DAYS) return "week";
  return "month";
});

const bucketKeyOf = (dateStr) => {
  if (granularity.value === "day") return dateStr;
  if (granularity.value === "week") return weekKeyOf(dateStr);
  return dateStr.slice(0, 7);
};

const shortDate = (date) => `${date.getMonth() + 1}/${date.getDate()}`;

const axisLabel = (key) => {
  if (granularity.value === "month") {
    return `${key.slice(0, 4)}/${Number(key.slice(5, 7))}`;
  }
  return shortDate(parseDate(key));
};

const bucketLabel = (key) => {
  if (granularity.value === "month") {
    return parseDate(`${key}-01`).toLocaleDateString(locale.value, { year: "numeric", month: "short" });
  }
  const start = parseDate(key);
  if (granularity.value === "day") {
    const weekday = start.toLocaleDateString(locale.value, { weekday: "short" });
    return `${start.toLocaleDateString(locale.value, { month: "short", day: "numeric" })} ${weekday}`;
  }
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return `${shortDate(start)} – ${shortDate(end)}`;
};

const rawBuckets = computed(() => {
  const range = dataRange.value;
  if (!range) return [];
  const map = new Map();
  const ensure = (key) => {
    if (!map.has(key)) map.set(key, { key, total: 0, cats: {} });
    return map.get(key);
  };
  const cursor = parseDate(range.from);
  const end = parseDate(range.to);
  if (granularity.value === "week") cursor.setDate(cursor.getDate() - cursor.getDay());
  if (granularity.value === "month") cursor.setDate(1);
  let guard = 0;
  while (cursor <= end && guard++ < 5000) {
    if (granularity.value === "day") {
      ensure(dateKeyOf(cursor));
      cursor.setDate(cursor.getDate() + 1);
    } else if (granularity.value === "week") {
      ensure(dateKeyOf(cursor));
      cursor.setDate(cursor.getDate() + 7);
    } else {
      ensure(`${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}`);
      cursor.setMonth(cursor.getMonth() + 1);
    }
  }
  for (const day of props.days) {
    const entries = catsOf(day);
    if (!entries.length) continue;
    const bucket = ensure(bucketKeyOf(day.date));
    for (const [key, value] of entries) {
      bucket.cats[key] = (bucket.cats[key] || 0) + value;
      bucket.total += value;
    }
  }
  return Array.from(map.values());
});

// ==================== 分类排名与图例 ====================
const categoryRank = computed(() => {
  const totals = new Map();
  for (const bucket of rawBuckets.value) {
    for (const [key, value] of Object.entries(bucket.cats)) {
      totals.set(key, (totals.get(key) || 0) + value);
    }
  }
  return Array.from(totals.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([key, value]) => ({ key, value, label: categoryLabel(key) }));
});

const rankIndexOf = (key) => categoryRank.value.findIndex((row) => row.key === key);

const segmentOf = (key, value) => {
  const index = rankIndexOf(key);
  const isOther = index < 0 || index >= MAX_SEGMENTS;
  return {
    key: isOther ? OTHER_KEY : key,
    order: isOther ? MAX_SEGMENTS + 1 : index,
    value,
    color: isOther ? OTHER_COLOR : PALETTE[index % PALETTE.length],
    label: isOther ? t("commonApp.autoRoute.statsOther") : categoryLabel(key),
  };
};

const maxBucketTotal = computed(() => rawBuckets.value.reduce((max, bucket) => Math.max(max, bucket.total), 0));

const niceStep = (value) => {
  if (!(value > 0)) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  const ratio = value / base;
  const multipliers = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const pick = multipliers.find((m) => ratio <= m) || 10;
  return pick * base;
};

const yAxis = computed(() => {
  const step = niceStep(maxBucketTotal.value / 4);
  const top = step * 4;
  return {
    top,
    ticks: [0, 1, 2, 3, 4].map((i) => ({
      value: step * i,
      text: formatCompact(step * i),
      pct: (step * i) / top * 100,
    })),
  };
});

// 柱：叠放段高度按该柱自身合计分摊，柱高按纵轴上限换算
const columns = computed(() => {
  const top = yAxis.value.top || 1;
  return rawBuckets.value.map((bucket) => {
    const merged = new Map();
    for (const [key, value] of Object.entries(bucket.cats)) {
      const seg = segmentOf(key, value);
      const current = merged.get(seg.key);
      if (current) current.value += seg.value;
      else merged.set(seg.key, seg);
    }
    const segments = Array.from(merged.values())
      .filter((seg) => seg.value > 0)
      .sort((a, b) => a.order - b.order);
    const segTotal = segments.reduce((sum, seg) => sum + seg.value, 0) || 1;
    return {
      key: bucket.key,
      total: bucket.total,
      totalText: formatExact(bucket.total),
      label: bucketLabel(bucket.key),
      axisLabel: axisLabel(bucket.key),
      heightPct: bucket.total / top * 100,
      segments: segments.map((seg) => ({ ...seg, heightPct: seg.value / segTotal * 100 })),
    };
  });
});

const xLabelStep = computed(() => Math.max(1, Math.ceil(columns.value.length / MAX_X_LABELS)));
const showXLabel = (index) => {
  const last = columns.value.length - 1;
  return index === last || (index % xLabelStep.value === 0 && last - index >= xLabelStep.value);
};

const legendRows = computed(() => {
  const rows = categoryRank.value
    .slice(0, MAX_SEGMENTS)
    .map((row, index) => ({ ...row, color: PALETTE[index % PALETTE.length] }));
  const rest = categoryRank.value.slice(MAX_SEGMENTS);
  if (rest.length) {
    rows.push({
      key: OTHER_KEY,
      label: t("commonApp.autoRoute.statsOther"),
      value: rest.reduce((sum, row) => sum + row.value, 0),
      color: OTHER_COLOR,
    });
  }
  return rows;
});

const legendTotal = computed(() => legendRows.value.reduce((sum, row) => sum + row.value, 0));
const legendMax = computed(() => legendRows.value[0]?.value || 1);
const legendValue = (value) => formatExact(value);
const legendShare = (value) =>
  legendTotal.value > 0 ? `${Math.round((value / legendTotal.value) * 100)}%` : "0%";
const legendIcon = (key) => legendIconOf(key);
const legendMark = (key) => modelMarkOf(key);
const legendLabel = (row) => (row.key === OTHER_KEY ? row.label : categoryLabel(row.key));

// ==================== 悬浮提示 ====================
const TIP_WIDTH = 230;
const TIP_PADDING_Y = 8;
const TIP_LINE_HEIGHT = 21.6;
const TIP_HEADER_HEIGHT = 30;

const tipHeightOf = (col, focusKey) =>
  TIP_PADDING_Y * 2 + TIP_HEADER_HEIGHT +
  (focusKey ? TIP_LINE_HEIGHT : col.segments.length * TIP_LINE_HEIGHT);

const plotRef = ref(null);
const hover = ref(null); // { col, x, y, focusKey }
const focusKey = computed(() => hover.value?.focusKey || "");
const focusSegment = computed(() => {
  if (!hover.value || !focusKey.value) return null;
  return hover.value.col.segments.find((seg) => seg.key === focusKey.value) || null;
});

const showTip = (col, segKey, event) => {
  if (!col.segments.length) {
    hover.value = null;
    return;
  }
  const plotRect = plotRef.value?.getBoundingClientRect();
  if (!plotRect) return;
  const columnEl = event.currentTarget.closest?.(".ar-chart-col") || event.currentTarget;
  const colRect = columnEl.getBoundingClientRect();
  const half = TIP_WIDTH / 2;
  const centerX = colRect.left - plotRect.left + colRect.width / 2;
  const tipHeight = tipHeightOf(col, segKey);
  const pointerY = Math.min(Math.max(event.clientY - plotRect.top, 4), plotRect.height - 4);
  const placeBelow = pointerY - tipHeight - 10 < 0;
  const top = placeBelow
    ? Math.min(pointerY, Math.max(plotRect.height - tipHeight - 8, 4))
    : pointerY - tipHeight - 10;
  hover.value = {
    col,
    focusKey: segKey || "",
    x: Math.min(Math.max(centerX, half + 4), plotRect.width - half - 4),
    y: top,
  };
};

const hideTip = () => {
  hover.value = null;
};

watch(
  () => [props.dimension, props.metric, props.days],
  () => {
    hover.value = null;
  },
);
</script>

<template>
  <div v-if="!columns.length" class="ar-chart-empty">
    <Empty :description="emptyDescription" size="small" />
  </div>
  <div v-else class="ar-chart">
    <div class="ar-chart-canvas">
      <div ref="plotRef" class="ar-chart-plot" @mouseleave="hideTip">
        <div
          v-for="tick in yAxis.ticks"
          :key="tick.text + tick.pct"
          class="ar-chart-gridline"
          :style="{ bottom: tick.pct + '%' }"
        >
          <span class="ar-chart-gridlabel">{{ tick.text }}</span>
        </div>
        <div class="ar-chart-columns">
          <div
            v-for="(col, index) in columns"
            :key="col.key + index"
            class="ar-chart-col"
            @mouseenter="showTip(col, '', $event)"
          >
            <div
              class="ar-chart-stack"
              :style="{ height: col.heightPct + '%' }"
              @mouseleave="showTip(col, '', $event)"
            >
              <div
                v-for="seg in col.segments"
                :key="seg.key"
                class="ar-chart-seg"
                :data-cat="seg.key"
                :class="{ 'is-dim': focusKey && seg.key !== focusKey }"
                :style="{ height: seg.heightPct + '%', background: seg.color }"
                @mouseenter="showTip(col, seg.key, $event)"
              ></div>
            </div>
          </div>
        </div>

        <div
          v-if="hover"
          class="ar-chart-tip"
          :style="{ left: hover.x + 'px', top: hover.y + 'px', width: TIP_WIDTH + 'px' }"
        >
          <div class="ar-chart-tip-header">
            <span>{{ hover.col.label }}</span>
            <span>{{ hover.col.totalText }}</span>
          </div>
          <template v-if="focusSegment">
            <div class="ar-chart-tip-line">
              <span class="ar-chart-tip-dot" :style="{ background: focusSegment.color }"></span>
              <AgentIcon
                v-if="dimension === 'source' && focusSegment.key !== '__other' && sourceAgentOf(focusSegment.key)"
                :src="AGENT_META[sourceAgentOf(focusSegment.key)].icon"
                :size="14"
                class="ar-chart-tip-mark"
                :alt="focusSegment.label"
              />
              <BrandMark
                v-else-if="modelMarkOf(focusSegment.key)"
                :brand="modelMarkOf(focusSegment.key)"
                :name="focusSegment.label"
                :size="14"
                class="ar-chart-tip-mark"
              />
              <span class="ar-chart-tip-name">{{ focusSegment.label }}</span>
              <span class="ar-chart-tip-value">{{ formatExact(focusSegment.value) }}</span>
            </div>
          </template>
          <template v-else>
            <div v-for="seg in hover.col.segments" :key="seg.key" class="ar-chart-tip-line">
              <span class="ar-chart-tip-dot" :style="{ background: seg.color }"></span>
              <AgentIcon
                v-if="dimension === 'source' && seg.key !== '__other' && sourceAgentOf(seg.key)"
                :src="AGENT_META[sourceAgentOf(seg.key)].icon"
                :size="14"
                class="ar-chart-tip-mark"
                :alt="seg.label"
              />
              <BrandMark
                v-else-if="modelMarkOf(seg.key)"
                :brand="modelMarkOf(seg.key)"
                :name="seg.label"
                :size="14"
                class="ar-chart-tip-mark"
              />
              <span class="ar-chart-tip-name">{{ seg.label }}</span>
              <span class="ar-chart-tip-value">{{ formatExact(seg.value) }}</span>
            </div>
          </template>
        </div>
      </div>

      <div class="ar-chart-xaxis">
        <span v-for="(col, index) in columns" :key="col.key + index" class="ar-chart-xlabel">{{ showXLabel(index) ? col.axisLabel : "" }}</span>
      </div>
    </div>

    <div class="ar-chart-legend">
      <div
        v-for="row in legendRows"
        :key="row.key"
        class="ar-chart-legend-row"
        :class="{ 'is-dim': focusKey && row.key !== focusKey }"
      >
        <div class="ar-chart-legend-main">
          <div class="ar-chart-legend-head">
            <span class="ar-chart-legend-label">
              <AgentIcon
                v-if="legendIcon(row.key)"
                :src="legendIcon(row.key)"
                :size="16"
                :alt="legendLabel(row)"
              />
              <BrandMark
                v-else-if="legendMark(row.key)"
                :brand="legendMark(row.key)"
                :name="legendLabel(row)"
                :size="14"
                class="ar-chart-legend-mark"
              />
              <span
                v-else-if="dimension === 'source'"
                class="ar-chart-legend-dot"
                :style="{ background: row.color }"
              ></span>
              <span class="ar-chart-legend-name" :title="legendLabel(row)">{{ legendLabel(row) }}</span>
            </span>
            <span class="ar-chart-legend-value">
              {{ legendValue(row.value) }}
              <span class="ar-chart-legend-share">{{ legendShare(row.value) }}</span>
            </span>
          </div>
          <div class="ar-chart-legend-track">
            <div
              class="ar-chart-legend-fill"
              :style="{ width: (row.value / legendMax * 100) + '%', background: row.color }"
            ></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ar-chart-empty {
  padding: 20px 0;
}

/* 左：堆叠柱状图（固定高度） 右：图例（可滚动） */
.ar-chart {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 34%);
  gap: 20px;
  align-items: stretch;
}

@media (max-width: 860px) {
  .ar-chart {
    grid-template-columns: minmax(0, 1fr) minmax(220px, 40%);
    gap: 12px;
  }
}

.ar-chart-canvas {
  min-width: 0;
}

.ar-chart-plot {
  position: relative;
  height: 280px;
  padding-left: 52px;
}

.ar-chart-gridline {
  position: absolute;
  left: 52px;
  right: 0;
  border-top: 1px dashed var(--td-component-stroke);
}

.ar-chart-gridlabel {
  position: absolute;
  left: -52px;
  top: -8px;
  width: 46px;
  text-align: right;
  font-size: 11px;
  line-height: 16px;
  color: var(--td-text-color-placeholder);
}

.ar-chart-columns {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: 6px;
  height: 100%;
}

.ar-chart-col {
  flex: 1 1 0;
  min-width: 2px;
  max-width: 30px;
  height: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  cursor: default;
}

.ar-chart-stack {
  width: 100%;
  max-width: 18px;
  display: flex;
  flex-direction: column-reverse;
  min-height: 1px;
  border-radius: 2px 2px 0 0;
  overflow: hidden;
}

.ar-chart-seg {
  width: 100%;
  min-height: 1px;
  box-sizing: border-box;
  transition: opacity 0.15s ease, filter 0.15s ease;
}

.ar-chart-seg.is-dim {
  opacity: 0.2;
  filter: grayscale(1);
}

.ar-chart-seg:not(:last-child) {
  border-top: 1px solid var(--td-bg-color-container);
}

.ar-chart-xaxis {
  display: flex;
  justify-content: center;
  gap: 6px;
  padding-left: 52px;
  margin-top: 6px;
}

.ar-chart-xlabel {
  flex: 1 1 0;
  min-width: 0;
  max-width: 30px;
  font-size: 11px;
  text-align: center;
  color: var(--td-text-color-placeholder);
  white-space: nowrap;
  overflow: visible;
}

.ar-chart-legend {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 280px;
  overflow-y: auto;
  padding-right: 4px;
}

.ar-chart-legend-row {
  display: block;
  transition: opacity 0.15s ease;
}

.ar-chart-legend-row.is-dim {
  opacity: 0.38;
}

.ar-chart-legend-dot {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  flex-shrink: 0;
}

.ar-chart-legend-mark {
  flex: 0 0 auto;
}

.ar-chart-legend-main {
  width: 100%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ar-chart-legend-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ar-chart-legend-label {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.ar-chart-legend-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--td-text-color-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ar-chart-legend-value {
  font-size: 13px;
  font-weight: 600;
  color: var(--td-text-color-primary);
  white-space: nowrap;
}

.ar-chart-legend-share {
  margin-left: 4px;
  font-size: 11px;
  font-weight: 400;
  color: var(--td-text-color-placeholder);
}

.ar-chart-legend-track {
  height: 6px;
  border-radius: 3px;
  background: var(--td-bg-color-component);
  overflow: hidden;
}

.ar-chart-legend-fill {
  height: 100%;
  border-radius: 3px;
  min-width: 2px;
}

/* Tooltip：自绘浮层，定位在柱顶上方 */
.ar-chart-tip {
  position: absolute;
  z-index: 10;
  box-sizing: border-box;
  pointer-events: none;
  transform: translateX(-50%);
  padding: 8px 10px;
  border-radius: var(--td-radius-medium, 6px);
  color: #fff;
  background: var(--td-gray-color-13, #2c2c2c);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
}

.ar-chart-tip-header {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 6px;
  padding-bottom: 4px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
  font-size: 12px;
  font-weight: 600;
}

.ar-chart-tip-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 1.8;
}

.ar-chart-tip-dot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex-shrink: 0;
}

.ar-chart-tip-mark {
  flex: 0 0 auto;
}

.ar-chart-tip-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ar-chart-tip-value {
  font-variant-numeric: tabular-nums;
  opacity: 0.85;
}
</style>
