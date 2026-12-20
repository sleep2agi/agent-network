<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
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
  hasCreatedEmployee: boolean
}>()

const emit = defineEmits<{
  (e: 'open-create'): void
  (e: 'close-create'): void
  (e: 'select-role', id: string): void
  (e: 'select-preset', id: string): void
  (e: 'confirm-create'): void
  (e: 'select-employee', id: string): void
  (e: 'send-prompt', promptText: string): void
  (e: 'click-delivery'): void
  (e: 'switch-view', view: StageView): void
  (e: 'trigger-handoff'): void
}>()

const zh = computed(() => props.lang !== 'en')
const t = (cn: string, en: string) => (zh.value ? cn : en)
const desktopVer = String(fallback.version || '').replace(/^v/, '')

const rosterFilter = ref<'all' | 'working'>('all')
const inspectorTab = ref<InspectorTab>('tasks')
const mobilePanel = ref<'chat' | 'roster' | 'inspector'>('chat')
const composerDraft = ref('')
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
    activeMessages.value.length,
    props.streamThinkingCount,
    props.streamToolCount,
    props.streamShowReply,
  ],
  async () => {
    await nextTick()
    if (chatStreamEl.value) {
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
  if (rt === 'agy') return 'Antigravity'
  return 'OpenCode V2'
}

function statusText(status: TourEmployee['status']) {
  if (status === 'connecting') return t('连接中…', 'Connecting…')
  if (status === 'working') return t('工作中', 'Working')
  if (status === 'reviewing') return t('验收中', 'Reviewing')
  if (status === 'done') return t('已验收', 'Verified')
  return t('在线', 'Online')
}

function submitComposer() {
  const fallback = zh.value ? STARTER_PROMPTS[0].promptZh : STARTER_PROMPTS[0].promptEn
  const text = composerDraft.value.trim() || fallback
  composerDraft.value = ''
  emit('send-prompt', text)
}

function handleStarterClick(promptZh: string, promptEn: string) {
  emit('send-prompt', zh.value ? promptZh : promptEn)
}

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
  () => props.employees.find((e) => e.id === 'new-agent') ?? props.employees[0],
)
const reviewerEmployee = computed(
  () => props.employees.find((e) => e.id === 'qa-design') ?? props.employees[props.employees.length - 1],
)
</script>

<template>
  <div :class="['stage-outer', `frame-${deviceFrame}`]">
    <!-- ==================== DESKTOP WINDOW REPLICA ==================== -->
    <div v-if="deviceFrame === 'desktop'" class="desktop-window" role="region" :aria-label="t('ANet 桌面客户端模拟窗口', 'ANet Desktop Client Simulator')">
      <!-- macOS-style Window Bar -->
      <header class="win-chrome">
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

      <div class="win-body">
        <!-- Far-left Icon Rail (1:1 ANet) -->
        <aside class="icon-rail" :aria-label="t('客户端导航栏', 'Client navigation')">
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
            <span v-if="isHotspot('nav-warroom')" class="hotspot-tag">{{ t('点这里', 'Click') }}</span>
          </button>
          <button
            type="button"
            class="rail-btn"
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
        <aside class="roster-col" :aria-label="t('数字员工列表', 'Digital employee roster')">
          <div class="roster-head">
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
              <span v-if="isHotspot('add-employee')" class="hotspot-tag below">{{ t('点 + 招人', 'Click +') }}</span>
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
        <div class="center-pane">
          <!-- CHAT VIEW -->
          <template v-if="stageView === 'chat' && activeEmployee">
            <header class="chat-head">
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
                    {{ statusText(activeEmployee.status) }} · {{ zh ? activeEmployee.hostZh : activeEmployee.hostEn }}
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

            <div ref="chatStreamEl" class="chat-stream" role="log" aria-live="polite">
              <!-- Empty state with starter prompt chips (Act 2) -->
              <div v-if="activeMessages.length === 0" class="empty-starter">
                <div class="starter-avatar" :style="{ '--av-color': activeEmployee.accent }">
                  {{ activeEmployee.initials }}
                </div>
                <h3>
                  {{
                    zh
                      ? `${activeEmployee.alias} 已就绪，给 TA 派第一条任务`
                      : `${activeEmployee.alias} is online — send your first task`
                  }}
                </h3>
                <p>
                  {{
                    t(
                      '已绑定一键开箱模型预设与本机代码上下文。点击下方推荐任务，立即观察实时 Thinking 过程与工具调用。',
                      'Connected with your 1-click model preset and local repo context. Pick a starter task below to stream live Thinking and tool calls.',
                    )
                  }}
                </p>
                <div class="starter-chips">
                  <button
                    v-for="(sp, idx) in STARTER_PROMPTS"
                    :key="sp.id"
                    type="button"
                    :data-tour-target="idx === 0 ? 'starter-chip' : undefined"
                    :class="['starter-chip', { 'is-hotspot': idx === 0 && isHotspot('starter-chip') }]"
                    @click="handleStarterClick(sp.promptZh, sp.promptEn)"
                  >
                    <span class="chip-arrow">✦</span>
                    <span>{{ zh ? sp.titleZh : sp.titleEn }}</span>
                    <span v-if="idx === 0 && isHotspot('starter-chip')" class="hotspot-tag">{{ t('点此派单', 'Click to send') }}</span>
                  </button>
                </div>
              </div>

              <!-- Messages -->
              <template v-else>
                <div
                  v-for="msg in activeMessages"
                  :key="msg.id"
                  :class="['msg-row', `from-${msg.sender}`]"
                >
                  <div v-if="msg.sender === 'user'" class="user-bubble">
                    <div class="bubble-meta">{{ msg.author }} · {{ msg.time }}</div>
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
                        {{ t('实时推理中…', 'Streaming…') }}
                      </span>
                    </div>

                    <!-- Collapsible Thinking Stream -->
                    <div v-if="msg.thinkingZh?.length" class="thinking-box">
                      <button type="button" class="thinking-toggle" @click="toggleThinking(msg.id)">
                        <span class="think-label">
                          <i>✦</i>
                          {{ t('Thinking · 思考过程', 'Thinking · Reasoning') }}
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
                      <span v-if="msg.delivery.canHandoff && isHotspot('delivery-card')" class="hotspot-tag">
                        {{ t('点击继续', 'Click next') }}
                      </span>
                    </button>
                  </article>
                </div>
              </template>
            </div>

            <!-- Composer Bar (1:1 ANet) -->
            <form class="composer" @submit.prevent="submitComposer">
              <input
                v-model="composerDraft"
                type="text"
                :placeholder="zh ? `给 ${activeEmployee.alias} 发任务…` : `Message ${activeEmployee.alias}…`"
                :aria-label="t('输入任务指令', 'Message agent')"
              />
              <div class="composer-bar">
                <div class="composer-pills">
                  <span class="mini-pill">{{ activeEmployee.model }}</span>
                  <span class="mini-pill">✦ Thinking</span>
                </div>
                <button type="submit" class="send-btn">
                  ↑ {{ t('发送', 'Send') }}
                </button>
              </div>
            </form>
          </template>

          <!-- WAR ROOM VIEW (Act 3) -->
          <div v-else class="warroom">
            <header class="war-head">
              <div>
                <strong>{{ t('协同作战台 · 团队全景', 'War Room · Team Relay') }}</strong>
                <p>{{ t('跨机器数字员工实时在岗出勤与接力派单闭环', 'Live attendance & cross-agent task handoff across machines') }}</p>
              </div>
              <div class="war-stats">
                <span class="stat-chip ok">
                  <i class="pulse-dot" />
                  {{ t(`在岗 ${onlineCount}/${employees.length}`, `Online ${onlineCount}/${employees.length}`) }}
                </span>
                <span class="stat-chip">
                  {{
                    handoffPhase === 'done'
                      ? t('回执已闭环 ✓', 'Receipt closed ✓')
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
                <span class="node-badge">{{ t('产出 PR #4435', 'Built PR #4435') }}</span>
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
                        ? t('派单脉冲传输中…', 'Dispatching task…')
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
                <strong>{{ t('PR #4435 · 修复登录网关偶发 502', 'PR #4435 · Fix sign-in 502 backoff') }}</strong>
                <span>
                  {{
                    handoffPhase === 'done'
                      ? t('QA-Design 已完成 1440×900 与 390×844 走查，结构化回执已写回 Fullstack-Dev 会话。', 'QA-Design verified desktop & mobile viewports and posted the closed-loop receipt back to Fullstack-Dev.')
                      : t('一键把研发产出转交 QA-Design 验收，结果自动回传原会话。', 'Hand off engineering output to QA-Design; receipt returns automatically to the original chat.')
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
                :disabled="handoffPhase === 'dispatching' || handoffPhase === 'reviewing'"
                @click="emit('trigger-handoff')"
              >
                {{
                  handoffPhase === 'done'
                    ? t('再次演示接力', 'Replay handoff')
                    : handoffPhase === 'idle'
                      ? t('一键转交派单给 QA-Design', 'Hand off to QA-Design')
                      : t('验收流转中…', 'Relaying…')
                }}
                <span v-if="isHotspot('dispatch-handoff')" class="hotspot-tag">
                  {{ t('点此转交', 'Click relay') }}
                </span>
              </button>
            </div>

            <!-- Kanban / Receipt Cards -->
            <div class="war-board">
              <article v-for="task in WARROOM_TASKS" :key="task.id" class="war-task-card">
                <div class="wt-top">
                  <span class="wt-prio">{{ task.priority }}</span>
                  <span class="wt-id">{{ task.id }}</span>
                  <span :class="['wt-state', { 'is-done': task.id === '#4435' && handoffPhase === 'done' }]">
                    {{
                      task.id === '#4435' && handoffPhase === 'done'
                        ? t('回执闭环', 'Verified')
                        : t('进行中', 'In progress')
                    }}
                  </span>
                </div>
                <h4>{{ zh ? task.titleZh : task.titleEn }}</h4>
                <div class="wt-meta">
                  <span>{{ task.owner }} → {{ task.reviewer }}</span>
                  <div class="wt-tags">
                    <span v-for="tag in (zh ? task.tagsZh : task.tagsEn)" :key="tag">{{ tag }}</span>
                  </div>
                </div>
              </article>
            </div>
          </div>
        </div>

        <!-- Right Inspector Panel -->
        <aside class="inspector-col" :aria-label="t('右侧任务与员工名片', 'Tasks and employee inspector')">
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
                  task.id === '#4435' && handoffPhase === 'done'
                    ? t('✓ QA-Design 已回执确认', '✓ Signed off by QA-Design')
                    : `${task.owner} · ${task.reviewer}`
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

      <!-- Act 1 Modal: New Digital Employee (Inside Desktop Frame) -->
      <div v-if="createModalOpen" class="modal-backdrop" role="dialog" aria-modal="true" :aria-label="t('新建数字员工', 'Create Digital Employee')">
        <div class="modal-card">
          <div class="modal-head">
            <div>
              <span class="modal-kicker">{{ t('向导式创建 · 30 秒上线', 'Guided Setup · Ready in 30s') }}</span>
              <h3>{{ t('招入首位数字员工', 'Add your first digital employee') }}</h3>
            </div>
            <button type="button" class="modal-close" :aria-label="t('关闭', 'Close')" @click="emit('close-create')">×</button>
          </div>

          <div class="modal-section">
            <label>{{ t('1. 选择岗位角色', '1. Pick a role') }}</label>
            <div class="role-grid">
              <button
                v-for="role in ROLE_OPTIONS"
                :key="role.id"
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
            <label>{{ t('2. 一键开箱模型预设（免配 Key）', '2. Model preset (zero-key ready)') }}</label>
            <div class="preset-list">
              <button
                v-for="(preset, idx) in MODEL_PRESETS"
                :key="preset.id"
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
                  <small>{{ zh ? preset.noteZh : preset.noteEn }} · <code>{{ preset.model }}</code></small>
                </div>
                <span v-if="idx === 0 && isHotspot('preset-ready')" class="hotspot-tag">
                  {{ t('选此预设', 'Pick preset') }}
                </span>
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
              {{ t('创建并上线', 'Create & Go Online') }}
              <span v-if="isHotspot('confirm-create')" class="hotspot-tag">{{ t('点此创建', 'Create') }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- ==================== MOBILE CLIENT VIEW REPLICA ==================== -->
    <div v-else class="mobile-shell" role="region" :aria-label="t('ANet 手机客户端模拟视图', 'ANet Mobile Client Simulator')">
      <div class="mobile-statusbar" aria-hidden="true">
        <span>9:41</span>
        <span class="mobile-notch" />
        <span>5G · 100%</span>
      </div>

      <header class="mobile-topbar">
        <div class="mobile-top-left">
          <img src="/network/mark.svg" alt="" class="win-logo" />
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
            <small>
              {{
                stageView === 'warroom'
                  ? t(`在岗 ${onlineCount}/${employees.length}`, `Online ${onlineCount}/${employees.length}`)
                  : statusText(activeEmployee?.status ?? 'online')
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
          <span v-if="isHotspot('add-employee')" class="hotspot-tag below">{{ t('点 +', 'Click +') }}</span>
        </button>
      </header>

      <div class="mobile-body">
        <!-- Mobile Roster Panel -->
        <div v-if="stageView === 'chat' && mobilePanel === 'roster'" class="mobile-roster">
          <button
            v-for="emp in employees"
            :key="emp.id"
            type="button"
            :class="['emp-row', { 'is-selected': emp.id === activeEmployeeId }]"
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

        <!-- Mobile War Room -->
        <div v-else-if="stageView === 'warroom'" class="mobile-warroom">
          <div class="mobile-relay-pair">
            <div class="m-node">
              <span class="emp-avatar sm" :style="{ '--av-color': primaryEmployee.accent }">
                {{ primaryEmployee.initials }}
                <i :class="['status-dot', `st-${primaryEmployee.status}`]" />
              </span>
              <strong>{{ primaryEmployee.alias }}</strong>
              <small>{{ t('PR #4435', 'PR #4435') }}</small>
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
            :disabled="handoffPhase === 'dispatching' || handoffPhase === 'reviewing'"
            @click="emit('trigger-handoff')"
          >
            {{
              handoffPhase === 'done'
                ? t('回执已闭环 ✓（点击重演）', 'Receipt closed ✓ (Replay)')
                : handoffPhase === 'idle'
                  ? t('一键转交派单给 QA-Design', 'Hand off to QA-Design')
                  : t('验收流转中…', 'Relaying…')
            }}
            <span v-if="isHotspot('dispatch-handoff')" class="hotspot-tag">{{ t('点此转交', 'Relay') }}</span>
          </button>

          <div class="war-board single">
            <article v-for="task in WARROOM_TASKS" :key="task.id" class="war-task-card">
              <div class="wt-top">
                <span class="wt-prio">{{ task.priority }}</span>
                <span class="wt-id">{{ task.id }}</span>
                <span :class="['wt-state', { 'is-done': task.id === '#4435' && handoffPhase === 'done' }]">
                  {{ task.id === '#4435' && handoffPhase === 'done' ? t('已闭环', 'Verified') : t('进行中', 'Active') }}
                </span>
              </div>
              <h4>{{ zh ? task.titleZh : task.titleEn }}</h4>
              <small>{{ task.owner }} → {{ task.reviewer }}</small>
            </article>
          </div>
        </div>

        <!-- Mobile Chat View -->
        <div v-else class="mobile-chat">
          <div ref="chatStreamEl" class="chat-stream compact" role="log" aria-live="polite">
            <div v-if="activeMessages.length === 0 && activeEmployee" class="empty-starter compact">
              <h3>{{ zh ? `${activeEmployee.alias} 已在线` : `${activeEmployee.alias} is online` }}</h3>
              <p>{{ t('点击推荐任务立即体验流式思考与交付卡片。', 'Tap a starter task to stream Thinking & delivery card.') }}</p>
              <div class="starter-chips">
                <button
                  v-for="(sp, idx) in STARTER_PROMPTS"
                  :key="sp.id"
                  type="button"
                  :data-tour-target="idx === 0 ? 'starter-chip' : undefined"
                  :class="['starter-chip', { 'is-hotspot': idx === 0 && isHotspot('starter-chip') }]"
                  @click="handleStarterClick(sp.promptZh, sp.promptEn)"
                >
                  <span class="chip-arrow">✦</span>
                  <span>{{ zh ? sp.titleZh : sp.titleEn }}</span>
                  <span v-if="idx === 0 && isHotspot('starter-chip')" class="hotspot-tag">{{ t('点此派单', 'Tap') }}</span>
                </button>
              </div>
            </div>

            <template v-else>
              <div v-for="msg in activeMessages" :key="msg.id" :class="['msg-row', `from-${msg.sender}`]">
                <div v-if="msg.sender === 'user'" class="user-bubble">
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
                  </div>
                  <div v-if="msg.thinkingZh?.length" class="thinking-box">
                    <button type="button" class="thinking-toggle" @click="toggleThinking(msg.id)">
                      <span class="think-label"><i>✦</i> {{ t('Thinking 思考流', 'Thinking') }}</span>
                      <span>{{ isThinkingOpen(msg.id) ? '▾' : '▸' }}</span>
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
                  <div v-if="msg.tools?.length" class="tool-pills">
                    <span
                      v-for="tool in msg.tools.slice(0, msg.id === 'act2-reply' ? streamToolCount : 99)"
                      :key="tool.id"
                      class="tool-pill"
                    >
                      <i class="tool-ok">✓</i>
                      <b>{{ zh ? tool.labelZh : tool.labelEn }}</b>
                      <small>{{ tool.duration }}</small>
                    </span>
                  </div>
                  <p v-if="msg.id !== 'act2-reply' || streamShowReply" class="agent-text">
                    {{ zh ? msg.textZh : msg.textEn }}
                  </p>
                  <button
                    v-if="msg.delivery && (msg.id !== 'act2-reply' || streamShowReply)"
                    type="button"
                    :data-tour-target="msg.delivery.canHandoff ? 'delivery-card' : undefined"
                    :class="['delivery-card', { 'is-hotspot': msg.delivery.canHandoff && isHotspot('delivery-card') }]"
                    @click="emit('click-delivery')"
                  >
                    <div class="deliv-top">
                      <span class="deliv-tag">{{ msg.delivery.prTag }}</span>
                      <span class="deliv-pass">{{ zh ? msg.delivery.checksZh : msg.delivery.checksEn }}</span>
                    </div>
                    <strong>{{ zh ? msg.delivery.titleZh : msg.delivery.titleEn }}</strong>
                    <span v-if="msg.delivery.canHandoff && isHotspot('delivery-card')" class="hotspot-tag">{{ t('继续', 'Next') }}</span>
                  </button>
                </article>
              </div>
            </template>
          </div>

          <form class="composer mobile-composer" @submit.prevent="submitComposer">
            <input
              v-model="composerDraft"
              type="text"
              :placeholder="t('发任务给数字员工…', 'Message agent…')"
            />
            <button type="submit" class="send-btn">↑</button>
          </form>
        </div>
      </div>

      <!-- Mobile Bottom Navigation -->
      <nav class="mobile-tabbar" :aria-label="t('手机底部导航', 'Mobile bottom navigation')">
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
          <span v-if="isHotspot('nav-warroom')" class="hotspot-tag">{{ t('点这里', 'Tap') }}</span>
        </button>
      </nav>

      <!-- Mobile Create Sheet -->
      <div v-if="createModalOpen" class="modal-backdrop is-sheet" role="dialog" aria-modal="true">
        <div class="modal-card compact">
          <div class="modal-head">
            <h3>{{ t('招入首位数字员工', 'Add digital employee') }}</h3>
            <button type="button" class="modal-close" @click="emit('close-create')">×</button>
          </div>
          <div class="modal-section">
            <label>{{ t('选择岗位', 'Role') }}</label>
            <div class="role-grid compact">
              <button
                v-for="role in ROLE_OPTIONS"
                :key="role.id"
                type="button"
                :class="['role-option', { 'is-selected': selectedRoleId === role.id }]"
                @click="emit('select-role', role.id)"
              >
                <strong>{{ zh ? role.nameZh : role.nameEn }}</strong>
              </button>
            </div>
          </div>
          <div class="modal-section">
            <label>{{ t('模型预设', 'Model preset') }}</label>
            <div class="preset-list">
              <button
                v-for="(preset, idx) in MODEL_PRESETS"
                :key="preset.id"
                type="button"
                :data-tour-target="idx === 0 ? 'preset-ready' : undefined"
                :class="[
                  'preset-option',
                  { 'is-selected': selectedPresetId === preset.id, 'is-hotspot': idx === 0 && isHotspot('preset-ready') },
                ]"
                @click="emit('select-preset', preset.id)"
              >
                <div class="preset-copy">
                  <div class="preset-top">
                    <strong>{{ zh ? preset.labelZh : preset.labelEn }}</strong>
                    <span class="preset-badge">{{ zh ? preset.badgeZh : preset.badgeEn }}</span>
                  </div>
                </div>
                <span v-if="idx === 0 && isHotspot('preset-ready')" class="hotspot-tag">{{ t('点此选定', 'Pick') }}</span>
              </button>
            </div>
          </div>
          <div class="modal-foot">
            <button
              type="button"
              data-tour-target="confirm-create"
              :class="['btn-confirm full', { 'is-hotspot': isHotspot('confirm-create') }]"
              @click="emit('confirm-create')"
            >
              {{ t('创建并上线', 'Create & Go Online') }}
              <span v-if="isHotspot('confirm-create')" class="hotspot-tag">{{ t('创建', 'Create') }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.stage-outer {
  --an-canvas: #f5f3ee;
  --an-surface: #fbfaf7;
  --an-chrome: #efede8;
  --an-sidebar: #f3f1ec;
  --an-border: rgba(15, 23, 42, 0.1);
  --an-user-bubble: #dfe4ee;
  --an-ink: #171a21;
  --an-muted: #5d6472;
  --an-brand: #2563eb;
  --an-green: #10b981;
  --an-amber: #f59e0b;
  --an-violet: #7c3aed;
  width: 100%;
  max-width: 100%;
}
.dark .stage-outer {
  --an-canvas: #0f141f;
  --an-surface: #161d2c;
  --an-chrome: #121826;
  --an-sidebar: #131a28;
  --an-border: rgba(148, 163, 184, 0.18);
  --an-user-bubble: #1f2e47;
  --an-ink: #eef2f9;
  --an-muted: #98a4b8;
  --an-brand: #60a5fa;
}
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
  min-height: 580px;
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
  background: rgba(37, 99, 235, 0.12);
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
  width: 30px;
  height: 30px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--an-brand) 35%, transparent);
  background: rgba(37, 99, 235, 0.1);
  color: var(--an-brand);
  font-size: 19px;
  line-height: 1;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}
.add-btn:hover {
  background: var(--an-brand);
  color: #fff;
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
  color: var(--av-color);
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
.head-status.st-done { color: #059669; font-weight: 600; }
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
  padding: 18px 18px 12px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow-y: auto;
  max-height: 440px;
}
.chat-stream.compact {
  padding: 14px 12px;
  max-height: 360px;
}

.empty-starter {
  margin: auto 0;
  padding: 20px 14px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.starter-avatar {
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--av-color) 16%, var(--an-surface));
  color: var(--av-color);
  border: 2px solid color-mix(in srgb, var(--av-color) 42%, transparent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  font-size: 16px;
}
.empty-starter h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
}
.empty-starter p {
  margin: 0;
  max-width: 46ch;
  font-size: 13px;
  line-height: 1.55;
  color: var(--an-muted);
}
.starter-chips {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  max-width: 440px;
}
.starter-chip {
  position: relative;
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  padding: 11px 14px;
  border-radius: 13px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  color: var(--an-ink);
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s, transform 0.15s;
}
.starter-chip:hover {
  border-color: var(--an-brand);
  transform: translateY(-1px);
}
.chip-arrow {
  color: var(--an-brand);
  flex-shrink: 0;
}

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
  border-radius: 15px 15px 4px 15px;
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
  background: rgba(37, 99, 235, 0.12);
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
  color: #fff;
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
  padding: 10px 12px;
  border-radius: 15px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.composer input {
  width: 100%;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--an-ink);
  font-size: 13.5px;
}
.composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.composer-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.mini-pill {
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  color: var(--an-muted);
  font-size: 11px;
  font-weight: 600;
}
.send-btn {
  padding: 6px 13px;
  border-radius: 999px;
  border: 0;
  background: var(--an-ink);
  color: var(--an-surface);
  font-size: 12px;
  font-weight: 650;
  cursor: pointer;
}

/* ==================== WAR ROOM ==================== */
.warroom {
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
  background: rgba(37, 99, 235, 0.1);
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
  background: #195ed0;
  color: #fff;
  font-size: 13px;
  font-weight: 650;
  cursor: pointer;
  flex-shrink: 0;
}
.handoff-btn.is-done {
  background: #059669;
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
  color: #059669;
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
  background: rgba(15, 23, 42, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 20;
}
.modal-backdrop.is-sheet {
  align-items: flex-end;
  padding: 10px;
}
.modal-card {
  width: 100%;
  max-width: 540px;
  max-height: 92%;
  overflow-y: auto;
  padding: 20px;
  border-radius: 18px;
  border: 1px solid var(--an-border);
  background: var(--an-surface);
  color: var(--an-ink);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.35);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.modal-card.compact {
  padding: 16px;
  gap: 12px;
}
.modal-head {
  display: flex;
  align-items: flex-start;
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
  width: 28px;
  height: 28px;
  border-radius: 8px;
  border: 1px solid var(--an-border);
  background: transparent;
  color: var(--an-muted);
  font-size: 18px;
  cursor: pointer;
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
  background: rgba(37, 99, 235, 0.08);
}
.preset-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.preset-option {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 11px 12px;
  border-radius: 12px;
  border: 1px solid var(--an-border);
  background: var(--an-canvas);
  color: var(--an-ink);
  text-align: left;
  cursor: pointer;
}
.preset-option.is-selected {
  border-color: var(--an-brand);
  background: rgba(37, 99, 235, 0.08);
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
  background: #195ed0;
  color: #fff;
  font-size: 13.5px;
  font-weight: 650;
  cursor: pointer;
}
.btn-confirm.full {
  width: 100%;
}

/* ==================== MOBILE SHELL ==================== */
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
  min-height: 580px;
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
  font-size: 14px;
  line-height: 1.25;
}
.mobile-top-left small {
  display: block;
  font-size: 11.5px;
  color: var(--an-muted);
}
.mobile-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 430px;
}
.mobile-roster,
.mobile-warroom {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mobile-chat {
  flex: 1;
  display: flex;
  flex-direction: column;
}
.mobile-composer {
  margin: 8px 10px 10px;
  flex-direction: row;
  align-items: center;
  padding: 7px 10px;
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
  background: rgba(37, 99, 235, 0.12);
  color: var(--an-brand);
}

/* ==================== HOTSPOT SPOTLIGHT ==================== */
.is-hotspot {
  z-index: 6;
  outline: 2.5px solid var(--an-brand);
  outline-offset: 2px;
  box-shadow: 0 0 0 6px rgba(37, 99, 235, 0.22) !important;
  animation: hotspot-pulse 1.5s ease-in-out infinite;
}
.hotspot-tag {
  position: absolute;
  top: -11px;
  right: 8px;
  padding: 2px 8px;
  border-radius: 999px;
  background: #195ed0;
  color: #fff;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1.4;
  white-space: nowrap;
  pointer-events: none;
  box-shadow: 0 4px 12px rgba(25, 94, 208, 0.45);
}
.hotspot-tag.below {
  top: auto;
  bottom: -24px;
  right: 0;
}

@keyframes hotspot-pulse {
  0%, 100% { box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.24); }
  50% { box-shadow: 0 0 0 9px rgba(37, 99, 235, 0.1); }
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
  .inspector-col {
    display: none;
  }
}
@media (max-width: 820px) {
  .win-body {
    grid-template-columns: minmax(0, 1fr);
    min-height: 0;
  }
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
  .roster-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .relay-stage {
    grid-template-columns: minmax(0, 1fr);
  }
  .war-board {
    grid-template-columns: minmax(0, 1fr);
  }
  .role-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .mobile-shell {
    border-width: 3px;
    border-radius: 22px;
    max-width: 100%;
  }
}
@media (max-width: 460px) {
  .roster-list {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
