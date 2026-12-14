<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import { useData, withBase } from 'vitepress'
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

const props = withDefaults(defineProps<{ lang?: 'zh' | 'en' }>(), { lang: 'zh' })
const zh = computed(() => props.lang !== 'en')
const { frontmatter } = useData()
const catalog = shallowRef<Catalog>(frontmatter.value.downloadCatalog)
const refreshFailed = ref(false)
const currentPlatform = ref('')

const t = (cn: string, en: string) => zh.value ? cn : en
const guide = (slug: string) => withBase(t('/guide/', '/en/guide/') + slug)
const githubReleases = 'https://github.com/sleep2agi/agent-network-app/releases'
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
  { id: 'ios', name: 'iPhone / iPad', hint: 'TestFlight',
    instruction: t('在 TestFlight 中接受邀请，再点击安装。', 'Accept your invitation in TestFlight, then tap Install.') },
])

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
  currentPlatform.value = /OpenHarmony|HarmonyOS/i.test(ua) && !/Android/i.test(ua) ? 'harmony'
    : /Android/i.test(ua) ? 'android'
    : ipad || /iPhone|iPad|iPod/i.test(ua) ? 'ios'
    : /Windows/i.test(ua) ? 'windows'
    : /Macintosh|Mac OS X/i.test(ua) ? 'macos'
    : /Linux/i.test(ua) ? 'linux' : ''
  refresh()
})
</script>

<template>
  <main id="download" class="downloads" :data-download-catalog="lang">
    <header class="hero">
      <div class="wrap intro">
        <div class="pitch">
          <a class="release" :href="catalog.releaseUrl || githubReleases">
            <span>{{ t('桌面版', 'Desktop') }}</span>
            v{{ catalog.version }}
            <time v-if="catalog.publishedAt" :datetime="catalog.publishedAt">{{ catalog.publishedAt.slice(0, 10) }}</time> ↗
          </a>
          <h1>{{ t('下载', 'Download') }} <span>Agent Network</span></h1>
          <p>{{ t('在电脑上连接编程助手，出门用手机派任务、看结果。', 'Connect coding agents on desktop. Assign tasks and review results from your phone.') }}</p>
          <div class="action" role="status" aria-live="polite">
            <div v-if="recommended" class="row">
              <div class="download-recommendation">
                <a class="primary" :href="primaryUrl(recommended.main)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
                  {{ zh ? '下载 ' + recommended.name + ' 版' : 'Download for ' + recommended.name }}
                </a>
                <p>{{ meta(recommended.main) }}</p>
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
              <p v-if="currentPlatform === 'ios'">{{ t('iPhone 和 iPad 仅限 TestFlight 邀请。', 'iPhone and iPad require a TestFlight invitation.') }}</p>
              <p v-else-if="currentPlatform === 'linux'">{{ t('本次发布暂无 Linux 桌面安装包。', 'No Linux desktop installer in this release.') }}</p>
            </template>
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
                <a v-if="s.main.notesUrl" :href="s.main.notesUrl">{{ t('更新说明', 'Notes') }}</a>
              </div>
            </div>
          </article>
        </div>
        <p v-if="refreshFailed" class="missing" role="status">
          {{ t('未能检查新版本，仍可下载上方安装包。', 'Couldn’t check for updates. The installers above are still available.') }}
          <button type="button" @click="refresh">{{ t('重试', 'Retry') }}</button>
        </p>
        <p v-if="unavailable.length" class="missing">
          {{ t('暂无公开安装包', 'No public installer') }} ·
          <span v-for="(s, i) in unavailable" :id="s.id" :key="s.id">{{ i ? t('、', ', ') : '' }}{{ s.name }}{{ s.id === 'ios' ? t('（TestFlight 邀请制）', ' (TestFlight invites only)') : '' }}<a
            v-for="a in s.tests" :key="a.name" :href="primaryUrl(a)" :data-devtest="a.name"
          > {{ t('开发者内测包', 'Developer test build') }}</a></span>
        </p>
      </section>
      <div class="resources">
        <section>
          <h2>{{ t('安装与登录', 'Installation and sign-in') }}</h2>
          <details v-for="s in available" :key="s.id">
            <summary>{{ s.name }}</summary>
            <p>{{ s.instruction }}</p>
          </details>
          <details>
            <summary>{{ t('第一次打开应用', 'First time opening the app') }}</summary>
            <p>{{ t('在电脑上选择「本地工作区」即可使用内置 Hub。加入已有团队，请用团队提供的 Hub 地址和账号登录。', 'Choose Local workspace on desktop to use the built-in Hub. For an existing team, sign in with the Hub address and account provided by your team.') }}</p>
          </details>
        </section>
        <section class="next">
          <h2>{{ t('接下来', 'Next steps') }}</h2>
          <a :href="guide('getting-started')">{{ t('连接第一个 Agent', 'Connect your first agent') }} <span>→</span></a>
          <a :href="guide('desktop-app')">{{ t('客户端使用指南', 'Desktop and mobile guide') }} <span>→</span></a>
          <div class="download-cli"><a :href="guide('install')">{{ t('安装命令行工具 anet', 'Install the anet CLI') }} <span>→</span></a></div>
          <a :href="withBase(t('/changelog', '/en/changelog'))">{{ t('查看更新日志', 'Read the changelog') }} <span>→</span></a>
        </section>
      </div>
    </div>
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
.intro { display: grid; grid-template-columns: 49% 51%; align-items: center; position: relative; min-height: 414px; }
.pitch { padding: 48px 24px 48px 0; }
.release { display: inline-flex; align-items: center; gap: 9px; color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.release span { color: var(--link); font-weight: 650; }
time::before { content: '/'; margin-right: 9px; opacity: .55; }
h1 { font-size: clamp(36px, 4vw, 50px); line-height: 1.16; font-weight: 700; letter-spacing: -.025em; margin: 18px 0; text-wrap: balance; }
h1 span { white-space: nowrap; word-spacing: .04em; }
.pitch > p { max-width: 27em; color: var(--muted); font-size: 17px; line-height: 1.7; text-wrap: pretty; }
.action { margin-top: 26px; min-height: 80px; font-size: 14px; }
.action p { margin-top: 10px; font-size: 14px; color: var(--muted); }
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
article {
  display: grid;
  align-items: center;
  grid-template-columns: minmax(170px, .9fr) 1fr 1.25fr;
  gap: 16px;
  padding: 18px 25px;
  scroll-margin-top: 96px;
}
article + article { border-top: 1px solid var(--edge); }
article:target { background: var(--vp-c-brand-soft); }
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

.resources { margin-top: 48px; display: grid; gap: 8%; grid-template-columns: 1fr 1fr; }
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
  article { grid-template-columns: auto 1fr; grid-template-areas: 'system links' 'meta links'; gap: 5px 15px; }
  .specs { padding-left: 48px; }
  .links { flex-direction: column; align-items: flex-end; }
  .get { order: 0; }
}
@media (max-width: 800px) {
  .intro { display: block; min-height: 0; }
  .preview { display: none; }
  .pitch { padding: 40px 0 28px; }
  .pitch > p { font-size: 16px; }
  .action { margin-top: 20px; }
  .catalog { padding: 30px 0 42px; }
  .heading { margin-bottom: 16px; }
  h2 { font-size: 21px; }
  .resources { gap: 28px; grid-template-columns: 1fr; margin-top: 32px; }
}
@media (max-width: 590px) {
  .wrap { width: auto; margin-inline: 20px; }
  article { padding: 16px; grid-template-columns: 1fr auto; gap: 8px; }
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
  h1 { font-size: clamp(29px, 8.2vw, 40px); margin-block: 12px; }
  .action .row { gap: 2px 14px; }
  .action .row > a:not(.primary) { min-height: 40px; }
}
@media (max-width: 375px) {
  article { padding: 14px 12px; grid-template-areas: 'system system' 'meta meta' 'links links'; }
  .links { max-width: none; align-items: center; flex-direction: row; justify-content: flex-start; }
  .system p { display: inline; margin-left: 8px; }
  h3 { display: inline; }
}
</style>
