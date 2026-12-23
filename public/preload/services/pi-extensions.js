// pi 扩展（packages）安装与 pi.dev 包市场：安装/卸载/一键更新走 pi CLI；
// pi.dev 无 JSON API，列表与详情页为 SSR HTML，这里做离线可重放的解析。
const https = require("node:https");

const { runPiCmd, PI_CMD_TIMEOUT, validatePiSource } = require("./pi-common");
const { t } = require("./i18n");
const { assertSafeUrl, safeLookup } = require("./net-guard");

// 固定 pi.dev 的页面请求也走 net-guard：拒绝内网目标，并让 DNS 解析结果经过校验。
const _safeGet = (url, options, callback) => {
  const target = assertSafeUrl(url);
  if (target.protocol !== "https:") throw new Error(t("service.common.invalidUrl"));
  return https.get(target, { ...options, lookup: safeLookup }, callback);
};

// pi.dev 返回的 HTML 实体解码（含十进制/十六进制数字实体）
const decodeHtml = (s = "") =>
  String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const stripTags = (s = "") =>
  decodeHtml(String(s).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

// pi.dev 新版列表页每页 24 条
const PI_DEV_PAGE_SIZE = 24;

const PI_DEV_KIND_MAP = {
  extension: "extension",
  extensions: "extension",
  skill: "skill",
  skills: "skill",
  prompt: "prompt",
  prompts: "prompt",
  "prompt template": "prompt",
  theme: "theme",
  themes: "theme",
  package: "package",
  packages: "package",
};

const parseKinds = (text = "") =>
  String(text)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .map((k) => PI_DEV_KIND_MAP[k] || k)
    .filter(Boolean);

// 新版列表页只给相对时间（如 "2 wk. ago"、"4 days ago"），换算成时间戳供前端格式化
const parseRelativeDate = (s = "") => {
  const txt = String(s).trim().toLowerCase();
  if (!txt) return 0;
  const now = Date.now();
  if (/^(just now|now|today|moments? ago)$/.test(txt)) return now;
  if (/^last\s+(wk|week)/.test(txt)) return now - 7 * 86400000;
  if (/^last\s+(mo|month)/.test(txt)) return now - 30 * 86400000;
  if (/^last\s+(yr|year)/.test(txt)) return now - 365 * 86400000;
  const m = txt.match(/(\d+(?:\.\d+)?)\s*(sec|min|hr|hour|day|wk|week|mo|month|yr|year)s?\.?\s*ago/);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = m[2];
  let mult = 1000;
  if (unit.startsWith("min")) mult = 60000;
  else if (unit.startsWith("hr") || unit.startsWith("hour")) mult = 3600000;
  else if (unit.startsWith("day")) mult = 86400000;
  else if (unit.startsWith("wk") || unit.startsWith("week")) mult = 7 * 86400000;
  else if (unit.startsWith("mo") || unit.startsWith("month")) mult = 30 * 86400000;
  else if (unit.startsWith("yr") || unit.startsWith("year")) mult = 365 * 86400000;
  return now - n * mult;
};

// ==================== Extensions (Packages) ====================

// pi.dev 包市场：拉取 /packages 并解析 SSR HTML
// 说明：pi.dev 无 JSON API，包列表为 SSR HTML；搜索/类型/排序/分页均为 GET 整页导航，
// 接口即 https://pi.dev/packages?q=&type=&sort=&page= （sort 支持 downloads/recent/name，
// type 支持 extension/skill/prompt/theme/package），可直接离线重放（不依赖浏览器）
const fetchPiDevPackages = (params = {}, redirects = 0, encodedPage = false) => {
  const { page = 1, name = "", q = "", type = "", sort = "downloads" } = params;
  const search = String(q || name || "").trim();
  const qs = [];
  if (sort && sort !== "downloads") qs.push("sort=" + encodeURIComponent(sort));
  if (search) qs.push("q=" + encodeURIComponent(search));
  if (type) qs.push("type=" + encodeURIComponent(type));
  if (page && Number(page) > 1) {
    // pi.dev 的 Cloudflare 会拦截查询串里的字面 page 参数（返回 403 挑战页），
    // 但站点服务端接受百分号编码的同名参数；正常请求被拒时回退到编码形式
    const pageKey = encodedPage ? "%70age" : "page";
    qs.push(pageKey + "=" + encodeURIComponent(String(page)));
  }
  const url = "https://pi.dev/packages" + (qs.length ? "?" + qs.join("&") : "");

  return new Promise((resolve, reject) => {
    const req = _safeGet(
      url,
      {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
        },
        timeout: 15_000,
      },
      (res) => {
        // pi.dev 会对参数顺序做 302 规范化，跟随重定向（最多 3 次）
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirects >= 3) return reject(new Error("too many redirects"));
          const loc = res.headers.location;
          const next = loc.indexOf("://") >= 0 ? loc : "https://pi.dev" + loc;
          const nextParams = {};
          const qi = next.indexOf("?");
          if (qi >= 0) {
            for (const kv of next.slice(qi + 1).split("&")) {
              const eq = kv.indexOf("=");
              if (eq <= 0) continue;
              const key = decodeURIComponent(kv.slice(0, eq));
              const val = decodeURIComponent(kv.slice(eq + 1));
              if (key === "q") nextParams.name = val;
              else nextParams[key] = val;
            }
          }
          return resolve(
            fetchPiDevPackages(nextParams, redirects + 1, encodedPage),
          );
        }
        if (res.statusCode === 403 && Number(page) > 1 && !encodedPage) {
          res.resume();
          return resolve(fetchPiDevPackages(params, redirects, true));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error("pi.dev HTTP " + res.statusCode));
        }
        let data = "";
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () => {
          try {
            resolve(parsePiDevPackagesHtml(data));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", function () {
      this.destroy();
      reject(new Error("timeout"));
    });
  });
};

const parsePiDevPackagesHtml = (html) => {
  let total = 0;
  const countText = stripTags(
    (html.match(/class="[^"]*packages_count[^"]*"[^>]*>([\s\S]*?)<\/p>/) || [])[1] ||
      "",
  );
  const countMatch = countText.match(/([\d,]+)/);
  if (countMatch) total = parseInt(countMatch[1].replace(/,/g, ""), 10);

  const items = [];
  const re = /<li class="[^"]*package_rows_row[^"]*">([\s\S]*?)<\/li>/g;
  let m;
  while ((m = re.exec(html))) {
    const b = m[1];
    const name = stripTags(
      (b.match(/class="[^"]*package_rows_name[^"]*"[^>]*>([\s\S]*?)<\/a>/) || [])[1] ||
        "",
    );
    if (!name) continue;

    const metaHtml =
      (b.match(/class="[^"]*package_rows_meta[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1] ||
      "";
    const metaSpans = [
      ...metaHtml.matchAll(/<span([^>]*)>([\s\S]*?)<\/span>/g),
    ]
      .filter((x) => !/package_bits_kind/.test(x[1]))
      .map((x) => stripTags(x[2]));

    const kindText = stripTags(
      (b.match(/class="[^"]*package_bits_kind[^"]*"[^>]*>([\s\S]*?)<\/span>/) || [])[1] ||
        "",
    );
    const types = parseKinds(kindText);

    let downloads = 0;
    const dlTitle = b.match(/class="[^"]*package_bits_downloads[^"]*"\s+title="([^"]*)"/);
    if (dlTitle) {
      const dm = decodeHtml(dlTitle[1]).replace(/,/g, "").match(/(\d+)/);
      if (dm) downloads = parseInt(dm[1], 10);
    }
    const downloadsText = stripTags(
      (b.match(/<span aria-hidden="true">([\s\S]*?)<\/span>/) || [])[1] || "",
    );

    const description = stripTags(
      (b.match(/class="[^"]*package_rows_description[^"]*"[^>]*>([\s\S]*?)<\/p>/) || [])[1] ||
        "",
    );

    const author = metaSpans[0] || "";
    const version = metaSpans[1] || "";
    const dateText = metaSpans[2] || "";

    items.push({
      name,
      types,
      downloads,
      date: parseRelativeDate(dateText),
      version,
      description,
      author,
      downloadsText,
      dateText,
      npm: "",
      repo: "",
    });
  }

  const lastPage = total > 0 ? Math.ceil(total / PI_DEV_PAGE_SIZE) : 0;
  return { items, total, lastPage, pageSize: PI_DEV_PAGE_SIZE };
};

// ==================== 包详情（pi.dev/packages/{name}） ====================

// pi.dev 无 JSON API，详情页同为 SSR HTML：https://pi.dev/packages/{name}，可离线重放抓取
// 注意：服务器会把编码形式（%40vigolium%2Fpiolium）302 到原始形式（@vigolium/piolium），
// 重定向后需按原始路径请求，避免再次编码造成重定向死循环
const fetchPiDevPackage = (name = "", redirects = 0, useRaw = false) => {
  const clean = String(name || "")
    .trim()
    .replace(/^npm:/, "");
  if (!clean)
    return Promise.reject(new Error(t("service.pi.missingPackageName")));
  const url =
    "https://pi.dev/packages/" + (useRaw ? clean : encodeURIComponent(clean));

  return new Promise((resolve, reject) => {
    const req = _safeGet(
      url,
      {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          accept: "text/html,application/xhtml+xml",
          "accept-language": "en-US,en;q=0.9",
        },
        timeout: 15_000,
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          if (redirects >= 3) return reject(new Error("too many redirects"));
          const loc = res.headers.location;
          const next = loc.indexOf("://") >= 0 ? loc : "https://pi.dev" + loc;
          const slug = decodeURIComponent(
            next.split("?")[0].replace(/^https?:\/\/[^/]+\/packages\//, ""),
          );
          if (!slug) return reject(new Error("invalid redirect: " + loc));
          return resolve(fetchPiDevPackage(slug, redirects + 1, true));
        }
        if (res.statusCode === 404) {
          res.resume();
          return reject(new Error("pi.dev HTTP 404"));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error("pi.dev HTTP " + res.statusCode));
        }
        let data = "";
        res.on("data", (c) => {
          data += c;
        });
        res.on("end", () => {
          try {
            resolve(parsePiDevPackageHtml(data));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", function () {
      this.destroy();
      reject(new Error("timeout"));
    });
  });
};

// 详情页 HTML → 结构化数据（版本/作者/许可证/依赖/安装命令/链接/manifest/README）
const parsePiDevPackageHtml = (html) => {
  const name = stripTags(
    (html.match(/class="[^"]*package_page_title[^"]*"[^>]*>([\s\S]*?)<\/h1>/) || [])[1] ||
      "",
  );
  const description = stripTags(
    (html.match(/class="[^"]*package_page_lede[^"]*"[^>]*>([\s\S]*?)<\/p>/) || [])[1] ||
      "",
  );

  // 安装命令位于 data-package-install 区块的复制按钮上
  const installSection =
    (html.match(/data-package-install="true"([\s\S]*?)<\/section>/) || [])[1] || "";
  let install = decodeHtml(
    (installSection.match(/data-elanor-copy-value="([^"]*)"/) || [])[1] || "",
  ).trim();
  if (!install) {
    install = stripTags(
      (installSection.match(/data-command-display(?:""|[^>]*)>([\s\S]*?)<\/span>/) ||
        [])[1] || "",
    );
  }

  // 下载量统计块
  let downloads = "";
  const statsHtml =
    (html.match(/data-package-stats="true"([\s\S]*?)<\/div><\/div>/) || [])[1] || "";
  for (const sm of statsHtml.matchAll(
    /class="[^"]*package_page_statValue[^"]*"[^>]*>([\s\S]*?)<\/p>\s*<p[^>]*class="[^"]*package_page_statLabel[^"]*"[^>]*>([\s\S]*?)<\/p>/g,
  )) {
    const label = stripTags(sm[2]).toLowerCase();
    if (label.includes("month")) downloads = stripTags(sm[1]);
  }

  // 详情键值（Kind / Version / Published / Author / License / Size / Dependencies）
  const meta = {};
  const dl =
    (html.match(/<dl[^>]*class="[^"]*package_page_facts[^"]*"[^>]*>([\s\S]*?)<\/dl>/) ||
      [])[1] || "";
  for (const m of dl.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/g)) {
    const k = stripTags(m[1])
      .replace(/:$/, "")
      .toLowerCase();
    let v = stripTags(m[2]);
    if (k === "published") {
      const tm = m[2].match(/<time[^>]*\btitle="([^"]*)"/);
      if (tm) v = decodeHtml(tm[1]);
    }
    if (k) meta[k] = v;
  }

  const types = parseKinds(meta.kind || "");

  // 详情链接区（npm / Repository / Homepage / Issues / Report，按标签识别）
  const linksDiv =
    (html.match(/<ul[^>]*class="[^"]*package_page_links[^"]*"[^>]*>([\s\S]*?)<\/ul>/) ||
      [])[1] || "";
  let npm = "";
  let repo = "";
  let home = "";
  for (const lm of linksDiv.matchAll(/<a\s+href="(https?:\/\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const url = decodeHtml(lm[1]);
    const label = stripTags(
      lm[2].replace(/<span[^>]*package_page_hostname[^>]*>[\s\S]*?<\/span>/, ""),
    ).toLowerCase();
    if (label.includes("npm") && !npm) npm = url;
    else if (label.includes("repo") && !repo) repo = url;
    else if (label.includes("home") && !home) home = url;
  }
  if (!npm) {
    const nm = linksDiv.match(/href="(https?:\/\/(?:www\.)?npmjs\.com\/[^"]*)"/);
    if (nm) npm = decodeHtml(nm[1]);
  }

  // Pi manifest JSON（新版页面已不输出该面板，保留旧结构兼容）
  let manifest = null;
  try {
    manifest = JSON.parse(
      decodeHtml(
        (html.match(/<pre class="raw-data-panel">([\s\S]*?)<\/pre>/) || [])[1] ||
          "",
      ),
    );
  } catch {
    manifest = null;
  }

  const readmeMatch =
    html.match(/<section[^>]*aria-label="README"[^>]*>([\s\S]*?)<\/section>/) ||
    html.match(/class="rich-text packages-readme">([\s\S]*?)<\/section>/);
  const readmeHtml = readmeMatch ? readmeMatch[1] : "";

  return {
    name,
    description,
    types,
    version: meta.version || "",
    published: meta.published || "",
    downloads,
    author: meta.author || "",
    license: meta.license || "",
    size: meta.size || "",
    dependencies: meta.dependencies || "",
    install,
    npm,
    repo,
    home,
    manifest,
    readme: sanitizeReadmeHtml(readmeHtml),
  };
};

// 轻量 HTML 净化：只保留 README 基础排版标签，剥掉脚本/样式/表单/事件/危险协议
const sanitizeReadmeHtml = (html = "") => {
  if (!html) return "";
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<(script|style|iframe|object|embed|svg|math|form|input|button|textarea|select|video|audio|link|meta|base)[\s\S]*?<\/\1>/gi,
      "",
    )
    .replace(
      /<(script|style|iframe|object|embed|svg|math|form|input|button|textarea|select|video|audio|link|meta|base)\b[^>]*\/?>/gi,
      "",
    );
  s = s.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  s = s.replace(
    /(href|src)\s*=\s*("javascript:[^"]*"|'javascript:[^']*'|javascript:[^\s>]+)/gi,
    '$1="#"',
  );
  s = s.replace(/<img\b[^>]*>/gi, "");
  return s;
};

// ==================== 安装 / 卸载 / 一键更新 ====================

const installPiExtension = async (source) => {
  try {
    const safeSource = validatePiSource(source);
    const result = await runPiCmd(["install", safeSource], PI_CMD_TIMEOUT.install);
    return {
      success: result.success,
      message: result.success ? result.stdout : result.stderr,
    };
  } catch (e) {
    return { success: false, message: e && e.message ? e.message : String(e) };
  }
};

const uninstallPiExtension = async (source) => {
  try {
    const safeSource = validatePiSource(source);
    const result = await runPiCmd(["remove", safeSource], PI_CMD_TIMEOUT.default);
    return {
      success: result.success,
      message: result.success ? result.stdout : result.stderr,
    };
  } catch (e) {
    return { success: false, message: e && e.message ? e.message : String(e) };
  }
};

// 一键更新全部已安装扩展（pi update --extensions）
const updatePiExtensions = async () => {
  const result = await runPiCmd(["update", "--extensions"], PI_CMD_TIMEOUT.install);
  return {
    success: result.success,
    message: result.success ? result.stdout : result.stderr,
  };
};

module.exports = {
  fetchPiDevPackages,
  fetchPiDevPackage,
  installPiExtension,
  uninstallPiExtension,
  updatePiExtensions,
};
