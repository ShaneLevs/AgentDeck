// 模型目录运行时状态：数据由 preload 从 models.dev 拉取生成后缓存到
// ~/.agentdeck/cache/model-catalog/，渲染层启动及主窗口每次重新可见时经 window.services 取整包。
// 不再静态 import JSON 进包：所有依赖目录的查询（modelBrands / modelPresets）
// 都先读 catalogVersion，数据灌入后版本号 +1，computed 与模板渲染自动重算。
import { ref } from "vue";

export const catalogVersion = ref(0);

const state = {
  presets: null,
  brands: null,
  fetchedAt: 0,
  generatedAt: "",
};

export const getCatalogState = () => state;

let lastInstalledAt = 0;

const currentCatalogData = () =>
  state.presets && state.brands
    ? { presets: state.presets, brands: state.brands, fetchedAt: state.fetchedAt, generatedAt: state.generatedAt }
    : null;

export const installModelCatalogData = (data) => {
  if (!data || !data.presets || !data.brands) return false;
  state.presets = data.presets;
  state.brands = data.brands;
  state.fetchedAt = data.fetchedAt || 0;
  state.generatedAt = data.generatedAt || "";
  lastInstalledAt = Date.now();
  catalogVersion.value += 1;
  return true;
};

// 在 computed / 模板渲染期调用任意模型查询时顺带建立依赖：
// 本模块的查询入口不直接读 version，由各入口的 ensure* 统一读取。
export const touchCatalogVersion = () => catalogVersion.value;

let loading = null;

// 启动 / 插件重进时拉取已生成的缓存（preload 已在后台做每日刷新，这里只读盘）。
// 首启时缓存还没生成（后台拉取要几秒）：限定次数退避重试，拿到即停；
// 一直拿不到（离线）也只读几次空盘读就停手，不循环打扰。
const LOAD_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 刚灌入过的数据不重复读盘：窗口聚焦/可见事件可能一秒内连发多次。
const LOAD_THROTTLE_MS = 30000;

export const loadModelCatalog = () => {
  if (loading) return loading;
  const current = currentCatalogData();
  if (current && Date.now() - lastInstalledAt < LOAD_THROTTLE_MS) return Promise.resolve(current);
  loading = (async () => {
    let refreshRequested = false;
    try {
      const svc = typeof window !== "undefined" ? window.services : null;
      if (!svc || typeof svc.getModelCatalogData !== "function") return null;
      for (let attempt = 0; ; attempt += 1) {
        const data = await svc.getModelCatalogData();
        if (data) {
          installModelCatalogData(data);
          return data;
        }
        // 打开时发现从未拉到过数据：立即强制拉取一次，不等启动时的每日检查。
        // preload 可能已在拉（inflight 会被复用），拉到后下面的重试循环随即取整包灌入。
        if (!refreshRequested && typeof svc.refreshModelCatalog === "function") {
          refreshRequested = true;
          svc.refreshModelCatalog(true).catch(() => {});
        }
        if (attempt >= LOAD_RETRY_DELAYS_MS.length) return null;
        await sleep(LOAD_RETRY_DELAYS_MS[attempt]);
      }
    } catch (e) {
      return null;
    } finally {
      loading = null;
    }
  })();
  return loading;
};

// 主窗口每次重新可见时同步（桌面版从托盘唤出、uTools 重新进入都走这里）：
// 先把已落盘的缓存换上，再让 preload 按每日间隔检查 models.dev——
// 真正拉到新数据（updated）才重新取整包灌入，界面随即刷新；没拉到或不需更新则不动。
// 本身不等待拉取完成（可能要几秒到几十秒），图标好了自动补上。可见事件连发有节流。
let lastShowCheckAt = 0;

export const syncModelCatalogOnWindowShow = () => {
  const now = Date.now();
  if (now - lastShowCheckAt < LOAD_THROTTLE_MS) return;
  lastShowCheckAt = now;
  loadModelCatalog();
  const svc = typeof window !== "undefined" ? window.services : null;
  if (!svc || typeof svc.refreshModelCatalog !== "function") return;
  svc
    .refreshModelCatalog(false)
    .then(async (status) => {
      if (!status || !status.updated) return;
      const data = await svc.getModelCatalogData();
      if (data) installModelCatalogData(data);
    })
    .catch(() => {});
};

// 设置页手动拉取：强制 preload 从 models.dev 重新生成，再把新数据灌进渲染层。
export const pullLatestModelCatalog = async () => {
  const svc = window.services;
  const status = await svc.refreshModelCatalog(true);
  const data = await svc.getModelCatalogData();
  if (data) installModelCatalogData(data);
  return status;
};
