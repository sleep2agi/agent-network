<script setup lang="ts">
import { computed, ref, watch } from 'vue'

type Installer = { name: string; bytes: number | null; digest?: string }
const props = defineProps<{ files: Installer[]; version: string; zh: boolean }>()
const t = (cn: string, en: string) => props.zh ? cn : en
const dialog = ref<HTMLDialogElement>()
const picker = ref<HTMLInputElement>()
const status = ref<'idle' | 'reading' | 'match' | 'mismatch' | 'error'>('idle')
const match = ref('')
let request = 0
function reset() {
  request++
  status.value = 'idle'
  match.value = ''
}
// A background refresh can replace the release while a file is being read.
const revision = computed(() => JSON.stringify([props.version, props.files.map(a => [a.name, a.bytes, a.digest])]))
watch(revision, reset, { flush: 'sync' })
defineExpose({ open() { reset(); dialog.value?.showModal() } })

async function verify() {
  const input = picker.value
  const file = input?.files?.[0]
  if (!input || !file) return
  input.value = ''
  reset()
  const id = request
  const candidates = props.files.filter(a => a.bytes === file.size
    && file.name.toLowerCase().endsWith(a.name.slice(-4).toLowerCase()))
  if (!candidates.length) { status.value = 'mismatch'; return }
  status.value = 'reading'
  try {
    const bytes = await file.arrayBuffer()
    if (id !== request) return
    const result = await crypto.subtle.digest('SHA-256', bytes)
    if (id !== request) return
    const hash = Array.from(new Uint8Array(result), x => x.toString(16).padStart(2, '0')).join('')
    match.value = candidates.find(a => a.digest === 'sha256:' + hash)?.name || ''
    status.value = match.value ? 'match' : 'mismatch'
  } catch {
    if (id === request) status.value = 'error'
  }
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="win-check-title" @close="reset">
    <div class="heading">
      <span>Windows · v{{ version }}</span>
      <button class="close" type="button" :aria-label="t('关闭', 'Close')" @click="dialog?.close()">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg>
      </button>
    </div>
    <h2 id="win-check-title">{{ t('核对安装包', 'Check your installer') }}</h2>
    <p>{{ t('选中刚下载的 EXE 或 MSI 文件。浏览器只在本机计算 SHA-256，不会上传文件。',
      'Choose the EXE or MSI you downloaded. Your browser computes SHA-256 locally. No file is uploaded.') }}</p>
    <input ref="picker" hidden type="file" accept=".exe,.msi" @change="verify" />
    <button type="button" class="choose" :disabled="status === 'reading'" @click="picker?.click()">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h6l2 3h8v12H4z" /></svg>
      {{ t('选择安装包', 'Choose installer') }}
    </button>
    <div role="status" :data-check="status">
      <template v-if="status === 'reading'">{{ t('正在核对文件…', 'Checking file…') }}</template>
      <template v-if="status === 'match'">{{ t('与发布文件一致', 'Matches the release') }} · {{ match }}</template>
      <template v-if="status === 'mismatch'">{{ t('文件与此版本不符。请勿安装，核对版本后重新下载。', 'File does not match this release. Do not install it. Check the version and download again.') }}</template>
      <template v-if="status === 'error'">{{ t('无法核对。请换用支持安全连接的浏览器，或手动比对下方摘要。', 'Could not check this file. Try a browser with a secure connection or compare the hashes below.') }}</template>
    </div>
    <details>
      <summary>{{ t('查看发布文件的 SHA-256', 'View published SHA-256 hashes') }}</summary>
      <div v-for="a in files" :key="a.name" class="checksum">
        <strong>{{ a.name }}</strong><code>{{ a.digest?.slice(7) }}</code>
      </div>
    </details>
    <p class="note">{{ t('核对结果只说明文件内容是否一致，无法确认发布者身份。若 Windows 发出警告，请暂停安装并联系管理员。',
      'A match confirms file contents only. It cannot verify the publisher. If Windows warns you, pause installation and contact your administrator.') }}</p>
  </dialog>
</template>

<style scoped>
dialog { width: min(448px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); margin: auto; padding: 20px 24px 24px; color: var(--vp-c-text-1); border: 1px solid var(--edge); background: var(--vp-c-bg); border-radius: 18px; box-shadow: var(--vp-shadow-5); overflow-wrap: anywhere; }
dialog::backdrop { background: rgb(8 15 32 / .52); }
.heading { display: flex; align-items: center; justify-content: space-between; color: var(--link); font-size: 14px; font-weight: 600; }
h2 { margin: 4px 0 10px; font-size: 23px; line-height: 1.3; font-weight: 650; }
p, [role=status] { font-size: 14px; line-height: 1.6; }
p { color: var(--muted); margin: 0; }
button { display: inline-flex; align-items: center; justify-content: center; border-radius: 10px; cursor: pointer; }
svg { width: 20px; height: 20px; stroke: currentColor; fill: none; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.close { width: 40px; height: 40px; margin-right: -8px; color: var(--muted); }
.close:hover { background: var(--surface); }
.choose { width: 100%; min-height: 44px; margin: 18px 0 10px; gap: 6px; color: var(--vp-button-brand-text); background: var(--vp-button-brand-bg); font-size: 15px; font-weight: 600; }
.choose:hover { background: var(--vp-button-brand-hover-bg); }
[role=status]:not([data-check=idle]) { padding: 10px 12px; background: var(--surface); border-radius: 8px; }
[data-check=match] { color: var(--vp-c-success-1); }
[data-check=mismatch], [data-check=error] { color: var(--vp-c-danger-1); }
summary { padding: 10px 0; cursor: pointer; color: var(--link); font-size: 14px; }
.checksum { margin: 0 0 10px; font-size: 13px; line-height: 1.6; }
code { display: block; user-select: all; color: var(--muted); }
.note { margin-top: 8px; padding-top: 14px; border-top: 1px solid var(--edge); font-size: 13px; }
</style>
