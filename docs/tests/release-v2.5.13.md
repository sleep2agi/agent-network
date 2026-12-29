# agent-node 2.5.13

基于 `main@a023b870f30476e790b4f341bc1a1b2f4882e980` 发布 `@sleep2agi/agent-node@2.5.13`（已获 `admin` 明确授权 `idem_f0e9c1d1f994a5e8d31562823f1f78f289df2eae`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.13"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.12"`，待 `2.5.13` 发布上架 npm 后再串行提交配对 CLI `2.3.13`）。

## 本版核心改动（较 `2.5.12`）

1. **敏感凭据文件上传硬拦截与防泄漏守卫（PR `#4696`）**：
   - 拦截 `opencode.json` / `config.json` / `config.toml` / `*.env` / `*.pem` / `*.key` / `*.db*` 及各类备份后缀自动附件上传，叠加 `O_NOFOLLOW` `<= 1 MiB` fail-closed 文本密钥特征嗅探。
2. **Pi Coding Agent（`pi-cli`）Runtime 适配层（PR `#4700` / `#4703`）**：
   - 新增独立 `pi-cli` 运行时（别名 `pi` / `pi-coding-agent`），基于 `@mariozechner/pi-coding-agent` 官方 `pi --mode json` 协议实现 strict LF JSONL 分帧、piped stdin 投递、`--session` 多轮续接、token 去重聚合、`AbortSignal` 中断与 stderr 脱敏，并补齐 `VALID_RUNTIMES` 跨包一致（`#1298`）。

## 验证摘要

- `#4696`（17/17 CI 全绿）、`#4700`（37/37 实跑 CI 全绿）、`#4703`（4,831 条 `agent-node` 单测与 24/24 实跑 CI 全绿）均已合入主干。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.13
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.13
```
