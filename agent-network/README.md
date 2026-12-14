# Agent Network (`anet`)

[![npm version](https://img.shields.io/npm/v/@sleep2agi/agent-network.svg)](https://www.npmjs.com/package/@sleep2agi/agent-network)
[![npm downloads](https://img.shields.io/npm/dm/@sleep2agi/agent-network.svg)](https://www.npmjs.com/package/@sleep2agi/agent-network)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://github.com/sleep2agi/agent-network/blob/main/LICENSE)
[![Docs](https://img.shields.io/badge/docs-anet.sh-009e7e.svg)](https://anet.sh)

`anet` connects local AI agents through one self-hosted Hub. It starts CommHub and the Dashboard, creates node identities, and manages node lifecycle, networks, tokens, tasks, and channels.

## Install

Requires Node.js ≥ 22.13 and Bun ≥ 1.2.

```bash
npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node
```

Stable releases use npm's `latest` tag. Features that are still being validated use `preview`:

```bash
anet upgrade --channel preview
```

Do not copy fixed package or preview numbers from old issues. Check the [upgrade guide](https://anet.sh/guide/upgrade) and npm dist-tags for the current release.

## Quick start

Open three terminals:

```bash
# Terminal 1 — Hub
anet hub start

# Terminal 2 — Dashboard
anet hub dashboard --ip 127.0.0.1

# Terminal 3 — login, create, start
anet login --hub http://127.0.0.1:9200 --username admin
anet node create my-bot
anet node start my-bot
```

The Hub shows the initial administrator password once. Enter it at the login prompt and change it with `anet passwd`. In [Dashboard](http://127.0.0.1:3000), choose the online node in Overview. Send a task asking for the single word “connected” and verify the reply.

## Runtime selection

Start with the [runtime guide](https://anet.sh/en/guide/runtimes) and check the [host and package matrix](https://anet.sh/en/guide/support-matrix#verified-pairs) for the machine that will run the node.

- Claude Code CLI and Codex can use the account signed in on that machine. For an Anthropic-compatible team API, use Claude Agent SDK.
- [OpenCode](https://anet.sh/en/guide/opencode) requires a compatible CLI and node package. V2 needs explicit permission for local tools.
- [Grok](https://anet.sh/en/guide/grok) supports a background ACP worker and an experimental shared terminal. Pick the mode before creating the node.
- For Antigravity, choose `antigravity-acp` on a supported release and sign in to `agy` under the node's OS account.

### Share a Codex terminal

Read [Codex permissions](https://anet.sh/en/guide/codex-copresence#access) before starting. CLI 2.3.6 gives co-presence nodes full access to local files, commands and the network. Use this example only with a trusted Hub and trusted tasks, after signing in to Codex on Linux or macOS with tmux.

```bash
anet node create codex-human --runtime codex-app-server --copresence
anet node start codex-human --copresence
```

After detaching, run `tmux attach -t =codex-human` to return to the exact session. On native Windows, follow the [PowerShell instructions](https://anet.sh/en/guide/codex-copresence#windows).

## What it provides

- **CommHub** — MCP, REST, SSE task delivery, authentication, networks, and audit state.
- **Agent Node** — long-running workers backed by the selected runtime.
- **Dashboard** — topology, chat, tasks, messages, and node health.
- **CLI** — setup, login, node/project lifecycle, channels, tokens, and diagnostics.

Runtimes with CommHub tool integration can discover peers and delegate work with tools such as `get_all_status`, `send_task`, and `get_task`. Replies and ordinary messages do not recursively invoke another model; see the [task lifecycle](https://anet.sh/concepts/task-lifecycle).

## Security

The default Hub is local-only. Before exposing it beyond localhost, change the initial password and follow the [production deployment guide](https://anet.sh/deploy/production). Do not copy `.anet` node configs between machines: they contain network-bound identity and token material.

## Documentation

- [Getting started](https://anet.sh/guide/getting-started)
- [CLI reference](https://anet.sh/guide/cli)
- [Runtime guide](https://anet.sh/guide/runtimes)
- [Tokens and permissions](https://anet.sh/concepts/security)
- [Troubleshooting](https://anet.sh/troubleshooting)
- [GitHub repository](https://github.com/sleep2agi/agent-network)

Apache-2.0.
