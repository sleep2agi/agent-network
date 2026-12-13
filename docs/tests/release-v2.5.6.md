# agent-node 2.5.6

基于 `main` 发布功能与修复升级版 `@sleep2agi/agent-node@2.5.6`（已获 `admin` 明确批复「可以」，`idem_8f1415a9cb47bffbc7814903753b98ce69033fdf`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.6"`。

## 本版核心改动（较 `2.5.5`）

1. **Grok 周/月周期额度真采集与实时上报（PR `#4237` / `#4238` / `#6182`）**：
   - `grok-usage-quota.ts` 完整解析现网 `result.config`、`USAGE_PERIOD_TYPE_WEEKLY` / `MONTHLY`、`creditUsagePercent` 与 `billingPeriodEnd`；
   - `agent-node` 启动、Device Code 登录完成及每轮任务结束后自动通过 `_x.ai/billing` 探针采集并上报 `grok_quota`（30s 节流保护、异常优雅降级 `null`）。
2. **OpenCode V2 共享服务下按节点授权部署命令使用保险库密钥（PR `#4244` / `#4247` / `#6188` PR 1 & PR 3）**：
   - 新增纯安全内核 `deploy-broker-scrub`（多编码精确脱敏）、`deploy-broker-vercel`（固定 Schema、禁 `--token`/`--debug`/`--env`、洁净子进程 `env`、工作区外可信二进制校验）与 `v2-tool-identity-probe`（SSE `session.tool.progress` + `/api/session/:id/message` 双源交叉核验、`callID`/`call_nonce` 单次防重放）；
   - `shared-v2-deploy-broker` 接线、节点哈希键隔离、四项运行态自检 `verify-ack` 诚实上报及 T1–T8 双节点模拟密钥全自动端到端集成测试（完整保留 `#5867` 通用环境拒绝防线）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.6
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.6
```
