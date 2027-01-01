# OpenCode V2

Choose **OpenCode V2 co-presence** to continue a task from your phone in the same terminal session. Both generations use `opencode-cli`. Select V2 explicitly or creation defaults to V1.

::: warning Accept trusted tasks only
V2 is a preview. It enables local tools, and the working directory provides no filesystem isolation. Use a separate container or VM for isolation. If you cannot grant that access, keep the V1 defaults.
:::

| | V1 (default) | V2 |
|---|---|---|
| Upstream package | `opencode-ai`, pin `1.18.34` (the transition also accepts `1.18.1`) | `@opencode/cli`, only `2.0.22` is accepted |
| Mode | headless or co-presence | co-presence only. Headless is refused |
| Safety | local tools off by default | no enforced safe preset. `--opencode-unsafe-tools` is required, which enables every local tool. Trusted tasks only |
| Create | `anet node create <name> --runtime opencode-cli` | also pass `--opencode-generation v2 --opencode-unsafe-tools` |

Both packages install a command named `opencode`. They cannot share one npm prefix. Do not replace a production global V1 install to try V2.

## Install and prerequisites {#install}

Check the CLI and node package on the project computer. Run `anet pair` for the matching node version and installation command. If your CLI predates this command, [check the pairing instructions](/en/guide/upgrade#channels). Use that pair to resolve a mismatch. Upgrading both packages independently can produce an incompatible combination.

```bash
anet -v
anet pair
```

The commands below target a standalone Linux CLI with `tmux`. Install V2 under its own prefix so it can coexist with V1.

```bash
npm install -g --prefix "$HOME/.local/anet-opencode-v2" @opencode/cli@2.0.22
export PATH="$HOME/.local/anet-opencode-v2/bin:$PATH"
opencode --version
```

Look for `2.0.22`. The updated `PATH` applies to this shell and its children. When creating through a daemon, check the version visible to that service separately.

For the CLI creation example below, first configure the model and provider on this machine. If your existing node is waiting for a model, follow [select a model after startup](#deferred-model).

- global `~/.config/opencode/opencode.json`
- project `opencode.json`, or `.opencode/opencode.json` (later files override earlier ones; `.opencode` overrides the direct file in the same directory)

`model` is OpenCode's own `provider/model` (exactly one slash). When `providers.<id>` exists, create copies that entry into the node as-is.

::: details Using Windows?
On native Windows the standalone CLI can only connect to an existing local V2 shared server. Provide `--opencode-shared-server-url` (`http://127.0.0.1:PORT`) and `--opencode-shared-server-password-file` (an absolute local path), or configure the shared service on the host first. Keep the password itself out of commands and chat.

The Linux launch commands below require tmux. The Windows daemon has separate creation limits. If you have no shared server, sign in to your Hub and use an existing remote node. [Check local options](/en/guide/getting-started#local-runtimes)
:::

## Create a node {#create}

From a directory whose OpenCode config is already written:

```bash
anet node create opencode-v2 \
  --runtime opencode-cli \
  --opencode-generation v2 \
  --opencode-unsafe-tools \
  --model '<the provider/model already in this machine OpenCode config>'
```

`--provider` may only restate a provider id already in that config. It does not turn on unsafe-tools, and `--base-url` or `--api-key-env` cannot rewrite OpenCode's own provider. If the request and the local config disagree, create refuses and prints both values. It does not fall back to anthropic or to a preset default model.

Without `--opencode-unsafe-tools`, create and start both refuse with one actionable line. V1's `OPENCODE_PERMISSION` / `OPENCODE_PURE` do not apply to V2.

A successful create records:

- `opencodeGeneration: "v2"`
- `opencodeMode: "copresence"`
- `flags.opencodeUnsafeTools: true`

The terminal prints the high-risk notice: every local tool is enabled, the cwd is the project directory, and this is not a sandbox. Use Docker or a VM for process and filesystem isolation.

Environment variables named by the provider config must already be set at create time. The values go into the node's mode-`0600` `.env`. They are not written to `config.json` and are not echoed on the command line.

## Start, attach, stop {#start}

```bash
anet node start opencode-v2 --copresence
tmux attach -t '=opencode-v2'
```

Create already sets `opencodeMode: "copresence"`, so a later plain `anet node start opencode-v2` also enters the co-presence launcher. A headless start is refused. When you resume, do not switch to a start that drops co-presence.

`tmux` treats the session name as a prefix. Keep the leading `=`. Without it, a missing TUI can fuzzy-match `<name>-桥`, and you will be looking at agent-node logs rather than OpenCode.

Leave the TUI without stopping the node: `Ctrl-b`, then `d`. Stop:

```bash
anet node stop opencode-v2
```

The human UI for V2 is `opencode --server <url> --session <id>`, started by the node's launcher. Do not use V1's `opencode attach`.

## Hub dialogue {#hub}

Once the node is online, a Hub task (a Dashboard assignment, or another node's `send_task`) enters the same shared session. agent-node queues the task into that session, waits for the turn to finish, and publishes the final text back to the sender.

Queuing uses OpenCode's `delivery: "queue"`. If a person is typing or a turn is already running, the network task waits for it to finish instead of merging into it. In the shared session, a task that has a sender is shown as `[来自 <sender>] …`. The sender comes from the authenticated Hub message, not from a name the model writes.

A plain message (`send_message`, or a Dashboard message that does not ask for a reply) is logged and acked. V2 has no V1 TUI toast route, so this preview does **not** pop a notification in the TUI. Absence from the TUI is not evidence the message was dropped, and it is not evidence the person saw it.

**Steering a running task.** If the chat offers Steer, use it to add a requirement to your own task. Check the node’s acknowledgement and original task reply. Send a new task if the turn has finished or belongs to someone else.

Startup configures a CommHub MCP that belongs only to this node, and it waits until `commhub_send_task` and `commhub_get_task` are in the tool list before creating the session. That is a startup check, not a promise that the model will call those tools later. The create notice says model-driven MCP calls need separate verification. A model saying "sent" is not a send.

## Daemon {#daemon}

In the client’s node wizard, choose a host that supports OpenCode and select V2. Check the project directory and model, then review the local tool permissions before opting in. Older wizards and incompatible hosts may omit this option.

For `create_node`, set all of the following fields.

- `node_spec.runtime` to `opencode-cli`
- `node_spec.model` to the locally configured `provider/model`
- `node_spec.flags.opencodeGeneration` to `v2`
- `node_spec.flags.opencodeUnsafeTools` to `true` with explicit consent for this request

Omitting the generation stays on V1. A V2 binary on `PATH` does not flip that create to V2. If an explicit generation does not match the installed `opencode --version`, the daemon refuses before it writes the child config, with `opencode_generation_mismatch` (V2 accepts only `@opencode/cli@2.0.22`). A `--version` timeout is not refused at this step.

After detecting the CLI, check local configuration, server connectivity and model authorization. If the host reports `unknown`, inspect the check details first. `update_node_config` cannot change the generation, mode or local tool consent.

On Linux, the daemon treats a co-presence start as finished only after it sees this round's launch evidence (`opencode-launch-health.json` for bridge / serve / TUI). A Hub registration `succeeded`, or the launcher's own exit 0, is not health by itself. That evidence path is not accepted on other platforms.

## Select a model after startup {#deferred-model}

Starting with node 2.5.14, a V2 co-presence node running its own local service can come online as `idle` without an initial model. The node waits to open a conversation until it has a valid model. Keep the explicit model in the CLI and daemon creation examples above.

1. Confirm the node uses V2 co-presence and its service is running. The native Windows path still requires an existing shared service.
2. Open the node’s model panel, bind an authorized provider and request its catalog. Select the exact `provider/model` entry and wait for the node to apply it.
3. Send “Reply only with connected” and check for a reply. If the catalog loads but the request fails, check account access and quota before switching models.

<figure class="guide-shot">
  <a class="shot-light" href="/network/providers-light.webp" target="_blank" rel="noopener"><img src="/network/providers-light.webp" alt="OpenCode V2 provider picker · Open full size" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <a class="shot-dark" href="/network/providers-dark.webp" target="_blank" rel="noopener"><img src="/network/providers-dark.webp" alt="OpenCode V2 provider picker · Open full size" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <figcaption>In this Chinese interface, 搜索 filters providers and 已连接 marks a connected provider. Select a provider to see its models.</figcaption>
</figure>

Node 2.5.15 checks that the working directory’s `.env` for native provider setup has mode `0600`. Check the file owner and permissions without printing its contents. Follow [the CLI pairing](/en/guide/support-matrix#release-channels) before updating the node.

## Model catalog {#catalog}

Open an existing V2 node’s model panel and request its local OpenCode catalog when available. The Hub checks access to the node. A queued request can take time to return results.

- **Models listed.** Check the provider and model ID. After selecting a model, check the result on the node and send a short test task.
- **Empty or unavailable catalog.** Check the node and server, the project’s OpenCode configuration and account authorization. Neither built-in suggestions nor catalog entries prove that you have quota.

For a new node, match `provider/model` to the project’s OpenCode configuration. [Catalog tools](/en/api/mcp-tools)

## Known limits {#limits}

- Maturity is preview. There is no V2 safe preset. The unsafe-tools opt-in cannot be the default, cannot be inherited from another runtime or a template, and a refusal cannot be turned into an automatic retry.
- Only `@opencode/cli@2.0.22` co-presence is accepted. A V2 session is not promised to downgrade into a V1 session.
- Linux co-presence tests cover Linux only. See [prerequisites](#install) for Windows shared-server requirements.
- Plain messages do not toast in the V2 TUI.
- Whether the model calls CommHub tools is not an accepted user path.
- `opencode-cli` cannot be copied with `anet node clone`. Create it again.
- The Feishu tool-denial layer is not implemented on opencode. Do not attach Feishu to this node and expect it to block secret paths.

The longer operator boundaries, launch evidence, and test scope live in the repo runbooks. This page does not restate them as a second command set:

- [OpenCode TUI co-presence runbook](https://github.com/sleep2agi/agent-network/blob/main/docs/runbooks/opencode-tui-copresence.md)
- [OpenCode V2 startup readiness](https://github.com/sleep2agi/agent-network/blob/main/docs/runbooks/opencode-v2-registry-readiness.md)

## Related

- [Choosing a Runtime](/en/guide/runtimes)
- [Your first node in 10 minutes](/en/guide/getting-started)
- [Models & Providers](/en/guide/multi-model)
- [Codex TUI Co-presence](/en/guide/codex-copresence)
- [Grok Nodes](/en/guide/grok)
