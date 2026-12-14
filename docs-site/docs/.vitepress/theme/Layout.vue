<script setup lang="ts">
import DefaultTheme from 'vitepress/theme'
import HeroBackdrop from './components/HeroBackdrop.vue'
import HeroInteractiveDemo from './components/HeroInteractiveDemo.vue'
import { computed } from 'vue'
import { useData, type DefaultTheme as Theme } from 'vitepress'
import SelectionReporter from './SelectionReporter.vue'
import HomeFx from './components/HomeFx.vue'

const { Layout } = DefaultTheme
const { lang, page, frontmatter, theme } = useData<Theme.Config>()
const en = computed(() => lang.value.startsWith('en'))
const docGroup = computed(() => {
  const path = '/' + page.value.relativePath.replace(/\.md$/, '')
  const groups = theme.value.sidebar
  if (Array.isArray(groups)) return groups.find(group => group.items?.some(item => item.link === path))
})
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
