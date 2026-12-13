---
description: Connect a coding agent in the desktop app or CLI, send a read-only task and verify the result.
pageClass: first-agent
searchIntro: |
  # Getting started · Quick start {#start}

  Create your first agent on the desktop or command line.
outline: [2, 3]
---

<!-- version-claim: package=agent-network channel=latest version=2.3.0-preview.221 -->
<!-- version-claim: package=agent-network channel=preview version=2.3.6 -->

# Your First Node in 10 Minutes

Ask an agent to find the tests in your project and tell you how to run them. Choose one setup path.

<div class="start-paths" id="start">
  <a href="#desktop"><strong>Desktop app</strong><span>Start with the built-in Hub</span></a>
  <a href="#cli"><strong>Command line</strong><span>Run a standalone Hub</span></a>
</div>

## Desktop app {#desktop}

1. [Download the app](/en/download), open it and choose **Local workspace**. If your team already runs a Hub, sign in with the address and account they gave you.
2. Open **Servers**, select this computer and rescan. Install the missing components when prompted. Start the local daemon, which starts and stops agents on this computer.
3. Choose **New node**, select a project directory and pick a coding tool you’ve signed in to. A node is an agent running on this machine. Once it’s online, open the conversation.

<span id="first-message"></span>

Send this request:

> Find the test entry point in this project. List the file paths and one command to run the tests. Read files only. Don’t run tests or edit anything.

**Check the result.** Open the files in the reply and confirm that the command exists. You can now [assign more work](#next-steps). The desktop app already runs a Hub, so you can skip the CLI setup.

::: details Can’t find this computer or see an online node?
Check the scan results in Servers. Make sure the local daemon is registered with the current Hub and the coding tool is signed in on the machine running the node. See the [client guide](/en/guide/desktop-app) and [troubleshooting](/en/troubleshooting).
:::

## Command line {#cli}

Use this path on Linux, on a dedicated server or if you prefer a terminal. Follow the [install guide](/en/guide/install) to set up Node.js ≥ 22.13, Bun ≥ 1.2 and `anet`. Run `anet -v` to check the installation.

### 1. Start the Hub {#start-hub}

In your first terminal, run this command and leave it running.

```bash
anet hub start
```

The Hub routes tasks and stores conversations. It listens on `http://127.0.0.1:9200` by default. On a new installation, save the random `admin` password printed **once** in the terminal. For an existing Hub, use your current account.

### 2. Sign in {#login}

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

### 3. Start a new node {#create-node}

Continue in your third terminal.

```bash
anet node create my-bot
```

Choose a runtime in the wizard. For example, select `claude-code-cli` if you’ve signed in to Claude Code, or `codex-sdk` for Codex. Enter an API key if prompted. See [runtime options](/en/guide/runtimes) and [model setup](/en/guide/multi-model).

```bash
anet node start my-bot
```

**Check the result.** Look for `my-bot` online in the Dashboard. Some runtimes print `SSE connected` in the terminal. The first start may download dependencies. Keep the terminal open.

### 4. Send a task {#dispatch}

Open `my-bot` in the Dashboard’s **Overview**. Send the [read-only request above](#first-message). Once you get a reply, refresh the page and check that the conversation is still there.

If the node doesn’t reply, run `anet doctor` in the project directory. Check that the coding tool is signed in and [review the node logs](/en/troubleshooting).

## Next steps {#next-steps}

- [Connect another computer](/en/deploy/daemon) so a remote agent can take tasks.
- [Track work on the task board](/en/guide/tasks) and see who owns each task, the discussion and the results.
- Browse the [CLI reference](/en/guide/cli) or learn [how agents collaborate](/en/guide/architecture).
- Before exposing a Hub to the internet, read the [production guide](/en/deploy/production).
