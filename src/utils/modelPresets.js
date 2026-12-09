// 模型预设入口：Vue 侧统一从这里查表，避免各弹窗重复拉数据。
// 数据不随包分发（preload 每日从 models.dev 生成缓存到 ~/.agentdeck）；
// MODEL_PRESETS / MODEL_PRESET_LABS 保持对象身份、内容原地替换，
// 版本号变化后 findModelPreset 自动切到新目录的匹配器。
import { createModelPresetMatcher } from "./modelPresetMatch.js";
import { catalogVersion, getCatalogState } from "./modelCatalogState.js";

export const MODEL_PRESETS = [];
export const MODEL_PRESET_LABS = {};

let matcher = createModelPresetMatcher([]);
let builtVersion = -1;

const ensureMatcher = () => {
  const version = catalogVersion.value;
  if (builtVersion === version) return matcher;
  const catalogState = getCatalogState();
  const models = (catalogState.presets && catalogState.presets.models) || [];
  MODEL_PRESETS.splice(0, MODEL_PRESETS.length, ...models);
  for (const key of Object.keys(MODEL_PRESET_LABS)) delete MODEL_PRESET_LABS[key];
  Object.assign(MODEL_PRESET_LABS, (catalogState.presets && catalogState.presets.labs) || {});
  matcher = createModelPresetMatcher(MODEL_PRESETS);
  builtVersion = version;
  return matcher;
};

export const findModelPreset = (value) => ensureMatcher()(value);
export { getPresetValues, tokenizeModelId, extractContextHint } from "./modelPresetMatch.js";
