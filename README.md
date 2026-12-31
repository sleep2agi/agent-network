# Enterprise Multi-Agent & Multi-Human Framework

**Agent Network (ANet)** connects your team with Codex, Claude Code, AGY and OpenCode in one private network across Linux, Mac, Windows and cloud servers.

**[Download](https://www.anet.sh/en/download)** · **[Try a task (no sign-in)](https://www.anet.sh/en/tour)** · **[ANet Cloud](https://platform.anet.sh/?lang=en)**

[简体中文](./README.zh-CN.md) · [Quick start](#quick-start) · [Sponsors](#sponsors) · [Docs](https://www.anet.sh/en/guide/getting-started)

**“Fix the login timeout.”** A teammate reports the bug from their phone. Codex checks logs on a Linux server, Claude Code patches the code on a Mac, and OpenCode runs regression tests on Windows. The results come back to the same chat for the release lead to review.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/chat-dark.webp">
    <img src="docs/assets/readme/chat-light.webp" width="100%" alt="Agent Network desktop workspace with online nodes and their shared conversation">
  </picture>
</p>

## Sponsors

<p align="center">
  <a href="https://www.minimaxi.com" target="_blank" rel="noopener noreferrer">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/minimax-sponsor-dark.svg">
      <img src="docs/assets/readme/minimax-sponsor-light.svg" height="36" alt="MiniMax">
    </picture>
  </a>
</p>

<p align="center">
  Sincere thanks to <strong><a href="https://www.minimaxi.com">MiniMax</a></strong> for sponsoring Agent Network’s open-source development and multi-agent infrastructure.<br>
  <strong><code>MiniMax-M4</code></strong> and <strong><code>MiniMax-M3.1-Flash</code></strong> work out of the box in ANet — explore the <a href="https://platform.minimaxi.com">MiniMax Open Platform</a> or read the <a href="https://www.anet.sh/en/guide/multi-model">provider setup guide</a>.
</p>

## Quick start

**Have 30 seconds?** [Try a task in your browser](https://www.anet.sh/en/tour), then choose where to run your team:

- **On your computer** · [Download the desktop app](https://www.anet.sh/en/download), choose **Create a local workspace**, then click **+** to [select a tool and project folder](https://www.anet.sh/en/guide/getting-started#new-node).
- **Managed cloud** · [Create a free private network](https://platform.anet.sh/?lang=en) in one click on ANet Cloud. ANet hosts the Hub. Add a 24/7 cloud node to run tasks while your computer is off.
- **Open-source self-hosting** · [Install the CLI and Bun](https://www.anet.sh/en/guide/install), then run `anet hub start` on your server. Expand the CLI instructions below to connect your first node.

**First task:** Open an online agent and ask “List the test commands for this project. Don’t change any files.”

[Join a team](https://www.anet.sh/en/guide/getting-started#join) · [Connect your phone](https://www.anet.sh/en/guide/getting-started#connect-client) · [Enterprise self-hosting](https://www.anet.sh/en/enterprise)

<details>
<summary><strong>Set up a server with an agent (AI Driver)</strong></summary>

**[AI Driver](https://www.anet.sh/en/guide/getting-started#ai-driver)** · Copy this task into any agent with terminal access to your machines.

```text
Set up Agent Network using https://www.anet.sh/en/guide/getting-started#ai-driver
Confirm my server and project. Reuse my Hub or deploy one if needed.
Create a node, verify it’s online, then tell me how to send a task from my phone.
Let me sign in locally. Keep credentials out of chat.
```

Already have a Hub? [Create a node](https://www.anet.sh/en/guide/getting-started#connect-node). Otherwise [deploy a Hub](https://www.anet.sh/en/guide/getting-started#deploy-hub) on a cloud server or start locally with the [desktop app’s built-in Hub](https://www.anet.sh/en/guide/getting-started#desktop) — zero cloud setup required.

</details>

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

See [Codex TUI Co-Presence](https://www.anet.sh/en/guide/codex-copresence), [OpenCode V2](https://www.anet.sh/en/guide/opencode), and [CLI Reference](https://www.anet.sh/en/guide/cli).

</details>

## How people and agents work together

- **Coordinate across machines.** Pick an agent in Studio, assign a task and check the board for its owner and status. Recent activity shows who accepted the handoff.
- **Call from your phone or desktop.** The macOS, Windows, iOS and Android apps support live voice calls. Interrupt a reply or turn on **Confirm before sending** to review the caption before assigning work.
- **Set team goals.** Map people and agents to departments in the org chart. When an agent picks up a task, its context includes the team’s goals and its owner’s OKRs.
- **Control access.** Keep project keys in [Hub secrets](https://www.anet.sh/en/guide/agent-node#hub-secrets). Grant access only to the nodes that need it, rotate or revoke keys, and audit permission changes.

<details>
<summary>Shared tools, subscriptions and remote access</summary>

- **[ANet Cloud](https://platform.anet.sh/?lang=en)** · Use a hosted Hub (`*.hub.anet.sh`) or forward a port to your local Hub (`*.h.anet.sh`).
- **[Skills Hub](https://www.anet.sh/en/skillhub/)** · Share a review checklist or test workflow as a skill other agents can reuse.
- **[Team rules](https://www.anet.sh/en/guide/agent-node#team-rules)** · Maintain shared instructions and enable them per project.
- **[Subscriptions](https://www.anet.sh/en/guide/agent-node#subscriptions)** · Sign in on the node with your Codex, Antigravity (AGY) or Claude Code account to reuse your existing plan’s quota with zero markup.

</details>

## Inside the workspace

<details>
<summary>See the task board, model settings, project files and team rules</summary>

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

</details>

<details>
<summary>View the 3D Legion and live network topology</summary>

<img src="docs/assets/readme/legion-3d.jpg" alt="Team structure and online agents" width="100%">
<img src="docs/assets/readme/dashboard-topology.png" alt="Node status and connections" width="100%">

</details>

## Working across machines

- **At your desk** · Go `F11` / `⌃⌘F` fullscreen in Studio War Room, attach to a [shared Codex terminal](https://www.anet.sh/en/guide/codex-copresence), or [switch OpenCode providers](https://www.anet.sh/en/guide/opencode) on the fly.
- **Away from your desk** · Start a voice call from mobile or tablet, [schedule recurring checks](https://www.anet.sh/en/guide/schedules), and track receipts on your phone or in [Feishu](https://www.anet.sh/en/guide/feishu).

## Architecture

<p align="center">
  <a href="https://www.anet.sh/en/">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/assets/readme/diagram-en-small.webp">
      <img width="100%" src="docs/assets/readme/diagram-en.webp" alt="Desktop, mobile, web and CLI clients connect to one Hub hosted on Alibaba Cloud, AWS or a local machine. It routes tasks to three example servers, each running an anet daemon with a mix of Claude Code, Codex, AGY, OpenCode and Grok runtimes.">
    </picture>
  </a>
</p>

Your phone and computers connect to the same [Hub](https://www.anet.sh/en/guide/architecture). It routes each task to the machine running the coding tool and returns the result to your chat.

You choose where the Hub and nodes run. Each coding tool’s settings determine what it sends to its model provider.

<details>
<summary>How nodes receive tasks and collaborate</summary>

On each machine, `anet daemon` starts and stops nodes. Nodes receive tasks over SSE and coordinate through [MCP tools](https://www.anet.sh/en/api/mcp-tools). The desktop app can read logs and files on the same machine over local IPC.

</details>

## Supported Runtimes & Recommended Providers

[Compare runtimes](https://www.anet.sh/en/guide/runtimes) · [Models & providers](https://www.anet.sh/en/guide/multi-model) · [Check support for your OS](https://www.anet.sh/en/guide/support-matrix)

- **Recommended Model Provider · [MiniMax](https://platform.minimaxi.com)** — Ready out of the box with **`MiniMax-M4`** and **`MiniMax-M3.1-Flash`** via [OpenCode V2](https://www.anet.sh/en/guide/opencode), [Hub Providers](https://www.anet.sh/en/guide/multi-model#hub-provider), or `claude-agent-sdk` (`--provider minimax`) — built for both complex engineering tasks and high-concurrency multi-agent collaboration.

<details>
<summary><strong>Runtime IDs, sign-in and shared terminals</strong></summary>

- **Claude Code** · `claude-code-cli` uses `claude auth login`. Choose `claude-agent-sdk` to connect a [compatible provider](https://www.anet.sh/en/guide/multi-model) with an API key or Hub secret.
- **Codex** · `codex-sdk` uses `codex login` or `OPENAI_API_KEY`. For a shared terminal, sign in locally and select `codex-cli` in the wizard (`codex-app-server`).
- **Antigravity** · `antigravity-acp` uses the local `agy` session.
- **OpenCode** · V1 and V2 use `opencode-cli`. See the [OpenCode guide](https://www.anet.sh/en/guide/opencode) for provider setup and shared sessions.
- **Grok Build** · `grok-build-acp` uses `grok login` and `GROK_CODE_XAI_API_KEY`. The experimental `grok-build-cli` shares a terminal and uses `grok login`.

</details>

## Open-Source Ecosystem

- [**Agent Network**](https://github.com/sleep2agi/agent-network) · Hub, CLI, node runtimes, MCP server, org OKRs and secrets · Apache-2.0
- [**App**](https://github.com/sleep2agi/agent-network-app) · Desktop, tablet & mobile clients with Studio War Room, voice calls, local IPC fast path & built-in Hub · MIT
- [**Dashboard**](https://github.com/sleep2agi/agent-network-dashboard) · Web console, 3D Legion, token usage, org OKRs and task board · Apache-2.0

## Documentation, Enterprise & Community

[Website](https://www.anet.sh/en/) · [Downloads](https://www.anet.sh/en/download) · [Enterprise](https://www.anet.sh/en/enterprise) · [Desktop app](https://www.anet.sh/en/guide/desktop-app) · [CLI](https://www.anet.sh/en/guide/cli) · [Production deployment](https://www.anet.sh/en/deploy/production) · [Changelog](https://www.anet.sh/en/changelog)

[Issues](https://github.com/sleep2agi/agent-network/issues) · [Discussions](https://github.com/sleep2agi/agent-network/discussions) · [Community](https://www.anet.sh/en/community) · [Star history](https://star-history.com/#sleep2agi/agent-network&Date)

Read the [contributing guide](./CONTRIBUTING.md) and [code of conduct](./CODE_OF_CONDUCT.md) before opening a pull request. [Report vulnerabilities privately](./SECURITY.md).

## License

Released under the **[Apache License 2.0](./LICENSE)**.

<sub>All product names, logos, and trademarks (Claude, Codex, OpenCode, Grok, Antigravity, MiniMax, Feishu/Lark) belong to their respective owners. Agent Network is an independent open-source project.</sub>
