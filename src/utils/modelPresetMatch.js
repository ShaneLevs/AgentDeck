// 模型预设匹配入口（渲染层）：判定规则在 shared/modelBrands/modelPresetMatch.cjs，
// 与 preload / 托盘面板共用同一份实现。重新导出保持原有名字与签名。
import shared from "../../shared/modelBrands/modelPresetMatch.cjs";

export const {
  createModelPresetMatcher,
  getPresetValues,
  tokenizeModelId,
  extractContextHint,
} = shared;
