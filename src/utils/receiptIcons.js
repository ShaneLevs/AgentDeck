// 小票内联图标：Agent / 来源图标来自 public/icon-*.svg（构建期以原文打进虚拟模块），
// 模型品牌图标来自 models.dev 目录（当前由 modelBrands 解析），没有图标时返回 null 不画。
import rawIcons from "virtual:agent-icons";
import { AGENT_META } from "../composables/agentMeta";
import { modelBrandFromName } from "./modelBrands";
import { catalogVersion } from "./modelCatalogState";

const AGENT_ID_BY_LABEL = new Map(
  Object.entries(AGENT_META).map(([id, meta]) => [String(meta.name || "").trim().toLowerCase(), id]),
);

const ROOT_ATTR_DROP = /\s(?:xmlns(?::\w+)?|width|height|style|class|x|y|viewBox|preserveAspectRatio|xml:space)\s*=\s*["'][^"']*["']/gi;

const parseAgentSvg = (raw) => {
  const text = String(raw || "").trim();
  if (!text) return null;
  const open = text.match(/<svg\b([^>]*)>/i);
  if (!open) return null;
  const attrs = open[1] || "";
  const viewBox =
    (attrs.match(/\bviewBox\s*=\s*["']([^"']+)["']/i) || [])[1] || "0 0 64 64";
  const rootAttrs = attrs.replace(ROOT_ATTR_DROP, "").trim();
  const body = text
    .slice(open.index + open[0].length)
    .replace(/<\/svg\s*>[\s\S]*$/i, "")
    .replace(/<title\b[\s\S]*?<\/title\s*>/gi, "")
    .trim();
  if (!body) return null;
  return { viewBox, body, rootAttrs, monochrome: false };
};

const agentCache = new Map();
const modelCache = new Map();
let modelCacheVersion = -1;

export const resolveAgentId = (groupKind, key) => {
  const raw = String(key == null ? "" : key).trim();
  if (!raw) return "";
  if (groupKind === "agent" && AGENT_META[raw]) return raw;
  const byLabel = AGENT_ID_BY_LABEL.get(raw.toLowerCase());
  if (byLabel) return byLabel;
  const compact = raw.toLowerCase().replace(/[\s_-]+/g, "");
  for (const [id, meta] of Object.entries(AGENT_META)) {
    if (id.replace(/[\s_-]+/g, "") === compact) return id;
    if (String(meta.name || "").toLowerCase().replace(/[\s_-]+/g, "") === compact) return id;
  }
  return "";
};

export const agentSvgIcon = (agentId) => {
  if (!agentId || !AGENT_META[agentId]) return null;
  if (agentCache.has(agentId)) return agentCache.get(agentId);
  const iconPath = String(AGENT_META[agentId].icon || "");
  const file = (iconPath.match(/(icon-[^/?#]+\.svg)/) || [])[1] || "";
  const parsed = file ? parseAgentSvg(rawIcons[`/${file}`]) : null;
  agentCache.set(agentId, parsed);
  return parsed;
};

export const modelBrandIcon = (modelKey) => {
  const key = String(modelKey == null ? "" : modelKey).trim();
  if (!key) return null;
  const version = catalogVersion.value;
  if (version !== modelCacheVersion) {
    modelCache.clear();
    modelCacheVersion = version;
  }
  if (modelCache.has(key)) return modelCache.get(key);
  let icon = null;
  try {
    const brand = modelBrandFromName(key);
    const mark = brand && brand.mark;
    if (mark && mark.body) {
      icon = {
        viewBox: mark.viewBox || "0 0 24 24",
        body: mark.body,
        monochrome: true,
      };
    }
  } catch (e) {
    icon = null;
  }
  modelCache.set(key, icon);
  return icon;
};

export const clearReceiptIconCache = () => {
  modelCache.clear();
  modelCacheVersion = -1;
};
