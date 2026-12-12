<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ lang?: 'zh' | 'en' }>()
const en = computed(() => props.lang === 'en')

const pillars = computed(() => [
  {
    kicker: 'OPEN SOURCE',
    title: en.value ? 'MIT & Apache-2.0 Open Source' : 'MIT / Apache-2.0 开源可控',
    desc: en.value
      ? 'Client apps (MIT) and core Hub / CLI / Dashboard (Apache-2.0) are fully auditable with zero vendor lock-in.'
      : '原生客户端（MIT）与核心 Hub / CLI / Web 大屏（Apache-2.0）代码全公开，无黑盒锁定。',
  },
  {
    kicker: 'ZERO MARKUP',
    title: en.value ? 'Bring Your Own Subscriptions' : '自带订阅零加价（BYO）',
    desc: en.value
      ? 'Reuse your existing Claude, Codex, Antigravity, and OpenCode subscriptions or keys at 0% markup — future-ready for ANet Plan.'
      : '直接接入你已有的 Claude / Codex / AGY / OpenCode 订阅与 API Key，平台零加价；未来同步兼容一站式 ANet Plan。',
  },
  {
    kicker: 'EVERY DEVICE',
    title: en.value ? 'All-Platform Native Experience' : '全平台原生协同',
    desc: en.value
      ? 'Desktop (macOS / Windows / Linux) with bundled local Hub, mobile (iOS / Android) for on-the-go sign-offs, plus Web 3D Legion.'
      : 'macOS / Windows / Linux 桌面端（内置本地 Hub）+ iOS / Android 手机随时拍板 + Web 3D 军团大屏。',
  },
])

const rows = computed(() => [
  {
    dim: en.value ? 'Execution Topology' : '运行拓扑',
    anet: en.value
      ? 'Distributed multi-host mesh (Mac mini + Cloud Linux + Windows working as one network)'
      : '分布式多机协同（Mac mini / 云端研发机 / Windows 跨机互联）',
    ide: en.value
      ? 'Single local machine only; stops when laptop sleeps'
      : '局限于单台本机进程，合盖即断联',
  },
  {
    dim: en.value ? 'Organization Model' : '组织形态',
    anet: en.value
      ? 'Product Line × Role org matrix with shared task board & /btw side threads'
      : '产品线 × 岗位职能多部门组织矩阵，人机共用任务看板与 /btw',
    ide: en.value
      ? 'Solo single-window chat or isolated local worktrees'
      : '单人单窗口会话或孤立本地分支',
  },
  {
    dim: en.value ? 'Permissions & Isolation' : '权限与安全边界',
    anet: en.value
      ? 'RBAC roles, multi-network isolation, node inbox allowlists & readonly/restricted modes'
      : 'RBAC 角色权限 + 网络隔离 + 节点收件白名单 + 只读/受限模式',
    ide: en.value
      ? 'No team RBAC or inter-agent access control'
      : '缺乏团队级权限边界与收件隔离',
  },
  {
    dim: en.value ? 'Secrets Management' : '密钥管理',
    anet: en.value
      ? 'Network-level encrypted Secret Vault with scoped hot-injection & zero plaintext in chats'
      : '网络级密钥金库（Vault）热下发、按节点授权，聊天日志零明文',
    ide: en.value
      ? 'Plaintext .env files scattered across developer laptops'
      : '明文 .env 散落各台开发机，难以审计回收',
  },
  {
    dim: en.value ? 'Model & Provider Routing' : '模型与 Provider 路由',
    anet: en.value
      ? 'Global Hub Provider registry (332+ OpenCode V2 & custom endpoints) + multi-account quota pool'
      : '全局 Hub Provider 统一路由（332+ 供应商）+ 多账号额度池管理',
    ide: en.value
      ? 'Manual per-machine API key & model setup'
      : '每台机器逐一手工配置 Key 与模型',
  },
  {
    dim: en.value ? 'Team Scope' : '覆盖岗位',
    anet: en.value
      ? 'Engineering, QA, Design, Growth, Ops & Finance agents collaborating on one Hub'
      : '研发、测试、设计、增长、运营、财务全岗位 Agent 统一协同',
    ide: en.value
      ? 'Code-editor centric; non-engineering roles left out'
      : '仅聚焦个人写码场景，非研发岗位无法接入',
  },
  {
    dim: en.value ? 'Mobile & IM Reach' : '跨端触达与拍板',
    anet: en.value
      ? 'Desktop + iOS/Android Needs You approvals + Feishu / team IM channels'
      : '桌面端 + iOS/Android 手机随时审批 + 飞书等企业通道打通',
    ide: en.value
      ? 'Tethered to desktop IDE terminal'
      : '必须守在电脑终端前盯屏',
  },
])
</script>

<template>
  <section class="home-compare" aria-labelledby="home-compare-title">
    <!-- 3 Open-Source Pillars -->
    <div class="hc-pillars">
      <article v-for="p in pillars" :key="p.kicker" class="hc-pillar">
        <span class="eyebrow">{{ p.kicker }}</span>
        <h3>{{ p.title }}</h3>
        <p>{{ p.desc }}</p>
      </article>
    </div>

    <!-- Structured Comparison -->
    <div class="hc-head">
      <span class="eyebrow">{{ en ? 'WHY AGENT NETWORK' : '核心差异化护城河' }}</span>
      <h2 id="home-compare-title">
        {{ en ? 'ANet vs. Solo Coding IDEs & Single-Machine Wrappers' : 'ANet vs 个人写码 IDE / 单机包装器' }}
      </h2>
      <p>
        {{
          en
            ? 'Great coding agents already exist. ANet turns them from isolated local tools into a governed, multi-machine organization.'
            : '优秀的单点 Agent 已经很多；ANet 解决的是把它们从「单机工具」升级为「可治理的分布式多机组织网络」。'
        }}
      </p>
    </div>

    <!-- Desktop table -->
    <div class="hc-table-wrap">
      <table class="hc-table">
        <thead>
          <tr>
            <th>{{ en ? 'Dimension' : '能力维度' }}</th>
            <th class="is-anet">Agent Network (ANet)</th>
            <th>{{ en ? 'Solo Coding IDE / Local Wrapper' : '个人写码 IDE / 单机包装器' }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in rows" :key="r.dim">
            <td class="hc-dim">{{ r.dim }}</td>
            <td class="hc-anet">
              <span class="hc-mark is-yes" aria-hidden="true">✓</span>
              <span>{{ r.anet }}</span>
            </td>
            <td class="hc-ide">
              <span class="hc-mark is-no" aria-hidden="true">—</span>
              <span>{{ r.ide }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Mobile stacked cards (zero horizontal clipping at 320px) -->
    <div class="hc-mobile-cards">
      <article v-for="r in rows" :key="r.dim + '-m'" class="hc-mcard">
        <div class="hc-mcard-dim">{{ r.dim }}</div>
        <div class="hc-mcard-row is-anet">
          <span class="hc-mcard-label">ANet</span>
          <p>{{ r.anet }}</p>
        </div>
        <div class="hc-mcard-row is-ide">
          <span class="hc-mcard-label">{{ en ? 'Solo IDE' : '单机工具' }}</span>
          <p>{{ r.ide }}</p>
        </div>
      </article>
    </div>

    <!-- Enterprise bridge strip -->
    <div class="hc-ent-bridge">
      <div class="hc-ent-copy">
        <strong>{{ en ? 'Rolling out across an engineering team or enterprise?' : '准备在团队或企业内网规模化落地？' }}</strong>
        <span>
          {{
            en
              ? 'Self-hostable Hub, zero-relay keys, audit trail by default, and standardized Advisory / Private Deployment packages.'
              : '全私有化自托管、密钥零中转、全链路审计，提供标准化企业咨询（¥29,999）与交钥匙私有化部署（¥99,999）方案。'
          }}
        </span>
      </div>
      <a class="hc-ent-btn" :href="en ? '/en/enterprise' : '/enterprise'">
        {{ en ? 'Explore Enterprise →' : '查看企业私有化方案 →' }}
      </a>
    </div>
  </section>
</template>

<style scoped>
.home-compare {
  max-width: 1152px;
  margin: 72px auto 0;
  padding: 0 24px;
}

.hc-pillars {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
  margin-bottom: 64px;
}
.hc-pillar {
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  padding: 24px;
  background: var(--vp-c-bg-soft);
  min-width: 0;
}
.hc-pillar h3 {
  margin: 8px 0 8px;
  font-size: 1.05rem;
  font-weight: 700;
  letter-spacing: -0.015em;
  color: var(--vp-c-text-1);
}
.hc-pillar p {
  margin: 0;
  font-size: 0.88rem;
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

.hc-head {
  max-width: 720px;
  margin-bottom: 28px;
}
.hc-head h2 {
  margin: 8px 0 10px;
  border: 0;
  padding: 0;
  font-size: clamp(1.6rem, 3vw, 2.25rem);
  line-height: 1.18;
  letter-spacing: -0.03em;
  color: var(--vp-c-text-1);
}
.hc-head p {
  margin: 0;
  font-size: 0.98rem;
  line-height: 1.65;
  color: var(--vp-c-text-2);
}

.hc-table-wrap {
  border: 1px solid var(--vp-c-divider);
  border-radius: 16px;
  overflow: hidden;
  background: var(--vp-c-bg);
}
.hc-table {
  width: 100%;
  border-collapse: collapse;
  margin: 0;
  display: table;
}
.hc-table thead tr {
  background: var(--vp-c-bg-soft);
}
.hc-table th,
.hc-table td {
  text-align: left;
  padding: 15px 18px;
  border-bottom: 1px solid var(--vp-c-divider);
  border-left: 0;
  border-right: 0;
  vertical-align: top;
  font-size: 0.88rem;
  line-height: 1.55;
}
.hc-table tbody tr:last-child td { border-bottom: 0; }
.hc-table th {
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: var(--vp-c-text-2);
}
.hc-table th.is-anet {
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}
.hc-dim {
  font-weight: 700;
  color: var(--vp-c-text-1);
  width: 21%;
}
.hc-anet {
  background: rgba(27, 101, 219, 0.03);
  color: var(--vp-c-text-1);
  font-weight: 500;
  width: 44%;
}
:global(.dark) .hc-anet {
  background: rgba(94, 155, 255, 0.05);
}
.hc-ide {
  color: var(--vp-c-text-2);
  width: 35%;
}
.hc-mark {
  display: inline-block;
  margin-right: 8px;
  font-weight: 800;
}
.hc-mark.is-yes { color: #10b981; }
.hc-mark.is-no { color: var(--vp-c-text-2); opacity: 0.6; }

.hc-mobile-cards {
  display: none;
  flex-direction: column;
  gap: 10px;
}
.hc-mcard {
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  padding: 14px;
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hc-mcard-dim {
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.hc-mcard-row {
  border-radius: 10px;
  padding: 8px 10px;
  font-size: 0.82rem;
  line-height: 1.5;
}
.hc-mcard-row.is-anet {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-text-1);
}
.hc-mcard-row.is-ide {
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
}
.hc-mcard-label {
  display: inline-block;
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  margin-bottom: 2px;
  color: var(--vp-c-brand-1);
}
.hc-mcard-row.is-ide .hc-mcard-label {
  color: var(--vp-c-text-2);
}
.hc-mcard-row p {
  margin: 0;
  overflow-wrap: anywhere;
}

.hc-ent-bridge {
  margin-top: 24px;
  padding: 22px 26px;
  border-radius: 16px;
  border: 1px solid var(--vp-c-divider);
  background: linear-gradient(135deg, var(--vp-c-bg-soft), var(--vp-c-bg));
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.hc-ent-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-width: 720px;
  min-width: 0;
}
.hc-ent-copy strong {
  font-size: 0.98rem;
  color: var(--vp-c-text-1);
}
.hc-ent-copy span {
  font-size: 0.86rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}
.hc-ent-btn {
  display: inline-flex;
  align-items: center;
  padding: 10px 18px;
  border-radius: 10px;
  font-size: 0.86rem;
  font-weight: 600;
  text-decoration: none !important;
  background: var(--vp-c-brand-1);
  color: #ffffff !important;
  transition: transform 0.15s ease, opacity 0.15s ease;
}
:global(.dark) .hc-ent-btn { color: #0b0b0d !important; }
.hc-ent-btn:hover { transform: translateY(-1px); opacity: 0.94; }

@media (max-width: 900px) {
  .hc-pillars {
    grid-template-columns: minmax(0, 1fr);
    margin-bottom: 44px;
  }
}

@media (max-width: 760px) {
  .home-compare {
    padding: 0 16px;
    margin-top: 52px;
  }
  .hc-table-wrap { display: none; }
  .hc-mobile-cards { display: flex; }
  .hc-ent-bridge { padding: 18px; }
}
</style>
