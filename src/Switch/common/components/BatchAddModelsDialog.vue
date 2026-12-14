<script setup>
import { ref, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { Button, Input, Dialog, MessagePlugin } from "tdesign-vue-next";
import { CheckIcon, RefreshIcon } from "tdesign-icons-vue-next";
import BrandMark from "../../../components/BrandMark.vue";
import ModelLabel from "../../../components/ModelLabel.vue";
import { MODEL_EFFORT_OPTIONS } from "../../../constants";
import { findModelPreset, getPresetValues } from "../../../utils/modelPresets";
import { modelBrandById } from "../../../utils/modelBrands";

const { t } = useI18n();

// 批量添加模型弹窗：拉取供应商全部模型 → 一行一个标签，点击选中 → 一次性写入。
// 模型基础配置不用手填：命中本地预设时按预设自动补齐（与单个添加弹窗的回填口径一致）。
const props = defineProps({
  visible: { type: Boolean, default: false },
  // 目标供应商对象（含 baseUrl / apiKey / models）
  provider: { type: Object, default: null },
});
const emit = defineEmits(["update:visible", "added"]);

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit("update:visible", v),
});

const batchModels = ref([]);          // 拉取到的全部模型（含可选的 name/上下文等元信息）
const batchLoading = ref(false);
const batchError = ref("");
const batchSelected = ref([]);        // 已选中的模型 ID（按点击顺序）
const batchEdits = ref({});           // 模型 ID → 按预设自动填好的模型配置
const batchSubmitting = ref(false);
const batchFilter = ref('');          // 列表过滤关键字（模型 ID / 拉取名称）
const presetMatchedCount = ref(0);    // 本次拉取中命中本地预设的行数

const emptyCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const DEFAULT_BATCH_EDIT = () => ({
  name: '', input: ['text'], output: ['text'], contextWindow: 0, maxInputTokens: 0,
  maxTokens: 0, reasoning: false, reasoningEfforts: [], capabilities: [], cost: emptyCost(),
});

// 自动配置：预设优先；接口返回的元信息优先于预设的空值（供应商更了解自己下发的模型）
const ensureBatchEdit = (m) => {
  if (batchEdits.value[m.id]) return;
  const presetResult = findModelPreset(m.id);
  // 歧义结果只有 candidates、没有 preset，必须先判掉再取值。
  const preset = presetResult && !presetResult.ambiguous
    ? getPresetValues(presetResult.preset, presetResult.contextWindowOverride)
    : null;
  if (preset) presetMatchedCount.value += 1;
  const effortValues = new Set(MODEL_EFFORT_OPTIONS.map(option => option.value));
  batchEdits.value[m.id] = {
    // 显示名优先取预设名：接口返回的 name 常常就是模型 ID，直接当显示名没有意义
    name: preset?.name || (m.name && m.name !== m.id ? m.name : ''),
    input: preset?.input?.length ? [...preset.input] : ['text'],
    output: preset?.output?.length ? [...preset.output] : ['text'],
    contextWindow: m.contextWindow || preset?.contextWindow || 0,
    maxInputTokens: m.maxInputTokens || preset?.maxInputTokens || 0,
    maxTokens: m.maxTokens || preset?.maxTokens || 0,
    reasoning: !!(m.reasoning || preset?.reasoning),
    // 与单个添加弹窗一致：只保留下拉里认识的档位
    reasoningEfforts: (preset?.reasoningEfforts || []).filter(level => effortValues.has(level)),
    capabilities: preset?.capabilities ? [...preset.capabilities] : [],
    cost: preset?.cost ? { ...preset.cost } : emptyCost(),
  };
};

const fetchBatchModels = async () => {
  const prov = props.provider;
  if (!prov || !prov.baseUrl) {
    batchError.value = t('common.noBaseUrl');
    return;
  }
  batchLoading.value = true;
  batchError.value = '';
  try {
    const list = await window.services.fetchProviderModels(prov.baseUrl, prov.apiKey);
    batchModels.value = list;
    // 重新拉取时按新列表重算自动配置，并丢掉已经不存在的选中项
    batchEdits.value = {};
    presetMatchedCount.value = 0;
    list.forEach(ensureBatchEdit);
    const ids = new Set(list.map(m => m.id));
    batchSelected.value = batchSelected.value.filter(id => ids.has(id));
    if (list.length === 0) batchError.value = t('common.emptyModelList');
  } catch (e) {
    batchError.value = e.message;
    batchModels.value = [];
  } finally {
    batchLoading.value = false;
  }
};

// 已存在于通用库中的模型 ID：标签置灰不可选，避免点完才提示被跳过
const batchExistingIds = computed(
  () => new Set((props.provider?.models || []).map(m => m.id))
);

const batchFilteredModels = computed(() => {
  const kw = batchFilter.value.trim().toLowerCase();
  if (!kw) return batchModels.value;
  return batchModels.value.filter(m =>
    m.id.toLowerCase().includes(kw) || (m.name || '').toLowerCase().includes(kw)
  );
});

const batchRows = computed(() => batchFilteredModels.value.map((m) => {
  const values = batchEdits.value[m.id] || DEFAULT_BATCH_EDIT();
  return {
    id: m.id,
    values,
    existing: batchExistingIds.value.has(m.id),
    selected: batchSelected.value.includes(m.id),
    labelModel: {
      id: m.id,
      name: values.name || (m.name && m.name !== m.id ? m.name : ''),
    },
  };
}));

const hasSelectableRows = computed(() => batchRows.value.some(row => !row.existing));

const toggleRow = (row) => {
  if (row.existing) return;
  const current = batchSelected.value;
  batchSelected.value = current.includes(row.id)
    ? current.filter(id => id !== row.id)
    : [...current, row.id];
};

// 全选 / 取消全选只作用于当前过滤结果里的可添加模型
const selectableVisibleIds = computed(
  () => batchRows.value.filter(row => !row.existing).map(row => row.id)
);
const allVisibleSelected = computed(() => {
  const ids = selectableVisibleIds.value;
  return ids.length > 0 && ids.every(id => batchSelected.value.includes(id));
});

const toggleSelectAllVisible = () => {
  const ids = selectableVisibleIds.value;
  if (ids.length === 0) return;
  if (allVisibleSelected.value) {
    const drop = new Set(ids);
    batchSelected.value = batchSelected.value.filter(id => !drop.has(id));
    return;
  }
  const merged = new Set(batchSelected.value);
  ids.forEach(id => merged.add(id));
  batchSelected.value = Array.from(merged);
};

const handleBatchAdd = async () => {
  if (batchSelected.value.length === 0) { MessagePlugin.warning(t('commonApp.batchAdd.selectFirst')); return; }
  const models = batchSelected.value.map((id) => {
    const e = batchEdits.value[id] || DEFAULT_BATCH_EDIT();
    return {
      id,
      name: (e.name || '').trim(),
      contextWindow: Number(e.contextWindow) || 0,
      maxInputTokens: Number(e.maxInputTokens) || 0,
      maxTokens: Number(e.maxTokens) || 0,
      reasoning: !!e.reasoning,
      input: e.input && e.input.length > 0 ? [...e.input] : ['text'],
      output: e.output && e.output.length > 0 ? [...e.output] : ['text'],
      reasoningEfforts: [...(e.reasoningEfforts || [])],
      capabilities: Array.isArray(e.capabilities) ? [...e.capabilities] : [],
      cost: e.cost && typeof e.cost === 'object' ? { ...e.cost } : emptyCost(),
      compat: {},
      options: {},
      extraHeaders: {},
    };
  });
  batchSubmitting.value = true;
  try {
    const { added, skipped } = window.services.addCommonModels(props.provider.name, models);
    if (added.length > 0) MessagePlugin.success(t('commonApp.batchAdd.added', { count: added.length }));
    if (skipped.length > 0) MessagePlugin.warning(
      t('commonApp.batchAdd.skipped', {
        count: skipped.length,
        ids: skipped.slice(0, 3).join(t('common.listSeparator')),
      }) + (skipped.length > 3 ? t('commonApp.batchAdd.skippedMore') : ''),
    );
    if (added.length > 0) {
      dialogVisible.value = false;
      emit("added");
    }
  } catch (e) {
    MessagePlugin.error(t('commonApp.batchAdd.failed', { message: e.message }));
  } finally {
    batchSubmitting.value = false;
  }
};

// 打开弹窗即重置并自动拉取模型列表（与单个添加弹窗行为一致）
watch(() => props.visible, (v) => {
  if (!v) return;
  batchModels.value = [];
  batchSelected.value = [];
  batchEdits.value = {};
  batchError.value = '';
  presetMatchedCount.value = 0;
  batchFilter.value = '';
  fetchBatchModels();
});
</script>

<template>
  <Dialog
    v-model:visible="dialogVisible"
    :header="t('commonApp.batchAdd.title') + (provider ? ' — ' + provider.name : '')"
    width="720px"
    dialog-class-name="common-batch-dialog"
    :confirm-btn="{ content: t('commonApp.batchAdd.confirm', { count: batchSelected.length }), theme: 'primary', loading: batchSubmitting, disabled: batchSelected.length === 0 }"
    @confirm="handleBatchAdd"
  >
    <div class="common-edit-form common-batch-form">
      <div class="common-batch-toolbar">
        <Input
          v-model="batchFilter"
          size="small"
          clearable
          :placeholder="t('commonApp.batchAdd.filterPlaceholder')"
          class="common-batch-filter"
        />
        <Button size="small" variant="outline" :loading="batchLoading" @click="fetchBatchModels">
          <template #icon><RefreshIcon /></template> {{ t('common.refresh') }}
        </Button>
      </div>
      <div class="common-batch-summary">
        <Button
          v-if="!batchLoading && !batchError && hasSelectableRows"
          size="small"
          variant="text"
          class="common-batch-select-all"
          @click="toggleSelectAllVisible"
        >{{ allVisibleSelected ? t('commonApp.batchAdd.deselectAll') : t('commonApp.batchAdd.selectAll') }}</Button>
        <span class="common-batch-count">
          {{ t('commonApp.batchAdd.selectedCount', { selected: batchSelected.length, total: batchModels.length }) }}
        </span>
      </div>

      <div v-if="batchLoading" class="common-form-hint">{{ t('model.fetching') }}</div>
      <div v-else-if="batchError" class="common-form-hint common-fetch-error">
        {{ t('model.fetchFailed', { message: batchError }) }}
        <span class="common-fetch-retry" @click="fetchBatchModels">{{ t('model.retry') }}</span>
      </div>
      <template v-else-if="batchModels.length > 0">
        <div v-if="batchRows.length > 0" class="common-batch-list">
          <button
            v-for="row in batchRows"
            :key="row.id"
            type="button"
            class="common-batch-tag"
            :class="{ 'is-selected': row.selected, 'is-existing': row.existing }"
            :disabled="row.existing"
            :title="row.existing ? t('commonApp.batchAdd.existingHint') : row.id"
            @click="toggleRow(row)"
          >
            <span class="common-batch-mark">
              <CheckIcon v-if="row.selected" />
            </span>
            <BrandMark :brand="modelBrandById(row.id)" :name="row.labelModel.name || row.id" :size="16" />
            <ModelLabel :model="row.labelModel" variant="tag" />
            <span v-if="row.existing" class="common-batch-existing-badge">{{ t('commonApp.batchAdd.existingBadge') }}</span>
          </button>
        </div>
        <div v-else class="common-form-hint">{{ t('commonApp.batchAdd.noMatch') }}</div>
      </template>
      <div v-else class="common-form-hint">{{ t('commonApp.batchAdd.noModels') }}</div>

      <div v-if="presetMatchedCount > 0" class="common-form-hint common-preset-hint">
        {{ t('model.presetMatchedCount', { matched: presetMatchedCount, total: batchModels.length }) }}
      </div>
      <div class="common-form-hint">{{ t('commonApp.batchAdd.hint') }}</div>
    </div>
  </Dialog>
</template>
