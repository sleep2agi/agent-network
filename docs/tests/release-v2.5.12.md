# agent-node 2.5.12

基于 `main@6681fb30a8d8c763953b58fb949942f9b1ab84c3` 发布 `@sleep2agi/agent-node@2.5.12`（已获 `admin` 明确授权 `idem_dec062441f30ad54f80a493188c3ca85e1df73c0`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.12"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.11"`，待 `2.5.12` 发布并可拉取后再串行提交配对 CLI `2.3.12`）。

## 本版核心改动（较 `2.5.11`）

1. **Codex app-server 消除超时假空闲、恢复续跑活动可见并解锁显式打断（`#6948`，PR `#4677`）**；
2. **收件箱与并行会话稳定性加固（PR `#4625` / `#4626` / `#4627` / `#4628` / `#4629` / `#4638`）**：
   - 独立文档与图文混发支持空闲副会话接手（`#6876`）；
   - Codex 排队超时区分未开工与已提交待核实并追踪回执（`#6877`）；
   - 父任务回复/撤回权限保护与绑定投递 ACK 精确归属（`#6880`）；
   - 中断的附件下载自动重鉴权并重试一次。

## 验证摘要

- `通信鸽2号` 已完成离线预验：`agent-node` 全量单测 `554/554` PASS。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.12
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.12
```
