# commhub-server 0.9.23

基于 `main@0ac7dc1b8843466b92d732a9988edfba42e29810` 发布 `@sleep2agi/commhub-server@0.9.23`（已获 `admin` 明确授权 `idem_f0e9c1d1f994a5e8d31562823f1f78f289df2eae`）。

## 本版核心改动（较 `0.9.22`）

1. **Hub 全量逻辑数据导出与原子导入 API（`#7003`，PR `#4698`）**：
   - 新增 `POST /api/hub/export` 与 `POST /api/hub/import`（`anet-hub-bundle.v1`、`.anet-hub.json.gz`、50 MiB 流式解压炸弹防护、`timingSafeEqual` SHA-256 校验、零 `password_hash` / `ntok_` / 密钥明文导出、支持 `dry_run` 预演与单事务原子导入及 `secret_keys_to_refill` 提示）；
   - 配套 `platform.anet.sh` 控制台与开源客户端「数据导出与迁移」全链闭环。
2. **Pi Coding Agent（`pi-cli`）服务端运行时支持（PR `#4703`）**：
   - `server/src/create-node-validate.ts`、`runtime-label.ts`、`clone-node.ts` 补齐 `pi-cli`（别名 `pi` / `pi-coding-agent`）校验、标签归一化与克隆会话契约。

## 隔离预验与生产切换计划

- `#4698`（9/9 套件 162 断言，26/26 CI 全绿）与 `#4703`（24/24 实跑 CI 全绿）均已通过全量回归。
- 生产 Hub `y.vansin.top` 切换前将执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、官方 npm 离线安装至 `runtime-0-9-23` 与真库副本 `:19090` 独立端口冒烟，并保留 `runtime-0-9-22` 回滚目录。
- 云平台 `52.76.252.104` 将同步构建 `anet-hub:0.9.23` 镜像入版本池供 `admin.anet.sh` 灰度/升级。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.23
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.23
```
