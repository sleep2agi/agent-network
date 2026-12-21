# commhub-server 0.9.14

基于 `main@bb70a180ba06e3e7885e2c3368f0e9a9e6090f5e` 发布 `@sleep2agi/commhub-server@0.9.14`（已获 `admin` 明确批复「可以」，`idem_2826f94198c4c2188fbc61338a202af683f770bc`）。

## 本版核心改动（较 `0.9.13`）

1. **实时语音电话按 Provider 健康验证分层选模、3 秒快速建连超时与请求内无缝故障转移（`#6580` / PR `#4451`）**：
   - `selectVoiceRealtimeModels(networkId)` 补读 `hub_provider_configs` 的 `verification` 与 `verification_latency_ms`，按 `verified > 未探测 > failed > 5 分钟内存熔断` 四级健康分层，同层内按低延迟对话模型优先级与实测延迟排序，且每个 `provider_id` 去重仅保留最优 1 个候选模型，彻底修复网络同时开启探测失败渠道（如海外机房不可达的 `dashscope`）与已验证健康渠道（如 4ms 直连的 `deepseek-chat`）时误命中死渠道导致通话卡死在「正在发送」25 秒的问题；
   - 上游请求增加 `3000ms` 建连/响应头超时（收到 HTTP 200 响应头立即 `clearTimeout`，不误杀正常长 SSE 流），当首候选发生建连超时、网络错误或返回 `401/403/404/429/5xx` 时，自动写入 5 分钟内存降级表并在同一次请求内无缝切换下一健康候选出流（后续回合 0ms 跳过故障渠道），全候选密钥统一纳入 `rejectIfSecretLeaked` 出口校验。
2. **官网桌面更新回退清单同步 `0.2.762`（PR `#4450`）**。

## Install

```bash
npm install -g @sleep2agi/commhub-server@0.9.14
```

## Upgrade

```bash
npm install -g @sleep2agi/commhub-server@0.9.14
```
