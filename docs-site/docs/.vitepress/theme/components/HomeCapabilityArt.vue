<script setup lang="ts">
import { useId } from 'vue'

defineProps<{ kind: 'secrets' | 'skills' | 'rules' | 'plans' }>()
const id = useId()
const enamel = `url(#${id}-enamel)`
const glass = `url(#${id}-glass)`
</script>

<template>
  <svg viewBox="0 0 80 64" fill="none" stroke-linejoin="round" stroke-linecap="round"
    aria-hidden="true" focusable="false">
    <defs>
      <linearGradient :id="id + '-enamel'" x1="0" y1="0" x2=".75" y2="1">
        <stop stop-color="var(--light)" />
        <stop offset=".52" stop-color="var(--tone)" />
        <stop offset="1" stop-color="var(--shade)" />
      </linearGradient>
      <linearGradient :id="id + '-glass'" x1="0" y1="0" x2=".8" y2="1">
        <stop stop-color="white"/><stop offset="1" stop-color="var(--light)"/>
      </linearGradient>
    </defs>
    <g v-if="kind === 'secrets'" transform="rotate(-10 40 32)">
      <!-- Shield, with the key laid across its lower edge. -->
      <path d="M11 13 34 5l23 8v14q0 18-23 29Q11 45 11 27Z" fill="var(--shade)"/>
      <path d="M14 12 37 4l23 8v14q0 18-23 29Q14 44 14 26Z" :fill="enamel" stroke="var(--light)"/>
      <path d="M37 10 55 16v10q0 14-18 23Q19 40 19 26V16Z" stroke="white" stroke-opacity=".52" stroke-width="1.5"/>
      <path d="M37 10 19 16v10q0 14 18 23Z" fill="white" opacity=".16"/>
      <g transform="rotate(-26 52 39)">
        <path d="M43 33a12 12 0 1 1 0 10H29l-4-5 4-5h4v-4h5v4Z" transform="translate(-1 2)" fill="var(--shade)"/>
        <path d="M43 33a12 12 0 1 1 0 10H29l-4-5 4-5h4v-4h5v4Z" :fill="glass" stroke="white" stroke-width="1.5"/>
        <circle cx="56" cy="38" r="3.6" fill="var(--shade)"/>
      </g>
    </g>
    <g v-else-if="kind === 'skills'">
      <!-- Stack of reusable code layers. -->
      <path d="m12 41 26-12q2-1 4 0l26 12q5 3 0 6L42 59q-2 1-4 0L12 47q-5-3 0-6Z" :fill="enamel"/>
      <path d="m12 31 26-12q2-1 4 0l26 12q5 3 0 6L42 49q-2 1-4 0L12 37q-5-3 0-6Z" :fill="glass" stroke="var(--light)"/>
      <path d="M10 20v5q0 2 3 4l24 11q3 1 6 0l24-11q3-2 3-4v-5" fill="var(--shade)"/>
      <path d="M12 17 38 5q2-1 4 0l26 12q5 3 0 6L42 35q-2 1-4 0L12 23q-5-3 0-6Z" :fill="enamel" stroke="var(--light)"/>
      <path d="m32 16-7 4 7 4m16-8 7 4-7 4m-5-10-6 12" stroke="white" stroke-width="3"/>
    </g>
    <g v-else-if="kind === 'rules'">
      <rect x="13" y="10" width="37" height="47" rx="6" transform="rotate(-13 32 34)" fill="var(--shade)"/>
      <rect x="21" y="6" width="38" height="48" rx="6" :fill="glass" stroke="var(--light)"/>
      <path d="M30 17h19m-19 8h19m-19 8h9" stroke="var(--shade)" stroke-width="3"/>
      <circle cx="54" cy="42" r="15" :fill="enamel" stroke="var(--light)" stroke-width="1.6"/>
      <path d="m47 42 5 5 9-10" stroke="white" stroke-width="3.6"/>
    </g>
    <g v-else>
      <!-- A meter and its remaining charge. -->
      <circle cx="39" cy="33" r="24" :fill="enamel"/>
      <path d="M18 37a21 21 0 1 1 42 0" stroke="white" stroke-opacity=".38" stroke-width="3"/>
      <path d="M18 37a21 21 0 0 1 32-22" stroke="white" stroke-width="3"/>
      <path d="m42 20-14 17h10l-3 11 15-18H39Z" fill="white" stroke="white" stroke-width="2"/>
      <path d="M63 23c12-1 11 5 3 11-12 10-36 19-51 19-10 0-10-5 0-12" stroke="var(--shade)" stroke-width="3.5"/>
      <path d="M64 22c12-1 10 5 2 11-12 10-36 19-51 19-10 0-10-5 0-12" :stroke="glass" stroke-width="2.3"/>
      <circle cx="61" cy="38" r="4" fill="var(--light)" stroke="white"/>
    </g>
  </svg>
</template>
