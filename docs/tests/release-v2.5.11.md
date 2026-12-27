# agent-node 2.5.11

基于 `main@bb83b68ce9c132decab43cf6d45cb19bd3b4e549` 发布 `@sleep2agi/agent-node@2.5.11`（已独立核验 `admin` 明确授权 `idem_9fd7c02120b752b6c6ae54d263a8097fde68cb5e` 承接 `idem_c72458853e5ea74a3b929196c41128e03aed8e3f`，关联 `#6870`、`#6848`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.11"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.10"`，待 `2.5.11` 发布并可拉取后再串行提交配对 CLI `2.3.11`）。

## 本版核心改动（较 `2.5.10`）

1. **Codex 并行自动分配独立图片任务并保留主会话续聊（`#6870`，PR `#4615`）**：
   - 仅对已启用并行且工作区就绪的 `codex` / `codex-app-server` 上报 `image_workers` 能力；
   - 仅放行认证 Dashboard、完整解析、`node_id` 与计数匹配的纯 PNG/JPEG/WebP 批次进入空闲副会话；`/main`、引用回复、混合或失败附件、旧客户端或不可信路径安全回退主会话；图片仅随当次投递传入，不入白板/状态/质检，原生图片回合不转纯文字插话。
2. **OpenCode V2 历史读失败防误判与 `left_queue_unrun` 晚到回复有界兜底（`#6848` / `#3806`，PR `#4609`）**：
   - 避免短暂历史读取失败被误判为未执行，补齐 `left_queue_unrun` 终检与有界晚到回复恢复链路。

## 验证摘要

- PR `#4615` 远端 CI `43 active success / 0 fail`，`#4618` 复跑 `agent-node unit` `4771 pass / 0 fail`，`agent-node-typecheck` 棘轮新增 `0`；`#6870` 隔离 8 槽满载测试（7 副会话并发接图，两轮 22 次投递全数回复）全部通过。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.11
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.11
```
