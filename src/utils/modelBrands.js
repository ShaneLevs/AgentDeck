// 品牌数据入口：与模型预设一样在构建期打进包里，桌面版 / uTools 都离线显示图标。
// 判定与数据都在 shared/modelBrands（preload / 托盘面板共用同一份），这里只保留导入路径与导出名。
import brandData from "../../shared/modelBrands/brandData.json" with { type: "json" };
import presetData from "../data/modelPresets.json" with { type: "json" };
import shared from "../../shared/modelBrands/resolve.cjs";

const core = shared.createModelBrandCore({ brandData, presetData });

export const MODEL_BRANDS = brandData;
export const brandResolver = core.resolver;

// 供应商（名称 / Base URL）→ 品牌
export const providerBrand = brandResolver.brandOfProvider;
// 预设对象 → 模型作者品牌
export const modelBrand = brandResolver.brandOfPreset;
// 「添加供应商」候选
export const providerPickerOptions = brandResolver.pickerOptions;

// 模型 ID → 作者品牌。图标只跟模型有关：同一个 ID 挂在哪个供应商下结论都一样。
export const modelBrandFor = core.modelBrandFor;
// 兼容旧调用名，与 modelBrandFor 等价。
export const modelBrandById = core.modelBrandById;
// 只有名字字符串时：预设 exact / alias 或模型索引，都不命中返回 null。
export const modelBrandFromName = core.modelBrandFromName;
