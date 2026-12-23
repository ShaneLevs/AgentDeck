// 新增订阅适配器的登记表（原有 4 家仍写在 subscriptions.js 里，行为不变）。
//
// 新增站点只需：新建 providers/<id>.js 导出适配器对象，再在这里加一行 require。
// 顺序即 UI「服务」下拉里的顺序，排在原有四家之后。
//
// ==================== 适配器契约 ====================
// {
//   id: 'cline',                       // 唯一稳定 id，存进 DB，不能改
//   label: 'Cline',                    // 品牌名，不翻译
//   loginUrl: 'https://...',           // 「打开登录页 / 获取凭证」跳转地址
//   authKind: 'apiKey' | 'cookie',     // 主要凭证类型（决定表单长什么样）
//
//   // 可选：第二条凭证字段（如 Kimi 的网页 Token、GLM 的 region 选项）。
//   // 声明后编辑弹窗会多出对应输入框，值用 { key, extra } 一起传给 fetchUsage。
//   extraFields: [
//     { key: 'webToken', labelKey: 'subscription.field.webToken', secret: true, optional: true },
//     { key: 'region', type: 'select', labelKey: '...', optional: true,
//       options: [{ value: 'global', label: 'Global' }, { value: 'bigmodel-cn', label: 'BigModel CN' }] },
//   ],
//
//   // 可选：凭证可自动从本机客户端读取（如 Cline 登录态），返回 { credential } 或 null
//   discover: () => ({ credential: { ... }, extra: { ... }, source: 'Cline' }) | null,
//
//   // 可选：只接受手动粘贴整条 Cookie（如 Alibaba 控制台），UI 不显示自动读取 / 选择目录
//   manualCookieOnly: true,
//
//   // 可选：不同变体的登录页不同时，按 extra 返回实际地址（Alibaba 四种控制台）
//   loginUrlFor: (extra) => 'https://...',
//
//   // 必填：查询用量。credential 是主凭证字符串；extra 是 extraFields 的值对象。
//   // 返回值必须是纯 JSON 可往返结构（桌面版走 HTTP JSON），不含函数 / Buffer / Date：
//   // {
//   //   account: { name?, email? },      // 账号展示信息，可空
//   //   plan: '',                        // 套餐名，可空
//   //   status: '',                      // 上游状态文案，可空
//   //   periodStart?, periodEnd?, cancelAtPeriodEnd?,
//   //   billing?: 'balance',             // 余额型（DeepSeek）：额外带 balance / today / month
//   //   balance?: { currency, total, ... },
//   //   windows: [                       // 周期型：5 小时 / 今天 / 本周 / 本月 / credits
//   //     { key: 'session'|'week'|'month'|'d5'|'credits'|...,
//   //       percent?, remainingPercent?, resetsAt?, used?, limit?, remaining?,
//   //       currency?, labelKey?, description? },
//   //   ],
//   // }
//   // 失败时抛 core.makeError(code, msg)，code 用 core.ERR_* 之一，UI 按 code 出提示。
//   fetchUsage: async (credential, extra, ctx) => ({ ... }),
// }
//
// ctx（全部来自 core.js）：{ requestJson, requestJsonRaw, getJson, num, isNonEmptyString,
//   parseUrl, localTimeZone, percentOf, clampPercent, millisToIso, windowKeyOf, window,
//   makeError, ERR_* }。适配器不允许直接 require subscriptions.js / crypto / db。
'use strict'

const ADAPTERS = [
  // 参考 Javis603/token-monitor 的限额实现移植（MIT），只保留读取额度所需的接口与解析规则，
  // 凭证仍由本应用加密保存在本机，与上游项目无运行时依赖。
  require('./cline'),
  require('./kimi'),
  require('./zai'),
  require('./zai-team'),
  require('./minimax'),
  require('./ollama'),
  require('./volcengine'),
  require('./stepfun'),
  require('./alibaba'),
  require('./wylon'),
  require('./openkodo'),
  require('./thirdparty'),
]

module.exports = { ADAPTERS }
