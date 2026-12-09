// preload / sidecar 的品牌解析入口：与渲染层共用 shared/modelBrands 的判定。
//
// 数据不随包分发：只读 ~/.agentdeck/cache/model-catalog/catalog.json（由
// model-catalog 服务每日从 models.dev 拉取生成），从未拉到时用空数据建核心
// （所有查询返回 null，界面退回无图标）。resolve.cjs 本身仍在随包的
// shared/modelBrands 目录里（dist/preload/shared 或仓库根目录，源码运行回退）。
const fs = require("node:fs");
const path = require("node:path");

const SHARED_DIR_CANDIDATES = [
  path.join(__dirname, "../shared/modelBrands"),
  path.join(__dirname, "../../../shared/modelBrands"),
  path.join(__dirname, "shared/modelBrands"),
];

let core = null;

const getCore = () => {
  if (core) return core;
  const dir = SHARED_DIR_CANDIDATES.find((candidate) => fs.existsSync(path.join(candidate, "resolve.cjs")));
  if (!dir) throw new Error("shared/modelBrands not found");
  const { createModelBrandCore } = require(path.join(dir, "resolve.cjs"));
  // 懒加载避免与 model-catalog 循环 require（对方刷新成功后回调这里失效）。
  let cached = null;
  try {
    cached = require("./model-catalog").readCache();
  } catch (e) {
    cached = null;
  }
  core = createModelBrandCore({
    brandData: cached ? cached.brands : {},
    presetData: cached ? cached.presets : { models: [] },
  });
  return core;
};

// 目录数据被刷新后调用：下次查询按新缓存重建核心。
const invalidateCore = () => {
  core = null;
};

const modelBrandFromName = (name) => getCore().modelBrandFromName(name);

const modelBrandFor = (modelId) => getCore().modelBrandFor(modelId);

const markKeyOf = (brand) => getCore().markKeyOf(brand);

const logosFor = (brands) => getCore().logosFor(brands);

module.exports = { modelBrandFromName, modelBrandFor, markKeyOf, logosFor, getCore, invalidateCore };
