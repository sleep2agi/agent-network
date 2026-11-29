# agent-node 2.5.0-preview.240

与 `@sleep2agi/agent-network` (CLI) **2.3.0-preview.276** 配对；CLI `2.3.0-preview.277` 起精确配对到本版本。配套 Hub `0.9.0-preview.313`+。

## Why

- **把节点已配置的密钥变量名告诉所有运行时（`#3971`）**：只暴露**变量名**（绝不透出值），让模型知道可以直接 `$KEY` 引用，减少「把密钥贴进聊天/写进文件」；未配置密钥的节点零额外提示开销。
- 同版包含 `#3969`（克隆支持 `copy_skills` / `copy_rules` + agy 别名与技能目录）与 `#3970`（项目大目标/方向文档）。

## Install

```bash
npm install -g @sleep2agi/agent-node@2.5.0-preview.240 @sleep2agi/agent-network@2.3.0-preview.276
```

## Upgrade

```bash
anet pair     # 应显示 2.5.0-preview.240
anet upgrade
```
