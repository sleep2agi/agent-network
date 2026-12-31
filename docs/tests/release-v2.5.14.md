# agent-node 2.5.14

基于 `main@054009bfe7c05b43a79b52795550c41ead9aa6e5` 发布 `@sleep2agi/agent-node@2.5.14`（已获 `admin` 明确授权 `idem_5454ac73c91a11fd8c1cab6a8117a30f3dcafc54`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.14"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.13"`，待 `2.5.14` 发布上架 npm 后再串行提交配对 CLI `2.3.14`）。

## 本版核心改动（较 `2.5.13`）

1. **修复 `codexHome` 为 `null` 时切换思考程度抛 `TypeError` 被拒（`#7027`，PR `#4715`）**：
   - `syncReasoningEffortToCodexHome` 增加 `codexHome` 判空保护，无专属 `codexHome` 时安全跳过 `<codexHome>/config.toml` 同步，避免 `path.join(null, "config.toml")` 崩溃并回执 `rejected`，确保 `fileConfig`、`config_revision` 正常更新且不污染宿主机共享 `~/.codex/config.toml`。
2. **修复 Codex 重新登录后不回收旧 `codex-app-server` 与卡 `error` 态（`#7030`，PR `#4716`）**：
   - `codexLoginManager.onLoginSuccess` 成功后自动安全回收旧 `codex-app-server` 子进程（加载最新 `auth.json`，消除 401 循环），并在无在飞任务时将登录失效导致的 `error` 态立即重置为 `idle`。
3. **修复 `codex_login_start` 启动前缺失 `codexHome` 目录导致 `no_challenge`（`#7033`，PR `#4717`）**：
   - 在 spawn `codex login --device-auth` 前幂等创建缺失的 `codexHome` 目录（`0700` 权限、保持拒绝 symlink 安全边界），根治新建云端/本地 Codex 节点首登报 `no_challenge`。
4. **OpenCode V2 支持无初始 `model` 启动 loopback 并延迟建会话（`#7036`，PR `#4719`）**：
   - OpenCode V2（`opencodeGeneration="v2"`、`opencodeMode="copresence"`）在尚未配置初始 `model` 时可直接开机启动私有 loopback `opencode serve`、写入 `opencode-v2-catalog-endpoint.json` 并保持在线 `idle`，支持客户端即刻完成 Provider 绑定与模型目录拉取，仅在真正发起对话会话时校验有效 `provider/model`。

## 验证摘要

- `#4715`（`#7027`）、`#4716`（`#7030`）、`#4717`（`#7033`）、`#4719`（`#7036`）全部已通过 CI 门禁并合入 `main`。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.14
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.14
```
