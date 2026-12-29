# commhub-server 0.9.22

基于 `main@bee13b9d599a35185056020e67cee46effa51c17` 发布 `@sleep2agi/commhub-server@0.9.22`（已获 `admin` 明确授权 `idem_dec062441f30ad54f80a493188c3ca85e1df73c0`）。

## 本版核心改动（较 `0.9.21`）

1. **ModelScope 私有仓大文件流式代传中转与 Hub 托管默认 env（`#6970`，PR `#4686`）**：
   - 新增单次中转票据存储与 Hub 服务端流式代传至 ModelScope 私有仓库（支持 100–500 MiB 大文件、零 Hub 落盘、零明文 Token 下发客户端、严格私有仓校验与 SSRF 护栏），支持 `COMMHUB_STORAGE_MODELSCOPE_REPO_ID` / `COMMHUB_STORAGE_MODELSCOPE_TOKEN` 托管默认配置。
2. **ANet Plan 订阅与多协议推理网关（`#6912` / `#6917` / `#6922` / `#6924`，PR `#4660` / `#4663` / `#4665` / `#4667`）**：
   - 双栈 `plan_*` 账本与原子扣费、虚拟令牌与兑换码、三协议推理网关 `/api/plan/v1/*`（SSE 计费与 HTTP 402）及 Global Provider 一键桥接。
3. **小白零部署 Track 1 / Track 2 与 OAuth/短信认证（`#6928`–`#6952`，PR `#4668`–`#4682`）**：
   - 本地 Hub 内置 `*.h.anet.sh` 反向隧道与 120s 二维码配对、`cloud.anet.sh` 多租户 5 维配额与冻结门禁、Google OAuth 2.0 PKCE 与手机短信 OTP 认证路由（默认关闭，开源零影响）。
4. **总控指令与任务树全链路接口（`#6911`–`#6919`，PR `#4659` / `#4661` / `#4662` / `#4664` / `#4685`）**：
   - 任务树查询、全树撤回、发起人子任务操作与 `POST /api/command` 总控高危确认门禁。

## 隔离预验记录

- `通信鸽2号` 已基于 `main@aa28b10c` 完成离线全量预验：17 套新增服务端套件 `117/117` 全绿、临时端口独立 Hub 122 张表迁移与核心 API 冒烟 PASS。
- 生产切换前将继续执行 WAL 全量备份（`VACUUM INTO` + `quick_check: ok`）、官方 npm 离线安装至 `runtime-0-9-22` 与真库副本 `:19090` 独立端口冒烟，并保留 `runtime-0-9-21` 回滚目录。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.22
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.22
```
