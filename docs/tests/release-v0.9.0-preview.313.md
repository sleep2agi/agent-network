# commhub-server 0.9.0-preview.313

Since `.312`

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.313
```

## Upgrade

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.313
```

## What changed

```text
#3969（克隆能力与 Antigravity 别名补齐）：
  · clone_node 支持 copy_skills / copy_rules 策略透传，并将 Antigravity (agy) 相关运行时别名统一归一为 antigravity-acp，
    同时声明新会话契约。
#3970（项目目标与方向文档）：
  · 新增项目 goal 与 Markdown 文档字段及 REST / MCP（projects_list）读取支持，任务详情投影返回所属项目 project_goal。
#3973（生命周期可观测性修复）：
  · server/src/node-lifecycle-read.ts 白名单放行参数化安全码 adopt_env_not_reproducible:KEY,…
    （严格正则仅允许大写环境变量键名逗号列表、上限 1000 字符，严防路径或值泄漏），
    让 /api/nodes 与 /api/node-lifecycle-requests 直接展示阻塞接管的环境变量键名，不再退化为通用 lifecycle_error。
只发 server；agent-node / CLI 另行发布（2.5.0-preview.240 / 2.3.0-preview.277）。
```

## Verified

```text
COMMHUB_MCP_SERVER_POOL=1 隔离回归 69/69（7 文件：clone-node 21/21、clone-node-adopted-db 5/5、
project-docs-http 1/1、node-lifecycle-read-http 14/14、lifecycle-error-domain 6/6、
node-daemon-bindings 9/9、mcp-server-pool-http 13/13）；
COMMHUB_MCP_SERVER_POOL=0 隔离回归 56/56（前 6 文件全过）；bun build --no-bundle --target=bun server/src/index.ts 通过；
#3969、#3970、#3973 均已 CI 全绿合入 main。
```
