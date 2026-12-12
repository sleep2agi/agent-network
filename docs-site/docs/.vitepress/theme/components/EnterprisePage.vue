<script setup lang="ts">
import { computed, ref } from 'vue'
import { withBase } from 'vitepress'

const props = defineProps<{ lang?: 'zh' | 'en' }>()
const en = computed(() => props.lang === 'en')
const copiedPlan = ref<string | null>(null)

const securityCards = computed(() => [
  {
    num: '01',
    enTag: 'Self-hostable',
    title: en.value ? 'Full Private Self-Hosting' : '全私有化自托管',
    desc: en.value
      ? 'CommHub, PostgreSQL / SQLite storage, file cache, Web Dashboard, and agent daemons run 100% inside your own VPC, on-prem cluster, or air-gapped intranet — zero external control plane.'
      : 'CommHub、PostgreSQL / SQLite 数据、文件缓存、Web 3D 军团大屏与节点进程 100% 运行在企业自有 VPC、机房或隔离内网，无任何外部云控制面依赖。',
  },
  {
    num: '02',
    enTag: 'Your providers, your keys',
    title: en.value ? 'Zero-Relay Keys & Models' : '密钥与模型零中转',
    desc: en.value
      ? 'Traffic goes directly to your enterprise LLM gateway, cloud private endpoints, or self-hosted models (OpenCode V2 332+ providers). Organization Vault hot-injects scoped secrets without plaintext ever entering chats or logs.'
      : '所有模型请求直连企业自有网关、云厂商私有端点或内网部署模型（兼容 OpenCode V2 332+ 供应商与全局 Hub 路由）；组织密钥金库（Vault）按节点作用域热下发，聊天与日志全程零明文。',
  },
  {
    num: '03',
    enTag: 'Audit trail by default',
    title: en.value ? 'Full-Chain Audit & Governance' : '全链路审计与权限治理',
    desc: en.value
      ? 'Every sign-in, cross-agent dispatch, file transfer, schedule run, Vault grant, and 24h/30d token consumption event is recorded by default — backed by RBAC roles, network isolation, and inbox allowlists.'
      : '每次登录、跨节点派活、文件直传、定时执行、密钥审批与全网 24h/30d Token 盘点默认全量留痕，配合 RBAC 角色隔离、收件白名单与只读/受限权限模式满足企业合规要求。',
  },
  {
    num: '04',
    enTag: 'Rollout guidance',
    title: en.value ? 'Expert Architecture & Rollout Guidance' : '专家咨询与私有化交付护航',
    desc: en.value
      ? 'Core ANet engineers guide your architecture review, intranet deployment, org-matrix design, IM channel integration, and team workshops — ensuring production adoption rather than shelfware.'
      : '由 ANet 核心研发与架构师全程陪跑架构评审、内网部署、产品线×岗位组织矩阵设计、飞书/企业通道打通与团队赋能培训，确保真正跑出业务产出而非只卖源码。',
  },
])

const plans = computed(() => [
  {
    id: 'advisory',
    badge: en.value ? 'FAST START' : '轻量规范落地',
    name: en.value ? 'Enterprise Advisory' : '企业咨询方案',
    price: '¥29,999',
    unit: en.value ? '/ engagement' : '/ 套',
    audience: en.value
      ? 'Best for 10–100 person engineering & ops teams with in-house DevOps looking to standardize multi-host AI agent collaboration fast.'
      : '适用规模：10–100 人研发 / 运营团队，具备基础运维能力，希望快速规范落地多机多 Agent 协同网络。',
    featured: false,
    items: en.value
      ? [
        'Org-matrix blueprint: Product Line × Role agent division & collaboration workflow design',
        'Security architecture review: intranet topology, RBAC boundaries, inbox allowlists & Secret Vault design',
        'Multi-runtime & quota planning: Claude Code / Codex / OpenCode V2 / Antigravity BYO subscriptions & failover pool',
        '2 hands-on team workshops (admin deployment + daily dispatch, /btw side threads & Needs You approvals)',
        '30-day dedicated architect advisory group + 1 post-rollout architecture health review',
      ]
      : [
        '业务场景与组织矩阵蓝图：产品线 × 岗位职能（研发/测试/设计/增长/运维）Agent 分工与协作规范',
        '私有化安全架构评审：内网网络拓扑、RBAC 权限边界、节点收件白名单与密钥金库（Vault）方案',
        '全 Runtime 与额度池规划：Claude Code / Codex / OpenCode V2 / Antigravity 自带订阅与多账号容灾策略',
        '2 场核心团队实战工作坊（管理员运维部署 + 全员派活、/btw 插话与「需要你」拍板工作流）',
        '30 天专属核心架构师答疑群 + 落地后 1 次架构体检复盘报告',
      ],
    cta: en.value ? 'Request Advisory Plan' : '预约企业咨询方案',
  },
  {
    id: 'private',
    badge: en.value ? 'TURNKEY · RECOMMENDED' : '交钥匙交付 · 推荐',
    name: en.value ? 'Private Deployment' : '私有化部署方案',
    price: '¥99,999',
    unit: en.value ? '/ turnkey delivery' : '/ 套',
    audience: en.value
      ? 'Best for 50–1,000+ person enterprises, finance, and high-security R&D orgs needing turnkey intranet deployment and production SLA guidance.'
      : '适用规模：50–1,000+ 人中大型企业、金融/政企及强合规研发组织，需要端到端交钥匙内网交付与稳定护航。',
    featured: true,
    items: en.value
      ? [
        'Includes everything in Enterprise Advisory, plus full turnkey intranet delivery',
        'Production deployment: HA CommHub + PostgreSQL + Web Dashboard (3D Legion & Token Inventory) + enterprise client rollout config',
        'Identity & IM channels: SSO/LDAP integration guidance, Feishu / enterprise IM channel wiring & strict inbox allowlists',
        'Multi-host fleet onboarding: initial Linux / macOS / Windows node cluster, Global Hub Provider routing & Vault hot-injection sign-off',
        'Compliance & ops handover: audit log export integration, failover drill, production Runbook & 90-day dedicated engineer delivery group',
      ]
      : [
        '包含「企业咨询方案」全部内容，并升级端到端交钥匙内网交付',
        '生产级私有化部署：高可用 CommHub + PostgreSQL + Web 控制台（含 3D 军团与 Token 盘点大屏）+ 客户端企业分发配置',
        '身份与消息通道打通：SSO / LDAP 对接方案指导、飞书 / 企业 IM 通道联调与节点收件白名单配置',
        '首批多机集群上线验收：跨 Linux / macOS / Windows 节点纳管、全局 Hub Provider 统一路由与 Vault 密钥热下发实测',
        '安全审计与运维移交包：全链路审计日志归档对接、故障恢复演练、标准运维 Runbook + 90 天专属工程师护航与升级指导',
      ],
    cta: en.value ? 'Request Private Deployment' : '预约私有化部署方案',
  },
])

const timeline = computed(() => [
  {
    step: 'WEEK 1',
    title: en.value ? 'Architecture & Security Sign-off' : '需求诊断与安全架构拍板',
    desc: en.value
      ? 'Align intranet topology, RBAC / Vault policies, model gateways, and pilot team org matrix.'
      : '明确内网网络拓扑、RBAC 与密钥金库策略、自有模型网关路由，以及首批试点部门组织矩阵。',
  },
  {
    step: 'WEEK 2',
    title: en.value ? 'Intranet Deployment & Fleet Wiring' : '内网部署与多机集群联调',
    desc: en.value
      ? 'Deploy CommHub + Dashboard, connect Linux/macOS/Windows nodes, verify zero-plaintext Vault & IM channels.'
      : '完成 CommHub 与 Dashboard 私有化部署，纳管首批跨机节点并验收密钥金库、审计日志与飞书通道。',
  },
  {
    step: 'WEEK 3',
    title: en.value ? 'Team Enablement & Production Handover' : '团队工作坊赋能与验收移交',
    desc: en.value
      ? 'Run admin & practitioner workshops, complete compliance audit checks, and enter 30/90-day rollout support.'
      : '开展管理员与业务团队实战工作坊，完成审计与容灾演练验收，正式转入 30/90 天专属护航期。',
  },
])

async function copyInquiry(planLabel: string) {
  const template = en.value
    ? [
      `[ANet Enterprise Inquiry — ${planLabel}]`,
      'Company / Team size:',
      'Deployment environment (VPC / On-prem / Air-gapped):',
      'Current runtimes & models (Claude Code / Codex / OpenCode V2 / Antigravity / Self-hosted):',
      'Target timeline:',
    ].join('\n')
    : [
      `【ANet 企业对接 — ${planLabel}】`,
      '企业/团队规模：',
      '部署环境（自有 VPC / 本地机房 / 离线内网）：',
      '计划接入的 Runtime 与模型（Claude Code / Codex / OpenCode V2 / Antigravity / 自部署模型）：',
      '期望启动时间：',
    ].join('\n')
  try {
    await navigator.clipboard.writeText(template)
    copiedPlan.value = planLabel
    setTimeout(() => {
      if (copiedPlan.value === planLabel) copiedPlan.value = null
    }, 2400)
  } catch {
    copiedPlan.value = planLabel
  }
}

const wechatQr = withBase('/community/wechat-group.jpg')
</script>

<template>
  <div class="ent-page">
    <!-- Hero -->
    <section class="ent-hero">
      <span class="eyebrow">ANET FOR ENTERPRISE</span>
      <h1>
        {{
          en
            ? 'Deploy your AI Agent fleet safely inside your own perimeter'
            : '把你的 AI Agent 军团，安全部署在企业内网'
        }}
      </h1>
      <p class="ent-hero-sub">
        {{
          en
            ? 'Built for security-conscious engineering teams and enterprises: 100% self-hostable CommHub, zero-relay model keys, default audit trails, and hands-on rollout guidance from the core ANet team.'
            : '面向研发团队、中大型企业与强合规组织的私有化多 Agent 基础设施：全量自托管、密钥零中转、全链路默认审计，并由核心架构师提供标准化咨询与交钥匙交付护航。'
        }}
      </p>
      <div class="ent-hero-actions">
        <a class="cta-primary" href="#contact">
          {{ en ? 'Book Enterprise Consultation' : '预约企业方案对接' }}
        </a>
        <a class="cta-ghost" href="#plans">
          {{ en ? 'View Standardized Plans' : '查看交付方案与报价' }}
        </a>
        <a class="cta-ghost" :href="en ? '/en/concepts/security' : '/concepts/security'">
          {{ en ? 'Security Architecture →' : '阅读安全设计 →' }}
        </a>
      </div>
    </section>

    <!-- 4 CISO Security Pillars -->
    <section class="ent-section" aria-labelledby="ent-security-title">
      <div class="ent-sec-head">
        <span class="eyebrow">{{ en ? 'SECURITY & COMPLIANCE' : '企业安全官最关注的 4 张王牌' }}</span>
        <h2 id="ent-security-title">
          {{ en ? 'Enterprise trust by architecture, not promises' : '从架构底层兑现企业级安全与合规' }}
        </h2>
      </div>
      <div class="ent-sec-grid">
        <article v-for="c in securityCards" :key="c.num" class="ent-sec-card">
          <div class="ent-sec-top">
            <span class="ent-sec-num">{{ c.num }}</span>
            <span class="ent-sec-tag">{{ c.enTag }}</span>
          </div>
          <h3>{{ c.title }}</h3>
          <p>{{ c.desc }}</p>
        </article>
      </div>
    </section>

    <!-- Standardized Commercial Plans -->
    <section id="plans" class="ent-section" aria-labelledby="ent-plans-title">
      <div class="ent-sec-head">
        <span class="eyebrow">{{ en ? 'STANDARDIZED PACKAGES' : '透明标准化商业方案' }}</span>
        <h2 id="ent-plans-title">
          {{ en ? 'Two clear paths to production' : '两档清晰交付方案，拒绝模糊定制黑盒' }}
        </h2>
        <p>
          {{
            en
              ? 'Core ANet remains open source with Bring Your Own Subscriptions (0% token markup). Pay only for expert architecture advisory or turnkey private deployment.'
              : 'ANet 核心软件保持开源且自带模型订阅零加价；企业按需采购架构咨询或交钥匙私有化交付，权责与验收标准完全透明。'
          }}
        </p>
      </div>

      <div class="ent-plans-grid">
        <article
          v-for="plan in plans"
          :key="plan.id"
          :class="['ent-plan-card', { 'is-featured': plan.featured }]"
        >
          <div class="ent-plan-badge">{{ plan.badge }}</div>
          <h3>{{ plan.name }}</h3>
          <div class="ent-plan-price">
            <strong>{{ plan.price }}</strong>
            <span>{{ plan.unit }}</span>
          </div>
          <p class="ent-plan-audience">{{ plan.audience }}</p>

          <ul class="ent-plan-list">
            <li v-for="item in plan.items" :key="item">
              <span class="ent-check" aria-hidden="true">✓</span>
              <span>{{ item }}</span>
            </li>
          </ul>

          <div class="ent-plan-actions">
            <a :class="plan.featured ? 'cta-primary' : 'cta-ghost'" href="#contact">
              {{ plan.cta }}
            </a>
            <button
              type="button"
              class="ent-copy-btn"
              @click="copyInquiry(`${plan.name} ${plan.price}`)"
            >
              {{
                copiedPlan === `${plan.name} ${plan.price}`
                  ? en ? 'Brief copied ✓' : '已复制需求模板 ✓'
                  : en ? 'Copy inquiry brief' : '复制对接模板'
              }}
            </button>
          </div>
        </article>
      </div>
    </section>

    <!-- 3-Week Rollout Path -->
    <section class="ent-section" aria-labelledby="ent-rollout-title">
      <div class="ent-sec-head">
        <span class="eyebrow">{{ en ? 'DELIVERY CADENCE' : '交付节奏' }}</span>
        <h2 id="ent-rollout-title">
          {{ en ? 'From security review to live multi-host fleet in 3 weeks' : '3 周从架构评审走到全员可用' }}
        </h2>
      </div>
      <div class="ent-timeline">
        <article v-for="t in timeline" :key="t.step" class="ent-tcard">
          <span class="eyebrow">{{ t.step }}</span>
          <h3>{{ t.title }}</h3>
          <p>{{ t.desc }}</p>
        </article>
      </div>
    </section>

    <!-- Contact & Onboarding -->
    <section id="contact" class="ent-section ent-contact" aria-labelledby="ent-contact-title">
      <div class="ent-contact-grid">
        <div class="ent-contact-copy">
          <span class="eyebrow">{{ en ? 'TALK TO THE CORE TEAM' : '联系核心架构师团队' }}</span>
          <h2 id="ent-contact-title">
            {{ en ? 'Start your private rollout conversation' : '预约企业咨询或私有化评估' }}
          </h2>
          <p>
            {{
              en
                ? 'Scan the official WeChat QR code (note "Enterprise Advisory" or "Private Deployment"), or open a thread in GitHub Discussions. Our core architects respond within 1 business day.'
                : '扫码加入官方微信群后备注「企业咨询」或「私有化部署」，或通过 GitHub Discussions 发起企业评估，核心架构师将在 1 个工作日内响应对接。'
            }}
          </p>
          <div class="ent-contact-links">
            <a
              class="cta-primary"
              href="https://github.com/sleep2agi/agent-network/discussions"
              target="_blank"
              rel="noopener"
            >
              {{ en ? 'Open GitHub Discussion →' : 'GitHub Discussions 发起评估 →' }}
            </a>
            <a class="cta-ghost" :href="en ? '/en/deploy/production' : '/deploy/production'">
              {{ en ? 'Production Deploy Guide' : '生产私有化部署文档' }}
            </a>
            <a class="cta-ghost" :href="en ? '/en/download' : '/download'">
              {{ en ? 'Try Open-Source App First' : '先下载开源版体验' }}
            </a>
          </div>
          <p class="ent-contact-note">
            {{
              en
                ? 'Need an NDA or security architecture review packet first? Let us know in your first message.'
                : '支持先签署保密协议（NDA）与提供完整架构安全说明材料，欢迎先沟通再评估。'
            }}
          </p>
        </div>

        <div class="ent-qr-card">
          <img
            :src="wechatQr"
            :alt="en ? 'Agent Network official WeChat group QR code for enterprise inquiries' : 'Agent Network 官方微信对接二维码'"
            width="240"
            height="240"
            loading="lazy"
            decoding="async"
          />
          <strong>{{ en ? 'Official WeChat Direct Channel' : '官方微信对接通道' }}</strong>
          <span>{{ en ? 'Note "Enterprise ¥29,999 / ¥99,999" upon joining' : '备注「企业咨询 ¥29,999」或「私有化 ¥99,999」' }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.ent-page {
  max-width: 1120px;
  margin: 0 auto;
  padding: 56px 24px 96px;
}

.ent-hero {
  text-align: center;
  max-width: 820px;
  margin: 0 auto 64px;
}
.ent-hero h1 {
  margin: 12px 0 18px;
  font-size: clamp(2rem, 4.4vw, 3.3rem);
  font-weight: 800;
  letter-spacing: -0.035em;
  line-height: 1.1;
  color: var(--vp-c-text-1);
}
.ent-hero-sub {
  margin: 0 auto;
  max-width: 680px;
  font-size: 1.04rem;
  line-height: 1.68;
  color: var(--vp-c-text-2);
}
.ent-hero-actions {
  margin-top: 28px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 12px;
}

.ent-section {
  margin-top: 72px;
}
.ent-sec-head {
  max-width: 720px;
  margin-bottom: 28px;
}
.ent-sec-head h2 {
  margin: 8px 0 10px;
  border: 0;
  padding: 0;
  font-size: clamp(1.55rem, 3vw, 2.2rem);
  font-weight: 800;
  letter-spacing: -0.03em;
  line-height: 1.18;
  color: var(--vp-c-text-1);
}
.ent-sec-head p {
  margin: 0;
  font-size: 0.96rem;
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

.ent-sec-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.ent-sec-card {
  border: 1px solid var(--vp-c-divider);
  border-radius: 18px;
  padding: 26px;
  background: var(--vp-c-bg-soft);
  min-width: 0;
}
.ent-sec-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.ent-sec-num {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.78rem;
  font-weight: 700;
  color: var(--vp-c-brand-1);
}
.ent-sec-tag {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.72rem;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}
.ent-sec-card h3 {
  margin: 0 0 8px;
  font-size: 1.1rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.ent-sec-card p {
  margin: 0;
  font-size: 0.89rem;
  line-height: 1.68;
  color: var(--vp-c-text-2);
}

.ent-plans-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
  align-items: stretch;
}
.ent-plan-card {
  border: 1px solid var(--vp-c-divider);
  border-radius: 20px;
  padding: 30px 28px;
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.ent-plan-card.is-featured {
  border-color: var(--vp-c-brand-1);
  background: linear-gradient(160deg, var(--vp-c-brand-soft), var(--vp-c-bg-soft) 45%);
  box-shadow: 0 24px 60px -36px rgba(27, 101, 219, 0.35);
}
.ent-plan-badge {
  display: inline-block;
  align-self: flex-start;
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.08em;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  color: var(--vp-c-brand-1);
}
.ent-plan-card h3 {
  margin: 14px 0 6px;
  font-size: 1.35rem;
  font-weight: 800;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1);
}
.ent-plan-price {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  margin-top: 6px;
}
.ent-plan-price strong {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: clamp(1.9rem, 3.2vw, 2.4rem);
  font-weight: 800;
  letter-spacing: -0.03em;
  color: var(--vp-c-text-1);
}
.ent-plan-price span {
  font-size: 0.86rem;
  color: var(--vp-c-text-2);
}
.ent-plan-audience {
  margin: 12px 0 18px;
  font-size: 0.86rem;
  line-height: 1.6;
  color: var(--vp-c-text-2);
  padding-bottom: 16px;
  border-bottom: 1px solid var(--vp-c-divider);
}
.ent-plan-list {
  list-style: none;
  margin: 0 0 24px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 11px;
  flex: 1;
}
.ent-plan-list li {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 0.88rem;
  line-height: 1.58;
  color: var(--vp-c-text-1);
}
.ent-check {
  color: #10b981;
  font-weight: 800;
  flex-shrink: 0;
}
.ent-plan-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.ent-copy-btn {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 0.82rem;
  font-weight: 600;
  padding: 12px 16px;
  border-radius: 10px;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}
.ent-copy-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}

.ent-timeline {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}
.ent-tcard {
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  padding: 22px;
  background: var(--vp-c-bg-soft);
  min-width: 0;
}
.ent-tcard h3 {
  margin: 8px 0 8px;
  font-size: 1rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.ent-tcard p {
  margin: 0;
  font-size: 0.86rem;
  line-height: 1.62;
  color: var(--vp-c-text-2);
}

.ent-contact {
  border: 1px solid var(--vp-c-divider);
  border-radius: 22px;
  padding: 36px;
  background: linear-gradient(145deg, var(--vp-c-bg-soft), var(--vp-c-bg));
}
.ent-contact-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(0, 280px);
  gap: 32px;
  align-items: center;
}
.ent-contact-copy h2 {
  margin: 8px 0 12px;
  border: 0;
  padding: 0;
  font-size: clamp(1.45rem, 2.8vw, 2rem);
  font-weight: 800;
  letter-spacing: -0.025em;
  color: var(--vp-c-text-1);
}
.ent-contact-copy p {
  margin: 0;
  font-size: 0.92rem;
  line-height: 1.68;
  color: var(--vp-c-text-2);
}
.ent-contact-links {
  margin-top: 22px;
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.ent-contact-note {
  margin-top: 16px !important;
  font-size: 0.8rem !important;
  opacity: 0.82;
}

.ent-qr-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 8px;
  padding: 18px;
  border-radius: 16px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}
.ent-qr-card img {
  width: 200px;
  max-width: 100%;
  height: auto;
  border-radius: 10px;
  display: block;
}
.ent-qr-card strong {
  font-size: 0.86rem;
  color: var(--vp-c-text-1);
}
.ent-qr-card span {
  font-size: 0.76rem;
  color: var(--vp-c-text-2);
}

@media (max-width: 860px) {
  .ent-sec-grid,
  .ent-plans-grid,
  .ent-timeline,
  .ent-contact-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 640px) {
  .ent-page {
    padding: 36px 16px 72px;
  }
  .ent-plan-card,
  .ent-contact {
    padding: 22px 18px;
  }
}
</style>
