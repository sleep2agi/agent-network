<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { withBase } from 'vitepress'

// 下载页（admin 2026-12-03「太丑了，推导重来」）。
// 推导：来这页的人只想做一件事——拿到自己这台机器能装的包。所以
//   1. 首屏只有一个大按钮：按 UA 认出的系统，直接给推荐包；
//   2. 其他系统放成一排同样大小的卡片，每张一个「下载」按钮；
//   3. 线路、文件名、.msi、校验文件这些只给需要的人，收成小字链接或「安装遇到问题？」；
//   4. 读取最新版本时占位卡片不塌、不出空白页。
// 中文页默认走国内镜像（ModelScope），英文页默认走 GitHub；另一条线路是小字备用链接。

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
const loading = ref(true)
const error = ref(false)
const catalog = ref<Catalog | null>(null)
const currentPlatform = ref('')

const copy = computed(() => zh.value ? {
  title: '下载 Agent Network',
  titleLead: '下载 ',
  lead: '在电脑和手机上，随时和你的 Agent 对话、派活、看进度。',
  loading: '正在读取最新版本…',
  error: '暂时读不到最新版本，可以先去 GitHub 下载。',
  errorButton: '去 GitHub 下载',
  downloadFor: (name: string) => `下载 ${name} 版`,
  download: '下载',
  otherSystems: '全部系统',
  primaryRoute: '国内线路',
  backupRoute: '下载慢？换 GitHub 下载',
  backupRouteShort: 'GitHub 下载',
  mirrorRouteShort: '国内线路下载',
  msi: '企业批量部署用 .msi',
  soonSuffix: '即将推出。',
  listSep: '、',
  iphone: 'iPhone / iPad 版即将推出。可以先在电脑上安装。',
  unknown: '选择你的系统下载：',
  help: '安装遇到问题？',
  notes: '这一版更新了什么',
  all: '历史版本',
  cli: '只要命令行 anet？看安装指南',
  checksum: '校验文件',
  devtest: '开发者内测包',
  released: '发布于',
} : {
  title: 'Download Agent Network',
  titleLead: 'Download ',
  lead: 'Talk to your agents, hand out work and follow progress from your computer or phone.',
  loading: 'Looking up the latest version…',
  error: 'The latest version is unavailable right now. You can download it from GitHub.',
  errorButton: 'Download from GitHub',
  downloadFor: (name: string) => `Download for ${name}`,
  download: 'Download',
  otherSystems: 'All systems',
  primaryRoute: 'GitHub',
  backupRoute: 'Slow download? Try the China mirror',
  backupRouteShort: 'China mirror',
  mirrorRouteShort: 'China mirror',
  msi: '.msi for managed installs',
  soonSuffix: 'coming soon.',
  listSep: ', ',
  iphone: 'The iPhone / iPad app is coming soon. Install it on your computer for now.',
  unknown: 'Pick your system:',
  help: 'Trouble installing?',
  notes: 'What’s new in this version',
  all: 'All versions',
  cli: 'Only need the anet command line? See the install guide',
  checksum: 'Checksum',
  devtest: 'developer test build',
  released: 'Released',
})

// 卡片顺序固定，未发布的平台也占一格，告诉用户「有计划，只是还没好」。
const platforms = computed(() => zh.value ? [
  { id: 'macos', title: 'macOS', device: 'desktop', need: 'Apple 芯片（M1 及以上）' },
  { id: 'windows', title: 'Windows', device: 'desktop', need: 'Windows 10 / 11，64 位' },
  { id: 'android', title: 'Android', device: 'phone', need: 'Android 7.0 及以上' },
  { id: 'harmony', title: '鸿蒙', device: 'phone', need: 'HarmonyOS NEXT（5 / 6）' },
  { id: 'ios', title: 'iPhone / iPad', device: 'phone', need: '通过 TestFlight 分发' },
  { id: 'linux', title: 'Linux', device: 'desktop', need: 'Ubuntu 24.04' },
] : [
  { id: 'macos', title: 'macOS', device: 'desktop', need: 'Apple silicon (M1 or later)' },
  { id: 'windows', title: 'Windows', device: 'desktop', need: 'Windows 10 / 11, 64-bit' },
  { id: 'android', title: 'Android', device: 'phone', need: 'Android 7.0 or later' },
  { id: 'harmony', title: 'HarmonyOS', device: 'phone', need: 'HarmonyOS NEXT (5 / 6)' },
  { id: 'ios', title: 'iPhone / iPad', device: 'phone', need: 'Distributed through TestFlight' },
  { id: 'linux', title: 'Linux', device: 'desktop', need: 'Ubuntu 24.04' },
])

const helpItems = computed(() => zh.value ? [
  { title: 'macOS', body: '打开下载的 .dmg，把 Agent Network 拖进「应用程序」，再从启动台打开。' },
  { title: 'Windows', body: '运行 .exe 安装。如果出现「Windows 已保护你的电脑」，点「更多信息」，再点「仍要运行」。' },
  { title: 'Android', body: '下载 .apk 后点开安装。系统拦截时，按提示允许浏览器「安装未知应用」。' },
  { title: '鸿蒙', body: 'HarmonyOS 4 及更早的版本可以直接装 Android 包；鸿蒙 NEXT 的安装包即将推出。' },
  { title: '装好之后', body: '打开 App，填入你们团队的 Hub 地址和账号登录。还没有 Hub？看「10 分钟跑通第一个节点」。' },
] : [
  { title: 'macOS', body: 'Open the downloaded .dmg, drag Agent Network into Applications, then open it from Launchpad.' },
  { title: 'Windows', body: 'Run the .exe. If “Windows protected your PC” appears, choose “More info”, then “Run anyway”.' },
  { title: 'Android', body: 'Open the downloaded .apk. If the system blocks it, allow your browser to install unknown apps.' },
  { title: 'HarmonyOS', body: 'HarmonyOS 4 and earlier can install the Android package. The HarmonyOS NEXT package is coming soon.' },
  { title: 'After installing', body: 'Open the app and sign in with your team’s Hub address and account. No Hub yet? See the quick start.' },
])

const platformAssets = (id: string) => catalog.value?.platforms.find((platform) => platform.id === id)?.assets ?? []
const installAssets = (id: string) => platformAssets(id).filter((asset) => asset.role === 'install')
const devAssets = (id: string) => platformAssets(id).filter((asset) => asset.role === 'devtest')
// 每个平台的主包：Windows 是 .exe（kindRank 已把 .msi 排在后面）。
const mainAsset = (id: string) => installAssets(id)[0]
const extraAssets = (id: string) => installAssets(id).slice(1)
const platformInfo = (id: string) => platforms.value.find((platform) => platform.id === id)

// 中文默认国内镜像，英文默认 GitHub；缺哪条就用另一条。
const primaryUrl = (asset: Asset) => (zh.value ? asset.mirrorUrl || asset.url : asset.url || asset.mirrorUrl) || undefined
const backupUrl = (asset: Asset) => {
  const other = zh.value ? asset.url : asset.mirrorUrl
  return other && other !== primaryUrl(asset) ? other : undefined
}

const sizeLabel = (bytes: number | null) => typeof bytes === 'number' && bytes > 0 ? `${Math.round(bytes / (1024 * 1024))} MB` : ''
const archLabel = (asset: Asset) => {
  if (asset.platform === 'macos') return asset.architecture === 'x64' ? 'Intel' : (zh.value ? 'Apple 芯片' : 'Apple Silicon')
  if (asset.architecture === 'x64') return 'x64'
  if (asset.architecture === 'universal') return zh.value ? '通用' : 'Universal'
  return asset.architecture ?? ''
}
const metaLine = (asset: Asset) => [
  `v${asset.version || catalog.value?.version || ''}`,
  archLabel(asset),
  sizeLabel(asset.bytes),
].filter(Boolean).join(' · ')

// 只给有安装包的系统出卡片；还没有的收成一行「即将推出」，不占一排灰卡片。
// 读取中先按「通常有包」的三个系统占位，避免布局跳动。
const usuallyShipped = ['macos', 'windows', 'android']
const shownPlatforms = computed(() => platforms.value.filter((platform) =>
  loading.value || error.value ? usuallyShipped.includes(platform.id) : !!mainAsset(platform.id)))
const soonPlatforms = computed(() => loading.value || error.value ? [] : platforms.value.filter((platform) => !mainAsset(platform.id)))
const cardMeta = (asset: Asset) => [`v${asset.version || catalog.value?.version || ''}`, sizeLabel(asset.bytes)].filter(Boolean).join(' · ')

const recommended = computed(() => currentPlatform.value ? mainAsset(currentPlatform.value) : undefined)
const recommendedTitle = computed(() => platformInfo(currentPlatform.value)?.title ?? '')
const githubReleases = 'https://github.com/sleep2agi/agent-network-app/releases'
const guideBase = computed(() => zh.value ? '' : '/en')

onMounted(async () => {
  const ua = navigator.userAgent
  // 鸿蒙 NEXT 的浏览器 UA 带 OpenHarmony / HarmonyOS 且没有 Android；老鸿蒙（带 Android）仍按安卓推荐。
  currentPlatform.value = /OpenHarmony|HarmonyOS/i.test(ua) && !/Android/i.test(ua) ? 'harmony'
    : /Android/i.test(ua) ? 'android'
    : /iPhone|iPad|iPod/i.test(ua) ? 'ios'
    : /Windows/i.test(ua) ? 'windows'
    : /Macintosh|Mac OS X/i.test(ua) ? 'macos'
    : /Linux/i.test(ua) ? 'linux' : ''
  try {
    const response = await fetch(withBase('/api/desktop-downloads'), { cache: 'no-store' })
    if (!response.ok) throw new Error(`downloads HTTP ${response.status}`)
    const payload = await response.json()
    if (!payload?.version || !Array.isArray(payload.platforms)) throw new Error('invalid catalog')
    catalog.value = payload
  } catch (cause) {
    console.error(cause)
    error.value = true
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div class="dl-stage">
  <div class="dl-glow" aria-hidden="true" />
  <div class="dl" :data-download-catalog="lang">
    <header class="dl-hero">
      <h1 class="dl-title">{{ copy.titleLead }}<span class="dl-mark">Agent Network</span></h1>
      <p class="dl-lead">{{ copy.lead }}</p>

      <div class="dl-hero-action" aria-live="polite">
        <template v-if="loading">
          <span class="dl-btn dl-btn-lg dl-btn-wait" aria-disabled="true">{{ copy.loading }}</span>
          <span class="dl-hero-meta">&nbsp;</span>
        </template>
        <template v-else-if="error">
          <a class="dl-btn dl-btn-lg" :href="githubReleases" rel="noopener">{{ copy.errorButton }}</a>
          <span class="dl-hero-meta">{{ copy.error }}</span>
        </template>
        <template v-else-if="recommended">
          <div class="download-recommendation">
            <a class="dl-btn dl-btn-lg" :href="primaryUrl(recommended)">
              <svg class="dl-btn-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v9m0 0-3.5-3.5M10 12l3.5-3.5M4 15.5h12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
              {{ copy.downloadFor(recommendedTitle) }}
            </a>
            <span class="dl-hero-meta">{{ metaLine(recommended) }}</span>
          </div>
          <a v-if="backupUrl(recommended)" class="dl-quiet-link" :href="backupUrl(recommended)" rel="noopener">{{ copy.backupRoute }}</a>
        </template>
        <template v-else-if="currentPlatform === 'ios'">
          <span class="dl-hero-meta dl-hero-meta-strong">{{ copy.iphone }}</span>
        </template>
        <template v-else>
          <span class="dl-hero-meta dl-hero-meta-strong">{{ copy.unknown }}</span>
        </template>
      </div>
    </header>

    <section class="dl-section" :aria-label="copy.otherSystems">
      <h2 class="dl-section-title">{{ copy.otherSystems }}</h2>
      <div class="dl-grid">
        <article
          v-for="platform in shownPlatforms"
          :id="platform.id"
          :key="platform.id"
          class="dl-card"
          :class="{ 'dl-card-current': platform.id === currentPlatform }"
        >
          <div class="dl-card-head">
            <svg v-if="platform.device === 'desktop'" class="dl-device" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="11" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M2 19h20" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            <svg v-else class="dl-device" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.75" width="10" height="18.5" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 18h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            <h3 class="dl-card-title">{{ platform.title }}</h3>
          </div>
          <p class="dl-card-need">{{ platform.need }}</p>

          <div class="dl-card-foot">
            <template v-if="loading">
              <span class="dl-btn dl-btn-wait" aria-disabled="true">{{ copy.download }}</span>
            </template>
            <template v-else-if="mainAsset(platform.id)">
              <a class="dl-btn" :class="{ 'dl-btn-ghost': platform.id !== currentPlatform }" :href="primaryUrl(mainAsset(platform.id)!)">{{ copy.download }}</a>
              <span class="dl-card-meta">{{ cardMeta(mainAsset(platform.id)!) }}</span>
              <span class="dl-card-links">
                <a v-if="backupUrl(mainAsset(platform.id)!)" :href="backupUrl(mainAsset(platform.id)!)" rel="noopener">{{ zh ? copy.backupRouteShort : copy.mirrorRouteShort }}</a>
                <a v-for="asset in extraAssets(platform.id)" :key="asset.name" :href="primaryUrl(asset)">{{ asset.kind === 'msi' ? copy.msi : asset.name }}</a>
                <a v-if="mainAsset(platform.id)!.checksumUrl" :href="mainAsset(platform.id)!.checksumUrl">{{ copy.checksum }}</a>
              </span>
            </template>
          </div>
        </article>
      </div>
      <p v-if="soonPlatforms.length" class="dl-soon-line">
        <span v-for="(platform, index) in soonPlatforms" :id="platform.id" :key="platform.id">{{ platform.title }}<template v-for="asset in devAssets(platform.id)" :key="asset.name"> (<a :href="asset.mirrorUrl || asset.url || undefined" rel="noopener" :data-devtest="asset.name">{{ copy.devtest }}</a>)</template>{{ index < soonPlatforms.length - 1 ? copy.listSep : '' }}</span>
        {{ copy.soonSuffix }}
      </p>
    </section>

    <details class="dl-help">
      <summary>{{ copy.help }}</summary>
      <dl>
        <template v-for="item in helpItems" :key="item.title">
          <dt>{{ item.title }}</dt>
          <dd>{{ item.body }}</dd>
        </template>
      </dl>
    </details>

    <footer class="dl-foot">
      <span v-if="catalog?.publishedAt" class="dl-foot-release">
        v{{ catalog.version }} · {{ copy.released }} <time :datetime="catalog.publishedAt">{{ catalog.publishedAt.slice(0, 10) }}</time>
      </span>
      <a v-if="catalog?.releaseUrl" :href="catalog.releaseUrl" rel="noopener">{{ copy.notes }}</a>
      <a :href="githubReleases" rel="noopener">{{ copy.all }}</a>
      <span class="download-cli"><a :href="withBase(`${guideBase}/guide/install`)">{{ copy.cli }} →</a></span>
    </footer>
  </div>
  </div>
</template>

<style scoped>
/* 视觉跟 B站（blueleap.pro）「蓝色发光」主题（admin 2026-12-03）：
   暖瓷白画布 + 纯白卡片细描边 + 右上角天蓝光晕 + 标题下天蓝荧光笔 + 天蓝渐变主按钮。
   不用紫色渐变、卡片顶部彩条、大黑块和深钴蓝实心按钮。 */
.dl-stage {
  --dl-canvas: #f7f7f5;
  --dl-card: #ffffff;
  --dl-border: rgba(24, 24, 27, 0.09);
  --dl-border-strong: rgba(14, 165, 233, 0.55);
  --dl-glow: rgba(56, 189, 248, 0.24);
  --dl-mark: linear-gradient(90deg, rgba(56, 189, 248, 0.34) 0%, rgba(96, 165, 250, 0.26) 55%, rgba(125, 211, 252, 0.2) 100%);
  --dl-accent: #0284c7;
  --dl-btn: linear-gradient(135deg, #0ea5e9 0%, #3b82f6 100%);
  --dl-btn-hover: linear-gradient(135deg, #0284c7 0%, #2563eb 100%);
  --dl-btn-shadow: 0 8px 24px -10px rgba(14, 165, 233, 0.65);
  position: relative;
  overflow: hidden;
  background: var(--dl-canvas);
}
.dark .dl-stage {
  --dl-canvas: var(--vp-c-bg);
  --dl-card: #18181b;
  --dl-border: rgba(255, 255, 255, 0.1);
  --dl-border-strong: rgba(56, 189, 248, 0.4);
  --dl-glow: rgba(56, 189, 248, 0.11);
  --dl-mark: linear-gradient(90deg, rgba(56, 189, 248, 0.45) 0%, rgba(96, 165, 250, 0.35) 55%, rgba(125, 211, 252, 0.25) 100%);
  --dl-accent: #7dd3fc;
  --dl-btn-shadow: 0 8px 28px -12px rgba(56, 189, 248, 0.55);
}
.dl-glow {
  position: absolute;
  top: -260px;
  right: -220px;
  width: 980px;
  height: 760px;
  background: radial-gradient(closest-side, var(--dl-glow), transparent);
  pointer-events: none;
}
.dl {
  position: relative;
  --dl-radius: 14px;
  max-width: 1040px;
  margin: 0 auto;
  padding: 72px 24px 96px;
}

/* ---------- Hero ---------- */
.dl-hero { text-align: center; }
.dl-title {
  margin: 0;
  font-size: clamp(2rem, 5vw, 3rem);
  font-weight: 700;
  line-height: 1.1;
  letter-spacing: -0.035em;
  color: var(--vp-c-text-1);
}
.dl-mark {
  background-image: var(--dl-mark);
  background-repeat: no-repeat;
  background-position: 0 92%;
  background-size: 100% 42%;
  padding: 0 0.08em;
}
.dl-lead {
  max-width: 34em;
  margin: 14px auto 0;
  color: var(--vp-c-text-2);
  font-size: 1.05rem;
  line-height: 1.6;
}
.dl-hero-action {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  min-height: 112px;
  margin-top: 36px;
}
.download-recommendation {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.dl-hero-meta {
  color: var(--vp-c-text-2);
  font-size: 0.875rem;
  font-variant-numeric: tabular-nums;
}
.dl-hero-meta-strong { color: var(--vp-c-text-1); font-size: 1rem; }
.dl-quiet-link {
  color: var(--vp-c-text-2);
  font-size: 0.8125rem;
  text-decoration: underline;
  text-decoration-color: var(--vp-c-divider);
  text-underline-offset: 3px;
}
.dl-quiet-link:hover { color: var(--dl-accent); }

/* ---------- Buttons ---------- */
.dl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 40px;
  padding: 0 18px;
  border: 0;
  border-radius: 10px;
  background: var(--dl-btn);
  color: #fff;
  box-shadow: var(--dl-btn-shadow);
  font-size: 0.9rem;
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.dl-btn:hover {
  background: var(--dl-btn-hover);
  color: #fff;
}
.dl-btn-lg {
  min-height: 52px;
  padding: 0 30px;
  border-radius: 12px;
  font-size: 1.05rem;
}
.dl-btn-icon { width: 20px; height: 20px; }
.dl-btn-ghost {
  border: 1px solid var(--dl-border);
  background: var(--dl-card);
  color: var(--vp-c-text-1);
  box-shadow: none;
}
.dl-btn-ghost:hover {
  border-color: var(--dl-border-strong);
  background: var(--dl-card);
  color: var(--dl-accent);
}
.dl-btn-wait,
.dl-btn-wait:hover {
  box-shadow: none;
  border: 1px solid var(--dl-border);
  background: var(--dl-card);
  color: var(--vp-c-text-2);
  cursor: progress;
}

/* ---------- Platform grid ---------- */
.dl-section { margin-top: 64px; }
.dl-section-title {
  margin: 0 0 16px;
  padding: 0;
  border: 0;
  color: var(--vp-c-text-2);
  font-size: 0.8125rem;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.dl-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.dl-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 20px;
  border: 1px solid var(--dl-border);
  border-radius: var(--dl-radius);
  background: var(--dl-card);
}
.dl-card-current { border-color: var(--dl-border-strong); box-shadow: 0 10px 30px -18px rgba(14, 165, 233, 0.45); }
.dl-card-head { display: flex; align-items: center; gap: 10px; }
.dl-device { flex: none; width: 22px; height: 22px; color: var(--vp-c-text-2); }
.dl-card-current .dl-device { color: var(--dl-accent); }
.dl-card-title {
  margin: 0;
  padding: 0;
  border: 0;
  font-size: 1.0625rem;
  font-weight: 650;
  letter-spacing: -0.01em;
  color: var(--vp-c-text-1);
}
.dl-card-need {
  margin: 6px 0 0;
  color: var(--vp-c-text-2);
  font-size: 0.8125rem;
  line-height: 1.5;
}
.dl-card-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: auto;
  padding-top: 18px;
}
.dl-card-meta {
  color: var(--vp-c-text-2);
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}
.dl-card-links {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  width: 100%;
  font-size: 0.75rem;
}
.dl-card-links a {
  color: var(--vp-c-text-2);
  text-decoration: underline;
  text-decoration-color: var(--vp-c-divider);
  text-underline-offset: 3px;
}
.dl-card-links a:hover { color: var(--dl-accent); }
.dl-soon-line {
  margin: 16px 0 0;
  color: var(--vp-c-text-2);
  font-size: 0.8125rem;
  line-height: 1.6;
}
.dl-soon-line a { color: var(--vp-c-text-2); text-decoration: underline; text-decoration-color: var(--vp-c-divider); text-underline-offset: 3px; }

/* ---------- Help + footer ---------- */
.dl-help {
  margin-top: 40px;
  border-top: 1px solid var(--dl-border);
  border-bottom: 1px solid var(--dl-border);
}
.dl-help summary {
  padding: 16px 0;
  color: var(--vp-c-text-1);
  font-size: 0.9375rem;
  font-weight: 600;
  cursor: pointer;
}
.dl-help dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 10px 24px;
  margin: 0 0 20px;
  font-size: 0.875rem;
  line-height: 1.6;
}
.dl-help dt { color: var(--vp-c-text-1); font-weight: 600; }
.dl-help dd { margin: 0; color: var(--vp-c-text-2); }
.dl-foot {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 20px;
  margin-top: 28px;
  color: var(--vp-c-text-2);
  font-size: 0.8125rem;
}
.dl-foot a { color: var(--vp-c-text-2); text-decoration: none; }
.dl-foot a:hover { color: var(--dl-accent); }
.dl-foot-release { font-variant-numeric: tabular-nums; }

@media (max-width: 860px) {
  .dl-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 560px) {
  .dl { padding: 40px 16px 64px; }
  .dl-hero-action { margin-top: 28px; }
  .download-recommendation, .dl-btn-lg { width: 100%; }
  .dl-btn-lg { padding: 0 16px; }
  .dl-section { margin-top: 44px; }
  .dl-grid { grid-template-columns: minmax(0, 1fr); }
  .dl-help dl { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .dl-help dd { margin-bottom: 10px; }
}
</style>
