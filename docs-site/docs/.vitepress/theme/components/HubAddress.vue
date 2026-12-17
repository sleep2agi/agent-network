<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useData } from 'vitepress'

const { lang } = useData()
const t = (zh: string, en: string) => lang.value.startsWith('en') ? en : zh
const emulator = ref(false)
const ip = ref('')
const port = ref('9200')
const output = ref<HTMLInputElement>()
const feedback = ref('')
const host = computed(() => emulator.value ? '10.0.2.2' : ip.value.trim())
const invalidPort = computed(() => !/^\d{1,5}$/.test(port.value) || +port.value < 1 || +port.value > 65535)
const issue = computed(() => {
  if (invalidPort.value) {
    return t('端口应在 1 到 65535 之间。', 'Use a port from 1 to 65535.')
  }
  const h = host.value
  if (!h) return ''
  if (/^(?:127\.|localhost\b|0\.0\.0\.0$)/i.test(h)) {
    return t('这个地址无法从手机连接电脑。请使用电脑在 Wi-Fi 下的 IPv4 地址。', 'This cannot reach your computer from a phone. Enter the computer’s Wi-Fi IPv4 address.')
  }
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(h) || h.split('.').some(n => Number(n) > 255)) {
    return t('只填 IP，例如 192.168.1.20。已有完整的 Hub 网址可以直接在客户端登录。', 'Enter an IP only, such as 192.168.1.20. If you have a full Hub URL, use it directly in the app.')
  }
  if (!/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(h)) {
    return t('此处仅拼接受信内网的地址。公网连接建议用管理员提供的 HTTPS 网址。', 'This helper is for private networks. For internet access, use the HTTPS URL from your admin.')
  }
  return ''
})
const address = computed(() => host.value && !issue.value ? 'http://' + host.value + ':' + Number(port.value) : '')
watch([host, port, emulator], () => { feedback.value = '' })
async function copy() {
  const value = address.value
  if (!value) return
  try {
    await navigator.clipboard.writeText(value)
    if (address.value === value) feedback.value = t('已复制', 'Copied')
  } catch {
    if (address.value !== value) return
    output.value?.select()
    feedback.value = t('请手动复制', 'Copy manually')
  }
}
</script>

<template>
  <div class="address-tool" data-hub-helper>
    <div class="address-tabs" role="group" :aria-label="t('连接设备', 'Connecting device')">
      <button type="button" :aria-pressed="!emulator" @click="emulator = false">{{ t('手机 · 同一 Wi-Fi', 'Phone on Wi-Fi') }}</button>
      <button type="button" :aria-pressed="emulator" @click="emulator = true">{{ t('安卓模拟器', 'Android Emulator') }}</button>
    </div>
    <div class="address-fields">
      <label>{{ t('电脑的局域网 IP', 'Computer LAN IP') }}
        <input v-if="!emulator" v-model="ip" name="lan-ip" autocapitalize="none" autocomplete="off" :spellcheck="false" maxlength="64"
          placeholder="192.168.1.20" :aria-invalid="!invalidPort && !!issue" :aria-describedby="!invalidPort && issue ? 'hub-issue' : undefined" />
        <input v-else :value="host" readonly aria-readonly="true" />
      </label>
      <label>{{ t('Hub 端口', 'Hub port') }}
        <input v-model="port" name="hub-port" inputmode="numeric" maxlength="5" autocomplete="off"
          :aria-invalid="invalidPort" :aria-describedby="invalidPort ? 'hub-issue' : undefined" />
      </label>
    </div>
    <div v-if="address" class="copy-row">
      <input ref="output" readonly :aria-label="t('可复制的 Hub 地址', 'Hub URL to copy')" :value="address" @focus="output?.select()" />
      <button type="button" @click="copy" aria-live="polite">{{ feedback || t('复制地址', 'Copy URL') }}</button>
    </div>
    <span v-else-if="issue" id="hub-issue" class="error" role="alert">{{ issue }}</span>
    <span v-else>{{ t('在电脑的网络设置中找到 IPv4 地址。示例 IP 需要换成自己的。', 'Find IPv4 in your computer’s network settings. Replace the example with your own address.') }}</span>
    <span>{{ emulator
      ? t('Android Studio 模拟器通过 10.0.2.2 访问宿主机的本机服务。', 'Android Studio’s emulator reaches the host loopback through 10.0.2.2.')
      : t('手机要能访问这台电脑上的 Hub。桌面内置 Hub 默认仅限本机。', 'The phone must be able to reach this Hub. The built-in desktop Hub listens on loopback by default.') }}</span>
    <small>{{ t('只在当前页面拼接地址，不保存、不探测网络。HTTP 未加密。', 'Assembled locally. No storage or network check. HTTP is unencrypted.') }}</small>
  </div>
</template>

<style scoped>
.address-tool { display: grid; gap: 12px; min-width: 0; margin: 15px 0 22px; padding: 18px; border-radius: 16px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-alt); color: var(--vp-c-text-2); font-size: 14px; line-height: 1.6; }
.address-tool > * { min-width: 0; }
.address-tabs { display: flex; flex-wrap: wrap; gap: 3px; padding: 3px; background: var(--vp-c-default-soft); border-radius: 11px; }
.address-tool button { min-height: 42px; border-radius: 9px; padding: 6px 10px; font: inherit; font-weight: 600; }
.address-tabs button { flex: 1 1 auto; }
.address-tabs button[aria-pressed=true] { background: var(--vp-c-bg); color: var(--vp-c-brand-1); box-shadow: 0 1px 3px #121f3214; }
.address-fields { display: grid; grid-template-columns: minmax(0, 1fr) minmax(82px, 27%); gap: 12px; }
.address-fields label { display: grid; gap: 5px; min-width: 0; font-weight: 550; }
.address-tool input { display: block; width: 100%; min-width: 0; min-height: 44px; padding: 10px; font: 500 16px/1.4 var(--vp-font-family-base); font-variant-numeric: tabular-nums; border-radius: 9px; background: var(--vp-c-bg); border: 1px solid var(--vp-c-divider); color: var(--vp-c-text-1); }
.address-tool :is(button,input):focus-visible { outline: 2px solid var(--vp-c-brand-1); outline-offset: 2px; }
.copy-row { display: flex; flex-wrap: wrap; gap: 8px; }
.copy-row input { flex: 1 1 252px; }
.copy-row button { flex: 1 1 auto; color: var(--vp-button-brand-text); background: var(--vp-button-brand-bg); }
.copy-row button:hover { background: var(--vp-button-brand-hover-bg); }
.address-tool .error { color: var(--vp-c-danger-1); }
.address-tool small { font-size: 13px; }
@media (max-width: 540px) {
  .address-tool { padding: 12px; margin-left: -36px; }
  .address-fields { gap: 8px; }
}
</style>
