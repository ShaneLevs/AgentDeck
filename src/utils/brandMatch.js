// 品牌匹配入口（渲染层）：判定与数据都在 shared/modelBrands，与 preload / 托盘面板共用同一份。
// 这里只保留原来的导入路径与导出名。
import shared from "../../shared/modelBrands/brandMatch.cjs";

export const { normalizeBrandName, brandHost, prettifyBrandId, createBrandResolver } = shared;
