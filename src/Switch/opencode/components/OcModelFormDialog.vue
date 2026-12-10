<script setup>
import { ref, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import {
  Dialog, Input, InputNumber, Select, Checkbox, CheckboxGroup, AutoComplete, Space, Collapse, CollapsePanel,
} from "tdesign-vue-next";
import ModelLimitsFields from "../../../components/ModelLimitsFields.vue";
import DynamicKvEditor from "../../../components/DynamicKvEditor.vue";
import BrandMark from "../../../components/BrandMark.vue";
import { useAutoFetchModels } from "../../../composables/useAutoFetchModels";
import { useModelPresetAutofill } from "../../../composables/useModelPresetAutofill";
import { filterModelOption } from "../../../utils/modelOptions";
import { presetNameForModel } from "../../../utils/modelPresets";
import { modelBrandById } from "../../../utils/modelBrands";

// opencode 模型添加/编辑弹窗（二合一）：add 模式带 /models 自动拉取（选中条件回填），
// 布局与「通用配置」模型弹窗保持一致：常显 输入模态 + 推理，其余收进「高级配置」折叠面板。
// 表单对象由父级构建传入（initialForm），确认时把表单副本交回父级执行 mutateProviderModels 写入。
// 样式沿用 opencode/styles/ConfigView.css 全局类（本组件仅在 opencode 配置页使用）。
const props = defineProps({
  visible: { type: Boolean, default: false },
  // 'add' | 'edit'
  mode: { type: String, default: "add" },
  providerName: { type: String, default: "" },
  // add 模式：用于自动拉取模型列表的 { baseUrl, apiKey } 对象
  provider: { type: Object, default: null },
  // 打开时的表单初值（add 为空表单，edit 为父级从原始配置回读构建的对象）
  initialForm: { type: Object, required: true },
});
const emit = defineEmits(["update:visible", "confirm"]);

const { t } = useI18n();

const dialogVisible = computed({
  get: () => props.visible,
  set: (v) => emit("update:visible", v),
});

const isAdd = computed(() => props.mode === "add");

// 输入/输出模态（opencode modalities 合法值，源自 provider.ts capabilities 解析）
const MODALITY_OPTIONS = [
  { labelKey: "opencode.model.modalities.text", value: "text" },
  { labelKey: "opencode.model.modalities.image", value: "image" },
  { labelKey: "opencode.model.modalities.audio", value: "audio" },
  { labelKey: "opencode.model.modalities.video", value: "video" },
  { labelKey: "opencode.model.modalities.pdf", value: "pdf" },
];
// 思考参数（options.effort / options.thinking，与 MiniMax 页同款枚举）
const EFFORT_OPTIONS = ["minimal", "low", "medium", "high", "xhigh", "max"].map((v) => ({ label: v, value: v }));
const THINKING_TYPE_OPTIONS = [
  { labelKey: "opencode.model.thinkingTypes.enabled", value: "enabled" },
  { labelKey: "opencode.model.thinkingTypes.adaptive", value: "adaptive" },
  { labelKey: "opencode.model.thinkingTypes.disabled", value: "disabled" },
];
const modalityOptions = computed(() => MODALITY_OPTIONS.map((o) => ({ ...o, label: t(o.labelKey) })));
const thinkingTypeOptions = computed(() => THINKING_TYPE_OPTIONS.map((o) => ({ ...o, label: t(o.labelKey) })));

const {
  autoModels, autoModelsLoading, autoModelsError, modelOptions, fetchAutoModels, resetAutoModels,
} = useAutoFetchModels();

const { matchedPreset, resetBaseline, apply: applyModelPreset } = useModelPresetAutofill();
// 命中预设时显示模型品牌图标（图标来自 models.dev，离线内置）。
const matchedBrand = computed(() => (matchedPreset.value ? modelBrandById(matchedPreset.value.id) : null));

const form = ref({});
// 高级配置展开状态
const advancedOpen = ref(false);

// 选中模型：换模型即重写身份信息（ID / 名称），上下文只在拉到值时覆盖
const onAutoModelSelect = (val) => {
  const m = autoModels.value.find(x => x.id === val);
  if (!m) return;
  form.value.id = m.id;
  // 命中预设时留空，交给紧随的失焦预设填充写入预设名（预设名优先于渠道名）；
  // 没有命中预设才用渠道名，接口把 ID 当 name 时保持为空、保存时回落 ID
  const fetchedName = m.name && m.name !== m.id ? String(m.name) : "";
  form.value.name = presetNameForModel(m.id) ? "" : fetchedName;
  if (m.contextWindow) form.value.context = m.contextWindow;
  if (m.maxTokens) form.value.output = m.maxTokens;
  if (m.reasoning) form.value.reasoning = true;
};

const onModelIdBlur = () => {
  if (!isAdd.value) return;
  applyModelPreset(form.value, form.value.id, (preset, fill) => {
    fill("name", preset.name);
    fill("context", preset.contextWindow);
    fill("output", preset.maxTokens);
    fill("reasoning", preset.reasoning);
    fill("modalitiesInput", preset.input);
    fill("modalitiesOutput", preset.output);
  });
};

const handleAutoModelSelect = (val) => {
  onAutoModelSelect(val);
  onModelIdBlur();
};

watch(
  () => props.visible,
  (v) => {
    if (!v) return;
    advancedOpen.value = false;
    form.value = { ...props.initialForm };
    resetBaseline(form.value);
    if (isAdd.value) {
      resetAutoModels();
      // 打开弹窗即自动拉取模型列表，无需手动点击
      fetchAutoModels(props.provider, t("opencode.model.missingBaseUrl"));
    }
  }
);

const handleConfirm = () => {
  emit("confirm", { ...form.value });
};
</script>

<template>
  <Dialog
    v-model:visible="dialogVisible"
    :header="isAdd ? t('opencode.model.addTitle') : t('opencode.model.editTitle')"
    width="620px"
    :confirm-btn="{ content: isAdd ? t('opencode.model.add') : t('common.save'), theme: 'primary' }"
    @confirm="handleConfirm"
  >
    <div class="oc-edit-form">
      <div v-if="isAdd" class="oc-form-item">
        <label>{{ t("opencode.model.provider") }}</label>
        <div class="oc-edit-provider-name">{{ providerName }}</div>
      </div>

      <!-- 模型 ID：添加模式用 AutoComplete（弹窗打开时已自动拉取模型列表），编辑模式可改名 -->
      <div class="oc-form-item">
        <label>{{ t("opencode.model.id") }} <span v-if="isAdd" class="required">*</span></label>
        <AutoComplete
          v-if="isAdd"
          v-model="form.id"
          :options="modelOptions"
          :loading="autoModelsLoading"
          filterable
          :filter="filterModelOption"
          clearable
          :placeholder="t('opencode.model.inputOrSelect')"
          @select="handleAutoModelSelect"
          @blur="onModelIdBlur"
        />
        <Input v-else v-model="form.id" :placeholder="t('opencode.model.idPlaceholder')" />
        <template v-if="isAdd">
          <div v-if="autoModelsLoading" class="oc-form-hint">{{ t("opencode.model.fetching") }}</div>
          <div v-else-if="autoModelsError" class="oc-form-hint oc-fetch-error">
            {{ t("opencode.model.fetchFailed", { message: autoModelsError }) }}
            <span class="oc-fetch-retry" @click="fetchAutoModels(provider, t('opencode.model.missingBaseUrl'))">{{ t("common.retry") }}</span>
          </div>
          <div v-else-if="autoModels.length > 0" class="oc-form-hint">
            {{ t("opencode.model.fetchedCount", { count: autoModels.length }) }}
          </div>
          <div v-if="matchedPreset" class="oc-form-hint common-preset-hint">
            <BrandMark :brand="matchedBrand" :size="14" class="common-preset-mark" />
            {{ t("model.presetMatched", { name: matchedPreset.name }) }}
          </div>
        </template>
      </div>
      <div class="oc-form-item">
        <label>{{ t("opencode.model.displayName") }}</label>
        <Input v-model="form.name" :placeholder="t('opencode.model.displayNamePlaceholder')" />
      </div>

      <!-- 输入模态 + 推理常显，与通用配置模型弹窗一致 -->
      <div class="oc-form-item">
        <label>{{ t("model.inputType") }}</label>
        <Space size="16px" align="center" wrap>
          <CheckboxGroup v-model="form.modalitiesInput" class="oc-checkbox-group">
            <Checkbox v-for="opt in modalityOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</Checkbox>
          </CheckboxGroup>
          <Checkbox v-model="form.reasoning" class="oc-reasoning-checkbox">{{ t("opencode.model.reasoning") }}</Checkbox>
        </Space>
      </div>

      <ModelLimitsFields v-model:context="form.context" v-model:output="form.output" item-class="oc-form-item" />

      <Collapse v-model="advancedOpen" class="oc-advanced-collapse">
        <CollapsePanel value="1" :header="t('opencode.model.advanced')">
          <div class="oc-form-item">
            <label>{{ t("opencode.model.outputModalities") }}</label>
            <Select v-model="form.modalitiesOutput" multiple clearable :options="modalityOptions" :placeholder="t('opencode.model.defaultTextOnly')" />
          </div>

          <div class="oc-form-section-title">{{ t("model.reasoningAdvanced") }}</div>
          <div class="oc-form-row">
            <div class="oc-form-item">
              <label>{{ t("opencode.model.effort") }}</label>
              <Select v-model="form.effort" :options="EFFORT_OPTIONS" clearable :placeholder="t('opencode.model.notSet')" />
            </div>
            <div class="oc-form-item">
              <label>{{ t("opencode.model.thinkingType") }}</label>
              <Select v-model="form.thinkingType" :options="thinkingTypeOptions" clearable :placeholder="t('opencode.model.notSet')" />
            </div>
          </div>
          <div v-if="form.thinkingType === 'enabled'" class="oc-form-item">
            <label>{{ t("opencode.model.thinkingBudget") }}</label>
            <InputNumber v-model="form.thinkingBudget" :min="0" :step="1024" :placeholder="t('opencode.model.thinkingBudgetPlaceholder')" />
          </div>

          <div class="oc-form-section-title">{{ t("opencode.model.sdkOptions") }}</div>
          <DynamicKvEditor
            v-model="form.sdkOptions"
            :key-options="[]"
            :key-placeholder="t('opencode.model.optionName')"
            :value-placeholder="t('opencode.model.optionValue')"
          />

          <div class="oc-form-section-title">{{ t("opencode.model.extraFields") }}</div>
          <DynamicKvEditor
            v-model="form.extraFields"
            :key-options="[]"
            :key-placeholder="t('opencode.model.fieldName')"
            :value-placeholder="t('opencode.model.fieldValue')"
          />
        </CollapsePanel>
      </Collapse>
    </div>
  </Dialog>
</template>
