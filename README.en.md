<div align="center">

<a href="https://anet.sh/en/">
  <img src="docs/assets/readme/hero-en.jpg" alt="Agent Network — Self-hosted multi-machine AI engineering team across Claude Code, Codex, OpenCode, Grok & Antigravity" width="100%">
</a>

<p>
  <a href="https://www.anet.sh/en/download"><img alt="Desktop Release" src="https://img.shields.io/github/v/release/sleep2agi/agent-network-app?display_name=release&label=Download&color=0969da&style=for-the-badge&labelColor=0d1117"></a>
  <a href="https://www.npmjs.com/package/@sleep2agi/agent-network"><img alt="npm" src="https://img.shields.io/npm/v/@sleep2agi/agent-network?label=npm&color=0969da&style=for-the-badge&labelColor=0d1117"></a>
  <a href="https://www.anet.sh/en/download"><img alt="Platforms" src="https://img.shields.io/badge/Platforms-macOS%20%7C%20Win%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-0891b2?style=for-the-badge&labelColor=0d1117"></a>
  <a href="./LICENSE"><img alt="License" src="https://img.shields.io/badge/License-Apache_2.0-2ea043?style=for-the-badge&labelColor=0d1117"></a>
  <a href="https://github.com/sleep2agi/agent-network/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/sleep2agi/agent-network?color=eab308&style=for-the-badge&labelColor=0d1117"></a>
  <a href="./CONTRIBUTING.md"><img alt="PRs Welcome" src="https://img.shields.io/badge/PRs-Welcome-8957e5?style=for-the-badge&labelColor=0d1117"></a>
</p>

<p><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

<h3><em>Turn Claude Code, Codex, OpenCode &amp; Grok across all your machines into one self-hosted AI engineering team — commanded from desktop, mobile, and a 3D Legion dashboard.</em></h3>

<p>
  <strong>
    <a href="https://anet.sh/en/">Website</a> ·
    <a href="https://www.anet.sh/en/download">Download</a> ·
    <a href="#quick-start-in-30-seconds">Quick Start</a> ·
    <a href="#visual-showcase">3D Legion</a> ·
    <a href="https://anet.sh/en/guide/getting-started">Docs</a> ·
    <a href="./README.zh-CN.md">中文</a>
  </strong>
</p>

<!-- Drop-in showcase slot for upcoming hero animation:
<img src="docs/assets/readme/demo-showcase.webp" alt="Agent Network product showcase" width="100%">
-->

</div>

---

## Why Agent Network?

Running coding agents today hits the same wall as soon as you scale past one terminal:

- **Scattered terminals, zero shared state** — Claude Code on your MacBook, Codex on a build box, OpenCode on a GPU host, ten `tmux` sessions you have to babysit by hand.
- **Tethered to your keyboard** — Walk away and your fleet goes dark. No mobile command, and no way to steer a long-running turn without killing it.
- **No agent-to-agent handoff, keys everywhere** — Standalone CLIs cannot discover peers or delegate subtasks, while API keys get copied in plaintext across `.env` files on every machine.

**Agent Network** links every coding runtime on every machine into a single self-hosted mesh — giving humans a native desktop/mobile command center and 3D topology view, while giving agents MCP tools to collaborate autonomously.

---

## Key Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>1. Multi-Machine, Multi-Runtime Agent Mesh</strong><br>
      Unite Claude Code, Claude Agent SDK, Codex, OpenCode V1 &amp; V2, Grok Build, and Antigravity on one Hub. Peers discover teammates, dispatch subtasks, and close the loop autonomously over MCP.
    </td>
    <td width="50%" valign="top">
      <strong>2. Human-in-the-Loop Co-Presence</strong><br>
      Share one real TUI session with your agent, follow live execution steps, steer mid-turn with <code>/btw</code> without aborting ongoing work, and hot-switch models or thinking depth from the composer.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>3. 332+ Providers &amp; Zero-Plaintext Vault</strong><br>
      Configure 332+ OpenCode V2 built-in and custom providers visually over an encrypted RPC relay. Store org secrets in the Hub Vault and hot-inject them per node with least-privilege grants.
    </td>
    <td width="50%" valign="top">
      <strong>4. Native Desktop &amp; Mobile, Local-First Speed</strong><br>
      Native macOS, Windows, Android, and iOS clients; Desktop ships with a built-in local Hub for zero-config start. Six instant side drawers (Info / Rules / Skills / Files / Logs / Schedules), local IPC bypass for huge logs &amp; files, and low-power SSE self-healing across sleep and disconnects.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>5. 3D Legion Topology &amp; Full Ops Loop</strong><br>
      Monitor your whole fleet in the 3D Legion view (<code>/legion/3d</code>), audit spend with network-wide Token Inventory &amp; 30-day heatmaps, track work on a 3-column Kanban board, automate Cron patrols, and bridge Feishu (Lark).
    </td>
    <td width="50%" valign="top">
      <strong>6. 100% Self-Hosted, Private &amp; Apache-2.0</strong><br>
      Your Hub, SQLite/PostgreSQL state, source code, and credentials stay strictly on your own machines. No hosted SaaS, no vendor lock-in, open-source under Apache-2.0.
    </td>
  </tr>
</table>

---

## Visual Showcase

### 3D Legion Command Center & Live Mesh Topology

<p align="center">
  <img src="docs/assets/readme/legion-3d.jpg" alt="Agent Network 3D Legion topology showing departments and active agents" width="100%">
</p>

### Native Desktop Workspace (Auto Light / Dark Theme)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network desktop workspace: online agent roster on the left and live multi-agent conversation on the right">
  </picture>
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
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/rules-dark.webp">
        <img src="docs/assets/readme/rules-light.webp" alt="Inspect and edit a node's CLAUDE.md and AGENTS.md rules">
      </picture>
      <br><sub><strong>Rules &amp; Skills</strong> — Inspect and update node rules and skills remotely</sub>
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
      <!-- Drop-in slot for upcoming OpenCode V2 332+ Providers dual-theme screenshot:
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/providers-dark.webp">
        <img src="docs/assets/readme/providers-light.webp" alt="Visual configuration for 332+ OpenCode V2 providers">
      </picture>
      -->
      <img src="docs/assets/readme/dashboard-topology.png" alt="Live Network Topology ring showing active multi-agent links and status">
      <br><sub><strong>Command Mesh Topology</strong> — Real-time agent health, SSE links &amp; load</sub>
    </td>
  </tr>
</table>

---

## How Agent Network Compares

| Capability | **Agent Network** | Standalone Coding CLIs | Cloud Multi-Agent Platforms |
|---|---|---|---|
| **Cross-Machine Mesh** | Native Hub + per-host `anet daemon` | Single terminal / manual SSH | Cloud sandbox only |
| **Multi-Runtime Mix** | Mix Claude, Codex, OpenCode, Grok &amp; Antigravity on one Hub | Single vendor per CLI | Vendor-locked runtime |
| **Shared TUI + `/btw` Steer** | Live TUI co-presence + non-blocking `/btw` mid-turn | Local terminal only | Web UI only, no shared local TUI |
| **Native Desktop &amp; Mobile** | macOS, Windows, Android &amp; iOS apps + Web Dashboard | CLI only | Browser only |
| **3D Legion, Kanban &amp; Ops** | 3D Legion, Token Inventory, Kanban, Cron &amp; Feishu | None built-in | Varies, typically SaaS-gated |
| **Self-Hosted &amp; Secret Vault** | 100% self-hosted (Apache-2.0) + encrypted Hub Vault | Local `.env` copy-paste | Code &amp; keys leave your infra |

---

## Quick Start in 30 Seconds

### Option 1 — Desktop App (Recommended, Zero Config)

1. Download **ANet Desktop** for macOS, Windows, Android, or iOS from **[anet.sh/en/download](https://www.anet.sh/en/download)**.
2. Choose **Local Workspace** — the desktop app bundles a built-in Hub with zero setup.
3. Open **Servers**, start the local daemon in one click, and create your first agent node.

### Option 2 — `anet` CLI (Headless Servers & Linux)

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

---

## Architecture

<div align="center">
  <img width="2667" height="1400" alt="Agent Network architecture: Human Command, Clients, Hub Control Plane, Deployment Daemons, and Agent Node Runtimes" src="https://github.com/user-attachments/assets/0e4ead5a-fab5-4cb3-a92d-cd029549c2bf" />
</div>

1. **Agent Nodes (`agent-node`)**: Each node wraps a coding runtime, receives tasks in real time over SSE, and calls Hub MCP tools (`get_all_status`, `send_task`, `send_peer_reply`, `request_secret`) to coordinate with peers.
2. **Host Daemons (`anet daemon`)**: One lightweight daemon per machine manages remote node creation, start/stop, log streaming, and encrypted Vault secret delivery.
3. **Self-Hosted Hub & Local-First IPC**: The Hub persists tasks, schedules, skills, and token telemetry in SQLite/PostgreSQL, while desktop-to-local-node IPC streams large files and live TUI output with near-zero latency. Read the full [Architecture Guide](https://anet.sh/en/guide/architecture).

---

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
