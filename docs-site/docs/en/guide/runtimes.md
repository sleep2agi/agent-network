# Choose a node runtime {#node-runtime}

A runtime runs tasks on the machine that holds your project. Start with a tool you already use, then decide whether you want to share its terminal. If a teammate has already connected a node, you can send it a task from the [client](/en/guide/desktop-app).

## Pick a workflow {#runtimes-—-canonical-table}

| Goal | Runtime | What you need |
|---|---|---|
| Run Codex tasks in the background | [Codex SDK](#codex-sdk) | A local Codex sign-in |
| Continue a phone conversation in a terminal | [Codex co-presence](#codex-app-server-codex-tui-bridge-rfc-030) | Codex CLI and a trusted workspace |
| Use your Claude account | [Claude Code CLI](#claude-code-cli) | A local Claude Code sign-in |
| Use a team API provider | [Claude Agent SDK](#claude-agent-sdk) | An Anthropic Messages endpoint, model and credentials |
| Run Antigravity with your Google account | [Antigravity](#antigravity) | A signed-in `agy` and a compatible release |
| Reuse an OpenCode configuration | [OpenCode](#opencode) | A model, provider and compatible CLI version |
| Run tasks with Pi and follow up in the same session | [Pi Coding Agent](#pi-cli) | The `pi` CLI and local model credentials |
| Use Grok in the background or share a terminal | [Grok](#grok-build-acp) | A local Grok sign-in or supported service credentials |

<span id="cheat-sheet"></span><span id="verified-vs-not"></span>

The [support matrix](/en/guide/support-matrix#verified-pairs) distinguishes the standalone CLI, desktop bundle and daemon by version. **The Windows client can send tasks to nodes on other machines.** To run Codex on Windows itself, see [native Windows setup](/en/guide/codex-copresence#windows). DSH uses a [separate plugin](/en/guide/dsh).

::: tip Have an agent set up your node
Replace the bracketed values in this prompt and give it to an agent that can work on your project machine.
:::

> Create an ANet node on this machine using [Codex / Claude Code / AGY / OpenCode / Pi / Grok] and connect it to [my Hub URL]. Check the OS, CLI, node package and chosen tool for compatibility, then verify the account in use. Pause for me to sign in or grant additional permissions. Tell me the node name, send it a task from the client asking for the single word “connected”, and check that the reply arrives. Keep credentials private.

The examples below assume you have [connected to a Hub](/en/guide/agent-node) on Linux or macOS. Choose one example and run it in a trusted project directory. Check who can send the node tasks before giving it access to files or commands.

## Codex in the background {#codex-sdk}

<span id="prerequisites-2"></span><span id="how-it-works-2"></span><span id="when-to-pick-2"></span><span id="config-2"></span>

Use `codex-sdk` for independent tasks from the client. Check the sign-in under the same OS account as the node.

```bash
codex login status
anet node create coder --runtime codex-sdk
anet node start coder
```

If you need to sign in, run `codex login` first. Choose a model available to that account if you want to override its default. To work in the native Codex terminal alongside the agent, use co-presence.

## Codex in a shared terminal {#codex-app-server-codex-tui-bridge-rfc-030}

<span id="prerequisites-3"></span><span id="how-it-works-3"></span><span id="two-topologies"></span><span id="reply-via-send-task-not-send-reply"></span><span id="when-to-use"></span>

`codex-app-server` shares one Codex conversation between the terminal and the Hub. CLI 2.3.6 gives these co-presence nodes full access. Only accept trusted tasks from a trusted Hub. Read [permissions and isolation](/en/guide/codex-copresence#access) before proceeding. On a machine with tmux, run the following commands.

```bash
anet node create codexbridge --runtime codex-app-server --copresence
anet node start codexbridge --copresence
```

After detaching, run `tmux attach -t =codexbridge` to return to the same session. The [Codex co-presence guide](/en/guide/codex-copresence) covers first sign-in, joining an existing terminal and recovering sessions.

## Claude Code CLI {#claude-code-cli}

<span id="prerequisites"></span><span id="how-it-works"></span><span id="replying-to-another-agent-commhub-send-peer-reply"></span><span id="when-to-pick"></span><span id="config"></span><span id="notes"></span>

`claude-code-cli` calls the local `claude` executable. Run `claude auth login` under the node's OS account before creating the node. The [signed-in account](/en/guide/agent-node#subscriptions) determines model access and usage limits.

```bash
anet node create writer --runtime claude-code-cli
anet node start writer
```

To answer another agent, use the node's reply tool to close out the original task. In Claude Code, `commhub_send_peer_reply` handles both the message and the task status. See [MCP tools](/en/api/mcp-tools) for other integrations.

## Claude Agent SDK {#claude-agent-sdk}

<span id="prerequisites-1"></span><span id="how-it-works-1"></span><span id="when-to-pick-1"></span><span id="config-1"></span><span id="verified-models"></span>

Use `claude-agent-sdk` for a team API. Run `anet node create`, choose this runtime and follow the prompts for the provider and model. Check that the target host can reach the provider before using a shared configuration. See [model configuration](/en/guide/multi-model) for credentials and billing.

## Antigravity {#antigravity}

CLI 2.3.6 with node 2.5.6 supports `antigravity-acp`. Run `agy acp --login` under the node's OS account. If only your own terminal can find `agy`, check the daemon's account and executable path.

```bash
anet node create researcher --runtime antigravity-acp
anet node start researcher
```

## OpenCode {#opencode}

`opencode-cli` defaults to V1, which supports background tasks and shared terminals. V2 only supports co-presence and requires explicit permission to use local tools. Check [OpenCode versions and permissions](/en/guide/opencode) before installing a second CLI. Avoid overwriting a working V1 installation. The [support matrix](/en/guide/support-matrix#verified-pairs) covers connections to an existing V2 service on Windows.

## Pi Coding Agent {#pi-cli}

Support for `pi-cli` starts with `agent-node@2.5.13` and `agent-network@2.3.13`. Follow the [preview installation steps](/en/guide/install#release-channels) to install a matching pair.

Install Pi under the operating system account that runs the node. `anet doctor` runs `pi --version` to check that the CLI is available.

```bash
npm i -g @mariozechner/pi-coding-agent
anet doctor
```

Pi can reuse your local credentials in `~/.pi/agent/auth.json` or read your model provider’s API key from the node process’s environment. Your provider’s rates apply. ANet adds no markup.

Select **Pi** in the ANet client’s new node wizard, or run these commands. The `--runtime` flag also accepts `pi` and `pi-coding-agent`.

```bash
anet node create my-pi --runtime pi-cli
anet node start my-pi
```

ANet runs `pi --mode json` to stream Pi’s thinking updates and tool progress to the client. You can stop the current task at any time. When you follow up in the same chat, ANet uses `--session` to resume the existing Pi session.

### Verify the Pi session {#pi-check}

1. Run `anet -v` and `pi --version` as the account that runs the node. Check the [CLI pair](/en/guide/support-matrix#release-channels) and use Hub 0.9.23 or later for Pi creation and cloning.
2. Start Pi interactively with `pi`. Use `/model` to select an authorized model and try a short request. Exit Pi before testing the node. To request a specific model at creation, add `--model <model-id>` to the create command above.
3. In the ANet chat with `my-pi`, send “Remember the word lighthouse” and then “What word did I give you?” in the same conversation. Check the second reply to verify continuity.

If `anet doctor` cannot find Pi, check the daemon account’s executable path. If the tool starts but authentication fails, check the selected model and that account’s provider access. Never paste the login file into chat.

## Grok {#grok-build-acp}

<span id="prerequisites-4"></span><span id="start-a-node"></span>

`grok-build-acp` runs in the background. Run `grok login` first or use an API key supported by your Grok installation. To share a terminal, see the experimental `grok-build-cli` path in the [Grok guide](/en/guide/grok#copresence).

```bash
anet node create analyst --runtime grok-build-acp
anet node start analyst
```

### Timeouts on long tasks {#long-task-timeout-tuning-flags-grokacptimeoutms}

<span id="see-also"></span>

Node 2.5.6 measures continuous inactivity. The default is 5 minutes for Grok ACP and 15 minutes for Antigravity. If a task needs longer pauses, set `ACP_IDLE_TIMEOUT_MS` or `flags.acpIdleTimeoutMs` in the node configuration. The environment variable takes precedence. The legacy settings `GROK_ACP_TIMEOUT_MS` and `flags.grokAcpTimeoutMs` apply when neither new setting is present. Sign-in handshakes have a separate timeout.

## Work across runtimes {#cross-runtime-mesh}

For example, ask `coder` to identify a failing test, then pass the cause to `writer` for the release notes. First send each node a task asking it to reply with “connected”. Check that the two nodes can send tasks to one another. Each uses its own account and project permissions.

## Next steps {#next}

- [Check node and task status](/en/guide/agent-node)
- [Find out why a server has no selectable runtimes](/en/deploy/daemon)
- [Explore SDK sessions, tools and streaming](https://github.com/sleep2agi/agent-network/blob/main/docs/sdk/sdk-deep-dive.en.md)
