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

// ---------- 图标 → 黑白像素网格（浏览器端实时栅格化） ----------
// 小票需要黑白像素风图标：把原始 SVG 画到离屏 canvas，按 16×16 网格采样并二值化。
// 同一份图标 SVG 只转换一次，结果挂到缓存的 icon 对象上并供 receiptSvg 画方块。
const PIXEL_GRID = 16;
const PIXEL_RENDER_SIZE = 128;
const PIXEL_THRESHOLD = 0.22;
const pixelTaskCache = new Map();

const iconFingerprint = (icon) =>
  `${icon.viewBox || ""}\n${icon.rootAttrs || ""}\n${icon.body || ""}`;

const renderIconPixelGrid = (icon) =>
  new Promise((resolve) => {
    if (typeof document === "undefined" || typeof Image === "undefined") {
      resolve(null);
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = PIXEL_RENDER_SIZE;
    canvas.height = PIXEL_RENDER_SIZE;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      resolve(null);
      return;
    }
    const viewBox = String(icon.viewBox || "0 0 24 24");
    const rootAttrs = icon.rootAttrs ? ` ${icon.rootAttrs}` : "";
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${PIXEL_RENDER_SIZE}" height="${PIXEL_RENDER_SIZE}"` +
      ` preserveAspectRatio="xMidYMid meet"${rootAttrs}>${icon.body || ""}</svg>`;
    const img = new Image();
    img.onload = () => {
      try {
        ctx.clearRect(0, 0, PIXEL_RENDER_SIZE, PIXEL_RENDER_SIZE);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(img, 0, 0, PIXEL_RENDER_SIZE, PIXEL_RENDER_SIZE);
        const data = ctx.getImageData(0, 0, PIXEL_RENDER_SIZE, PIXEL_RENDER_SIZE).data;
        const cells = new Uint8Array(PIXEL_GRID * PIXEL_GRID);
        const cellPx = PIXEL_RENDER_SIZE / PIXEL_GRID;
        let filledAny = false;
        let alphaAny = false;
        const alphaFallback = new Uint8Array(PIXEL_GRID * PIXEL_GRID);
        for (let gy = 0; gy < PIXEL_GRID; gy += 1) {
          for (let gx = 0; gx < PIXEL_GRID; gx += 1) {
            let inkCount = 0;
            let opaqueCount = 0;
            for (let py = 0; py < cellPx; py += 1) {
              const y = gy * cellPx + py;
              for (let px = 0; px < cellPx; px += 1) {
                const x = gx * cellPx + px;
                const i = (y * PIXEL_RENDER_SIZE + x) * 4;
                const alpha = data[i + 3];
                if (alpha < 48) continue;
                opaqueCount += 1;
                const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
                if (lum < 205) inkCount += 1;
              }
            }
            const total = cellPx * cellPx;
            const idx = gy * PIXEL_GRID + gx;
            const filled = inkCount / total >= PIXEL_THRESHOLD;
            if (filled) {
              cells[idx] = 1;
              filledAny = true;
            }
            if (opaqueCount / total >= PIXEL_THRESHOLD) {
              alphaFallback[idx] = 1;
              alphaAny = true;
            }
          }
        }
        // 全部是高亮颜色时退化成不透明轮廓，至少保留图标形状
        if (!filledAny && alphaAny) cells.set(alphaFallback);
        resolve({ grid: PIXEL_GRID, cells });
      } catch (e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });

const ensureIconPixel = (icon) => {
  if (!icon || icon.pixel) return Promise.resolve(icon && icon.pixel);
  if (!icon._pixelPromise) {
    const key = iconFingerprint(icon);
    let task = pixelTaskCache.get(key);
    if (!task) {
      task = renderIconPixelGrid(icon).catch(() => null);
      pixelTaskCache.set(key, task);
    }
    icon._pixelPromise = task.then((grid) => {
      icon._pixelPromise = null;
      if (grid) icon.pixel = grid;
      return grid;
    });
  }
  return icon._pixelPromise;
};

// 小票打开前预先把当前区间内用到的 Agent / 模型图标转成黑白像素网格
export const prepareReceiptIcons = async ({ agentIds = [], modelKeys = [] } = {}) => {
  const tasks = [];
  for (const agentId of agentIds) {
    const icon = agentSvgIcon(agentId);
    if (icon && !icon.pixel) tasks.push(ensureIconPixel(icon));
  }
  for (const modelKey of modelKeys) {
    const icon = modelBrandIcon(modelKey);
    if (icon && !icon.pixel) tasks.push(ensureIconPixel(icon));
  }
  if (tasks.length) await Promise.all(tasks);
};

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
