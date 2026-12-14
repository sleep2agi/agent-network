# Dashboard {#dashboard}

用浏览器查看哪些节点在线，给其中一台发任务，或者核对某个任务的结果。已经在用桌面或手机客户端时，可以直接在客户端做这些事。

## 打开控制台 {#当前-dashboard}

<span id="访问方式"></span><span id="本地-dashboard"></span>

1. 确认已经连接到要管理的 Hub。还没有 Hub 时，先按[上手指南](/guide/getting-started)启动一个。
2. 在能访问 Hub 的电脑上另开一个终端，运行 `anet hub dashboard --ip 127.0.0.1`。
3. 在该电脑上打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)，按页面提示登录。

Hub 和 Dashboard 分别运行。Hub 默认使用 `9200` 端口，浏览器控制台默认使用 `3000`。如果浏览器打不开，先查看启动输出和端口是否被占用，可以用 `anet hub dashboard --ip 127.0.0.1 --port 3001` 换一个端口。

## 和第一个节点对话 {#overview-总览}

<span id="chatpanel-对话面板"></span>

进入 **Overview**，找到一个在线节点，点击它的对话按钮。消息会在页面内的对话面板中打开，**不存在单独的 Chat 导航页**。发一句「请只回复已连接」，看到回信后再发正式任务。

找不到节点时，检查当前网络和节点所在的网络是否一致。节点离线时，请到运行节点的机器上[检查进程和登录](/guide/agent-node)。需要新建节点时，先看[服务器支持情况](/guide/support-matrix#verified-pairs)。

## 在哪儿做什么 {#页面一览}

<span id="tasks-任务管理"></span><span id="nodes-节点管理"></span><span id="messages-消息流"></span>

| 我想做什么 | 打开 | 看哪里 |
|---|---|---|
| 找一台能用的节点 | Nodes、Overview | 所属网络、在线状态、最近活动 |
| 查一次任务的结果 | Tasks | 找到目标任务，查看回复和失败原因 |
| 跟进团队的交付 | Requirements | 需求状态、负责人、评论 |
| 找部门和成员的 Agent | Organization | 部门、成员和名下节点 |
| 设定定时任务 | Schedules | 执行时间、目标节点和最近记录 |
| 找团队技能 | SkillHub | 技能说明与适用范围 |
| 管理运行环境 | Servers、Providers | 主机状态和模型服务配置 |

<span id="admin-管理面板"></span><span id="settings-设置"></span>

**Admin** 用于有权限的管理操作。**Settings** 提供账号和显示设置。需要改密码时，打开 **Settings → Change Password**。旧版看不到这个入口时，请参阅[账号说明](/guide/account-system)。要追踪历史消息，优先从原对话或任务详情进入。

::: details 桌面浏览器的完整侧栏顺序
Nodes / Overview / Schedules / SkillHub / Tasks / Requirements / Organization / Servers / Providers / Admin / Settings

以上对应 Dashboard `0.6.3-preview.60`。手机上的常用入口会收进底部导航或菜单。可用操作取决于当前账号权限。
:::

## 团队部署 {#独立部署}

Dashboard 需要连接已有 Hub。要提供共享入口时，按[生产部署说明](/deploy/production)为访问配置 HTTPS 和身份校验。不要给其他用户共享带管理员登录态的本机控制台。独立运行和构建方法见 [Dashboard 仓库](https://github.com/sleep2agi/agent-network-dashboard)。

## 页面状态没有更新 {#实时更新机制}

刷新页面后核对当前网络、目标节点和任务 ID。如果任务记录已经更新，页面仍显示旧状态，请检查浏览器到 Dashboard、Dashboard 到 Hub 的网络和事件连接。需要排查具体执行过程时，打开[节点日志](/guide/node-run-logs)。

## 版本与启动方式 {#preview-通道-下一个-stable-wip}

CLI 2.3.6 默认按 Dashboard 的 `preview` 标签启动。排查版本差异时，可用 `npm view @sleep2agi/agent-network-dashboard dist-tags` 查看发布通道。指定 `ANET_DASHBOARD_VERSION` 可固定需要的版本。只有明确设置 `ANET_DASHBOARD_LOCAL=1` 时，CLI 才会优先尝试已安装的本地程序。
