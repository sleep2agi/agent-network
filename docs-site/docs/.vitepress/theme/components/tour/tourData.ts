export type TourLang = 'zh' | 'en'
export type TourMode = 'guided' | 'sandbox'
export type DeviceFrame = 'desktop' | 'mobile'
export type StageView = 'chat' | 'warroom'
export type InspectorTab = 'tasks' | 'profile' | 'rules'
export type VisitorOs = 'macos' | 'windows' | 'linux' | 'ios' | 'android'
export type RuntimeKind = 'claude' | 'codex' | 'opencode' | 'agy'

export interface GuidedStep {
  id: string
  act: 1 | 2 | 3 | 4
  target: string
  titleZh: string
  titleEn: string
  hintZh: string
  hintEn: string
  ctaZh: string
  ctaEn: string
}

export interface RoleOption {
  id: string
  nameZh: string
  nameEn: string
  alias: string
  deptZh: string
  deptEn: string
  initials: string
  accent: string
  descZh: string
  descEn: string
}

export interface ModelPreset {
  id: string
  runtime: RuntimeKind
  badgeZh: string
  badgeEn: string
  labelZh: string
  labelEn: string
  model: string
  noteZh: string
  noteEn: string
}

export interface ToolCallPill {
  id: string
  kind: 'read' | 'test' | 'patch' | 'dispatch'
  labelZh: string
  labelEn: string
  detail: string
  duration: string
}

export interface DeliveryCard {
  id: string
  prTag: string
  titleZh: string
  titleEn: string
  summaryZh: string
  summaryEn: string
  checksZh: string
  checksEn: string
  diffStat: string
  canHandoff?: boolean
}

export interface ChatMessage {
  id: string
  sender: 'user' | 'agent' | 'system'
  author: string
  time: string
  textZh: string
  textEn: string
  thinkingZh?: string[]
  thinkingEn?: string[]
  tools?: ToolCallPill[]
  delivery?: DeliveryCard
  receiptBadgeZh?: string
  receiptBadgeEn?: string
}

export interface TourEmployee {
  id: string
  alias: string
  roleZh: string
  roleEn: string
  deptZh: string
  deptEn: string
  initials: string
  accent: string
  hostZh: string
  hostEn: string
  runtime: RuntimeKind
  model: string
  status: 'connecting' | 'online' | 'working' | 'reviewing' | 'done'
  usage24h: string
  skillsZh: string[]
  skillsEn: string[]
  rulesZh: string[]
  rulesEn: string[]
}

export interface StarterPrompt {
  id: string
  titleZh: string
  titleEn: string
  promptZh: string
  promptEn: string
}

export interface ActMeta {
  act: 1 | 2 | 3 | 4
  shortZh: string
  shortEn: string
  titleZh: string
  titleEn: string
}

export const TOUR_ACTS: ActMeta[] = [
  {
    act: 1,
    shortZh: '1. 招入员工',
    shortEn: '1. Hire Agent',
    titleZh: '30 秒招入首位数字员工',
    titleEn: 'Add your first digital teammate in 30s',
  },
  {
    act: 2,
    shortZh: '2. 实时派单',
    shortEn: '2. Live Task',
    titleZh: '发出首条任务与实时过程流',
    titleEn: 'Send first task & watch live stream',
  },
  {
    act: 3,
    shortZh: '3. 协同接力',
    shortEn: '3. Relay Ops',
    titleZh: '协同作战台多员工接力',
    titleEn: 'Multi-agent relay in War Room',
  },
  {
    act: 4,
    shortZh: '4. 本机复现',
    shortEn: '4. Get ANet',
    titleZh: '零摩擦下载，30 秒本机复现',
    titleEn: 'Download & replay locally in 30s',
  },
]

export const GUIDED_STEPS: GuidedStep[] = [
  {
    id: 'open-create',
    act: 1,
    target: 'add-employee',
    titleZh: '第 1 幕 · 点击「+」招入首位数字员工',
    titleEn: 'Act 1 · Click "+" to add your first agent',
    hintZh: '无需配置服务器或手写 JSON。点击左上角「+」按钮，打开向导式新建数字员工面板。',
    hintEn: 'No server setup or hand-written JSON. Click "+" in the roster header to open the guided setup modal.',
    ctaZh: '点击高亮的「+」按钮',
    ctaEn: 'Click the highlighted "+" button',
  },
  {
    id: 'pick-preset',
    act: 1,
    target: 'preset-ready',
    titleZh: '第 1 幕 · 选定岗位与一键开箱模型预设',
    titleEn: 'Act 1 · Pick a role & 1-click model preset',
    hintZh: '选择「全栈研发」岗位并点击「一键开箱预设」卡片，无需手动填 API Key 即可开跑。',
    hintEn: 'Choose the Fullstack role and click the 1-Click Ready Preset card — no manual API key wiring needed.',
    ctaZh: '点击选定一键模型预设',
    ctaEn: 'Select the 1-click model preset',
  },
  {
    id: 'confirm-create',
    act: 1,
    target: 'confirm-create',
    titleZh: '第 1 幕 · 创建并观察秒级亮绿灯上线',
    titleEn: 'Act 1 · Create & watch live green online status',
    hintZh: '点击「创建并上线」，数字员工会注册到本机内置 Hub，状态灯从连接中平滑切换为在线绿灯。',
    hintEn: 'Click "Create & Go Online" to register the agent to your local Hub and watch it switch to Online.',
    ctaZh: '点击「创建并上线」',
    ctaEn: 'Click "Create & Go Online"',
  },
  {
    id: 'send-task',
    act: 2,
    target: 'starter-chip',
    titleZh: '第 2 幕 · 点击推荐任务气泡发出首条指令',
    titleEn: 'Act 2 · Click a starter chip to send your first task',
    hintZh: '点击空会话首屏推荐任务（或直接点发送按钮），观察流式 Thinking 思考过程与工具调用胶囊。',
    hintEn: 'Click the recommended starter chip (or Send) to stream live Thinking steps, tool calls, and a delivery card.',
    ctaZh: '点击高亮推荐任务发出',
    ctaEn: 'Click the highlighted task chip',
  },
  {
    id: 'inspect-delivery',
    act: 2,
    target: 'delivery-card',
    titleZh: '第 2 幕 · 查看实时思考流与首条交付卡片',
    titleEn: 'Act 2 · Inspect Thinking stream & delivery card',
    hintZh: '员工已完成读代码、跑单测并生成修复补丁。点击交付卡片（或切入作战台）准备转交验收。',
    hintEn: 'Your agent read code, ran tests, and produced a patch card. Click the delivery card to move to team handoff.',
    ctaZh: '点击交付卡片进入第 3 幕',
    ctaEn: 'Click the delivery card for Act 3',
  },
  {
    id: 'open-warroom',
    act: 3,
    target: 'nav-warroom',
    titleZh: '第 3 幕 · 切入「协同作战台」看全员在岗全景',
    titleEn: 'Act 3 · Switch to War Room for live team view',
    hintZh: '点击左侧（或移动端底栏）的「作战台」入口，查看跨机器在岗出勤状态与接力链路。',
    hintEn: 'Click "War Room" in the navigation bar to view live attendance across machines and handoff lanes.',
    ctaZh: '点击「作战台」图标',
    ctaEn: 'Click the War Room tab',
  },
  {
    id: 'relay-handoff',
    act: 3,
    target: 'dispatch-handoff',
    titleZh: '第 3 幕 · 一键转交派单给测试验收员工',
    titleEn: 'Act 3 · Relay output to QA & Design reviewer',
    hintZh: '点击「一键转交派单给 QA-Design」，实时查看跨员工脉冲连线、验收状态流转与原会话回执闭环。',
    hintEn: 'Click "Hand off to QA-Design" to trigger the live relay pulse, review progress, and closed-loop receipt.',
    ctaZh: '点击「一键转交派单」',
    ctaEn: 'Click "Hand off to QA-Design"',
  },
  {
    id: 'convert-download',
    act: 4,
    target: 'act4-download',
    titleZh: '第 4 幕 · 恭喜通关！30 秒在本机复现刚才的体验',
    titleEn: 'Act 4 · Tour complete! Replay locally in 30s',
    hintZh: '已自动识别你当前的操作系统，点击下方直达下载客户端，或切换「自由体验」继续探索窗口内全部功能。',
    hintEn: 'We matched your operating system below. Download ANet to run locally, or switch to Free Explore anytime.',
    ctaZh: '查看本机下载与复现入口',
    ctaEn: 'View your matched download below',
  },
]

export const ROLE_OPTIONS: RoleOption[] = [
  {
    id: 'fullstack',
    nameZh: '全栈研发',
    nameEn: 'Fullstack Dev',
    alias: 'Fullstack-Dev',
    deptZh: '工程研发',
    deptEn: 'Engineering',
    initials: 'FD',
    accent: '#2563eb',
    descZh: '读仓库、修 Bug、跑单测并提交干净补丁',
    descEn: 'Reads repo, fixes bugs, runs tests & prepares clean patches',
  },
  {
    id: 'designer',
    nameZh: '产品设计',
    nameEn: 'Product Design',
    alias: 'Design-Lead',
    deptZh: '体验设计',
    deptEn: 'Design & UX',
    initials: 'DL',
    accent: '#7c3aed',
    descZh: '桌面/手机响应式精修与交互走查',
    descEn: 'Desktop & mobile UX polish and visual audits',
  },
  {
    id: 'qa',
    nameZh: '自动化验收',
    nameEn: 'QA Automation',
    alias: 'QA-Guard',
    deptZh: '质量保障',
    deptEn: 'Quality',
    initials: 'QG',
    accent: '#0d9488',
    descZh: '端到端回归测试、截图核对与发布门禁',
    descEn: 'E2E regression tests, screenshots & release gates',
  },
]

export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: 'builtin-free',
    runtime: 'opencode',
    badgeZh: '推荐 · 一键开箱',
    badgeEn: 'Recommended · 1-Click',
    labelZh: '一键开箱全局预设（免配 Key）',
    labelEn: '1-Click Ready Preset (Zero-Key)',
    model: 'opencode/glm-5-fast',
    noteZh: '自动接入 Hub 全局模型路由，30 秒立即可聊',
    noteEn: 'Uses Hub global provider route — ready in 30s',
  },
  {
    id: 'claude-sub',
    runtime: 'claude',
    badgeZh: '沿用订阅',
    badgeEn: 'BYO Plan',
    labelZh: 'Claude Code 本机订阅',
    labelEn: 'Claude Code Subscription',
    model: 'claude-sonnet-4-5',
    noteZh: '复用本机 claude auth login 额度，零加价',
    noteEn: 'Reuses your local claude auth login quota',
  },
  {
    id: 'codex-sub',
    runtime: 'codex',
    badgeZh: '沿用订阅',
    badgeEn: 'BYO Plan',
    labelZh: 'Codex / ChatGPT 订阅',
    labelEn: 'Codex / ChatGPT Plan',
    model: 'openai/gpt-5.4-codex',
    noteZh: '复用本机 codex login 额度，支持代码与单测',
    noteEn: 'Reuses local codex login for code & test runs',
  },
]

export const STARTER_PROMPTS: StarterPrompt[] = [
  {
    id: 'auth-502',
    titleZh: '排查登录接口偶发 502 并补齐单测',
    titleEn: 'Diagnose intermittent 502 on sign-in & add unit tests',
    promptZh: '排查 auth-gateway 登录接口偶发 502 的根因，修复重试退避策略并补齐回归单测，给出结构化交付卡片。',
    promptEn: 'Diagnose intermittent 502 errors in auth-gateway sign-in, fix retry backoff, add regression tests, and return a delivery summary.',
  },
  {
    id: 'mobile-audit',
    titleZh: '核对 390px 移动端下载页溢出并修布局',
    titleEn: 'Audit 390px mobile overflow on download page',
    promptZh: '检查下载页在 390px 窄屏下的网格和按钮换行，确保零横向溢出并输出改动清单。',
    promptEn: 'Audit the download page grid and button wrapping at 390px mobile width, ensure zero horizontal overflow, and summarize changes.',
  },
]

export const INITIAL_EMPLOYEES: TourEmployee[] = [
  {
    id: 'qa-design',
    alias: 'QA-Design',
    roleZh: '设计 / 测试验收',
    roleEn: 'QA & Visual Review',
    deptZh: '体验与质量',
    deptEn: 'Design & QA',
    initials: 'QD',
    accent: '#0d9488',
    hostZh: 'Mac mini M4',
    hostEn: 'Mac mini M4',
    runtime: 'agy',
    model: 'gemini-3.5-pro',
    status: 'online',
    usage24h: '164K',
    skillsZh: ['桌面+手机视口走查', 'Playwright 回归门禁', 'PR 验收回执'],
    skillsEn: ['Desktop/Mobile Audit', 'Playwright Regression', 'PR Sign-off Receipt'],
    rulesZh: ['严禁跳过 390px 移动端断言', '所有验收结论附具体通过数'],
    rulesEn: ['Never skip 390px mobile checks', 'Include exact pass counts in receipts'],
  },
  {
    id: 'architect',
    alias: 'Architect',
    roleZh: '系统架构师',
    roleEn: 'Systems Architect',
    deptZh: '工程研发',
    deptEn: 'Engineering',
    initials: 'AR',
    accent: '#d97706',
    hostZh: '云端研发机 · Ubuntu',
    hostEn: 'Cloud Dev · Ubuntu',
    runtime: 'claude',
    model: 'claude-opus-4-6',
    status: 'online',
    usage24h: '482K',
    skillsZh: ['架构评审 RFC', '安全边界核查', 'PR 拆分建议'],
    skillsEn: ['Architecture RFC', 'Security Boundary Audit', 'PR Splitting'],
    rulesZh: ['禁止在日志或回复中暴露密钥明文', '优先本地零侵入验证'],
    rulesEn: ['Never expose plaintext secrets in logs', 'Prefer local zero-impact verification'],
  },
]

export const INITIAL_MESSAGES: Record<string, ChatMessage[]> = {
  'qa-design': [
    {
      id: 'qd-1',
      sender: 'agent',
      author: 'QA-Design',
      time: '09:28',
      textZh: '已就位，桌面（1440×900）与手机（390×844）走查环境全部待命。研发提交交付卡片后可直接转交给我验收。',
      textEn: 'Ready on desktop (1440×900) and mobile (390×844) harnesses. Hand off any delivery card whenever engineering finishes.',
    },
  ],
  architect: [
    {
      id: 'ar-1',
      sender: 'user',
      author: 'You',
      time: '09:14',
      textZh: '帮我确认一下登录网关限流策略和重试上限建议。',
      textEn: 'Confirm the sign-in gateway rate-limit policy and recommended retry cap.',
    },
    {
      id: 'ar-2',
      sender: 'agent',
      author: 'Architect',
      time: '09:15',
      textZh: '建议把上游重试上限收敛到 2 次并启用指数退避（120ms → 360ms），避免瞬时连接池打满导致偶发 502。详细 RFC 已挂在任务 #101。',
      textEn: 'Cap upstream retries at 2 with exponential backoff (120ms → 360ms) to prevent pool saturation and intermittent 502s. Full RFC attached to #101.',
      delivery: {
        id: 'rfc-101',
        prTag: 'RFC #101',
        titleZh: '登录网关重试退避与连接池保护规范',
        titleEn: 'Auth Gateway Retry Backoff & Pool Guard RFC',
        summaryZh: '定义 maxRetries=2、熔断阈值与压测基线，供研发直接落地。',
        summaryEn: 'Defines maxRetries=2, breaker thresholds, and load-test baselines for implementation.',
        checksZh: '架构评审通过 · 零破坏性变更',
        checksEn: 'Architecture approved · Non-breaking',
        diffStat: 'docs/rfc-101.md',
      },
    },
  ],
}

export const ACT2_STREAM_TEMPLATE = {
  thinkingZh: [
    '读取 server/src/auth.ts 与连接池配置，定位 502 重试链路…',
    '发现上游瞬时抖动时 retryLimit=6 无退避，导致连接池耗尽；按 RFC #101 收敛为 2 次指数退避。',
    '运行 auth.retry.test.ts 验证 6 项并发与超时边界全部通过。',
  ],
  thinkingEn: [
    'Inspecting server/src/auth.ts and pool config to trace 502 retry bursts…',
    'Found unbounded retryLimit=6 without backoff exhausting the pool; applying RFC #101 cap (2 retries + backoff).',
    'Running auth.retry.test.ts across 6 concurrency & timeout edge cases — all green.',
  ],
  tools: [
    {
      id: 't-read',
      kind: 'read' as const,
      labelZh: '读取代码',
      labelEn: 'Read code',
      detail: 'server/src/auth.ts',
      duration: '18ms',
    },
    {
      id: 't-test',
      kind: 'test' as const,
      labelZh: '运行测试',
      labelEn: 'Run tests',
      detail: 'auth.retry.test.ts · 6/6 pass',
      duration: '410ms',
    },
    {
      id: 't-patch',
      kind: 'patch' as const,
      labelZh: '生成补丁',
      labelEn: 'Build patch',
      detail: 'fix(auth): cap retry backoff (+38 -9)',
      duration: '92ms',
    },
  ],
  replyZh: '已定位并修复偶发 502 根因：原重试循环缺少退避且上限过高，现已收敛至 2 次指数退避并补齐 6 条单测，全部通过。可随时在作战台转交 QA-Design 做最终验收。',
  replyEn: 'Root cause fixed: capped retries at 2 with exponential backoff and added 6 regression tests (all green). Ready to hand off to QA-Design in War Room.',
  delivery: {
    id: 'pr-4435',
    prTag: 'PR #4435',
    titleZh: '修复登录网关偶发 502 并补齐退避单测',
    titleEn: 'Fix intermittent sign-in 502 & add retry backoff tests',
    summaryZh: '修改 server/src/auth.ts 与 auth.retry.test.ts；p99 尾延迟由 21.4ms 降至 7.8ms。',
    summaryEn: 'Updated server/src/auth.ts & auth.retry.test.ts; p99 tail latency dropped from 21.4ms to 7.8ms.',
    checksZh: '6/6 单测通过 · 0 Lint 警告',
    checksEn: '6/6 tests passed · 0 lint warnings',
    diffStat: '+38 -9 · 2 files',
    canHandoff: true,
  },
}

export const WARROOM_TASKS = [
  {
    id: '#4435',
    priority: 'P0',
    titleZh: '修复登录网关偶发 502 与连接池退避',
    titleEn: 'Fix sign-in 502 & retry pool backoff',
    owner: 'Fullstack-Dev',
    reviewer: 'QA-Design',
    tagsZh: ['网关', '可靠性'],
    tagsEn: ['Gateway', 'Reliability'],
  },
  {
    id: '#4432',
    priority: 'P1',
    titleZh: '首页与下载页 390px 移动端布局巡检',
    titleEn: '390px mobile layout audit on landing & downloads',
    owner: 'QA-Design',
    reviewer: 'Architect',
    tagsZh: ['移动端', '体验'],
    tagsEn: ['Mobile', 'UX'],
  },
]
