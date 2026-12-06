// 品牌解析核心：渲染层、preload 与托盘面板共用同一套判定与同一份数据。
//
// 数据由调用方注入（渲染层用 Vite 的 JSON import，preload 用 require + 文件读取），
// 这里不碰 fs / path，才能在浏览器里被 esbuild 打成 IIFE。
const {
  createBrandResolver,
  normalizeBrandName,
  brandHost,
  prettifyBrandId,
} = require("./brandMatch.cjs");
const {
  createModelPresetMatcher,
  getPresetValues,
  tokenizeModelId,
  extractContextHint,
} = require("./modelPresetMatch.cjs");

const CACHE_LIMIT = 2000;

// 供应商对象的字段名不统一：多数页面是 baseUrl，DSH 是 baseURL；
// 名称多数在 name 上，Cline / DSH 只有 displayName，OpenCode 用 id。
const providerBaseUrl = (provider) => String((provider && (provider.baseUrl || provider.baseURL)) || "");
const providerName = (provider) => {
  if (!provider) return "";
  for (const field of [provider.name, provider.displayName, provider.id]) {
    if (typeof field === "string" && field.trim()) return field.trim();
  }
  return "";
};

// 「这个供应商自己的」候选关键词：名称 + 域名按 . 与 - 切段。
// 只用于预设匹配失败后的兜底，不参与任何全局品牌词匹配。
const providerKeywords = (provider) => {
  if (!provider) return [];
  const words = [normalizeBrandName(providerName(provider))];
  for (const segment of brandHost(providerBaseUrl(provider)).split(/[.-]+/)) {
    words.push(normalizeBrandName(segment));
  }
  return [...new Set(words.filter((word) => word.length >= 4))];
};

// 模型行会随每次刷新重建，查询量集中在「同一批 ID + 同一个供应商」上，这里按复合键缓存。
// 上限只防止长时间运行无限增长，超过就整体清空（命中率会短暂下降，结果不变）。
const createModelBrandCore = ({ brandData = {}, presetData = {} } = {}) => {
  const resolver = createBrandResolver(brandData);
  const findModelPreset = createModelPresetMatcher((presetData && presetData.models) || []);
  const brandCache = new Map();
  const nameCache = new Map();

  // 只有名字字符串时的判定（统计页 / 图表 / 托盘用量）：只认 exact / alias。
  // ambiguous 与 token / normalized 命中都视为不匹配——不扫描全局品牌词表。
  const modelBrandFromName = (name) => {
    const key = String(name || "").trim();
    if (!key) return null;
    if (nameCache.has(key)) return nameCache.get(key);
    const result = findModelPreset(key);
    let brand = null;
    if (result && !result.ambiguous && (result.confidence === "exact" || result.confidence === "alias")) {
      brand = resolver.brandOfPreset(result.preset);
    }
    if (nameCache.size >= CACHE_LIMIT) nameCache.clear();
    nameCache.set(key, brand);
    return brand;
  };

  // 模型 ID → 作者品牌；预设唯一命中时结论优先，未命中时才看模型 ID 是否含所属供应商的品牌词。
  // provider 传入 { name, baseUrl | baseURL }，缺省时行为与旧路径完全一致。
  const modelBrandFor = (modelId, provider) => {
    const key = String(modelId || "").trim();
    if (!key) return null;
    const providerKey = provider ? `${providerName(provider)}\u0001${providerBaseUrl(provider)}` : "";
    const cacheKey = `${key}\u0000${providerKey}`;
    if (brandCache.has(cacheKey)) return brandCache.get(cacheKey);

    let brand = null;
    const result = findModelPreset(key);
    if (result && !result.ambiguous) {
      brand = resolver.brandOfPreset(result.preset);
    } else if (provider) {
      const owner = resolver.brandOfProvider(providerName(provider), providerBaseUrl(provider));
      if (owner && owner.mark) {
        const normalizedId = normalizeBrandName(key);
        if (providerKeywords(provider).some((word) => normalizedId.includes(word))) brand = owner;
      }
    }

    if (brandCache.size >= CACHE_LIMIT) brandCache.clear();
    brandCache.set(cacheKey, brand);
    return brand;
  };

  // 没有供应商上下文的调用点（Claude 候选、批量添加、模型弹窗）保持旧行为。
  const modelBrandById = (modelId) => modelBrandFor(modelId, null);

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
  providerName,
  providerBaseUrl,
  createBrandResolver,
  normalizeBrandName,
  brandHost,
  prettifyBrandId,
  createModelPresetMatcher,
  getPresetValues,
  tokenizeModelId,
  extractContextHint,
};
