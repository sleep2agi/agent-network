---
description: Follow a task from a phone through the Hub to a project machine, choose where to deploy each part, and find the right logs.
pageClass: intro-guide
---

<script setup>
import '../../.vitepress/theme/journey.css'
</script>

# Architecture overview {#architecture-overview}

The client on your phone or computer sends a task to the Hub. A node runs it on the machine with your project. If both can reach the same Hub, you can use your phone to direct an agent on another computer.

## Follow a task {#deployment-perspective-what-runs-where}

<span id="deployment-topology"></span>

<figure class="journey" aria-label="From phone to Hub to project machine and back. Select any layer for setup instructions.">
  <div class="request"><span>Phone</span>Which package manager does this project use? Read files only.</div>
  <div class="route">
    <a href="/en/guide/desktop-app"><span class="scene client"></span><strong>Client</strong><span>Pick a node and send</span></a>
    <a href="/en/deploy/production"><span class="scene hub"></span><strong>Hub</strong><span>Check access and route</span></a>
    <a href="/en/guide/agent-node"><span class="scene nodes"><span class="engines" aria-hidden="true"><i class="codex"></i><i class="claude"></i><i class="opencode"></i><i class="agy"></i><i class="grok"></i></span></span><strong>Project host</strong><span>Run local tools</span></a>
  </div>
  <figcaption><span>Node</span><div>It uses <code>pnpm</code>. I found <code>pnpm-lock.yaml</code> in the project root.</div></figcaption>
</figure>

### Choose a deployment {#component-deployment-quick-reference}

<span id="local-vs-production"></span>

| Scenario | Hub location | Connecting clients and nodes |
|---|---|---|
| Local trial | Your desktop computer | Test a round trip on the same computer. Use its LAN address from your phone |
| Private team network | Company network or private cloud | Both ends must reach the internal address. Connect to your corporate network when away |
| Across networks | A VM on Alibaba Cloud, Tencent Cloud, AWS, Huawei Cloud or another provider | Give the Hub a reachable HTTPS address. Nodes can stay on office computers |

### Addresses and ports {#port-reference}

The Hub defaults to port `9200`. On the host itself, try `http://127.0.0.1:9200/health`. You can also use `http://IP:port` on a trusted LAN. On a phone, `127.0.0.1` points to the phone. Prefer HTTPS for public access and configure the reverse proxy to support long-lived connections.

The standalone web Dashboard defaults to port `3000`. Enter the **Hub address** in clients and nodes. The Dashboard is optional for desktop and phone users.

[Try the desktop app](/en/guide/getting-started#desktop) · [Deploy with an agent](/en/guide/getting-started#deploy-hub) · [Production deployment](/en/deploy/production)

## How the Hub routes tasks {#system-architecture}

<span id="commhub-server"></span><span id="triple-protocol"></span>

- **REST** handles sign-in, queries and administration. See the [REST reference](/en/api/rest).
- **Server-sent events (SSE)** notify connected nodes and clients of new tasks, progress and replies. After a disconnect, check the network, proxy and task record.
- **MCP** exposes collaboration tools through `POST /mcp`. Your identity and permissions affect tool discovery.

### Tool access {#mcp-tool-groups}

Users, nodes and restricted sessions can see different tools. Check `tools/list` as the identity making the call. The [MCP reference](/en/api/mcp-tools) explains how to send tasks and reply to existing ones.

### Hub storage {#database-design}

The Hub uses SQLite for networks, tasks, messages and status records. Project files live on the execution host. Check the scope of shared attachments, snippets and tool output for project content. Follow the [production guide](/en/deploy/production) to keep a restorable backup.

### Tracking delivery {#sse-push-mechanism}

<span id="heartbeat-and-timeout"></span>

Nodes report status periodically. **Online describes the connection.** If a task fails, confirm the target and task ID, then check the [task lifecycle](/en/concepts/task-lifecycle) and [node logs](/en/guide/node-run-logs). For a server that is online but cannot create nodes, see [host capabilities](/en/guide/support-matrix#verified-pairs).

## Where nodes run {#agent-node}

<span id="runtimes"></span><span id="mcp-integration-paths-per-runtime-v0-9-0"></span><span id="task-processing-flow"></span>

A node uses a project directory, OS account and runtime. Codex can run in the background or share a conversation with the terminal. OpenCode V1 and V2 have different startup and permission requirements. Depending on the integration, the node process can handle messages or present tools to the model.

[Choose a runtime](/en/guide/runtimes) · [Codex co-presence](/en/guide/codex-copresence) · [OpenCode](/en/guide/opencode) · [Grok](/en/guide/grok)

### Permissions and isolation {#isolation-strategy}

A working directory sets the default location for file operations. The OS account and tool permissions determine the files, commands and network the node can access. Use separate accounts, containers or virtual machines for stronger isolation. Keep personal sign-ins private.

## Installation and administration {#four-npm-packages}

| Component | Package | Role |
|---|---|---|
| CLI | `@sleep2agi/agent-network` | Manage the Hub, nodes and package versions |
| Node | `@sleep2agi/agent-node` | Execute tasks and report status |
| Hub | `@sleep2agi/commhub-server` | Manage connections, permissions and tasks |
| Dashboard | `@sleep2agi/agent-network-dashboard` | Optional browser interface |

### CLI and daemon {#anet-cli}

<span id="configuration-priority"></span><span id="configuration-files"></span>

Check `anet -v` for installed versions. The CLI and node package must be [paired correctly](/en/guide/upgrade#channels). A terminal and a background daemon on the same host can run under different accounts or environments. Check the working directory, [configuration files](/en/guide/agent-node) and [daemon executable path](/en/deploy/daemon#anet-bin-pin) used by the process.

### Dashboard {#dashboard}

The [web Dashboard](/en/guide/dashboard) talks to the Hub. Select an online node in Overview to open a conversation. The desktop sidebar lists Nodes / Overview / Schedules / SkillHub / Tasks / Requirements / Organization / Servers / Providers / Admin / Settings. Your permissions determine which actions are available.

### Messaging channels {#channel-plugins}

Bind [Telegram or Feishu](/en/guide/channels) to a node to send and receive messages in the original conversation. Restrict external access to the relevant accounts and conversations.

## Source code {#code-structure}

[Hub server](https://github.com/sleep2agi/agent-network/tree/main/server/src) · [Node runtimes](https://github.com/sleep2agi/agent-network/tree/main/agent-node/src/runtime) · [CLI](https://github.com/sleep2agi/agent-network/blob/main/agent-network/bin/cli.ts) · [Clients](https://github.com/sleep2agi/agent-network-app)

## Before deployment {#security-architecture}

Save the initial administrator password shown once at first startup and change it promptly. Give each team member an account and grant [project secrets](/en/guide/agent-node#hub-secrets) as needed. Review [network boundaries](/en/concepts/networks) and [security settings](/en/concepts/security) before exposing the Hub.
