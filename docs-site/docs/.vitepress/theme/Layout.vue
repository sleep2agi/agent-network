<script setup lang="ts">
import DefaultTheme from 'vitepress/theme'
import HeroBackdrop from './components/HeroBackdrop.vue'
import HeroInteractiveDemo from './components/HeroInteractiveDemo.vue'
import { useData } from 'vitepress'
import SelectionReporter from './SelectionReporter.vue'
import HomeFx from './components/HomeFx.vue'

const { Layout } = DefaultTheme
const { lang, page, frontmatter } = useData()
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
    <template #layout-bottom>
      <p v-if="!onDownloadPage() && !frontmatter.agentHome" class="site-download-foot">
        <a :href="lang.startsWith('en') ? '/en/download' : '/download'">{{ lang.startsWith('en') ? 'Download the app' : '下载客户端' }}</a>
      </p>
      <SelectionReporter />
      <ClientOnly><HomeFx /></ClientOnly>
    </template>
  </Layout>
</template>
