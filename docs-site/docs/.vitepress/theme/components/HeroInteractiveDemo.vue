<script setup lang="ts">
import InteractiveTourPage from './InteractiveTourPage.vue'
import type { TourLang } from './tour/tourData'

defineProps<{ lang?: TourLang }>()
</script>

<template>
  <InteractiveTourPage :key="lang" :lang="lang" embedded />
</template>
