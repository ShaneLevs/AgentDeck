import { ref } from "vue";
import { findModelPreset, getPresetValues } from "../utils/modelPresets.js";

// 预设自动填充状态：
// - baseline 记录弹窗打开/表单初始化时的值；
// - lastApplied 记录上一次由预设写入的值；
// - 只有当前值仍等于 baseline 或 lastApplied 时才允许覆盖，用户手改过的字段始终保留；
// - 例外：显示名称等于模型 ID 时视为占位（多数 /models 接口直接拿 ID 当 name，
//   保存时也会回落 ID），允许被预设名覆盖，否则「命中预设却只显示 ID」的老问题会回来。
//   渠道给的展示名不是占位：命中预设时下拉选中路径不写渠道名（见 presetNameForModel），
//   让预设名在这里写入并记入 lastApplied，换模型时才能一起回滚。
const cloneValue = (value) => {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
};

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const asText = (value) => (value === undefined || value === null ? "" : String(value).trim());

export function useModelPresetAutofill() {
  const matchedPreset = ref(null);
  const lastApplied = ref({});
  let baseline = {};
  let baselineReady = false;
  // 当前这次匹配的模型 ID：显示名称等于它就算占位
  let placeholder = "";

  const resetBaseline = (form) => {
    baseline = cloneValue(form) || {};
    lastApplied.value = {};
    matchedPreset.value = null;
    baselineReady = true;
  };

  const setField = (form, key, value) => {
    if (!baselineReady || value === undefined) return false;
    const hasBaseline = Object.prototype.hasOwnProperty.call(baseline, key);
    const current = form[key];
    const initial = hasBaseline ? baseline[key] : undefined;
    const hasLast = Object.prototype.hasOwnProperty.call(lastApplied.value, key);
    const last = lastApplied.value[key];
    const untouched = sameValue(current, initial)
      || (hasLast && sameValue(current, last))
      || (!!placeholder && asText(current) === placeholder);
    if (!untouched) return false;
    if (sameValue(current, value)) {
      lastApplied.value[key] = cloneValue(value);
      return false;
    }
    form[key] = cloneValue(value);
    lastApplied.value[key] = cloneValue(value);
    return true;
  };

  const clearUntouched = (form, keepKeys) => {
    for (const key of Object.keys(lastApplied.value)) {
      if (keepKeys.has(key)) continue;
      const current = form[key];
      const last = lastApplied.value[key];
      if (!sameValue(current, last)) {
        delete lastApplied.value[key];
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(baseline, key)) form[key] = cloneValue(baseline[key]);
      else delete form[key];
      delete lastApplied.value[key];
    }
  };

  const apply = (form, modelId, fillFn) => {
    const id = asText(modelId);
    const result = findModelPreset(id);
    if (!result || result.ambiguous) {
      matchedPreset.value = null;
      clearUntouched(form, new Set());
      return null;
    }
    placeholder = id;
    const values = getPresetValues(result.preset, result.contextWindowOverride);
    matchedPreset.value = {
      id: result.preset.id,
      name: result.preset.name,
      confidence: result.confidence,
    };
    const keepKeys = new Set();
    fillFn(values, (key, value) => {
      keepKeys.add(key);
      setField(form, key, value);
    }, result);
    clearUntouched(form, keepKeys);
    placeholder = "";
    return result;
  };

  return { matchedPreset, resetBaseline, apply };
}
