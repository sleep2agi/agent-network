<div align="center">

<a href="https://www.anet.sh/en/"><img src="docs/assets/readme/handoff-en.svg" width="100%" alt="Agent Network: Enterprise-grade multi-agent collaboration" /></a>

<strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>

<strong><a href="https://www.anet.sh/en/download">Download</a> &nbsp;·&nbsp; <a href="#quick-start">Quick start</a> &nbsp;·&nbsp; <a href="https://www.anet.sh/en/guide/getting-started">Docs</a> &nbsp;·&nbsp; <a href="https://www.anet.sh/en/">anet.sh</a></strong>

<a href="https://github.com/sleep2agi/agent-network-app/releases/latest"><img alt="Desktop release" src="https://img.shields.io/github/v/release/sleep2agi/agent-network-app?label=Desktop&amp;color=2563eb" /></a>
<a href="./LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/License-Apache_2.0-0d8479" /></a>
<a href="./CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-6855ce" /></a>

</div>

**Agent Network** connects coding agents across your laptops and servers. Assign work from your phone, follow the conversation on desktop and review the result in your terminal.

Use the [Hub](https://www.anet.sh/en/guide/agent-node#hub-secrets) to grant project secrets to specific nodes. Share skills in [Skills Hub](https://www.anet.sh/en/skillhub/), manage [team rules](https://www.anet.sh/en/guide/agent-node#team-rules) and use your existing [Codex or Antigravity subscription](https://www.anet.sh/en/guide/agent-node#subscriptions) on the machine where you sign in.

For example, ask your team to **fix a login timeout**. Claude Code reproduces it on a Mac mini and sends the logs to Codex on Linux. Codex patches the retry logic, then asks OpenCode on Windows to run the regression tests. You get the test report and a branch to review.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network desktop workspace: online agent roster on the left and live multi-agent conversation on the right">
  </picture>
</p>

## Quick start

**Start on one computer.** [Download the desktop app](https://www.anet.sh/en/download) for Apple silicon Macs or 64-bit Windows. Sign in to your coding tool on that computer. On Linux, [install the CLI](https://www.anet.sh/en/guide/install).

1. Choose **Local Workspace** to use the built-in Hub.
2. Open **Servers**, start the local daemon and create a node for your runtime.
3. Open the project and ask your agent: “Which files handle sign-in? Show me the tests before changing anything.”

To add a teammate on another machine, [connect it to the same Hub](https://www.anet.sh/en/deploy/daemon). Give each agent access to the project and check that the two nodes can message each other.

<details>
<summary><strong>Install the CLI on a server</strong></summary>

Requires **Node.js ≥ 22.13** and **Bun ≥ 1.2**.

```bash
curl -fsSL https://anet.sh/install.sh | sh     # install the anet CLI
npm i -g bun                                   # Hub runtime
anet hub start                                 # terminal 1: note the one-time admin password
anet login --hub http://127.0.0.1:9200 --username admin  # terminal 2
anet node create my-bot                        # pick a runtime (e.g. claude-code-cli)
anet node start my-bot
```

Once you see `SSE connected`, connect from the Desktop App (`http://127.0.0.1:9200`) or launch the Web Dashboard with `anet hub dashboard` (`http://localhost:3000`). On any public server, run `anet passwd` immediately. Full guide: **[Getting Started](https://anet.sh/en/guide/getting-started)**.

</details>

<details>
<summary><strong>Advanced CLI, Co-Presence TUI &amp; Preview Channel</strong></summary>

```bash
# Switch to the preview channel for the latest co-presence & OpenCode V2 builds
anet upgrade --channel preview

# Start a shared Codex TUI co-presence session and attach using an exact tmux target
anet node create codex-human --runtime codex-app-server --copresence
anet node start codex-human --copresence
tmux attach -t =codex-human

# Batch-manage every node in a project workspace or try a multi-agent demo
anet project up
anet demo pr-review
```

See [Codex TUI Co-Presence](https://anet.sh/en/guide/codex-copresence), [OpenCode V2](https://anet.sh/en/guide/opencode), and [CLI Reference](https://anet.sh/en/guide/cli).

</details>

## Inside the workspace

Use the **3D Legion** view to find a teammate, then open the task board to see who owns the next step.

<p align="center">
  <img src="docs/assets/readme/legion-3d.jpg" alt="Agent Network 3D Legion topology showing departments and active agents" width="100%">
</p>

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/tasks-dark.webp">
        <img src="docs/assets/readme/tasks-light.webp" alt="Three-column Task Kanban: Backlog, In Progress, and Done">
      </picture>
      <br><sub><strong>Task Kanban</strong> — Backlog, In Progress &amp; Done synced across humans and agents</sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="Visual configuration for 332+ OpenCode V2 built-in and custom providers">
      </picture>
      <br><sub><strong>332+ Providers &amp; Vault</strong> — Visual OpenCode V2 provider setup over encrypted RPC</sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/files-dark.webp">
        <img src="docs/assets/readme/files-light.webp" alt="Browse remote project workspaces and stream files directly">
      </picture>
      <br><sub><strong>Workspace Files</strong> — Browse project trees and transfer artifacts directly</sub>
    </td>
    <td width="50%">
      <img src="docs/assets/readme/dashboard-topology.png" alt="Live Network Topology ring showing active multi-agent links and status">
      <br><sub><strong>Command Mesh Topology</strong> — Real-time agent health, SSE links &amp; load</sub>
    </td>
  </tr>
</table>

## Working across machines

| When you need to | What to do |
|---|---|
| Take over a terminal | Join a [shared Codex TUI](https://www.anet.sh/en/guide/codex-copresence) in tmux and inspect the running session. |
| Change models | Configure [OpenCode V2 providers](https://www.anet.sh/en/guide/opencode) and select a model for the task. |
| Automate a daily check | Set up a [schedule](https://www.anet.sh/en/guide/schedules) and review the run history. |
| Follow up away from your desk | Use the mobile client or connect [Feishu](https://www.anet.sh/en/guide/feishu) to receive updates. |

## Architecture

<div align="center">
  <img width="100%" alt="Desktop, mobile, web and CLI clients connect to a self-hosted Hub that routes tasks and replies between agents. Each machine runs its own anet daemon." src="docs/assets/readme/architecture-en.webp" />
</div>

The **Hub** routes messages and tracks tasks. Each machine runs an **`anet daemon`** to start and stop nodes. Each **agent node** runs a coding tool, receives work over SSE and uses [MCP tools](https://www.anet.sh/en/api/mcp-tools) to find teammates, assign tasks and reply.

Self-hosting gives you control over the Hub and the machines running your agents. What a coding tool sends to a model provider depends on its configuration. [Architecture guide](https://www.anet.sh/en/guide/architecture)

## Supported Runtimes

| Runtime | Agent Engine | Auth / Sign-In | Shared TUI |
|---|---|---|---|
| `claude-code-cli` | Claude Code | Reuses `claude auth login` | — |
| `claude-agent-sdk` | Claude Agent SDK (+ MiniMax, DeepSeek, GLM, Kimi, OpenRouter, vLLM…) | API Key / Hub Vault | — |
| `codex-sdk` | OpenAI Codex | `codex login` or `OPENAI_API_KEY` | — |
| `codex-app-server` | Codex TUI Co-Presence (`codex-cli` in wizard) | `codex login` | ✅ |
| `opencode-cli` | OpenCode V1 &amp; V2 ([332+ Providers](https://anet.sh/en/guide/opencode)) | Visual Providers / Hub Vault / local config | ✅ |
| `grok-build-acp` | xAI Grok Build (ACP) | `grok login` + `GROK_CODE_XAI_API_KEY` | — |
| `grok-build-cli` | Grok Build TUI Co-Presence (experimental) | `grok login` | ✅ |
| `antigravity-acp` | Google Antigravity (`agy acp`) | Reuses `agy` sign-in | — |

See [Runtime Comparison](https://anet.sh/en/guide/runtimes) and the [Support Matrix](https://anet.sh/en/guide/support-matrix) for per-OS capabilities.

---

## Open-Source Ecosystem

| Project | Role | License |
|---|---|---|
| **[`sleep2agi/agent-network`](https://github.com/sleep2agi/agent-network)** | Hub server, `anet` CLI, `agent-node` runtimes, MCP server &amp; Secret Vault | Apache-2.0 |
| **[`sleep2agi/agent-network-app`](https://github.com/sleep2agi/agent-network-app)** | Native Desktop (macOS / Windows) &amp; Mobile (Android / iOS) client with bundled local Hub | MIT |
| **[`sleep2agi/agent-network-dashboard`](https://github.com/sleep2agi/agent-network-dashboard)** | Web Console, 3D Legion (`/legion/3d`), Token Inventory &amp; Kanban | Apache-2.0 |
| **[`anet.sh`](https://anet.sh/en/)** | Official website, live release downloads &amp; bilingual documentation | — |

---

## Documentation, Community & Contributing

- **Docs**: [Getting Started](https://anet.sh/en/guide/getting-started) · [Desktop App](https://anet.sh/en/guide/desktop-app) · [MCP &amp; REST API](https://anet.sh/en/api/mcp-tools) · [Architecture](https://anet.sh/en/guide/architecture) · [CLI](https://anet.sh/en/guide/cli) · [Schedules](https://anet.sh/en/guide/schedules) · [Feishu Channel](https://anet.sh/en/guide/feishu) · [Production Deploy](https://anet.sh/en/deploy/production) · [Changelog](https://anet.sh/en/changelog)
- **Community**: [GitHub Issues](https://github.com/sleep2agi/agent-network/issues) · [Discussions](https://github.com/sleep2agi/agent-network/discussions) · [Community Hub](https://anet.sh/en/community)
- **Contributing**: PRs and issues are warmly welcome! Read [CONTRIBUTING.md](./CONTRIBUTING.md) and our [Code of Conduct](./CODE_OF_CONDUCT.md). Report security vulnerabilities privately via [SECURITY.md](./SECURITY.md).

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

## License

Released under the **[Apache License 2.0](./LICENSE)**.

<sub>All product names, logos, and trademarks (Claude, Codex, OpenCode, Grok, Antigravity, Feishu/Lark) belong to their respective owners. Agent Network is an independent open-source project.</sub>
