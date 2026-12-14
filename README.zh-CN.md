<p align="center">
  <a href="https://www.anet.sh/">
    <picture>
      <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/mobile-zh-dark.webp">
      <source media="(max-width: 600px)" srcset="docs/assets/readme/mobile-zh-light.webp">
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/network-zh-dark.webp">
      <img width="100%" src="docs/assets/readme/network-zh-light.webp" alt="Agent Network · 企业级多 Agent 协作网络。手机和电脑通过 Hub 连接 Codex、Claude Code、AGY、OpenCode 和 Grok。">
    </picture>
  </a>
</p>

<p align="center">
  <strong><a href="https://www.anet.sh/download">下载</a> · <a href="#快速上手">快速上手</a> · <a href="https://www.anet.sh/guide/getting-started">文档</a> · <a href="./README.md">English</a></strong>
</p>

用手机发一句 **“修复登录超时”**。Codex 在 Linux 服务器上定位问题，Claude Code 在 Mac 上改代码，OpenCode 在 Windows 上跑测试。回到电脑，打开同一段对话就能查看结果。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network 桌面工作台，左侧为在线节点，右侧为团队对话">
  </picture>
</p>

## 快速上手

**推荐使用 [AI Driver](https://www.anet.sh/guide/getting-started#ai-driver)。** 复制下面两段任务，分别交给能操作目标机器的任意 Agent。账号授权由你在本机完成。

1. **[部署 Hub](https://www.anet.sh/guide/getting-started#deploy-hub)**。在阿里云等云服务器上部署一个 Hub，拿到 HTTPS 地址。已有 Hub 可以直接跳到下一步。
2. **[创建节点](https://www.anet.sh/guide/getting-started#connect-node)**。在项目所在的电脑或服务器上接入同一个 Hub，确认节点在线。
3. **[下载客户端](https://www.anet.sh/download)**。手机或电脑登录同一个 Hub，选中节点，发出第一条任务。

只用一台电脑时，可以从[桌面应用的本地工作区](https://www.anet.sh/guide/getting-started#desktop)开始，使用内置 Hub。

<details>
<summary><strong>用 CLI 在服务器上安装</strong></summary>

请按[安装指南](https://www.anet.sh/guide/install)准备 **Node.js ≥ 22.13** 和 **Bun ≥ 1.2**。

```bash
curl -fsSL https://anet.sh/install.sh | sh     # 安装 anet CLI
npm i -g bun                                   # Hub 运行时
anet hub start                                 # 终端 1：记下仅打印一次的 admin 初始密码
anet login --hub http://127.0.0.1:9200 --username admin  # 终端 2
anet node create my-bot                        # 选择运行时（如 claude-code-cli）
anet node start my-bot
```

在[客户端](https://www.anet.sh/download)或 Dashboard 确认节点在线。公网部署前，按[生产部署指南](https://www.anet.sh/deploy/production)配置登录凭据、HTTPS 和备份。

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

## 团队协作

| 功能 | 用法 |
| --- | --- |
| [Hub 密钥管理](https://www.anet.sh/guide/agent-node#hub-secrets) | 把项目密钥分发给指定的 Codex、AGY 等节点，在 Hub 里轮换或撤销。 |
| [Skills Hub](https://www.anet.sh/skillhub/) | 把团队的代码评审、测试流程写成技能，供其他节点复用。 |
| [规则管理](https://www.anet.sh/guide/agent-node#team-rules) | 统一维护团队规则，让节点按项目需要启用。 |
| [复用订阅额度](https://www.anet.sh/guide/agent-node#subscriptions) | 在节点上登录自己的 Codex、反重力（AGY）或 Claude Code 账号，按各自套餐使用。 |

## 工作台一览

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/tasks-dark.webp">
        <img src="docs/assets/readme/tasks-light.webp" alt="任务看板：需求池、进行中、已完成三列协同">
      </picture>
      <br><sub><strong>任务看板</strong></sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="为 OpenCode V2 选择模型服务商">
      </picture>
      <br><sub><strong>模型配置</strong></sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/files-dark.webp">
        <img src="docs/assets/readme/files-light.webp" alt="浏览远端节点项目目录并直传文件">
      </picture>
      <br><sub><strong>项目文件</strong></sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/rules-dark.webp">
        <img src="docs/assets/readme/rules-light.webp" alt="管理团队协作规则">
      </picture>
      <br><sub><strong>团队规则</strong></sub>
    </td>
  </tr>
</table>

<details>
<summary>查看 3D 军团和实时网络拓扑</summary>

<img src="docs/assets/readme/legion-3d.jpg" alt="查看团队分工和在线节点" width="100%">
<img src="docs/assets/readme/dashboard-topology.png" alt="节点状态和协作链路" width="100%">

</details>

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
