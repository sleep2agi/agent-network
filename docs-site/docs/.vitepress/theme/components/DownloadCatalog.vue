<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { useData, withBase } from 'vitepress'
import codexMark from '../marks/codex-color.svg?inline'
import claudeMark from '../marks/claudecode-color.svg?inline'
import openCodeLight from '../marks/opencode-light.svg?inline'
import openCodeDark from '../marks/opencode-dark.svg?inline'
import WindowsFileCheck from './WindowsFileCheck.vue'
import { compareDesktopVersions, parseVersion } from '../../../../api/desktop-update-latest.mjs'

type Asset = {
  platform: string
  kind: string
  role: 'install' | 'audit' | 'devtest'
  name: string
  bytes: number | null
  url: string | null
  mirrorUrl: string | null
  architecture?: string | null
  version?: string
  notesUrl?: string
  checksumUrl?: string
  digest?: string
}

type Platform = { id: string; assets: Asset[] }

type Catalog = {
  version: string
  tag: string
  source: string
  releaseUrl: string
  publishedAt: string | null
  platforms: Platform[]
}

type DesktopOs = 'macos' | 'windows' | 'linux'

const runtimeMarks = { codex: codexMark, claude: claudeMark, opencode: openCodeLight }

type LocalTool = {
  id: keyof typeof runtimeMarks
  name: string
  ids: string
  status: 'supported' | 'partial'
  statusLabel: string
  hint: string
  boundary: string
  auth: string
  fallback: string
  docSlug: string
  docLabel: string
}

const props = withDefaults(defineProps<{ lang?: 'zh' | 'en' }>(), { lang: 'zh' })
const zh = computed(() => props.lang !== 'en')
const { frontmatter } = useData()
const catalog = shallowRef<Catalog>(frontmatter.value.downloadCatalog)
const refreshFailed = ref(false)
const currentPlatform = ref('')
const isIos = computed(() => currentPlatform.value === 'ios')
const isPhone = computed(() => isIos.value || currentPlatform.value === 'android')
const isLinux = computed(() => currentPlatform.value === 'linux')
const selectedOs = ref<DesktopOs>('macos')

const t = (cn: string, en: string) => zh.value ? cn : en
const guide = (slug: string) => withBase(t('/guide/', '/en/guide/') + slug)
const githubReleases = 'https://github.com/sleep2agi/agent-network-app/releases'
// The store listing is independent of desktop releases. An IPA in the feed is for review only.
const iosStoreUrl = 'https://apps.apple.com/app/id6785448946'
const iosNote = computed(() => t('中国大陆区暂未上架', 'Not yet available in mainland China'))
const labels = computed(() => [
  { id: 'macos', name: 'macOS', hint: t('Apple 芯片', 'Apple Silicon'),
    instruction: t('打开 DMG，将 Agent Network 拖入「应用程序」，再从那里打开。', 'Open the DMG, drag Agent Network into Applications, then open it there.') },
  { id: 'windows', name: 'Windows', hint: 'Windows 10 / 11',
    instruction: t('双击 EXE，按照安装向导完成设置。企业批量部署可选 MSI。', 'Run the EXE and follow the setup wizard. For managed deployments, use the MSI if available.') },
  { id: 'linux', name: 'Linux', hint: 'Ubuntu 24.04',
    instruction: t('在软件安装器中打开 DEB 软件包。', 'Open the DEB package in your software installer.') },
  { id: 'android', name: 'Android', hint: 'Android 7.0+',
    instruction: t('在手机上打开下载的 APK 完成安装，再用已有的 Hub 地址和账号登录。', 'Open the APK on your phone to install it. Sign in with your Hub address and account.') },
  { id: 'harmony', name: t('鸿蒙', 'HarmonyOS'), hint: 'HarmonyOS NEXT',
    instruction: t('请按发布说明中的步骤安装。', 'Follow the installation steps in the release notes.') },
])

const desktopOsTabs: Array<{ id: DesktopOs; label: string }> = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
]

const osRuntimeSummary = computed<Record<DesktopOs, string>>(() => ({
  macos: t(
    'Apple 芯片 Mac 可直接选择「本地工作区」。',
    'On a Mac with Apple silicon, choose Local workspace the first time you open ANet.',
  ),
  windows: t(
    '打开「新建节点」查看可用工具。下表列出原生 Windows 的接入条件。',
    'Check New node for tools ready on this PC. Codex and OpenCode have specific command-line requirements.',
  ),
  linux: t(
    '在运行任务的 Linux 电脑上安装 anet 命令行工具，再选择要接入的助手。',
    'Install the anet CLI on the Linux machine that will run your tasks, then connect an assistant.',
  ),
}))

const osRuntimeMatrix = computed<Record<DesktopOs, LocalTool[]>>(() => ({
  macos: [
    {
      id: 'codex',
      name: 'Codex',
      ids: 'codex-sdk · codex-app-server',
      status: 'supported',
      statusLabel: t('本机可用', 'Supported'),
      hint: t('用 ChatGPT 账号或 API 密钥登录', 'Sign in with ChatGPT or use an API key'),
      boundary: t(
        '需要后台接单时选 codex-sdk。想在终端中一起操作，选 codex-cli，通过 tmux 共用会话。',
        'Choose codex-sdk for background tasks. For a shared tmux session, choose codex-cli.',
      ),
      auth: t(
        '在终端运行 codex login，用 ChatGPT 账号登录。使用 API 密钥时，在节点配置中填写 OPENAI_API_KEY。',
        'Run codex login in a local terminal (reuses your ChatGPT plan) or set OPENAI_API_KEY in node config.',
      ),
      fallback: t(
        '找不到这台电脑？在「服务器」里重新扫描。提示未登录时，重新运行 codex login。仍然无法连接可运行 anet doctor 检查。',
        'If the Mac is missing, rescan it in Servers. Run codex login to sign in again or anet doctor to diagnose connection issues.',
      ),
      docSlug: 'codex-copresence',
      docLabel: t('Codex 指南', 'Codex guide'),
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      ids: 'opencode-cli · V1 / V2',
      status: 'partial',
      statusLabel: t('V1 可用', 'V1 supported'),
      hint: t('默认使用 V1，V2 共享服务仍在预览中', 'Use V1 by default. V2 shared servers are in preview.'),
      boundary: t(
        'V1 支持后台运行和终端共存，默认关闭本机工具。V2 共享服务仅支持共存模式，目前在 Linux 上完成验证，桌面向导暂不支持创建。',
        'V1 can run in the background or share a terminal. Local tools are off by default. V2 shared sessions were verified on Linux and cannot yet be created in the desktop wizard.',
      ),
      auth: t(
        'V1 可配置 ANTHROPIC_API_KEY，或运行 anet opencode auth-login。V2 读取本机 opencode.json 和环境变量。',
        'For V1, set ANTHROPIC_API_KEY or run anet opencode auth-login. V2 reads opencode.json and local environment variables.',
      ),
      fallback: t(
        'V1 免费 Zen 模型不接受默认安全设置时，换用提供密钥的服务。版本不匹配时，运行 opencode --version，并确认 V1、V2 分开安装。',
        'If free Zen rejects the default settings, use a provider with an API key. For version errors, check opencode --version and install V1 and V2 separately.',
      ),
      docSlug: 'opencode',
      docLabel: t('OpenCode V2 指南', 'OpenCode V2 guide'),
    },
    {
      id: 'claude',
      name: 'Claude Agent SDK',
      ids: 'claude-agent-sdk · claude-code-cli',
      status: 'supported',
      statusLabel: t('本机可用', 'Supported'),
      hint: t('用 API 密钥或 Claude Code 账号登录', 'Use a provider API key or sign in with Claude Code'),
      boundary: t(
        '支持 Anthropic，也支持 MiniMax、DeepSeek、GLM、Kimi、OpenRouter 和 vLLM 等兼容接口。',
        'Verified with local daemon and CLI. Connects Anthropic or compatible providers (MiniMax, DeepSeek, GLM, Kimi, OpenRouter, vLLM); choose claude-code-cli to reuse a Claude subscription.',
      ),
      auth: t(
        '在向导中选择供应商，填写 API 密钥或引用 Hub 已有的密钥。使用 Claude 订阅时，选择 claude-code-cli 并先运行 claude auth login。',
        'Pick a provider and enter an API key (or Hub Vault reference) in the wizard; for claude-code-cli, run claude auth login locally first.',
      ),
      fallback: t(
        '遇到 401 或收不到回复时，检查 ANTHROPIC_BASE_URL 与密钥是否匹配，或在终端运行 anet doctor。',
        'On 401 or silent turns: verify ANTHROPIC_BASE_URL matches your API key, inspect node logs, or run anet doctor in the project directory.',
      ),
      docSlug: 'multi-model',
      docLabel: t('模型与供应商', 'Models & providers'),
    },
  ],
  windows: [
    {
      id: 'codex',
      name: 'Codex',
      ids: 'codex-app-server',
      status: 'partial',
      statusLabel: t('仅共存模式', 'Shared terminal only'),
      hint: t('用 PowerShell 登录并保持终端打开', 'Sign in with PowerShell and keep the terminal open'),
      boundary: t(
        '原生 Windows 的 anet 命令行工具只允许启动 Codex 共存模式。桌面应用可能没有这个选项。',
        'On native Windows, the standalone anet CLI requires Codex co-presence. The desktop picker may omit this option.',
      ),
      auth: t(
        '在 PowerShell 里运行 codex login。创建节点时选「codex-cli — Codex 共存 TUI」，保留终端窗口。',
        'Run codex login in PowerShell. Pick the codex-cli co-presence option when creating the node and keep the terminal open.',
      ),
      fallback: t(
        '没有这个选项？先用团队已有的 Codex 节点。原生 Windows 不能启动 codex-sdk。',
        'Missing that option? Use a team Codex node. Native Windows cannot start codex-sdk.',
      ),
      docSlug: 'codex-copresence',
      docLabel: t('Codex 共存指南', 'Codex co-presence'),
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      ids: 'opencode-cli · V2',
      status: 'partial',
      statusLabel: t('仅限已有服务', 'Existing server only'),
      hint: t('连接本机已运行的 V2 共享服务', 'Connect to a local V2 server that is already running'),
      boundary: t(
        '原生 Windows 的 anet 命令行工具仅允许连接本机已运行的 V2 共享服务。V1 和由节点自行启动的服务均不可用。',
        'On native Windows, the standalone anet CLI only accepts an existing local V2 shared server. V1 and node-managed servers are unavailable.',
      ),
      auth: t(
        '需要服务地址和本机密码文件。V2 会启用本机工具，只接可信任务。',
        'Provide the server URL and a local password file. V2 enables local tools, so only accept trusted tasks.',
      ),
      fallback: t(
        '没有共享服务？登录已有 Hub，选择在线的 OpenCode 节点。桌面快捷创建默认使用 V1。',
        'No shared server? Sign in to an existing Hub and select an online OpenCode node. Desktop quick create defaults to V1.',
      ),
      docSlug: 'opencode',
      docLabel: t('OpenCode 指南', 'OpenCode guide'),
    },
    {
      id: 'claude',
      name: 'Claude Agent SDK',
      ids: 'claude-agent-sdk',
      status: 'supported',
      statusLabel: t('本机默认', 'Local default'),
      hint: t('在新建节点时选择模型供应商并授权', 'Select a provider and sign in when creating a node'),
      boundary: t(
        'Windows 默认提供此选项。先确认本机工具和账号已就绪。',
        'This is the default local runtime on Windows. Check that the tool and account are ready on this PC.',
      ),
      auth: t(
        '按所选模型供应商的提示完成授权。需要 API 密钥时，在本机配置页填写。',
        'Follow the model provider’s sign-in steps. If it requires an API key, enter it in local settings.',
      ),
      fallback: t(
        '找不到工具时，到「服务器」重新扫描本机。已有团队节点也可以直接登录使用。',
        'If the tool is missing, rescan this PC under Servers. You can also sign in to use an existing team node.',
      ),
      docSlug: 'runtimes',
      docLabel: t('运行时指南', 'Runtime guide'),
    },
  ],
  linux: [
    {
      id: 'codex',
      name: 'Codex',
      ids: 'codex-sdk · codex-app-server',
      status: 'supported',
      statusLabel: t('本机可用', 'Supported'),
      hint: t('用 ChatGPT 账号或 API 密钥登录', 'Sign in with ChatGPT or use an API key'),
      boundary: t(
        'CLI、本机 daemon 创建/启停以及 codex-app-server（tmux 人机共存）在 Linux 均已验证可用。',
        'CLI, local daemon create/lifecycle, and codex-app-server tmux co-presence are all verified on Linux.',
      ),
      auth: t(
        '本机先运行 codex login，或通过节点环境变量提供 OPENAI_API_KEY。',
        'Sign in locally with codex login or provide OPENAI_API_KEY via node environment.',
      ),
      fallback: t(
        '节点未上线或无回复时，在项目目录运行 anet doctor 并查看 .anet/nodes/<alias>/logs/ 定位登录或网络错误。',
        'If a node stays offline or silent, run anet doctor in the project directory and inspect .anet/nodes/<alias>/logs/.',
      ),
      docSlug: 'codex-copresence',
      docLabel: t('Codex 指南', 'Codex guide'),
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      ids: 'opencode-cli · V1 / V2',
      status: 'supported',
      statusLabel: t('支持 V1 和 V2', 'V1 and V2'),
      hint: t('V2 共享服务仍在预览中', 'Use V1 or connect to a V2 shared server (preview)'),
      boundary: t(
        'V1 支持后台运行和终端共存，默认关闭本机工具。V2 共享服务仅支持共存模式，会启用本机工具，只接可信任务。请按下方指南配置。',
        'V1 supports background and shared sessions with local tools off by default. V2 requires a shared session with local tools enabled. Only accept trusted tasks. Follow the setup guide below.',
      ),
      auth: t(
        'V1 用 ANTHROPIC_API_KEY 或运行 anet opencode auth-login。V2 从用户或项目的 opencode.json 读取供应商和模型。请将两个版本安装在不同的 npm 目录。',
        'V1 uses ANTHROPIC_API_KEY or anet opencode auth-login. V2 reads provider/model from ~/.config/opencode/opencode.json or project opencode.json and requires a separate npm prefix (umask 0022).',
      ),
      fallback: t(
        '遇到目录权限错误，检查安装目录是否允许同组用户写入。遇到版本冲突，运行 opencode --version 并对照安装指南。',
        'Check for group-write permissions on the installation directory. For version errors, compare opencode --version with the installation guide.',
      ),
      docSlug: 'opencode',
      docLabel: t('OpenCode V2 指南', 'OpenCode V2 guide'),
    },
    {
      id: 'claude',
      name: 'Claude Agent SDK',
      ids: 'claude-agent-sdk · claude-code-cli',
      status: 'supported',
      statusLabel: t('本机可用', 'Supported'),
      hint: t('用 API 密钥或 Claude Code 账号登录', 'Use a provider API key or sign in with Claude Code'),
      boundary: t(
        '可用命令行工具或本机服务连接 Anthropic 及兼容供应商。已有 Claude 订阅时，可选择 claude-code-cli。',
        'CLI and local daemon lifecycle are verified for Anthropic and compatible providers; pick claude-code-cli to reuse an existing Claude subscription.',
      ),
      auth: t(
        '运行 anet node create，选择供应商并填写密钥，或引用 Hub 已有的密钥。使用订阅时先运行 claude auth login。',
        'Select a vendor and enter an API key (or Hub Vault ref) in anet node create; for claude-code-cli, run claude auth login first.',
      ),
      fallback: t(
        '出现 401 或超时时核对 ANTHROPIC_BASE_URL 与 Key，执行 anet doctor 并检查 .anet/nodes/<alias>/logs/。',
        'On 401 or timeouts, check ANTHROPIC_BASE_URL and API key, run anet doctor, and inspect .anet/nodes/<alias>/logs/.',
      ),
      docSlug: 'runtimes',
      docLabel: t('运行时指南', 'Runtime guide'),
    },
  ],
}))

const primaryUrl = (a: Asset) => (zh.value ? a.mirrorUrl || a.url : a.url || a.mirrorUrl) || undefined
const alternate = (a: Asset) => a.url && a.mirrorUrl && a.url !== a.mirrorUrl
  ? (zh.value ? a.url : a.mirrorUrl) : undefined
const fileType = (a: Asset) => a.kind === 'nsis' ? 'EXE' : a.kind.toUpperCase()
const arch = (a: Asset) => {
  if (a.platform === 'macos' && a.architecture === 'arm64') return t('Apple 芯片', 'Apple Silicon')
  if (a.platform === 'macos' && a.architecture === 'x64') return 'Intel'
  if (a.architecture === 'universal') return t('通用', 'Universal')
  return a.architecture
}
const size = (a: Asset) => a.bytes ? Math.max(0.1, Math.round(a.bytes / 100000) / 10) + ' MB' : ''
// Android releases can advance independently of the desktop catalog.
const version = (a: Asset) => {
  if (a.kind === 'apk' && !a.version) return ''
  return 'v' + (a.version || catalog.value.version)
}
const meta = (a: Asset) => [version(a), arch(a), fileType(a), size(a)].filter(Boolean).join(' · ')

// Preserve the catalog order (EXE before MSI). Never promote an audit archive or a test build.
const systems = computed(() => labels.value.map(system => {
  const assets = catalog.value.platforms.find(p => p.id === system.id)?.assets.filter(primaryUrl) ?? []
  const [main, ...others] = assets.filter(a => a.role === 'install')
  return { ...system, main, others, tests: assets.filter(a => a.role === 'devtest') }
}))
const available = computed(() => systems.value.filter(s => s.main))
const unavailable = computed(() => systems.value.filter(s => !s.main))
const recommended = computed(() => available.value.find(s => s.id === currentPlatform.value))
const selfHosting = computed(() => withBase(t('/deploy/clean-server', '/en/deploy/clean-server')))
const verifier = ref<InstanceType<typeof WindowsFileCheck>>()
const checkable = computed(() => catalog.value.platforms.find(s => s.id === 'windows')?.assets.filter(a =>
  a.role === 'install' && a.version === catalog.value.version && ['nsis', 'msi'].includes(a.kind)
  && a.bytes && a.bytes > 0 && a.bytes <= 128 * 1024 * 1024 && /^sha256:[0-9a-f]{64}$/.test(a.digest || '')
  && a.url === `${githubReleases}/download/desktop-v${catalog.value.version}/${a.name}`) || [])

// The published snapshot works on the first paint, even without JavaScript.
// Refresh in place. A timeout or broken response must never clear the links.
let pending: AbortController | undefined
async function refresh() {
  refreshFailed.value = false
  const controller = new AbortController()
  pending = controller
  const timeout = window.setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetch(withBase('/api/desktop-downloads'), { signal: controller.signal })
    if (!response.ok) throw new Error('catalog unavailable')
    const data: Catalog = await response.json()
    const incoming = parseVersion('desktop-v' + data.version)
    if (!incoming || !Array.isArray(data.platforms) ||
        !data.platforms.every(p => Array.isArray(p.assets) && p.assets.every(a => a?.name && a.kind)) ||
        !data.platforms.some(p => labels.value.some(s => s.id === p.id) &&
          p.assets.some(a => a.role === 'install' && primaryUrl(a)))) throw new Error('invalid catalog')
    if (compareDesktopVersions(incoming, parseVersion(catalog.value.tag)) < 0) return
    catalog.value = data
  } catch {
    refreshFailed.value = true
  } finally {
    window.clearTimeout(timeout)
    pending = undefined
  }
}

onUnmounted(() => pending?.abort())
onMounted(() => {
  const ua = navigator.userAgent
  const ipad = /Macintosh/i.test(ua) && navigator.maxTouchPoints > 0
  const detected = /OpenHarmony|HarmonyOS/i.test(ua) && !/Android/i.test(ua) ? 'harmony'
    : /Android/i.test(ua) ? 'android'
    : ipad || /iPhone|iPad|iPod/i.test(ua) ? 'ios'
    : /Windows/i.test(ua) ? 'windows'
    : /Macintosh|Mac OS X/i.test(ua) ? 'macos'
    : /Linux/i.test(ua) ? 'linux' : ''
  currentPlatform.value = detected
  if (detected === 'macos' || detected === 'windows' || detected === 'linux') {
    selectedOs.value = detected
  }
  refresh()
})
</script>

<template>
  <main id="download" class="downloads" :data-download-catalog="lang">
    <header class="hero">
      <div class="wrap intro">
        <div class="pitch">
          <div v-if="isIos" class="release"><span>iPhone / iPad</span> iOS / iPadOS 16.4+</div>
          <div v-else-if="currentPlatform === 'android'" class="release">
            <span>Android</span> {{ recommended ? version(recommended.main) : '' }}
          </div>
          <div v-else-if="isLinux" class="release"><span>Linux</span> anet CLI</div>
          <a v-else class="release" :href="catalog.releaseUrl || githubReleases">
            <span>{{ recommended?.name || t('桌面版', 'Desktop') }}</span>
            v{{ catalog.version }}
            <time v-if="catalog.publishedAt" :datetime="catalog.publishedAt">{{ catalog.publishedAt.slice(0, 10) }}</time> ↗
          </a>
          <h1>{{ t('下载', 'Download') }} <span>Agent Network</span></h1>
          <p v-if="isPhone">{{ t('用手机或平板派任务，随时查看进度，结果回到同一段对话。', 'Send a task from your phone or tablet. Follow progress and get results in the same chat.') }}</p>
          <p v-else-if="isLinux">{{ t('用 anet 命令行工具在 Linux 上部署 Hub，或把这台机器接入已有团队。', 'Use the anet CLI to host a Hub on Linux or connect this machine to your team.') }}</p>
          <p v-else>{{ t('在电脑上连接编程助手，出门用手机派任务、看结果。首次试用无需域名或云主机。', 'Connect coding agents on desktop and follow up from your phone. No domain or cloud server required for local trials.') }}</p>
          <div class="action" role="status" aria-live="polite">
            <div v-if="isIos" class="download-recommendation">
              <a class="primary" :href="iosStoreUrl">{{ t('在 App Store 获取', 'View in the App Store') }} ↗</a>
              <p>{{ iosNote }}</p>
            </div>
            <div v-else-if="isLinux" class="download-recommendation">
              <a class="primary" :href="guide('install')">{{ t('在 Linux 安装 CLI', 'Install the CLI on Linux') }} →</a>
              <p v-if="!recommended">{{ t('本次发布暂无 Linux 桌面安装包。', 'No Linux desktop installer in this release.') }}</p>
              <a v-else href="#linux">{{ t('查看 Linux 安装包', 'View Linux packages') }} · {{ meta(recommended.main) }}</a>
            </div>
            <div v-else-if="recommended" class="row">
              <div class="download-recommendation">
                <a class="primary" :href="primaryUrl(recommended.main)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
                  {{ zh ? '下载 ' + recommended.name + ' 版' : 'Download for ' + recommended.name }}
                </a>
                <p>{{ meta(recommended.main) }}
                  <button v-if="recommended.id === 'windows' && checkable.length" type="button" class="verify-file"
                    aria-haspopup="dialog" @click="verifier?.open()">{{ t('核对安装包', 'Check file') }}</button>
                </p>
              </div>
              <a v-if="alternate(recommended.main)" :href="alternate(recommended.main)">
                {{ t('换 GitHub 下载', 'China mirror') }} ↗
              </a>
            </div>
            <a v-else-if="currentPlatform === 'android'" class="primary" :href="withBase(t('/tour', '/en/tour'))">
              {{ t('暂无 APK，免登录体验', 'No APK available. Try without signing in') }} →
            </a>
            <a v-else class="primary" href="#platforms">{{ t('选择系统', 'Choose a platform') }} ↓</a>
          </div>

          <div v-if="isPhone" class="onboarding-split">
            <a v-if="isIos" class="try-tour" :href="withBase(t('/tour', '/en/tour'))">
              {{ t('所在地区无法下载？免登录试派一单', 'Unavailable in your region? Try a task without signing in') }} →
            </a>
            <a class="onboarding-card" :href="guide('getting-started') + '#connect-client'">
              <strong>{{ t('安装后，连接 Hub 发任务', 'After installation, connect to your Hub') }} <span>→</span></strong>
              <small>{{ t('填入手机可访问的 Hub 地址，用同一账号登录，选择团队网络，给在线节点发任务。', 'Enter a Hub URL reachable from your phone. Sign in with the same account, choose your network and send a task to an online node.') }}</small>
            </a>
            <p class="onboarding-alt">
              {{ t('还没有 Hub？', 'Need a Hub?') }}
              <a :href="guide('getting-started') + '#ai-driver'">{{ t('让 Agent 帮你部署 →', 'Ask an agent to set it up →') }}</a>
            </p>
          </div>
          <div v-else-if="isLinux" class="onboarding-split">
            <a class="onboarding-card" :href="selfHosting">
              <strong>{{ t('在 Linux 上自托管 Hub', 'Host a Hub on Linux') }} <span>→</span></strong>
              <small>{{ t('启动 Hub，创建第一个节点，验证它能收到任务。', 'Start the Hub, create a node and check that it can receive tasks.') }}</small>
            </a>
            <p class="onboarding-alt">
              <a :href="guide('getting-started') + '#join'">{{ t('登录已有团队', 'Join an existing team') }} →</a>
              <a :href="guide('getting-started') + '#connect-node'">{{ t('把这台机器接为节点', 'Connect this machine as a node') }} →</a>
            </p>
          </div>
          <div v-else class="onboarding-split" data-onboarding-paths :aria-label="t('下载完成后的上手方式', 'Choose how to start after download')">
            <div class="onboarding-cards">
              <a class="onboarding-card is-primary" :href="guide('getting-started') + '#desktop'">
                <span class="onboarding-badge">{{ t('本机试用 · 无需云主机', 'Local · No cloud server') }}</span>
                <strong>{{ t('仅在这台电脑试用', 'Try on this computer only') }} <span>→</span></strong>
                <small>{{ t('点「创建本地工作区」，使用电脑内置的 Hub。', 'Choose Create local workspace to use the built-in Hub.') }}</small>
              </a>
              <a class="onboarding-card" :href="guide('getting-started') + '#join'">
                <span class="onboarding-badge is-subtle">{{ t('已有 Hub', 'Existing Hub') }}</span>
                <strong>{{ t('连接团队（已有 Hub）', 'Connect to a team') }} <span>→</span></strong>
                <small>{{ t('使用团队提供的 Hub 地址和账号登录，直接接入节点。', 'Sign in with your team’s Hub URL and account to join directly.') }}</small>
              </a>
            </div>
            <p class="onboarding-alt">
              {{ t('需要新部署一台云端团队 Hub？', 'Need a new cloud Hub for your team?') }}
              <a :href="guide('getting-started') + '#ai-driver'">{{ t('交给 Agent 代部署（AI Driver）→', 'Let an agent deploy it (AI Driver) →') }}</a>
            </p>
          </div>
        </div>
        <a class="preview" :href="guide('desktop-app')" :aria-label="t('了解客户端', 'Explore the desktop app')">
          <img class="light-shot" loading="lazy" decoding="async" src="/network/chat-light.webp" width="2880" height="1800" :alt="t('桌面端的 Agent 列表与会话', 'Agent list and conversation on desktop')">
          <img class="dark-shot" loading="lazy" decoding="async" src="/network/chat-dark.webp" width="2880" height="1800" :alt="t('桌面端的 Agent 列表与会话', 'Agent list and conversation on desktop')">
        </a>
      </div>
    </header>

    <div class="wrap catalog">
      <section id="platforms">
        <div class="heading">
          <h2>{{ t('各平台安装包', 'All downloads') }}</h2>
          <a :href="githubReleases">{{ t('历史版本', 'All releases') }} ↗</a>
        </div>
        <div class="packages">
          <article v-for="s in available" :key="s.id" :id="s.id">
            <div class="system">
              <svg v-if="s.id === 'macos'" viewBox="0 0 24 24" aria-hidden="true" class="brand apple">
                <path d="M17 1c.1 2.6-1.9 5-4.5 5.2C12.2 3.9 14.5 1.3 17 1ZM20.9 8.7a5.5 5.5 0 0 0 .6 9C20 21 18.6 23 16.6 23c-1.6 0-2.2-1-4.3-1s-2.9 1-4.3 1C5.7 23 2 17.4 2 12.5c0-3.9 2.8-6.3 5.6-6.3 1.9 0 3.2 1 4.5 1 1.1 0 2.7-1 4.6-1 1.7 0 3.2.9 4.2 2.5Z"/>
              </svg>
              <svg v-else-if="s.id === 'windows'" viewBox="0 0 24 24" aria-hidden="true" class="brand windows">
                <path d="M1 1h10.3v10.3H1zm11.7 0H23v10.3H12.7zM1 12.7h10.3V23H1zm11.7 0H23V23H12.7z"/>
              </svg>
              <svg v-else-if="s.id === 'android'" viewBox="0 0 24 24" aria-hidden="true" class="brand android">
                <path fill-rule="evenodd" d="M0 18a12 12 0 0 1 6.2-9.7L4.1 4.7a.7.7 0 0 1 1.2-.7l2.2 3.7a12 12 0 0 1 9 0L18.7 4a.7.7 0 0 1 1.2.7l-2.1 3.6A12 12 0 0 1 24 18Zm6.5-4.1a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2Zm11 0a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2Z"/>
              </svg>
              <svg v-else viewBox="0 0 24 24" aria-hidden="true" class="brand"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
              <div>
                <h3>{{ s.name }}</h3>
                <p>{{ s.id === 'macos' ? arch(s.main) : s.hint }}</p>
              </div>
            </div>
            <div class="specs">
              <span v-if="version(s.main)">{{ version(s.main) }}</span>
              <span v-if="s.id !== 'macos' && arch(s.main)">{{ arch(s.main) }}</span>
              <span v-if="size(s.main)">{{ size(s.main) }}</span>
            </div>
            <div class="links">
              <a class="get" :href="primaryUrl(s.main)" :aria-label="t('下载 ', 'Download ') + s.name + ' ' + fileType(s.main)">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
                {{ t('下载', 'Download') }} {{ fileType(s.main) }}
              </a>
              <div class="alternatives">
                <a v-if="alternate(s.main)" :href="alternate(s.main)">{{ t('GitHub', 'China mirror') }}</a>
                <a v-for="a in s.others" :key="a.name" :href="primaryUrl(a)" :title="a.name">{{ fileType(a) }} {{ arch(a) }}</a>
                <a v-if="s.main.checksumUrl" :href="s.main.checksumUrl">SHA256</a>
                <button v-if="s.id === 'windows' && checkable.length" type="button" class="verify-file"
                  aria-haspopup="dialog" @click="verifier?.open()">{{ t('核对安装包', 'Check file') }}</button>
                <a v-if="s.main.notesUrl" :href="s.main.notesUrl">{{ t('更新说明', 'Notes') }}</a>
              </div>
            </div>
          </article>
          <article id="ios">
            <div class="system">
              <svg viewBox="0 0 24 24" aria-hidden="true" class="brand">
                <rect x="5.5" y="1.5" width="13" height="21" rx="3"/>
                <path d="M10 4h4M10.5 19.5h3"/>
              </svg>
              <div>
                <h3>iPhone / iPad</h3>
                <p>iOS / iPadOS 16.4+</p>
              </div>
            </div>
            <div class="specs">{{ iosNote }}</div>
            <div class="links">
              <a class="get" :href="iosStoreUrl" :aria-label="t('在 App Store 获取 ANet', 'View ANet in the App Store')">App Store ↗</a>
            </div>
          </article>
        </div>
        <p v-if="refreshFailed" class="missing" role="status">
          {{ t('未能检查新版本，仍可下载上方安装包。', 'Couldn’t check for updates. The installers above are still available.') }}
          <button type="button" @click="refresh">{{ t('重试', 'Retry') }}</button>
        </p>
        <p v-if="unavailable.length" class="missing">
          {{ t('暂无公开安装包', 'No public installer') }} ·
          <span v-for="(s, i) in unavailable" :id="s.id" :key="s.id">{{ i ? t('、', ', ') : '' }}{{ s.name }}<a
            v-for="a in s.tests" :key="a.name" :href="primaryUrl(a)" :data-devtest="a.name"
          > {{ t('开发者内测包', 'Developer test build') }}</a></span>
        </p>
      </section>

      <section id="local-runtimes" class="runtime-matrix" :aria-label="t('本机工具支持情况', 'Local runtime support by OS')">
        <div class="runtime-heading">
          <h2>{{ t('我的电脑能用哪些工具？', 'Which tools can I use on this computer?') }}</h2>
          <div class="os-tabs" role="radiogroup" :aria-label="t('运行工具的电脑系统', 'Operating system of the computer running the tools')">
            <label v-for="tab in desktopOsTabs" :key="tab.id" class="os-tab">
              <input v-model="selectedOs" type="radio" name="runtime-os" :value="tab.id" />
              <span>{{ tab.label }}</span>
            </label>
          </div>
        </div>
        <p class="os-summary" aria-live="polite">{{ osRuntimeSummary[selectedOs] }}</p>

        <div class="tool-list">
          <details v-for="rt in osRuntimeMatrix[selectedOs]" :key="selectedOs + rt.id" name="local-tool" class="tool">
            <summary>
              <span class="tool-name">
                <img :class="{ 'light-mark': rt.id === 'opencode' }" :src="runtimeMarks[rt.id]" alt="" width="30" height="30" />
                <img v-if="rt.id === 'opencode'" class="dark-mark" :src="openCodeDark" alt="" width="30" height="30" />
                {{ rt.name }}
              </span>
              <span :class="['tool-status', rt.status]">
                <svg viewBox="0 0 20 20" aria-hidden="true">
                  <circle cx="10" cy="10" r="8" />
                  <path v-if="rt.status === 'supported'" d="m6.5 10 2.4 2.4 4.7-5" />
                  <path v-else d="M10 9v4M10 6.5v.1" />
                </svg>
                {{ rt.statusLabel }}
              </span>
              <span class="tool-hint">{{ rt.hint }}</span>
              <span class="tool-toggle">
                <span class="open-label">{{ t('接入方法', 'Set up') }}</span>
                <span class="close-label">{{ t('收起', 'Close') }}</span>
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 8 5 5 5-5" /></svg>
              </span>
            </summary>
            <div class="tool-body">
              <dl>
                <div><dt>{{ t('登录与授权', 'Sign in') }}</dt><dd>{{ rt.auth }}</dd></div>
                <div><dt>{{ t('本机支持', 'Local support') }}</dt><dd>{{ rt.boundary }}</dd></div>
                <div><dt>{{ t('遇到问题', 'Troubleshooting') }}</dt><dd>{{ rt.fallback }}</dd></div>
              </dl>
              <div class="tool-links">
                <a :href="guide(rt.docSlug)">{{ rt.docLabel }} →</a>
                <a :href="withBase(t('/troubleshooting', '/en/troubleshooting'))">{{ t('故障排查', 'Troubleshooting guide') }} →</a>
                <span class="tool-ids">{{ rt.ids }}</span>
              </div>
            </div>
          </details>
        </div>
        <div class="matrix-foot">
          <span>{{ t('使用远程工具时，请选择实际运行任务的电脑系统。', 'For a remote team, check the operating system of the computer running the task.') }}</span>
          <a :href="guide('support-matrix')">{{ t('完整支持矩阵', 'Full support matrix') }} →</a>
        </div>
      </section>

      <div class="resources">
        <section>
          <h2>{{ t('安装与登录', 'Installation and sign-in') }}</h2>
          <details v-for="s in available" :key="s.id">
            <summary>{{ s.name }}</summary>
            <p>{{ s.instruction }}</p>
          </details>
          <details>
            <summary>iPhone / iPad</summary>
            <p>{{ t('在 App Store 搜索「ANet - Agent Network」，轻点「获取」。打开后，输入电脑上使用的 Hub 地址，用同一账号登录。', 'Search the App Store for “ANet - Agent Network” and tap Get. Open the app and sign in with the same Hub address and account you use on your computer.') }}</p>
          </details>
          <details v-if="!isPhone && !isLinux">
            <summary>{{ t('第一次打开应用', 'First time opening the app') }}</summary>
            <p>{{ t('在电脑上选择「本地工作区」即可使用内置 Hub，无需域名或云主机。加入已有团队，请用团队提供的 Hub 地址和账号登录。', 'Choose Local workspace on desktop to use the built-in Hub — no domain or cloud server required. For an existing team, sign in with the Hub address and account provided by your team.') }}</p>
          </details>
        </section>
        <section class="next">
          <h2>{{ t('接下来', 'Next steps') }}</h2>
          <a v-if="isPhone" :href="guide('getting-started') + '#connect-client'">{{ t('连接手机或平板', 'Connect a phone or tablet') }} <span>→</span></a>
          <a v-else-if="isLinux" :href="selfHosting">{{ t('自托管指南', 'Self-hosting guide') }} <span>→</span></a>
          <a v-else :href="guide('getting-started') + '#desktop'">{{ t('仅在这台电脑试用（本机上手）', 'Try on this computer only (local quick start)') }} <span>→</span></a>
          <a :href="guide('getting-started') + '#join'">{{ t('连接团队（已有 Hub）', 'Connect to a team (existing Hub)') }} <span>→</span></a>
          <a :href="guide('getting-started') + '#ai-driver'">{{ t('交给 Agent 代部署 Hub（AI Driver）', 'Let an agent deploy a Hub (AI Driver)') }} <span>→</span></a>
          <a :href="guide('desktop-app')">{{ t('客户端使用指南', 'Desktop and mobile guide') }} <span>→</span></a>
          <div class="download-cli"><a :href="guide('install')">{{ t('安装命令行工具 anet', 'Install the anet CLI') }} <span>→</span></a></div>
          <a :href="withBase(t('/changelog', '/en/changelog'))">{{ t('查看更新日志', 'Read the changelog') }} <span>→</span></a>
        </section>
      </div>
    </div>
    <WindowsFileCheck v-if="checkable.length" ref="verifier" :files="checkable" :version="catalog.version" :zh="zh" />
  </main>
</template>

<style scoped>
.downloads {
  --muted: #414c5d;
  --edge: var(--vp-c-divider);
  --link: #114da9;
  --surface: var(--vp-c-bg-alt);
  --blueprint: #ecf3ff;
  --grid: #3776ed25;
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg);
}
.dark .downloads {
  --blueprint: #101f36;
  --link: #92bdff;
  --muted: #bac6d8;
  --grid: #a4cbff26;
  --surface: #18202e;
}
.wrap { width: min(1100px, 89%); margin: auto; }
a, button { color: var(--link); font-weight: 550; }
a:hover, button:hover { text-decoration: underline; text-underline-offset: 4px; }
:is(a, button, summary):focus-visible { outline: 3px solid var(--link); outline-offset: 4px; }
svg { width: 19px; height: 19px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
.hero {
  position: relative;
  overflow: hidden;
  border-bottom: 1px solid var(--edge);
  background: linear-gradient(112deg, var(--vp-c-bg) 22%, var(--blueprint));
}
.hero::before {
  content: '';
  position: absolute;
  inset: 0;
  background: radial-gradient(var(--grid) 1px, transparent 1.3px) 50% / 18px 18px;
  mask-image: linear-gradient(90deg, transparent 25%, black 74%);
  pointer-events: none;
}
.intro { display: grid; grid-template-columns: minmax(0, 50%) minmax(0, 50%); align-items: center; position: relative; min-height: 414px; }
.pitch { padding: 44px 24px 44px 0; min-width: 0; }
.release { display: inline-flex; align-items: center; gap: 9px; color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.release span { color: var(--link); font-weight: 650; }
time::before { content: '/'; margin-right: 9px; opacity: .55; }
h1 { font-size: clamp(34px, 3.8vw, 48px); line-height: 1.16; font-weight: 700; letter-spacing: -.025em; margin: 16px 0; text-wrap: balance; }
h1 span { white-space: nowrap; word-spacing: .04em; }
.pitch > p { max-width: 30em; color: var(--muted); font-size: 16px; line-height: 1.65; text-wrap: pretty; }
.action { margin-top: 22px; min-height: 76px; font-size: 14px; }
.action p { margin-top: 10px; font-size: 14px; color: var(--muted); }
.verify-file { color: var(--link); font: inherit; padding: 0; cursor: pointer; }
.verify-file, .alternatives a, .heading a, .missing :is(button, a), .tool-links a,
.matrix-foot a, .onboarding-alt a, .try-tour, .download-recommendation > a:not(.primary), a.release {
  display: inline-flex;
  align-items: center;
  min-width: 44px;
  min-height: 44px;
  max-width: 100%;
}
.try-tour { font-size: 14px; margin-bottom: 10px; }
.action .verify-file { margin-inline-start: 8px; }
.verify-file:hover, .verify-file:focus-visible { text-decoration: underline; }
.row, .primary, .get { display: flex; align-items: center; }
.row { gap: 8px 20px; flex-wrap: wrap; align-items: flex-start; }
.row > :not(.primary, .download-recommendation) { display: flex; align-items: center; min-height: 50px; }
.primary, .get {
  display: inline-flex;
  justify-content: center;
  gap: 10px;
  padding: 0 21px;
  min-height: 50px;
  border-radius: 11px;
  background: #195ed0;
  color: white;
  font-size: 16px;
  font-weight: 600;
  box-shadow: 0 5px 15px -7px #1261dfab;
  transition: background-color .15s, color .15s;
}
.primary:hover, .get:hover { background: #114aa9; color: white; text-decoration: none; }

/* Post-download dual onboarding strip (above the fold) */
.onboarding-split {
  margin-top: 22px;
  padding-top: 18px;
  border-top: 1px solid var(--edge);
}
.onboarding-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.onboarding-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 13px 14px;
  border-radius: 13px;
  border: 1px solid var(--edge);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  text-decoration: none;
  min-width: 0;
  transition: border-color .15s, background-color .15s, transform .15s;
}
.onboarding-card:hover {
  border-color: var(--link);
  text-decoration: none;
  transform: translateY(-1px);
}
.onboarding-card.is-primary {
  border-color: color-mix(in srgb, var(--link) 42%, var(--edge));
  background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg));
}
.onboarding-badge {
  align-self: flex-start;
  font-size: 11px;
  font-weight: 650;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--link);
}
.onboarding-badge.is-subtle {
  background: var(--vp-c-bg-mute);
  color: var(--muted);
}
.onboarding-card strong {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 14px;
  font-weight: 650;
  line-height: 1.35;
  color: var(--vp-c-text-1);
}
.onboarding-card strong span { color: var(--link); flex-shrink: 0; }
.onboarding-card small {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--muted);
  font-weight: 450;
  overflow-wrap: anywhere;
}
.onboarding-alt {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: 12px;
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
}

.preview {
  position: relative;
  display: block;
  border-radius: 15px;
  overflow: hidden;
  outline: 1px solid #6486bd33;
  box-shadow: 0 32px 65px -22px #1750b350, 0 4px 16px #13469614;
  transform: translate(3%, 1px);
}
.preview img { width: 100%; height: auto; display: block; }
.preview .dark-shot, .dark .preview .light-shot { display: none; }
.dark .preview .dark-shot { display: block; }
.catalog { padding: 44px 0 68px; }
.heading { display: flex; gap: 16px; flex-wrap: wrap; align-items: baseline; justify-content: space-between; margin-bottom: 20px; font-size: 14px; }
h2 { font-weight: 670; font-size: 23px; letter-spacing: -.02em; line-height: 1.4; }
.packages { background: var(--surface); border: 1px solid var(--edge); border-radius: 18px; }
.packages article {
  display: grid;
  align-items: center;
  grid-template-columns: minmax(170px, .9fr) minmax(0, 1fr) minmax(0, 1.25fr);
  gap: 16px;
  padding: 18px 25px;
  scroll-margin-top: 96px;
}
.packages article + article { border-top: 1px solid var(--edge); }
.packages article:target { background: var(--vp-c-brand-soft); }
.system { display: flex; align-items: center; gap: 18px; }
.brand { width: 30px; height: 30px; flex-shrink: 0; }
.apple, .windows, .android { fill: currentColor; stroke: none; }
.windows { color: var(--link); }
.android { color: #087451; width: 36px; margin-inline: -3px; }
.dark .android { color: #70dbb7; }
h3 { font-size: 18px; line-height: 1.5; font-weight: 650; }
.system p, .specs, .missing, details p { font-size: 14px; line-height: 1.7; color: var(--muted); }
.specs { display: flex; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.specs span + span::before { content: '·'; padding: 0 9px; }
.links, .alternatives { display: flex; align-items: center; justify-content: flex-end; gap: 6px 17px; font-size: 14px; flex-wrap: wrap; }
.alternatives { gap: 6px 12px; }
.get { order: 1; min-width: 140px; min-height: 44px; padding: 0 14px; font-size: 14px; gap: 7px; background: var(--vp-c-brand-soft); color: var(--link); box-shadow: none; }
.missing { margin-top: 17px; }

/* Local tools. Keep the support decision visible before setup details. */
.runtime-matrix { margin-top: 48px; scroll-margin-top: 90px; }
.runtime-heading, .matrix-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 22px;
}
.os-tabs {
  display: flex;
  gap: 3px;
  padding: 4px;
  border-radius: 12px;
  background: var(--vp-c-default-soft);
}
.os-tab { position: relative; flex: 1 0 auto; cursor: pointer; }
.os-tab input { position: absolute; width: 1px; height: 1px; opacity: 0; }
.os-tab span {
  display: block;
  padding: 11px 17px;
  border-radius: 8px;
  text-align: center;
  color: var(--muted);
  font-size: 14px;
  line-height: 22px;
  font-weight: 550;
}
.os-tab:hover span { color: var(--link); }
.os-tab input:checked + span {
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg);
  box-shadow: 0 1px 4px #13264520, 0 0 0 1px var(--edge);
}
.os-tab input:focus-visible + span { outline: 2px solid var(--link); outline-offset: 1px; }
.os-summary, .matrix-foot, .tool-hint, .tool-links { color: var(--muted); font-size: 14px; line-height: 1.65; }
.os-summary { margin: 6px 0 20px; }
.tool-list { border: 1px solid var(--edge); border-radius: 18px; overflow: hidden; }
.tool + .tool { border-top: 1px solid var(--edge); }
.tool summary {
  display: grid;
  grid-template-columns: minmax(200px, 1.22fr) minmax(158px, 1fr) minmax(0, 2.5fr) 84px;
  align-items: center;
  gap: 8px 18px;
  padding: 21px 24px;
  cursor: pointer;
  list-style: none;
}
.tool summary:focus-visible { outline: 2px solid var(--link); outline-offset: -4px; border-radius: 12px; }
.tool summary:hover, .tool[open] { background: var(--surface); }
.tool-name, .tool-status, .tool-toggle { display: flex; align-items: center; gap: 7px; }
.tool-name { gap: 14px; font-size: 16px; font-weight: 620; line-height: 1.4; }
.tool-name img { object-fit: contain; flex: none; width: 30px; height: 30px; }
.dark-mark, .dark .light-mark, .close-label, .tool[open] .open-label { display: none; }
.dark .dark-mark, .tool[open] .close-label { display: block; }
.tool-status, .tool-toggle { font-size: 14px; line-height: 1.5; font-weight: 540; }
.tool-status svg, .tool-toggle svg { width: 17px; height: 17px; stroke-width: 1.7; flex: none; }
.tool-status.supported { color: #08745a; }
.dark .tool-status.supported { color: #70dbb7; }
.tool-status.partial { color: #965114; }
.dark .tool-status.partial { color: #ffc789; }
.tool-toggle { color: var(--link); justify-content: flex-end; }
.tool[open] .tool-toggle svg { transform: rotate(180deg); }
.tool-body { padding: 0 24px 20px 68px; }
.tool-body dl { display: grid; gap: 12px; padding: 18px 0; border-block: 1px solid var(--edge); }
.tool-body dl > div { display: grid; grid-template-columns: 9em minmax(0, 1fr); gap: 4px 16px; font-size: 14px; line-height: 1.75; }
.tool-body dt { font-weight: 600; }
.tool-body dd { margin: 0; max-width: 86ch; color: var(--muted); overflow-wrap: anywhere; }
.tool-links { display: flex; flex-wrap: wrap; gap: 8px 24px; align-items: center; margin-top: 16px; }
.tool-ids { margin-left: auto; font-family: var(--vp-font-family-mono); font-size: 12px; overflow-wrap: anywhere; }
.matrix-foot { margin-top: 14px; gap: 6px 16px; }

.resources { margin-top: 48px; display: grid; gap: 8%; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.resources h2 { margin-bottom: 14px; }
.resources summary, .next a { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--edge); padding: 12px 0; cursor: pointer; font-size: 15px; font-weight: 520; }
summary::-webkit-details-marker { display: none; }
.resources summary::after { content: '+'; color: var(--link); font-size: 20px; }
.resources details[open] summary::after { content: '−'; }
details p { padding-block: 12px; }
@media (max-width: 1080px) {
  .intro { min-height: 378px; }
  .specs { grid-area: meta; }
  .links { grid-area: links; }
  .system { grid-area: system; }
  .packages article { grid-template-columns: auto minmax(0, 1fr); grid-template-areas: 'system links' 'meta links'; gap: 5px 15px; }
  .specs { padding-left: 48px; }
  .links { flex-direction: column; align-items: flex-end; }
  .get { order: 0; }
}
@media (max-width: 900px) {
  .tool summary {
    grid-template-columns: minmax(0, 1fr) auto auto;
    grid-template-areas: 'name status toggle' 'hint hint toggle';
    padding: 16px 18px;
  }
  .tool-name { grid-area: name; gap: 10px; }
  .tool-hint { grid-area: hint; padding-left: 40px; }
  .tool-status { grid-area: status; }
  .tool-toggle { grid-area: toggle; min-width: 84px; }
  .tool-body { padding: 0 18px 18px; }
  .tool-ids { margin-left: 0; }
}
@media (max-width: 800px) {
  .intro { display: block; min-height: 0; }
  .preview { display: none; }
  .pitch { padding: 36px 0 28px; }
  .pitch > p { font-size: 15.5px; }
  .action { margin-top: 20px; }
  .catalog { padding: 30px 0 42px; }
  .heading { margin-bottom: 16px; }
  h2 { font-size: 21px; }
  .resources { gap: 28px; grid-template-columns: minmax(0, 1fr); margin-top: 32px; }
}
@media (max-width: 700px) {
  .runtime-matrix { margin-top: 34px; }
  .os-tabs { width: 100%; }
  .os-tab span { padding-inline: 6px; }
  .os-summary { margin: 12px 0 16px; }
  .tool summary {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: 'name toggle' 'status toggle' 'hint hint';
    gap: 6px;
    padding: 16px;
  }
  .tool-toggle { min-width: 72px; align-self: start; padding-top: 3px; font-size: 13px; gap: 3px; }
  .tool-name { font-size: 15px; }
  .tool-name img { width: 24px; height: 24px; }
  .tool-hint, .tool-status { overflow-wrap: anywhere; padding-left: 34px; font-size: 13px; }
  .tool-status svg { width: 15px; height: 15px; }
  .tool-body dl > div { grid-template-columns: minmax(0, 1fr); }
  .tool-links { gap: 8px 15px; }
  .matrix-foot { font-size: 13px; }
}
@media (max-width: 590px) {
  .wrap { width: auto; margin-inline: 16px; }
  .onboarding-cards { grid-template-columns: minmax(0, 1fr); }
  .packages article { padding: 16px; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
  .system { gap: 10px; }
  .specs { padding-left: 0; }
  .specs span + span::before { padding: 0 4px; }
  .brand { width: 22px; height: 22px; }
  .android { width: 26px; margin-inline: -2px; }
  .get { min-width: 0; font-size: 13px; padding: 0 12px; }
  .get svg { display: none; }
  .links { max-width: 135px; }
  .alternatives { font-size: 13px; gap: 2px 10px; }
  .alternatives a { padding-block: 4px; }
  .system p, .specs, .missing { font-size: 13px; }
  h1 { font-size: clamp(28px, 8vw, 38px); margin-block: 12px; }
  .action .row { gap: 2px 14px; }
  .action .row > a:not(.primary) { min-height: 44px; }
}
@media (max-width: 375px) {
  .packages article { padding: 14px 12px; grid-template-areas: 'system system' 'meta meta' 'links links'; }
  .links { max-width: none; align-items: center; flex-direction: row; justify-content: flex-start; }
  .system p { display: inline; margin-left: 8px; }
  .packages h3 { display: inline; }
}
</style>
