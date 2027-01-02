# Platform and runtime support {#support-matrix-which-feature-works-on-which-runtime-os}

**Check where the task runs.** The Windows, phone and tablet clients can all send tasks to remote nodes you can access on the Hub. Platform requirements depend on the machine running the node.

## Release channels on 2 January 2027 (UTC) {#release-channels}

| npm package | `latest` | `preview` |
|---|---|---|
| CLI · `@sleep2agi/agent-network` | `2.3.0-preview.221` | `2.3.15` |
| Node · `@sleep2agi/agent-node` | `2.5.0-preview.187` | `2.5.15` |
| Hub · `@sleep2agi/commhub-server` | `0.9.0-preview.280` | `0.9.25` |

[Desktop 0.2.855](https://github.com/sleep2agi/agent-network-app/releases/tag/desktop-v0.2.855) has its own version number. You can add local account notes and Hub group labels and browse federated nodes in a read-only section below the Organization tree. Run `anet -v` on the host to see the installed components. The Hub ships independently. If you connect to a team Hub, check its version with your administrator.

**Check the pair before installing OpenCode.** Run `anet pair` with the preview CLI. For this release the first two lines identify:

```text
CLI:        @sleep2agi/agent-network@2.3.15
agent-node: @sleep2agi/agent-node@2.5.15
```

If you still run CLI `2.3.14`, its required node is `2.5.14`. Always use the pair printed by your installed CLI. The `latest` CLI listed above lacks this command. Check the [installation guide](/en/guide/install) and [live npm tags](/en/guide/upgrade#channels).

## Why can't I create a node on an online server? {#verified-pairs}

1. **Connection.** Online means the daemon can reach the Hub. It can stay online even when a permission or executable is missing.
2. **Creation.** Check that the server permits node creation and offers your runtime. Native Windows has the restrictions below.
3. **Execution.** Check that the account running the daemon can find the required tools and sign in. Send a task asking for the single word “connected” and verify the reply before trying a project task.

The table covers native Windows daemon creation. The older desktop row records only the automatic installation in those two releases.

| Installation | CLI / agent-node | Node creation via a native Windows daemon |
|---|---|---|
| [Standalone CLI](https://github.com/sleep2agi/agent-network/blob/b3e21dfa09b73aff0323b754cbac1b553ebaaa7a/agent-network/src/opencode-agent-node-pair.ts) | `2.3.0-preview.221` / `2.5.0-preview.187` | This version cannot start the daemon on Windows |
| [Historical · Desktop 0.2.728 and 0.2.729](https://github.com/sleep2agi/agent-network/blob/3c4f88aa2058b5647717811b8125477edd70eb68/agent-node/src/runtime/create-node-daemon.ts) | `2.3.0-preview.242` / `2.5.0-preview.210` | Supports `claude-agent-sdk` |
| [Standalone CLI 2.3.15](https://github.com/sleep2agi/agent-network/blob/8936ea52ea7f906bf3507c4c4a266b46b2e789ef/agent-node/src/shared/windows-runtime.ts) | `2.3.15` / `2.5.15` | Defaults to `claude-agent-sdk`. For `antigravity-acp` the host must opt in with `ANET_ALLOW_ACP_WINDOWS=1` and have a signed-in `agy` |

CLI 2.3.15 also offers two standalone paths on native Windows.

- Create a [Codex co-presence node](/en/guide/codex-copresence#windows) from PowerShell after checking file and command permissions.
- Connect [OpenCode V2](/en/guide/opencode#install) to an existing local service using its loopback address and the path to a password file.

For Linux, macOS or WSL, prepare the tools and accounts in the [runtime guide](/en/guide/runtimes). A shared terminal may also need tmux. If the host is missing from the list, check the [daemon's configuration and executable path](/en/deploy/daemon#anet-bin-pin).

## Earlier test results {#how-to-read-the-table}

These historical observations cover the combinations tested at the time. Use the package table above to check support on newer Windows installations.

Each cell is one of three states, not two:

| Mark | Meaning |
|---|---|
| ✅ | Verified working |
| ❌ | Verified not working, cause known (see footnote) |
| ❓ | Not verified yet. Not "probably works", not "probably doesn't" |

Two auxiliary marks also appear: ⚠️ means a known issue or an open question — see the note under that table; — means not applicable.

Some ✅ cells carry a reliability level:

| Level | Meaning | Advice |
|---|---|---|
| ✅L3 | Automated tests, running in CI | Safe to depend on |
| ✅L2 | Verified on a real machine, not in CI | Works; re-check after upgrading |
| ✅L1 | Only the normal usage path was verified | Use with care |

A ✅ without a level should be read as L1. When you see ❓, try it in your own environment before depending on it.

Repeat the check on your own machine after an upgrade.
If a cell does not match what you see, please open an issue on [GitHub](https://github.com/sleep2agi/agent-network/issues) with reproduction steps.

---

## 1. Feature × Runtime

The results cover the seven runtimes in the table. Antigravity was outside this test run.

| Feature | claude-agent-sdk | claude-code-cli | codex-sdk | codex-app-server | grok-build-acp | grok-build-cli | opencode-cli |
|---|---|---|---|---|---|---|---|
| Create node via CLI<br>`anet node create --runtime X` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Create node via daemon<br>through `create_node` | ✅ | ❓ | ✅ | ❓ ^1^ | ✅ | ❓ ^1^ | ❓ ^1^ |
| TUI co-presence<br>human + agent share one session | — | — | — | ✅ | — | ✅ | ✅ |
| Node-level logs<br>`.anet/nodes/<alias>/logs/` | ✅ | ❓ ^2^ | ✅ | ❓ | ❓ | ❓ | ❓ |
| Feishu IM direct chat | ✅ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ | ❓ ^3^ |
| Bad task result marked failed<br>a bad result is not recorded as success | ❓ | ❓ | ❓ | ❓ | ❓ | ❓ | ❌ ^4^ |

**Footnotes**

- ^1^ On earlier versions, creating these three co-presence runtimes through a daemon was rejected by the Hub with
  `runtime_invalid`. Later versions of the Hub and daemon accepted the seven runtimes in this test
  ([#1298](https://github.com/sleep2agi/agent-network/issues/1298)), but a co-presence node created through a daemon
  has not been re-verified end to end. Also note that these three runtimes exist so a human and an agent share one
  TUI session, while a daemon creates an unattended background process; if you need one of them, creating it on the
  target machine with `anet node create` is the safer path.
- ^2^ On earlier versions, `claude-code-cli` nodes wrote no node-level logs: in that mode Claude Code hosts the
  CommHub channel itself and no `agent-node` process is started, and node-level logs are written by `agent-node`.
  A fix (also writing logs to `.anet/nodes/<alias>/logs/`) has shipped
  ([#1345](https://github.com/sleep2agi/agent-network/issues/1345)); this cell has not been re-verified.
- ^3^ The Feishu path has only been verified on `claude-agent-sdk`; the other runtimes are "not yet verified",
  not "unsupported". See [#1259](https://github.com/sleep2agi/agent-network/issues/1259).
- ^4^ An opencode node can return raw, un-executed `<tool_call>` text as the task result, and the Hub records it as
  completed normally, so task status alone will not reveal it. Whether other runtimes are affected has not been
  verified. See [#943](https://github.com/sleep2agi/agent-network/issues/943).

---

## Earlier OS tests {#_2-os-×-capability}

| Capability | Linux | macOS | Windows |
|---|---|---|---|
| Start a node via CLI (`anet node start`) | ✅ | ✅ | ❓ |
| daemon creates a node (any runtime) | ✅ | ✅ | ❌ ^5^ |
| daemon registers / online / receives doorbell | ✅ | ✅ | ✅ ^6^ |
| External launchers / `anet hub start` / self-upgrade | ✅ | ✅ | ❓ ^7^ |
| TUI co-presence (Codex) | ✅ | ✅ | ❓ ^8^ |

**Limits observed in those versions**

- ^5^ Early executable path checks rejected Windows paths with `anet_bin_unsafe_path`.
- ^6^ The Windows daemon could register and receive notifications while node creation failed. For newer releases, see the [package table](#verified-pairs).
- ^7^ [#1137](https://github.com/sleep2agi/agent-network/pull/1137) fixed an external launcher issue involving `.cmd` files.
- ^8^ [#1342](https://github.com/sleep2agi/agent-network/issues/1342) tracks intermittent failures in earlier Codex co-presence tests.

---

## 3. daemon lifecycle operations

### Linux

| Operation | Result |
|---|---|
| View (list nodes) | ✅ |
| Create (`create_node`) | ✅ |
| Edit (`update_node_config`) | ✅ |
| Operate (`restart_node`) | ✅ |
| Stop (`stop_node`) | ✅ |
| Delete (`delete_node`) | ⚠️ see below |

On earlier versions, `delete_node` on a stopped child node could get stuck at `lifecycle_state=deleting`, with the
Hub never converging. A fix has been merged ([#1286](https://github.com/sleep2agi/agent-network/issues/1286));
Linux has not been re-verified on a fixed version.

### macOS

| Operation | Status |
|---|---|
| daemon online (registers / SSE connected) | ✅L2 |
| Create `create_node` | ✅L2 |
| Edit `update_node_config` | ✅L2 |
| Restart `restart_node` | ✅L2 |
| Stop `stop_node` | ✅L2 |
| Delete `delete_node` | ✅L2 |

The check here is not the `ok:true` that `create_node` returns, but the node actually coming up and registering with
the Hub; edit counted only when the node's local `config.json` actually changed; delete took the "stop, then delete" path.

### macOS × Runtime (daemon creates a node)

| runtime | daemon creates a node |
|---|---|
| `claude-agent-sdk` | ✅L2 |
| `codex-sdk` | ✅L2 |
| `codex-app-server` | ❓, see ^1^ |

### Known limit: a restarted daemon may no longer create nodes

If the `anet` path the daemon needs was supplied temporarily through environment variables
(`ANET_DAEMON_ALLOW_ENV_BIN=1` + `ANET_BIN_ABS`) and the daemon is restarted without them, it still registers,
goes online and receives doorbells, and the Hub still returns `ok:true` — but no node gets created, and the
daemon log shows:

```text
[WARN] anet_bin_unsafe_path: no ANET_BIN_ABS resolved from /etc/anet-daemon/path.conf
```

"Online" and "able to create nodes" are two different things. To keep the setting across restarts, write
the path into `path.conf`; see [Let the daemon actually create nodes](/en/deploy/daemon#anet-bin-pin).

---

## Related

- [Runtime install and auth](/en/guide/runtimes)
- [Keeping the Hub alive](/en/deploy/daemon)
