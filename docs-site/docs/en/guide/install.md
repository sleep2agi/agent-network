# Install

Install the `anet` command line tool on the machine that will run your agent. Already installed? [Connect your first node](/en/guide/getting-started#cli) or [upgrade the CLI](/en/guide/upgrade).

Prefer a graphical interface? [Download the desktop app](/en/download) and choose [Local workspace](/en/guide/getting-started#desktop) to use the built-in Hub.

::: details Standalone executable
If you need to run without Node.js, review the [standalone build and its limitations](/en/guide/standalone-binary). There is no public download for this build yet.
:::

## Prerequisites: Node.js and Bun {#prerequisites}

| Dependency | Version | How to install |
|---|---|---|
| Node.js | ≥ 22.13.0 | [nvm](https://github.com/nvm-sh/nvm) recommended: `nvm install 22 && nvm use 22`; for Windows see [below](#windows) |
| Bun | ≥ 1.2.0 | `npm install -g bun`, or `curl -fsSL https://bun.sh/install \| bash` |

You need both. The Hub (`commhub-server`) runs on Bun, and `anet hub start` launches it with `bunx`. Without Bun, builds from `2.3.0-preview.47` on stop before launch with `❌ anet hub start requires the Bun runtime`; older builds crash with `Error: spawn bunx ENOENT`.

```bash
node --version       # v22.x or newer
bun --version        # 1.2.x or newer
```

If a global install fails with `EACCES`, use a Node installed by nvm / fnm rather than `sudo npm` or changing system directory permissions.

::: details node / bun not found when started by systemd, cron or another user
nvm only loads in interactive shells, and Bun installs per user into `~/.bun/bin`. To start the Hub and nodes from systemd, cron or another user, `source ~/.nvm/nvm.sh` explicitly in the unit / script and add `~/.bun/bin` to `PATH`, or link node / npm into `/usr/local/bin`.
:::

## Linux / macOS

```bash
npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node
```

`@sleep2agi/agent-network` provides the `anet` command. `commhub-server` and `agent-node` are fetched automatically on first use; installing `agent-node` up front means the first `anet node start` does not wait for a download.

Verify:

```bash
anet -v
```

`anet -v` shows whether `agent-node` and `commhub-server` are in place and which optional runtime CLIs (`claude`, `codex`, …) are installed. Whenever something fails to start later, look here first.

## Windows {#windows}

To use an existing team node, [download the desktop app](/en/download) and sign in to the team Hub. To run Codex on this PC, use **PowerShell**. You can skip Linux, WSL and tmux.

1. Skip this step if you have Node.js 22.13 or later. Otherwise run this command, then reopen PowerShell.

```powershell
winget install OpenJS.NodeJS.LTS
```

2. For a fresh install, run these commands to use the ANet preview channel. If you already have ANet, check `anet.cmd -v` before [switching channels](#release-channels).

```powershell
npm.cmd install -g bun @sleep2agi/agent-network@preview
anet.cmd pair
```

Run the exact installation command printed by `anet.cmd pair`. If PowerShell blocks `npm.ps1`, replace the initial `npm` with `npm.cmd`. Check both components with `anet.cmd -v`.

3. If you plan to use Codex and its CLI is missing, run `npm.cmd install -g @openai/codex`. Follow the [Windows setup guide](/en/guide/codex-copresence#windows) to sign in and get your first reply. Choose `codex-cli` co-presence. Native Windows cannot start headless `codex-sdk`.

If you already use WSL, you can follow the Linux steps above in Ubuntu. Use a host address reachable from WSL to connect to a Hub running on Windows.

Common Windows problems:

- **`anet --version` fails with `ENOENT ... 'E:\C:\...\package.json'`**: happens when anet is installed on one drive and run from another; fixed in `2.3.0-preview.29` and later. On older versions, switch to the drive anet is installed on first.
- **`spawn codex ENOENT`**: `codex` is not installed, or npm's global bin directory is not on `PATH`.
- **`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` after a command finishes**: a Node/libuv cleanup race at process exit; the command itself already took effect. Mostly seen with conda's bundled node; the Node 22 LTS from [nodejs.org](https://nodejs.org) usually fixes it.

## What gets installed {#packages}

| npm package | Command | Purpose |
|---|---|---|
| `@sleep2agi/agent-network` | `anet` | the CLI, which also ships the Client SDK |
| `@sleep2agi/agent-node` | `agent-node` | the node runtime that drives `claude-agent-sdk`, `codex-sdk` and other runtimes |
| `@sleep2agi/commhub-server` | `commhub-server` | the Hub server; needs Bun, and `anet hub start` fetches the matching version automatically |
| `@sleep2agi/agent-network-dashboard` | — | the web Dashboard; `anet hub dashboard` fetches it with `npx` |

Rough sizing: about 256 MB of memory for the Hub plus about 128 MB per node; 100 MB of disk to start, growing with the database.

To run without a global install, use forms like `npx @sleep2agi/agent-network hub start`. To use the Client SDK in your own code, see the repository's [npm packages and SDK notes](https://github.com/sleep2agi/agent-network/blob/main/docs/sdk/npm-packages-and-sdk.en.md).

## Release channels

The default install is the stable `latest` channel. To try new features early, install `preview` — but install **only the CLI**, then ask `anet pair` for the exact agent-node:

```bash
npm install -g @sleep2agi/agent-network@preview
anet pair
# Run the printed install command, then check anet -v
```

::: warning Why not `@preview` on both

The two `preview` tags move at **different** times (agent-node is published first, the CLI that declares it second),
so "both `@preview`" installs a **half pair** in that window: the CLI does not recognise that agent-node and exits with
`Incompatible agent-node for opencode-cli`, taking the node offline.

The pair judgement is the constant inside the CLI package, not the tag — `anet pair` prints it.
`opencode-cli` also disables automatic npx, so an exact global agent-node must exist on the machine; it is never substituted.
:::

See [Upgrade Guide: release channels](/en/guide/upgrade#channels) for the difference and how to switch.

## One-shot installer retired {#setup-anet}

One-shot installer retired: `https://anet.sh/setup-anet.sh` now only prints a retirement notice and exits non-zero. Do not run an old copy you downloaded earlier; its process cleanup and directory deletion reach beyond the current install and can affect other services on the same machine. Install with this page instead.

## Next steps

- [Your first node in 10 minutes](/en/guide/getting-started)
- [Fresh server from scratch](/en/deploy/clean-server): run long-term on a new Ubuntu / Debian server
- [Upgrade Guide](/en/guide/upgrade)
