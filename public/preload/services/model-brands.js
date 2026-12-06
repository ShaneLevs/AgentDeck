// preload / sidecar 的品牌解析入口：与渲染层共用 shared/modelBrands 的判定与数据。
//
// shared/modelBrands 在构建时整体复制到 dist/preload/shared/modelBrands（见 vite.config.js），
// 源码运行时回退到仓库根目录，候选路径写法与 services/i18n.js 一致。
const fs = require("node:fs");
const path = require("node:path");

// 依次尝试：随包目录、仓库根目录（源码运行）。命中第一个含 resolve.cjs 的目录。
const SHARED_DIR_CANDIDATES = [
  path.join(__dirname, "../shared/modelBrands"),
  path.join(__dirname, "../../../shared/modelBrands"),
  path.join(__dirname, "shared/modelBrands"),
];

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
};

const firstFile = (paths) => paths.find((file) => fs.existsSync(file)) || "";

let core = null;

// 首次调用才读 290KB + 337KB JSON：托盘没打开时 preload 不付这份成本。
const getCore = () => {
  if (core) return core;
  const dir = SHARED_DIR_CANDIDATES.find((candidate) => fs.existsSync(path.join(candidate, "resolve.cjs")));
  if (!dir) throw new Error("shared/modelBrands not found");
  const { createModelBrandCore } = require(path.join(dir, "resolve.cjs"));
  const brandData = readJson(path.join(dir, "brandData.json")) || {};
  // 源码运行时预设表还在 src/data（三条路径依次覆盖 dist 与仓库内两种情况）；
  // 构建后 vite.config.js 会把 modelPresets.json 一起复制到同一目录。
  const presetFile = firstFile([
    path.join(dir, "modelPresets.json"),
    path.join(dir, "../../src/data/modelPresets.json"),
    path.join(__dirname, "../../../src/data/modelPresets.json"),
  ]);
  const presetData = (presetFile && readJson(presetFile)) || {};
  core = createModelBrandCore({ brandData, presetData });
  return core;
};

// 仅按名字判定（统计 / 图表 / 托盘用量）：预设 exact / alias 或模型索引，都不命中为 null。
const modelBrandFromName = (name) => getCore().modelBrandFromName(name);

// 模型 ID → 品牌（网关映射目标、模型级联）：只看模型，与供应商无关。
const modelBrandFor = (modelId) => getCore().modelBrandFor(modelId);

// 命中图形时给出 logo id，未命中返回空串。
const markKeyOf = (brand) => getCore().markKeyOf(brand);

// 一次请求里出现的 logo 子集：{ [logoId]: { viewBox, body } }
const logosFor = (brands) => getCore().logosFor(brands);

module.exports = { modelBrandFromName, modelBrandFor, markKeyOf, logosFor, getCore };
