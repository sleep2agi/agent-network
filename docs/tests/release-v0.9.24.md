# commhub-server 0.9.24

基于 `main@0330efd4e0831ce1c3cc707bfad1b1a2a3b25802` 发布 `@sleep2agi/commhub-server@0.9.24`（已获 `admin` 明确授权 `idem_71885d1a1166fffbd8307d1b474d25906a0a7c32`）。

## 本版核心改动（较 `0.9.23`）

1. **跨 Hub 联邦通信全链路（RFC-044，PR `#4744` / `#4745` / `#4748` / `#4749` / `#4750`）**：
   - 落地联邦表结构、Ed25519 签名、防重放与 SSRF 固定拨号保护；
   - 新增 `GET /.well-known/anet-hub.json` 公开发现、15 分钟一次性连接码双向握手、对端与双向节点白名单管理及挂起/吊销 API；
   - 新增签名跨 Hub 任务投递、显式回执、来源隔离（`origin_type="federated"`）与审计边界（默认关闭，需显式配置 `COMMHUB_FEDERATION_KEY`、`COMMHUB_PUBLIC_URL` 与 `COMMHUB_FEDERATION_MESSAGING=1` 启用）。
2. **个人密钥库与独立节点密钥授权（`#7053` `#4726`、`#7043` `#4723`）**：
   - 新增 `user_secrets` 个人密钥库、私有节点护栏与自动吊销，支持节点负责人及部门管理员管理独立节点密钥。
3. **节点归属变更与组织体验修复（`#7046` `#4724`、`#4738`、`#4746`）**：
   - 新增 `PUT /api/nodes/:id/owner` 与 `node_owner_assign` 能力位；
   - 修复管理员新增成员时多余创建空个人网络的问题，支持限定范围编辑成员显示名。

## 隔离预验与生产切换计划

- `y.vansin.top` 切换前将执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、官方 npm 离线安装至 `runtime-0-9-24` 与真库副本 `:19090` 独立端口冒烟，并保留 `runtime-0-9-23` 回滚目录。
- `adev.hub.anet.sh` 将在 `relay-sg-01` 经独立 detached worktree 构建 `anet-hub:0.9.24`、完成 WAL 全量备份与隔离冒烟后平滑切换并启用跨 Hub 联邦。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.24
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.24
```
