// 网关 Token 小票 · 像素风 SVG 生成器
// 参考 matsurimw/token-receipt 的「热敏打印机出纸」小票结构，改为像素风：
// 硬边阴影、像素锯齿纸边、像素图标、像素条码与方块彩纸，不依赖任何图片或滤镜。
// 纯函数：输入组装好的小票数据与翻译文案，输出可预览 / 可导出的 SVG 字符串。
// animate: "once"（弹窗预览，演一遍）| "loop"（导出动画 SVG，循环）| null（导出 PNG，定格最终画面）

const INK = "#23201a";
const DIM = "#7b7365";
const PAPER = "#f8f2df";
const FONT =
  "ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', 'PingFang SC', 'Microsoft YaHei', monospace";

// GitHub 官方 Octocat 轮廓（16×16），小票底部按灰色小图标缩放绘制
const GITHUB_MARK_PATH =
  "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z";

let uid = 0;

const esc = (s) =>
  String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const n = (v) => (Math.round(v * 100) / 100);
const makeRng = (seed) => {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
};

// 顶边像素锯齿、底边平直（接在打印机出纸口里）
const pixelPaperPath = (W, H) => {
  let d = `M0 4`;
  const tooth = 10;
  for (let x = 0; x < W; x += tooth) {
    d += `H${x + 5}V0H${x + 10}V4`;
  }
  d += `V${H}H0Z`;
  return d;
};

// 顶边平直（藏在顶部打印机出纸口里）、底边像素锯齿（全屏出票用）
const pixelPaperPathTopDown = (W, H) => {
  let d = `M0 0H${W}V${H - 5}`;
  for (let x = W; x > 0; x -= 10) {
    d += `H${x - 5}V${H}H${x - 10}V${H - 5}`;
  }
  d += `H0Z`;
  return d;
};

// 四角像素切角（缺掉 8×8 方块）
const pixelFramePath = (w, h, c = 8) =>
  `M${c} 0H${w - c}V${c}H${w}V${h - c}H${w - c}V${h}H${c}V${h - c}H0V${c}H${c}Z`;

const pixelRule = (xL, xR, yy) => {
  let out = "";
  for (let x = xL; x <= xR - 4; x += 8) {
    out += `<rect x="${x}" y="${n(yy)}" width="4" height="2" fill="${INK}" opacity=".82"/>`;
  }
  return out;
};

// 像素金币：用 12×12 像素掩码画一枚带 T 字镂空的硬币
const COIN_ROWS = [
  "....####....",
  "..########..",
  ".##########.",
  "############",
  "############",
  "############",
  "############",
  "############",
  "############",
  ".##########.",
  "..########..",
  "....####....",
];
const pixelCoin = (cx, cy, cell) => {
  const x0 = cx - 6 * cell;
  const y0 = cy - 6 * cell;
  let out = "";
  COIN_ROWS.forEach((row, ry) => {
    for (let rx = 0; rx < row.length; rx += 1) {
      if (row[rx] !== "#") continue;
      out += `<rect x="${n(x0 + rx * cell)}" y="${n(y0 + ry * cell)}" width="${cell}" height="${cell}" fill="${INK}"/>`;
    }
  });
  const topY = cy - 6;
  out += `<rect x="${n(cx - 6)}" y="${n(topY)}" width="12" height="4" fill="${PAPER}"/>`;
  out += `<rect x="${n(cx - 2)}" y="${n(topY)}" width="4" height="13" fill="${PAPER}"/>`;
  return out;
};

// 像素化品牌 Logo：头顶柚子的水豚（由 public/logo.svg 轮廓量化为 28×32 像素网格）
const LOGO_COLORS = {
  L: "#B7865B", // 浅棕毛色
  D: "#7E593B", // 深棕耳朵/斑块
  O: "#F0A63A", // 柚子
  G: "#455332", // 叶子
  K: "#362B1E", // 眼睛
  W: "#6198AA", // 底部水纹
};
const LOGO_ROWS = [
  "TTTTTTTTTTTTTGGTTTTTTTTTTTTT",
  "TTTTTTTTTTTTGGGTTTTTTTTTTTTT",
  "TTTTTTTTTTOOOOTTTTTTTTTTTTTT",
  "TTTTTTTTTOOOOOTTTTTTTTTTTTTT",
  "TTTTTTTTTOOOOOTTTTTTTTTTTTTT",
  "TTTTTTTTTOOOOOTDDTTTTTTTTTTT",
  "TTTTTLLLLLLLLLLDDDTTTTTTTTTT",
  "TTDDDLLLLLLLLLLLDDTTTTTTTTTT",
  "TDDDDDLLLLLLLLLLLTTTTTTTTTTT",
  "TDDDDDLLLLKKLLLLLLTTTTTTTTTT",
  "TDDDDDLLLLLLLLLLLLLTTTTTTTTT",
  "TDDDDDLLLLLLLLLLLLLTTTTTTTTT",
  "TDDDDDLLLLLLLLLLLLLLTTTTTTTT",
  "TDDDDDLLLLLLLLLLLLLLTTTTTTTT",
  "TTDDDLLLLLLLLLLLLLLLLLTTTTTT",
  "TTTTTLLLLLLLLLLLLLLLLLLTTTTT",
  "TTTTTTLLLLLLLLLLLLLLLLLLTTTT",
  "TTTTTTLLLLLLLLLLLLLLLLLLLTTT",
  "TTTTTTLLLLLLLLLLLLLLLLLLLLTT",
  "TTTTTLLLLLLLLLLLLLDDLLLLLLTT",
  "TTTTTLLLLLLLLLLLDDDDDDLLLLTT",
  "TTTTTLLLLLLLLLLDDDDDDDDLLLTT",
  "TTTTTDDLLDDDLLDDDDDDDDDLLLTT",
  "TTTTDDDLDDDDLLDDDDDDDDDLLLTT",
  "TTTTDDDLDDDDLLDDDDDDDDDLLLTT",
  "TTTTDDDLDDDDLLDDDDDDDDDLLTTT",
  "WWWTTTTTTTTTTTTTTTTTTTTTTWWW",
  "TWWWWWWWWWWWWWWWWWWWWWWWWWWT",
  "TTTTWWWWWWWWWWWWWWWWWWWWTTTT",
  "TTTWTTTTTTTTTTTTTTTTTTTTWTTT",
  "TTTWWWWWWWWWWWWWWWWWWWWWWTTT",
  "TTTTTTWWWWWWWWWWWWWWWWTTTTTT",
];
const pixelLogo = (cx, top, cell) => {
  const cols = LOGO_ROWS[0].length;
  const x0 = cx - (cols * cell) / 2;
  let shadow = "";
  let color = "";
  LOGO_ROWS.forEach((row, ry) => {
    let rx = 0;
    while (rx < cols) {
      const ch = row[rx];
      const fill = LOGO_COLORS[ch];
      if (!fill) {
        rx += 1;
        continue;
      }
      let end = rx + 1;
      while (end < cols && row[end] === ch) end += 1;
      const x = x0 + rx * cell;
      const y = top + ry * cell;
      const w = (end - rx) * cell;
      color += `<rect x="${n(x)}" y="${n(y)}" width="${w}" height="${cell}" fill="${fill}"/>`;
      shadow += `<rect x="${n(x)}" y="${n(y)}" width="${w}" height="${cell}"/>`;
      rx = end;
    }
  });
  return `<g transform="translate(3 4)" fill="#000" opacity=".14">${shadow}</g>${color}`;
};

// 小票正文宽度单位：ASCII=1，全角/CJK=2；按词或单字换行，避免英文说明溢出纸面
const charUnits = (ch) => (/[\u2E80-\uFFFF]/.test(ch) ? 2 : 1);
const wrapText = (str, maxUnits) => {
  const raw = String(str == null ? "" : str);
  const tokens = raw.match(/[\u2E80-\uFFFF]|[^\s\u2E80-\uFFFF]+|\s+/g) || [];
  const lines = [];
  let cur = "";
  let curUnits = 0;
  const pushLine = () => {
    if (cur.trim()) lines.push(cur.trim());
    cur = "";
    curUnits = 0;
  };
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      if (cur) {
        cur += " ";
        curUnits += 1;
      }
      continue;
    }
    const units = [...token].reduce((sum, ch) => sum + charUnits(ch), 0);
    if (units > maxUnits) {
      // 单个超长词（模型 ID 之类）：逐字符折断
      for (const ch of token) {
        const u = charUnits(ch);
        if (curUnits + u > maxUnits && cur) pushLine();
        cur += ch;
        curUnits += u;
      }
      continue;
    }
    if (curUnits + units > maxUnits && cur) pushLine();
    cur += token;
    curUnits += units;
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines;
};

// 内联图标：Agent 图标保留原色（原始 SVG 内联），模型品牌图标按小票墨色单色绘制。
// 同一张纸上多次出现同一图标时给 id 加前缀，避免 defs / gradient 冲突。
const scopeSvgIds = (body, prefix) => {
  if (!/\sid\s*=/.test(body)) return body;
  const ids = [...body.matchAll(/\sid\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
  let out = body;
  for (const rawId of ids) {
    const id = rawId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out
      .replace(new RegExp(`id\\s*=\\s*["']${id}["']`, "g"), `id="${prefix}${rawId}"`)
      .replace(new RegExp(`url\\(#${id}\\)`, "g"), `url(#${prefix}${rawId})`)
      .replace(new RegExp(`href\\s*=\\s*["']#${id}["']`, "g"), `href="#${prefix}${rawId}"`);
  }
  return out;
};

const iconMarkup = (icon, x, top, size, prefix) => {
  if (!icon || !icon.body) return "";
  const body = scopeSvgIds(icon.body, prefix);
  const attrs = icon.monochrome
    ? ` color="${INK}" fill="${INK}" stroke="${INK}"`
    : icon.rootAttrs
      ? ` ${icon.rootAttrs}`
      : "";
  return (
    `<svg x="${n(x)}" y="${n(top)}" width="${size}" height="${size}" viewBox="${esc(icon.viewBox || "0 0 24 24")}"` +
    ` preserveAspectRatio="xMidYMid meet" overflow="hidden" aria-hidden="true"${attrs}>${body}</svg>`
  );
};

// 小票正文：坐标以纸左上角为原点，返回 SVG 片段与纸高
const buildPaper = (data) => {
  const W = 420;
  const P = 26;
  const LH = 18;
  const TH = 5;
  const cx = W / 2;
  const xL = P;
  const xR = W - P;
  const xItem = xL + 10;
  const xTok = xR - 94;
  const L = data.labels;
  const body = [];
  let y = TH;
  let iconSeq = 0;
  const nextIconPrefix = () => `gr${++uid}i${++iconSeq}-`;

  const text = (x, s, o = {}) => {
    body.push(
      `<text x="${n(x)}" y="${n(y)}"${o.anchor ? ` text-anchor="${o.anchor}"` : ""} font-size="${o.size || 12}"` +
        `${o.bold ? ' font-weight="700"' : ""}${o.dim ? ` fill="${DIM}"` : ""}` +
        `${o.ls ? ` letter-spacing="${o.ls}"` : ""}>${esc(s)}</text>`,
    );
  };
  const rule = (kind) => {
    y += 11;
    if (kind === "double") {
      // 合计分隔：一条粗实线（像素风），不要画成两排虚线叠在一起
      body.push(`<rect x="${xL}" y="${n(y - 2)}" width="${xR - xL}" height="4" fill="${INK}" opacity=".85"/>`);
    } else {
      body.push(pixelRule(xL, xR, y));
    }
    y += 8;
  };
  const row = (label, tokensText, amountText, o = {}) => {
    y += LH;
    text(o.indent === false ? xL : xItem, label, { size: 12, bold: !!o.bold });
    if (tokensText != null) {
      text(xTok, tokensText, { anchor: "end", size: 12, bold: !!o.bold });
    }
    if (amountText != null) {
      text(xR, amountText, {
        anchor: "end",
        size: o.amountDim ? 11 : o.bold ? 12.5 : 12,
        bold: !!o.bold && !o.amountDim,
        dim: !!o.amountDim,
      });
    }
  };

  // 抬头：像素品牌 Logo（不再显示「TOKEN 小票」标题）、副标题、日期区间
  // 纸面顶部会被顶部打印机的机身遮住 22px，Logo 从第 26px 开始才不会被切到
  const logoTop = 26;
  body.push(pixelLogo(cx, logoTop, 2));
  y = logoTop + LOGO_ROWS.length * 2;
  y += 21;
  text(cx, L.subtitle, { anchor: "middle", size: 11, ls: 3 });
  y += 25;
  text(cx, data.dateText, { anchor: "middle", size: 12 });
  y += LH + 2;
  text(xL, `${L.no} ${data.receiptNo}`, { size: 10.5 });
  text(xR, `${L.printed} ${data.printedText}`, { anchor: "end", size: 10.5 });
  rule();
  y += LH - 4;
  text(xL, L.item, { size: 10.5 });
  text(xTok, L.tokens, { anchor: "end", size: 10.5 });
  text(xR, L.amount, { anchor: "end", size: 10.5 });
  y -= 4;
  rule();
  y -= 6;

  const sections = Array.isArray(data.sections) ? data.sections : [];
  if (!sections.length) {
    y += LH + 10;
    text(cx, L.none, { anchor: "middle", size: 12, dim: true });
    y += 4;
  } else {
    sections.forEach((sec, i) => {
      if (i) {
        rule();
        y -= 5;
      }
      y += LH + 4;
      let secLabelX = xL;
      if (sec.icon) {
        const secIconSize = 15;
        body.push(iconMarkup(sec.icon, xL, y - secIconSize + 2, secIconSize, nextIconPrefix()));
        secLabelX = xL + secIconSize + 5;
      }
      text(secLabelX, sec.label, { bold: true, size: 13.5, ls: 1 });
      if (sec.metaText) text(xR, sec.metaText, { anchor: "end", size: 10.5 });
      for (const line of sec.rows || []) {
        y += LH;
        let rowLabelX = xItem;
        if (line.icon) {
          const rowIconSize = 12;
          body.push(iconMarkup(line.icon, xItem, y - rowIconSize + 2, rowIconSize, nextIconPrefix()));
          rowLabelX = xItem + rowIconSize + 4;
        }
        text(rowLabelX, line.label, { size: 12 });
        text(xTok, line.tokensText, { anchor: "end", size: 12 });
        text(xR, line.amountText, {
          anchor: "end",
          size: line.amountDim ? 11 : 12,
          dim: !!line.amountDim,
          bold: false,
        });
      }
      y += 3;
      row(L.subtotal, sec.subtotalTokensText, sec.subtotalAmountText, {
        indent: false,
        bold: true,
        amountDim: !!sec.subtotalUnpriced,
      });
    });
  }
  rule("double");

  // 合计
  y += 24;
  text(xL, L.total, { bold: true, size: 15 });
  text(xR, data.totalTokensText, { anchor: "end", bold: true, size: 15 });
  y += 24;
  text(xL, L.apiAt, { bold: true, size: 15 });
  text(xR, data.totalAmountText, { anchor: "end", bold: true, size: 15 });
  rule();
  y += LH - 4;

  // 像素条码：只做样子，扫不出东西
  const code = String(data.barcodeText || "0").replace(/[^0-9A-Za-z]/g, "") || "0";
  const seq = [];
  for (let i = 0; i < code.length; i += 1) {
    const v = code.charCodeAt(i) * 7 + i * 3;
    seq.push(1 + (v % 3), 1 + ((v >> 2) % 2), 1 + ((v >> 3) % 3), 1 + ((v >> 1) % 2));
  }
  const moduleW = 2;
  const totalW = seq.reduce((a, b) => a + b, 0) * moduleW;
  let bx = cx - Math.min(totalW, W - 2 * P) / 2;
  const bars = [];
  y += 18;
  const barTop = y;
  seq.forEach((s, i) => {
    const w = s * moduleW;
    if (bx + w > xR) return;
    if (i % 2 === 0) {
      bars.push(`<rect x="${n(bx)}" y="${n(barTop)}" width="${w}" height="40" fill="${INK}"/>`);
    }
    bx += w;
  });
  body.push(bars.join(""));
  y += 40 + 15;
  text(cx, code, { anchor: "middle", size: 10.5, ls: 3 });
  y += 26;
  text(cx, L.thanks, { anchor: "middle", size: 11.5, ls: 1.5, bold: true });

  // 最底部：GitHub 图标 + 项目地址（灰色小字）
  y += 21;
  const ghLabel = "ShaneLevs/AgentDeck";
  const ghFontSize = 10.5;
  const ghLetterSpacing = 0.4;
  const ghIconSize = 11;
  const ghIconGap = 5;
  const ghTextW = ghLabel.length * ghFontSize * 0.6 + Math.max(0, ghLabel.length - 1) * ghLetterSpacing;
  const ghGroupW = ghIconSize + ghIconGap + ghTextW;
  const ghLeft = cx - ghGroupW / 2;
  const ghTop = y - ghFontSize * 0.88;
  body.push(
    `<g fill="${DIM}" opacity=".95">` +
      `<path transform="translate(${n(ghLeft)} ${n(ghTop)}) scale(${n(ghIconSize / 16)})" d="${GITHUB_MARK_PATH}"/>` +
      `<text x="${n(ghLeft + ghIconSize + ghIconGap)}" y="${n(y)}" font-size="${ghFontSize}" letter-spacing="${ghLetterSpacing}">${esc(ghLabel)}</text>` +
      `</g>`,
  );
  y += 24;

  return { W, H: y + TH, body: body.join("") };
};

const motionCss = (mode) => {
  const run = `8s ${mode === "loop" ? "infinite" : "1"} both`;
  return (
    `<style>` +
    `.gr-print{animation:gr-print ${run};animation-timing-function:steps(48,end)}` +
    `.gr-pop{animation:gr-pop ${run};transform-box:fill-box;transform-origin:center}` +
    `.gr-bit{animation:gr-bit ${run};transform-box:fill-box;transform-origin:center}` +
    `.gr-led{animation:gr-led ${run};animation-timing-function:steps(1,end)}` +
    `@keyframes gr-print{0%{transform:translateY(var(--h))}16%,100%{transform:none}}` +
    `@keyframes gr-pop{0%,8%{opacity:0;transform:scale(1.8)}12%,100%{opacity:1;transform:none}}` +
    `@keyframes gr-bit{0%,15%{opacity:0;transform:none}17%{opacity:1}34%{opacity:1}44%,100%{opacity:0;transform:translate(var(--x),var(--y)) rotate(var(--r))}}` +
    `@keyframes gr-led{0%,16%{opacity:1}17%,100%{opacity:.35}}` +
    `@media (prefers-reduced-motion:reduce){.gr-print,.gr-pop{animation:none}.gr-bit{animation:none;opacity:0}.gr-led{animation:none}}` +
    `</style>`
  );
};

// 出纸口迸出来的像素彩纸：从出纸口上方半圈散开（只画方块，像素风）
const confetti = (cx, cy) => {
  const rng = makeRng(23);
  const cols = ["#ff5a5f", "#ffb400", "#00e5a0", "#7c6cff", "#ff7ab8", "#4cc9f0", "#f9f871"];
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    const ang = Math.PI * (1.06 + rng() * 0.88);
    const dist = 80 + rng() * 210;
    const vars = `--x:${n(Math.cos(ang) * dist)}px;--y:${n(Math.sin(ang) * dist)}px;--r:${Math.floor(rng() * 540 - 270)}deg`;
    const size = 5 + Math.floor(rng() * 4);
    const fill = cols[i % cols.length];
    out += `<rect class="gr-bit" x="${n(cx - size / 2)}" y="${n(cy - size / 2)}" width="${size}" height="${size}" fill="${fill}" style="${vars}"/>`;
  }
  return out;
};

// 顶部打印机向下出纸：彩纸从出纸口下方半圈散开
const confettiTopDown = (cx, cy) => {
  const rng = makeRng(37);
  const cols = ["#ff5a5f", "#ffb400", "#00e5a0", "#7c6cff", "#ff7ab8", "#4cc9f0", "#f9f871"];
  let out = "";
  for (let i = 0; i < 34; i += 1) {
    const ang = Math.PI * (0.06 + rng() * 0.88);
    const dist = 70 + rng() * 200;
    const vars = `--x:${n(Math.cos(ang) * dist)}px;--y:${n(Math.sin(ang) * dist)}px;--r:${Math.floor(rng() * 540 - 270)}deg`;
    const size = 5 + Math.floor(rng() * 4);
    const fill = cols[i % cols.length];
    out += `<rect class="gr-bit" x="${n(cx - size / 2)}" y="${n(cy - size / 2)}" width="${size}" height="${size}" fill="${fill}" style="${vars}"/>`;
  }
  return out;
};

export function buildGatewayReceiptSvg(data, opts = {}) {
  const id = `gr${++uid}`;
  const paper = buildPaper(data);
  const W = paper.W;
  const pH = paper.H;
  const animate = opts.animate || null;

  const px = 84; // 纸在画框内的 x
  const top = 44;
  const extra = 36;
  const H = pH + extra;
  const py = top + H - 20; // 出纸口所在 y（纸底边下方 16px 是留白）
  const w = W + px * 2; // 588
  const h = py + 132; // 打印机机身下沿
  const bx = 30;
  const bw = w - bx * 2;
  const my = py + 6; // 机身顶边
  const mh = h - my;

  // ---------- 像素木桌背景 ----------
  const rng = makeRng(41);
  let wood = `<rect width="${w}" height="${h}" fill="#302116"/>`;
  for (let x = 0, i = 0; x < w; x += 126, i += 1) {
    wood += `<rect x="${x}" y="0" width="126" height="${h}" fill="${i % 2 ? "#38271a" : "#332317"}"/>`;
    wood += `<rect x="${x}" y="0" width="4" height="${h}" fill="#1e140d"/>`;
    wood += `<rect x="${x + 4}" y="0" width="2" height="${h}" fill="#4a3323" opacity=".7"/>`;
  }
  for (let i = 0; i < 90; i += 1) {
    const gx = Math.floor(rng() * w);
    const gy = Math.floor(rng() * h);
    const gw = 2 + Math.floor(rng() * 10);
    wood += `<rect x="${gx}" y="${gy}" width="${gw}" height="2" fill="${rng() > 0.5 ? "#23170f" : "#493222"}" opacity=".5"/>`;
  }
  // 几条像素斜纹光带，模拟桌面反光（硬边、无模糊）
  wood += `<g opacity=".08" fill="#ffe2b0">`;
  for (let i = 0; i < 4; i += 1) {
    const sx = 70 + i * 130;
    const sw = 18 + (i % 2) * 10;
    for (let yy = 0; yy < h; yy += 12) {
      wood += `<rect x="${sx - Math.floor(yy / 2)}" y="${yy}" width="${sw}" height="6"/>`;
    }
  }
  wood += `</g>`;

  // ---------- 纸面与出纸动效 ----------
  const paperD = pixelPaperPath(W, H);
  const prng = makeRng(7);
  let grain = "";
  for (let i = 0; i < 110; i += 1) {
    grain += `<rect x="${Math.floor(prng() * W)}" y="${Math.floor(prng() * H)}" width="2" height="2" fill="#d5c8aa" opacity=".45"/>`;
  }
  const paperGroup = animate ? `<g class="gr-print" style="--h:${H}px">` : `<g>`;
  const sheet =
    `<defs><clipPath id="${id}pc"><path d="${paperD}"/></clipPath></defs>` +
    `<g transform="translate(${px + 8} ${top + 12})"><path d="${paperD}" fill="#000" opacity=".36"/></g>` +
    `<g transform="translate(${px + 3} ${top + 4})"><path d="${paperD}" fill="#000" opacity=".22"/></g>` +
    `<g transform="translate(${px} ${top})">` +
    `<path d="${paperD}" fill="${PAPER}"/>` +
    `<g clip-path="url(#${id}pc)">${grain}<g font-family="${FONT}" fill="${INK}">${paper.body}</g></g>` +
    `</g>`;

  // ---------- 像素热敏打印机 ----------
  const ledY = py + 34;
  const lx = bx + bw - 112;
  const led = (yy, color, cls, glow) => {
    let out = "";
    if (glow) out += `<rect x="${lx - 2}" y="${yy - 2}" width="12" height="12" fill="${glow}" opacity=".28"/>`;
    out += `<rect class="${cls}" x="${lx}" y="${yy}" width="8" height="8" fill="${color}"/>`;
    out += `<rect x="${lx}" y="${yy}" width="8" height="2" fill="#fff" opacity=".3"/>`;
    return out;
  };
  const label = (x, yy, t) =>
    `<text x="${n(x)}" y="${n(yy)}" font-family="${FONT}" font-size="8" letter-spacing="1" fill="#9aa1ab">${esc(t)}</text>`;

  const machine =
    // 机身硬阴影
    `<rect x="${bx + 8}" y="${my + 10}" width="${bw}" height="${mh}" fill="#000" opacity=".42"/>` +
    // 机身本体 + 顶部高光带 + 左侧高光
    `<rect x="${bx}" y="${my}" width="${bw}" height="${mh}" fill="#242830"/>` +
    `<rect x="${bx}" y="${my}" width="${bw}" height="6" fill="#3d434e"/>` +
    `<rect x="${bx + bw - 4}" y="${my + 6}" width="4" height="${mh - 6}" fill="#171a20"/>` +
    `<rect x="${bx}" y="${my}" width="4" height="${mh}" fill="#30353e"/>` +
    // 像素铆钉
    [bx + 10, bx + bw - 20].map((xx) => `<rect x="${xx}" y="${my + 12}" width="4" height="4" fill="#59606c"/>`).join("") +
    // 出纸口：深槽 + 下沿高光 + 向下过渡阴影
    `<rect x="${px - 16}" y="${py - 2}" width="${W + 32}" height="18" fill="#060709"/>` +
    `<rect x="${px - 16}" y="${py + 16}" width="${W + 32}" height="3" fill="#4a505b" opacity=".75"/>` +
    `<rect x="${px - 16}" y="${py + 19}" width="${W + 32}" height="10" fill="#000" opacity=".14"/>` +
    `<rect x="${px - 16}" y="${py + 29}" width="${W + 32}" height="8" fill="#000" opacity=".08"/>` +
    // 型号与副标题
    `<text x="${bx + 22}" y="${my + 38}" font-family="${FONT}" font-size="16" font-weight="700" letter-spacing="3" fill="#8f97a3">TR-80</text>` +
    `<text x="${bx + 22}" y="${my + 52}" font-family="${FONT}" font-size="7.5" letter-spacing="1.6" fill="#69717c">THERMAL RECEIPT PRINTER</text>` +
    // LED 指示灯
    led(ledY, "#7dff68", "gr-led", "#63ff4e") + label(lx + 14, ledY + 8, "POWER") +
    led(ledY + 20, "#3b1a1a", "", "") + label(lx + 14, ledY + 28, "ERROR") +
    led(ledY + 40, "#4c3d1a", "", "") + label(lx + 14, ledY + 48, "PAPER") +
    // 像素 FEED 按钮
    `<rect x="${lx - 8}" y="${ledY + 60}" width="90" height="24" fill="#14171c"/>` +
    `<rect x="${lx - 6}" y="${ledY + 62}" width="86" height="20" fill="#343a44"/>` +
    `<rect x="${lx - 6}" y="${ledY + 62}" width="86" height="3" fill="#4d5561" opacity=".8"/>` +
    `<text x="${lx + 37}" y="${ledY + 76}" text-anchor="middle" font-family="${FONT}" font-size="8" letter-spacing="2" fill="#b5bcc7">FEED</text>` +
    // 机身底部装饰点阵
    `<g fill="#14171c" opacity=".7">` +
    Array.from({ length: 22 }, (_, i) => `<rect x="${bx + 10 + i * 8}" y="${h - 12}" width="4" height="2"/>`).join("") +
    `</g>`;

  const dWidget = `${paperGroup}${sheet}${machine}` +
    (animate ? `<g class="gr-pop">${confetti(px + W / 2, py + 2)}</g>` : "") +
    `</g>`;
  const frameClip = pixelFramePath(w, h, 8);
  const defs = `<defs><clipPath id="${id}fc"><path d="${frameClip}"/></clipPath></defs>`;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="geometricPrecision">` +
    (animate ? motionCss(animate) : "") +
    defs +
    `<g clip-path="url(#${id}fc)">${wood}${dWidget}</g>` +
    `</svg>`;
  return { svg, width: w, height: h };
}

// 全屏出票用：单独的纸面 SVG（透明背景，顶部平直、底部锯齿），由外层做逐行揭开动画与滚动
export function buildReceiptPaperSvg(data) {
  const id = `gp${++uid}`;
  const paper = buildPaper(data);
  const W = paper.W;
  const pH = paper.H;
  const PL = 16;
  const PT = 8;
  const PR = 16;
  const PB = 20;
  const w = W + PL + PR; // 452
  const h = pH + PT + PB;
  const paperD = pixelPaperPathTopDown(W, pH);
  const prng = makeRng(7);
  let grain = "";
  for (let i = 0; i < 110; i += 1) {
    grain += `<rect x="${Math.floor(prng() * W)}" y="${Math.floor(prng() * pH)}" width="2" height="2" fill="#d5c8aa" opacity=".45"/>`;
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="geometricPrecision">` +
    `<defs><clipPath id="${id}pc"><path d="${paperD}"/></clipPath></defs>` +
    `<g transform="translate(${PL + 8} ${PT + 12})"><path d="${paperD}" fill="#000" opacity=".36"/></g>` +
    `<g transform="translate(${PL + 3} ${PT + 4})"><path d="${paperD}" fill="#000" opacity=".22"/></g>` +
    `<g transform="translate(${PL} ${PT})">` +
    `<path d="${paperD}" fill="${PAPER}"/>` +
    `<g clip-path="url(#${id}pc)">${grain}<g font-family="${FONT}" fill="${INK}">${paper.body}</g></g>` +
    `</g>` +
    `</svg>`;
  return { svg, width: w, height: h };
}

// 全屏出票用：固定在屏幕顶部的打印机（透明背景，出纸口在机身底部；带彩纸）
export const RECEIPT_TOP_PRINTER = { width: 588, height: 380, bodyHeight: 138, slotTop: 116, sheetWidth: 452 };

const overlayMotionCss = () =>
  `<style>` +
  `.gr-pop{animation:gr-pop-ov 3s 1 both;transform-box:fill-box;transform-origin:center}` +
  `.gr-bit{animation:gr-bit-ov 3s 1 both;transform-box:fill-box;transform-origin:center}` +
  `.gr-led{animation:gr-led-ov 3s 1 both;animation-timing-function:steps(1,end)}` +
  `@keyframes gr-pop-ov{0%,62%{opacity:0;transform:scale(1.8)}66%,100%{opacity:1;transform:none}}` +
  `@keyframes gr-bit-ov{0%,64%{opacity:0;transform:none}66%{opacity:1}83%{opacity:1}98%,100%{opacity:0;transform:translate(var(--x),var(--y)) rotate(var(--r))}}` +
  `@keyframes gr-led-ov{0%,60%{opacity:1}61%,100%{opacity:.35}}` +
  `@media (prefers-reduced-motion:reduce){.gr-pop{animation:none}.gr-bit{animation:none;opacity:0}.gr-led{animation:none}}` +
  `</style>`;

export function buildReceiptMachineSvg(opts = {}) {
  const animate = !!opts.animate;
  const w = RECEIPT_TOP_PRINTER.width;
  const h = animate ? RECEIPT_TOP_PRINTER.height : 156;
  const bx = 30;
  const bw = w - bx * 2; // 528
  const mh = RECEIPT_TOP_PRINTER.bodyHeight; // 138
  const slotX = 68;
  const slotW = RECEIPT_TOP_PRINTER.sheetWidth; // 452
  const slotY = RECEIPT_TOP_PRINTER.slotTop; // 116
  const slotH = 20;
  const lx = bx + bw - 112;
  const ledY = 18;
  const led = (yy, color, cls, glow) => {
    let out = "";
    if (glow) out += `<rect x="${lx - 2}" y="${yy - 2}" width="12" height="12" fill="${glow}" opacity=".28"/>`;
    out += `<rect class="${cls}" x="${lx}" y="${yy}" width="8" height="8" fill="${color}"/>`;
    out += `<rect x="${lx}" y="${yy}" width="8" height="2" fill="#fff" opacity=".3"/>`;
    return out;
  };
  const label = (x, yy, text) =>
    `<text x="${n(x)}" y="${n(yy)}" font-family="${FONT}" font-size="8" letter-spacing="1" fill="#9aa1ab">${esc(text)}</text>`;

  const machine =
    `<rect x="${bx + 8}" y="10" width="${bw}" height="${mh}" fill="#000" opacity=".4"/>` +
    `<rect x="${bx}" y="0" width="${bw}" height="${mh}" fill="#242830"/>` +
    `<rect x="${bx}" y="0" width="${bw}" height="6" fill="#3d434e"/>` +
    `<rect x="${bx + bw - 4}" y="6" width="4" height="${mh - 6}" fill="#171a20"/>` +
    `<rect x="${bx}" y="0" width="4" height="${mh}" fill="#30353e"/>` +
    [bx + 10, bx + bw - 20].map((xx) => `<rect x="${xx}" y="12" width="4" height="4" fill="#59606c"/>`).join("") +
    // 机身上盖的像素散热槽
    Array.from({ length: 14 }, (_, i) => `<rect x="${bx + 150 + i * 10}" y="14" width="6" height="3" fill="#15181d"/>`).join("") +
    // 顶部型号
    `<text x="${bx + 22}" y="34" font-family="${FONT}" font-size="16" font-weight="700" letter-spacing="3" fill="#8f97a3">TR-80</text>` +
    `<text x="${bx + 22}" y="48" font-family="${FONT}" font-size="7.5" letter-spacing="1.6" fill="#69717c">THERMAL RECEIPT PRINTER</text>` +
    // LED 指示灯
    led(ledY, "#7dff68", "gr-led", "#63ff4e") + label(lx + 14, ledY + 8, "POWER") +
    led(ledY + 20, "#3b1a1a", "", "") + label(lx + 14, ledY + 28, "ERROR") +
    led(ledY + 40, "#4c3d1a", "", "") + label(lx + 14, ledY + 48, "PAPER") +
    // 像素 FEED 按钮
    `<rect x="${lx - 8}" y="78" width="90" height="24" fill="#14171c"/>` +
    `<rect x="${lx - 6}" y="80" width="86" height="20" fill="#343a44"/>` +
    `<rect x="${lx - 6}" y="80" width="86" height="3" fill="#4d5561" opacity=".8"/>` +
    `<text x="${lx + 37}" y="94" text-anchor="middle" font-family="${FONT}" font-size="8" letter-spacing="2" fill="#b5bcc7">FEED</text>` +
    // 出纸口：深槽 + 下沿高光（底边即机身下沿，纸从后面滑出）
    `<rect x="${slotX}" y="${slotY}" width="${slotW}" height="${slotH}" fill="#060709"/>` +
    `<rect x="${slotX}" y="${slotY}" width="${slotW}" height="2" fill="#000"/>` +
    `<rect x="${slotX}" y="${slotY + slotH}" width="${slotW}" height="2" fill="#4a505b" opacity=".75"/>` +
    // 机身底部装饰点阵
    `<g fill="#14171c" opacity=".7">` +
    Array.from({ length: 22 }, (_, i) => `<rect x="${bx + 10 + i * 8}" y="${mh - 8}" width="4" height="2"/>`).join("") +
    `</g>`;

  const confettiMarkup = animate
    ? `<g class="gr-pop">${confettiTopDown(w / 2, mh + 4)}</g>`
    : "";

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="geometricPrecision">` +
    (animate ? overlayMotionCss() : "") +
    machine +
    confettiMarkup +
    `</svg>`;
  return { svg, width: w, height: h };
}
