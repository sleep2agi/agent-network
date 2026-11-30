# commhub-server 0.9.0-preview.315

Since `.314`

## Install

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.315
```

## Upgrade

```bash
bun add -g @sleep2agi/commhub-server@0.9.0-preview.315
```

## What changed

```text
#3986（S3/OSS 预签名安全加固 + 远端孤儿 pending 对象自动清理）：
  · S3/OSS GET 预签名下载链接强制签入 RFC 5987 编码的 response-content-disposition=attachment，
    防止 HTML/SVG 等附件在浏览器内联渲染触发 XSS，并缩短下载预签名 TTL 至 300s。
  · 孤儿 pending 外部上传清扫器（#3981）补齐远端 S3/OSS 对象同步 DELETE，避免桶内残留孤儿对象。
#3989（#4823 修复思考深度切换后回读滞后）：
  · ack_config_update 收到 applied（apply_mode=hot）且 patch 含 modelVariant 时，立即将该档位
    写入节点 config_snapshot（default/null 归一为 null；rejected 不改值），消除 90–100s 内回读旧档位问题。
#3988（#5124 服务端回归测试）：
  · 补齐 OpenCode source directory 针对原生 V2 HTTP 的服务端校验测试。
只发 server；agent-node / CLI 已发布为 2.5.0-preview.242 / 2.3.0-preview.279。
```

## Verified

```text
COMMHUB_MCP_SERVER_POOL=1 隔离回归 140/140（7 文件：storage-relay、pending-upload-sweeper、
uploads、uploads-http、anet-variant-real-daemon-http、build-commit-report-http、config-apply-sec1，
1080 expect() 全过）；
bun build --no-bundle --target=bun server/src/index.ts 通过；
#3986、#3988、#3989 均已 CI 全绿合入 main。
```
