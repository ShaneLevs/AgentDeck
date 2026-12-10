import { ref, computed } from "vue";
import { t } from "../i18n";
import { presetNameForModel } from "../utils/modelPresets.js";
import { toModelAutoCompleteOptions } from "../utils/modelOptions";

// 「自动拉取模型列表」共享逻辑：调用 window.services.fetchProviderModels
// （OpenAI 兼容 /models 接口），供各应用的添加/批量添加模型弹窗复用。
export function useAutoFetchModels() {
  const autoModels = ref([]);
  const autoModelsLoading = ref(false);
  const autoModelsError = ref("");

  // AutoComplete 下拉选项：展示「显示名 · ID」，选中后写入模型 ID
  const modelOptions = computed(() => toModelAutoCompleteOptions(autoModels.value));

  // prov 需为 { baseUrl, apiKey } 形状的供应商对象；missingMessage 为未配置 Base URL 的提示文案
  const fetchAutoModels = async (prov, missingMessage = t("common.noBaseUrl")) => {
    if (!prov || !prov.baseUrl) {
      autoModelsError.value = missingMessage;
      return;
    }
    autoModelsLoading.value = true;
    autoModelsError.value = "";
    try {
      const list = await window.services.fetchProviderModels(prov.baseUrl, prov.apiKey);
      autoModels.value = list;
      if (list.length === 0) autoModelsError.value = t("common.emptyModelList");
    } catch (e) {
      autoModelsError.value = e.message;
      autoModels.value = [];
    } finally {
      autoModelsLoading.value = false;
    }
  };

  const resetAutoModels = () => {
    autoModels.value = [];
    autoModelsLoading.value = false;
    autoModelsError.value = "";
  };

  // 拉取结果回填表单（id / 名称 / 上下文 / 最大输出 / 推理）。
  // 显示名称交给预设：命中预设时这里不写渠道名（渠道名会被当成「用户已填」，预设名就进不来），
  // 紧随其后的失焦自动填充会写入预设名并记入 lastApplied，换模型时能一起回滚。
  // 未命中预设时用渠道名；接口拿 ID 当 name 时留空（保存本来会回落 ID）。
  const applyAutoModel = (m, form) => {
    const fetchedName = m.name && String(m.name) !== String(m.id) ? String(m.name) : "";
    form.value = {
      ...form.value,
      id: m.id,
      name: presetNameForModel(m.id) ? "" : fetchedName,
      contextWindow: m.contextWindow || 0,
      maxTokens: m.maxTokens || 0,
      reasoning: !!m.reasoning,
    };
  };

  // 从下拉选中模型：自动带出名称/上下文/输出/推理
  const onModelIdSelect = (val, form) => {
    const m = autoModels.value.find(x => x.id === val);
    if (m) applyAutoModel(m, form);
  };

  return {
    autoModels,
    autoModelsLoading,
    autoModelsError,
    modelOptions,
    fetchAutoModels,
    resetAutoModels,
    applyAutoModel,
    onModelIdSelect,
  };
}
