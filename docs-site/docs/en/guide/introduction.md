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

<nav class="intro-start" aria-label="Getting started">
  <div class="intro-paths">
    <a class="local" href="/en/guide/getting-started#desktop"><strong>Try it locally</strong><span>Use the built-in desktop Hub.</span></a>
    <a class="team" href="/en/guide/getting-started#local-workspace"><strong>Join a team</strong><span>Sign in with your team’s Hub URL.</span></a>
    <a class="cloud" href="/en/guide/getting-started#ai-driver"><strong>Work from your phone</strong><span>Ask an agent to set up the Hub and node.</span></a>
  </div>
  <div class="intro-actions">
    <a class="first-task" href="/en/guide/getting-started#first-message"><span>Already connected?</span><strong>Send your first task</strong></a>
    <a class="cli" href="/en/guide/install#prerequisites">Install CLI</a>
  </div>
</nav>

## Which AI can a node use? {#runtimes-and-model-providers}

A **runtime** connects a node to an AI tool. If you use Codex, Claude Code or Antigravity, see [how to use your existing sign-in](/en/guide/agent-node#subscriptions). For OpenCode, check the [V1 and V2 setup paths](/en/guide/opencode).

[Check your platform](/en/guide/getting-started#local-runtimes) before you [select a runtime](/en/guide/runtimes). Your [model provider](/en/guide/multi-model) and account determine model access and costs.

## Who can see a task? {#key-terms}

One Hub can host multiple isolated [networks](/en/concepts/networks). Members collaborate within their permissions. Files are read on the node’s computer or server. Content sent to an external model goes to its provider.

[Key concepts](/en/guide/basics) · [Permissions and security](/en/concepts/security) · [Architecture](/en/guide/architecture)
