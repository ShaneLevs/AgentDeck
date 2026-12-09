// 模型目录运行时状态：数据由 preload 从 models.dev 拉取生成后缓存到
// ~/.agentdeck/cache/model-catalog/，渲染层启动时经 window.services 取整包。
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

export const installModelCatalogData = (data) => {
  if (!data || !data.presets || !data.brands) return false;
  state.presets = data.presets;
  state.brands = data.brands;
  state.fetchedAt = data.fetchedAt || 0;
  state.generatedAt = data.generatedAt || "";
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

export const loadModelCatalog = () => {
  if (loading) return loading;
  loading = (async () => {
    try {
      const svc = typeof window !== "undefined" ? window.services : null;
      if (!svc || typeof svc.getModelCatalogData !== "function") return null;
      for (let attempt = 0; ; attempt += 1) {
        const data = await svc.getModelCatalogData();
        if (data) {
          installModelCatalogData(data);
          return data;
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

// 设置页手动拉取：强制 preload 从 models.dev 重新生成，再把新数据灌进渲染层。
export const pullLatestModelCatalog = async () => {
  const svc = window.services;
  const status = await svc.refreshModelCatalog(true);
  const data = await svc.getModelCatalogData();
  if (data) installModelCatalogData(data);
  return status;
};
