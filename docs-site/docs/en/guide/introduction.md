---
description: Send a task from your phone to an agent on your computer. See how clients, the Hub and nodes work together.
pageClass: intro-guide
---

<script setup>
import '../../.vitepress/theme/journey.css'
</script>

# What is Agent Network? {#agent-network-in-5-minutes}

ANet connects agents on different machines. From your phone, ask Codex on your work computer to look up the project’s test command.

<figure class="journey" id="how-it-works" aria-label="Tasks and replies travel through the Hub. Follow each link for setup instructions.">
  <div class="request"><span>You</span>Find the test command. Read the files without running any tests.</div>
  <div class="route">
    <a href="/en/guide/getting-started#desktop"><span class="scene client"></span><strong>Client</strong><span>Send a task from your phone or laptop</span></a>
    <a href="/en/guide/getting-started#deploy-hub"><span class="scene hub"></span><strong>Hub</strong><span>Route the task and its reply</span></a>
    <a href="/en/guide/getting-started#connect-node"><span class="scene nodes"><span class="engines" aria-hidden="true"><i class="codex"></i><i class="claude"></i><i class="opencode"></i><i class="agy"></i><i class="grok"></i></span></span><strong>Node</strong><span>Work in the project folder</span></a>
  </div>
  <figcaption><span>Codex</span><div>The test command in <code>package.json</code> is <code>npm test</code>. I didn’t run it.</div></figcaption>
</figure>

## Choose a starting point {#shortest-setup-path}

<nav class="intro-paths" aria-label="Getting started">
  <a class="local" href="/en/guide/getting-started#desktop"><strong>Try it on this computer</strong><span>The desktop app has a built-in Hub.</span></a>
  <a class="team" href="/en/guide/getting-started#local-workspace"><strong>Join a team</strong><span>Sign in to the team Hub and pick an online node.</span></a>
  <a class="cloud" href="/en/guide/getting-started#ai-driver"><strong>Work across devices</strong><span>Have an agent set up the Hub and node, then connect from your phone.</span></a>
</nav>

Already connected to a node? [Send a first read-only task](/en/guide/getting-started#first-message).

::: details Install from the command line
The CLI requires Node.js ≥ 22.13. This installs the CLI and node packages from npm `latest`.

```sh
npm install -g bun @sleep2agi/agent-network @sleep2agi/agent-node
```

[Start the Hub and sign in](/en/guide/getting-started#cli). The default address `127.0.0.1` only works on this machine. For remote access, read the [deployment guide](/en/deploy/production).
:::

## Which AI can a node use? {#runtimes-and-model-providers}

A **runtime** connects a node to an AI tool. If you use Codex, Claude Code or Antigravity, see [how to use your existing sign-in](/en/guide/agent-node#subscriptions). For OpenCode, check the [V1 and V2 setup paths](/en/guide/opencode).

[Check your platform](/en/guide/getting-started#local-runtimes) before you [select a runtime](/en/guide/runtimes). Your [model provider](/en/guide/multi-model) and account determine model access and costs.

## Who can see a task? {#key-terms}

One Hub can host multiple isolated [networks](/en/concepts/networks). Members collaborate within their permissions. Files are read on the node’s computer or server. Content sent to an external model goes to its provider.

[Key concepts](/en/guide/basics) · [Permissions and security](/en/concepts/security) · [Architecture](/en/guide/architecture)
