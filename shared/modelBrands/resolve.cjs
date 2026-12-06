// 品牌解析核心：渲染层、preload 与托盘面板共用同一套判定与同一份数据。
//
// 数据由调用方注入（渲染层用 Vite 的 JSON import，preload 用 require + 文件读取），
// 这里不碰 fs / path，才能在浏览器里被 esbuild 打成 IIFE。
const { createBrandResolver, normalizeBrandName, brandHost, prettifyBrandId } = require("./brandMatch.cjs");
const {
  createModelPresetMatcher,
  getPresetValues,
  tokenizeModelId,
  extractContextHint,
} = require("./modelPresetMatch.cjs");

const CACHE_LIMIT = 2000;

// 模型行的查询量集中在同一批 ID 上，按 ID 缓存。上限只防止长时间运行无限增长，
// 超过就整体清空（命中率会短暂下降，结果不变）。
const createModelBrandCore = ({ brandData = {}, presetData = {} } = {}) => {
  const resolver = createBrandResolver(brandData);
  const findModelPreset = createModelPresetMatcher((presetData && presetData.models) || []);
  const brandCache = new Map();
  const nameCache = new Map();

  // 只有名字字符串时的判定（统计页 / 图表 / 托盘用量）：预设表只认 exact / alias
  // （ambiguous 与 token / normalized 命中都不猜），没命中再查生成期的模型索引。
  // 两条路径都只依赖名字本身，不扫描品牌词表。
  const modelBrandFromName = (name) => {
    const key = String(name || "").trim();
    if (!key) return null;
    if (nameCache.has(key)) return nameCache.get(key);
    const result = findModelPreset(key);
    let brand = null;
    if (result && !result.ambiguous && (result.confidence === "exact" || result.confidence === "alias")) {
      brand = resolver.brandOfPreset(result.preset);
    }
    if (!brand || !brand.mark) brand = resolver.brandOfModel(key) || brand;
    if (nameCache.size >= CACHE_LIMIT) nameCache.clear();
    nameCache.set(key, brand);
    return brand;
  };

  // 模型 ID → 作者品牌。图标只跟模型本身有关：
  //   1. 预设表命中（exact / alias 之外的 normalized / token 也算，表单输入常带版本后缀）；
  //   2. 没进预设表的 ID 走生成期的「模型 → 品牌」索引（models.dev 里各渠道条目的归属）。
  // 不接收供应商参数：同一个模型挂在官方、中转还是本地网关下，图标都一样。
  const modelBrandFor = (modelId) => {
    const key = String(modelId || "").trim();
    if (!key) return null;
    if (brandCache.has(key)) return brandCache.get(key);

    let brand = null;
    const result = findModelPreset(key);
    if (result && !result.ambiguous) brand = resolver.brandOfPreset(result.preset);
    if (!brand || !brand.mark) brand = resolver.brandOfModel(key) || brand;

    if (brandCache.size >= CACHE_LIMIT) brandCache.clear();
    brandCache.set(key, brand);
    return brand;
  };

  // 兼容旧调用名：同一个模型，带不带历史供应商参数结论都一样。
  const modelBrandById = (modelId) => modelBrandFor(modelId);

  // 托盘 / 面板只传 logo id + 一次附带的 SVG 字典。
  // 没有图形时一律空串：不做字母占位、不做「未知品牌」。
  const markKeyOf = (brand) => (brand && brand.mark && brand.logo ? brand.logo : "");

  const logosFor = (brands) => {
    const logos = {};
    for (const brand of brands || []) {
      const key = markKeyOf(brand);
      if (!key || logos[key]) continue;
      logos[key] = brand.mark;
    }
    return logos;
  };

  return {
    brandData,
    presetData,
    resolver,
    findModelPreset,
    modelBrandFromName,
    modelBrandFor,
    modelBrandById,
    markKeyOf,
    logosFor,
  };
};

module.exports = {
  createModelBrandCore,
  createBrandResolver,
  normalizeBrandName,
  brandHost,
  prettifyBrandId,
  createModelPresetMatcher,
  getPresetValues,
  tokenizeModelId,
  extractContextHint,
};
