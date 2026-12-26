<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import TourChat from './TourChat.vue'
import TourCreate from './TourCreate.vue'
import { CHAT_TOOLS, DESKTOP_TABS, HOSTS, MOBILE_TABS, TOOLS, avatarFile, hostName, suggestName, type Agent } from './tourData'
import type { Tour } from './useTour'

const { tour } = defineProps<{ tour: Tour }>()
const { t } = tour
const tabs = computed(() => tour.mobile ? MOBILE_TABS : DESKTOP_TABS)
const schedule = { label: t('定时任务', 'Schedules'), icon: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6h5' }
const navigation = {
  agents: { label: t('Agent', 'Agents'), icon: 'M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM2 20a8 6 0 0 1 16 0ZM17 5a3 3 0 0 1 0 6m2 3q3 1 3 5' },
  tasks: { label: t('任务', 'Tasks'), icon: 'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1' },
  scheduled: schedule,
  messages: { label: t('消息', 'Messages'), icon: 'M7 19 3 21l1-5a10 9 0 1 1 3 3ZM8 11h.1m4 0h.1m4 0h.1' },
  server: { label: t('服务器', 'Server'), icon: 'M4 6a8 4 0 1 1 16 0A8 4 0 1 1 4 6Zm0 0v12a8 4 0 0 0 16 0V6M4 12a8 4 0 0 0 16 0' },
  org: { label: t('组织', 'Org'), icon: 'M3 4h6v6H3zM15 4h6v6h-6zM9 16h6v5H9zM6 10v3h12v-3M12 13v3' },
  studio: { label: t('协同作战台', 'Studio'), icon: 'M2 12h5l3-9 4 18 3-9h5' },
  settings: { label: t('设置', 'Settings'), icon: 'M9 5l1-3h4l1 3 3 1 3 1 1 3-2 2 1 4-2 3-4 0-1 3h-4l-1-3-4-1-2-3 1-3-2-3 2-3 3 .5ZM8 12a4 4 0 1 1 8 0 4 4 0 1 1-8 0Z' },
}
const filters = { all: t('全部', 'All'), unread: t('未读', 'Unread'), working: t('进行中', 'In progress') }
const working = (a: Agent) => a.turns.some(turn => turn.waiting)
const status = (a: Agent) => working(a) ? t('工作中', 'Working') : t('在线', 'Online')
const visibleAgents = computed(() => tour.agents.filter(agent => tour.filter === 'all'
  || (tour.filter === 'unread' ? agent.unread > 0 : working(agent))))
const inspector = ref<typeof CHAT_TOOLS[number]>()
const tools = {
  tasks: { label: t('任务', 'Tasks'), icon: 'M3 3h18v18H3zM7 12l4 4 6-9' },
  schedules: schedule,
  rules: { label: t('规则', 'Rules'), icon: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14' },
  skills: { label: t('技能', 'Skills'), icon: 'm9 5 2 6 6 2-6 2-2 6-2-6-6-2 6-2ZM18 1v8m-4-4h8' },
  files: { label: t('文件', 'Files'), icon: 'M2 5h7l3 3h10v12H2zM2 10h20' },
  logs: { label: t('日志', 'Logs'), icon: 'M5 2h10l4 4v16H5ZM9 11h6m-6 5h6' },
}
const board = [
  { label: t('需求池', 'Backlog'), name: '#104 · ' + t('核对发布清单', 'Review launch checklist'), agent: 'QA-Design' },
  { label: t('进行中', 'In progress'), name: '#103 · ' + t('准备发布简报', 'Prepare launch brief'), agent: 'Architect' },
  { label: t('完成', 'Done'), name: '#102 · ' + t('确认发布时间', 'Set launch date'), agent: 'Release-Ops' },
  { label: t('废弃', 'Abandoned') },
]
const assigned = computed(() => board.find(item => item.agent === tour.active.alias))
const projectTasks = ref(false)
watch(() => tour.active, () => { projectTasks.value = false })
const overlay = ref<HTMLElement>()
let opener: HTMLElement | null = null
watch(() => [tour.menu, tour.picking], async ([menu], previous) => {
  if (!menu) {
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    opener = null
    return
  }
  if (!previous[0]) opener = document.activeElement as HTMLElement
  await nextTick()
  overlay.value?.querySelector<HTMLElement>('input, [data-tour-target="forward"]')?.focus({ preventScroll: true })
})
function cycleFocus(event: KeyboardEvent) {
  const fields = overlay.value?.querySelectorAll<HTMLElement>('button, input')
  if (!fields?.length) return
  const first = fields[0], last = fields[fields.length - 1]
  if (document.activeElement === (event.shiftKey ? first : last)) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
  }
}
function armOverlayTap() {
  tour.ignoreReleaseClick = false
}
function guardReleaseClick(event: MouseEvent) {
  if (!tour.ignoreReleaseClick) return
  tour.ignoreReleaseClick = false
  if (event.isTrusted) {
    event.preventDefault()
    event.stopPropagation()
  }
}

// A single ring follows real button bounds, including within the scrolling sheet.
const stageRoot = ref<HTMLElement>()
const spotlight = ref<HTMLElement>()
let observer: ResizeObserver | undefined
let target: HTMLElement | null = null
function positionSpotlight() {
  const el = spotlight.value
  const root = stageRoot.value
  if (!el || !root) return
  const active = tour.guided && tour.target
    ? root.querySelector<HTMLElement>('[data-tour-target="' + tour.target + '"]') : null
  if (active !== target) {
    observer?.disconnect()
    observer?.observe(root)
    target?.classList.remove('is-hotspot')
    target = active
    // The online action or a wrapped line can move a centered chip without resizing it.
    if (active) {
      observer?.observe(active)
      const content = active.closest('.empty-starter, .message-list, .create-form, .roster, .menu-card')
      if (content) observer?.observe(content)
    }
  }
  if (!active) {
    el.hidden = true
    return
  }
  active.classList.add('is-hotspot')
  const rect = active.getBoundingClientRect()
  const frame = root.getBoundingClientRect()
  const pane = active.closest('.chat-stream, .create-pane, .roster-list, .menu-card')?.getBoundingClientRect() ?? frame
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
watch(() => [tour.guided, tour.target, tour.frame, tour.active, tour.createStep, tour.picking,
  tour.filter, tour.form.runtime, tour.form.host, tour.matches], async () => {
  await nextTick()
  positionSpotlight()
  if (target && tour.target !== 'add-employee') {
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
})

// The guide activates the same control as a manual click. Only the phone gesture,
// a suggested name, and page navigation need their own accessibility shortcuts.
function advance() {
  if (tour.target === 'read-reply') return tour.jump(4)
  if (tour.target === 'reply-menu' && tour.mobile) {
    if (tour.latestReply) tour.openMenu(tour.latestReply)
    return
  }
  if (tour.target === 'node-name') {
    if (!tour.form.name.trim()) {
      tour.form.name = suggestName(tour.form.runtime, tour.agents)
      tour.form.edited = true
    }
    tour.form.touched = true
    target?.focus()
    return
  }
  if (tour.target === 'composer') {
    target?.focus()
    return
  }
  if (tour.target === 'reset-search') {
    tour.search = ''
    return
  }
  target?.click()
}
defineExpose({ advance })
</script>

<template>
  <div ref="stageRoot" class="stage-outer" :class="'frame-' + tour.frame" @scroll.capture="positionSpotlight" @toggle.capture="positionSpotlight">
    <div :class="tour.mobile ? 'mobile-shell' : 'desktop-window'" role="region"
      :aria-label="tour.mobile ? t('ANet 手机客户端模拟视图', 'ANet mobile simulator') : t('ANet 桌面客户端模拟窗口', 'ANet desktop simulator')">
      <div v-if="tour.mobile" class="mobile-statusbar" aria-hidden="true">
        <span>9:41</span><span class="mobile-notch" /><span>5G · 100%</span>
      </div>
      <TourCreate v-if="tour.mobile && tour.createStep" :tour="tour" />
      <template v-else>
        <nav v-if="!tour.mobile || !tour.showingChat" :inert="!!tour.menu || tour.createStep === 'creating'" class="navigation"
          :aria-label="t('客户端导航栏', 'Client navigation')">
          <img v-if="!tour.mobile" src="/network/mark.svg" alt="ANet" />
          <button v-for="key in tabs" :key="key" type="button" :title="navigation[key].label" :aria-label="navigation[key].label"
            :data-tour-target="'nav-' + key" :aria-pressed="tour.tab === key" @click="tour.showTab(key)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="navigation[key].icon" /></svg>
            <span v-if="tour.mobile">{{ navigation[key].label }}</span>
          </button>
        </nav>

        <template v-if="tour.tab === 'agents'">
          <aside v-if="!tour.mobile || tour.list" class="roster" :inert="!!tour.menu || tour.createStep === 'creating'" :aria-label="t('Agent 列表', 'Agent list')">
            <header>
              <strong>{{ tour.agents.length }} {{ t('个 agent', 'agents') }}</strong>
              <button type="button" class="add-btn" data-tour-target="add-employee" :disabled="!!tour.createStep" :aria-label="t('新建节点', 'New node')" @click="tour.openCreate()">＋</button>
            </header>
            <div class="roster-filters" role="group" :aria-label="t('会话筛选', 'Conversation filter')">
              <button v-for="(label, key) in filters" :key="key" type="button" :aria-pressed="tour.filter === key"
                :data-tour-target="'filter-' + key" @click="tour.filter = key">{{ label }}</button>
            </div>
            <div class="roster-list">
              <p v-if="!visibleAgents.length" class="no-results">{{ tour.filter === 'unread' ? t('暂无未读消息', 'No unread messages') : t('暂无进行中的任务', 'No active tasks') }}</p>
              <button v-for="agent in visibleAgents" :key="agent.alias" class="emp-row" type="button"
                :data-agent="agent.alias" :data-tour-target="agent === tour.destination ? 'open-agent' : undefined"
                :aria-pressed="tour.showingChat && agent === tour.active" @click="tour.openChat(agent)">
                <span class="avatar" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(agent.alias)" alt="" /><i :class="{ working: working(agent) }" /></span>
                <span class="agent-info">
                  <strong>{{ agent.alias }}</strong>
                  <small>{{ status(agent) }} · {{ TOOLS[agent.runtime].name }}</small>
                  <small v-if="agent.draft.trim()" class="draft">{{ t('[草稿] ', '[Draft] ') }}{{ agent.draft }}</small>
                </span>
                <span v-if="agent.unread" class="unread">{{ agent.unread }}</span>
              </button>
            </div>
          </aside>

          <TourCreate v-if="tour.createStep" :tour="tour" />
          <TourChat v-if="tour.showingChat" :tour="tour" :inert="!!tour.menu" />
          <aside v-if="!tour.mobile && !tour.createStep" class="inspector" :inert="!!tour.menu" :aria-label="t('会话工具', 'Chat tools')">
            <div v-if="inspector" class="panel">
              <header>
                <strong>{{ tools[inspector].label }}</strong>
                <button type="button" class="close" :aria-label="t('关闭工具面板', 'Close panel')" @click="inspector = undefined">×</button>
              </header>
              <template v-if="inspector === 'tasks'">
                <div class="tool-tabs">
                  <button type="button" :aria-pressed="!projectTasks" @click="projectTasks = false">{{ t('派给它的', 'Assigned') }}</button>
                  <button type="button" :aria-pressed="projectTasks" @click="projectTasks = true">{{ t('项管', 'Project') }}</button>
                </div>
                <template v-if="projectTasks">
                  <article v-if="assigned">{{ assigned.name }}<small>{{ assigned.label }}</small></article>
                  <p v-else>{{ t('暂无项管任务', 'No project tasks') }}</p>
                </template>
                <template v-else>
                  <p v-if="!tour.active.turns.length">{{ t('暂无任务', 'No tasks yet') }}</p>
                  <article v-for="(turn, i) in [...tour.active.turns].reverse()" :key="i">
                    <p>{{ turn.prompt }}</p>
                    <small>{{ turn.waiting === 'queued' ? t('排队中', 'Queued') : turn.waiting
                      ? t('进行中', 'In progress') : t('已回复', 'Replied') }}</small>
                  </article>
                </template>
              </template>
              <p v-else-if="inspector === 'schedules'">{{ t('暂无定时任务', 'No scheduled tasks') }}</p>
              <p v-else-if="inspector === 'rules'">{{ t('示例规则 · 先确认交付内容，发布前征得同意。', 'Sample rule · Confirm the deliverable and get approval before publishing.') }}</p>
              <p v-else>{{ t('暂无已安装技能', 'No skills installed') }}</p>
            </div>
            <div class="tool-rail">
              <button v-for="key in CHAT_TOOLS" :key="key" type="button"
                :aria-label="tools[key].label" :data-tool="key" :aria-pressed="inspector === key"
                :disabled="key === 'files' || key === 'logs'"
                :title="tools[key].label + (key === 'files' || key === 'logs' ? t(' · 需连接真实节点', ' · Requires a connected node') : '')"
                @click="inspector = inspector === key ? undefined : key">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="tools[key].icon" /></svg>
              </button>
            </div>
          </aside>
        </template>
        <section v-else class="overview">
          <h3>{{ navigation[tour.tab].label }} <small>· {{ t('示例工作区', 'Sample workspace') }}</small></h3>
          <template v-if="tour.tab === 'tasks'">
            <p>{{ t('任务看板展示项目任务。对话中的消息和回复请在 Agent 里查看。', 'The board tracks project tasks. Find messages and replies under Agents.') }}</p>
            <div class="board">
              <div v-for="item in board" :key="item.label">
                <strong>{{ item.label }}</strong><article v-if="item.name">{{ item.name }}<small>{{ item.agent }}</small></article>
              </div>
            </div>
          </template>
          <p v-else-if="tour.tab === 'scheduled'">{{ t('暂无定时任务', 'No scheduled tasks') }}</p>
          <template v-else-if="tour.tab === 'settings'">
            <p>{{ t('示例团队 · 已连接 Hub', 'Sample team · Connected to Hub') }}</p>
            <button v-if="tour.mobile" class="emp-row" type="button" @click="tour.showTab('server')">{{ navigation.server.label }} ›</button>
          </template>
          <div v-else-if="tour.tab === 'server'" class="board">
            <article v-for="host in HOSTS" :key="host.id">{{ host.name }} · {{ host.os }}<small>{{ host.tools.map(id => TOOLS[id].name).join(' · ') }}</small></article>
          </div>
          <template v-else-if="tour.tab === 'messages'">
            <div v-for="agent in tour.agents" :key="agent.alias" class="feed">
              <article v-for="(turn, i) in agent.turns" :key="i">
                <strong>{{ t('你', 'You') }} → {{ agent.alias }}</strong><p>{{ turn.prompt }}</p>
                <template v-if="turn.reply"><strong>{{ agent.alias }} → {{ t('你', 'You') }}</strong><p>{{ turn.reply }}</p></template>
              </article>
            </div>
          </template>
          <template v-else>
            <p>{{ tour.tab === 'studio' ? t('团队全景', 'Team panorama') : t('Agent 组织', 'Agent teams') }} · {{ t('示例团队', 'Sample team') }}</p>
            <div class="team">
              <button v-for="agent in tour.agents" :key="agent.alias" type="button" @click="tour.openChat(agent)">
                <span class="avatar" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(agent.alias)" alt="" /></span>
                <strong>{{ agent.alias }}</strong>
                <small>{{ hostName(agent.host) }} · {{ status(agent) }}</small>
              </button>
            </div>
          </template>
        </section>

        <div v-if="tour.menu" class="menu-overlay" @pointerdown.capture="armOverlayTap" @keydown.capture="armOverlayTap" @click.capture="guardReleaseClick" @click.self="tour.closeMenu()" @keydown.esc.prevent="tour.closeMenu()" @keydown.tab="cycleFocus">
          <div ref="overlay" class="menu-card" role="dialog" aria-modal="true"
            :aria-label="tour.picking ? t('转发给', 'Forward to') : t('更多操作', 'More actions')">
            <header>
              <strong>{{ tour.picking ? t('转发给', 'Forward to') : tour.active.alias }}</strong>
              <button type="button" class="close" :aria-label="t('关闭', 'Close')" @click="tour.closeMenu()">×</button>
            </header>
            <template v-if="tour.picking">
              <input v-model="tour.search" type="search" data-tour-target="reset-search" :placeholder="t('搜索 agent…', 'Search agents…')" :aria-label="t('搜索 agent', 'Search agents')" />
              <button v-for="agent in tour.matches" :key="agent.alias" type="button" class="emp-row"
                :data-tour-target="agent === tour.defaultRecipient ? 'forward-target' : undefined"
                :data-recipient="agent.alias" @click="tour.forward(agent)">
                <span class="avatar" aria-hidden="true"><img :src="'/network/avatars/' + avatarFile(agent.alias)" alt="" /></span>
                <span class="agent-info"><strong>{{ agent.alias }}</strong><small>{{ status(agent) }} · {{ hostName(agent.host) }}</small></span>
              </button>
              <p v-if="!tour.matches.length" class="no-results">{{ t('没有匹配的 Agent', 'No matching agents') }}</p>
            </template>
            <template v-else>
              <p class="excerpt">{{ tour.menu.reply }}</p>
              <button class="forward" type="button" data-tour-target="forward" @click="tour.picking = true">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 9H9a6 6 0 0 0-6 6v4c2-4 4-5 8-5h3v5l7-7.5L14 4Z" /></svg>
                {{ tour.mobile ? t('转发', 'Forward') : t('转发…', 'Forward…') }}
              </button>
            </template>
          </div>
        </div>
      </template>
    </div>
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
.stage-outer { font-size: 14px; }
.stage-outer :deep(.avatar) {
  position: relative; width: 36px; height: 36px; flex: none; border-radius: 50%;
  display: grid; place-items: center; background: var(--an-tonal); color: var(--an-brand);
  border: 1px solid var(--an-border); font-size: 12px; font-weight: 650;
}
.stage-outer :deep(.avatar img) { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
.avatar i { position: absolute; right: -1px; bottom: 0; width: 11px; height: 11px; background: var(--an-green); border: 2px solid var(--an-surface); border-radius: 50%; }
.avatar i.working { background: var(--an-brand); }
.desktop-window {
  position: relative; display: flex; width: 100%; height: clamp(636px, 100svh - 290px, 780px);
  border-radius: 18px; border: 1px solid var(--an-border); background: var(--an-canvas);
  color: var(--an-ink); overflow: hidden; box-shadow: 0 16px 48px -32px #0f172a50;
}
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
  height: clamp(640px, 100svh - 210px, 810px);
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
.navigation { display: flex; flex-direction: column; background: var(--an-chrome); border-right: 1px solid var(--an-border); width: 68px; gap: 10px; align-items: center; padding: 16px 5px; }
.navigation img { width: 24px; margin-bottom: 10px; }
.navigation button { display: flex; align-items: center; flex-direction: column; padding: 8px 0; gap: 4px; width: 100%; font-size: 11px; color: var(--an-muted); border-radius: 10px; }
.navigation svg, .forward svg, .tool-rail svg { width: 21px; height: 21px; stroke: currentColor; fill: none; stroke-linecap: round; stroke-linejoin: round; stroke-width: 1.8; }
.navigation button:is(:hover, [aria-pressed=true]), .emp-row:is(:hover, [aria-pressed=true]) { background: var(--an-tonal); color: var(--an-brand); }
.desktop-window .navigation button:last-child { margin-top: auto; }
.roster { display: flex; flex-direction: column; width: clamp(234px, 23vw, 310px); background: var(--an-sidebar); }
.roster { border-right: 1px solid var(--an-border); }
header { display: flex; align-items: center; justify-content: space-between; min-height: 54px; padding: 0 10px 0 16px; }
header strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.add-btn, .close { min-width: 44px; min-height: 44px; font-size: 24px; color: var(--an-brand); border-radius: 12px; }
.add-btn:hover, .close:hover { background: var(--an-tonal); }
.roster-filters, .tool-tabs { display: flex; padding: 3px; margin: 10px 10px 8px; background: var(--an-chrome); border-radius: 20px; }
.roster-filters button, .tool-tabs button { flex: 1 0 auto; min-height: 31px; font-size: 12px; border-radius: 18px; padding: 2px 6px; color: var(--an-muted); }
.roster-filters [aria-pressed=true], .tool-tabs [aria-pressed=true] { font-weight: 600; background: var(--an-surface); box-shadow: 0 1px 3px #412a1910; color: var(--an-brand); }
.roster-list, .panel { overflow-y: auto; padding: 6px 9px; scroll-padding-block: 12px; }
.emp-row { display: flex; align-items: center; gap: 10px; padding: 12px 9px; border-radius: 12px; text-align: left; width: 100%; }
.agent-info { min-width: 0; flex: 1; }
.agent-info strong, .agent-info small { display: block; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
.agent-info strong { font-size: 14px; font-weight: 630; }
.agent-info small, .panel small, .team small, .board small, .overview p { display: block; color: var(--an-muted); font-size: 12px; margin: 3px 0 0; }
.agent-info .draft { color: var(--an-brand); }
.unread { color: white; background: #bb351f; border-radius: 18px; font-size: 11px; line-height: 18px; text-align: center; min-width: 18px; }
.no-results { padding: 22px 0; text-align: center; color: var(--an-muted); font-size: 13px; }
.inspector { display: flex; border-left: 1px solid var(--an-border); }
.panel { width: 228px; background: var(--an-sidebar); border-right: 1px solid var(--an-border); }
.panel header { padding: 0 5px; }
.tool-rail { width: 44px; padding: 8px 2px; }
.tool-rail button { display: grid; place-items: center; width: 40px; height: 40px; color: var(--an-muted); border-radius: 10px; }
.tool-rail button:is([aria-pressed=true], :enabled:hover) { background: var(--an-tonal); color: var(--an-brand); }
.tool-rail button:disabled { opacity: .45; }
.tool-rail svg { width: 18px; height: 18px; }
.feed { overflow-wrap: anywhere; }
.feed article { padding: 12px 0; border-bottom: 1px solid var(--an-border); }
.feed p { white-space: pre-line; margin-bottom: 8px; }
.overview h3 small { font-size: 13px; font-weight: 400; color: var(--an-muted); }
.panel { font-size: 13px; overflow-wrap: anywhere; }
.panel p { margin: 6px 0; }
.panel article p, .excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; margin: 0; }
.panel article, .board article, .team button { background: var(--an-surface); padding: 12px; border-radius: 12px; border: 1px solid var(--an-border); margin-top: 10px; }
.overview { flex: 1; min-width: 0; padding: 20px; overflow: auto; }
.overview h3 { font-size: 18px; margin: 0; }
.board, .team { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: 14px; margin: 20px 0; }
.team button { text-align: left; overflow-wrap: anywhere; }
.team button:hover { border-color: var(--an-brand); }
.team .avatar { margin-bottom: 10px; }
.menu-overlay { position: absolute; inset: 0; display: grid; place-items: center; padding: 16px; background: #130d084c; z-index: 5; }
.menu-card { background: var(--an-surface); padding: 8px 14px 14px; width: min(100%, 356px); max-height: 90%; overflow-y: auto; border-radius: 18px; box-shadow: 0 12px 32px #160d0620; }
.menu-card header { padding: 0; }
.menu-card input { display: block; width: 100%; height: 44px; padding: 8px 12px; color: var(--an-ink); background: var(--an-canvas); border: 1px solid var(--an-border); border-radius: 10px; margin-bottom: 8px; font-size: 16px; }
.excerpt { color: var(--an-muted); overflow-wrap: anywhere; margin-bottom: 14px; }
.forward { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 8px 12px; width: 100%; color: var(--an-brand); background: var(--an-tonal); border-radius: 10px; }
.mobile-shell .navigation { gap: 2px; width: 100%; flex-direction: row; padding: 4px 8px; border: none; border-top: 1px solid var(--an-border); order: 3; }
.mobile-shell .roster { width: 100%; flex: 1; min-height: 0; border: 0; }
.mobile-shell .menu-card { align-self: end; margin-bottom: 8px; }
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
@media (max-width: 1100px) {
  .inspector { display: none; }
}
@media (max-width: 840px) {
  .desktop-window .roster { width: 210px; }
  .roster-filters button { font-size: 11px; padding: 0 2px; }
}
@media (max-width: 700px) {
  .desktop-window { flex-direction: column; height: 876px; }
  .desktop-window .navigation { width: 100%; flex-direction: row; padding: 4px; gap: 0; }
  .desktop-window .navigation img { display: none; }
  .desktop-window .roster { width: 100%; max-height: 184px; }
  .desktop-window .roster-list { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .desktop-window .emp-row { padding: 4px; }
  .desktop-window .emp-row .avatar, .desktop-window .emp-row small { display: none; }
}
@media (max-width: 700px) and (min-height: 760px) {
  .stage-outer.frame-mobile { scroll-margin-block: 198px 10px; }
}
@media (max-width: 700px) and (max-height: 759px) {
  .mobile-shell { height: clamp(570px, 100svh - 72px, 640px); }
}
@media (max-width: 540px) {
  .mobile-shell { border-width: 2px; border-radius: 22px; }
}
</style>
