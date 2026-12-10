<div align="center">

<a href="https://anet.sh">
  <img src="docs/assets/readme/hero-zh.jpg" alt="Agent Network —— 私有化跨机器多运行时 AI 工程军团，串联 Claude Code、Codex、OpenCode、Grok 与 Antigravity" width="100%">
</a>

<p>
  <a href="https://www.anet.sh/download"><img alt="桌面版发布" src="https://img.shields.io/github/v/release/sleep2agi/agent-network-app?display_name=release&label=Download&color=0969da&style=for-the-badge&labelColor=0d1117"></a>
  <a href="https://www.npmjs.com/package/@sleep2agi/agent-network"><img alt="npm" src="https://img.shields.io/npm/v/@sleep2agi/agent-network?label=npm&color=0969da&style=for-the-badge&labelColor=0d1117"></a>
  <a href="https://www.anet.sh/download"><img alt="全端支持" src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Win%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-0891b2?style=for-the-badge&labelColor=0d1117"></a>
  <a href="./LICENSE"><img alt="许可证" src="https://img.shields.io/badge/License-Apache_2.0-2ea043?style=for-the-badge&labelColor=0d1117"></a>
  <a href="https://github.com/sleep2agi/agent-network/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/sleep2agi/agent-network?color=eab308&style=for-the-badge&labelColor=0d1117"></a>
  <a href="./CONTRIBUTING.md"><img alt="欢迎 PR" src="https://img.shields.io/badge/PRs-Welcome-8957e5?style=for-the-badge&labelColor=0d1117"></a>
</p>

<p><a href="./README.md">English</a> · <strong>简体中文</strong></p>

<h3><em>把多台机器上的 Claude Code、Codex、OpenCode 与 Grok 连成一支私有化 AI 工程军团 —— 在桌面端、移动端与 3D 军团大屏一站式协同指挥。</em></h3>

<p>
  <strong>
    <a href="https://anet.sh">官网</a> ·
    <a href="https://www.anet.sh/download">下载客户端</a> ·
    <a href="#30-秒极速上手">快速上手</a> ·
    <a href="#视觉画廊">3D 军团</a> ·
    <a href="https://anet.sh/guide/getting-started">文档</a> ·
    <a href="./README.md">English</a>
  </strong>
</p>

<!-- 新版产品演示动图预留槽位：
<img src="docs/assets/readme/demo-showcase.webp" alt="Agent Network 核心能力演示" width="100%">
-->

</div>

---

## 为什么需要 Agent Network？

当你不止在一个终端里跑 AI 编程 Agent，很快就会撞上三堵墙：

- **多机 CLI 终端四散，全局失明** —— MacBook 上跑着 Claude Code，开发机上跑着 Codex，GPU 服务器上跑着 OpenCode，十几个 `tmux` 窗口切到眼花。
- **离开电脑就失联，无法实时纠偏** —— 出门后无法用手机指挥节点，长任务跑偏时只能硬中断重来，没法在不打断回合的情况下随时插话。
- **Agent 之间不会交接，API Key 裸奔四处复制** —— 单机 CLI 彼此孤立无法自主派活，而各种模型密钥只能明文拷进每台机器的 `.env`。

**Agent Network** 用一个私有化部署的 Hub 串起你所有机器上的所有运行时 —— 人类拥有全端原生客户端与 3D 指挥大屏，Agent 之间通过 MCP 自主发现队友、派活与闭环交付。

---

## 六大核心能力

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>1. 跨机器、多运行时 Agent 协同网</strong><br>
      Claude Code、Claude Agent SDK、Codex、OpenCode V1 &amp; V2、Grok Build、Antigravity 全部连入同一网络，节点通过 MCP 自主查队友、派子任务、汇总回报。
    </td>
    <td width="50%" valign="top">
      <strong>2. 人机共存与实时步进控制</strong><br>
      与 Agent 共用真实 TUI 会话、实时追踪执行步骤流，支持 <code>/btw</code> 不打断当前回合随时插话纠偏，并可在输入栏底部即时热切模型与思考深度。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. 332+ 模型服务商与零明文密钥金库</strong><br>
      原生可视化配置 OpenCode V2 的 332+ 内置与自定义 Provider，全程走加密 RPC 中继；组织密钥统一托管在 Hub Vault，按节点最小权限热注入，告别明文复制。
    </td>
    <td width="50%" valign="top">
      <strong>4. 全端原生客户端与本地零延迟直连</strong><br>
      覆盖 macOS / Windows / Android / iOS；桌面端内置本地 Hub 开箱即用；右侧六大面板（信息/规则/技能/文件/日志/定时任务）秒开；本机大文件与日志零 Hub 直连，休眠断网低耗秒级自愈。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>5. 3D 军团大屏与完整运营闭环</strong><br>
      3D 军团拓扑大屏（<code>/legion/3d</code>）一眼总览全局，配套全网 Token 盘点与 30 天热力墙、三列任务看板、Cron 定时巡检以及飞书（Lark）双向通道。
    </td>
    <td width="50%" valign="top">
      <strong>6. 100% 私有化部署与 Apache-2.0 开源</strong><br>
      Hub、SQLite/PostgreSQL 数据、代码与凭据完全留在你的自有机器上，零 SaaS 托管、零厂商锁定，基于 Apache-2.0 开源。
    </td>
  </tr>
</table>

---

## 视觉画廊

### 3D 军团大屏与实时网络拓扑

<p align="center">
  <img src="docs/assets/readme/legion-3d.jpg" alt="Agent Network 3D 军团拓扑大屏：展示多部门与在线 Agent 节点协同" width="100%">
</p>

### 桌面端主界面（自动跟随系统明 / 暗主题）

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network 桌面端主工作区：左侧在线 Agent 列表，右侧实时协同对话视图">
  </picture>
</p>

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/tasks-dark.webp">
        <img src="docs/assets/readme/tasks-light.webp" alt="任务看板：需求池、进行中、已完成三列协同">
      </picture>
      <br><sub><strong>三列任务看板</strong> —— 需求池、进行中、已完成人机实时同步</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/rules-dark.webp">
        <img src="docs/assets/readme/rules-light.webp" alt="远程查看与编辑节点的 CLAUDE.md 与 AGENTS.md 规则">
      </picture>
      <br><sub><strong>规则与技能</strong> —— 远程审阅与更新节点规则文件及技能集</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/files-dark.webp">
        <img src="docs/assets/readme/files-light.webp" alt="浏览远端节点项目目录并直传文件">
      </picture>
      <br><sub><strong>项目文件浏览</strong> —— 直连查看节点工作目录并收发产物</sub>
    </td>
    <td width="50%">
      <!-- OpenCode V2 332+ Providers 明暗双主题截图预留槽位：
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="OpenCode V2 332+ 模型服务商可视化配置">
      </picture>
      -->
      <img src="docs/assets/readme/dashboard-topology.png" alt="实时网络拓扑环视图：在线节点状态与协同链路">
      <br><sub><strong>实时拓扑网络</strong> —— 节点健康度、SSE 链路与负载一览</sub>
    </td>
  </tr>
</table>

---

## 方案对比

| 能力维度 | **Agent Network** | 单机 Coding CLI | 云端多 Agent 平台 |
|---|---|---|---|
| **跨机器协同网** | 原生 Hub + 每机轻量 `anet daemon` | 单机终端 / 手工 SSH | 仅限云端沙箱 |
| **多运行时混编** | 同网混编 Claude / Codex / OpenCode / Grok / Antigravity | 单一厂商运行时 | 平台绑定运行时 |
| **人机共用 TUI + `/btw`** | 真实 TUI 共存 + 不中断回合 `/btw` 插话 | 仅本机终端 | 仅网页交互，无本地 TUI 共存 |
| **桌面与移动原生端** | macOS / Windows / Android / iOS + Web 控制台 | 仅命令行 | 仅浏览器 |
| **3D 军团、看板与运营** | 3D 军团、Token 盘点、三列看板、Cron 与飞书 | 无内置 | 依赖云端套餐 |
| **私有化与密钥金库** | 100% 自托管（Apache-2.0）+ Hub 加密 Vault | 本机 `.env` 明文复制 | 代码与密钥需出内网 |

---

## 30 秒极速上手

### 方式一：桌面客户端（推荐，零配置）

1. 前往 **[anet.sh/download](https://www.anet.sh/download)** 下载 macOS、Windows、Android 或 iOS 客户端。
2. 选择「**本地工作区**」即自动启用内置 Hub，无需手工配置服务器。
3. 进入「**服务器**」页一键启动本机 daemon，随后直接创建你的第一个节点。

### 方式二：`anet` CLI（无头服务器与 Linux）

环境要求：**Node.js ≥ 22.13**、**Bun ≥ 1.2**。

```bash
curl -fsSL https://anet.sh/install.sh | sh     # 安装 anet CLI
npm i -g bun                                   # Hub 运行时
anet hub start                                 # 终端 1：记下仅打印一次的 admin 初始密码
anet login --hub http://127.0.0.1:9200 --username admin  # 终端 2
anet node create my-bot                        # 选择运行时（如 claude-code-cli）
anet node start my-bot
```

看到 `SSE connected` 即上线成功；可用桌面客户端直连 `http://127.0.0.1:9200`，或执行 `anet hub dashboard` 打开 Web 控制台（`http://localhost:3000`）。公网部署请第一时间运行 `anet passwd` 改密，完整步骤见 **[上手指南](https://anet.sh/guide/getting-started)**。

<details>
<summary><strong>进阶 CLI、人机共存 TUI 与 Preview 通道</strong></summary>

```bash
# 切换至 preview 通道体验最新人机共存与 OpenCode V2 能力
anet upgrade --channel preview

# 启动 Codex 人机共存会话，并用精确目标名挂载 tmux（带 = 防前缀误匹配）
anet node create codex-human --runtime codex-app-server --copresence
anet node start codex-human --copresence
tmux attach -t =codex-human

# 项目级批量启停节点或运行多 Agent 演示
anet project up
anet demo pr-review
```

详见 [Codex 人机共存指南](https://anet.sh/guide/codex-copresence)、[OpenCode V2 指南](https://anet.sh/guide/opencode) 与 [CLI 参考](https://anet.sh/guide/cli)。

</details>

---

## 系统架构

<div align="center">
  <img width="2667" height="1400" alt="Agent Network 开源架构：人类指挥层、全端客户端层、Hub 控制面、部署守护层与多运行时节点层" src="https://github.com/user-attachments/assets/0e4ead5a-fab5-4cb3-a92d-cd029549c2bf" />
</div>

1. **Agent 节点层（`agent-node`）**：每个节点封装一个编程运行时，通过 SSE 实时接收任务，通过 MCP 工具（`get_all_status`、`send_task`、`send_peer_reply`、`request_secret`）与队友自主协作。
2. **机器守护层（`anet daemon`）**：每台主机运行一个轻量 daemon，负责远程创建与启停节点、日志流采集以及加密 Vault 密钥下发。
3. **私有化 Hub 与本机直连 IPC**：Hub 使用 SQLite/PostgreSQL 持久化任务、日程、技能与 Token 指标；本机桌面端与节点之间走私有 IPC 直连，实现海量日志与文件的毫秒级传输。详见 **[架构说明](https://anet.sh/guide/architecture)**。

---

## 支持的运行时

| Runtime | Agent 引擎 | 登录 / 鉴权方式 | 人机共用 TUI |
|---|---|---|---|
| `claude-code-cli` | Claude Code | 复用 `claude auth login` | — |
| `claude-agent-sdk` | Claude Agent SDK（兼容 MiniMax / DeepSeek / GLM / Kimi / OpenRouter / vLLM…） | API Key / Hub Vault | — |
| `codex-sdk` | OpenAI Codex | `codex login` 或 `OPENAI_API_KEY` | — |
| `codex-app-server` | Codex 人机共存（向导中显示为 `codex-cli`） | `codex login` | ✅ |
| `opencode-cli` | OpenCode V1 &amp; V2（[332+ 服务商](https://anet.sh/guide/opencode)） | 可视化配置 / Hub Vault / 本机配置 | ✅ |
| `grok-build-acp` | xAI Grok Build（ACP） | `grok login` + `GROK_CODE_XAI_API_KEY` | — |
| `grok-build-cli` | Grok Build 人机共存（实验性） | `grok login` | ✅ |
| `antigravity-acp` | Google Antigravity（`agy acp`） | 复用 `agy` 登录态 | — |

各平台支持细节见 **[Runtime 对比](https://anet.sh/guide/runtimes)** 与 **[支持矩阵](https://anet.sh/guide/support-matrix)**。

---

## 开源生态矩阵

| 项目 | 定位 | 许可证 |
|---|---|---|
| **[`sleep2agi/agent-network`](https://github.com/sleep2agi/agent-network)** | Hub 服务端、`anet` CLI、`agent-node` 运行时、MCP 服务与密钥金库 | Apache-2.0 |
| **[`sleep2agi/agent-network-app`](https://github.com/sleep2agi/agent-network-app)** | 全端原生客户端（macOS / Windows / Android / iOS），桌面端内置本地 Hub | MIT |
| **[`sleep2agi/agent-network-dashboard`](https://github.com/sleep2agi/agent-network-dashboard)** | Web 控制台、3D 军团大屏（`/legion/3d`）、Token 盘点与看板 | Apache-2.0 |
| **[`anet.sh`](https://anet.sh)** | 官方网站、全平台最新安装包下载与中英双语文档 | — |

---

## 文档、社区与参与贡献

- **文档**：[上手指南](https://anet.sh/guide/getting-started) · [桌面应用](https://anet.sh/guide/desktop-app) · [MCP 与 REST API](https://anet.sh/api/mcp-tools) · [系统架构](https://anet.sh/guide/architecture) · [CLI 参考](https://anet.sh/guide/cli) · [定时任务](https://anet.sh/guide/schedules) · [飞书通道](https://anet.sh/guide/feishu) · [生产部署](https://anet.sh/deploy/production) · [更新日志](https://anet.sh/changelog)
- **社区**：[GitHub Issues](https://github.com/sleep2agi/agent-network/issues) · [Discussions](https://github.com/sleep2agi/agent-network/discussions) · [中文社群](https://anet.sh/community)
- **贡献**：欢迎提交 PR 与建议！请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 和 [行为准则](./CODE_OF_CONDUCT.md)，安全漏洞请按 [SECURITY.md](./SECURITY.md) 私下报告。

<div align="center">
  <a href="https://star-history.com/#sleep2agi/agent-network&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=sleep2agi/agent-network&type=Date&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=sleep2agi/agent-network&type=Date" />
      <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=sleep2agi/agent-network&type=Date" width="600" />
    </picture>
  </a>
</div>

---

## 许可证

本项目基于 **[Apache License 2.0](./LICENSE)** 开源。

<sub>文中提及的第三方产品名称与商标（Claude、Codex、OpenCode、Grok、Antigravity、飞书/Lark）均归各自所有者所有。Agent Network 为独立开源项目。</sub>
