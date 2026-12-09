// GLM Team（智谱开放平台团队版）订阅用量。团队版只存在于中国区，固定 open.bigmodel.cn。
//
// 与个人版共用同一套 quota 网关和响应信封，解析逻辑直接复用 zai.js 导出的
// parseZaiUsage / parseZaiResponse；差别只在：查询串带 type=2，并额外要求
// bigmodel-organization / bigmodel-project 两个请求头选中团队配额池。
'use strict'

const core = require('./core')
const { parseZaiUsage, parseZaiResponse } = require('./zai')

const ZAI_TEAM_BASE_URL = 'https://open.bigmodel.cn'
const ZAI_TEAM_QUOTA_PATH = '/api/monitor/usage/quota/limit'
const ZAI_TEAM_QUOTA_URL = `${ZAI_TEAM_BASE_URL}${ZAI_TEAM_QUOTA_PATH}?type=2`

const isNonEmpty = (value) => typeof value === 'string' && value.trim() !== ''

module.exports = {
  id: 'zai-team',
  label: 'GLM Team',
  loginUrl: 'https://bigmodel.cn/coding-plan/team/usage-stats',
  authKind: 'apiKey',
  extraFields: [
    {
      key: 'organizationId',
      labelKey: 'commonApp.subscription.field.organizationId',
      type: 'text',
      secret: false,
      optional: false,
    },
    {
      key: 'projectId',
      labelKey: 'commonApp.subscription.field.projectId',
      type: 'text',
      secret: false,
      optional: false,
    },
  ],

  async fetchUsage(credential, extra, ctx) {
    const key = typeof credential === 'string' ? credential.trim() : ''
    const organization = isNonEmpty(extra?.organizationId) ? extra.organizationId.trim() : ''
    const project = isNonEmpty(extra?.projectId) ? extra.projectId.trim() : ''
    if (!key || !organization || !project) throw ctx.makeError(ctx.ERR_NO_KEY, 'api key, organization and project required')

    const res = await ctx.requestJsonRaw(ZAI_TEAM_QUOTA_URL, {
      Authorization: `Bearer ${key}`,
      'bigmodel-organization': organization,
      'bigmodel-project': project,
      Accept: 'application/json',
    })
    const body = parseZaiResponse(res, ctx)
    const usage = body.__noWindows ? { plan: '', windows: [] } : parseZaiUsage(body)
    const windows = usage.windows

    return {
      account: { name: '', email: '' },
      plan: usage.plan || 'Team',
      status: windows.length ? '' : 'unavailable',
      windows,
    }
  },
}

// 窗口 key 清单：session / week（来自 zai.parseZaiUsage 的 TOKENS_LIMIT / CREDIT_LIMIT），
// month（TIME_LIMIT 的 MCP 月度额度，labelKey='mcp'）。团队版不含 credits 余额窗口。
//
// i18n：复用已有 key，无新增 ——
//   commonApp.subscription.field.organizationId  （zh-CN「组织 ID」/ en-US "Organization ID"）
//   commonApp.subscription.field.projectId       （zh-CN「项目 ID」/ en-US "Project ID"）
//   commonApp.subscription.window.mcp            （zh-CN「MCP 额度」/ en-US "MCP quota"）

