<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { useData, withBase } from 'vitepress'
import { compareDesktopVersions, parseVersion } from '../../../../../api/desktop-update-latest.mjs'
import type { TourLang, VisitorOs } from './tourData'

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

const props = defineProps<{
  lang: TourLang
  highlighted?: boolean
  completed?: boolean
}>()

const zh = computed(() => props.lang !== 'en')
const t = (cn: string, en: string) => (zh.value ? cn : en)
const { frontmatter } = useData()
const catalog = shallowRef<Catalog | null>(frontmatter.value.downloadCatalog ?? null)
const detectedOs = ref<VisitorOs>('macos')
const selectedOs = ref<VisitorOs>('macos')
const copiedCmd = ref(false)
let copyTimer: number | undefined
let pending: AbortController | undefined

const osTabs: Array<{ id: VisitorOs; label: string }> = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
  { id: 'ios', label: 'iOS' },
  { id: 'android', label: 'Android' },
]

// Store availability is independent of the desktop download feed.
const iosStoreUrl = 'https://apps.apple.com/app/id6785448946'
const cliCommand = 'npm i -g @sleep2agi/agent-network && anet hub start'

const primaryUrl = (a: Asset) => (zh.value ? a.mirrorUrl || a.url : a.url || a.mirrorUrl) || undefined
const backupUrl = (a: Asset) =>
  a.url && a.mirrorUrl && a.url !== a.mirrorUrl ? (zh.value ? a.url : a.mirrorUrl) : undefined
const fileType = (a: Asset) => (a.kind === 'nsis' ? 'EXE' : a.kind.toUpperCase())
const sizeLabel = (a: Asset) => (a.bytes ? Math.max(0.1, Math.round(a.bytes / 100000) / 10) + ' MB' : '')

const currentAsset = computed<Asset | undefined>(() => {
  const platforms = catalog.value?.platforms ?? []
  const plat = platforms.find((p) => p.id === selectedOs.value)
  return plat?.assets.find((a) => a.role === 'install' && primaryUrl(a))
})

const currentMeta = computed(() => {
  const a = currentAsset.value
  if (!a || !catalog.value) return ''
  const v = 'v' + (a.version || catalog.value.version)
  const arch =
    a.platform === 'macos' && a.architecture === 'arm64'
      ? t('Apple 芯片', 'Apple Silicon')
      : a.architecture || ''
  return [v, arch, fileType(a), sizeLabel(a)].filter(Boolean).join(' · ')
})

const osPitch = computed<Record<VisitorOs, { title: string; subtitle: string; note: string }>>(() => ({
  macos: {
    title: t('下载 ANet macOS 客户端', 'Download ANet for macOS'),
    subtitle: t(
      '打开「创建本地工作区」或登录团队 Hub。在 Agent 列表点「＋」，选好运行位置和可用的 AI，再创建节点。',
      'Create a local workspace or sign in to a team Hub. Choose + under Agents, select a computer and an available AI tool, then create your node.',
    ),
    note: t('支持 Apple Silicon（DMG 一键拖入应用程序）', 'Apple Silicon DMG · Drag into Applications'),
  },
  windows: {
    title: t('下载 ANet Windows 客户端', 'Download ANet for Windows'),
    subtitle: t(
      '创建本地工作区，或登录团队 Hub 使用已有节点。Windows 可用的 AI 工具取决于主机环境，详见下载页的接入说明。',
      'Create a local workspace or join a team Hub and use an existing node. Check the download page for AI tools available on Windows.',
    ),
    note: t('Windows 10 / 11（EXE 安装向导，另提供企业 MSI）', 'Windows 10 / 11 EXE installer (MSI also available)'),
  },
  linux: {
    title: t('在 Linux 上启动本地 Hub', 'Start a local Hub on Linux'),
    subtitle: t(
      '在终端启动 Hub，然后用电脑或手机连接，选择可用的 AI 工具。',
      'Start the Hub in a terminal, then connect from your computer or phone and choose an AI tool.',
    ),
    note: t('需要 Node.js 22.13 或更高版本', 'Requires Node.js 22.13 or later'),
  },
  ios: {
    title: t('在 iPhone 或 iPad 上使用 ANet', 'ANet for iPhone and iPad'),
    subtitle: t(
      '登录手机可访问的 Hub，打开在线 Agent 发任务。新建节点时先选运行它的电脑或服务器。',
      'Sign in to a Hub reachable from your phone and open an online agent. To create a node, first select its computer or server.',
    ),
    note: t(
      '中国大陆区暂未上架。已获得 TestFlight 邀请的用户可按邀请说明安装。',
      'Not yet available in mainland China. If you have a TestFlight invitation, follow its installation instructions.',
    ),
  },
  android: {
    title: t('下载 ANet Android 客户端，手机随时掌管团队', 'Download ANet for Android — manage agents on the go'),
    subtitle: t(
      '安装 APK 后登录手机可访问的 Hub，打开在线 Agent 发任务。长按回复可以转发给其他 Agent。',
      'Install the APK, sign in to a Hub reachable from your phone and open an online agent. Press and hold a reply to forward it to another agent.',
    ),
    note: t('Android 7.0+ 通用 APK，提供国内镜像与 GitHub 双线路', 'Android 7.0+ universal APK · Mirror & GitHub links'),
  },
}))

async function copyCli() {
  copiedCmd.value = false
  window.clearTimeout(copyTimer)
  try {
    await navigator.clipboard.writeText(cliCommand)
    copiedCmd.value = true
    copyTimer = window.setTimeout(() => {
      copiedCmd.value = false
    }, 2400)
  } catch {
    copiedCmd.value = false
  }
}

async function refreshCatalog() {
  const controller = new AbortController()
  pending = controller
  const timeout = window.setTimeout(() => controller.abort(), 8000)
  try {
    const response = await fetch(withBase('/api/desktop-downloads'), { signal: controller.signal })
    if (!response.ok) return
    const data: Catalog = await response.json()
    const incoming = parseVersion('desktop-v' + data.version)
    if (!incoming || !Array.isArray(data.platforms)) return
    if (catalog.value && compareDesktopVersions(incoming, parseVersion(catalog.value.tag)) < 0) return
    catalog.value = data
  } catch {
    // Keep SSR snapshot gracefully.
  } finally {
    window.clearTimeout(timeout)
    pending = undefined
  }
}

onUnmounted(() => {
  pending?.abort()
  window.clearTimeout(copyTimer)
})

onMounted(() => {
  const ua = navigator.userAgent
  const ipad = /Macintosh/i.test(ua) && navigator.maxTouchPoints > 0
  const detected: VisitorOs = /Android/i.test(ua)
    ? 'android'
    : ipad || /iPhone|iPad|iPod/i.test(ua)
      ? 'ios'
      : /Windows/i.test(ua)
        ? 'windows'
        : /Macintosh|Mac OS X/i.test(ua)
          ? 'macos'
          : /Linux/i.test(ua)
            ? 'linux'
            : 'macos'
  detectedOs.value = detected
  selectedOs.value = detected
  refreshCatalog()
})

const downloadPageHref = computed(() => withBase(t('/download', '/en/download')))
const phone = computed(() => selectedOs.value === 'ios' || selectedOs.value === 'android')
const gettingStartedHref = computed(() => withBase(t('/guide/getting-started', '/en/guide/getting-started'))
  + (phone.value ? '#connect-client' : selectedOs.value === 'linux' ? '#deploy-hub' : '#desktop'))
const installGuideHref = computed(() => withBase(t('/guide/install', '/en/guide/install')))
</script>

<template>
  <section
    id="tour-convert"
    data-tour-target="act4-download"
    :class="['convert-panel', { 'is-highlighted': highlighted, 'is-completed': completed }]"
    :aria-label="t('下载客户端', 'Download ANet')"
  >
    <div class="convert-head">
      <div>
        <span class="convert-kicker">
          {{ completed ? t('第 4 步 · 下载使用', 'Step 4 · Get the app') : t('获取客户端', 'Get the app') }}
        </span>
        <h2>{{ osPitch[selectedOs].title }}</h2>
        <p>{{ osPitch[selectedOs].subtitle }}</p>
      </div>
      <div class="os-switcher" role="group" :aria-label="t('选择你的操作系统', 'Select your OS')">
        <button
          v-for="tab in osTabs"
          :key="tab.id"
          type="button"
          :data-os="tab.id"
          :title="detectedOs === tab.id ? t('当前设备', 'This device') : undefined"
          :aria-pressed="selectedOs === tab.id"
          :class="['os-pill', { 'is-active': selectedOs === tab.id }]"
          @click="selectedOs = tab.id"
        >
          {{ tab.label }}
          <span v-if="detectedOs === tab.id" class="os-match">{{ t('当前', 'Here') }}</span>
        </button>
      </div>
    </div>

    <div class="convert-body">
      <div class="convert-primary">
        <template v-if="selectedOs === 'ios'">
          <a class="cta-main" :href="iosStoreUrl" :aria-label="t('在 App Store 获取 ANet', 'View ANet in the App Store')">
            {{ t('在 App Store 获取', 'View in the App Store') }} ↗
          </a>
          <p class="cta-meta">{{ osPitch.ios.note }}</p>
        </template>
        <template v-else-if="currentAsset">
          <a class="cta-main" :href="primaryUrl(currentAsset)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" /></svg>
            {{
              zh
                ? `下载 ${osTabs.find((o) => o.id === selectedOs)?.label} 版（${fileType(currentAsset)}）`
                : `Download for ${osTabs.find((o) => o.id === selectedOs)?.label} (${fileType(currentAsset)})`
            }}
          </a>
          <div class="cta-meta">
            <span>{{ currentMeta }}</span>
            <a v-if="backupUrl(currentAsset)" :href="backupUrl(currentAsset)">
              {{ t('换 GitHub 下载', 'China mirror') }} ↗
            </a>
          </div>
        </template>
        <template v-else-if="selectedOs === 'linux'">
          <a class="cta-main" :href="installGuideHref">
            {{ t('查看 Linux 完整安装指南', 'Open Linux install guide') }} →
          </a>
          <div class="cta-meta">
            <span>{{ osPitch.linux.note }}</span>
          </div>
        </template>
        <template v-else>
          <a class="cta-main" :href="downloadPageHref">
            {{ t('查看可用安装包', 'View available installers') }} →
          </a>
          <div class="cta-meta">
            <span>{{ osPitch[selectedOs].note }}</span>
          </div>
        </template>

        <p v-if="currentAsset && selectedOs !== 'ios'" class="cli-note">{{ osPitch[selectedOs].note }}</p>
        <div class="cta-links">
          <a :href="gettingStartedHref">{{ phone ? t('手机连接电脑', 'Connect your phone')
            : selectedOs === 'linux' ? t('部署 Hub', 'Deploy a Hub') : t('桌面端上手指南', 'Desktop quickstart') }} →</a>
          <a :href="downloadPageHref">{{ t('查看全平台安装包与校验', 'All platforms & checksums') }} →</a>
        </div>
      </div>

      <div v-if="phone" class="convert-cli">
        <strong>{{ t('用同一个账号和网络登录', 'Use the same account and network') }}</strong>
        <p class="cli-note">{{ t('填写手机可以访问的 Hub 地址。桌面端的本地工作区默认只允许本机连接。', 'Enter a Hub address reachable from your phone. By default, a local workspace only accepts connections from its own computer.') }}</p>
        <p class="cli-note">{{ t('让电脑保持开机联网，给在线节点发「请只回复已连接」，再在电脑上查看同一段对话。', 'Keep the computer online. Send “Reply only with Connected” to an online agent, then open the same chat on your computer.') }}</p>
      </div>
      <div v-else class="convert-cli">
        <div class="cli-top">
          <span>{{ t('或用终端一行启动本地 Hub', 'Or start a local Hub in terminal') }}</span>
          <button type="button" class="copy-btn" @click="copyCli">
            {{ copiedCmd ? t('已复制 ✓', 'Copied ✓') : t('复制命令', 'Copy') }}
          </button>
        </div>
        <code>{{ cliCommand }}</code>
        <p class="cli-note">{{ t('这条命令只启动 Hub。要运行任务，还需连接一台已准备好 AI 工具的电脑。', 'This starts the Hub. To run tasks, connect a computer with an AI tool set up.') }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.convert-panel {
  margin-top: 24px;
  padding: 24px;
  border-radius: 20px;
  border: 1px solid var(--vp-c-divider);
  background: linear-gradient(135deg, var(--vp-c-bg) 0%, var(--vp-c-bg-alt) 100%);
  box-shadow: 0 12px 32px -18px rgba(15, 23, 42, 0.16);
  transition: border-color 0.2s, box-shadow 0.2s;
}
.convert-panel.is-highlighted {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--vp-c-brand-1) 20%, transparent), 0 16px 36px -18px color-mix(in srgb, var(--an-brand) 15%, transparent);
}
.convert-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.convert-kicker {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 650;
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}
.convert-head h2 {
  margin: 10px 0 6px;
  font-size: clamp(20px, 2.3vw, 26px);
  line-height: 1.25;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1);
}
.convert-head p {
  margin: 0;
  max-width: 60ch;
  font-size: 14.5px;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}
.os-switcher {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-mute);
  max-width: 100%;
}
.os-pill {
  min-height: 40px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 11px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}
.os-pill:hover {
  color: var(--vp-c-text-1);
}
.os-pill.is-active {
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.12);
}
.os-match {
  font-size: 10.5px;
  font-weight: 650;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}
.dark .os-match {
  color: #6ee7b7;
}
.convert-body {
  margin-top: 20px;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 18px;
  align-items: stretch;
}
.convert-primary {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 12px;
  min-width: 0;
}
.cta-main {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  align-self: flex-start;
  min-height: 48px;
  padding: 10px 20px;
  border-radius: 12px;
  background: var(--an-brand);
  color: var(--an-on-brand);
  font-size: 15px;
  font-weight: 650;
  text-decoration: none;
  box-shadow: 0 8px 20px -10px color-mix(in srgb, var(--an-brand) 38%, transparent);
  transition: background-color 0.15s, transform 0.15s;
}
.cta-main:hover {
  background: color-mix(in srgb, var(--an-brand) 90%, var(--an-ink));
  color: var(--an-on-brand);
  transform: translateY(-1px);
}
.cta-main svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
  flex-shrink: 0;
}
.cta-meta {
  margin: 0;
  line-height: 1.5;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  font-size: 13px;
  color: var(--vp-c-text-2);
}
.cta-meta a,
.cta-links a {
  color: var(--vp-c-brand-1);
  font-weight: 600;
  text-decoration: none;
}
.cta-meta a:hover,
.cta-links a:hover {
  text-decoration: underline;
}
.cta-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  font-size: 13.5px;
}
.convert-cli {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  min-width: 0;
}
.cli-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}
.copy-btn {
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.copy-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}
.convert-cli code {
  display: block;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.cli-note {
  margin: 0;
  font-size: 12px;
  color: var(--vp-c-text-2);
}
@media (max-width: 820px) {
  .convert-panel {
    padding: 18px 16px;
  }
  .convert-body {
    grid-template-columns: minmax(0, 1fr);
  }
  .cta-main { width: 100%; text-align: center; }
  .os-switcher { width: 100%; }
  .os-pill { flex: 1 1 auto; justify-content: center; min-height: 44px; }
}
@media (max-width: 560px) {
  .os-switcher {
    display: grid;
    grid-template-columns: 1.08fr 1.35fr .87fr .7fr 1.16fr;
    gap: 0;
    padding: 3px;
  }
  .os-pill { position: relative; min-width: 0; padding: 0; font-size: clamp(11px, 3.1vw, 13px); }
  .os-match {
    position: absolute;
    bottom: 4px;
    width: 5px;
    height: 5px;
    padding: 0;
    overflow: hidden;
    font-size: 0;
    background: var(--an-green);
  }
}
</style>
