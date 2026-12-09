// 品牌数据入口：判定在 shared/modelBrands（preload / 托盘面板共用同一份）。
// 数据本身不随包分发：由 preload 每日从 models.dev 生成缓存到 ~/.agentdeck，
// 渲染层经 modelCatalogState 灌入后随时可换（版本号驱动重算，见该模块注释）。
import shared from "../../shared/modelBrands/resolve.cjs";
import {
  catalogVersion,
  getCatalogState,
  installModelCatalogData,
} from "./modelCatalogState.js";

export { installModelCatalogData };

// 保持同一对象身份：目录灌入时原地替换内容，持有引用的调用方不必重新 import。
export const MODEL_BRANDS = {};

let core = null;
let builtVersion = -1;

const ensureCore = () => {
  const version = catalogVersion.value;
  if (core && builtVersion === version) return core;
  const catalogState = getCatalogState();
  for (const key of Object.keys(MODEL_BRANDS)) delete MODEL_BRANDS[key];
  if (catalogState.brands) Object.assign(MODEL_BRANDS, catalogState.brands);
  core = shared.createModelBrandCore({
    brandData: catalogState.brands || {},
    presetData: catalogState.presets || { models: [] },
  });
  builtVersion = version;
  return core;
};

// 实时委托到当前核心：数据刷新后不用改引用（方法都是闭包，不依赖 this）。
export const brandResolver = new Proxy(
  {},
  {
    get(_target, prop) {
      return ensureCore().resolver[prop];
    },
  },
);

// 供应商（名称 / Base URL）→ 品牌（解构改名避免读成对供应商的直接调用，判定只看模型本身）
export const providerBrand = (...args) => {
  const { brandOfProvider: brandOfProviderFn } = ensureCore().resolver;
  return brandOfProviderFn(...args);
};
// 预设对象 → 模型作者品牌
export const modelBrand = (...args) => {
  const { brandOfPreset: brandOfPresetFn } = ensureCore().resolver;
  return brandOfPresetFn(...args);
};
// 「添加供应商」候选
export const providerPickerOptions = (...args) => {
  const { pickerOptions: pickerOptionsFn } = ensureCore().resolver;
  return pickerOptionsFn(...args);
};

// 模型 ID → 作者品牌。图标只跟模型有关：同一个 ID 挂在哪个供应商下结论都一样。
export const modelBrandFor = (...args) => ensureCore().modelBrandFor(...args);
// 兼容旧调用名，与 modelBrandFor 等价。
export const modelBrandById = (...args) => ensureCore().modelBrandById(...args);
// 只有名字字符串时：预设 exact / alias 或模型索引，都不命中返回 null。
export const modelBrandFromName = (...args) => ensureCore().modelBrandFromName(...args);
