# Install

**Want to send tasks to an online node?** [Download the client](/en/download) and sign in to your team's Hub. To try the built-in Hub on your computer, choose [Local workspace](/en/guide/getting-started#desktop) in the desktop app.

To run a node yourself, [ask an agent to set it up](/en/guide/getting-started#ai-driver) or follow the command line instructions below.

## Choose your operating system {#prerequisites}

[Windows](#windows) · [macOS / Linux](#linux-macos)

You need **Node.js ≥ 22.13.0** and **Bun ≥ 1.2.0**. The install commands below include Bun. If you have `anet` installed, [check your release channel](/en/guide/upgrade#channels) first.

**Choose a channel first.** The Windows instructions use `preview` for native Windows support. The macOS and Linux commands use `latest` by default. A version ending in `-preview.N` can still be on `latest`. Check the [channel table](/en/guide/support-matrix#release-channels) before choosing a package.

## Windows · PowerShell {#windows}

You can run Codex on Windows without Linux, WSL or tmux. These steps install the preview CLI and its matching node package.

**1. Check Node.js.** Run `node --version`. If you meet the minimum version, go to step 2. If the command is missing or the version is too old, run this command and reopen PowerShell.

```powershell
winget install OpenJS.NodeJS.LTS
```

**2. Install the CLI and look up the matching version.**

```powershell
npm.cmd install -g bun @sleep2agi/agent-network@preview
anet.cmd pair
```

**3. Install the node.** Copy and run the install command from step 2's output. If PowerShell blocks `npm.ps1`, change the leading `npm` to `npm.cmd`. Run `anet.cmd -v` and check that it lists both the CLI and `agent-node` versions.

For Codex, run `npm.cmd install -g @openai/codex` if the `codex` command is missing. Then [review permissions, sign in and create a Codex node](/en/guide/codex-copresence#windows). Choose `codex-cli` co-presence on native Windows. Headless `codex-sdk` is unavailable there.

## macOS / Linux · Terminal {#linux-macos}

Run `node --version` in your terminal. If you need a newer version or a fresh install, you can use [nvm](https://github.com/nvm-sh/nvm). These commands use the default npm `latest` channel.

```bash
npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node
bun --version
anet -v
```

Once you see the CLI and node versions, [connect your first node](/en/guide/getting-started#cli). If npm reports `EACCES`, use a Node.js version manager under your own account. Avoid changing system permissions with `sudo npm`.

## What gets installed {#packages}

- **CLI**. The `@sleep2agi/agent-network` package provides `anet` and the [Client SDK](https://github.com/sleep2agi/agent-network/blob/main/docs/sdk/npm-packages-and-sdk.en.md).
- **Node**. The `@sleep2agi/agent-node` package runs agents in your project directory. Install and sign in to the AI tools you plan to use separately.
- **Hub and dashboard**. If you use an existing Hub, skip both. The `anet hub start` command fetches `@sleep2agi/commhub-server` on demand. Likewise, `anet hub dashboard` fetches `@sleep2agi/agent-network-dashboard`.

If a service cannot find a command, check the `PATH` of the account running it. For machines where installing Node.js is impractical, review the [standalone build limitations](/en/guide/standalone-binary).

## Release channels {#release-channels}

The default channel is `latest`. To try preview features, install the preview CLI first and use `anet pair` to find the matching package. On Windows, use the [PowerShell steps above](#windows). On macOS or Linux, run the following commands.

```bash
npm install -g @sleep2agi/agent-network@preview
anet pair
```

Run the exact command it prints and check `anet -v`. The two preview tags can update at different times, so specifying `@preview` on both can install incompatible versions. The `opencode-cli` runtime requires the matching global node package and cannot fetch it automatically via `npx`.

If your CLI lacks `pair`, [check your channel and version pairing](/en/guide/upgrade#channels) before switching.

## One-shot installer retired {#setup-anet}

The `setup-anet.sh` installer has been retired. Older copies can disrupt other services on the same machine. Avoid running them.

## Next steps

[Connect your first node](/en/guide/getting-started) · [Deploy a Hub on a server](/en/deploy/clean-server) · [Upgrade guide](/en/guide/upgrade)
