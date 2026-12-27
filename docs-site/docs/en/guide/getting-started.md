---
description: Start on one computer, join a team Hub or connect your phone. Create your first task with a model or a template.
pageClass: first-agent
searchIntro: |
  # Getting started · Quick start {#start}

  AI Driver, deploy a Hub, create a node, desktop app, command line, phone, LAN, emulator, guided setup, local model, template.
outline: [2, 3]
---

<script setup>
import HubAddress from '../../.vitepress/theme/components/HubAddress.vue'
</script>

<!-- version-claim: package=agent-network channel=latest version=2.3.0-preview.221 -->
<!-- version-claim: package=agent-network channel=preview version=2.3.10 -->

# Your First Node in 10 Minutes

Your **client** sends a task through the **Hub**. A **node** on a computer or server runs it and replies in the same chat.

<div class="setup">
<nav class="start-paths" id="start" aria-label="Choose a setup path">
  <a href="#desktop"><strong>One computer</strong><span>Built-in Hub</span></a>
  <a href="#join"><strong>I have a Hub URL</strong><span>Sign in with my team account</span></a>
  <a href="#connect-client"><strong>Connect a phone</strong><span>Wi-Fi or Android Emulator</span></a>
  <a href="#ai-driver"><strong>Host a shared Hub</strong><span>Let an agent handle setup</span></a>
  <a href="#cli"><strong>Command line</strong><span>CLI and web dashboard</span></a>
</nav>

<section data-setup="join" aria-labelledby="join">

## Join a Hub {#join}

### Sign in to the existing workspace {#join-workspace}

[Download the app](/en/download). On desktop, choose **Sign in to an existing Hub**. On mobile, enter the Hub URL, username and password. Use the URL your team gave you, such as `https://hub.example.com`. You can skip deployment.

### Find the same node {#same-network}

Choose the same account and network on each device. Open an online node and send “Reply only with Connected”. Once the reply appears on both devices, [send your first real task](#first-message). If no nodes appear, ask your admin for access or [let an agent create one](#connect-node).

### Continue in a browser {#web-client}

If your team provides a [Dashboard](/en/guide/dashboard), open it in your browser and sign in to the same Hub. In a standalone installation, the dashboard defaults to port `3000` and clients connect to the Hub on port `9200`. These are separate services.

</section>

<section data-setup="connect-client" aria-labelledby="connect-client">

## Connect your phone {#connect-client}

### Find your Hub {#find-hub}

If you have a team or cloud HTTPS URL, [sign in directly](#join). A local desktop workspace listens on the computer’s loopback interface by default. For a physical phone, use a [shared Hub](#deploy-hub) or ask your admin for a reachable address on a trusted LAN.

### Enter the address on your phone {#hub-address}

On a phone, `127.0.0.1` points to the phone itself. If the Hub accepts LAN connections, connect both devices to the same Wi-Fi and enter the computer’s IP below. For example, `192.168.1.20` and port `9200` give `http://192.168.1.20:9200`. Use the actual port shown at Hub startup.

<HubAddress />

[Android Studio’s emulator](https://developer.android.com/studio/run/emulator-networking-address) can reach the host’s loopback service. Other emulators may use a different address. Prefer HTTPS over the internet and keep internal ports private.

### Check the connection {#phone-check}

Install the [Android APK](/en/download#android) or the [iPhone / iPad app](/en/download#ios). Sign in to this Hub with the same account and network. Ask an online node “Reply only with Connected”, then open the same conversation on the computer. Keep the machine running the node powered on and online.

</section>

<section data-setup="ai-driver" aria-labelledby="ai-driver">

## AI Driver {#ai-driver}

### Deploy the Hub {#deploy-hub}

Setting up your own server? [Deploy a Hub on Alibaba Cloud or Tencent Cloud](/en/deploy/cloud-hub) and sign in from your phone.

Already have a Hub? [Skip to the node](#connect-node). Otherwise give this task to an agent with access to your cloud server.

<<< @/guide/ai-driver/hub-en.txt{text}

### Create a node {#connect-node}

Already have a team Hub and just want to chat first? [Download the app](/en/download) and sign in with your team’s Hub URL and account. To register a computer or server as a node, open the project on that machine and give your agent the Hub URL with this task.

<<< @/guide/ai-driver/node-en.txt{text}

### Connect your devices {#after-deployment}

[Sign in to the new Hub](#join) on your computer or [connect your phone](#connect-client). Use the address the agent verified.

</section>

<section data-setup="desktop" aria-labelledby="desktop">

## Desktop app {#desktop}

### Start a workspace {#local-workspace}

[Download the desktop app](/en/download) and choose **Create a local workspace**. This starts the built-in Hub. You can skip Linux, domain names and cloud servers.

Open **Guided setup** from the Agent list to [make a first draft](#first-plan) from a goal or template. No coding tools are needed for this step.

If you already have a team URL, [sign in to the shared Hub](#join). To work with local project files, connect a node below.

### Connect this computer {#connect-machine}

Select **+** at the top right of the Agent list. If this computer is missing, open **Servers**, select this computer and rescan. Install any missing components and start the local service before trying again.

### Create your first node {#new-node}

Select a tool marked ready and a project folder. Choose **Create node**. Once the node appears online, open the conversation and send “Reply only with ‘Connected’.” A reply confirms that the connection works.

> **Missing Codex or OpenCode on Windows?** The local list defaults to Claude Agent SDK. You can sign in to use an existing team node. To run a tool on this PC, check the [Windows options](#local-runtimes) first.

#### Which tools can I use on this computer? {#local-runtimes}

::: details Compare tools for Windows, macOS and Linux

- **Windows 10 / 11**. The bundled tools can differ from a separate `anet` installation. The following startup rules apply to standalone CLI 2.3.10. Check your version with `anet -v`.
  - **Codex**. Follow the [Windows setup guide](/en/guide/codex-copresence#windows) with an agent or choose `codex-cli` co-presence in PowerShell. You can sign in with your existing Codex account. Native Windows cannot start headless `codex-sdk`.
  - **OpenCode**. The CLI requires a V2 shared server already running on this PC, its URL and a local password file. V2 enables local tools, so only accept trusted tasks. Native Windows cannot start V1 or node-managed servers. If you have no shared server, use an online node on an existing Hub.
  - **Claude Agent SDK**. Choose `claude-agent-sdk` and follow the provider’s sign-in steps. If the tool is missing, rescan this PC under **Servers**.

- **macOS (Apple Silicon)**: Built-in Hub and local daemon are verified.
  - **Codex** (`codex-sdk` / `codex-app-server`): Supported locally. Sign in with `codex login` or set `OPENAI_API_KEY`. If undetected or offline, rescan in **Servers** to verify the local daemon, rerun `codex login`, or fall back to local `anet node create` + `anet doctor` ([Codex guide](/en/guide/codex-copresence)).
  - **OpenCode (V1 vs. V2 shared server)**: V1 (default `opencode-ai`) supports headless and co-presence (local tools disabled by default unless `flags.opencodeUnsafeTools=true`; authenticates via `ANTHROPIC_API_KEY` or `anet opencode auth-login`; free Zen tier rejects tool-disabled defaults). V2 shared-server co-presence (`@opencode/cli@2.0.22`, co-presence only, reads local `opencode.json`, requires a separate npm prefix) is verified on Linux and not wired into the desktop wizard yet. On `opencode_generation_mismatch`, verify the separate prefix and version; for turnkey local runs on macOS, switch to `codex-sdk` or `claude-agent-sdk` ([OpenCode guide](/en/guide/opencode)).
  - **Claude Agent SDK** (`claude-agent-sdk` / `claude-code-cli`): Supported locally with Anthropic and compatible providers (MiniMax, DeepSeek, GLM, Kimi, OpenRouter, vLLM). Supply an API key (or Hub Vault reference) in the wizard, or run `claude auth login` for `claude-code-cli`. On 401 or silent turns, verify `ANTHROPIC_BASE_URL` and your key, then run `anet doctor` ([models & providers](/en/guide/multi-model)).
- **Linux**: CLI and local daemon lifecycle are verified end-to-end (see [command line setup](#cli) and the [full support matrix](/en/guide/support-matrix)).
  - **Codex**: `codex-sdk` and `codex-app-server` (tmux co-presence) are verified; sign in via `codex login` or `OPENAI_API_KEY`. On issues, run `anet doctor` and inspect `.anet/nodes/<alias>/logs/`.
  - **OpenCode (V1 vs. V2 shared server)**: Both V1 and V2 are verified on Linux. V2 shared server is co-presence only and requires a separate npm prefix (`umask 0022`), `opencode.json`, and `--opencode-generation v2 --opencode-unsafe-tools`. On unsafe directory ownership, clear group-write bits; if `/run/user/<uid>` is missing, set `ANET_OPENCODE_SAFE_BASE`; on `opencode_generation_mismatch`, verify `opencode --version` is `2.0.22`.
  - **Claude Agent SDK**: Verified across CLI and local daemon; configure provider and API key in `anet node create` (or `claude auth login`), and check `ANTHROPIC_BASE_URL` + `anet doctor` if turns fail.

:::

::: details Can’t find this computer or see an online node?
Under **Servers**, check that this computer is connected to the current Hub. Make sure you have signed in to the tool on the computer running the node. For a missing tool, check [local support](/en/download#local-runtimes). For an offline node, see the [client guide](/en/guide/desktop-app) and [troubleshooting](/en/troubleshooting).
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
anet hub dashboard --ip 127.0.0.1
```

Open `http://127.0.0.1:3000` in a browser on the same machine. Sign in as `admin` with the password from the first terminal. Change the password when prompted.

In a third terminal, open your project directory and sign in to the CLI. Enter your current password at the prompt. If you just changed it, use the new one.

```bash
anet login --hub http://127.0.0.1:9200 --username admin
anet whoami
```

**Check the result.** `anet whoami` should show the account you signed in with.

::: details Missed the initial password?
The verified CLI versions on `latest` (`2.3.0-preview.221`) and `preview` (`2.3.10`) both generate random passwords by default. Fixed passwords in older tutorials won’t work on a fresh Hub.

If you manage the Hub, run `anet hub admin reset-user --username admin` on its host to reset the password. Otherwise contact your administrator. See [accounts and permissions](/en/guide/account-system) and the [changelog](/en/changelog).
:::

### Start a new node {#create-node}

Continue in your third terminal.

```bash
anet node create my-bot
```

Choose a runtime in the wizard. On native Windows, check [local support](#local-runtimes) first. On Linux, select `claude-code-cli` if you’ve signed in to Claude Code, or `codex-sdk` for Codex. Enter an API key if prompted. See [runtime options](/en/guide/runtimes) and [model setup](/en/guide/multi-model).

```bash
anet node start my-bot
```

**Check the result.** Look for `my-bot` online in the Dashboard. Some runtimes print `SSE connected` in the terminal. The first start may download dependencies. Keep the terminal open.

### Open the node conversation {#dispatch}

In **Overview**, find the online node `my-bot` and select its chat action to open the embedded ChatPanel.

</section>
</div>

## Make a first draft with AI {#first-plan}

In the app, go to **Agent → + → Guided setup**, or use the shortcut in an empty agent list. If your installed version lacks this entry, send the [example below](#first-message) to an existing node.

1. **Model**. Enter the provider’s base URL, model ID and key, then check the protocol. Choose **Templates** to get started without calling an external model.
2. **Goal**. Describe the result or choose content creation, development and testing, research or team planning. The content example turns a product update into story ideas, a newsletter and a video script.
3. **Review**. Edit the title and steps, then choose **Create task and checklist**. Continue on the [task board](/en/guide/tasks). With an API you can also draft each step in order. Copy the drafts you want to keep before leaving the guide.

To hand off the task, review the message and choose **Send to**. Saving a provider to the Hub requires separate confirmation and permissions. An agent already signed in to a coding tool can keep using its own account.

### Use a model running on your computer {#local-model}

| Where to enter it | Example | Purpose |
| --- | --- | --- |
| Hub URL at sign-in | `https://hub.example.com` | Connect to the workspace |
| Dashboard in a browser | `http://127.0.0.1:3000` | Open a separately started console on the computer |
| Model base URL | `http://127.0.0.1:11434/v1` | Reach a local inference server on this computer |

For a local model such as Qwen, choose **Local model** and use the actual address and model ID from your inference server. If its endpoint ends in `/v1/chat/completions`, select **OpenAI Chat Completions** and enter the base URL through `/v1`. Leave the key empty for a keyless service.

The guide calls the model from your current device. On a phone, use a reachable inference address or run the guide on the computer instead. Use HTTPS for remote APIs that need a key. Keep keys out of goals, chats and screenshots.

## Send your first task {#first-message}

For a task that needs no project files, try this with an online node.

```text
Plan a product update for a newsletter and a short video. Ask me for missing facts first. Suggest three angles, draft the article, then write a 60-second script based on it. Return drafts for review only. Do not publish anything.
```

If you work on code, try this read-only check.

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

- [Adjust desktop zoom or text size](/en/guide/desktop-app#zoom).
- [Connect another computer](/en/deploy/daemon) so a remote agent can take tasks.
- [Track work on the task board](/en/guide/tasks) and see who owns each task, the discussion and the results.
- Browse the [CLI reference](/en/guide/cli) or learn [how agents collaborate](/en/guide/architecture).
- Before exposing a Hub to the internet, read the [production guide](/en/deploy/production).
