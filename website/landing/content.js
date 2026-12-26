/**
 * 落地页文案（中英两套）与共享的应用清单。
 *
 * `agents` 是共享数据：品牌名、图标与能力标记与语言无关。
 * 其余文案按语言分组，组件通过 `useData().lang` 选一套。
 * 图标路径不带 base，由调用方用 withBase 拼接。
 */

/**
 * `scale` 是光学尺寸补偿：各 SVG 的 viewBox 与内边距不一致（Kimi 是 140×95 的宽图，
 * Command Code 几乎满版），直接按 80% 填充会显得大小不一。数值按「墨迹最长边 ≈ 图标框
 * 62%」归一化得出（icon-*.svg 逐张测量 alpha 包围盒），组件只负责套用。
 */
export const agents = [
  { id: 'claude', name: 'Claude Code', icon: 'icons/icon-claude.svg', scale: 0.96, mcp: true, skill: true, plugin: true, usage: true },
  { id: 'pi', name: 'Pi Agent', icon: 'icons/icon-pi.svg', scale: 1, mcp: true, skill: true, plugin: true, usage: true },
  { id: 'opencode', name: 'OpenCode', icon: 'icons/icon-opencode.svg', scale: 0.99, mcp: true, skill: true, plugin: true, usage: true },
  { id: 'codex', name: 'Codex', icon: 'icons/icon-codex.svg', scale: 1.03, mcp: false, skill: false, plugin: false, usage: true },
  { id: 'dsh', name: 'DSH', icon: 'icons/icon-dsh.svg', scale: 0.91, mcp: false, skill: false, plugin: false, usage: true },
  { id: 'grok', name: 'Grok Build', icon: 'icons/icon-grok.svg', scale: 0.78, mcp: true, skill: true, plugin: false, usage: true },
  { id: 'cline', name: 'Cline', icon: 'icons/icon-cline.svg', scale: 0.97, mcp: true, skill: true, plugin: false, usage: true },
  { id: 'commandcode', name: 'Command Code', icon: 'icons/icon-commandcode.svg', scale: 0.78, mcp: true, skill: true, plugin: false, usage: true },
  { id: 'omp', name: 'omp', icon: 'icons/icon-omp.svg', scale: 1.24, mcp: false, skill: false, plugin: false, usage: true },
  { id: 'kimi', name: 'Kimi Code', icon: 'icons/icon-kimi.svg', scale: 0.84, mcp: false, skill: false, plugin: false, usage: true },
  { id: 'minimax', name: 'MiniMax Code', icon: 'icons/icon-minimax.svg', scale: 0.85, mcp: false, skill: false, plugin: false, usage: true },
  { id: 'qoder', name: 'Qoder', icon: 'icons/icon-qoder.svg', scale: 0.91, mcp: false, skill: false, plugin: false, usage: false },
  { id: 'zcode', name: 'ZCode', icon: 'icons/icon-zcode.svg', scale: 0.92, mcp: false, skill: false, plugin: false, usage: true },
  { id: 'hermes', name: 'Hermes', icon: 'icons/icon-hermes.svg', scale: 0.91, mcp: false, skill: false, plugin: false, usage: false },
]

export const capabilityKeys = ['config', 'mcp', 'skill', 'plugin', 'usage']

const REPO = 'https://github.com/ShaneLevs/AgentDeck'
const RELEASES = `${REPO}/releases`

const zh = {
  brand: {
    name: 'AgentDeck',
    logo: 'icons/logo.svg',
    tagline: '一个窗口改完十四种 AI 编程 CLI 的配置',
    repo: REPO,
    releases: RELEASES,
    license: 'MIT License',
  },
  hero: {
    eyebrow: '本地配置管理器',
    titleLines: ['一个窗口，', '改完十四种 AI 编程', 'CLI 的配置'],
    lead: 'Claude Code 把配置写在 settings.json，Codex 写在 config.toml，Cline 写在 providers.json，格式和字段各不相同。AgentDeck 把它们收进一个窗口：Key 填一次，点一下切换，替你写进正确的文件，重启 CLI 后生效。',
    primary: { label: '下载桌面版', href: RELEASES, external: true },
    secondary: { label: '阅读文档', href: '/docs/' },
    facts: ['macOS · Windows · uTools', '数据留在本机'],
    scrollHint: '向下浏览',
  },
  deck: {
    nav: '页面导航',
    items: [
      { id: 'top', label: '概览' },
      { id: 'agents', label: '应用' },
      { id: 'install', label: '安装' },
      { id: 'gateway', label: '网关' },
      { id: 'privacy', label: '隐私' },
      { id: 'download', label: '下载' },
    ],
  },
  app: {
    windowTitle: 'AgentDeck',
    tabs: ['配置', 'MCP', 'Skill', '统计'],
    panelTitle: 'Claude Code',
    panelSub: '配置切换',
    status: '已保存到本机',
    segments: ['供应商', '模型映射'],
    providers: [
      { name: 'Anthropic 官方', model: 'claude-sonnet-4-5', tag: '当前', current: true },
      { name: '公司网关', model: 'claude-opus-4-1', tag: '' },
      { name: '自建代理', model: 'claude-haiku-4-5', tag: '' },
    ],
    fields: [
      { label: 'Base URL', value: 'https://api.anthropic.com' },
      { label: 'API Key', value: 'sk-ant-••••••••••••' },
      { label: '默认模型', value: 'claude-sonnet-4-5', select: true },
    ],
    footer: '写入 ~/.claude/settings.json',
  },
  sections: {
    agents: {
      eyebrow: '支持的应用',
      titleCount: 14,
      titleAfter: ' 个 CLI，一个配置入口',
      title: '14 个 CLI，一个配置入口',
      lead: '每个应用保留自己的配置文件，AgentDeck 只改它认识的字段，其余原样写回。支持 MCP、Skill、插件和统计的，在同一个窗口里一起管。',
      legend: '供应商与模型',
      legendNote: '亮起的圆点 = 还支持 MCP · Skill · 插件 · 统计',
    },
    shapes: {
      eyebrow: '两种装法',
      title: '两种安装方式',
      lead: '两个版本读同一个本机数据库，装哪个都行，之后再装另一个，配置已经在那里。区别只在怎么打开它。',
    },
    gateway: {
      eyebrow: '本地网关',
      title: '所有 CLI 走同一个本机入口',
      lead: '在 127.0.0.1:17877 起一个网关，把 Anthropic Messages、OpenAI Chat、Responses 三种协议互转，再按顺序下发给各个 CLI。换上游只改网关，agent 侧的配置不用动；关掉窗口也继续运行。',
      bullets: [
        '只监听本机回环，健康检查之外的请求校验随机密钥',
        '映射行的顺序就是下发顺序，改完自动重建托管配置（agent 侧配置由 AgentDeck 维护）',
        '手动编辑 agent 侧的 router 配置，会自动解除接管',
      ],
      steps: [
        { n: '01', title: '接收', desc: 'CLI 把请求发到 127.0.0.1:17877。' },
        { n: '02', title: '校验', desc: '检查随机密钥，识别来源协议。' },
        { n: '03', title: '转换', desc: 'Anthropic、OpenAI、Responses 互转。' },
        { n: '04', title: '转发', desc: '按映射顺序发往对应上游。' },
      ],
      link: { label: '网关配置说明', href: '/docs/gateway' },
      diagram: {
        label: '请求路径',
        clients: ['Claude Code', 'Codex', 'Cline'],
        node: { name: 'AgentDeck 网关', port: '127.0.0.1:17877' },
        protocols: ['Anthropic Messages', 'OpenAI Chat', 'Responses'],
        upstreams: ['Anthropic', 'OpenAI', '自建服务'],
      },
    },
    privacy: {
      eyebrow: '数据与隐私',
      title: '本机数据目录',
      lead: '配置和 Key 都存在这里，没有账号，也不中转模型请求。',
      path: '~/.agentdeck/',
      files: [
        { name: 'config_claude_7f3a.json', meta: 'Claude Code 配置' },
        { name: 'config_codex_2b91.json', meta: 'Codex 配置' },
        { name: 'usage_cache_c40e.json', meta: '统计' },
        { name: 'crypto.key', meta: '加密密钥' },
      ],
      points: [
        {
          title: '数据文件',
          desc: '配置、统计和订阅额度都写成目录里的普通 JSON，能直接看，也能整份备份。',
        },
        {
          title: '加密密钥',
          desc: 'API Key 用 AES-256-CBC 加密，密钥文件只有本账号能读，也不进跨设备同步。',
        },
        {
          title: '请求不中转',
          desc: '模型请求由各 CLI 自己发出，AgentDeck 不中转；订阅额度只连对应服务的官方域名。',
        },
      ],
      note: 'uTools 版和桌面版读同一个本机数据库。跨设备同步只传可移植的配置，凭据在同步前清空。',
      link: { label: '数据与隐私细节', href: '/docs/data-and-privacy' },
    },
    cta: {
      title: '选一个装上，五分钟后开始用',
      lead: '桌面版从 Releases 下载；uTools 版在插件商店搜索 AgentDeck。',
    },
  },
  agentsFooter: { label: '看完整对照表', href: '/docs/agents' },
  capabilityLabels: {
    config: '供应商与模型',
    mcp: 'MCP',
    skill: 'Skill',
    plugin: '插件',
    usage: '使用统计',
  },
  shapes: [
    {
      id: 'utools',
      name: 'uTools 插件',
      badge: '轻量 · 随手唤起',
      desc: '敲关键词唤起，改完关掉，不占额外窗口。',
      specs: [
        { k: '唤起', v: 'uTools 关键词' },
        { k: '网关', v: '随 uTools 启停' },
        { k: '安装', v: '插件商店' },
      ],
      fit: '适合 uTools 常开、只想顺手改一段配置的人。',
    },
    {
      id: 'desktop',
      name: '桌面应用',
      badge: 'macOS · Windows',
      desc: '独立窗口，托盘常驻。关掉窗口，本地网关还在跑。',
      specs: [
        { k: '唤起', v: '独立窗口 + 托盘' },
        { k: '网关', v: '关窗后继续运行' },
        { k: '安装', v: 'dmg / setup exe' },
      ],
      fit: '适合长时间开着网关、想在托盘里看额度的人。',
    },
  ],
  shapesFooter: { label: '安装方式与系统要求', href: '/docs/install' },
  footer: {
    links: [
      { label: '文档', href: '/docs/' },
      { label: '支持的应用', href: '/docs/agents' },
      { label: '数据与隐私', href: '/docs/data-and-privacy' },
      { label: 'GitHub', href: REPO, external: true },
      { label: 'Releases', href: RELEASES, external: true },
    ],
    license: 'MIT License',
    note: '数据默认保存在本机',
    nav: '页脚导航',
  },
}

const en = {
  brand: {
    name: 'AgentDeck',
    logo: 'icons/logo.svg',
    tagline: 'One window for the config of fourteen AI coding CLIs',
    repo: REPO,
    releases: RELEASES,
    license: 'MIT License',
  },
  hero: {
    eyebrow: 'Local config manager',
    titleLines: ['One window to edit', 'the config of', 'fourteen AI CLIs'],
    lead: 'Claude Code keeps its settings in settings.json, Codex in config.toml, Cline in providers.json — different formats, different fields. AgentDeck puts them in one window: enter a key once, click to switch, and it writes the right values into the right file. Restart the CLI to pick it up.',
    primary: { label: 'Download for desktop', href: RELEASES, external: true },
    secondary: { label: 'Read the docs', href: '/en/docs/' },
    facts: ['macOS · Windows · uTools', 'Data stays local'],
    scrollHint: 'Scroll',
  },
  deck: {
    nav: 'Page navigation',
    items: [
      { id: 'top', label: 'Overview' },
      { id: 'agents', label: 'Apps' },
      { id: 'install', label: 'Install' },
      { id: 'gateway', label: 'Gateway' },
      { id: 'privacy', label: 'Privacy' },
      { id: 'download', label: 'Download' },
    ],
  },
  app: {
    windowTitle: 'AgentDeck',
    tabs: ['Config', 'MCP', 'Skill', 'Usage'],
    panelTitle: 'Claude Code',
    panelSub: 'Config switch',
    status: 'Saved locally',
    segments: ['Providers', 'Model map'],
    providers: [
      { name: 'Anthropic official', model: 'claude-sonnet-4-5', tag: 'Current', current: true },
      { name: 'Company gateway', model: 'claude-opus-4-1', tag: '' },
      { name: 'Self-hosted proxy', model: 'claude-haiku-4-5', tag: '' },
    ],
    fields: [
      { label: 'Base URL', value: 'https://api.anthropic.com' },
      { label: 'API Key', value: 'sk-ant-••••••••••••' },
      { label: 'Default model', value: 'claude-sonnet-4-5', select: true },
    ],
    footer: 'Writes to ~/.claude/settings.json',
  },
  sections: {
    agents: {
      eyebrow: 'Supported apps',
      titleCount: 14,
      titleAfter: ' CLIs, one place to edit them',
      title: '14 CLIs, one place to edit them',
      lead: 'Each app keeps its own config files. AgentDeck only touches the fields it knows and writes the rest back untouched. Where an app supports MCP, skills, plugins or usage, it is managed in the same window.',
      legend: 'Providers and models',
      legendNote: 'A lit dot = it also supports MCP · Skill · Plugin · Usage',
    },
    shapes: {
      eyebrow: 'Two ways to install',
      title: 'Two ways to install',
      lead: 'Both read the same local database. Install one first, add the other later, and the config is already there. The only difference is how you open it.',
    },
    gateway: {
      eyebrow: 'Local gateway',
      title: 'Every CLI through one local entry',
      lead: 'A gateway on 127.0.0.1:17877 converts between Anthropic Messages, OpenAI Chat and Responses, then hands requests to each CLI in order. Changing upstream means editing the gateway only; the agent config stays put, and the gateway keeps running when the window closes.',
      bullets: [
        'Binds to loopback only; requests carry a random key the app issues',
        'Mapping rows run in order; saved changes rebuild managed config (the agent side is maintained by AgentDeck)',
        'Editing the router on the agent side releases the takeover',
      ],
      steps: [
        { n: '01', title: 'Receive', desc: 'A CLI sends to 127.0.0.1:17877.' },
        { n: '02', title: 'Check', desc: 'Verify the random key and the source protocol.' },
        { n: '03', title: 'Convert', desc: 'Anthropic, OpenAI and Responses in either direction.' },
        { n: '04', title: 'Forward', desc: 'Send upstream in mapping order.' },
      ],
      link: { label: 'Gateway setup', href: '/en/docs/gateway' },
      diagram: {
        label: 'Request path',
        clients: ['Claude Code', 'Codex', 'Cline'],
        node: { name: 'AgentDeck gateway', port: '127.0.0.1:17877' },
        protocols: ['Anthropic Messages', 'OpenAI Chat', 'Responses'],
        upstreams: ['Anthropic', 'OpenAI', 'Self-hosted'],
      },
    },
    privacy: {
      eyebrow: 'Data and privacy',
      title: 'The local data folder',
      lead: 'Config and keys live here. No account, and no relay for model requests.',
      path: '~/.agentdeck/',
      files: [
        { name: 'config_claude_7f3a.json', meta: 'Claude Code config' },
        { name: 'config_codex_2b91.json', meta: 'Codex config' },
        { name: 'usage_cache_c40e.json', meta: 'Usage' },
        { name: 'crypto.key', meta: 'Encryption key' },
      ],
      points: [
        {
          title: 'Data files',
          desc: 'Config, usage and quota are plain JSON files in the folder: readable, and easy to back up as a whole.',
        },
        {
          title: 'Encrypted keys',
          desc: 'API keys are encrypted with AES-256-CBC. The key file is readable only by your account and never enters device sync.',
        },
        {
          title: 'Requests are not relayed',
          desc: 'Each CLI sends its own model requests; AgentDeck does not relay them. Quota checks go straight to the service.',
        },
      ],
      note: 'The uTools and desktop builds read one local database. Device sync carries portable config only, with credentials cleared first.',
      link: { label: 'Data and privacy details', href: '/en/docs/data-and-privacy' },
    },
    cta: {
      title: 'Pick one and install it',
      lead: 'Get the desktop app from Releases, or search for AgentDeck in the uTools plugin store.',
    },
  },
  agentsFooter: { label: 'See the full capability table', href: '/en/docs/agents' },
  capabilityLabels: {
    config: 'Providers and models',
    mcp: 'MCP',
    skill: 'Skill',
    plugin: 'Plugin',
    usage: 'Usage',
  },
  shapes: [
    {
      id: 'utools',
      name: 'uTools plugin',
      badge: 'Lightweight · On demand',
      desc: 'Summon it by keyword, make the change, close it. No extra window.',
      specs: [
        { k: 'Summon', v: 'uTools keyword' },
        { k: 'Gateway', v: 'Stops with uTools' },
        { k: 'Install', v: 'Plugin store' },
      ],
      fit: 'For people who keep uTools open and edit config now and then.',
    },
    {
      id: 'desktop',
      name: 'Desktop app',
      badge: 'macOS · Windows',
      desc: 'Its own window and a tray panel. Close the window and the gateway keeps running.',
      specs: [
        { k: 'Summon', v: 'Window + tray' },
        { k: 'Gateway', v: 'Keeps running' },
        { k: 'Install', v: 'dmg / setup exe' },
      ],
      fit: 'For all-day gateways and quota checks from the tray.',
    },
  ],
  shapesFooter: { label: 'Install steps and requirements', href: '/en/docs/install' },
  footer: {
    links: [
      { label: 'Docs', href: '/en/docs/' },
      { label: 'Supported apps', href: '/en/docs/agents' },
      { label: 'Data and privacy', href: '/en/docs/data-and-privacy' },
      { label: 'GitHub', href: REPO, external: true },
      { label: 'Releases', href: RELEASES, external: true },
    ],
    license: 'MIT License',
    note: 'Your data stays on your machine',
    nav: 'Footer',
  },
}

export const landingContent = (lang) => (String(lang || '').startsWith('en') ? en : zh)
