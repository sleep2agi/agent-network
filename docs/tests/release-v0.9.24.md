# commhub-server 0.9.24

基于 `main@0330efd4e0831ce1c3cc707bfad1b1a2a3b25802` 发布 `@sleep2agi/commhub-server@0.9.24`（已获 `admin` 明确授权 `idem_a0d282134be35e695d5169a0b792323220dc019f`）。

## 本版核心改动（较 `0.9.23`）

1. **跨 Hub 节点安全联邦通信完整落地（RFC-044，`#34`，PR `#4744` / `#4745` / `#4748` / `#4749` / `#4750`）**：
   - 双边 15 分钟一次性连接码握手与 `/.well-known/anet-hub.json` 公钥发现、Ed25519 签验、±60s 原子防重放、固定解析 IP 防 SSRF/重定向；
   - 默认零暴露的入站 `exposed_aliases` / 出站 `allowed_senders` 白名单路由、`/api/federation/v1/{tasks,replies}` 签名投递与原始字节签名诚实 ACK、`alias@peer_name` 路由与防环；
   - MCP 池键 `enableJsonResponse` 防串用、前置 socket per-IP 限流与 `no-store`、随机 UUID 标签 Prompt Injection 边界包裹、`externalWork` 节点权限/Vault 隔离（104 个注册 MCP 工具全枚举默认拒绝回归）、fail-closed 脱敏 `audit_log`（零正文/零明文）、拒绝暴露委派子节点；
   - **默认关闭**（需显式配置 `COMMHUB_FEDERATION_KEY` + HTTPS `COMMHUB_PUBLIC_URL` + `COMMHUB_FEDERATION_MESSAGING=1` 启用）。
2. **网络成员昵称编辑与组织优化（`#21` PR `#4746`、`#12` PR `#4738`）**：
   - 支持网络 `owner`/`admin` 与本人编辑网络作用域人类成员昵称（`PUT /api/networks/:id/members/:uid`、`PUT/GET /api/auth/me`），与客户端 `v0.2.842` 精确配对；
   - 管理员新增/拉入成员时不再自动创建多余个人空网络。
3. **个人密钥库与节点归属能力（`#7053` PR `#4726`、`#7046` PR `#4724`、`#7043` PR `#4723`）**：
   - 新增 `user_secrets` 个人密钥库、私有节点授权与自动吊销护栏；
   - 支持 `PUT /api/nodes/:id/owner`（`node_owner_assign`）及节点主人/部门编辑管理员管独立节点密钥。

## 隔离预验与生产切换计划

- `#4723`/`#4724`/`#4726`/`#4738`/`#4744`/`#4745`/`#4746`/`#4748`/`#4749`/`#4750` 均已通过全量 CI 门禁及 `安全猫` 连续五轮只读红队安全复核（0 个 P0/P1）。
- 发布至 npm `preview` 后，生产/研发 Hub 升级统一交由 `云运维鸽` 执行 WAL 全量备份（`quick_check: ok`、`0600`）、离线构建与独立临时端口 smoke test，并保留旧版本回滚镜像/目录。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.24
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.24
```
