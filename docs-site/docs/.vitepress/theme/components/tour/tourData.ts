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
  { act: 1, shortZh: '创建员工', shortEn: 'Create', titleZh: '选择岗位和 AI', titleEn: 'Pick a role and AI' },
  { act: 2, shortZh: '首次派单', shortEn: 'Chat', titleZh: '发任务，收回复', titleEn: 'Send a task and get a reply' },
  { act: 3, shortZh: '团队接力', shortEn: 'Handoff', titleZh: '转交验收', titleEn: 'Hand off for review' },
  { act: 4, shortZh: '本机使用', shortEn: 'Install', titleZh: '获取客户端', titleEn: 'Get the app' },
]

export const GUIDED_STEPS: GuidedStep[] = [
  {
    id: 'open-create', act: 1, target: 'add-employee',
    titleZh: '点「＋」创建数字员工', titleEn: 'Select + to add an agent',
    hintZh: '电脑和 AI 就绪后，创建约需 30 秒。初次环境准备可能另需 1–3 分钟。',
    hintEn: 'Allow about 30 seconds once your computer and AI are ready. First-time setup may take another 1–3 minutes.',
  },
  {
    id: 'pick-preset', act: 1, target: 'preset-ready',
    titleZh: '选岗位和 AI', titleEn: 'Choose a role and AI',
    hintZh: '试试 OpenCode 免费预设，无需密钥。也可以选择已在本机登录的工具。',
    hintEn: 'Try the free OpenCode preset without an API key, or pick a tool signed in on your computer.',
  },
  {
    id: 'confirm-create', act: 1, target: 'confirm-create',
    titleZh: '确认创建', titleEn: 'Confirm your choices',
    hintZh: '点「创建并上线」，等状态灯变绿就能发任务。',
    hintEn: 'Select “Create & go online”. A green dot means your agent is ready.',
  },
  {
    id: 'send-task', act: 2, target: 'starter-chip',
    titleZh: '先选一条示例', titleEn: 'Pick an example',
    hintZh: '点气泡填入草稿，改好后再发送。也可以直接发送只读检查。',
    hintEn: 'Choose a bubble to edit a draft, or send a read-only check straight away.',
  },
  {
    id: 'inspect-delivery', act: 2, target: 'delivery-card',
    titleZh: '查看首条回复', titleEn: 'Check the first reply',
    hintZh: '点交付卡片查看测试结果，接下来把补丁交给同事验收。',
    hintEn: 'Review the sample test results and select the delivery card to prepare a handoff.',
  },
  {
    id: 'open-warroom', act: 3, target: 'nav-warroom',
    titleZh: '进入作战台', titleEn: 'Open the War Room',
    hintZh: '点「作战台」，查看同事的在线状态和这次交接的进度。',
    hintEn: 'Select the team view to see who is online and where your task goes next.',
  },
  {
    id: 'relay-handoff', act: 3, target: 'dispatch-handoff',
    titleZh: '转交测试验收', titleEn: 'Request a review',
    hintZh: '交给 QA-Design 验收，回执也会出现在原对话。',
    hintEn: 'Hand the patch to QA-Design. The review will also appear in your original chat.',
  },
  {
    id: 'convert-download', act: 4, target: 'act4-download',
    titleZh: '在自己的设备上使用 ANet', titleEn: 'Use ANet on your device',
    hintZh: '下方已选好当前系统，也可以切换平台或继续自由体验。',
    hintEn: 'Your platform is selected below. Switch platforms or keep exploring the demo.',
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
    accent: '#a05716',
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
    id: 'builtin-free', runtime: 'opencode', model: 'opencode/mimo-v2.6-flash-free',
    badgeZh: '已就绪', badgeEn: 'Ready',
    labelZh: 'OpenCode 免费预设 · 无需密钥', labelEn: 'Free OpenCode preset · No API key',
    noteZh: '使用这台电脑上的内置免费模型', noteEn: 'Use a bundled model on this computer',
  },
  {
    id: 'codex-sub', runtime: 'codex', model: 'openai/gpt-5.4-codex',
    badgeZh: '已登录', badgeEn: 'Signed in',
    labelZh: 'Codex', labelEn: 'Codex',
    noteZh: '沿用本机 ChatGPT 登录', noteEn: 'Use the local ChatGPT sign-in',
  },
  {
    id: 'claude-sub', runtime: 'claude', model: 'claude-sonnet-4-5',
    badgeZh: '已登录', badgeEn: 'Signed in',
    labelZh: 'Claude Code', labelEn: 'Claude Code',
    noteZh: '沿用本机 Claude 登录', noteEn: 'Use the local Claude sign-in',
  },
  {
    id: 'agy-sub', runtime: 'agy', model: 'gemini-3.5-pro',
    badgeZh: '已登录', badgeEn: 'Signed in',
    labelZh: 'AGY', labelEn: 'AGY',
    noteZh: '沿用本机 Google 登录', noteEn: 'Use the local Google sign-in',
  },
]

export const STARTER_PROMPTS: StarterPrompt[] = [
  {
    id: 'auth-502',
    titleZh: '排查登录故障', titleEn: 'Fix a sign-in issue',
    promptZh: '登录时偶尔出现 502。请找出原因，修复后补上回归测试。',
    promptEn: 'Fix occasional 502s on sign-in and add a test.',
  },
  {
    id: 'test-retry',
    titleZh: '补充测试', titleEn: 'Test the retry logic',
    promptZh: '请用测试复现登录重试失败的问题，再修复它。',
    promptEn: 'Test failed sign-ins and patch the retry logic.',
  },
]

export const READ_ONLY_CHECK = {
  zh: '【只读验证】请不要修改、创建或删除任何文件。直接检查当前工作目录状态（是否为空目录）并确认你的运行时与基础环境信息，用 3 条简短要点回复我，让我确认连接已就绪。',
  en: '[Read-only check] Do not modify, create, or delete any files. Check the current working directory status (including whether it is empty) and confirm your runtime and basic environment info, then reply in 3 short bullet points so I can verify everything is ready.',
}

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
    '读取 auth-gateway/retry.ts 与连接池配置，定位 502 重试链路…',
    '发现上游瞬时抖动时 retryLimit=6 无退避，导致连接池耗尽；按 RFC #101 收敛为 2 次指数退避。',
    '运行 auth.retry.test.ts 验证 6 项并发与超时边界全部通过。',
  ],
  thinkingEn: [
    'Inspecting auth-gateway/retry.ts and pool config to trace 502 retry bursts…',
    'Found unbounded retryLimit=6 without backoff exhausting the pool; applying RFC #101 cap (2 retries + backoff).',
    'Running auth.retry.test.ts across 6 concurrency & timeout edge cases — all green.',
  ],
  tools: [
    {
      id: 't-read',
      kind: 'read' as const,
      labelZh: '读取代码',
      labelEn: 'Read code',
      detail: 'auth-gateway/retry.ts',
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
  replyZh: '登录请求重试过于频繁，挤满了连接池。已把重试限制为两次，并逐次延长间隔。6 项测试全部通过。',
  replyEn: 'Too many retries exhausted the connection pool. I capped retries at two and added a longer delay each time. All six tests passed.',
  delivery: {
    id: 'pr-128',
    prTag: 'PR #128',
    titleZh: '修复登录网关偶发 502 并补齐退避单测',
    titleEn: 'Fix intermittent sign-in 502 & add retry backoff tests',
    summaryZh: '更新了重试逻辑和回归测试。',
    summaryEn: 'Updated retry logic and regression tests.',
    checksZh: '6/6 单测通过 · 0 Lint 警告',
    checksEn: '6/6 tests passed · 0 lint warnings',
    diffStat: '+38 -9 · 2 files',
    canHandoff: true,
  },
}

export const WARROOM_TASKS = [
  {
    id: '#128',
    primary: true,
    priority: 'P0',
    titleZh: '修复登录网关偶发 502 与连接池退避',
    titleEn: 'Fix sign-in 502 & retry pool backoff',
    owner: 'Fullstack-Dev',
    reviewer: 'QA-Design',
    tagsZh: ['网关', '可靠性'],
    tagsEn: ['Gateway', 'Reliability'],
  },
  {
    id: '#104',
    primary: false,
    priority: 'P1',
    titleZh: '首页与下载页 390px 移动端布局巡检',
    titleEn: '390px mobile layout audit on landing & downloads',
    owner: 'QA-Design',
    reviewer: 'Architect',
    tagsZh: ['移动端', '体验'],
    tagsEn: ['Mobile', 'UX'],
  },
]
