<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import fallback from '../../../../public/desktop/update/fallback.json'
import claudeMark from '../../marks/claudecode-color.svg?inline'
import codexMark from '../../marks/codex-color.svg?inline'
import openCodeLightMark from '../../marks/opencode-light.svg?inline'
import openCodeDarkMark from '../../marks/opencode-dark.svg?inline'
import agyMark from '../../marks/antigravity-color.svg?inline'
import {
  MODEL_PRESETS,
  ROLE_OPTIONS,
  STARTER_PROMPTS,
  WARROOM_TASKS,
  type ChatMessage,
  type DeviceFrame,
  type InspectorTab,
  type RuntimeKind,
  type StageView,
  type TourEmployee,
  type TourLang,
  type TourMode,
} from './tourData'

const props = defineProps<{
  lang: TourLang
  mode: TourMode
  deviceFrame: DeviceFrame
  stageView: StageView
  guidedTarget: string | null
  employees: TourEmployee[]
  activeEmployeeId: string
  messagesByEmployee: Record<string, ChatMessage[]>
  createModalOpen: boolean
  selectedRoleId: string
  selectedPresetId: string
  streaming: boolean
  streamThinkingCount: number
  streamToolCount: number
  streamShowReply: boolean
  handoffPhase: 'idle' | 'dispatching' | 'reviewing' | 'done'
  draft: string
  waiting?: 'queued' | 'starting'
}>()

const emit = defineEmits<{
  (e: 'open-create'): void
  (e: 'close-create'): void
  (e: 'select-role', id: string): void
  (e: 'select-preset', id: string): void
  (e: 'confirm-create'): void
  (e: 'select-employee', id: string): void
  (e: 'update:draft', value: string): void
  (e: 'send-prompt', readOnly?: boolean): void
  (e: 'click-delivery'): void
  (e: 'switch-view', view: StageView): void
  (e: 'trigger-handoff'): void
}>()

const zh = computed(() => props.lang !== 'en')
const t = (cn: string, en: string) => (zh.value ? cn : en)
const desktopVer = String(fallback.version || '').replace(/^v/, '')

const rosterFilter = ref<'all' | 'working'>('all')
const inspectorTab = ref<InspectorTab>('tasks')
const mobilePanel = ref<'chat' | 'roster'>('chat')
const expandedThinking = ref<Record<string, boolean>>({})
const chatStreamEl = ref<HTMLElement | null>(null)

const activeEmployee = computed(
  () => props.employees.find((e) => e.id === props.activeEmployeeId) ?? props.employees[0],
)

const activeMessages = computed<ChatMessage[]>(
  () => props.messagesByEmployee[props.activeEmployeeId] ?? [],
)

watch(
  () => [
    props.activeEmployeeId,
    props.waiting,
    props.stageView,
    mobilePanel.value,
    activeMessages.value.length,
    props.streamThinkingCount,
    props.streamToolCount,
    props.streamShowReply,
  ],
  async () => {
    await nextTick()
    if (chatStreamEl.value && activeMessages.value.length) {
      chatStreamEl.value.scrollTop = chatStreamEl.value.scrollHeight
    }
  },
)

const filteredEmployees = computed(() => {
  if (rosterFilter.value === 'working') {
    return props.employees.filter((e) => e.status === 'working' || e.status === 'reviewing' || e.status === 'connecting')
  }
  return props.employees
})

const onlineCount = computed(() => props.employees.filter((e) => e.status !== 'connecting').length)

function isHotspot(target: string) {
  return props.mode === 'guided' && props.guidedTarget === target
}

function runtimeLogo(rt: RuntimeKind, dark = false) {
  if (rt === 'claude') return claudeMark
  if (rt === 'codex') return codexMark
  if (rt === 'agy') return agyMark
  return dark ? openCodeDarkMark : openCodeLightMark
}

function runtimeName(rt: RuntimeKind) {
  if (rt === 'claude') return 'Claude Code'
  if (rt === 'codex') return 'Codex'
  if (rt === 'agy') return 'AGY'
  return 'OpenCode'
}

function statusText(status: TourEmployee['status']) {
  if (status === 'connecting') return t('连接中…', 'Connecting…')
  if (status === 'working') return t('工作中', 'Working')
  if (status === 'reviewing') return t('验收中', 'Reviewing')
  if (status === 'done') return t('已验收', 'Verified')
  return t('在线', 'Online')
}

const mobile = computed(() => props.deviceFrame === 'mobile')
const composerDraft = computed({
  get: () => props.draft,
  set: (value: string) => emit('update:draft', value),
})
const hasDraft = computed(() => !!props.draft.trim())
const canSend = computed(() => ['online', 'done'].includes(activeEmployee.value?.status))
const waitingText = computed(() => {
  if (props.waiting === 'queued') return t('排队中（前方有任务正在处理）', 'Queued · Another task is running')
  if (props.waiting === 'starting') return t('启动中（正在连接运行时）', 'Starting · Connecting to the runtime')
  return ''
})
const composer = ref<HTMLTextAreaElement>()
const help = ref<HTMLDialogElement>()
const helpSteps = computed(() => [
  { title: t('先写一份草稿', 'Start with a draft'),
    body: t('点示例会填入输入框。换成自己的内容，写清希望收到的结果。', 'Choose an example to fill the message box. Edit it to describe what you want back.') },
  { title: t('确认后发送', 'Review and send'),
    body: t('点发送才会提交草稿。「发送只读检查」会直接发出检查请求。', 'Send submits your draft. “Send read-only check” sends a separate request immediately.') },
  { title: t('在这里收回复', 'Follow the same chat'),
    body: t('排队或启动时不用重复发送。回复会出现在任务下方，你可以接着追问。', 'While a task is queued or starting, you can wait here. The reply appears below your message.') },
])

function submitComposer() {
  if (hasDraft.value && canSend.value) emit('send-prompt')
}

function handleEnter(event: KeyboardEvent) {
  if (event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey) return
  event.preventDefault()
  submitComposer()
}

async function fillExample(example = STARTER_PROMPTS[0]) {
  if (hasDraft.value) return
  mobilePanel.value = 'chat'
  composerDraft.value = t(example.promptZh, example.promptEn)
  await nextTick()
  composer.value?.focus()
  composer.value?.setSelectionRange(props.draft.length, props.draft.length)
}
defineExpose({ fillExample })

// A single ring follows real button bounds, including within the scrolling sheet.
const stageRoot = ref<HTMLElement>()
const spotlight = ref<HTMLElement>()
let observer: ResizeObserver | undefined
let target: HTMLElement | null = null
function positionSpotlight() {
  const el = spotlight.value
  const root = stageRoot.value
  if (!el || !root) return
  const active = root.querySelector<HTMLElement>('.is-hotspot')
  if (active !== target) {
    observer?.disconnect()
    observer?.observe(root)
    target = active
    // The online action or a wrapped line can move a centered chip without resizing it.
    if (active) {
      observer?.observe(active)
      const content = active.closest('.empty-starter, .message-list, .modal-card')
      if (content) observer?.observe(content)
    }
  }
  if (!active) {
    el.hidden = true
    return
  }
  const rect = active.getBoundingClientRect()
  const frame = root.getBoundingClientRect()
  const pane = active.closest('.chat-stream, .modal-card, .warroom')?.getBoundingClientRect() ?? frame
  if (!rect.width || rect.top < pane.top - 1 || rect.bottom > pane.bottom + 1) {
    el.hidden = true
    return
  }
  el.hidden = false
  Object.assign(el.style, {
    top: rect.top - frame.top - 3 + 'px', left: rect.left - frame.left - 3 + 'px',
    width: rect.width + 6 + 'px', height: rect.height + 6 + 'px',
    borderRadius: getComputedStyle(active).borderRadius,
  })
}
onMounted(() => {
  observer = new ResizeObserver(positionSpotlight)
  if (stageRoot.value) observer.observe(stageRoot.value)
  positionSpotlight()
})
onBeforeUnmount(() => observer?.disconnect())
watch(() => props.createModalOpen, async (open) => {
  mobilePanel.value = 'chat'
  await nextTick()
  const selector = open ? '[data-tour-target="preset-ready"]' : '[data-tour-target="add-employee"]'
  stageRoot.value?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true })
})
watch(() => props.activeEmployeeId, () => { mobilePanel.value = 'chat' })
watch(
  () => [props.guidedTarget, props.deviceFrame, props.stageView, props.createModalOpen, mobilePanel.value,
    activeMessages.value.length, canSend.value, props.streamShowReply, props.waiting, props.handoffPhase],
  async () => {
    await nextTick()
    positionSpotlight()
    if (target && props.guidedTarget !== 'add-employee') {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  },
)

function handleSelectEmployee(id: string) {
  emit('select-employee', id)
  if (props.deviceFrame === 'mobile') {
    mobilePanel.value = 'chat'
  }
}

function toggleThinking(msgId: string) {
  expandedThinking.value[msgId] = !(expandedThinking.value[msgId] ?? true)
}

function isThinkingOpen(msgId: string) {
  return expandedThinking.value[msgId] ?? true
}

const primaryEmployee = computed(
  () => props.employees.find((e) => e.id === 'new-agent') ?? props.employees.find((e) => e.id === 'architect') ?? props.employees[0],
)
const reviewerEmployee = computed(
  () => props.employees.find((e) => e.id === 'qa-design') ?? props.employees[props.employees.length - 1],
)
</script>

<template>
  <div ref="stageRoot" :class="['stage-outer', 'frame-' + deviceFrame]" @scroll.capture="positionSpotlight">
    <div :class="mobile ? 'mobile-shell' : 'desktop-window'" role="region"
      :aria-label="mobile ? t('ANet 手机客户端模拟视图', 'ANet mobile simulator') : t('ANet 桌面客户端模拟窗口', 'ANet desktop simulator')">
      <!-- macOS-style Window Bar -->
      <header v-if="!mobile" class="win-chrome" :inert="createModalOpen">
        <div class="win-dots" aria-hidden="true">
          <span class="dot red" />
          <span class="dot yellow" />
          <span class="dot green" />
        </div>
        <div class="win-title">
          <img src="/network/mark.svg" alt="" class="win-logo" />
          <strong>Agent Network</strong>
          <span class="win-ver">v{{ desktopVer }}</span>
          <span class="win-hub-pill">
            <i class="pulse-dot" />
            {{ t('内置本地 Hub · 已就绪', 'Built-in Local Hub · Ready') }}
          </span>
        </div>
        <div class="win-actions">
          <button
            type="button"
            :class="['chrome-tab', { 'is-active': stageView === 'chat' }]"
            @click="emit('switch-view', 'chat')"
          >
            {{ t('对话', 'Chat') }}
          </button>
          <button
            type="button"
            :class="['chrome-tab', { 'is-active': stageView === 'warroom' }]"
            @click="emit('switch-view', 'warroom')"
          >
            {{ t('协同作战台', 'War Room') }}
          </button>
        </div>
      </header>
      <div v-if="mobile" class="mobile-statusbar" aria-hidden="true">
        <span>9:41</span>
        <span class="mobile-notch" />
        <span>5G · 100%</span>
      </div>

      <header v-if="mobile" class="mobile-topbar" :inert="createModalOpen">
        <div class="mobile-top-left">
          <span v-if="stageView === 'chat' && mobilePanel === 'chat'" class="emp-avatar sm"
            aria-hidden="true" :style="{ '--av-color': activeEmployee.accent }">
            {{ activeEmployee.initials }}
            <i :class="['status-dot', 'st-' + activeEmployee.status]" />
          </span>
          <img v-else src="/network/mark.svg" alt="" class="win-logo" />
          <div>
            <strong>
              {{
                stageView === 'warroom'
                  ? t('协同作战台', 'War Room')
                  : mobilePanel === 'roster'
                    ? t('数字员工', 'Agents')
                    : activeEmployee?.alias
              }}
            </strong>
            <small :class="stageView === 'chat' && mobilePanel === 'chat' && 'st-' + activeEmployee.status">
              {{
                stageView === 'warroom' || mobilePanel === 'roster'
                  ? t(`在岗 ${onlineCount}/${employees.length}`, `Online ${onlineCount}/${employees.length}`)
                  : waitingText || statusText(activeEmployee.status)
              }}
            </small>
          </div>
        </div>
        <button
          type="button"
          data-tour-target="add-employee"
          :class="['add-btn', { 'is-hotspot': isHotspot('add-employee') }]"
          :aria-label="t('新建数字员工', 'Add digital employee')"
          @click="emit('open-create')"
        >
          +
        </button>
      </header>

      <div :class="mobile ? 'mobile-body' : 'win-body'" :inert="createModalOpen">
        <!-- Far-left Icon Rail (1:1 ANet) -->
        <aside v-if="!mobile" class="icon-rail" :aria-label="t('客户端导航栏', 'Client navigation')">
          <button
            type="button"
            :class="['rail-btn', { 'is-active': stageView === 'chat' }]"
            :title="t('员工与对话', 'Agents & Chat')"
            @click="emit('switch-view', 'chat')"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M16 11a4 4 0 1 0-8 0 4 4 0 0 0 8 0ZM4 20a6 6 0 0 1 16 0" />
            </svg>
            <span>{{ t('对话', 'Chat') }}</span>
          </button>
          <button
            type="button"
            data-tour-target="nav-warroom"
            :class="['rail-btn', { 'is-active': stageView === 'warroom', 'is-hotspot': isHotspot('nav-warroom') }]"
            :title="t('协同作战台', 'War Room')"
            @click="emit('switch-view', 'warroom')"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 5h6v6H4zM14 5h6v6h-6zM9 14h6v6H9zM7 11v5h2M17 11v5h-2" />
            </svg>
            <span>{{ t('作战台', 'Team') }}</span>
          </button>
          <button
            type="button"
            class="rail-btn rail-inspector"
            :title="t('右侧任务与名片', 'Tasks & Profile')"
            @click="inspectorTab = inspectorTab === 'tasks' ? 'profile' : 'tasks'"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />
            </svg>
            <span>{{ t('看板', 'Board') }}</span>
          </button>
          <div class="rail-spacer" />
          <span class="rail-ver">v{{ desktopVer }}</span>
        </aside>

        <!-- Roster Sidebar -->
        <aside v-if="!mobile || (stageView === 'chat' && mobilePanel === 'roster')" class="roster-col" :aria-label="t('数字员工列表', 'Digital employee roster')">
          <div v-if="!mobile" class="roster-head">
            <div class="roster-meta">
              <strong>{{ employees.length }} {{ t('个员工', 'agents') }}</strong>
              <span class="roster-pill">{{ t('分组 · 部门', 'By Dept') }}</span>
            </div>
            <button
              type="button"
              data-tour-target="add-employee"
              :class="['add-btn', { 'is-hotspot': isHotspot('add-employee') }]"
              :aria-label="t('新建数字员工', 'Add digital employee')"
              @click="emit('open-create')"
            >
              +
            </button>
          </div>

          <div class="roster-filters">
            <button
              type="button"
              :class="{ 'is-active': rosterFilter === 'all' }"
              @click="rosterFilter = 'all'"
            >
              {{ t('全部', 'All') }}
            </button>
            <button
              type="button"
              :class="{ 'is-active': rosterFilter === 'working' }"
              @click="rosterFilter = 'working'"
            >
              {{ t('进行中', 'Active') }}
            </button>
          </div>

          <div class="roster-list">
            <p v-if="!filteredEmployees.length" class="roster-empty">{{ t('暂无进行中的任务', 'No active tasks') }}</p>
            <button
              v-for="emp in filteredEmployees"
              :key="emp.id"
              type="button"
              :class="['emp-row', { 'is-selected': emp.id === activeEmployeeId && stageView === 'chat' }]"
              @click="handleSelectEmployee(emp.id)"
            >
              <span class="emp-avatar" :style="{ '--av-color': emp.accent }">
                {{ emp.initials }}
                <i :class="['status-dot', `st-${emp.status}`]" />
              </span>
              <span class="emp-info">
                <span class="emp-top">
                  <strong>{{ emp.alias }}</strong>
                  <small>{{ emp.usage24h }}</small>
                </span>
                <span class="emp-sub">
                  <span :class="['sub-state', `st-${emp.status}`]">{{ statusText(emp.status) }}</span>
                  · {{ zh ? emp.roleZh : emp.roleEn }}
                </span>
              </span>
            </button>
          </div>
        </aside>

        <!-- Main Center Pane: Chat OR War Room -->
        <div v-if="!mobile || stageView === 'warroom' || mobilePanel === 'chat'" class="center-pane">
          <!-- CHAT VIEW -->
          <template v-if="stageView === 'chat' && activeEmployee">
            <header v-if="!mobile" class="chat-head">
              <div class="chat-head-left">
                <span class="emp-avatar sm" :style="{ '--av-color': activeEmployee.accent }">
                  {{ activeEmployee.initials }}
                  <i :class="['status-dot', `st-${activeEmployee.status}`]" />
                </span>
                <div class="chat-head-meta">
                  <div class="chat-title-row">
                    <strong>{{ activeEmployee.alias }}</strong>
                    <span class="head-usage">{{ t('24h', '24h') }} {{ activeEmployee.usage24h }}</span>
                  </div>
                  <span :class="['head-status', `st-${activeEmployee.status}`]">
                    {{ waitingText || statusText(activeEmployee.status) }}
                    <template v-if="!waitingText"> · {{ zh ? activeEmployee.hostZh : activeEmployee.hostEn }}</template>
                  </span>
                </div>
              </div>
              <div class="chat-head-right">
                <span class="runtime-chip">
                  <img :src="runtimeLogo(activeEmployee.runtime)" alt="" class="rt-ico light-only" />
                  <img :src="runtimeLogo(activeEmployee.runtime, true)" alt="" class="rt-ico dark-only" />
                  {{ runtimeName(activeEmployee.runtime) }}
                </span>
                <button type="button" class="ghost-mini" @click="inspectorTab = 'profile'">
                  {{ t('员工名片', 'Profile') }}
                </button>
              </div>
            </header>

            <div ref="chatStreamEl" class="chat-stream" :class="{ 'is-empty': !activeMessages.length }">
              <div v-if="!activeMessages.length" class="empty-starter">
                <button type="button" class="help-toggle" data-tour-target="starter-help" aria-haspopup="dialog"
                  :aria-label="t('如何发出第一条任务', 'Your first task')" @click="help?.showModal()">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.2 9a2.8 2.8 0 1 1 4 2.6c-.9.4-1.2 1-1.2 2M12 16.5h.01"/></svg>
                </button>
                <div class="starter-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24"><path d="M7 19.5 3 21l1.4-4.3A9.6 9.6 0 1 1 7 19.5Z"/><path stroke-width="3" d="M8 11h.01m4 0h.01m4 0h.01"/></svg>
                </div>
                <h3>{{ zh ? `和 ${activeEmployee.alias} 聊聊` : `Chat with ${activeEmployee.alias}` }}</h3>
                <p aria-live="polite">
                  {{ !canSend ? t('正在连接这台电脑，可以先写好草稿。', 'Connecting to this computer. You can start a draft.')
                    : hasDraft ? t('改好后点发送，进度和回复会出现在这里。', 'Send when ready. Progress and replies will appear here.')
                    : t('点一个示例填入输入框，改好后再发送。', 'Pick an example to edit, then send it when ready.') }}
                </p>
                <div v-if="!hasDraft" class="starter-chips">
                  <button v-for="(sp, idx) in STARTER_PROMPTS" :key="sp.id" type="button"
                    :data-tour-target="idx === 0 ? 'starter-chip' : undefined"
                    :class="['starter-chip', { 'is-hotspot': idx === 0 && isHotspot('starter-chip') }]"
                    @click="fillExample(sp)">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path v-if="idx === 0" d="M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1"/>
                      <path v-else d="M11 4H5a2 2 0 0 0-2 2v13c0 1 .9 2 2 2h13c1.1 0 2-1 2-2v-6M16 5l3 3M9 15l4-1 9-9-3-3-9 9-1 4Z"/>
                    </svg>
                    <span>
                      <strong>{{ t(sp.titleZh, sp.titleEn) }}</strong>
                      <small>{{ t(sp.promptZh, sp.promptEn) }}</small>
                    </span>
                    <svg class="chip-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16m-7-7 7 7 7-7"/></svg>
                  </button>
                </div>
                <button v-if="!hasDraft && activeEmployee.status === 'online'" type="button"
                  class="read-only" data-tour-target="readonly-check" @click="emit('send-prompt', true)">
                  <strong><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3 6c0 9 3 13 9 16 6-3 9-7 9-16Z M8 12l3 3 5-6"/></svg>
                    {{ t('发送只读检查', 'Send read-only check') }}
                  </strong>
                  <small>{{ t('请它用 3 点回复目录和运行环境信息，不改文件。', 'Ask for three points about the folder and runtime, with no file changes.') }}</small>
                </button>
              </div>
              <!-- Messages -->
              <div v-else class="message-list" role="log" aria-live="polite">
                <div
                  v-for="msg in activeMessages"
                  :key="msg.id"
                  :class="['msg-row', `from-${msg.sender}`]"
                >
                  <div v-if="msg.sender === 'user'" class="user-bubble">
                    <div class="bubble-meta">{{ t('你', 'You') }} · {{ msg.time }}</div>
                    <p>{{ zh ? msg.textZh : msg.textEn }}</p>
                  </div>

                  <div v-else-if="msg.sender === 'system'" class="system-receipt">
                    <span class="receipt-dot" />
                    <div>
                      <strong>{{ zh ? msg.receiptBadgeZh : msg.receiptBadgeEn }}</strong>
                      <p>{{ zh ? msg.textZh : msg.textEn }}</p>
                    </div>
                  </div>

                  <article v-else class="agent-card">
                    <div class="agent-card-head">
                      <strong>{{ msg.author }}</strong>
                      <span>{{ msg.time }}</span>
                      <span v-if="streaming && msg.id === 'act2-reply'" class="live-pill">
                        {{ t('模拟执行中…', 'Simulating…') }}
                      </span>
                    </div>

                    <!-- Collapsible Thinking Stream -->
                    <div v-if="msg.thinkingZh?.length" class="thinking-box">
                      <button type="button" class="thinking-toggle" :aria-expanded="isThinkingOpen(msg.id)" @click="toggleThinking(msg.id)">
                        <span class="think-label">
                          <i>✦</i>
                          {{ t('Thinking · 模拟过程', 'Thinking · Simulation') }}
                        </span>
                        <span class="think-caret">{{ isThinkingOpen(msg.id) ? '▾' : '▸' }}</span>
                      </button>
                      <ul v-if="isThinkingOpen(msg.id)" class="thinking-list">
                        <li
                          v-for="(line, li) in (zh ? msg.thinkingZh : msg.thinkingEn)?.slice(
                            0,
                            msg.id === 'act2-reply' ? streamThinkingCount : 99,
                          )"
                          :key="li"
                        >
                          {{ line }}
                        </li>
                      </ul>
                    </div>

                    <!-- Live Tool Call Pills -->
                    <div v-if="msg.tools?.length" class="tool-pills">
                      <span
                        v-for="tool in msg.tools.slice(0, msg.id === 'act2-reply' ? streamToolCount : 99)"
                        :key="tool.id"
                        class="tool-pill"
                      >
                        <i class="tool-ok">✓</i>
                        <b>{{ zh ? tool.labelZh : tool.labelEn }}</b>
                        <code>{{ tool.detail }}</code>
                        <small>{{ tool.duration }}</small>
                      </span>
                    </div>

                    <!-- Agent Reply Text -->
                    <p
                      v-if="msg.id !== 'act2-reply' || streamShowReply"
                      class="agent-text"
                    >
                      {{ zh ? msg.textZh : msg.textEn }}
                    </p>

                    <!-- Structured Delivery Card -->
                    <button
                      v-if="msg.delivery && (msg.id !== 'act2-reply' || streamShowReply)"
                      type="button"
                      :data-tour-target="msg.delivery.canHandoff ? 'delivery-card' : undefined"
                      :class="[
                        'delivery-card',
                        { 'is-hotspot': msg.delivery.canHandoff && isHotspot('delivery-card') },
                      ]"
                      @click="emit('click-delivery')"
                    >
                      <div class="deliv-top">
                        <span class="deliv-tag">{{ msg.delivery.prTag }}</span>
                        <span class="deliv-pass">{{ zh ? msg.delivery.checksZh : msg.delivery.checksEn }}</span>
                      </div>
                      <strong>{{ zh ? msg.delivery.titleZh : msg.delivery.titleEn }}</strong>
                      <p>{{ zh ? msg.delivery.summaryZh : msg.delivery.summaryEn }}</p>
                      <div class="deliv-foot">
                        <code>{{ msg.delivery.diffStat }}</code>
                        <span v-if="msg.delivery.canHandoff" class="deliv-action">
                          {{ t('去作战台转交验收 →', 'Open War Room to hand off →') }}
                        </span>
                      </div>
                    </button>
                    <button v-if="msg.id === 'check-reply' && msg === activeMessages.at(-1) && !hasDraft"
                      type="button" data-tour-target="starter-chip" class="continue-draft"
                      :class="{ 'is-hotspot': isHotspot('starter-chip') }" @click="fillExample()">
                      {{ t('用示例起草第一条任务', 'Draft a task from an example') }} →
                    </button>
                  </article>
                </div>
                <p v-if="waiting" class="waiting-stage" :data-waiting="waiting" role="status">
                  {{ waitingText }}
                </p>
              </div>
            </div>

            <form class="composer" @submit.prevent="submitComposer">
              <textarea ref="composer" v-model="composerDraft" rows="1" data-tour-target="composer"
                :placeholder="zh ? `发消息给 ${activeEmployee.alias}…` : `Message ${activeEmployee.alias}…`"
                :aria-label="t('输入任务指令', 'Message agent')" @keydown.enter="handleEnter" />
              <div class="composer-bar">
                <div class="composer-pills">
                  <span class="mini-pill">{{ runtimeName(activeEmployee.runtime) }}</span>
                  <span>{{ t('模拟流式演示', 'Simulated streaming') }}</span>
                </div>
                <button type="submit" data-tour-target="send-task" class="send-btn"
                  :class="{ 'is-hotspot': isHotspot('send-task') && canSend }"
                  :disabled="!hasDraft || !canSend">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7"/></svg>
                  {{ t('发送', 'Send') }}
                </button>
              </div>
            </form>
          </template>
          <!-- WAR ROOM VIEW (Act 3) -->
          <div v-else-if="!mobile" class="warroom">
            <header class="war-head">
              <div>
                <strong>{{ t('协同作战台 · 团队全景', 'War Room · Team Relay') }}</strong>
                <p>{{ t('查看员工状态，将任务交给同事验收', 'See who is online and hand off a task for review') }}</p>
              </div>
              <div class="war-stats">
                <span class="stat-chip ok">
                  <i class="pulse-dot" />
                  {{ t(`在岗 ${onlineCount}/${employees.length}`, `Online ${onlineCount}/${employees.length}`) }}
                </span>
                <span class="stat-chip">
                  {{
                    handoffPhase === 'done'
                      ? t('已验收 ✓', 'Review complete ✓')
                      : handoffPhase === 'idle'
                        ? t('1 项待转交', '1 ready to hand off')
                        : t('接力进行中…', 'Relay active…')
                  }}
                </span>
              </div>
            </header>

            <!-- Relay Topology Card -->
            <div class="relay-stage">
              <div class="relay-node is-source">
                <span class="emp-avatar" :style="{ '--av-color': primaryEmployee.accent }">
                  {{ primaryEmployee.initials }}
                  <i :class="['status-dot', `st-${primaryEmployee.status}`]" />
                </span>
                <strong>{{ primaryEmployee.alias }}</strong>
                <small>{{ zh ? primaryEmployee.roleZh : primaryEmployee.roleEn }}</small>
                <span class="node-host">{{ zh ? primaryEmployee.hostZh : primaryEmployee.hostEn }}</span>
                <span class="node-badge">{{ t('产出 PR #128', 'Built PR #128') }}</span>
              </div>

              <div class="relay-link">
                <svg viewBox="0 0 180 48" class="relay-svg" aria-hidden="true">
                  <line x1="8" y1="24" x2="172" y2="24" class="relay-track" />
                  <line
                    x1="8"
                    y1="24"
                    x2="172"
                    y2="24"
                    :class="['relay-pulse', { 'is-flowing': handoffPhase !== 'idle' }]"
                  />
                  <polygon points="172,24 162,18 162,30" class="relay-arrow" />
                </svg>
                <span class="relay-caption">
                  {{
                    handoffPhase === 'idle'
                      ? t('等待转交验收', 'Awaiting handoff')
                      : handoffPhase === 'dispatching'
                        ? t('正在转交…', 'Sending for review…')
                        : handoffPhase === 'reviewing'
                          ? t('QA-Design 走查中…', 'QA-Design verifying…')
                          : t('回执已送回原会话 ✓', 'Receipt delivered ✓')
                  }}
                </span>
              </div>

              <div :class="['relay-node', { 'is-active-target': handoffPhase !== 'idle' }]">
                <span class="emp-avatar" :style="{ '--av-color': reviewerEmployee.accent }">
                  {{ reviewerEmployee.initials }}
                  <i :class="['status-dot', `st-${reviewerEmployee.status}`]" />
                </span>
                <strong>{{ reviewerEmployee.alias }}</strong>
                <small>{{ zh ? reviewerEmployee.roleZh : reviewerEmployee.roleEn }}</small>
                <span class="node-host">{{ zh ? reviewerEmployee.hostZh : reviewerEmployee.hostEn }}</span>
                <span class="node-badge">
                  {{
                    handoffPhase === 'done'
                      ? t('6/6 验收通过 ✓', '6/6 Passed ✓')
                      : handoffPhase === 'reviewing'
                        ? t('双视口走查中…', 'Auditing viewports…')
                        : t('在线待命', 'Standing by')
                  }}
                </span>
              </div>
            </div>

            <!-- Handoff Action Strip -->
            <div class="relay-cta-bar">
              <div class="relay-cta-copy">
                <strong>{{ t('PR #128 · 修复登录网关偶发 502', 'PR #128 · Fix sign-in 502 backoff') }}</strong>
                <span>
                  {{
                    handoffPhase === 'done'
                      ? t('QA-Design 已完成桌面和手机走查，回执已发到原会话。', 'QA-Design checked both layouts and posted a receipt in the original chat.')
                      : t('由 QA-Design 验收，结果会回到原会话。', 'QA-Design will report back in the original chat.')
                  }}
                </span>
              </div>
              <button
                type="button"
                data-tour-target="dispatch-handoff"
                :class="[
                  'handoff-btn',
                  { 'is-done': handoffPhase === 'done', 'is-hotspot': isHotspot('dispatch-handoff') },
                ]"
                :disabled="handoffPhase === 'dispatching' || handoffPhase === 'reviewing' || primaryEmployee.status === 'working' || reviewerEmployee.status === 'working'"
                @click="handoffPhase === 'done' ? handleSelectEmployee(primaryEmployee.id) : emit('trigger-handoff')"
              >
                {{
                  handoffPhase === 'done'
                    ? t('查看验收回执', 'View receipt')
                    : handoffPhase === 'idle'
                      ? t('转交 QA-Design 验收', 'Hand off to QA-Design')
                      : t('验收流转中…', 'Relaying…')
                }}
              </button>
            </div>

            <!-- Kanban / Receipt Cards -->
            <div class="war-board">
              <article v-for="task in WARROOM_TASKS" :key="task.id" class="war-task-card">
                <div class="wt-top">
                  <span class="wt-prio">{{ task.priority }}</span>
                  <span class="wt-id">{{ task.id }}</span>
                  <span :class="['wt-state', { 'is-done': task.primary && handoffPhase === 'done' }]">
                    {{
                      task.primary && handoffPhase === 'done'
                        ? t('已验收', 'Verified')
                        : t('进行中', 'In progress')
                    }}
                  </span>
                </div>
                <h4>{{ zh ? task.titleZh : task.titleEn }}</h4>
                <div class="wt-meta">
                  <span>{{ task.primary ? primaryEmployee.alias : task.owner }} → {{ task.reviewer }}</span>
                  <div class="wt-tags">
                    <span v-for="tag in (zh ? task.tagsZh : task.tagsEn)" :key="tag">{{ tag }}</span>
                  </div>
                </div>
              </article>
            </div>
          </div>
          <!-- Mobile War Room -->
          <div v-else class="mobile-warroom">
            <div class="mobile-relay-pair">
              <div class="m-node">
                <span class="emp-avatar sm" :style="{ '--av-color': primaryEmployee.accent }">
                  {{ primaryEmployee.initials }}
                  <i :class="['status-dot', `st-${primaryEmployee.status}`]" />
                </span>
                <strong>{{ primaryEmployee.alias }}</strong>
                <small>{{ t('PR #128', 'PR #128') }}</small>
              </div>
              <div class="m-arrow" :class="{ 'is-flowing': handoffPhase !== 'idle' }">
                →
              </div>
              <div class="m-node">
                <span class="emp-avatar sm" :style="{ '--av-color': reviewerEmployee.accent }">
                  {{ reviewerEmployee.initials }}
                  <i :class="['status-dot', `st-${reviewerEmployee.status}`]" />
                </span>
                <strong>{{ reviewerEmployee.alias }}</strong>
                <small>{{ statusText(reviewerEmployee.status) }}</small>
              </div>
            </div>

            <button
              type="button"
              data-tour-target="dispatch-handoff"
              :class="[
                'handoff-btn full',
                { 'is-done': handoffPhase === 'done', 'is-hotspot': isHotspot('dispatch-handoff') },
              ]"
              :disabled="handoffPhase === 'dispatching' || handoffPhase === 'reviewing' || primaryEmployee.status === 'working' || reviewerEmployee.status === 'working'"
              @click="handoffPhase === 'done' ? handleSelectEmployee(primaryEmployee.id) : emit('trigger-handoff')"
            >
              {{
                handoffPhase === 'done'
                  ? t('查看验收回执', 'View receipt')
                  : handoffPhase === 'idle'
                    ? t('转交 QA-Design 验收', 'Hand off to QA-Design')
                    : t('验收流转中…', 'Relaying…')
              }}
            </button>

            <div class="war-board single">
              <article v-for="task in WARROOM_TASKS" :key="task.id" class="war-task-card">
                <div class="wt-top">
                  <span class="wt-prio">{{ task.priority }}</span>
                  <span class="wt-id">{{ task.id }}</span>
                  <span :class="['wt-state', { 'is-done': task.primary && handoffPhase === 'done' }]">
                    {{ task.primary && handoffPhase === 'done' ? t('已验收', 'Verified') : t('进行中', 'Active') }}
                  </span>
                </div>
                <h4>{{ zh ? task.titleZh : task.titleEn }}</h4>
                <small>{{ task.primary ? primaryEmployee.alias : task.owner }} → {{ task.reviewer }}</small>
              </article>
            </div>
          </div>
        </div>

        <!-- Right Inspector Panel -->
        <aside v-if="!mobile" class="inspector-col" :aria-label="t('右侧任务与员工名片', 'Tasks and employee inspector')">
          <div class="insp-tabs">
            <button
              type="button"
              :class="{ 'is-active': inspectorTab === 'tasks' }"
              @click="inspectorTab = 'tasks'"
            >
              {{ t('任务', 'Tasks') }}
            </button>
            <button
              type="button"
              :class="{ 'is-active': inspectorTab === 'profile' }"
              @click="inspectorTab = 'profile'"
            >
              {{ t('名片', 'Card') }}
            </button>
            <button
              type="button"
              :class="{ 'is-active': inspectorTab === 'rules' }"
              @click="inspectorTab = 'rules'"
            >
              {{ t('规则', 'Rules') }}
            </button>
          </div>

          <div v-if="inspectorTab === 'tasks'" class="insp-body">
            <div class="insp-section-title">{{ t('当前回执与任务', 'Active Tasks & Receipts') }}</div>
            <div v-for="task in WARROOM_TASKS" :key="task.id" class="insp-card">
              <div class="insp-card-row">
                <span class="wt-prio">{{ task.priority }}</span>
                <span class="wt-id">{{ task.id }}</span>
              </div>
              <strong>{{ zh ? task.titleZh : task.titleEn }}</strong>
              <small>
                {{
                  task.primary && handoffPhase === 'done'
                    ? t('✓ QA-Design 已回执确认', '✓ Signed off by QA-Design')
                    : `${task.primary ? primaryEmployee.alias : task.owner} · ${task.reviewer}`
                }}
              </small>
            </div>
          </div>

          <div v-else-if="inspectorTab === 'profile' && activeEmployee" class="insp-body">
            <div class="profile-hero">
              <span class="emp-avatar" :style="{ '--av-color': activeEmployee.accent }">
                {{ activeEmployee.initials }}
              </span>
              <strong>{{ activeEmployee.alias }}</strong>
              <small>{{ zh ? activeEmployee.roleZh : activeEmployee.roleEn }}</small>
            </div>
            <div class="insp-kv">
              <span>{{ t('宿主机器', 'Host') }}</span>
              <b>{{ zh ? activeEmployee.hostZh : activeEmployee.hostEn }}</b>
            </div>
            <div class="insp-kv">
              <span>Runtime</span>
              <b>{{ runtimeName(activeEmployee.runtime) }}</b>
            </div>
            <div class="insp-kv">
              <span>{{ t('当前模型', 'Model') }}</span>
              <code>{{ activeEmployee.model }}</code>
            </div>
            <div class="insp-section-title">{{ t('已挂载技能', 'Skills') }}</div>
            <div class="skill-chips">
              <span v-for="sk in (zh ? activeEmployee.skillsZh : activeEmployee.skillsEn)" :key="sk">{{ sk }}</span>
            </div>
          </div>

          <div v-else-if="activeEmployee" class="insp-body">
            <div class="insp-section-title">{{ t('团队规则约束', 'Team Rules') }}</div>
            <ul class="rules-list">
              <li v-for="r in (zh ? activeEmployee.rulesZh : activeEmployee.rulesEn)" :key="r">{{ r }}</li>
            </ul>
          </div>
        </aside>
      </div>

      <!-- Mobile Bottom Navigation -->
      <nav v-if="mobile" :inert="createModalOpen" class="mobile-tabbar" :aria-label="t('手机底部导航', 'Mobile bottom navigation')">
        <button
          type="button"
          :class="{ 'is-active': stageView === 'chat' && mobilePanel === 'roster' }"
          @click="emit('switch-view', 'chat'); mobilePanel = 'roster'"
        >
          {{ t('员工', 'Agents') }} ({{ employees.length }})
        </button>
        <button
          type="button"
          :class="{ 'is-active': stageView === 'chat' && mobilePanel === 'chat' }"
          @click="emit('switch-view', 'chat'); mobilePanel = 'chat'"
        >
          {{ t('对话', 'Chat') }}
        </button>
        <button
          type="button"
          data-tour-target="nav-warroom"
          :class="{ 'is-active': stageView === 'warroom', 'is-hotspot': isHotspot('nav-warroom') }"
          @click="emit('switch-view', 'warroom')"
        >
          {{ t('作战台', 'War Room') }}
        </button>
      </nav>
      <!-- Act 1 Modal: New Digital Employee -->
      <div v-if="createModalOpen" class="modal-backdrop" @keydown.esc.prevent.stop="emit('close-create')" @click.self="emit('close-create')" role="dialog" aria-modal="true" :aria-label="t('新建数字员工', 'Create Digital Employee')">
        <div class="modal-card">
          <div class="modal-head">
            <div>
              <span class="modal-kicker">{{ t('本机工作区 · 模拟环境', 'Local workspace · Simulation') }}</span>
              <h3>{{ t('创建数字员工', 'Create an agent') }}</h3>
            </div>
            <button type="button" class="modal-close" :aria-label="t('关闭', 'Close')" @click="emit('close-create')">×</button>
          </div>

          <div class="modal-section">
            <label>{{ t('1. 选择岗位', '1. Pick a role') }}</label>
            <div class="role-grid">
              <button
                v-for="role in ROLE_OPTIONS"
                :key="role.id"
                :aria-pressed="selectedRoleId === role.id"
                type="button"
                :class="['role-option', { 'is-selected': selectedRoleId === role.id }]"
                @click="emit('select-role', role.id)"
              >
                <span class="emp-avatar xs" :style="{ '--av-color': role.accent }">{{ role.initials }}</span>
                <strong>{{ zh ? role.nameZh : role.nameEn }}</strong>
                <small>{{ zh ? role.descZh : role.descEn }}</small>
              </button>
            </div>
          </div>

          <div class="modal-section">
            <label>{{ t('2. 这台电脑上的 AI', '2. AI on this computer') }}</label>
            <div class="preset-list">
              <button
                v-for="(preset, idx) in MODEL_PRESETS"
                :key="preset.id"
                :aria-pressed="selectedPresetId === preset.id"
                type="button"
                :data-tour-target="idx === 0 ? 'preset-ready' : undefined"
                :class="[
                  'preset-option',
                  { 'is-selected': selectedPresetId === preset.id, 'is-hotspot': idx === 0 && isHotspot('preset-ready') },
                ]"
                @click="emit('select-preset', preset.id)"
              >
                <img :src="runtimeLogo(preset.runtime)" alt="" class="rt-ico light-only" />
                <img :src="runtimeLogo(preset.runtime, true)" alt="" class="rt-ico dark-only" />
                <div class="preset-copy">
                  <div class="preset-top">
                    <strong>{{ zh ? preset.labelZh : preset.labelEn }}</strong>
                    <span class="preset-badge">{{ zh ? preset.badgeZh : preset.badgeEn }}</span>
                  </div>
                  <small>{{ zh ? preset.noteZh : preset.noteEn }}</small>
                </div>
              </button>
            </div>
          </div>

          <div class="modal-foot">
            <button type="button" class="btn-cancel" @click="emit('close-create')">{{ t('取消', 'Cancel') }}</button>
            <button
              type="button"
              data-tour-target="confirm-create"
              :class="['btn-confirm', { 'is-hotspot': isHotspot('confirm-create') }]"
              @click="emit('confirm-create')"
            >
              {{ t('创建并上线', 'Create & go online') }}
            </button>
          </div>
        </div>
      </div>
    </div>
    <dialog ref="help" class="starter-help" aria-labelledby="tour-help-title"
      @keydown.tab.prevent @click.self="help?.close()">
      <div>
        <div class="modal-head">
          <h3 id="tour-help-title">{{ t('如何发出第一条任务', 'Your first task') }}</h3>
          <button class="modal-close" type="button" autofocus :aria-label="t('关闭', 'Close')" @click="help?.close()">×</button>
        </div>
        <div v-for="(step, i) in helpSteps" :key="i" class="help-step">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path v-if="i === 0" d="M11 4H5a2 2 0 0 0-2 2v13c0 1 .9 2 2 2h13c1.1 0 2-1 2-2v-6M16 5l3 3M9 15l4-1 9-9-3-3-9 9-1 4Z"/>
            <path v-else-if="i === 1" d="m2 9 20-7-7 20-4-9-9-4Zm9 4L22 2"/>
            <path v-else d="M8 18 3 20l1-5a8 8 0 1 1 12-1A8 8 0 0 1 8 18Zm6-1q3 0 6 2l-1-4q4-5-2-9"/>
          </svg>
          <div><strong>{{ step.title }}</strong><p>{{ step.body }}</p></div>
        </div>
      </div>
    </dialog>
    <div ref="spotlight" class="spotlight" hidden aria-hidden="true">
      <svg viewBox="0 0 26 30"><path d="M2 2 23 16 13 17 8 26Z"/></svg>
    </div>
  </div>
</template>

<style scoped>
.stage-outer {
  width: 100%;
  position: relative;
  isolation: isolate;
  line-height: 1.45;
  scroll-margin-block: 80px 14px;
}
.stage-outer :is(button, textarea) { font-family: inherit; }
.stage-outer button:not(:disabled) { cursor: pointer; }
.dark-only {
  display: none;
}
.dark .light-only {
  display: none;
}
.dark .dark-only {
  display: inline-block;
}

/* ==================== DESKTOP SHELL ==================== */
.desktop-window {
  position: relative;
  border-radius: 18px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  color: var(--an-ink);
  box-shadow: 0 24px 64px -28px rgba(15, 23, 42, 0.28);
  overflow: hidden;
}
.win-chrome {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  background: var(--an-chrome);
  border-bottom: 1px solid var(--an-border);
  flex-wrap: wrap;
}
.win-dots {
  display: flex;
  gap: 7px;
}
.win-dots .dot {
  width: 11px;
  height: 11px;
  border-radius: 50%;
}
.dot.red { background: #ff5f57; }
.dot.yellow { background: #febc2e; }
.dot.green { background: #28c840; }
.win-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  min-width: 0;
  flex-wrap: wrap;
}
.win-logo {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}
.win-ver {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px;
  color: var(--an-muted);
}
.win-hub-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
  font-size: 11.5px;
  font-weight: 600;
}
.dark .win-hub-pill {
  color: #6ee7b7;
}
.pulse-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--an-green);
  display: inline-block;
  flex-shrink: 0;
}
.win-actions {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.06);
}
.dark .win-actions {
  background: rgba(255, 255, 255, 0.06);
}
.chrome-tab {
  border: 0;
  background: transparent;
  color: var(--an-muted);
  font-size: 12px;
  font-weight: 600;
  padding: 4px 10px;
  border-radius: 7px;
  cursor: pointer;
}
.chrome-tab.is-active {
  background: var(--an-surface);
  color: var(--an-ink);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.12);
}

.win-body {
  display: grid;
  grid-template-columns: 60px 232px minmax(0, 1fr) 236px;
  grid-template-rows: minmax(0, 1fr);
  height: clamp(574px, 100svh - 326px, 748px);
}

/* Left Icon Rail */
.icon-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 12px 6px;
  background: var(--an-chrome);
  border-right: 1px solid var(--an-border);
}
.rail-btn {
  position: relative;
  width: 46px;
  padding: 7px 2px;
  border: 0;
  border-radius: 11px;
  background: transparent;
  color: var(--an-muted);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}
.rail-btn svg {
  width: 19px;
  height: 19px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.rail-btn.is-active,
.rail-btn:hover {
  background: var(--an-tonal);
  color: var(--an-brand);
}
.rail-spacer {
  flex: 1;
}
.rail-ver {
  font-size: 10px;
  color: var(--an-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

/* Roster Column */
.roster-col {
  display: flex;
  flex-direction: column;
  background: var(--an-sidebar);
  border-right: 1px solid var(--an-border);
  min-width: 0;
}
.roster-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px;
  border-bottom: 1px solid var(--an-border);
}
.roster-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  min-width: 0;
}
.roster-pill {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.06);
  color: var(--an-muted);
}
.dark .roster-pill {
  background: rgba(255, 255, 255, 0.08);
}
.add-btn {
  position: relative;
  width: 38px;
  height: 38px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--an-brand) 35%, transparent);
  background: var(--an-tonal);
  color: var(--an-brand);
  font-size: 19px;
  line-height: 1;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.add-btn:hover {
  background: var(--an-brand);
  color: var(--an-on-brand);
}
.roster-filters {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
  margin: 10px 10px 6px;
  padding: 3px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.05);
}
.dark .roster-filters {
  background: rgba(255, 255, 255, 0.05);
}
.roster-filters button {
  border: 0;
  border-radius: 7px;
  padding: 5px 8px;
  background: transparent;
  color: var(--an-muted);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.roster-filters button.is-active {
  background: var(--an-surface);
  color: var(--an-ink);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
}
.roster-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px 12px;
}
.roster-empty { grid-column: 1 / -1; font-size: 13px; text-align: center; color: var(--an-muted); }
.emp-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 10px;
  border-radius: 12px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--an-ink);
  text-align: left;
  cursor: pointer;
  transition: background-color 0.15s, border-color 0.15s;
}
.emp-row:hover {
  background: rgba(15, 23, 42, 0.04);
}
.dark .emp-row:hover {
  background: rgba(255, 255, 255, 0.05);
}
.emp-row.is-selected {
  background: var(--an-surface);
  border-color: var(--an-border);
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06);
}
.emp-avatar {
  position: relative;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--av-color) 18%, var(--an-surface));
  color: color-mix(in srgb, var(--av-color) 55%, var(--an-ink));
  border: 1.5px solid color-mix(in srgb, var(--av-color) 45%, transparent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12.5px;
  font-weight: 750;
  flex-shrink: 0;
}
.emp-avatar.sm { width: 32px; height: 32px; font-size: 11.5px; }
.emp-avatar.xs { width: 26px; height: 26px; font-size: 10.5px; }
.status-dot {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid var(--an-surface);
  background: var(--an-green);
}
.status-dot.st-connecting {
  background: var(--an-amber);
  animation: dot-blink 0.8s infinite alternate;
}
.status-dot.st-working {
  background: var(--an-brand);
  animation: dot-blink 0.9s infinite alternate;
}
.status-dot.st-reviewing {
  background: var(--an-violet);
  animation: dot-blink 0.9s infinite alternate;
}
.emp-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.emp-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 13px;
}
.emp-top strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.emp-top small {
  font-size: 11px;
  color: var(--an-muted);
  flex-shrink: 0;
}
.emp-sub {
  font-size: 11.5px;
  color: var(--an-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sub-state.st-online,
.sub-state.st-done,
.head-status.st-online,
.head-status.st-done { color: var(--an-green); font-weight: 600; }
.dark .sub-state.st-online,
.dark .sub-state.st-done,
.dark .head-status.st-online,
.dark .head-status.st-done { color: #34d399; }
.sub-state.st-connecting,
.head-status.st-connecting { color: #d97706; font-weight: 600; }
.sub-state.st-working,
.head-status.st-working { color: var(--an-brand); font-weight: 600; }
.sub-state.st-reviewing,
.head-status.st-reviewing { color: var(--an-violet); font-weight: 600; }

/* Center Pane */
.center-pane {
  min-height: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--an-canvas);
}
.chat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--an-border);
  background: var(--an-surface);
  flex-wrap: wrap;
}
.chat-head-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.chat-head-meta {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.chat-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}
.head-usage {
  font-size: 11.5px;
  color: var(--an-muted);
}
.head-status {
  font-size: 12px;
}
.chat-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.runtime-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  font-size: 11.5px;
  font-weight: 600;
}
.rt-ico {
  width: 15px;
  height: 15px;
  flex-shrink: 0;
}
.ghost-mini {
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--an-border);
  background: transparent;
  color: var(--an-muted);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ghost-mini:hover {
  color: var(--an-brand);
  border-color: var(--an-brand);
}

.chat-stream {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  scroll-padding-block: 12px;
}
.message-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  margin-top: auto;
  overflow-wrap: anywhere;
}
.agent-text, .user-bubble p { white-space: pre-wrap; }
.waiting-stage {
  margin: -8px 0 0;
  align-self: flex-end;
  font-size: 12px;
  color: var(--an-muted);
}
.continue-draft {
  align-self: flex-start;
  margin-top: 4px;
  padding-inline: 10px;
  border-radius: 12px;
  background: var(--an-tonal);
  color: var(--an-brand);
  min-height: 44px;
  font-size: 14px;
  font-weight: 600;
}
.chat-stream.is-empty { position: relative; padding: 18px 16px 12px; }
.empty-starter {
  width: min(100%, 444px);
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
}
.empty-starter svg, .starter-help svg, .send-btn svg {
  width: 20px;
  height: 20px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.75;
}
.help-toggle {
  display: grid;
  place-items: center;
  position: absolute;
  top: 6px;
  right: 6px;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  color: var(--an-muted);
}
.help-toggle:hover, .modal-close:hover { background: var(--an-tonal); color: var(--an-brand); }
.starter-icon {
  width: 46px;
  height: 46px;
  display: grid;
  place-items: center;
  margin-bottom: 4px;
  border-radius: 50%;
  color: var(--an-brand);
  background: var(--an-tonal);
}
.starter-icon svg { width: 24px; height: 24px; }
@media (max-height: 960px) {
  .desktop-window .empty-starter { gap: 6px; }
  .desktop-window .starter-chips { margin-top: 6px; }
  .desktop-window .starter-chip { padding-block: 10px; }
  .desktop-window .read-only { padding: 8px 0; }
}
.empty-starter h3 { margin: 0; font-size: 21px; font-weight: 600; line-height: 28px; overflow-wrap: anywhere; }
.empty-starter > p { max-width: 360px; margin: 0; color: var(--an-muted); font-size: 14px; line-height: 21px; }
.starter-chips { width: 100%; display: grid; gap: 10px; margin-top: 12px; }
.starter-chip {
  display: flex;
  gap: 12px;
  width: 100%;
  min-width: 0;
  align-items: center;
  padding: 13px 15px;
  border: 1px solid var(--an-border);
  border-radius: 18px 18px 4px 18px;
  text-align: left;
  color: var(--an-brand);
  background: var(--an-surface);
  transition: border-color .15s, background-color .15s, transform .1s;
}
.starter-chip span { display: grid; gap: 3px; flex: 1; color: var(--an-ink); overflow-wrap: anywhere; }
.starter-chip strong, .read-only strong, .help-step strong { font-size: 15px; line-height: 21px; font-weight: 600; }
.starter-chip small, .read-only small, .help-step p { color: var(--an-muted); font-size: 13px; line-height: 19px; }
.starter-chip .chip-arrow { width: 17px; color: var(--an-muted); }
.starter-chip:is(:hover, :focus-visible, :active) { background: var(--an-tonal); border-color: var(--an-brand); }
.starter-chip:active { transform: scale(.985); }
.read-only { display: grid; gap: 5px; padding: 12px 0; color: var(--an-brand); }
.read-only strong { display: flex; gap: 6px; align-items: center; justify-content: center; }
.read-only svg { width: 16px; height: 16px; }
.read-only:hover strong { text-decoration: underline; text-underline-offset: 3px; }
.starter-help {
  width: min(392px, 100% - 32px);
  max-height: calc(100dvh - 32px);
  margin: auto;
  padding: 0;
  color: var(--an-ink);
  background: var(--an-panel);
  border: 1px solid var(--an-border);
  border-radius: 16px;
  box-shadow: 0 12px 52px #100a0629;
}
.starter-help::backdrop { background: rgb(12 9 7 / 54%); }
.starter-help > div { padding: 16px; }
.help-step { display: flex; align-items: flex-start; gap: 12px; margin-top: 20px; }
.help-step svg { color: var(--an-brand); margin-top: 2px; }
.help-step p { margin: 4px 0 0; }

.msg-row {
  display: flex;
  flex-direction: column;
}
.msg-row.from-user {
  align-items: flex-end;
}
.user-bubble {
  max-width: 82%;
  padding: 10px 14px;
  border-radius: 18px 18px 4px 18px;
  background: var(--an-user-bubble);
  color: var(--an-ink);
  font-size: 13.5px;
  line-height: 1.55;
}
.user-bubble p {
  margin: 0;
  overflow-wrap: anywhere;
}
.bubble-meta {
  font-size: 11px;
  color: var(--an-muted);
  margin-bottom: 3px;
}

.system-receipt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 14px;
  border-radius: 12px;
  border: 1px solid rgba(16, 185, 129, 0.35);
  background: rgba(16, 185, 129, 0.09);
  font-size: 12.5px;
  line-height: 1.5;
}
.receipt-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--an-green);
  margin-top: 5px;
  flex-shrink: 0;
}
.system-receipt strong {
  display: block;
  color: #047857;
}
.dark .system-receipt strong {
  color: #6ee7b7;
}
.system-receipt p {
  margin: 2px 0 0;
  color: var(--an-ink);
}

.agent-card {
  width: 100%;
  padding: 14px 16px;
  border-radius: 16px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.agent-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.agent-card-head span {
  color: var(--an-muted);
  font-size: 11.5px;
}
.live-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--an-tonal);
  color: var(--an-brand) !important;
  font-weight: 600;
}

.thinking-box {
  border-radius: 11px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  padding: 8px 11px;
}
.thinking-toggle {
  width: 100%;
  border: 0;
  background: transparent;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--an-muted);
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
}
.think-label i {
  color: var(--an-brand);
  font-style: normal;
  margin-right: 4px;
}
.thinking-list {
  margin: 7px 0 2px;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--an-muted);
}

.tool-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tool-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  font-size: 11.5px;
  max-width: 100%;
}
.tool-ok {
  color: var(--an-green);
  font-style: normal;
  font-weight: 800;
}
.tool-pill code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--an-muted);
  overflow-wrap: anywhere;
}
.tool-pill small {
  color: var(--an-muted);
}

.agent-text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.delivery-card {
  position: relative;
  width: 100%;
  text-align: left;
  padding: 13px 14px;
  border-radius: 13px;
  border: 1px solid color-mix(in srgb, var(--an-brand) 30%, var(--an-border));
  background: color-mix(in srgb, var(--an-brand) 5%, var(--an-surface));
  color: var(--an-ink);
  display: flex;
  flex-direction: column;
  gap: 5px;
  cursor: pointer;
  transition: border-color 0.15s, transform 0.15s;
}
.delivery-card:hover {
  border-color: var(--an-brand);
  transform: translateY(-1px);
}
.deliv-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
}
.deliv-tag {
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--an-brand);
  color: var(--an-on-brand);
  font-weight: 700;
}
.deliv-pass {
  color: #047857;
  font-weight: 650;
}
.dark .deliv-pass {
  color: #6ee7b7;
}
.delivery-card strong {
  font-size: 13.5px;
}
.delivery-card p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--an-muted);
}
.deliv-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
  font-size: 12px;
}
.deliv-foot code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--an-muted);
}
.deliv-action {
  color: var(--an-brand);
  font-weight: 650;
}

/* Composer */
.composer {
  margin: 0 14px 14px;
  padding: 12px 12px 8px;
  border-radius: 20px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  display: grid;
  gap: 8px;
}
.composer:focus-within { border-color: var(--an-brand); }
.composer textarea {
  width: 100%;
  min-width: 0;
  min-height: 24px;
  max-height: 105px;
  field-sizing: content;
  resize: none;
  border: 0;
  padding: 0 3px;
  outline: none;
  background: transparent;
  color: var(--an-ink);
  font: inherit;
  font-size: 14px;
  line-height: 21px;
}
.composer textarea::placeholder { color: var(--an-muted); }
.composer-bar, .composer-pills { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.composer-bar { justify-content: space-between; }
.composer-pills { flex: 1; color: var(--an-muted); font-size: 12px; line-height: 18px; }
.mini-pill { padding: 4px 9px; border-radius: 30px; background: var(--an-chrome); }
.send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 0 14px;
  min-height: 40px;
  border-radius: 20px;
  background: var(--an-brand);
  color: var(--an-on-brand);
  font-size: 14px;
  font-weight: 600;
}
.send-btn svg { width: 16px; height: 16px; }
.send-btn:disabled { color: var(--an-muted); background: var(--an-chrome); opacity: .7; cursor: not-allowed; }

/* ==================== WAR ROOM ==================== */
.warroom {
  overflow-y: auto;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1;
}
.war-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.war-head strong {
  font-size: 15px;
}
.war-head p {
  margin: 2px 0 0;
  font-size: 12.5px;
  color: var(--an-muted);
}
.war-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.stat-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  font-size: 12px;
  font-weight: 600;
}
.stat-chip.ok {
  border-color: rgba(16, 185, 129, 0.35);
  color: #047857;
}
.dark .stat-chip.ok {
  color: #6ee7b7;
}

.relay-stage {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 0.9fr) minmax(0, 1fr);
  gap: 12px;
  align-items: center;
  padding: 18px 14px;
  border-radius: 16px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
}
.relay-node {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 4px;
  padding: 14px 10px;
  border-radius: 14px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  transition: border-color 0.2s, box-shadow 0.2s;
}
.relay-node.is-active-target {
  border-color: var(--an-green);
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16);
}
.relay-node strong { font-size: 13.5px; }
.relay-node small { font-size: 11.5px; color: var(--an-muted); }
.node-host {
  font-size: 11px;
  color: var(--an-muted);
}
.node-badge {
  margin-top: 4px;
  font-size: 11px;
  font-weight: 650;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--an-tonal);
  color: var(--an-brand);
}
.relay-link {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.relay-svg {
  width: 100%;
  max-width: 180px;
  height: 36px;
}
.relay-track {
  stroke: var(--an-border);
  stroke-width: 3;
  stroke-dasharray: 5 5;
}
.relay-pulse {
  stroke: var(--an-brand);
  stroke-width: 3.5;
  stroke-dasharray: 28 160;
  stroke-dashoffset: 188;
  opacity: 0.25;
}
.relay-pulse.is-flowing {
  opacity: 1;
  animation: relay-flow 1.1s linear infinite;
}
.relay-arrow {
  fill: var(--an-brand);
}
.relay-caption {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--an-muted);
  text-align: center;
}

.relay-cta-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
}
.relay-cta-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.relay-cta-copy strong { font-size: 13.5px; }
.relay-cta-copy span { font-size: 12.5px; color: var(--an-muted); }
.handoff-btn {
  position: relative;
  padding: 10px 16px;
  border-radius: 11px;
  border: 0;
  background: var(--an-brand);
  color: var(--an-on-brand);
  font-size: 13px;
  font-weight: 650;
  cursor: pointer;
  flex-shrink: 0;
}
.handoff-btn.is-done {
  background: var(--an-green);
}
.handoff-btn.full {
  width: 100%;
}
.handoff-btn:disabled {
  opacity: 0.72;
  cursor: wait;
}

.war-board {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.war-board.single {
  grid-template-columns: minmax(0, 1fr);
}
.war-task-card {
  padding: 12px 14px;
  border-radius: 13px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.wt-top {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
}
.wt-prio {
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(239, 68, 68, 0.14);
  color: #dc2626;
  font-weight: 700;
  font-size: 11px;
}
.dark .wt-prio { color: #fca5a5; }
.wt-id {
  color: var(--an-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.wt-state {
  margin-left: auto;
  font-size: 11px;
  font-weight: 650;
  color: var(--an-brand);
}
.wt-state.is-done {
  color: var(--an-green);
}
.war-task-card h4 {
  margin: 0;
  font-size: 13px;
  line-height: 1.4;
}
.wt-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
  color: var(--an-muted);
}
.wt-tags {
  display: flex;
  gap: 5px;
}
.wt-tags span {
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--an-canvas);
  border: 1px solid var(--an-border);
}

/* Right Inspector */
.inspector-col {
  overflow-y: auto;
  border-left: 1px solid var(--an-border);
  background: var(--an-sidebar);
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.insp-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border-bottom: 1px solid var(--an-border);
  padding: 6px;
  gap: 4px;
}
.insp-tabs button {
  border: 0;
  border-radius: 8px;
  padding: 6px 4px;
  background: transparent;
  color: var(--an-muted);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.insp-tabs button.is-active {
  background: var(--an-surface);
  color: var(--an-ink);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
}
.insp-body {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.insp-section-title {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--an-muted);
}
.insp-card {
  padding: 10px 11px;
  border-radius: 12px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.insp-card-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.insp-card strong {
  font-size: 12.5px;
  line-height: 1.4;
}
.insp-card small {
  font-size: 11.5px;
  color: var(--an-muted);
}
.profile-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 10px;
  border-radius: 12px;
  background: var(--an-surface);
  border: 1px solid var(--an-border);
}
.profile-hero small {
  font-size: 12px;
  color: var(--an-muted);
}
.insp-kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
}
.insp-kv span { color: var(--an-muted); }
.insp-kv code {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.skill-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.skill-chips span {
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  font-size: 11.5px;
}
.rules-list {
  margin: 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--an-ink);
}

/* ==================== MODAL / SHEET ==================== */
.modal-backdrop {
  position: absolute;
  inset: 0;
  background: rgb(18 13 9 / 52%);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 20;
}
.modal-card {
  line-height: 1.4;
  width: 100%;
  max-width: 510px;
  max-height: 100%;
  overflow-y: auto;
  padding: 20px;
  border-radius: 18px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  color: var(--an-ink);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.35);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.modal-kicker {
  font-size: 11.5px;
  font-weight: 650;
  color: var(--an-brand);
}
.modal-head h3 {
  margin: 2px 0 0;
  font-size: 17px;
  font-weight: 700;
}

.modal-close {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  margin: -8px 0;
  flex-shrink: 0;
  border-radius: 50%;
  color: var(--an-muted);
  font-size: 22px;
}
.modal-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.modal-section label {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--an-muted);
}
.role-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.role-option {
  padding: 10px;
  border-radius: 12px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  color: var(--an-ink);
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: pointer;
}
.role-option strong { font-size: 12.5px; }
.role-option small { font-size: 11px; line-height: 1.4; color: var(--an-muted); }
.role-option.is-selected {
  border-color: var(--an-brand);
  background: var(--an-tonal);
}
.preset-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.preset-option {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 12px;
  border-radius: 12px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  color: var(--an-ink);
  text-align: left;
  cursor: pointer;
}
.preset-option.is-selected {
  border-color: var(--an-brand);
  background: var(--an-tonal);
}
.preset-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.preset-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.preset-top strong { font-size: 13px; }
.preset-badge {
  font-size: 10.5px;
  font-weight: 650;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}
.dark .preset-badge { color: #6ee7b7; }
.preset-copy small {
  font-size: 11.5px;
  color: var(--an-muted);
  overflow-wrap: anywhere;
}
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}
.btn-cancel {
  padding: 9px 14px;
  border-radius: 10px;
  border: 1px solid var(--an-border);
  background: transparent;
  color: var(--an-muted);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.btn-confirm {
  position: relative;
  padding: 9px 18px;
  border-radius: 10px;
  border: 0;
  background: var(--an-brand);
  color: var(--an-on-brand);
  font-size: 13.5px;
  font-weight: 650;
  cursor: pointer;
}
/* ==================== MOBILE SHELL ==================== */
.mobile-shell .modal-backdrop { padding: 10px; }
.mobile-shell .modal-card { padding: 14px; }
.mobile-shell .role-option { padding: 8px 4px; align-items: center; text-align: center; }
.mobile-shell .role-option small, .mobile-shell .btn-cancel { display: none; }
.mobile-shell .btn-confirm { width: 100%; }
.mobile-shell .preset-option { padding: 9px; }
.mobile-shell .mobile-topbar { padding-block: 7px; }
.mobile-shell .mobile-top-left { line-height: 1.2; }
.mobile-shell .chat-stream.is-empty { padding-block: 46px 12px; }
.mobile-shell .composer {
  margin: 0;
  padding: 0 12px 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: end;
}
.mobile-shell .composer-bar { display: contents; }
.mobile-shell .composer-pills {
  grid-area: 1 / 1 / 2 / -1;
  padding-block: 6px;
  border-bottom: 1px solid var(--an-border);
}
.mobile-shell .composer textarea {
  min-height: 44px;
  font-size: 16px;
  padding: 10px 12px;
  border-radius: 13px;
  border: 1px solid var(--an-border);
  background: var(--an-chrome);
}
.mobile-shell .composer textarea:focus { border-color: var(--an-brand); box-shadow: 0 0 0 1px var(--an-brand); }
.mobile-shell .send-btn svg { display: none; }
.mobile-shell .agent-card { padding: 12px; }
.mobile-shell .message-list { padding: 12px; }
.mobile-shell .tool-pill code { display: none; }
.mobile-shell .send-btn { min-height: 44px; border-radius: 12px; }
.mobile-shell .mobile-tabbar button { min-height: 44px; }
.mobile-shell .roster-col { overflow-y: auto; height: 100%; }
.modal-foot button { min-height: 44px; }
.modal-section, .modal-foot, .modal-head { flex-shrink: 0; }
.mobile-shell {
  position: relative;
  width: 100%;
  max-width: 396px;
  margin: 0 auto;
  border-radius: 30px;
  border: 6px solid #1e2430;
  background: var(--an-canvas);
  color: var(--an-ink);
  box-shadow: 0 24px 60px -24px rgba(15, 23, 42, 0.36);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  height: clamp(694px, 88svh, 810px);
}
.mobile-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px 4px;
  font-size: 11px;
  font-weight: 650;
  background: var(--an-chrome);
}
.mobile-notch {
  width: 72px;
  height: 16px;
  border-radius: 999px;
  background: #11151d;
}
.mobile-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  background: var(--an-surface);
  border-bottom: 1px solid var(--an-border);
}
.mobile-top-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.mobile-top-left strong {
  display: block;
  font-size: 16px;
  line-height: 1.25;
}
.mobile-top-left small { display: block; font-size: 12px; margin-top: 2px; }
.mobile-top-left small.st-online { color: var(--an-green); }
.mobile-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.mobile-warroom {
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mobile-relay-pair {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  padding: 12px;
  border-radius: 14px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
}
.m-node {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  text-align: center;
}
.m-node strong { font-size: 12.5px; }
.m-node small { font-size: 11px; color: var(--an-muted); }
.m-arrow {
  font-size: 20px;
  font-weight: 700;
  color: var(--an-brand);
}
.m-arrow.is-flowing {
  animation: dot-blink 0.6s infinite alternate;
}
.mobile-tabbar {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  border-top: 1px solid var(--an-border);
  background: var(--an-surface);
  padding: 6px;
  gap: 4px;
}
.mobile-tabbar button {
  position: relative;
  border: 0;
  border-radius: 10px;
  padding: 9px 4px;
  background: transparent;
  color: var(--an-muted);
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
}
.mobile-tabbar button.is-active {
  background: var(--an-tonal);
  color: var(--an-brand);
}

/* The ring and pointer are visual only. The target remains the actual button. */
.spotlight {
  pointer-events: none;
  position: absolute;
  z-index: 25;
  outline: 2px solid var(--an-brand);
  box-shadow: 0 0 0 5px color-mix(in srgb, var(--an-brand) 14%, transparent);
  transition: top .2s ease, left .2s ease, width .2s ease, height .2s ease, border-radius .2s ease;
}
.spotlight svg {
  position: absolute;
  bottom: -13px;
  right: 0;
  width: 22px;
  height: 26px;
  fill: var(--an-brand);
  stroke: var(--an-surface);
  stroke-width: 1.8px;
  stroke-linejoin: round;
  filter: drop-shadow(0 2px 2px #180c0233);
  animation: pointer-hint 1.7s ease-in-out infinite;
}
@keyframes pointer-hint {
  0%, 100% { transform: translate(2px, 3px); }
  50% { transform: translate(-1px, -1px); }
}
@keyframes dot-blink {
  from { opacity: 0.45; }
  to { opacity: 1; }
}
@keyframes relay-flow {
  from { stroke-dashoffset: 188; }
  to { stroke-dashoffset: 0; }
}

/* ==================== RESPONSIVE SAFETY (ZERO OVERFLOW) ==================== */
@media (max-width: 1120px) {
  .win-body {
    grid-template-columns: 56px 210px minmax(0, 1fr);
  }
  .ghost-mini, .rail-inspector, .inspector-col {
    display: none;
  }
}
@media (min-width: 701px) and (max-width: 880px) {
  .win-body { grid-template-columns: 54px 176px minmax(0, 1fr); min-height: 604px; }
  .roster-pill, .emp-top small { display: none; }
  .relay-stage { padding: 12px 8px; gap: 6px; }
  .relay-node { padding-inline: 6px; overflow-wrap: anywhere; }
}
@media (max-width: 700px) {
  .win-body {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
    grid-template-rows: auto;
  }
  .win-body .center-pane { height: 645px; }
  .icon-rail {
    flex-direction: row;
    justify-content: space-around;
    border-right: 0;
    border-bottom: 1px solid var(--an-border);
    padding: 6px;
  }
  .rail-spacer,
  .rail-ver {
    display: none;
  }
  .rail-btn {
    width: auto;
    flex-direction: row;
    padding: 6px 10px;
    font-size: 12px;
  }
  .roster-col {
    border-right: 0;
    border-bottom: 1px solid var(--an-border);
  }
  .win-actions, .win-hub-pill, .roster-pill, .win-body .emp-sub, .win-body .emp-top small { display: none; }
  .win-body .roster-col {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
  }
  .roster-head { padding: 6px 10px; border: 0; }
  .win-body .roster-filters { margin: 0 8px; }
  .win-body .roster-list {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    padding: 2px 6px 6px;
  }
  .win-body .emp-row { padding: 4px; min-width: 0; gap: 3px; flex-direction: column; }
  .win-body .emp-info { max-width: 100%; }
  .win-body .emp-top { font-size: 12px; }
  .win-body .chat-head-right { display: none; }
  .relay-stage {
    grid-template-columns: minmax(0, 1fr);
  }
  .war-board {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 540px) {
  .mobile-shell {
    border-width: 2px;
    border-radius: 22px;
    max-width: 100%;
  }
}
@media (max-width: 460px) {
  .role-option small { display: none; }
  .mobile-shell .starter-chip { padding-inline: 12px; gap: 10px; }
  .role-option { padding: 8px 4px; text-align: center; align-items: center; }
  .desktop-window .modal-backdrop { padding: 10px; }
  .desktop-window .modal-card { padding: 14px; }
  .role-option strong { overflow-wrap: anywhere; }
}
@media (max-width: 380px) {
  .mobile-shell .starter-chip { padding-block: 9px; }
  .mobile-shell .empty-starter { gap: 6px; }
  .mobile-shell .starter-chips { margin-top: 6px; }
  .mobile-shell .read-only { padding: 8px 0; }
  .mobile-shell .chat-stream.is-empty { padding-block: 26px 10px; }
}
</style>
