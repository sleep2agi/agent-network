# commhub-server 0.9.0-preview.314

Since `.313`

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.314
```

## Upgrade

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.314
```

## What changed

```text
#3981（孤儿 pending 外部上传索引自动清理）：
  · 新增 server/src/pending-upload-sweeper.ts 并在 server/src/server.ts 接入每小时异步分片清扫
    （默认 COMMHUB_PENDING_UPLOAD_GC_HOURS=24，<=0 可关停，启动 60s 后首扫，每 200 条让出事件循环，
    防重入且 unref / shutdown 清理）。
  · 严格 fail-closed：仅删除同时满足 status="pending"、含 storage 元信息、且 uploaded_at 超期的普通
    <file_id>.json 文件；绝不触碰 ready 索引、本地直传文件、.tmp、软链或损坏 JSON。
#3975 / #3977 / #3979（ANet Hub 密钥授权与分发 Phase 1–3）：
  · Phase 1 (#3975)：支持 vault 单向密钥分发（daemon、REST 及 create_node env_refs）与别名映射。
  · Phase 2 (#3977)：声明式授权、离线补发、一键轮换、秒级吊销与无明文审计。
  · Phase 3 (#3979)：高敏纯内存态 memory_only 与 X25519 端到端信封加密，线路全程不落明文。
只发 server；agent-node / CLI 已发布为 2.5.0-preview.240 / 2.3.0-preview.277。
```

## Verified

```text
COMMHUB_MCP_SERVER_POOL=1 隔离回归 91/91（8 文件：pending-upload-sweeper、uploads、uploads-http、
anet-hub-secret-distribution、node-secret-rest-http、secret-grants、secret-phase3、
mcp-server-pool-http，512 expect() 全过）；
bun build --no-bundle --target=bun server/src/index.ts 通过；
#3975、#3977、#3979、#3981 均已 CI 全绿合入 main。
```
