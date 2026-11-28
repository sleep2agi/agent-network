# commhub-server 0.9.0-preview.312

Since `.311`

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.312
```

## Upgrade

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.312
```

## What changed

```text
#3953（性能，McpServer 复用池命中率优化）：复用池键去掉 clientIP，避免同身份换 IP（Web App 用户 / NAT 后节点）反复新建实例导致 LRU 驱逐。
  · 工具内唯一使用 clientIP 的 report_status 兜底改为按请求设置（request-memo setRequestClientIP），
    池每次只把实例借给单个请求，值不会跨请求残留。
  · 生产开启 COMMHUB_MCP_SERVER_POOL=1 时建议将 COMMHUB_MCP_SERVER_POOL_MAX 调至 512。
#3963（克隆能力增强，覆盖并替代 #3831）：
  · 空 agy 节点克隆：RUNTIME_LABEL_ALIASES 将节点自报的 "antigravity-sdk" 归一为 "antigravity-acp"
    （同时保留 opencode-sdk / opencode → opencode-cli），不再误拒为 runtime_invalid。
  · clone_node 新增可选参数 copy_secrets：仅网络 owner/admin 允许 copy_secrets=true（默认 true）；
    非管理员（含部门负责人）显式请求 copy_secrets=true 返回 secret_admin_required，缺省为 false；
    未传 copy_secrets 时回执严格保持原有 8 字段向后兼容。Hub 侧不接触、不传递任何密钥明文，
    仅将策略位写入 clone_json 由 Daemon 本机 0600 原子复制（配套 agent-node 2.5.0-preview.239+）。
只发 server；agent-node / CLI 已另行发布（2.5.0-preview.239 / 2.3.0-preview.276）。
```

## Verified

```text
COMMHUB_MCP_SERVER_POOL=1 回归 62/62（7 文件：mcp-server-pool-http 13/13、mcp-pool-identity-freshness 2/2、
request-memo 4/4、clone-node 20/20、clone-node-adopted-db 5/5、mcp-context-cost-http 5/5、tool-audience-http 13/13）；
COMMHUB_MCP_SERVER_POOL=0 回归 49/49（6 文件：request-memo、mcp-pool-identity-freshness、clone-node、clone-node-adopted-db、mcp-context-cost-http、tool-audience-http）；bun build src/index.ts 通过；
#3953 与 #3963 均已 CI 全绿合入 main。
```
