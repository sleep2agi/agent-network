<script setup lang="ts">
defineProps<{ step: number }>()

// Each outlet meets the centre of its button. The five columns on narrow
// screens share a bus, so draw the selected route on top of all idle lines.
const routes = [
  'M300 174 421 53Q438 36 460 36H475',
  'M313 185 424 119Q442 108 457 108H475',
  'M289 180H475',
  'M319 177 424 241Q442 252 457 252H475',
  'M298 170 427 312Q438 324 456 324H475',
]
const mobileRoutes = routes.map((_, i) => {
  const x = 36 + 72 * i
  return i === routes.length - 1
    ? 'M315 74V147Q315 154 320 158T324 170V182'
    : `M315 74V148Q315 159 304 159H${x + 11}Q${x} 159 ${x} 170V182`
})
</script>

<template>
  <!-- Both layouts and the hosting diagram reference the same device artwork. -->
  <svg class="routing" aria-hidden="true" fill="none" width="100%" height="100%">
    <defs>
      <pattern id="anet-hatch" patternUnits="userSpaceOnUse" width="5" height="5">
        <path d="M-1 1 1-1M0 5 5 0M4 6 6 4" stroke="var(--ink)" stroke-width="1" opacity=".42"/>
      </pattern>
      <g id="anet-stack" stroke="var(--ink)" stroke-linejoin="round" stroke-linecap="round" stroke-width="1.65">
        <path d="m-89 30 91-47 102 52-90 47z" fill="url(#anet-hatch)" stroke="none"/>
        <path d="M-87 0h174v22q0 5-6 8L7 69q-7 3-14 0L-81 30q-6-3-6-8Z" fill="var(--paper)"/>
        <path d="M0 52 87 7v15q0 5-6 8L7 69l-7 1z" fill="var(--mat)"/>
        <path d="M-81-6-7-45q7-3 14 0L81-6q12 6 0 12L7 45q-7 3-14 0L-81 6q-12-6 0-12Z" fill="var(--ink)" transform="translate(0 8)"/>
        <path d="M-87-26H87V-3q0 5-6 8L7 44q-7 3-14 0L-81 5q-6-3-6-8Z" fill="var(--paper)"/>
        <path d="M0 24 87-22v19q0 5-6 8L7 44l-7 1z" fill="var(--mat)"/>
        <path d="M-81-31-7-70q7-3 14 0L81-31q12 6 0 12L7 20q-7 3-14 0L-81-19q-12-6 0-12Z" fill="var(--plate)"/>
        <path d="M-75-29-6-65q6-3 12 0L75-29q7 4 0 8L6 15q-6 3-12 0L-75-21q-7-4 0-8Z" stroke="var(--paper)" stroke-width="1" opacity=".55" fill="none"/>
        <g transform="matrix(.79 .055 -.18 .52 -27.5 -49)" stroke="white" stroke-width="9.5" fill="none">
          <path d="M9 72 28 9 47 72V9L79 72V9"/>
          <path d="M9 72h.1M79 9h.1" stroke-width="14"/>
        </g>
        <path d="m-75-5 13 7m-13 19 13 7" stroke="var(--blue)" stroke-width="4"/>
        <g stroke-width="2.6">
          <path d="m-30 17 1.5 7m4-5 1.5 7m4-4 1.5 7m4-4 1.5 7m-18 10 1.5 7m4-4 1.5 7m4-4 1.5 7m4-4 1.5 7"/>
          <path d="M12 30 74-3M12 55l62-33" stroke-width="3"/>
        </g>
      </g>
      <g id="anet-terminal" stroke="var(--ink)" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" fill="var(--paper)">
        <path d="m18 142 108-54 79 39-110 54-74-19Z" fill="url(#anet-hatch)" stroke="none"/>
        <path d="M19 56Q18 50 23 47L115 1q6-3 10 3l8 89-104 50Z" fill="var(--mat)"/>
        <g transform="matrix(1 -.5 .102 1 22 52)">
          <rect width="103" height="92" rx="5"/>
          <rect x="5" y="7" width="93" height="79" rx="1.5" fill="var(--paper)"/>
          <path d="M51 3.5h1" stroke-width="2.2"/>
          <path d="M6 19H97M28 19V85" fill="none" stroke-width="1"/>
          <path d="M11 13h.1m5 0h.1m5 0h.1" stroke-width="2.4"/>
          <path d="M11 26h11M11 40h10m-10 7h7m-7 7h10m-10 7h5" stroke-width="1.3"/>
          <path d="M11 33h11" stroke="var(--blue)" stroke-width="3.6"/>
          <path d="M54 27H89V42H54Z" fill="var(--plate)" stroke="none"/>
          <path d="M59 32h22m-22 5h14" stroke="#fff"/>
          <path d="M36 52h43m-43 6h30m-30 6h36" fill="none" stroke-width="1.5"/>
          <rect x="35" y="71" width="55" height="9" rx="2" stroke-width="1.2"/>
          <path d="M83 75h3" stroke="var(--blue)" stroke-width="2.5"/>
        </g>
        <path d="m30 142 104-52 59 29v6q0 3-5 5l-93 46q-6 3-12 0l-53-27Z" fill="var(--mat)"/>
        <path d="m30 142 104-52 59 29-99 50q-5 2-10 0Z"/>
        <path d="m40 142 93-46 31 15-92 47Z" stroke-width="1.1" fill="var(--mat)"/>
        <path d="m48 146 92-47m-84 51 92-47m-85 51 93-47" stroke-width="1.15"/>
        <path d="m53 136 31 16m-20-22 31 17m-20-22 31 16m-20-22 31 17m-20-22 31 16m-20-21 31 16m-20-22 31 16" stroke-width="1"/>
        <path d="m98 150 34-17 11 5-34 17Z" stroke-width="1.1"/>
        <path d="m125 154 29-15" stroke-width="3.2"/>
        <g transform="matrix(1 -.5 .09 1 4 114)">
          <rect width="44" height="78" rx="6" fill="var(--ink)" transform="translate(4 3)"/>
          <rect width="44" height="78" rx="6"/>
          <rect x="4" y="5" width="36" height="66" rx="3" fill="var(--plate)" stroke-width="1.2"/>
          <path d="M16 6h12" stroke-width="4"/>
          <path d="M13 29h18q2 0 2 2v12q0 2-2 2h-9l-6 5v-5h-3q-2 0-2-2V31q0-2 2-2" fill="#fff" stroke="none"/>
          <path d="M17 37h.1m5 0h.1m5 0h.1" stroke="var(--plate)" stroke-width="2.7"/>
          <path d="M16 66h12" stroke="white" stroke-width="1.5"/>
        </g>
      </g>
    </defs>
    <svg class="wide" viewBox="0 0 670 360">
      <g class="wire">
        <path v-for="d in routes" :key="d" :d="d"/>
        <path v-for="(d, i) in routes" :key="'active-'+i" :d="d" class="trace" :class="{ lit: step === i }" pathLength="1"/>
      </g>
      <path d="M145 187H240m-51-4 5 4-5 4" class="request"/>
      <use href="#anet-terminal" transform="translate(0 86) scale(.87)"/>
      <use href="#anet-stack" transform="translate(292 172)"/>
      <path d="M2 34h12M8 28v12m372-6h12m-6-6v12M2 324h12m-6-6v12m372-6h12m-6-6v12" stroke="var(--rail)" stroke-width="1.25"/>
    </svg>
    <svg class="compact" viewBox="0 0 360 266">
      <path d="M130 79H225m-55-3 4 3-4 3" class="request"/>
      <g class="wire">
        <path v-for="d in mobileRoutes" :key="d" :d="d"/>
        <path v-for="(d, i) in mobileRoutes" :key="'active-'+i" :d="d" class="trace" :class="{ lit: step === i }" pathLength="1"/>
      </g>
      <use href="#anet-terminal" transform="translate(20 1) scale(.65)"/>
      <use href="#anet-stack" transform="translate(262 64) scale(.74)"/>
    </svg>
  </svg>
</template>

<style scoped>
.routing { position: absolute; inset: 0; pointer-events: none; stroke-linejoin: round; stroke-linecap: round; }
.wire { stroke: var(--rail); stroke-width: 1.5; }
.trace, .request { stroke: var(--blue); stroke-width: 2.5; }
.trace { stroke-dasharray: 1; stroke-dashoffset: 1; opacity: 0; }
.trace.lit { stroke-dashoffset: 0; opacity: 1; }
.compact { display: none; }
@media (max-width: 620px) {
  .wide { display: none; }
  .compact { display: block; }
  .wire { stroke-width: 1.25; }
  .trace, .request { stroke-width: 2; }
}
@media (prefers-reduced-motion: no-preference) {
  .trace.lit { transition: stroke-dashoffset .32s ease-out; }
}
</style>
