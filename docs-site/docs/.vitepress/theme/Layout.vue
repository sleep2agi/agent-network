<script setup lang="ts">
import DefaultTheme from 'vitepress/theme'
import HeroBackdrop from './components/HeroBackdrop.vue'
import HeroInteractiveDemo from './components/HeroInteractiveDemo.vue'
import { computed, watch } from 'vue'
import { onContentUpdated, useData, type DefaultTheme as Theme } from 'vitepress'
import SelectionReporter from './SelectionReporter.vue'
import HomeFx from './components/HomeFx.vue'

const { Layout } = DefaultTheme
const { lang, page, frontmatter, theme, hash } = useData<Theme.Config>()
const en = computed(() => lang.value.startsWith('en'))
const docGroup = computed(() => {
  const path = '/' + page.value.relativePath.replace(/\.md$/, '')
  const groups = theme.value.sidebar
  if (Array.isArray(groups)) return groups.find(group => group.items?.some(item => item.link === path))
})
// Keep all setup paths readable in the static HTML. Reveal a deep-linked step
// synchronously, before VitePress measures the target for hash navigation.
function showSetupPath() {
  if (frontmatter.value.pageClass !== 'first-agent') return
  const nav = document.querySelector<HTMLElement>('.first-agent .start-paths')
  if (!nav) return
  const target = document.getElementById(hash.value.slice(1))
  const selected = target?.closest<HTMLElement>('[data-setup]')?.dataset.setup
  const path = selected ?? (hash.value ? nav.dataset.active : null) ?? 'ai-driver'
  // The browser may already have scrolled to the fully expanded static page.
  // Realign once after folding the other route, without resetting later scrolls.
  if (!nav.dataset.active && target && nav.closest('.vp-doc')?.contains(target)) {
    requestAnimationFrame(() => {
      if (target.isConnected && location.hash === '#' + target.id) target.scrollIntoView()
    })
  }
  nav.dataset.active = path
  for (const link of nav.querySelectorAll('a')) {
    if (link.hash === '#' + path) link.setAttribute('aria-current', 'true')
    else link.removeAttribute('aria-current')
  }
}
onContentUpdated(showSetupPath)
watch(hash, showSetupPath, { flush: 'sync' })
// 下载页自己就是下载入口，底部再放一条「下载客户端」是重复的。
const onDownloadPage = () => /(^|\/)download\.md$/.test(page.value.relativePath)
</script>

<template>
  <Layout>
    <template #home-hero-before>
      <HeroBackdrop />
    </template>
    <template #home-hero-after>
      <HeroInteractiveDemo :lang="lang.startsWith('en') ? 'en' : 'zh'" />
    </template>
    <template #doc-before>
      <div v-if="docGroup" class="doc-context">
        <a :href="en ? '/en/guide/getting-started' : '/guide/getting-started'">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6Q7 3 2 5V19Q7 17 12 20Q17 17 22 19V5Q17 3 12 6V20"/></svg>
          {{ en ? 'Docs' : '文档' }}
        </a>
        <span aria-hidden="true">/</span>
        <span>{{ docGroup.text }}</span>
        <a class="doc-source" :href="'https://github.com/sleep2agi/agent-network/blob/main/docs-site/docs/' + page.relativePath" target="_blank" rel="noopener">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16"/></svg>
          Markdown <span aria-hidden="true">↗</span>
        </a>
      </div>
    </template>
    <template #layout-bottom>
      <p v-if="!onDownloadPage() && !frontmatter.agentHome" class="site-download-foot">
        <a :href="lang.startsWith('en') ? '/en/download' : '/download'">{{ lang.startsWith('en') ? 'Download the app' : '下载客户端' }}</a>
      </p>
      <SelectionReporter />
      <ClientOnly><HomeFx /></ClientOnly>
    </template>
  </Layout>
</template>
