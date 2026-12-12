<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{ lang?: 'zh' | 'en' }>()
const en = computed(() => props.lang === 'en')

type ViewTab = 'workspace' | 'matrix' | 'quotas'
type HostKey = 'all' | 'mac-mini' | 'cloud-linux' | 'win-desk'

interface DemoMessage {
  id: string
  from: 'agent' | 'human' | 'system'
  sender: string
  time: string
  text: string
  tag?: string
  artifact?: {
    kind: 'pr' | 'report' | 'file' | 'vault'
    title: string
    meta: string
  }
}

interface DemoAgent {
  id: string
  name: string
  roleZh: string
  roleEn: string
  lineZh: string
  lineEn: string
  funcZh: string
  funcEn: string
  host: Exclude<HostKey, 'all'>
  hostLabelZh: string
  hostLabelEn: string
  runtime: 'Claude Code' | 'Codex' | 'OpenCode V2' | 'Antigravity'
  model: string
  status: 'working' | 'needs_you' | 'idle'
  briefZh: string
  briefEn: string
}

interface DecisionItem {
  id: string
  agentId: string
  agentName: string
  runtime: string
  hostZh: string
  hostEn: string
  titleZh: string
  titleEn: string
  detailZh: string
  detailEn: string
  kind: 'vault' | 'signoff' | 'release'
  approveZh: string
  approveEn: string
  resolved?: 'approved' | 'deferred'
}

const activeTab = ref<ViewTab>('workspace')
const activeHost = ref<HostKey>('all')
const selectedAgentId = ref<string>('architect')
const pulseTick = ref(0)

const hosts = computed(() => [
  { key: 'all' as HostKey, label: en.value ? 'All Hosts (3)' : '全部主机 (3)', meta: '7 Agents' },
  { key: 'mac-mini' as HostKey, label: 'Mac mini M4', meta: 'macOS' },
  { key: 'cloud-linux' as HostKey, label: en.value ? 'Cloud Dev Box' : '云端研发机', meta: 'Ubuntu' },
  { key: 'win-desk' as HostKey, label: en.value ? 'Windows Ops' : 'Windows 办公机', meta: 'Win 11' },
])

const agents: DemoAgent[] = [
  {
    id: 'architect',
    name: 'Architect',
    roleZh: '核心架构',
    roleEn: 'Architecture',
    lineZh: '核心平台',
    lineEn: 'Core Platform',
    funcZh: '研发',
    funcEn: 'Engineering',
    host: 'mac-mini',
    hostLabelZh: 'Mac mini M4',
    hostLabelEn: 'Mac mini M4',
    runtime: 'Claude Code',
    model: 'claude-opus-4-6',
    status: 'working',
    briefZh: '拆解私有化多租户鉴权 PR',
    briefEn: 'Splitting multi-tenant auth PR',
  },
  {
    id: 'backend',
    name: 'Backend-Dev',
    roleZh: '后端工程',
    roleEn: 'Backend',
    lineZh: '核心平台',
    lineEn: 'Core Platform',
    funcZh: '研发',
    funcEn: 'Engineering',
    host: 'cloud-linux',
    hostLabelZh: '云端研发机',
    hostLabelEn: 'Cloud Dev Box',
    runtime: 'Codex',
    model: 'gpt-5.4-codex',
    status: 'working',
    briefZh: 'PostgreSQL 审计流压测中',
    briefEn: 'Load-testing PG audit stream',
  },
  {
    id: 'qa',
    name: 'QA-Runner',
    roleZh: '自动化测试',
    roleEn: 'QA & Release',
    lineZh: '核心平台',
    lineEn: 'Core Platform',
    funcZh: '测试',
    funcEn: 'QA',
    host: 'cloud-linux',
    hostLabelZh: '云端研发机',
    hostLabelEn: 'Cloud Dev Box',
    runtime: 'OpenCode V2',
    model: 'deepseek-v3.2',
    status: 'needs_you',
    briefZh: '42/42 回归全绿，待确认发版',
    briefEn: '42/42 regression green, awaiting sign-off',
  },
  {
    id: 'ui',
    name: 'UI-Builder',
    roleZh: '前端与体验',
    roleEn: 'Frontend & UX',
    lineZh: '商业化官网',
    lineEn: 'Growth & Web',
    funcZh: '设计研发',
    funcEn: 'Design / Web',
    host: 'mac-mini',
    hostLabelZh: 'Mac mini M4',
    hostLabelEn: 'Mac mini M4',
    runtime: 'Antigravity',
    model: 'gemini-3.5-pro',
    status: 'needs_you',
    briefZh: '首屏交互工作台已出预览',
    briefEn: 'Interactive hero preview ready',
  },
  {
    id: 'growth',
    name: 'Growth-Desk',
    roleZh: '增长与内容',
    roleEn: 'Growth Ops',
    lineZh: '商业化官网',
    lineEn: 'Growth & Web',
    funcZh: '增长',
    funcEn: 'Growth',
    host: 'win-desk',
    hostLabelZh: 'Windows 办公机',
    hostLabelEn: 'Windows Ops',
    runtime: 'OpenCode V2',
    model: 'qwen3-coder',
    status: 'working',
    briefZh: '整理竞品对比与企业 FAQ',
    briefEn: 'Drafting comparison & enterprise FAQ',
  },
  {
    id: 'ops',
    name: 'Release-Ops',
    roleZh: '安全与运维',
    roleEn: 'SecOps',
    lineZh: '企业交付',
    lineEn: 'Enterprise',
    funcZh: '运维安全',
    funcEn: 'SecOps',
    host: 'cloud-linux',
    hostLabelZh: '云端研发机',
    hostLabelEn: 'Cloud Dev Box',
    runtime: 'Claude Code',
    model: 'claude-sonnet-4-6',
    status: 'needs_you',
    briefZh: '请求 Vault 密钥热下发审批',
    briefEn: 'Requested Vault secret grant',
  },
  {
    id: 'biz',
    name: 'Deal-Desk',
    roleZh: '售前与财务',
    roleEn: 'Pre-sales & FinOps',
    lineZh: '企业交付',
    lineEn: 'Enterprise',
    funcZh: '运营财务',
    funcEn: 'Ops & FinOps',
    host: 'win-desk',
    hostLabelZh: 'Windows 办公机',
    hostLabelEn: 'Windows Ops',
    runtime: 'Codex',
    model: 'gpt-5.4-mini',
    status: 'idle',
    briefZh: '已生成本周 Token 成本报表',
    briefEn: 'Weekly token cost sheet ready',
  },
]

function buildInitialMessages(isEn: boolean): Record<string, DemoMessage[]> {
  return {
    architect: [
      {
        id: 'm1',
        from: 'human',
        sender: isEn ? 'You' : '你',
        time: '10:12',
        text: isEn
          ? 'Coordinate with Backend-Dev on Cloud Dev Box to finish the RBAC inbox allowlist, then hand off to QA-Runner.'
          : '和云端研发机的 Backend-Dev 联调 RBAC 收件白名单，完成后直接交给 QA-Runner 跑回归。',
      },
      {
        id: 'm2',
        from: 'agent',
        sender: 'Architect · Mac mini M4',
        time: '10:13',
        text: isEn
          ? 'Dispatched schema patch to Backend-Dev (Codex). Cross-host contract checks passed in 14s.'
          : '已向 Backend-Dev（Codex · 云研发机）派发接口契约改动，跨机联调校验 14s 全绿。',
        artifact: {
          kind: 'pr',
          title: 'PR #418 · rbac-inbox-allowlist',
          meta: isEn ? '+312 / -48 · 12/12 CI checks green' : '+312 / -48 · 12/12 CI 门禁全绿',
        },
      },
    ],
    backend: [
      {
        id: 'm3',
        from: 'agent',
        sender: 'Backend-Dev · Cloud Dev Box',
        time: '10:14',
        text: isEn
          ? 'Received task from Architect. PostgreSQL audit stream benchmark finished at 4.2k events/sec with zero dropped rows.'
          : '收到 Architect 派单。PostgreSQL 全链路审计流压测完成：4.2k events/s、零丢包。',
        artifact: {
          kind: 'report',
          title: 'pg-audit-bench.json',
          meta: isEn ? 'p99 6.4ms · 0 errors · ready for QA' : 'p99 6.4ms · 0 错误 · 已转交 QA',
        },
      },
    ],
    qa: [
      {
        id: 'm4',
        from: 'agent',
        sender: 'QA-Runner · OpenCode V2',
        time: '10:18',
        text: isEn
          ? 'Full cross-platform suite (macOS / Linux / Windows) completed: 42/42 passed. Holding release tag for your sign-off.'
          : '三端跨机回归套件（macOS / Linux / Windows）执行完毕：42/42 全绿。已挂起发版等待你的拍板。',
        artifact: {
          kind: 'report',
          title: 'release-gate-summary.md',
          meta: isEn ? '42/42 passed · 0 security findings' : '42/42 通过 · 0 安全告警',
        },
      },
    ],
    ui: [
      {
        id: 'm5',
        from: 'agent',
        sender: 'UI-Builder · Antigravity',
        time: '10:20',
        text: isEn
          ? 'Built the interactive first-screen demo and /enterprise landing page. Mobile 320px–430px overflow check: 30/30 clean.'
          : '首屏交互式多机工作台与 /enterprise 企业页已构建完毕，320px–430px 手机溢出检测 30/30 全绿。',
        artifact: {
          kind: 'file',
          title: 'enterprise-preview-bundle',
          meta: isEn ? 'Light & Dark · Zero WebGL blocking' : '深浅双主题 · 零 WebGL 首屏阻塞',
        },
      },
    ],
    growth: [
      {
        id: 'm6',
        from: 'agent',
        sender: 'Growth-Desk · Windows Ops',
        time: '10:11',
        text: isEn
          ? 'Updated the open-source BYO-Subscriptions positioning and ANet vs. solo coding IDE comparison matrix.'
          : '已完成开源 BYO 自带订阅主张与「ANet vs 个人写码 IDE」7 维度对比矩阵校对。',
        artifact: {
          kind: 'file',
          title: 'positioning-matrix.md',
          meta: isEn ? 'EN + ZH synced · Ready for review' : '中英双语对齐 · 待审阅',
        },
      },
    ],
    ops: [
      {
        id: 'm7',
        from: 'agent',
        sender: 'Release-Ops · Claude Code',
        time: '10:21',
        text: isEn
          ? 'Need scoped access to STRIPE_WEBHOOK_SECRET via Organization Vault. Secret injects into runtime env directly — never written to chat.'
          : '通过组织密钥金库申请 STRIPE_WEBHOOK_SECRET 作用域授权。密钥直接热注入节点环境，绝不落盘聊天记录。',
        artifact: {
          kind: 'vault',
          title: 'Vault Grant · STRIPE_WEBHOOK_SECRET',
          meta: isEn ? 'Zero-plaintext · Node-scoped · Auditable' : '零明文 · 单节点作用域 · 全链路审计',
        },
      },
    ],
    biz: [
      {
        id: 'm8',
        from: 'agent',
        sender: 'Deal-Desk · Codex',
        time: '09:50',
        text: isEn
          ? 'Compiled the 30-day token inventory across Engineering, Growth, and Enterprise teams — cache hits saved 64% input cost.'
          : '已汇总研发、增长与企业交付三个部门的 30 天 Token 盘点报表，Prompt 缓存命中节省 64% 输入成本。',
        artifact: {
          kind: 'report',
          title: 'token-inventory-30d.csv',
          meta: isEn ? '3 departments · 7 nodes · $0 platform markup' : '3 个部门 · 7 个节点 · 平台零加价',
        },
      },
    ],
  }
}

const extraMessages = ref<Record<string, DemoMessage[]>>({})

const decisions = ref<DecisionItem[]>([
  {
    id: 'd-vault',
    agentId: 'ops',
    agentName: 'Release-Ops',
    runtime: 'Claude Code',
    hostZh: '云端研发机',
    hostEn: 'Cloud Dev Box',
    titleZh: '审批密钥金库热下发',
    titleEn: 'Approve Vault secret grant',
    detailZh: 'STRIPE_WEBHOOK_SECRET → 仅注入 Release-Ops，零明文留痕',
    detailEn: 'STRIPE_WEBHOOK_SECRET → scoped to Release-Ops, zero plaintext',
    kind: 'vault',
    approveZh: '批准注入',
    approveEn: 'Approve',
  },
  {
    id: 'd-ui',
    agentId: 'ui',
    agentName: 'UI-Builder',
    runtime: 'Antigravity',
    hostZh: 'Mac mini M4',
    hostEn: 'Mac mini M4',
    titleZh: '拍板 /enterprise 企业页',
    titleEn: 'Sign off /enterprise page',
    detailZh: '¥29,999 咨询 + ¥99,999 私有化交付清单已就绪',
    detailEn: 'Advisory & Private Deployment plans ready for launch',
    kind: 'signoff',
    approveZh: '拍板通过',
    approveEn: 'Sign off',
  },
  {
    id: 'd-qa',
    agentId: 'qa',
    agentName: 'QA-Runner',
    runtime: 'OpenCode V2',
    hostZh: '云端研发机',
    hostEn: 'Cloud Dev Box',
    titleZh: '确认生产灰度发布',
    titleEn: 'Confirm canary release',
    detailZh: '42/42 跨端回归通过，待人工确认放行',
    detailEn: '42/42 cross-platform checks green, awaiting go-ahead',
    kind: 'release',
    approveZh: '确认放行',
    approveEn: 'Confirm',
  },
])

const visibleAgents = computed(() =>
  activeHost.value === 'all' ? agents : agents.filter((a) => a.host === activeHost.value),
)

const selectedAgent = computed(
  () => agents.find((a) => a.id === selectedAgentId.value) ?? agents[0],
)

const currentMessages = computed(() => {
  const base = buildInitialMessages(en.value)[selectedAgent.value.id] ?? []
  const appended = extraMessages.value[selectedAgent.value.id] ?? []
  return [...base, ...appended]
})

const pendingDecisions = computed(() => decisions.value.filter((d) => !d.resolved))

const runtimeQuotas = computed(() => [
  {
    runtime: 'Claude Code',
    plan: en.value ? 'BYO Max · 2 Accounts Pool' : '自带 Max 订阅 · 双账号池',
    fiveHour: 78,
    weekly: 64,
    reset: en.value ? 'Resets in 2h 18m' : '2h 18m 后重置',
    failover: en.value ? 'Auto-failover ready' : '额度触底自动切备用号',
  },
  {
    runtime: 'Codex',
    plan: en.value ? 'BYO Team · 3 Seats Shared' : '自带 Team 订阅 · 3 席位协同',
    fiveHour: 86,
    weekly: 71,
    reset: en.value ? 'Resets in 3h 40m' : '3h 40m 后重置',
    failover: en.value ? 'Healthy · 0 rate limits' : '健康 · 零限流',
  },
  {
    runtime: 'Antigravity',
    plan: en.value ? 'BYO Pro · Gemini + 3P' : '自带 Pro · Gemini + 3P',
    fiveHour: 77,
    weekly: 61,
    reset: en.value ? 'Resets in 1h 05m' : '1h 05m 后重置',
    failover: en.value ? 'Live telemetry via Hub' : 'Hub 实时上报双窗口额度',
  },
  {
    runtime: 'OpenCode V2',
    plan: en.value ? '332+ Providers · Global Hub Route' : '332+ 供应商 · 全局 Hub 路由',
    fiveHour: 94,
    weekly: 89,
    reset: en.value ? 'BYOK + Future ANet Plan' : '自带 Key · 未来兼容 ANet Plan',
    failover: en.value ? '$0 platform markup' : '平台零加价 · 统一审计',
  },
])

const matrixLines = computed(() => [
  {
    line: en.value ? 'Core Platform' : '核心平台',
    cells: [
      { func: en.value ? 'Engineering' : '研发', agentIds: ['architect', 'backend'] },
      { func: en.value ? 'QA & Release' : '测试', agentIds: ['qa'] },
    ],
  },
  {
    line: en.value ? 'Growth & Web' : '商业化官网',
    cells: [
      { func: en.value ? 'Design / Web' : '设计研发', agentIds: ['ui'] },
      { func: en.value ? 'Growth' : '增长', agentIds: ['growth'] },
    ],
  },
  {
    line: en.value ? 'Enterprise Delivery' : '企业交付',
    cells: [
      { func: en.value ? 'SecOps' : '运维安全', agentIds: ['ops'] },
      { func: en.value ? 'Ops & FinOps' : '运营财务', agentIds: ['biz'] },
    ],
  },
])

function selectHost(key: HostKey) {
  activeHost.value = key
  const list = key === 'all' ? agents : agents.filter((a) => a.host === key)
  if (list.length && !list.some((a) => a.id === selectedAgentId.value)) {
    selectedAgentId.value = list[0].id
  }
}

function selectAgent(id: string, switchToWorkspace = false) {
  selectedAgentId.value = id
  if (switchToWorkspace) activeTab.value = 'workspace'
}

function appendDemoMessages(agentId: string, msgs: DemoMessage[]) {
  const prev = extraMessages.value[agentId] ?? []
  extraMessages.value = {
    ...extraMessages.value,
    [agentId]: [...prev, ...msgs],
  }
  pulseTick.value += 1
}

function triggerQuickAction(action: 'dispatch' | 'btw' | 'vault') {
  const ag = selectedAgent.value
  const now = '10:24'
  if (action === 'dispatch') {
    appendDemoMessages(ag.id, [
      {
        id: `q-${Date.now()}-1`,
        from: 'human',
        sender: en.value ? 'You' : '你',
        time: now,
        text: en.value
          ? `Sync with Cloud Dev Box and post a concise status card for ${ag.roleEn}.`
          : `同步云端研发机最新进展，并生成一份「${ag.roleZh}」状态交付卡片。`,
      },
      {
        id: `q-${Date.now()}-2`,
        from: 'agent',
        sender: `${ag.name} · ${en.value ? ag.hostLabelEn : ag.hostLabelZh}`,
        time: now,
        tag: ag.runtime,
        text: en.value
          ? `Done. Pulled latest state across hosts via CommHub and attached the summary.`
          : `已完成跨机状态汇总，交付摘要已通过 CommHub 实时回传。`,
        artifact: {
          kind: 'report',
          title: `${ag.id}-sync-brief.md`,
          meta: en.value ? 'Delivered in 1.2s · Audited' : '1.2s 送达 · 已记入审计链',
        },
      },
    ])
  } else if (action === 'btw') {
    appendDemoMessages(ag.id, [
      {
        id: `b-${Date.now()}-1`,
        from: 'human',
        sender: en.value ? 'You (/btw)' : '你（/btw 旁路）',
        time: now,
        tag: '/btw',
        text: en.value
          ? '/btw Keep current run going — which model and host are you on?'
          : '/btw 不用停当前任务，确认下你当前跑在哪台主机和模型上？',
      },
      {
        id: `b-${Date.now()}-2`,
        from: 'agent',
        sender: `${ag.name} · /btw`,
        time: now,
        tag: en.value ? 'Non-interrupting' : '主任务未中断',
        text: en.value
          ? `Running on ${ag.hostLabelEn} (${ag.runtime} · ${ag.model}). Active turn kept running without reset.`
          : `当前运行在 ${ag.hostLabelZh}（${ag.runtime} · ${ag.model}），主轮次任务零中断继续执行中。`,
      },
    ])
  } else {
    appendDemoMessages(ag.id, [
      {
        id: `v-${Date.now()}-1`,
        from: 'system',
        sender: 'Vault · Zero-Plaintext',
        time: now,
        text: en.value
          ? `Scoped secret reference verified for ${ag.name}. Key injected into process env only — never exposed in logs.`
          : `已校验 ${ag.name} 的密钥金库作用域：热注入进程环境变量，聊天与日志全程零明文。`,
      },
    ])
  }
}

function resolveDecision(item: DecisionItem, action: 'approved' | 'deferred') {
  item.resolved = action
  selectedAgentId.value = item.agentId
  const now = '10:25'
  appendDemoMessages(item.agentId, [
    {
      id: `dec-${item.id}-${Date.now()}`,
      from: 'system',
      sender: en.value ? 'Needs You · Resolved' : '需要你 · 已拍板',
      time: now,
      text:
        action === 'approved'
          ? en.value
            ? `Approved "${item.titleEn}" for ${item.agentName}. Agent resumed automatically and audit event was recorded.`
            : `已批准 ${item.agentName} 的「${item.titleZh}」，节点自动继续执行并写入全链路审计日志。`
          : en.value
            ? `Deferred "${item.titleEn}". ${item.agentName} remains paused cleanly.`
            : `已暂缓「${item.titleZh}」，${item.agentName} 保持安全挂起等待后续指令。`,
    },
  ])
}

function resetDecisions() {
  for (const d of decisions.value) {
    d.resolved = undefined
  }
}

function agentById(id: string): DemoAgent {
  return agents.find((a) => a.id === id) ?? agents[0]
}
</script>

<template>
  <section
    class="anet-demo-shell"
    :aria-label="en ? 'Interactive multi-host Agent Network workspace demo' : 'ANet 交互式多机多 Agent 协作演示'"
  >
    <div class="anet-demo-frame">
      <!-- Top macOS window bar + live telemetry + view switcher -->
      <div class="anet-demo-bar">
        <div class="anet-demo-bar-left">
          <span class="anet-traffic" aria-hidden="true">
            <i class="t-r"></i><i class="t-y"></i><i class="t-g"></i>
          </span>
          <span class="anet-demo-brand">ANet Workspace</span>
          <span class="anet-live-pill">
            <span class="anet-live-dot" aria-hidden="true"></span>
            {{ en ? '3 Hosts · 7 Agents Live' : '3 台主机 · 7 个 Agent 在线' }}
          </span>
        </div>

        <div class="anet-demo-tabs" role="tablist" :aria-label="en ? 'Demo views' : '演示视图切换'">
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'workspace'"
            :class="['anet-demo-tab', { 'is-active': activeTab === 'workspace' }]"
            @click="activeTab = 'workspace'"
          >
            {{ en ? 'Live Workspace' : '多机协作台' }}
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'matrix'"
            :class="['anet-demo-tab', { 'is-active': activeTab === 'matrix' }]"
            @click="activeTab = 'matrix'"
          >
            {{ en ? 'Org Matrix' : '组织矩阵' }}
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="activeTab === 'quotas'"
            :class="['anet-demo-tab', { 'is-active': activeTab === 'quotas' }]"
            @click="activeTab = 'quotas'"
          >
            {{ en ? 'Quotas & Accounts' : '额度与多账号' }}
          </button>
        </div>
      </div>

      <!-- VIEW 1: LIVE MULTI-HOST WORKSPACE -->
      <div v-if="activeTab === 'workspace'" class="anet-demo-workspace">
        <!-- Host filter ribbon -->
        <div class="anet-host-strip" role="group" :aria-label="en ? 'Filter by host machine' : '按主机筛选'">
          <button
            v-for="h in hosts"
            :key="h.key"
            type="button"
            :class="['anet-host-chip', { 'is-active': activeHost === h.key }]"
            @click="selectHost(h.key)"
          >
            <span>{{ h.label }}</span>
            <span class="anet-host-meta">{{ h.meta }}</span>
          </button>
        </div>

        <div class="anet-demo-grid">
          <!-- Left: Agent Fleet Roster -->
          <aside class="anet-pane anet-pane-roster" :aria-label="en ? 'Agent roster' : '节点列表'">
            <div class="anet-pane-head">
              <span>{{ en ? 'ORG FLEET' : '组织节点' }}</span>
              <span class="anet-count-tag">{{ visibleAgents.length }}</span>
            </div>
            <div class="anet-roster-list">
              <button
                v-for="ag in visibleAgents"
                :key="ag.id"
                type="button"
                :class="['anet-agent-btn', { 'is-selected': selectedAgent.id === ag.id }]"
                @click="selectAgent(ag.id)"
              >
                <div class="anet-agent-top">
                  <span class="anet-agent-name">
                    <i :class="['anet-status-dot', `st-${ag.status}`]" aria-hidden="true"></i>
                    {{ ag.name }}
                  </span>
                  <span class="anet-runtime-pill">{{ ag.runtime }}</span>
                </div>
                <div class="anet-agent-sub">
                  <span>{{ en ? ag.lineEn : ag.lineZh }} · {{ en ? ag.roleEn : ag.roleZh }}</span>
                </div>
                <div class="anet-agent-brief">{{ en ? ag.briefEn : ag.briefZh }}</div>
              </button>
            </div>
          </aside>

          <!-- Center: Live Chat & Deliverables -->
          <div class="anet-pane anet-pane-chat">
            <div class="anet-chat-head">
              <div class="anet-chat-who">
                <strong>{{ selectedAgent.name }}</strong>
                <span class="anet-chat-meta">
                  {{ en ? selectedAgent.hostLabelEn : selectedAgent.hostLabelZh }} · {{ selectedAgent.runtime }} · {{ selectedAgent.model }}
                </span>
              </div>
              <span :class="['anet-state-badge', `st-${selectedAgent.status}`]">
                {{
                  selectedAgent.status === 'working'
                    ? en ? 'Running' : '执行中'
                    : selectedAgent.status === 'needs_you'
                      ? en ? 'Needs You' : '等你拍板'
                      : en ? 'Idle' : '待命'
                }}
              </span>
            </div>

            <div class="anet-chat-feed" :key="`${selectedAgent.id}-${pulseTick}`">
              <div
                v-for="msg in currentMessages"
                :key="msg.id"
                :class="['anet-bubble', `from-${msg.from}`]"
              >
                <div class="anet-bubble-meta">
                  <span>{{ msg.sender }}</span>
                  <span v-if="msg.tag" class="anet-bubble-tag">{{ msg.tag }}</span>
                  <span>{{ msg.time }}</span>
                </div>
                <p class="anet-bubble-text">{{ msg.text }}</p>
                <div v-if="msg.artifact" class="anet-artifact">
                  <span class="anet-artifact-kind">{{ msg.artifact.kind.toUpperCase() }}</span>
                  <div class="anet-artifact-body">
                    <strong>{{ msg.artifact.title }}</strong>
                    <span>{{ msg.artifact.meta }}</span>
                  </div>
                </div>
              </div>
            </div>

            <div class="anet-chat-actions">
              <span class="anet-try-label">{{ en ? 'Try clicking:' : '点一下试试：' }}</span>
              <button type="button" class="anet-quick-btn" @click="triggerQuickAction('dispatch')">
                {{ en ? '+ Dispatch cross-host task' : '+ 跨机派发任务' }}
              </button>
              <button type="button" class="anet-quick-btn" @click="triggerQuickAction('btw')">
                {{ en ? '/btw Side question' : '/btw 无打断插话' }}
              </button>
              <button type="button" class="anet-quick-btn" @click="triggerQuickAction('vault')">
                {{ en ? 'Verify Vault secret' : '校验密钥金库' }}
              </button>
            </div>
          </div>

          <!-- Right: Needs You Queue -->
          <aside class="anet-pane anet-pane-needs" :aria-label="en ? 'Needs You queue' : '需要你待拍板队列'">
            <div class="anet-pane-head">
              <span>{{ en ? 'NEEDS YOU' : '需要你 (NEEDS YOU)' }}</span>
              <span :class="['anet-count-tag', { 'is-warn': pendingDecisions.length > 0 }]">
                {{ pendingDecisions.length }}
              </span>
            </div>

            <div v-if="pendingDecisions.length" class="anet-decision-list">
              <article v-for="item in pendingDecisions" :key="item.id" class="anet-decision-card">
                <div class="anet-decision-head">
                  <strong>{{ item.agentName }}</strong>
                  <span>{{ item.runtime }}</span>
                </div>
                <div class="anet-decision-title">{{ en ? item.titleEn : item.titleZh }}</div>
                <p class="anet-decision-detail">{{ en ? item.detailEn : item.detailZh }}</p>
                <div class="anet-decision-btns">
                  <button type="button" class="anet-btn-approve" @click="resolveDecision(item, 'approved')">
                    {{ en ? item.approveEn : item.approveZh }}
                  </button>
                  <button type="button" class="anet-btn-defer" @click="resolveDecision(item, 'deferred')">
                    {{ en ? 'Later' : '暂缓' }}
                  </button>
                </div>
              </article>
            </div>

            <div v-else class="anet-decision-done">
              <strong>{{ en ? 'All clear — fleet moving' : '全部拍板完成' }}</strong>
              <p>{{ en ? 'Every agent resumed with full audit logs.' : '相关节点已自动继续执行并留痕。' }}</p>
              <button type="button" class="anet-quick-btn" @click="resetDecisions">
                {{ en ? 'Reset queue' : '重置演示队列' }}
              </button>
            </div>
          </aside>
        </div>
      </div>

      <!-- VIEW 2: PRODUCT LINE × FUNCTION ORG MATRIX -->
      <div v-else-if="activeTab === 'matrix'" class="anet-demo-matrix">
        <div class="anet-subview-intro">
          <strong>{{ en ? 'Product Line × Role Organization Matrix' : '产品线 × 岗位职能组织矩阵' }}</strong>
          <span>{{ en ? 'Click any agent card to jump straight into its live thread across Mac mini, Cloud Linux, and Windows.' : '不只是写代码：研发、测试、设计、增长、运维、财务跨机器协同。点击任意节点直达对话。' }}</span>
        </div>
        <div class="anet-matrix-grid">
          <div v-for="row in matrixLines" :key="row.line" class="anet-matrix-row">
            <div class="anet-matrix-line">{{ row.line }}</div>
            <div class="anet-matrix-cells">
              <div v-for="cell in row.cells" :key="cell.func" class="anet-matrix-cell">
                <div class="anet-matrix-func">{{ cell.func }}</div>
                <div class="anet-matrix-agents">
                  <button
                    v-for="id in cell.agentIds"
                    :key="id"
                    type="button"
                    class="anet-matrix-card"
                    @click="selectAgent(id, true)"
                  >
                    <div class="anet-matrix-card-top">
                      <i :class="['anet-status-dot', `st-${agentById(id).status}`]" aria-hidden="true"></i>
                      <strong>{{ agentById(id).name }}</strong>
                      <span class="anet-runtime-pill">{{ agentById(id).runtime }}</span>
                    </div>
                    <div class="anet-matrix-card-host">
                      {{ en ? agentById(id).hostLabelEn : agentById(id).hostLabelZh }} · {{ agentById(id).model }}
                    </div>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- VIEW 3: ALL-RUNTIME QUOTAS & MULTI-ACCOUNT -->
      <div v-else class="anet-demo-quotas">
        <div class="anet-subview-intro">
          <strong>{{ en ? 'Unified Multi-Runtime Quota & Account Pool' : '全 Runtime 实时额度与多账号池' }}</strong>
          <span>{{ en ? 'Bring Your Own Subscriptions with 0% markup — track 5h & weekly windows across every runtime in one place.' : '自带 Claude / Codex / Antigravity / OpenCode 订阅零加价，一屏掌控 5h 与周额度，支持多账号容灾。' }}</span>
        </div>
        <div class="anet-quota-grid">
          <article v-for="q in runtimeQuotas" :key="q.runtime" class="anet-quota-card">
            <div class="anet-quota-head">
              <strong>{{ q.runtime }}</strong>
              <span class="anet-runtime-pill">{{ q.reset }}</span>
            </div>
            <div class="anet-quota-plan">{{ q.plan }}</div>
            <div class="anet-quota-bars">
              <div class="anet-qbar-row">
                <div class="anet-qbar-label">
                  <span>{{ en ? '5h Window' : '5h 窗口剩余' }}</span>
                  <strong>{{ q.fiveHour }}%</strong>
                </div>
                <div class="anet-qbar-track"><div class="anet-qbar-fill" :style="{ width: `${q.fiveHour}%` }"></div></div>
              </div>
              <div class="anet-qbar-row">
                <div class="anet-qbar-label">
                  <span>{{ en ? 'Weekly Window' : '周额度剩余' }}</span>
                  <strong>{{ q.weekly }}%</strong>
                </div>
                <div class="anet-qbar-track"><div class="anet-qbar-fill is-secondary" :style="{ width: `${q.weekly}%` }"></div></div>
              </div>
            </div>
            <div class="anet-quota-foot">{{ q.failover }}</div>
          </article>
        </div>
      </div>
    </div>

    <p class="anet-demo-caption">
      {{
        en
          ? 'Interactive frontend preview with synthetic data — zero external API calls. Switch hosts, approve Vault grants, or click any agent.'
          : '纯前端高仿真交互演示（零外部接口、秒开加载）：自由切换主机、点击 Agent 派活、或直接在右侧「需要你」队列拍板审批。'
      }}
    </p>
  </section>
</template>

<style scoped>
.anet-demo-shell {
  max-width: 1180px;
  margin: 12px auto 0;
  padding: 0 24px;
}

.anet-demo-frame {
  border-radius: 18px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  box-shadow:
    0 28px 72px -34px rgba(15, 23, 42, 0.22),
    0 12px 28px -18px rgba(27, 101, 219, 0.16);
  overflow: hidden;
}

:global(.dark) .anet-demo-frame {
  background: #0b0d14;
  border-color: rgba(148, 163, 184, 0.16);
  box-shadow:
    0 32px 84px -36px rgba(0, 0, 0, 0.85),
    0 0 0 1px rgba(94, 155, 255, 0.08) inset;
}

.anet-demo-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.anet-demo-bar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.anet-traffic {
  display: inline-flex;
  gap: 6px;
  flex-shrink: 0;
}
.anet-traffic i {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  display: block;
}
.anet-traffic .t-r { background: #ff5f57; }
.anet-traffic .t-y { background: #febc2e; }
.anet-traffic .t-g { background: #28c840; }

.anet-demo-brand {
  font-size: 0.82rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--vp-c-text-1);
}

.anet-live-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}
:global(.dark) .anet-live-pill {
  background: rgba(52, 211, 153, 0.14);
  color: #6ee7b7;
}

.anet-live-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #10b981;
  flex-shrink: 0;
}

.anet-demo-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--vp-c-bg-mute);
  border: 1px solid var(--vp-c-divider);
}

.anet-demo-tab {
  border: 0;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 0.76rem;
  font-weight: 600;
  padding: 5px 11px;
  border-radius: 7px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.anet-demo-tab:hover { color: var(--vp-c-text-1); }
.anet-demo-tab.is-active {
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.12);
}

.anet-host-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.anet-host-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
}
.anet-host-chip:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}
.anet-host-chip.is-active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}
.anet-host-meta {
  font-size: 0.68rem;
  opacity: 0.75;
  font-weight: 500;
}

.anet-demo-grid {
  display: grid;
  grid-template-columns: minmax(0, 250px) minmax(0, 1fr) minmax(0, 270px);
  min-height: 410px;
}

.anet-pane {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.anet-pane-roster {
  border-right: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.anet-pane-needs {
  border-left: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.anet-pane-chat {
  background: var(--vp-c-bg);
}

.anet-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--vp-c-text-2);
  border-bottom: 1px solid var(--vp-c-divider);
}

.anet-count-tag {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.7rem;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--vp-c-bg-mute);
  color: var(--vp-c-text-1);
}
.anet-count-tag.is-warn {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}
:global(.dark) .anet-count-tag.is-warn {
  color: #fbbf24;
}

.anet-roster-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px;
}

.anet-agent-btn {
  text-align: left;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 10px;
  padding: 8px 10px;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
  min-width: 0;
}
.anet-agent-btn:hover { background: var(--vp-c-bg-mute); }
.anet-agent-btn.is-selected {
  background: var(--vp-c-bg);
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 2px 10px -4px rgba(27, 101, 219, 0.25);
}

.anet-agent-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 6px;
}

.anet-agent-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.anet-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  display: inline-block;
}
.anet-status-dot.st-working { background: #10b981; }
.anet-status-dot.st-needs_you { background: #f59e0b; }
.anet-status-dot.st-idle { background: #94a3b8; }

.anet-runtime-pill {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.66rem;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.anet-agent-sub {
  margin-top: 2px;
  font-size: 0.7rem;
  color: var(--vp-c-text-2);
}

.anet-agent-brief {
  margin-top: 2px;
  font-size: 0.72rem;
  color: var(--vp-c-text-2);
  opacity: 0.86;
  overflow-wrap: anywhere;
}

.anet-chat-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 11px 16px;
  border-bottom: 1px solid var(--vp-c-divider);
}
.anet-chat-who {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.anet-chat-who strong {
  font-size: 0.88rem;
  color: var(--vp-c-text-1);
}
.anet-chat-meta {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.7rem;
  color: var(--vp-c-text-2);
  overflow-wrap: anywhere;
}

.anet-state-badge {
  font-size: 0.7rem;
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 999px;
  flex-shrink: 0;
}
.anet-state-badge.st-working {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}
:global(.dark) .anet-state-badge.st-working { color: #6ee7b7; }
.anet-state-badge.st-needs_you {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}
:global(.dark) .anet-state-badge.st-needs_you { color: #fbbf24; }
.anet-state-badge.st-idle {
  background: var(--vp-c-bg-mute);
  color: var(--vp-c-text-2);
}

.anet-chat-feed {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  max-height: 310px;
  overflow-y: auto;
}

.anet-bubble {
  border-radius: 12px;
  padding: 10px 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  animation: anetBubbleIn 0.24s ease-out both;
}
.anet-bubble.from-human {
  background: var(--vp-c-brand-soft);
  border-color: rgba(27, 101, 219, 0.22);
}
.anet-bubble.from-system {
  background: rgba(16, 185, 129, 0.08);
  border-color: rgba(16, 185, 129, 0.25);
}

@keyframes anetBubbleIn {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

.anet-bubble-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 0.7rem;
  font-weight: 600;
  color: var(--vp-c-text-2);
}
.anet-bubble-tag {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.66rem;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--vp-c-bg);
  color: var(--vp-c-brand-1);
}
.anet-bubble-text {
  margin: 5px 0 0;
  font-size: 0.82rem;
  line-height: 1.55;
  color: var(--vp-c-text-1);
  overflow-wrap: anywhere;
}

.anet-artifact {
  margin-top: 8px;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}
.anet-artifact-kind {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.64rem;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  flex-shrink: 0;
}
.anet-artifact-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.anet-artifact-body strong {
  font-size: 0.76rem;
  color: var(--vp-c-text-1);
  overflow-wrap: anywhere;
}
.anet-artifact-body span {
  font-size: 0.7rem;
  color: var(--vp-c-text-2);
  overflow-wrap: anywhere;
}

.anet-chat-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 10px 14px;
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.anet-try-label {
  font-size: 0.72rem;
  font-weight: 600;
  color: var(--vp-c-text-2);
}
.anet-quick-btn {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 0.72rem;
  font-weight: 600;
  padding: 5px 10px;
  border-radius: 8px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}
.anet-quick-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.anet-decision-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
}

.anet-decision-card {
  border-radius: 11px;
  padding: 10px 11px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}
.anet-decision-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  font-size: 0.72rem;
  color: var(--vp-c-text-2);
}
.anet-decision-head strong { color: var(--vp-c-text-1); }
.anet-decision-title {
  margin-top: 4px;
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.anet-decision-detail {
  margin: 3px 0 0;
  font-size: 0.72rem;
  line-height: 1.45;
  color: var(--vp-c-text-2);
  overflow-wrap: anywhere;
}
.anet-decision-btns {
  margin-top: 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.anet-btn-approve {
  border: 0;
  border-radius: 7px;
  padding: 5px 11px;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  background: var(--vp-c-brand-1);
  color: #ffffff;
}
:global(.dark) .anet-btn-approve { color: #0b0b0d; }
.anet-btn-defer {
  border: 1px solid var(--vp-c-divider);
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 0.72rem;
  font-weight: 600;
  cursor: pointer;
  background: transparent;
  color: var(--vp-c-text-2);
}

.anet-decision-done {
  padding: 20px 14px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.anet-decision-done strong { font-size: 0.86rem; color: var(--vp-c-text-1); }
.anet-decision-done p { margin: 0; font-size: 0.75rem; color: var(--vp-c-text-2); }

/* Subviews: Matrix & Quotas */
.anet-demo-matrix,
.anet-demo-quotas {
  padding: 18px 20px 22px;
}
.anet-subview-intro {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 14px;
}
.anet-subview-intro strong { font-size: 0.96rem; color: var(--vp-c-text-1); }
.anet-subview-intro span { font-size: 0.8rem; color: var(--vp-c-text-2); }

.anet-matrix-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.anet-matrix-row {
  display: grid;
  grid-template-columns: minmax(0, 150px) minmax(0, 1fr);
  gap: 12px;
  padding: 12px;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}
.anet-matrix-line {
  font-size: 0.84rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
  align-self: center;
}
.anet-matrix-cells {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.anet-matrix-cell {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.anet-matrix-func {
  font-size: 0.7rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--vp-c-text-2);
}
.anet-matrix-agents {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.anet-matrix-card {
  text-align: left;
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  padding: 9px 11px;
  background: var(--vp-c-bg);
  cursor: pointer;
  transition: border-color 0.15s ease, transform 0.15s ease;
}
.anet-matrix-card:hover {
  border-color: var(--vp-c-brand-1);
  transform: translateY(-1px);
}
.anet-matrix-card-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.anet-matrix-card-top strong { font-size: 0.82rem; color: var(--vp-c-text-1); }
.anet-matrix-card-host {
  margin-top: 3px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.7rem;
  color: var(--vp-c-text-2);
  overflow-wrap: anywhere;
}

.anet-quota-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.anet-quota-card {
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  padding: 14px;
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.anet-quota-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.anet-quota-head strong { font-size: 0.9rem; color: var(--vp-c-text-1); }
.anet-quota-plan { font-size: 0.76rem; color: var(--vp-c-text-2); }
.anet-quota-bars { display: flex; flex-direction: column; gap: 8px; margin-top: 2px; }
.anet-qbar-label {
  display: flex;
  justify-content: space-between;
  font-size: 0.72rem;
  color: var(--vp-c-text-2);
  margin-bottom: 4px;
}
.anet-qbar-label strong {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--vp-c-text-1);
}
.anet-qbar-track {
  height: 6px;
  border-radius: 999px;
  background: var(--vp-c-bg-mute);
  overflow: hidden;
}
.anet-qbar-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #10b981, var(--vp-c-brand-1));
}
.anet-qbar-fill.is-secondary {
  background: var(--vp-c-brand-1);
  opacity: 0.85;
}
.anet-quota-foot {
  font-size: 0.72rem;
  color: var(--vp-c-text-2);
  padding-top: 4px;
  border-top: 1px solid var(--vp-c-divider);
}

.anet-demo-caption {
  margin: 12px 0 0;
  text-align: center;
  font-size: 0.78rem;
  color: var(--vp-c-text-2);
}

@media (max-width: 960px) {
  .anet-demo-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .anet-pane-roster {
    border-right: 0;
    border-bottom: 1px solid var(--vp-c-divider);
  }
  .anet-pane-needs {
    border-left: 0;
    border-top: 1px solid var(--vp-c-divider);
  }
  .anet-roster-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .anet-matrix-row {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .anet-demo-shell {
    padding: 0 14px;
  }
  .anet-roster-list,
  .anet-matrix-cells,
  .anet-quota-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .anet-demo-bar,
  .anet-host-strip,
  .anet-demo-matrix,
  .anet-demo-quotas {
    padding-left: 12px;
    padding-right: 12px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .anet-bubble { animation: none; }
}
</style>
