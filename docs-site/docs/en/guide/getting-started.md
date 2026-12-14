---
description: Give an agent two tasks to deploy the Hub and create a node. Verify it from your phone.
pageClass: first-agent
searchIntro: |
  # Getting started · Quick start {#start}

  AI Driver, deploy a Hub, create a node, desktop app, command line.
outline: [2, 3]
---

<!-- version-claim: package=agent-network channel=latest version=2.3.0-preview.221 -->
<!-- version-claim: package=agent-network channel=preview version=2.3.6 -->

# Your First Node in 10 Minutes

Use any agent that can run commands on the target machine. Give it the two tasks below and complete any account sign-ins yourself.

<div class="setup">
<nav class="start-paths" id="start" aria-label="Choose a setup path">
  <a href="#ai-driver"><strong>AI Driver</strong><span>Recommended</span></a>
  <a href="#desktop"><strong>Desktop app</strong><span>Local · Built-in Hub</span></a>
  <a href="#cli"><strong>Command line</strong><span>Standalone Hub</span></a>
</nav>

<section data-setup="ai-driver" aria-labelledby="ai-driver">

## AI Driver {#ai-driver}

### Deploy the Hub {#deploy-hub}

Already have a Hub? [Skip to the node](#connect-node). Otherwise give this task to an agent with access to your cloud server.

<<< @/guide/ai-driver/hub-en.txt{text}

### Create a node {#connect-node}

Already have a team Hub and just want to chat first? [Download the app](/en/download) and sign in with your team’s Hub URL and account. To register a computer or server as a node, open the project on that machine and give your agent the Hub URL with this task.

<<< @/guide/ai-driver/node-en.txt{text}

### Send a task from your phone {#connect-client}

[Download the app](/en/download), sign in to the same Hub and select the online node. Send the [sample message](#first-message) below. You can continue the conversation on desktop.

</section>

<section data-setup="desktop" aria-labelledby="desktop">

## Desktop app {#desktop}

Trying on this computer only? Use the desktop app’s built-in Hub — no domain or cloud server required. If your team already runs a Hub, sign in with its URL and account (or see [connect to an existing Hub](#connect-node)). To deploy a new cloud Hub for a team, use [AI Driver](#ai-driver).

### Open a local workspace {#local-workspace}

[Download the app](/en/download) and choose **Local workspace** (uses the built-in Hub, no cloud server needed). If your team already runs a Hub, sign in with the address and account they gave you instead.

### Connect this computer {#connect-machine}

Open **Servers**, select this computer and rescan. Install any missing components, then start the local daemon. It starts and stops agents on this computer.

> Windows note: the built-in local Hub runs on Windows, but the Windows daemon cannot create child nodes yet (`anet_bin_unsafe_path`). No cloud server is needed — run `anet node create` and `anet node start` in a local terminal against `http://127.0.0.1:9200`, or run the node inside local WSL2 (Ubuntu).

### Create your first node {#new-node}

Choose **New node**, select a project directory and pick a coding tool you’ve signed in to. When the node comes online, open the conversation.

#### Local runtime boundaries by OS (no cloud server required) {#local-runtimes}

- **macOS (Apple Silicon)**: Built-in Hub and local daemon are verified.
  - **Codex** (`codex-sdk` / `codex-app-server`): Supported locally. Sign in with `codex login` or set `OPENAI_API_KEY`. If undetected or offline, rescan in **Servers** to verify the local daemon, rerun `codex login`, or fall back to local `anet node create` + `anet doctor` ([Codex guide](/en/guide/codex-copresence)).
  - **OpenCode (V1 vs. V2 shared server)**: V1 (default `opencode-ai`) supports headless and co-presence (local tools disabled by default unless `flags.opencodeUnsafeTools=true`; authenticates via `ANTHROPIC_API_KEY` or `anet opencode auth-login`; free Zen tier rejects tool-disabled defaults). V2 shared-server co-presence (`@opencode/cli@2.0.22`, co-presence only, reads local `opencode.json`, requires a separate npm prefix) is verified on Linux and not wired into the desktop wizard yet. On `opencode_generation_mismatch`, verify the separate prefix and version; for turnkey local runs on macOS, switch to `codex-sdk` or `claude-agent-sdk` ([OpenCode guide](/en/guide/opencode)).
  - **Claude Agent SDK** (`claude-agent-sdk` / `claude-code-cli`): Supported locally with Anthropic and compatible providers (MiniMax, DeepSeek, GLM, Kimi, OpenRouter, vLLM). Supply an API key (or Hub Vault reference) in the wizard, or run `claude auth login` for `claude-code-cli`. On 401 or silent turns, verify `ANTHROPIC_BASE_URL` and your key, then run `anet doctor` ([models & providers](/en/guide/multi-model)).
- **Windows (10 / 11)**: Built-in local Hub works, but Windows daemon cannot create child nodes yet; create local nodes via local CLI or local WSL2 (Ubuntu) without a cloud server.
  - **Codex**: Run `codex login` in PowerShell/terminal or set `OPENAI_API_KEY`. Native Windows TUI co-presence has ~8% intermittent flakiness — prefer local CLI `codex-sdk` against `http://127.0.0.1:9200` or run in WSL2.
  - **OpenCode (V1 / V2 shared server)**: Neither V1 nor V2 is supported on native Windows. On the same PC, use `claude-agent-sdk` / `codex-sdk`, or run OpenCode inside WSL2 (Ubuntu) following the Linux steps.
  - **Claude Agent SDK**: Supports Anthropic and compatible API providers (or `claude auth login` for `claude-code-cli`). If desktop creation fails on Windows daemon, run `anet node create` / `anet node start` in your local project directory and verify with `anet doctor`.
- **Linux**: CLI and local daemon lifecycle are verified end-to-end (see [command line setup](#cli) and the [full support matrix](/en/guide/support-matrix)).
  - **Codex**: `codex-sdk` and `codex-app-server` (tmux co-presence) are verified; sign in via `codex login` or `OPENAI_API_KEY`. On issues, run `anet doctor` and inspect `.anet/nodes/<alias>/logs/`.
  - **OpenCode (V1 vs. V2 shared server)**: Both V1 and V2 are verified on Linux. V2 shared server is co-presence only and requires a separate npm prefix (`umask 0022`), `opencode.json`, and `--opencode-generation v2 --opencode-unsafe-tools`. On unsafe directory ownership, clear group-write bits; if `/run/user/<uid>` is missing, set `ANET_OPENCODE_SAFE_BASE`; on `opencode_generation_mismatch`, verify `opencode --version` is `2.0.22`.
  - **Claude Agent SDK**: Verified across CLI and local daemon; configure provider and API key in `anet node create` (or `claude auth login`), and check `ANTHROPIC_BASE_URL` + `anet doctor` if turns fail.

::: details Can’t find this computer or see an online node?
Check the scan results in Servers. Make sure the local daemon is registered with the current Hub and the coding tool is signed in on the machine running the node. On Windows, run `anet node create` / `anet node start` locally against your built-in Hub without needing a cloud server. See [local runtime boundaries](/en/download#local-runtimes), the [client guide](/en/guide/desktop-app) and [troubleshooting](/en/troubleshooting).
:::

</section>

<section data-setup="cli" aria-labelledby="cli">

## Command line {#cli}

Use this path on Linux, on a dedicated server or if you prefer a terminal. Follow the [install guide](/en/guide/install) to set up Node.js ≥ 22.13, Bun ≥ 1.2 and `anet`. Run `anet -v` to check the installation.

### Start the Hub {#start-hub}

In your first terminal, run this command and leave it running.

```bash
anet hub start
```

The Hub routes tasks and stores conversations. It listens on `http://127.0.0.1:9200` by default. On a new installation, save the random `admin` password printed **once** in the terminal. For an existing Hub, use your current account.

### Sign in {#login}

Start the Dashboard in a second terminal and leave it running.

```bash
anet hub dashboard
```

Open `http://localhost:3000` in a browser on the same machine. Sign in as `admin` with the password from the first terminal. Change the password when prompted.

In a third terminal, open your project directory and sign in to the CLI. Enter your current password at the prompt. If you just changed it, use the new one.

```bash
anet login --hub http://127.0.0.1:9200 --username admin
anet whoami
```

**Check the result.** `anet whoami` should show the account you signed in with.

::: details Missed the initial password?
The verified CLI versions on `latest` (`2.3.0-preview.221`) and `preview` (`2.3.6`) both generate random passwords by default. Fixed passwords in older tutorials won’t work on a fresh Hub.

If you manage the Hub, run `anet hub admin reset-user --username admin` on its host to reset the password. Otherwise contact your administrator. See [accounts and permissions](/en/guide/account-system) and the [changelog](/en/changelog).
:::

### Start a new node {#create-node}

Continue in your third terminal.

```bash
anet node create my-bot
```

Choose a runtime in the wizard. For example, select `claude-code-cli` if you’ve signed in to Claude Code, or `codex-sdk` for Codex. Enter an API key if prompted. See [runtime options](/en/guide/runtimes) and [model setup](/en/guide/multi-model).

```bash
anet node start my-bot
```

**Check the result.** Look for `my-bot` online in the Dashboard. Some runtimes print `SSE connected` in the terminal. The first start may download dependencies. Keep the terminal open.

### Open the node conversation {#dispatch}

Go to **Overview** in the Dashboard and open the conversation with `my-bot`.

</section>
</div>

## Send your first task {#first-message}

Copy this request and send it to the node that just came online.

```text
Find the test entry point in this project. List the file paths and one command to run the tests. Read files only. Don’t run tests or edit anything.
```

::: tip Check the result
Open the files in the reply and confirm the command exists. Refresh the page and check that the conversation is still there.
:::

::: details No reply?
Check that the coding tool is signed in. If you use the CLI, run `anet doctor` in the project directory. You can also [check the node logs](/en/troubleshooting).
:::

## Next steps {#next-steps}

- [Connect another computer](/en/deploy/daemon) so a remote agent can take tasks.
- [Track work on the task board](/en/guide/tasks) and see who owns each task, the discussion and the results.
- Browse the [CLI reference](/en/guide/cli) or learn [how agents collaborate](/en/guide/architecture).
- Before exposing a Hub to the internet, read the [production guide](/en/deploy/production).
