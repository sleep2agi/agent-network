<p align="center">
  <a href="https://www.anet.sh/en/">
    <picture>
      <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/mobile-en-dark.webp">
      <source media="(max-width: 600px)" srcset="docs/assets/readme/mobile-en-light.webp">
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/network-en-dark.webp">
      <img width="100%" src="docs/assets/readme/network-en-light.webp" alt="Agent Network · Enterprise-grade multi-agent collaboration. Connect your phone and desktop through the Hub to Codex, Claude Code, AGY, OpenCode and Grok.">
    </picture>
  </a>
</p>

<p align="center">
  <strong><a href="https://www.anet.sh/en/download">Download</a> · <a href="#quick-start">Start</a> · <a href="https://www.anet.sh/en/guide/getting-started">Docs</a> · <a href="./README.zh-CN.md" title="简体中文">中文</a></strong>
</p>

Send **“Fix the login timeout”** from your phone. Codex finds the bug on Linux, Claude Code patches it on a Mac, and OpenCode tests it on Windows. Open the same conversation on desktop to review the result.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network desktop workspace with online nodes and their shared conversation">
  </picture>
</p>

## Quick start

**Start with [AI Driver](https://www.anet.sh/en/guide/getting-started#ai-driver).** Give the two linked tasks to any agent that can run commands on the target machines. Complete account sign-ins yourself.

1. **[Deploy the Hub](https://www.anet.sh/en/guide/getting-started#deploy-hub)** on a cloud server such as Alibaba Cloud. Keep the HTTPS address. Skip this step if you already have a Hub.
2. **[Create a node](https://www.anet.sh/en/guide/getting-started#connect-node)** on the laptop or server with your project. Connect it to that Hub and verify it’s online.
3. **[Download the app](https://www.anet.sh/en/download)** and sign in to the same Hub on your phone or desktop. Pick the node and send your first task.

On a single computer, try the built-in Hub in the [desktop app’s local workspace](https://www.anet.sh/en/guide/getting-started#desktop).

<details>
<summary><strong>Install the CLI on a server</strong></summary>

The [installation guide](https://www.anet.sh/en/guide/install) covers **Node.js ≥ 22.13** and **Bun ≥ 1.2**.

```bash
curl -fsSL https://anet.sh/install.sh | sh     # install the anet CLI
npm i -g bun                                   # Hub runtime
anet hub start                                 # terminal 1: note the one-time admin password
anet login --hub http://127.0.0.1:9200 --username admin  # terminal 2
anet node create my-bot                        # pick a runtime (e.g. claude-code-cli)
anet node start my-bot
```

Check that the node is online in the [app](https://www.anet.sh/en/download) or Dashboard. Follow the [production guide](https://www.anet.sh/en/deploy/production) to configure credentials, HTTPS and backups before allowing remote access.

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

## Team tools

| Feature | How to use it |
| --- | --- |
| [Hub secrets](https://www.anet.sh/en/guide/agent-node#hub-secrets) | Grant project keys to specific nodes such as Codex or AGY. Rotate or revoke them in the Hub. |
| [Skills Hub](https://www.anet.sh/en/skillhub/) | Share a review checklist or test workflow as a skill other agents can use. |
| [Team rules](https://www.anet.sh/en/guide/agent-node#team-rules) | Maintain shared instructions and enable them per project. |
| [Subscriptions](https://www.anet.sh/en/guide/agent-node#subscriptions) | Sign in on the node with your Codex, Antigravity (AGY) or Claude Code account to use your plan’s quota. |

## Inside the workspace

<table>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/tasks-dark.webp">
        <img src="docs/assets/readme/tasks-light.webp" alt="Three-column Task Kanban: Backlog, In Progress, and Done">
      </picture>
      <br><sub><strong>Task board</strong></sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="Select a provider for OpenCode V2">
      </picture>
      <br><sub><strong>Model providers</strong></sub>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/files-dark.webp">
        <img src="docs/assets/readme/files-light.webp" alt="Browse remote project workspaces and stream files directly">
      </picture>
      <br><sub><strong>Project files</strong></sub>
    </td>
    <td width="50%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/rules-dark.webp">
        <img src="docs/assets/readme/rules-light.webp" alt="Manage shared team rules">
      </picture>
      <br><sub><strong>Team rules</strong></sub>
    </td>
  </tr>
</table>

<details>
<summary>View the 3D Legion and live network topology</summary>

<img src="docs/assets/readme/legion-3d.jpg" alt="Team structure and online agents" width="100%">
<img src="docs/assets/readme/dashboard-topology.png" alt="Node status and connections" width="100%">

</details>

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
