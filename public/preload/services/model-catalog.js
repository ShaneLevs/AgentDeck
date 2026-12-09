// 模型目录（预设 + 品牌图标）：运行时数据，不再随包分发。
//
// 唯一数据源是 models.dev：启动/每日检查一次时从 models.dev 拉原始目录，
// 经 shared/modelBrands/catalogBuild.cjs 本地加工（与 scripts/update-model-presets.mjs 同一份逻辑），
// 结果缓存到 ~/.agentdeck/cache/model-catalog/catalog.json，原子替换写入。
// 拉取失败保留上一份缓存；从未拉到过时返回空数据（界面退回无图标/无预设填充，
// 设置页「关于」可手动拉取）。不登记到 local-db 文档库：它不是用户数据，
// 也不参与 uTools 跨设备同步。
const fs = require("node:fs");
const path = require("node:path");
const localDb = require("./local-db");
const { t } = require("./i18n");
const { guardedRequest } = require("./net-guard");

const DAY_MS = 24 * 60 * 60 * 1000;
const BUNDLE_SCHEMA = 1;
// catalog.json 原始约 7MB（gzip 前），上限放宽到 20MB；其余文本（labs 页/单个 SVG）给 4MB。
const CATALOG_MAX_BYTES = 20 * 1024 * 1024;
const TEXT_MAX_BYTES = 4 * 1024 * 1024;

// 与 model-brands.js 相同的候选目录：随包 dist/preload/shared 或仓库根目录（源码运行）。
const SHARED_DIR_CANDIDATES = [
  path.join(__dirname, "../shared/modelBrands"),
  path.join(__dirname, "../../../shared/modelBrands"),
  path.join(__dirname, "shared/modelBrands"),
];

let catalogBuild = null;
const loadCatalogBuild = () => {
  if (catalogBuild) return catalogBuild;
  const dir = SHARED_DIR_CANDIDATES.find((candidate) =>
    fs.existsSync(path.join(candidate, "catalogBuild.cjs")),
  );
  if (!dir) throw new Error("shared/modelBrands not found");
  catalogBuild = require(path.join(dir, "catalogBuild.cjs"));
  return catalogBuild;
};

const cacheDir = () => path.join(localDb.dataDir(), "cache", "model-catalog");
const cacheFile = () => path.join(cacheDir(), "catalog.json");

const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

const validateBundle = (bundle) =>
  isPlainObject(bundle) &&
  bundle.schemaVersion === BUNDLE_SCHEMA &&
  isPlainObject(bundle.presets) &&
  Array.isArray(bundle.presets.models) &&
  isPlainObject(bundle.brands) &&
  isPlainObject(bundle.brands.logos) &&
  isPlainObject(bundle.brands.labs) &&
  isPlainObject(bundle.brands.providers);

// 同步读缓存：preload 侧品牌解析（getCore）与渲染层拉数据共用，坏文件按无数据处理。
const readCache = () => {
  try {
    const bundle = JSON.parse(fs.readFileSync(cacheFile(), "utf8"));
    return validateBundle(bundle) ? bundle : null;
  } catch (e) {
    return null;
  }
};

const statusOf = (bundle) => ({
  ok: true,
  hasData: !!bundle,
  fetchedAt: (bundle && bundle.fetchedAt) || 0,
  generatedAt:
    (bundle && (bundle.generatedAt || (bundle.presets && bundle.presets.source && bundle.presets.source.catalogFetchedAt))) || "",
  presetCount: bundle ? bundle.presets.models.length : 0,
  logoCount: bundle ? Object.keys(bundle.brands.logos).length : 0,
});

const getModelCatalogStatus = () => statusOf(readCache());

// 渲染层启动时取整包（纯 JSON，可往返）。返回 Promise：桌面版走异步 RPC 通道。
const getModelCatalogData = async () => {
  const bundle = readCache();
  if (!bundle) return null;
  return {
    presets: bundle.presets,
    brands: bundle.brands,
    fetchedAt: bundle.fetchedAt || 0,
    generatedAt: bundle.generatedAt || "",
  };
};

const defaultFetchText = async (url) => {
  const { CATALOG_URL } = loadCatalogBuild();
  const res = await guardedRequest(url, {
    timeout: 20000,
    maxBytes: url === CATALOG_URL ? CATALOG_MAX_BYTES : TEXT_MAX_BYTES,
    headers: { "user-agent": "AgentDeck model-catalog" },
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(t("service.modelCatalog.requestFailed", { status: res.status }));
  }
  return res.body;
};

// 本地模型作者图标（Claude 标）：随包的 modelLogos 目录里有，读取失败按无覆盖处理。
const readLocalLogo = (logo) => {
  const safe = String(logo || "").replace(/[^\w-]/g, "");
  if (!safe) return null;
  const dir = SHARED_DIR_CANDIDATES.find((candidate) =>
    fs.existsSync(path.join(candidate, "catalogBuild.cjs")),
  );
  if (!dir) return null;
  try {
    return fs.readFileSync(path.join(dir, "modelLogos", `${safe}.svg`), "utf8");
  } catch (e) {
    return null;
  }
};

let inflight = null;

// 拉取并重新生成缓存。opts.force 跳过 24 小时间隔；opts.fetcher / opts.nowMs 供测试注入。
const refreshModelCatalog = (opts = {}) => {
  if (inflight) return inflight;
  inflight = (async () => {
    const now = opts.nowMs || Date.now();
    const cached = readCache();
    if (!opts.force && cached && cached.fetchedAt && now - cached.fetchedAt < DAY_MS) {
      return { ...statusOf(cached), updated: false };
    }

    const build = loadCatalogBuild();
    const fetcher = opts.fetcher || defaultFetchText;
    const catalogText = await fetcher(build.CATALOG_URL);
    let catalog;
    try {
      catalog = JSON.parse(catalogText);
    } catch (e) {
      throw new Error(t("service.modelCatalog.invalidData"));
    }
    if (!catalog || !catalog.models || !catalog.providers) {
      throw new Error(t("service.modelCatalog.invalidData"));
    }

    let labsHtml = "";
    try {
      labsHtml = await fetcher(build.LABS_URL);
    } catch (e) {
      console.error("[model-catalog] labs 拉取失败，回退 id 推断:", e && e.message ? e.message : e);
    }

    const { presets, brands } = await build.buildCatalog({
      catalog,
      labsHtml,
      fetchText: fetcher,
      readLocalLogo,
      logger: (...args) => console.error("[model-catalog]", ...args),
    });
    if (!presets || !Array.isArray(presets.models) || presets.models.length === 0) {
      throw new Error(t("service.modelCatalog.invalidData"));
    }

    const bundle = {
      schemaVersion: BUNDLE_SCHEMA,
      fetchedAt: Date.now(),
      generatedAt: presets.source && presets.source.catalogFetchedAt ? presets.source.catalogFetchedAt : "",
      presets,
      brands,
    };

    const dir = cacheDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `catalog.json.tmp-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(tmp, JSON.stringify(bundle), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, cacheFile());
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch (ignored) { /* 清理失败不掩盖原错误 */ }
      throw e;
    }

    // 托盘/用量侧的解析核心按旧缓存建过，置空后下次查询重建。
    try { require("./model-brands").invalidateCore(); } catch (e) { /* 核心下次调用仍会重建 */ }

    return { ...statusOf(bundle), updated: true };
  })();
  inflight.then(
    () => { inflight = null; },
    () => { inflight = null; },
  );
  return inflight;
};

// 启动/进插件时触发：距上次成功拉取不足 24 小时直接跳过。失败只记日志，不阻塞启动。
const maybeRefreshModelCatalog = () => {
  // 测试进程（tests/ 下的冒烟脚本）禁止真实出站：手动拉取在测试里走注入 fetcher。
  const underTests = /(?:^|\/)tests?\//.test(String(process.argv[1] || "").replace(/\\/g, "/"));
  if (process.env.AGENTDECK_NO_MODEL_CATALOG_REFRESH || underTests) return Promise.resolve(null);
  return refreshModelCatalog().catch((e) => {
    console.error("[model-catalog] 自动刷新失败:", e && e.message ? e.message : e);
    return null;
  });
};

module.exports = {
  getModelCatalogData,
  refreshModelCatalog,
  getModelCatalogStatus,
  maybeRefreshModelCatalog,
  readCache,
};
