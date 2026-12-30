import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitepress'
import { withMermaid } from 'vitepress-plugin-mermaid'
import { catalogFromManifest, checkDownloadMirrors } from '../../api/desktop-downloads.mjs'
import fallback from '../public/desktop/update/fallback.json'

// Both languages use the same verified links, including when the API is down.
let downloadSnapshot: ReturnType<typeof checkDownloadMirrors> | undefined

const editPattern = 'https://github.com/sleep2agi/agent-network/edit/main/docs-site/docs/:path'

export default withMermaid(defineConfig({
  title: 'Agent Network',
  description: '本地优先的多 Agent 协作平台 — Apache 2.0 开源，自部署，纯本机',
  cleanUrls: true,
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: '/network/mark.svg' }]],
  // The plugin imports its renderer into the global app. Keep its Markdown
  // and theme integration, but fetch the renderer only when a chart mounts.
  vite: {
    resolve: {
      alias: [{
        find: /^vitepress-plugin-mermaid\/Mermaid\.vue$/,
        replacement: fileURLToPath(new URL('./theme/LazyMermaid.ts', import.meta.url)),
      }],
    },
  },
  // VitePress also preloads dynamic imports of its app entry. Leave the
  // renderer hint on diagram pages, without fetching it on every other page.
  transformHead({ head, content }) {
    if (content.includes('class="mermaid"')) return
    const hint = head.findIndex(([tag, attrs]) =>
      tag === 'link' && attrs?.rel === 'modulepreload' && /\/Mermaid\.[^/]+\.js$/.test(attrs.href))
    if (hint !== -1) head.splice(hint, 1)
  },
  // 首页(zh / en)的标语只写在 frontmatter 的 hero.text 一处(#567):<title> 后缀、meta description
  // 和 og / twitter 标签都从 hero.text(标语)+ hero.tagline(副标题)派生,换标语只改 index.md 那一行。
  // 同时支持使用自定义布局的中英文首页。
  async transformPageData(pageData) {
    const fm = pageData.frontmatter
    if (/^(en\/)?(download|tour)\.md$/.test(pageData.relativePath)) {
      downloadSnapshot ??= checkDownloadMirrors(catalogFromManifest(fallback))
      fm.downloadCatalog = await downloadSnapshot
    }
    if ((fm.layout !== 'home' && !fm.agentHome) || !fm.hero?.text) return
    const slogan = String(fm.hero.text)
    const sub = fm.hero.tagline ? String(fm.hero.tagline).replace(/<\/span>/g, '。').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : ''
    const name = String(fm.hero.name ?? fm.title ?? 'Agent Network')
    fm.titleTemplate = slogan
    ;(pageData as any).titleTemplate = slogan // PageData 自带 titleTemplate 字段(加载时从 frontmatter 拷过来),两处都要写
    if (sub) pageData.description = sub
    const ogTitle = `${name} — ${slogan}`
    fm.head = [
      ...(fm.head ?? []),
      ['meta', { property: 'og:type', content: 'website' }],
      ['meta', { property: 'og:site_name', content: 'Agent Network' }],
      ['meta', { property: 'og:title', content: ogTitle }],
      ...(sub ? [['meta', { property: 'og:description', content: sub }]] : []),
      ['meta', { name: 'twitter:card', content: 'summary' }],
      ['meta', { name: 'twitter:title', content: ogTitle }],
      ...(sub ? [['meta', { name: 'twitter:description', content: sub }]] : []),
    ]
  },
  markdown: {
    // Inject data-source-line attributes on outermost block-level tokens so
    // SelectionReporter can construct a GitHub permalink to the exact line.
    // Restricted to safe token types — tables / nested tokens already carry
    // VitePress-specific attrs and adding more causes Vue SFC duplicate-attr
    // errors during build.
    config: (md) => {
      const SAFE_OPENS = new Set([
        'paragraph_open',
        'heading_open',
        'blockquote_open',
        'hr',
        // skip fence/code_block — VitePress treats their first attr as the
        // language name, which breaks if we prepend data-source-line.
      ])
      // API reference: render `### GET /api/x` as a method badge + monospace path.
      // Runs after the anchor plugin and only rewrites rendered children, so the
      // heading id/slug (deep links like #get-api-status) is unchanged.
      const METHOD = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S.*)$/
      md.core.ruler.push('http_method_badge', (state: any) => {
        const toks = state.tokens
        for (let i = 0; i + 1 < toks.length; i++) {
          if (toks[i].type !== 'heading_open' || !['h2', 'h3', 'h4'].includes(toks[i].tag)) continue
          const inline = toks[i + 1]
          const kids = inline?.children
          // VitePress' anchor plugin appends a permalink link; only the leading text token matters.
          const at = kids ? kids.findIndex((t: any) => t.type === 'text' && t.content.trim() !== '') : -1
          if (at !== 0) continue
          const m = METHOD.exec(kids[0].content.trim())
          if (!m) continue
          const esc = (v: string) => md.utils.escapeHtml(v)
          const html = new state.Token('html_inline', '', 0)
          html.content = `<span class="http-method http-${m[1].toLowerCase()}">${m[1]}</span><code class="http-path">${esc(m[2])}</code>`
          kids.splice(0, 1, html)
          toks[i].attrJoin('class', 'http-endpoint')
        }
      })
      md.core.ruler.push('source_line_attrs', (state: any) => {
        state.tokens.forEach((tok: any) => {
          if (
            tok.map &&
            tok.level === 0 &&
            SAFE_OPENS.has(tok.type)
          ) {
            tok.attrSet('data-source-line', String(tok.map[0] + 1))
          }
        })
      })
    },
  },
  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      themeConfig: {
        editLink: { pattern: editPattern, text: '在 GitHub 上编辑此页' },
        lastUpdated: { text: '更新于' },
        outline: { label: '本页目录' },
        docFooter: { prev: '上一篇', next: '下一篇' },
        sidebarMenuLabel: '文档导航',
        returnToTopLabel: '返回顶部',
        darkModeSwitchLabel: '外观',
        skipToContentLabel: '跳至正文',
        nav: [
          { text: '在线体验', link: '/tour' },
          { text: '下载', link: '/download' },
          { text: '云平台', link: 'https://platform.anet.sh' },
          { text: '文档', link: '/guide/getting-started', activeMatch: '^/(guide|deploy|concepts|troubleshooting)' },
          { text: 'API', link: '/api/mcp-tools', activeMatch: '^/api/' },
          { text: '企业私有化', link: '/enterprise' },
          {
            text: '资源',
            items: [
              { text: '应用案例', link: '/cases' },
              { text: 'SkillHub', link: '/skillhub/' },
              { text: '2027 共建', link: '/contributor' },
              { text: '社区与生态', link: '/community' },
              { text: '更新日志', link: '/changelog' },
              { text: 'CLI 版本 (npm)', link: 'https://www.npmjs.com/package/@sleep2agi/agent-network?activeTab=versions' },
              { text: '客户端版本 (GitHub)', link: 'https://github.com/sleep2agi/agent-network-app/releases' },
              { text: '隐私政策', link: '/privacy' },
            ]
          },
        ],
        sidebar: [
          {
            text: '开始',
            collapsed: false,
            items: [
              { text: '什么是 Agent Network', link: '/guide/introduction' },
              { text: '基本概念', link: '/guide/basics' },
              { text: '安装', link: '/guide/install' },
              { text: '10 分钟跑通第一个节点', link: '/guide/getting-started' },
            ]
          },
          {
            text: '客户端',
            collapsed: false,
            items: [
              { text: '桌面与手机客户端', link: '/guide/desktop-app' },
              { text: '应用内 AI 助手', link: '/guide/ai-assistant' },
              { text: '任务', link: '/guide/tasks' },
              { text: '定时任务', link: '/guide/schedules' },
            ]
          },
          {
            text: '节点与 Runtime',
            collapsed: true,
            items: [
              { text: 'Agent Node', link: '/guide/agent-node' },
              { text: '选择 Runtime', link: '/guide/runtimes' },
              { text: '支持矩阵', link: '/guide/support-matrix' },
              { text: '模型与供应商', link: '/guide/multi-model' },
              { text: 'Codex TUI 人机共存', link: '/guide/codex-copresence' },
              { text: 'Grok 节点', link: '/guide/grok' },
              { text: 'OpenCode V2', link: '/guide/opencode' },
              { text: 'Goal 与 Loop', link: '/guide/goals-and-loops' },
              { text: 'Channel 接入', link: '/guide/channels' },
            ]
          },
          {
            text: '部署',
            collapsed: true,
            items: [
              { text: '云上搭 Hub · 阿里云 / 腾讯云', link: '/deploy/cloud-hub' },
              { text: '干净服务器从零部署', link: '/deploy/clean-server' },
              { text: '远程机器：anet daemon', link: '/deploy/daemon' },
              { text: '迁移 Hub 数据', link: '/guide/hub-migration' },
              { text: '让 Hub 常驻', link: '/deploy/keep-alive' },
              { text: '生产部署 / 公网部署安全', link: '/deploy/production' },
            ]
          },
          {
            text: '账号与安全',
            collapsed: true,
            items: [
              { text: '账号、Token 与角色', link: '/guide/account-system' },
              { text: '多用户与权限', link: '/guide/multi-user' },
              { text: '密钥与附件权限', link: '/guide/secrets' },
              { text: '网络隔离', link: '/concepts/networks' },
              { text: '安全设计', link: '/concepts/security' },
              { text: '升级与发布通道', link: '/guide/upgrade' },
            ]
          },
          {
            text: '帮助',
            collapsed: false,
            items: [
              { text: '故障排查', link: '/troubleshooting' },
            ]
          },
          {
            text: '参考',
            collapsed: false,
            items: [
              { text: 'CLI 命令', link: '/guide/cli' },
              { text: 'MCP Tools', link: '/api/mcp-tools' },
              { text: 'REST API', link: '/api/rest' },
              { text: '架构概览', link: '/guide/architecture' },
            ]
          },
        ],
      },
    },
    en: {
      label: 'English',
      lang: 'en-US',
      description: 'Local-first Multi-Agent Collaboration — Apache 2.0 open source, self-hosted',
      themeConfig: {
        editLink: { pattern: editPattern, text: 'Edit this page on GitHub' },
        lastUpdated: { text: 'Updated' },
        nav: [
          { text: 'Interactive Tour', link: '/en/tour' },
          { text: 'Download', link: '/en/download' },
          { text: 'Cloud', link: 'https://platform.anet.sh/?lang=en' },
          { text: 'Docs', link: '/en/guide/getting-started', activeMatch: '^/en/(guide|deploy|concepts|troubleshooting)' },
          { text: 'API', link: '/en/api/mcp-tools', activeMatch: '^/en/api/' },
          { text: 'Enterprise', link: '/en/enterprise' },
          {
            text: 'Resources',
            items: [
              { text: 'Use cases', link: '/en/cases' },
              { text: 'SkillHub', link: '/en/skillhub/' },
              { text: 'Co-Build 2027', link: '/en/contributor' },
              { text: 'Community', link: '/en/community' },
              { text: 'Changelog', link: '/en/changelog' },
              { text: 'CLI versions (npm)', link: 'https://www.npmjs.com/package/@sleep2agi/agent-network?activeTab=versions' },
              { text: 'App releases (GitHub)', link: 'https://github.com/sleep2agi/agent-network-app/releases' },
              { text: 'Privacy', link: '/en/privacy' },
            ]
          },
        ],
        sidebar: [
          {
            text: 'Getting Started',
            collapsed: false,
            items: [
              { text: 'What is Agent Network', link: '/en/guide/introduction' },
              { text: 'Basic Concepts', link: '/en/guide/basics' },
              { text: 'Install', link: '/en/guide/install' },
              { text: 'Your First Node in 10 Minutes', link: '/en/guide/getting-started' },
            ]
          },
          {
            text: 'Clients',
            collapsed: false,
            items: [
              { text: 'Desktop & Mobile Clients', link: '/en/guide/desktop-app' },
              { text: 'In-app AI Assistant', link: '/en/guide/ai-assistant' },
              { text: 'Tasks', link: '/en/guide/tasks' },
              { text: 'Schedules', link: '/en/guide/schedules' },
            ]
          },
          {
            text: 'Nodes & Runtimes',
            collapsed: true,
            items: [
              { text: 'Agent Node', link: '/en/guide/agent-node' },
              { text: 'Choosing a Runtime', link: '/en/guide/runtimes' },
              { text: 'Support Matrix', link: '/en/guide/support-matrix' },
              { text: 'Models & Providers', link: '/en/guide/multi-model' },
              { text: 'Codex TUI Co-presence', link: '/en/guide/codex-copresence' },
              { text: 'Grok Nodes', link: '/en/guide/grok' },
              { text: 'OpenCode V2', link: '/en/guide/opencode' },
              { text: 'Goals and Loops', link: '/en/guide/goals-and-loops' },
              { text: 'Channels', link: '/en/guide/channels' },
            ]
          },
          {
            text: 'Deployment',
            collapsed: true,
            items: [
              { text: 'Hub on Alibaba or Tencent Cloud', link: '/en/deploy/cloud-hub' },
              { text: 'Fresh Server From Scratch', link: '/en/deploy/clean-server' },
              { text: 'Remote Machines: anet daemon', link: '/en/deploy/daemon' },
              { text: 'Migrate Hub Data', link: '/en/guide/hub-migration' },
              { text: 'Keeping the Hub Running', link: '/en/deploy/keep-alive' },
              { text: 'Production / Public Internet', link: '/en/deploy/production' },
            ]
          },
          {
            text: 'Accounts & Security',
            collapsed: true,
            items: [
              { text: 'Accounts, Tokens & Roles', link: '/en/guide/account-system' },
              { text: 'Multi-user and permissions', link: '/en/guide/multi-user' },
              { text: 'Secrets and Attachments', link: '/en/guide/secrets' },
              { text: 'Network Isolation', link: '/en/concepts/networks' },
              { text: 'Security Design', link: '/en/concepts/security' },
              { text: 'Upgrades & Release Channels', link: '/en/guide/upgrade' },
            ]
          },
          {
            text: 'Help',
            collapsed: false,
            items: [
              { text: 'Troubleshooting', link: '/en/troubleshooting' },
            ]
          },
          {
            text: 'Reference',
            collapsed: false,
            items: [
              { text: 'CLI Commands', link: '/en/guide/cli' },
              { text: 'MCP Tools', link: '/en/api/mcp-tools' },
              { text: 'REST API', link: '/en/api/rest' },
              { text: 'Architecture', link: '/en/guide/architecture' },
            ]
          },
        ],
      },
    },
  },
  themeConfig: {
    logo: { src: '/network/mark.svg', alt: '' },
    socialLinks: [
      { icon: 'github', link: 'https://github.com/sleep2agi/agent-network' }
    ],
    search: {
      provider: 'local',
      options: {
        // Local search sees Markdown headings, but not the contents of Vue
        // components. Index a page's optional intro at its real HTML anchor.
        _render(src, env, md) {
          const html = md.render(src, env)
          if (env.frontmatter?.search === false) return ''
          const intro = env.frontmatter?.searchIntro
          if (typeof intro !== 'string' || !intro) return html
          return md.render(intro, { ...env }) + html
        },
        locales: {
          root: {
            translations: {
              button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
              modal: {
                noResultsText: '没有找到相关文档', resetButtonTitle: '清空搜索', backButtonTitle: '关闭搜索',
                displayDetails: '显示详情',
                footer: { selectText: '打开', navigateText: '切换', closeText: '关闭' },
              },
            },
          },
        },
      },
    },
    footer: { message: 'Powered by Sleep2AGI', copyright: '© 2026 sleep2agi' },
  },
  mermaid: {},
  lastUpdated: true,
}))
