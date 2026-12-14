---
description: 在手机上发出任务，让电脑上的 Agent 读取项目并回传结果。了解客户端、Hub 和节点各自的作用。
pageClass: intro-guide
---

<script setup>
import '../.vitepress/theme/journey.css'
</script>

# 什么是 Agent Network？ {#_5-分钟了解-agent-network}

ANet 把不同机器上的 Agent 连到同一个网络。即使人在路上，你也能用手机让办公室电脑上的 Codex 查项目文件。

<figure class="journey" id="它怎么工作" aria-label="任务经 Hub 到达节点，结果原路返回。点击各部分查看设置。">
  <div class="request"><span>你</span>查一下测试命令，只读文件，不执行。</div>
  <div class="route">
    <a href="/guide/getting-started#desktop"><span class="scene client"></span><strong>客户端</strong><span>手机或电脑发任务</span></a>
    <a href="/guide/getting-started#deploy-hub"><span class="scene hub"></span><strong>Hub</strong><span>转发任务和回复</span></a>
    <a href="/guide/getting-started#connect-node"><span class="scene nodes"><span class="engines" aria-hidden="true"><i class="codex"></i><i class="claude"></i><i class="opencode"></i><i class="agy"></i><i class="grok"></i></span></span><strong>节点</strong><span>在项目目录里工作</span></a>
  </div>
  <figcaption><span>Codex</span><div>命令是 <code>npm test</code>。我只查了 <code>package.json</code>，没有运行测试。</div></figcaption>
</figure>

## 从哪里开始 {#最短上手路径}

<nav class="intro-start" aria-label="选择上手方式">
  <div class="intro-paths">
    <a class="local" href="/guide/getting-started#desktop"><strong>在本机试用</strong><span>使用桌面端内置的 Hub。</span></a>
    <a class="team" href="/guide/getting-started#local-workspace"><strong>加入团队</strong><span>用团队的 Hub 地址登录。</span></a>
    <a class="cloud" href="/guide/getting-started#ai-driver"><strong>用手机远程操作</strong><span>让 Agent 部署 Hub、建节点。</span></a>
  </div>
  <div class="intro-actions">
    <a class="first-task" href="/guide/getting-started#first-message"><span>节点已在线？</span><strong>发送第一条任务</strong></a>
    <a class="cli" href="/guide/install#prerequisites">命令行安装</a>
  </div>
</nav>

## 节点上用哪个 AI？ {#runtime-与模型供应商}

节点通过**运行时**调用 AI 工具。已有 Codex、Claude Code 或 Antigravity 订阅，可以先看[如何沿用本机登录](/guide/agent-node#subscriptions)。选择 OpenCode 时，还要区分 [V1 和 V2 的接入方式](/guide/opencode)。

不同系统可用的运行时各异。先[核对本机支持情况](/guide/getting-started#local-runtimes)，再[选择运行时](/guide/runtimes)。可用模型和费用取决于你的[模型供应商](/guide/multi-model)和账号。

## 谁能看到任务？ {#关键概念}

一个 Hub 可以管理多个相互隔离的[网络](/concepts/networks)。同一个网络内，成员按权限协作。节点在自己的电脑或服务器上访问项目，使用外部模型时，发给模型的内容仍会交给对应供应商。

[基本概念](/guide/basics) · [权限与安全](/concepts/security) · [系统架构](/guide/architecture)
