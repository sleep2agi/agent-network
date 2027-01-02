# agent-node 2.5.16

基于 `main@57f98e20909af8c71a021d80448671d88d850eff` 发布 `@sleep2agi/agent-node@2.5.16`（已获 `admin` 本人直接授权 `idem_f26434f2add85484af4fc7b4022d46498575ad58`），同步更新配对常量 `PAIRED_AGENT_NODE_VERSION="2.5.16"`（`PAIRED_AGENT_NETWORK_VERSION` 暂保留 `"2.3.15"`，待 `2.5.16` 发布上架 npm 并校验匿名 tarball 200 后再串行提交配对 CLI `2.3.16`）。

## 本版核心改动（较 `2.5.15`）

1. **企业级模型集中管理与节点级授权适配（`#91` / PR `#4786`）**：
   - 支持节点侧配合企业级模型集中管理、共享额度与节点级授权配置。
2. **Grok ACP 隔离、稳定性与附件能力增强（PR `#4757`、`#4758`、`#4760`、`#4761`、`#4762`、`#4763`、`#4765`、`#4766`、`#4767`、`#4769`）**：
   - 统一就绪检查与启动阶段的可信 Grok 二进制解析（`#46`），使用已验证的 probe 路径启动子进程（`#1861`）；
   - 修复模糊提交后的 ACP prompt 重放、发布已校验的模型上下文窗口并对过期 catalog probe 加围栏、区分模型/effort RPC 接受与 ACP 读回（`#50`）；
   - 修复隔离 cwd 符号链接按源路径对齐（`#1894`）并在 cwd 隔离失败时立即中止回合；
   - 新增 ACP 图片输入协商与附件校验、跨账号切换隔离 ACP 会话与额度（`#61`），补充目标投递与热子进程密钥轮换覆盖（`#55`）。
3. **Studio Worktree 并发稳定性（`#66` / PR `#4774`）**：
   - 按源仓库串行化 Git worktree 元数据事务，消除并发测试/运行时的元数据竞争。

## 验证摘要

- 上述全部 PR 已通过 CI 门禁合入 `main`；本发版准备 PR 本地通过 `opencode-agent-node-pair.test.ts`、`check-hub-launcher-pin.py` 与 `check-doc-version-claims.py` 预检。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.16
```

## Upgrade

```bash
npm install -g @sleep2agi/agent-node@2.5.16
```
