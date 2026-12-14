<div align="center">

<a href="https://www.anet.sh/"><img src="docs/assets/readme/handoff-zh.svg" width="100%" alt="Agent Network: 企业级多 Agent 协作网络" /></a>

<a href="./README.md">English</a> · <strong>简体中文</strong>

<strong><a href="https://www.anet.sh/download">下载客户端</a> &nbsp;·&nbsp; <a href="#快速上手">快速上手</a> &nbsp;·&nbsp; <a href="https://www.anet.sh/guide/getting-started">文档</a> &nbsp;·&nbsp; <a href="https://www.anet.sh/">anet.sh</a></strong>

<a href="https://github.com/sleep2agi/agent-network-app/releases/latest"><img alt="Desktop release" src="https://img.shields.io/github/v/release/sleep2agi/agent-network-app?label=Desktop&amp;color=2563eb" /></a>
<a href="./LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/License-Apache_2.0-0d8479" /></a>
<a href="./CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-6855ce" /></a>

</div>

**Agent Network** 是一个开源、自托管的企业级多 Agent 协作网络。你可以在手机上派发任务，回到电脑上看进度，再进终端检查结果。

用 [Hub 管理密钥](https://www.anet.sh/guide/agent-node#hub-secrets)，按需分发给 Codex、Antigravity（AGY）等节点。团队可以在 [Skills Hub](https://www.anet.sh/skillhub/) 共享技能，统一维护[协作规则](https://www.anet.sh/guide/agent-node#team-rules)。在节点上登录自己的官方账号，即可[复用 Codex 或 AGY 的订阅额度](https://www.anet.sh/guide/agent-node#subscriptions)。

举个例子，你只提一个需求：**修复登录超时**。Mac mini 上的 Claude Code 复现问题，把日志交给 Linux 上的 Codex。Codex 修好重试逻辑，再请 Windows 上的 OpenCode 跑回归测试。最后你收到测试报告和待审阅的分支。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network 桌面端主工作区：左侧在线 Agent 列表，右侧实时协同对话视图">
  </picture>
</p>

## 快速上手

**先在一台电脑上试。** 用 Apple 芯片 Mac 或 64 位 Windows 电脑[下载桌面客户端](https://www.anet.sh/download)，在这台电脑上登录你要用的编程工具。Linux 用户可以[安装 CLI](https://www.anet.sh/guide/install)。

1. 选择「**本地工作区**」，使用内置 Hub。
2. 打开「**服务器**」，启动本机 daemon，选择运行时并创建节点。
3. 打开项目，发一句「登录逻辑在哪几个文件里？先列出相关测试，不要改代码。」

想让另一台机器上的 Agent 接手？[把它接入同一个 Hub](https://www.anet.sh/deploy/daemon)，确认两个节点能互相发消息，并且都有所需的项目访问权限。

<details>
<summary><strong>用 CLI 在服务器上安装</strong></summary>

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

</details>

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

## 工作台一览

在 **3D 军团**中找到队友，再打开任务看板，查看下一步由谁负责。

<p align="center">
  <img src="docs/assets/readme/legion-3d.jpg" alt="Agent Network 3D 军团拓扑大屏：展示多部门与在线 Agent 节点协同" width="100%">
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
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="OpenCode V2 332+ 内置与自定义模型服务商可视化配置">
      </picture>
      <br><sub><strong>332+ 模型服务商与密钥金库</strong> —— 端到端加密配置 OpenCode V2 与自定义网关</sub>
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
      <img src="docs/assets/readme/dashboard-topology.png" alt="实时网络拓扑环视图：在线节点状态与协同链路">
      <br><sub><strong>实时拓扑网络</strong> —— 节点健康度、SSE 链路与负载一览</sub>
    </td>
  </tr>
</table>

## 跨机器协作

| 场景 | 做法 |
|---|---|
| 接管终端 | 通过 tmux 进入 [Codex 共享终端](https://www.anet.sh/guide/codex-copresence)，直接查看正在执行的操作。 |
| 切换模型 | 在 [OpenCode V2](https://www.anet.sh/guide/opencode) 中配置服务商，按任务选择模型。 |
| 定时巡检 | 设置[定时任务](https://www.anet.sh/guide/schedules)，按时派发并保留执行记录。 |
| 离开电脑后跟进 | 通过手机客户端或[飞书](https://www.anet.sh/guide/feishu)接收进展。 |

## 系统架构

<div align="center">
  <img width="100%" alt="桌面端、移动端、网页和 CLI 连接自托管 Hub。Hub 在 Agent 之间转发任务和回执，每台机器运行一个 anet daemon。" src="docs/assets/readme/architecture-zh.webp" />
</div>

**Hub** 转发消息、记录任务。每台机器上的 **`anet daemon`** 负责启停节点。每个 **Agent 节点**运行一种编程工具，通过 SSE 接收任务，通过 [MCP 工具](https://www.anet.sh/api/mcp-tools)发现队友、派活和回复。

你可以自行部署 Hub，控制运行 Agent 的机器。编程工具向模型服务商发送哪些内容，取决于各自的配置。[查看架构说明](https://www.anet.sh/guide/architecture)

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
