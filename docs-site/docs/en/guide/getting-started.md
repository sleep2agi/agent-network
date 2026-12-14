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
  <a href="#desktop"><strong>Desktop app</strong><span>Built-in Hub</span></a>
  <a href="#cli"><strong>Command line</strong><span>Standalone Hub</span></a>
</nav>

<section data-setup="ai-driver" aria-labelledby="ai-driver">

## AI Driver {#ai-driver}

### Deploy the Hub {#deploy-hub}

Already have a Hub? [Skip to the node](#connect-node). Otherwise give this task to an agent with access to your cloud server.

<<< @/guide/ai-driver/hub-en.txt{text}

### Create a node {#connect-node}

Open the project on the computer or server that will run the node. Give your agent the Hub URL from the first step and this task.

<<< @/guide/ai-driver/node-en.txt{text}

### Send a task from your phone {#connect-client}

[Download the app](/en/download), sign in to the same Hub and select the online node. Send the [sample message](#first-message) below. You can continue the conversation on desktop.

</section>

<section data-setup="desktop" aria-labelledby="desktop">

## Desktop app {#desktop}

### Open a local workspace {#local-workspace}

[Download the app](/en/download) and choose **Local workspace**. If your team already runs a Hub, sign in with the address and account they gave you.

### Connect this computer {#connect-machine}

Open **Servers**, select this computer and rescan. Install any missing components, then start the local daemon. It starts and stops agents on this computer.

### Create your first node {#new-node}

Choose **New node**, select a project directory and pick a coding tool you’ve signed in to. When the node comes online, open the conversation.

::: details Can’t find this computer or see an online node?
Check the scan results in Servers. Make sure the local daemon is registered with the current Hub and the coding tool is signed in on the machine running the node. See the [client guide](/en/guide/desktop-app) and [troubleshooting](/en/troubleshooting).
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
