<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { useData, withBase } from 'vitepress'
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

type RuntimeLocalCard = {
  id: 'codex' | 'opencode' | 'claude'
  name: string
  ids: string
  status: 'supported' | 'partial' | 'unsupported'
  statusLabel: string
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
    '桌面内置 Hub 与本机 daemon 已验证（Apple 芯片）；首次试用选择「本地工作区」即可，无需域名或云主机。',
    'Built-in Hub and local daemon verified on Apple Silicon. Pick Local workspace on first launch — no domain or cloud server needed.',
  ),
  windows: t(
    '已有团队节点，登录就能用。在这台电脑上，先打开「新建节点」查看已就绪的工具。下方的命令行选项适用于独立安装的 anet CLI 2.3.6。',
    'Sign in to use a team node, or check New node for tools ready on this PC. The command-line options below apply to the standalone anet CLI 2.3.6.',
  ),
  linux: t(
    'CLI 与本机 daemon 全生命周期已验证，是支持全部 Runtime（含 OpenCode V2 共享服务）最完整的本机环境。',
    'CLI and local daemon lifecycle are verified end-to-end — the most complete local environment across all runtimes, including OpenCode V2 shared sessions.',
  ),
}))

const osRuntimeMatrix = computed<Record<DesktopOs, RuntimeLocalCard[]>>(() => ({
  macos: [
    {
      id: 'codex',
      name: 'Codex',
      ids: 'codex-sdk · codex-app-server',
      status: 'supported',
      statusLabel: t('本机可用', 'Supported'),
      boundary: t(
        '本机 daemon 创建与运行可用；codex-sdk 适合后台接单，codex-app-server（向导选 codex-cli）支持 tmux 终端人机共存。',
        'Supported via local daemon or CLI. Use codex-sdk for background tasks, or codex-app-server (codex-cli) for shared tmux TUI sessions.',
      ),
      auth: t(
        '先在本机终端运行 codex login（复用 ChatGPT 订阅），或在节点配置填入 OPENAI_API_KEY。',
        'Run codex login in a local terminal (reuses your ChatGPT plan) or set OPENAI_API_KEY in node config.',
      ),
      fallback: t(
        '未识别本机或提示未登录：在「服务器」重新扫描并确认本机 daemon 在线，终端重跑 codex login；仍异常可改用 anet node create 并运行 anet doctor 排查。',
        'If undetected or signed out: rescan in Servers to verify local daemon registration, rerun codex login, or fall back to anet node create + anet doctor locally.',
      ),
      docSlug: 'codex-copresence',
      docLabel: t('Codex 指南', 'Codex guide'),
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      ids: 'opencode-cli · V1 / V2 共享服务',
      status: 'partial',
      statusLabel: t('V1 可用 · V2 预览', 'V1 ready · V2 preview'),
      boundary: t(
        'V1（默认 opencode-ai）支持 headless 与共存（默认关本机工具，需执行命令须设 flags.opencodeUnsafeTools=true）；V2 共享服务（@opencode/cli@2.0.22，仅共存）目前端到端验收在 Linux，桌面向导尚未接入 V2 创建。',
        'V1 (default opencode-ai) supports headless and co-presence (local tools disabled by default unless flags.opencodeUnsafeTools=true). V2 shared-server co-presence (@opencode/cli@2.0.22) is verified on Linux; desktop wizard creation is not wired yet.',
      ),
      auth: t(
        'V1 走 ANTHROPIC_API_KEY / anet opencode auth-login（免费 Zen 模型不能与默认安全预设同用）；V2 读取本机 opencode.json 的 provider/model 与环境变量，且需与 V1 装在独立 npm 前缀。',
        'V1 uses ANTHROPIC_API_KEY or anet opencode auth-login (free Zen tier rejects tool-disabled defaults). V2 reads local opencode.json provider/model and env vars and must use a separate npm prefix from V1.',
      ),
      fallback: t(
        '遇 opencode_generation_mismatch 请检查 V1/V2 独立前缀与 opencode --version；V1 免费档拒答请换带 Key 供应商；macOS 若需开箱稳跑本机节点，优先切换 codex-sdk 或 claude-agent-sdk。',
        'On opencode_generation_mismatch, verify separate V1/V2 prefixes and opencode --version. If free tier rejects tool-off defaults, use a keyed provider or switch locally to codex-sdk / claude-agent-sdk.',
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
      boundary: t(
        '本机 daemon 创建与运行稳定；支持 Anthropic 原生及 MiniMax、DeepSeek、GLM、Kimi、OpenRouter、vLLM 等兼容接口（有 Claude 订阅也可直选 claude-code-cli）。',
        'Verified with local daemon and CLI. Connects Anthropic or compatible providers (MiniMax, DeepSeek, GLM, Kimi, OpenRouter, vLLM); choose claude-code-cli to reuse a Claude subscription.',
      ),
      auth: t(
        '向导选择供应商并填入 API Key（或引用 Hub 密钥金库）；使用 claude-code-cli 时先在本机运行 claude auth login。',
        'Pick a provider and enter an API key (or Hub Vault reference) in the wizard; for claude-code-cli, run claude auth login locally first.',
      ),
      fallback: t(
        '若报 401 或节点无回复：核对 ANTHROPIC_BASE_URL 与 API Key 是否匹配，并在节点日志或终端运行 anet doctor 查看具体报错。',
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
      statusLabel: t('共存模式', 'Co-presence'),
      boundary: t(
        '原生 Windows 的 CLI 只允许启动 Codex 共存模式。桌面应用可能没有这个选项。',
        'On native Windows, the CLI requires Codex co-presence. The desktop picker may omit this option.',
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
      statusLabel: t('已有共享服务', 'Shared server'),
      boundary: t(
        '原生 Windows 的 CLI 仅允许连接本机已运行的 V2 共享服务。V1 和由节点自行启动的服务均不可用。',
        'On native Windows, the CLI only accepts an existing local V2 shared server. V1 and node-managed servers are unavailable.',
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
      statusLabel: t('本机默认选项', 'Local default'),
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
      statusLabel: t('全能力已验证', 'Fully verified'),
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
      ids: 'opencode-cli · V1 / V2 共享服务',
      status: 'supported',
      statusLabel: t('V1 / V2 均已验收', 'V1 & V2 verified'),
      boundary: t(
        'V1（默认 opencode-ai）支持 headless 与共存（默认关本机工具）；V2 共享服务（@opencode/cli@2.0.22，preview）在 Linux 完成共存验收，仅支持共存模式且须显式传 --opencode-generation v2 --opencode-unsafe-tools。',
        'V1 (default opencode-ai) supports headless and co-presence (tools off by default). V2 shared-server co-presence (@opencode/cli@2.0.22, preview) is verified on Linux with --opencode-generation v2 --opencode-unsafe-tools.',
      ),
      auth: t(
        'V1 走 ANTHROPIC_API_KEY / anet opencode auth-login；V2 读取 ~/.config/opencode/opencode.json 或项目 opencode.json 中已配好的 provider/model，V1/V2 必须装在独立 npm 前缀（umask 0022）。',
        'V1 uses ANTHROPIC_API_KEY or anet opencode auth-login. V2 reads provider/model from ~/.config/opencode/opencode.json or project opencode.json and requires a separate npm prefix (umask 0022).',
      ),
      fallback: t(
        '报 unsafe directory ownership 检查前缀目录组写位；缺 /run/user/<uid> 时设置 ANET_OPENCODE_SAFE_BASE；报 opencode_generation_mismatch 核对 opencode --version 为 2.0.22。',
        'On unsafe directory ownership, clear group-write bits on the prefix; if /run/user/<uid> is absent, set ANET_OPENCODE_SAFE_BASE; on opencode_generation_mismatch, verify opencode --version is 2.0.22.',
      ),
      docSlug: 'opencode',
      docLabel: t('OpenCode V2 指南', 'OpenCode V2 guide'),
    },
    {
      id: 'claude',
      name: 'Claude Agent SDK',
      ids: 'claude-agent-sdk · claude-code-cli',
      status: 'supported',
      statusLabel: t('全能力已验证', 'Fully verified'),
      boundary: t(
        'CLI 与本机 daemon 全生命周期已验证，支持 Anthropic 与所有兼容供应商；有 Claude 订阅时可选 claude-code-cli 零配置接入。',
        'CLI and local daemon lifecycle are verified for Anthropic and compatible providers; pick claude-code-cli to reuse an existing Claude subscription.',
      ),
      auth: t(
        '在 anet node create 选 vendor 并填 API Key（或 Hub Vault 引用）；claude-code-cli 先运行 claude auth login。',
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
const version = (a: Asset) => 'v' + (a.version || catalog.value.version)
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
          <a v-else class="release" :href="catalog.releaseUrl || githubReleases">
            <span>{{ t('桌面版', 'Desktop') }}</span>
            v{{ catalog.version }}
            <time v-if="catalog.publishedAt" :datetime="catalog.publishedAt">{{ catalog.publishedAt.slice(0, 10) }}</time> ↗
          </a>
          <h1>{{ t('下载', 'Download') }} <span>Agent Network</span></h1>
          <p v-if="isIos">{{ t('用手机或平板给电脑上的 Agent 派任务，随时查看进度和结果。', 'Send tasks to agents on your computers and follow their progress from your iPhone or iPad.') }}</p>
          <p v-else>{{ t('在电脑上连接编程助手，出门用手机派任务、看结果。首次试用无需域名或云主机。', 'Connect coding agents on desktop and follow up from your phone. No domain or cloud server required for local trials.') }}</p>
          <div class="action" role="status" aria-live="polite">
            <div v-if="isIos" class="download-recommendation">
              <a class="primary" :href="iosStoreUrl">{{ t('在 App Store 获取', 'View in the App Store') }} ↗</a>
              <p>{{ iosNote }}</p>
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
            <template v-else>
              <a v-if="currentPlatform === 'linux'" class="primary" :href="guide('install')">
                {{ t('在 Linux 安装 CLI', 'Install the CLI on Linux') }} →
              </a>
              <a v-else class="primary" href="#platforms">{{ t('选择系统', 'Choose a platform') }} ↓</a>
              <p v-if="currentPlatform === 'linux'">{{ t('本次发布暂无 Linux 桌面安装包。', 'No Linux desktop installer in this release.') }}</p>
            </template>
          </div>

          <div v-if="isIos || currentPlatform === 'android'" class="onboarding-split">
            <a class="onboarding-card" :href="guide('getting-started') + '#connect-client'">
              <strong>{{ t('安装后，发出第一条任务', 'Send your first task') }} <span>→</span></strong>
              <small>{{ t('用手机连接电脑。查看 Wi-Fi、模拟器和团队 Hub 地址填法。', 'Connect to your computer. Find the right URL for Wi-Fi, an emulator or a team Hub.') }}</small>
            </a>
            <p class="onboarding-alt">
              {{ t('还没有 Hub？', 'Need a Hub?') }}
              <a :href="guide('getting-started') + '#ai-driver'">{{ t('让 Agent 帮你部署 →', 'Ask an agent to set it up →') }}</a>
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
              <span>{{ version(s.main) }}</span>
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
        <div class="heading">
          <div>
            <h2>{{ t('我的电脑能用哪些工具？', 'Which tools can I use on this computer?') }}</h2>
            <p class="matrix-sub">{{ t('选择电脑系统，查看如何登录、创建节点，以及工具不可用时怎么办。', 'Select your operating system for setup, sign-in and troubleshooting.') }}</p>
          </div>
          <a :href="guide('support-matrix')">{{ t('完整支持矩阵', 'Full support matrix') }} →</a>
        </div>

        <div class="os-tabs" role="tablist" :aria-label="t('选择操作系统', 'Select operating system')">
          <button
            v-for="tab in desktopOsTabs"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="selectedOs === tab.id"
            :class="['os-tab', { 'is-active': selectedOs === tab.id }]"
            @click="selectedOs = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <p class="os-summary">{{ osRuntimeSummary[selectedOs] }}</p>

        <div class="runtime-cards">
          <div v-for="rt in osRuntimeMatrix[selectedOs]" :key="`${selectedOs}-${rt.id}`" class="runtime-card">
            <div class="rt-head">
              <div>
                <h3>{{ rt.name }}</h3>
                <span class="rt-ids">{{ rt.ids }}</span>
              </div>
              <span :class="['rt-status', `st-${rt.status}`]">{{ rt.statusLabel }}</span>
            </div>
            <dl class="rt-dl">
              <div>
                <dt>{{ t('本机支持', 'On this computer') }}</dt>
                <dd>{{ rt.boundary }}</dd>
              </div>
              <div>
                <dt>{{ t('登录 / 授权', 'Sign-in / Auth') }}</dt>
                <dd>{{ rt.auth }}</dd>
              </div>
              <div>
                <dt>{{ t('遇到问题', 'If you get stuck') }}</dt>
                <dd>{{ rt.fallback }}</dd>
              </div>
            </dl>
            <div class="rt-foot">
              <a :href="guide(rt.docSlug)">{{ rt.docLabel }} →</a>
              <a :href="withBase(t('/troubleshooting', '/en/troubleshooting'))">{{ t('故障排查', 'Troubleshooting') }} →</a>
            </div>
          </div>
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
          <details>
            <summary>{{ t('第一次打开应用', 'First time opening the app') }}</summary>
            <p>{{ t('在电脑上选择「本地工作区」即可使用内置 Hub，无需域名或云主机。加入已有团队，请用团队提供的 Hub 地址和账号登录。', 'Choose Local workspace on desktop to use the built-in Hub — no domain or cloud server required. For an existing team, sign in with the Hub address and account provided by your team.') }}</p>
          </details>
        </section>
        <section class="next">
          <h2>{{ t('接下来', 'Next steps') }}</h2>
          <a :href="guide('getting-started') + '#desktop'">{{ t('仅在这台电脑试用（本机上手）', 'Try on this computer only (local quick start)') }} <span>→</span></a>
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
  --muted: var(--vp-c-text-2);
  --edge: var(--vp-c-divider);
  --link: var(--vp-c-brand-1);
  --surface: var(--vp-c-bg-alt);
  --blueprint: #ecf3ff;
  --grid: #3776ed25;
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg);
}
.dark .downloads {
  --blueprint: #101f36;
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
.verify-file { color: var(--link); font: inherit; min-height: 30px; padding: 0; cursor: pointer; }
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
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
}
.onboarding-alt a { margin-left: 4px; }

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
.windows { color: #1683ed; }
.android { color: #139962; width: 36px; margin-inline: -3px; }
h3 { font-size: 18px; line-height: 1.5; font-weight: 650; }
.system p, .specs, .missing, details p { font-size: 14px; line-height: 1.7; color: var(--muted); }
.specs { display: flex; flex-wrap: wrap; font-variant-numeric: tabular-nums; }
.specs span + span::before { content: '·'; padding: 0 9px; }
.links, .alternatives { display: flex; align-items: center; justify-content: flex-end; gap: 6px 17px; font-size: 14px; flex-wrap: wrap; }
.alternatives { gap: 6px 12px; }
.get { order: 1; min-width: 140px; min-height: 44px; padding: 0 14px; font-size: 14px; gap: 7px; background: var(--vp-c-brand-soft); color: var(--link); box-shadow: none; }
.missing { margin-top: 17px; }

/* Local runtime matrix by OS */
.runtime-matrix {
  margin-top: 48px;
  scroll-margin-top: 90px;
}
.matrix-sub {
  margin-top: 6px;
  font-size: 14px;
  line-height: 1.65;
  color: var(--muted);
  max-width: 66ch;
}
.os-tabs {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  border: 1px solid var(--edge);
  background: var(--surface);
}
.os-tab {
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 14px;
  font-weight: 600;
  padding: 7px 16px;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color .15s, color .15s;
}
.os-tab:hover { color: var(--vp-c-text-1); text-decoration: none; }
.os-tab.is-active {
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.12);
}
.os-summary {
  margin: 14px 0 16px;
  font-size: 14px;
  line-height: 1.65;
  color: var(--muted);
}
.runtime-cards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}
.runtime-card {
  display: flex;
  flex-direction: column;
  padding: 20px;
  border-radius: 16px;
  border: 1px solid var(--edge);
  background: var(--surface);
  min-width: 0;
}
.rt-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--edge);
}
.rt-head h3 {
  font-size: 16px;
  line-height: 1.35;
  margin: 0;
}
.rt-ids {
  display: block;
  margin-top: 2px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.rt-status {
  font-size: 11.5px;
  font-weight: 650;
  padding: 3px 9px;
  border-radius: 999px;
  flex-shrink: 0;
}
.rt-status.st-supported {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}
.dark .rt-status.st-supported {
  background: rgba(52, 211, 153, 0.15);
  color: #6ee7b7;
}
.rt-status.st-partial {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}
.dark .rt-status.st-partial {
  background: rgba(251, 191, 36, 0.15);
  color: #fcd34d;
}
.rt-status.st-unsupported {
  background: rgba(239, 68, 68, 0.11);
  color: #b91c1c;
}
.dark .rt-status.st-unsupported {
  background: rgba(248, 113, 113, 0.15);
  color: #fca5a5;
}
.rt-dl {
  margin: 12px 0 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
}
.rt-dl dt {
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.03em;
  color: var(--muted);
  margin-bottom: 2px;
}
.rt-dl dd {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--vp-c-text-1);
  overflow-wrap: anywhere;
}
.rt-foot {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--edge);
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: 13px;
}

.resources { margin-top: 48px; display: grid; gap: 8%; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.resources h2 { margin-bottom: 14px; }
summary, .next a { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--edge); padding: 12px 0; cursor: pointer; font-size: 15px; font-weight: 520; }
summary::-webkit-details-marker { display: none; }
summary::after { content: '+'; color: var(--link); font-size: 20px; }
details[open] summary::after { content: '−'; }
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
  .runtime-cards { grid-template-columns: minmax(0, 1fr); }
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
  .action .row > a:not(.primary) { min-height: 40px; }
}
@media (max-width: 375px) {
  .packages article { padding: 14px 12px; grid-template-areas: 'system system' 'meta meta' 'links links'; }
  .links { max-width: none; align-items: center; flex-direction: row; justify-content: flex-start; }
  .system p { display: inline; margin-left: 8px; }
  .packages h3 { display: inline; }
}
</style>
