<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import claude from '../../marks/claudecode-color.svg?inline'
import codex from '../../marks/codex-color.svg?inline'
import opencode from '../../marks/opencode-light.svg?inline'
import opencodeDark from '../../marks/opencode-dark.svg?inline'
import agy from '../../marks/antigravity-color.svg?inline'
import { HOSTS, TOOLS, type Runtime } from './tourData'
import type { Tour } from './useTour'

const { tour } = defineProps<{ tour: Tour }>()
const { form, t } = tour
const logos = { claude, codex, opencode, agy }
const details: Record<Runtime, string> = {
  codex: t('使用这台电脑上的 ChatGPT 登录', 'Uses the ChatGPT sign-in on this computer'),
  claude: t('复用本机 Claude 登录', 'Uses the existing Claude sign-in'),
  opencode: t('OpenCode V1 · 可用免费预设', 'OpenCode V1 · Free presets available'),
  agy: t('Google 账号登录（ACP）', 'Google sign-in (ACP)'),
}
const steps = {
  name: t('名字', 'Name'), runtime: t('选择 AI', 'Choose AI'),
  model: t('模型', 'Model'), confirm: t('确认', 'Confirm'),
}
const descriptions = {
  name: t('节点的名字，也是它在网络里的别名。', 'Your node’s name is also its alias on the network.'),
  runtime: t('选这个节点用哪种 AI。', 'Choose the AI tool for this node.'),
  model: t('这个 runtime 使用的模型。', 'Choose the model for this runtime.'),
  confirm: t('核对一下，确认无误后创建。', 'Review the settings before creating your node.'),
}
const quick = computed(() => tour.createStep === 'quick')
const stepIndex = computed(() => tour.wizard.findIndex(step => step === tour.createStep))
const step = computed(() => tour.wizard[stepIndex.value])
const title = computed(() => tour.createStep === 'server' ? t('选服务器', 'Select server')
  : quick.value && form.host === 'mac' ? t('在本机新建节点', 'Create a node on this computer') : t('新建节点', 'New node'))
const showHosts = ref(false)
const setup = ref<HTMLDialogElement>()
const hasPreset = computed(() => tour.host.tools.some(id => id === 'opencode'))
const logins = computed(() => tour.host.tools.filter(id => id !== 'opencode'))
const setupLabel = computed(() => hasPreset.value ? t('免配置预设与登录指引', 'Presets and sign-in')
  : t('登录指引', 'Setup') + ' · ' + logins.value.length + '/' + logins.value.length + t(' 就绪', ' ready'))
function chooseReadyTool(runtime: Runtime) {
  tour.selectTool(runtime)
  setup.value?.close()
}
const name = ref<HTMLInputElement>()
const pane = ref<HTMLElement>()
watch(() => tour.createStep, step => {
  showHosts.value = false
  if (pane.value) pane.value.scrollTop = 0
  if (step === 'name') name.value?.focus({ preventScroll: true })
  else pane.value?.focus({ preventScroll: true })
}, { immediate: true, flush: 'post' })
function submit() {
  if (tour.createStep !== 'server') tour.nextCreate()
}
function moveSelection(event: KeyboardEvent) {
  const delta = ['ArrowUp', 'ArrowLeft'].includes(event.key) ? -1
    : ['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : 0
  if (!delta) return
  event.preventDefault()
  const radios = (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="radio"]')
  const current = [...radios].findIndex(el => el.getAttribute('aria-checked') === 'true')
  const next = radios[(current + delta + radios.length) % radios.length]
  next.focus()
  next.click()
}
</script>

<template>
  <section ref="pane" class="create-pane" :class="{ 'on-phone': tour.mobile }" tabindex="-1" :aria-label="title" @keydown.esc.prevent="tour.backCreate()">
    <form class="create-form" @submit.prevent="submit">
      <header :class="{ phone: tour.mobile }">
        <button v-if="tour.mobile && (tour.createStep === 'server' || step)" type="button" class="back"
          :aria-label="t('返回', 'Back')" @click="tour.backCreate()">‹</button>
        <h3>{{ title }}</h3>
        <button v-if="quick" type="button" class="back" :aria-label="t('关闭', 'Close')" @click="tour.backCreate()">×</button>
      </header>

      <div v-if="tour.createStep === 'creating' || tour.createStep === 'done'" class="result" role="status">
        <template v-if="tour.createStep === 'creating'">
          <i class="pending" /> {{ t('正在启动并连接', 'Starting and connecting to') }} {{ form.name.trim() }}…
        </template>
        <template v-else>
          <strong>✓ {{ form.name.trim() }} {{ t('已上线', 'is online') }}</strong>
          <button type="button" class="primary" data-tour-target="finish-create" @click="tour.nextCreate()">{{ t('完成', 'Done') }}</button>
        </template>
      </div>

      <template v-else>
        <div v-if="quick" class="location">
          <span>{{ t('运行位置', 'Run on') }}</span>
          <b>{{ form.host === 'mac' ? t('这台电脑（本机）', 'This computer') : tour.host.name }} · {{ tour.host.os }}</b>
          <button type="button" data-tour-target="switch-host" :aria-expanded="showHosts" @click="showHosts = !showHosts">
            {{ showHosts ? t('收起', 'Hide') : t('切换', 'Switch') }}
          </button>
        </div>
        <div v-if="tour.createStep === 'server' || (quick && showHosts)" class="choices">
          <button v-for="(host, i) in HOSTS" :key="host.id" type="button"
            :data-tour-target="i === 0 ? 'pick-server' : 'other-server'" :data-host="host.id"
            @click="tour.selectHost(host.id); showHosts = false">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v13H3zM8 21h8m-4-4v4" /></svg>
            <span><b>{{ host.name }} · {{ host.os }}</b><small>{{ host.tools.map(r => TOOLS[r].name).join(' · ') }}</small></span>
            <small class="ready">{{ t('在线', 'Online') }} ›</small>
          </button>
        </div>

        <template v-if="tour.createStep !== 'server'">
          <template v-if="step">
            <p class="host-note"><b>{{ tour.host.name }}</b> {{ tour.host.os }} <i /></p>
            <ol class="steps">
              <li v-for="(key, i) in tour.wizard" :key="key" :aria-current="i === stepIndex ? 'step' : undefined" :class="{ done: i < stepIndex }">
                <span>{{ i < stepIndex ? '✓' : i + 1 }}</span>{{ steps[key] }}
              </li>
            </ol>
            <div class="step-title"><strong>{{ steps[step] }}</strong><small>{{ descriptions[step] }}</small></div>
          </template>
          <section v-if="quick || tour.createStep === 'runtime'">
            <div class="runtime-head">
              <h4>{{ quick ? steps.runtime : t('可选 AI', 'Available') + ' · ' + tour.host.tools.length }}</h4>
              <button type="button" class="setup-link" aria-haspopup="dialog" data-tour-target="runtime-guide"
                @click="setup?.showModal()">{{ setupLabel }}</button>
            </div>
            <dialog ref="setup" class="setup" :aria-label="setupLabel" @keydown.esc.stop @click.self="setup?.close()">
              <div>
                <header>
                  <h3>{{ t('这台电脑上的 AI', 'AI on this computer') }}</h3>
                  <button type="button" class="back" autofocus :aria-label="t('关闭', 'Close')" @click="setup?.close()">×</button>
                </header>
                <p class="host-note">{{ tour.host.name }} · {{ tour.host.os }}</p>
                <button v-if="hasPreset" class="preset" type="button" data-tour-target="preset-ready"
                  :disabled="form.runtime === 'opencode'" @click="chooseReadyTool('opencode')">
                  {{ form.runtime === 'opencode' ? t('已选 OpenCode · 可用免费预设', 'OpenCode selected · Free presets available')
                    : t('使用 OpenCode 免费预设 · 无需密钥', 'Use a free OpenCode preset · No key needed') }}
                </button>
                <div class="choices">
                  <button v-for="id in logins" :key="id" type="button" @click="chooseReadyTool(id)">
                    <img :src="logos[id]" alt="" />
                    <span><b>{{ TOOLS[id].name }}</b><small>{{ details[id] }}</small></span>
                    <small class="ready">{{ t('已就绪', 'Ready') }} ›</small>
                  </button>
                </div>
                <small>{{ t('本演示已模拟完成工具安装与登录。', 'Setup and sign-in are simulated for this computer.') }}</small>
              </div>
            </dialog>
            <div class="choices" role="radiogroup" :aria-label="steps.runtime" @keydown="moveSelection">
              <button v-for="id in tour.host.tools" :key="id" type="button" :data-runtime="id"
                role="radio" :aria-checked="form.runtime === id" :tabindex="form.runtime === id ? 0 : -1" @click="tour.selectTool(id)">
                <img v-if="id === 'opencode'" class="dark-only" :src="opencodeDark" alt="" />
                <img :class="{ 'light-only': id === 'opencode' }" :src="logos[id]" alt="" />
                <span>
                  <b>{{ TOOLS[id].name }}{{ id === 'codex' ? t('（推荐）', ' (recommended)') : '' }}</b>
                  <small v-if="!quick && id === form.runtime">{{ details[id] }}</small>
                </span>
                <span class="check" aria-hidden="true">{{ form.runtime === id ? '✓' : '' }}</span>
              </button>
            </div>
          </section>
          <section v-if="quick || tour.createStep === 'name'">
            <label>
              {{ quick ? t('节点名称', 'Node name') : t('节点名字', 'Node name') }}
              <input ref="name" v-model="form.name" data-tour-target="node-name" autocomplete="off" autocapitalize="off"
                :aria-invalid="!!tour.error && form.touched" :placeholder="t('例如 my-agent-1', 'e.g. my-agent-1')"
                @input="form.edited = true" @blur="form.touched = true"
                @keydown.enter="e => { if (e.isComposing || e.keyCode === 229) e.preventDefault() }" />
            </label>
            <small v-if="tour.error && form.touched" role="alert">{{ tour.error }}</small>
            <small v-else-if="!quick">{{ t('可以用中文、字母、数字、_ 和 -，不能以 - 开头，最多 64 个字符', 'Use up to 64 letters, numbers, underscores or hyphens. Do not start with a hyphen.') }}</small>
          </section>

          <section v-if="form.runtime === 'codex' && (quick || tour.createStep === 'runtime')">
            <template v-if="quick">
              <h4>{{ t('执行权限', 'Execution permissions') }}</h4>
              <div class="permissions">
                <button type="button" :aria-pressed="!form.autoExecute" @click="form.autoExecute = false">{{ t('安全模式（默认）', 'Safe (default)') }}</button>
                <button type="button" :aria-pressed="form.autoExecute" @click="form.autoExecute = true">{{ t('自动执行（完全访问）', 'Auto-execute (full access)') }}</button>
              </div>
            </template>
            <label v-else class="toggle">
              <input type="checkbox" v-model="form.autoExecute" />
              {{ t('自动执行（不弹确认）', 'Auto-execute without confirmation') }}
            </label>
            <small>{{ form.autoExecute
              ? t('真机上可自动读写文件、执行命令。只用于可信目录。', 'On a real host this allows file changes and commands. Use only in trusted folders.')
              : t('按受限权限运行，适合首次验证与常规对话。', 'Runs with limited permissions for first checks and everyday chats.') }}</small>
          </section>

          <component :is="quick ? 'details' : 'section'" v-if="quick || tour.createStep === 'model'">
            <summary v-if="quick">{{ t('更多选项', 'More options') }}</summary>
            <label v-if="tour.models.length">
              {{ t('模型', 'Model') }}
              <select v-model="form.model" data-tour-target="choose-model">
                <option v-for="model in tour.models" :key="model">{{ model }}</option>
              </select>
            </label>
            <label v-if="quick">
              {{ t('工作目录', 'Working directory') }}
              <select v-model="form.folder" data-tour-target="workdir">
                <option value="">{{ t('自动', 'Automatic') }}</option>
                <option value="~/projects/demo">{{ t('示例项目', 'Sample project') }} · ~/projects/demo</option>
              </select>
            </label>
          </component>
          <dl v-if="tour.createStep === 'confirm'">
            <dt>{{ t('服务器', 'Server') }}</dt><dd>{{ tour.host.name }} ({{ tour.host.os }})</dd>
            <dt>{{ steps.name }}</dt>
            <dd>{{ form.name.trim() }}
              <button type="button" class="edit" data-tour-target="edit-name" :aria-label="t('修改节点名字', 'Edit node name')" @click="tour.createStep = 'name'">{{ t('修改', 'Edit') }}</button>
            </dd>
            <dt>Runtime</dt><dd>{{ TOOLS[form.runtime].name }}</dd>
            <template v-if="form.runtime === 'opencode'"><dt>{{ t('代际 / 模式', 'Mode') }}</dt><dd>OpenCode V1</dd></template>
            <dt>{{ t('模型', 'Model') }}</dt><dd>{{ form.model || t('跟随宿主登录', 'Use host sign-in') }}</dd>
            <template v-if="form.runtime === 'codex'">
              <dt>{{ t('自动执行', 'Auto-execute') }}</dt><dd>{{ form.autoExecute ? t('开启', 'On') : t('关闭', 'Off') }}</dd>
            </template>
          </dl>
          <footer>
            <button v-if="!quick" type="button" @click="tour.backCreate()">
              {{ tour.createStep === 'name' ? t('返回服务器', 'Back to servers') : t('上一步', 'Back') }}
            </button>
            <button v-if="quick || tour.createStep === 'confirm'" type="submit" :disabled="!!tour.error"
              class="primary" data-tour-target="confirm-create">{{ t('创建节点', 'Create node') }}</button>
            <button v-else type="submit" class="primary" :disabled="!!tour.error" data-tour-target="next-create">{{ t('下一步', 'Next') }}</button>
          </footer>
        </template>
      </template>
    </form>
  </section>
</template>

<style scoped>
.create-pane { flex: 1; min-width: 0; overflow: auto; padding: 10px clamp(12px, 3%, 30px) 18px; outline: none; scroll-padding-block: 16px; }
.create-form { max-width: 520px; margin: auto; display: grid; grid-template-columns: minmax(0,1fr); gap: 10px; font-size: 14px; overflow-wrap: anywhere; }
h3, h4, p, ol, dl, dd { margin: 0; }
h3 { font-size: 19px; font-weight: 650; }
h4, label, summary { display: block; font-size: 13px; font-weight: 550; color: var(--an-muted); }
.runtime-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.setup-link { font-size: 13px; color: var(--an-brand); font-weight: 600; }
.setup { width: min(440px, 100% - 32px); max-height: calc(100dvh - 32px); margin: auto; padding: 0; color: var(--an-ink); background: var(--an-panel); border: 1px solid var(--an-border); border-radius: 16px; }
.setup::backdrop { background: rgb(12 9 7 / 54%); }
.setup > div { display: grid; gap: 12px; padding: 16px; }
.preset { border-radius: 12px; background: var(--an-tonal); color: var(--an-brand); padding: 8px 12px; text-align: left; font-weight: 600; }
header, .location, .choices button, .toggle, .steps, footer { display: flex; align-items: center; gap: 10px; }
header { justify-content: space-between; min-height: 44px; }
.back { color: var(--an-muted); width: 44px; font-size: 24px; }
.location span, small, .host-note { color: var(--an-muted); font-size: 12px; }
.location button { color: var(--an-brand); margin-left: auto; }
b { font-weight: 600; }
button { min-height: 44px; }
.choices, dl { border: 1px solid var(--an-border); background: var(--an-surface); border-radius: 12px; }
.choices button { padding: 9px 13px; text-align: left; width: 100%; }
.choices button + button { border-top: 1px solid var(--an-border); }
.choices button:hover, .choices [aria-checked=true] { background: var(--an-tonal); }
.choices button:first-child { border-radius: 11px 11px 0 0; }
.choices button:last-child { border-radius: 0 0 11px 11px; }
.choices img, svg { width: 22px; height: 22px; flex: none; }
svg { stroke: currentColor; fill: none; stroke-width: 1.6; }
.dark-only, .dark .light-only { display: none; }
.dark .dark-only { display: block; }
small { display: block; margin-top: 4px; line-height: 1.45; }
.check, .ready { flex: none; margin: 0 0 0 auto; color: var(--an-green); }
.check { font-size: 18px; font-weight: bold; color: var(--an-brand); }
[role="alert"] { color: #bb2820; }
.dark [role="alert"] { color: #ffa6a1; }
select, input:not([type="checkbox"]) { width: 100%; min-width: 0; display: block; padding: 9px 12px; margin-top: 6px; font: inherit; font-size: 15px; min-height: 44px; color: var(--an-ink); background: var(--an-surface); border: 1px solid var(--an-border); border-radius: 10px; }
select { appearance: auto; }
.mobile-shell input:not([type="checkbox"]), .mobile-shell select { font-size: 16px; }
input:focus, select:focus { outline: 2px solid var(--an-brand); outline-offset: -2px; }
.toggle { min-height: 44px; color: var(--an-ink); }
.toggle input { appearance: auto; accent-color: var(--an-brand); width: 18px; height: 18px; }
.permissions { display: flex; gap: 3px; padding: 3px; border-radius: 12px; background: var(--an-chrome); }
.permissions button { flex: 1; border-radius: 10px; font-size: 13px; }
.permissions [aria-pressed="true"] { background: var(--an-surface); color: var(--an-brand); font-weight: 600; }
summary { display: list-item; padding: 10px 0; cursor: pointer; color: var(--an-brand); }
details label { margin-bottom: 8px; }
footer button, .primary { flex: 1; background: var(--an-chrome); border-radius: 12px; padding: 9px; font-weight: 600; }
.primary { color: var(--an-on-brand); background: var(--an-brand); }
.primary:disabled { opacity: .48; cursor: not-allowed; }
.on-phone { padding-block: 0; min-height: 0; }
.on-phone .create-form { display: flex; flex-direction: column; min-height: 100%; }
.on-phone .create-form > * { flex-shrink: 0; }
.phone { position: relative; justify-content: center; min-height: 52px; border-bottom: 1px solid var(--an-border); }
.phone .back { position: absolute; left: -12px; }
.phone h3 { font-size: 17px; }
.on-phone footer { margin-top: auto; position: sticky; bottom: 0; background: var(--an-canvas); padding: 12px 0; border-top: 1px solid var(--an-border); }
.host-note { align-self: flex-start; padding: 5px 12px; background: var(--an-tonal); border-radius: 20px; }
.host-note b { color: var(--an-ink); margin-right: 6px; }
.host-note i { display: inline-block; width: 8px; height: 8px; background: var(--an-green); border-radius: 50%; margin-left: 4px; }
.step-title { padding: 5px 0; font-size: 16px; }
.steps { list-style: none; align-items: flex-start; justify-content: space-between; padding: 0 0 10px; font-size: 12px; color: var(--an-muted); border-bottom: 1px solid var(--an-border); }
.steps li { position: relative; display: grid; justify-items: center; gap: 4px; flex: 1; min-width: 0; text-align: center; }
.steps li:not(:last-child)::after { content: ''; position: absolute; height: 2px; top: 11px; left: calc(50% + 19px); width: calc(100% - 28px); background: var(--an-border); }
.steps li.done::after { background: var(--an-brand); }
.steps span { display: grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; background: var(--an-surface); border: 1px solid var(--an-border); }
.steps .done span { background: var(--an-tonal); color: var(--an-brand); }
.steps [aria-current] { color: var(--an-brand); font-weight: 600; }
.steps [aria-current] span { background: var(--an-brand); color: var(--an-on-brand); border-color: transparent; }
.edit { color: var(--an-brand); font-weight: 600; padding-left: 8px; min-height: 0; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 14px; padding: 14px; }
dt { color: var(--an-muted); }
dd { text-align: right; }
.result { display: grid; text-align: center; gap: 18px; padding-top: 20%; }
.result strong { color: var(--an-green); }
.pending { width: 28px; height: 28px; border-radius: 50%; border: 2px solid var(--an-border); border-top-color: var(--an-brand); margin: auto; animation: spin .9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
