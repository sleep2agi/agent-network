---
pageClass: core-guide
description: 为节点选择密钥授权范围，核对与撤销权限，处理附件上传拦截。
---

# 管理密钥与附件权限

先确认哪一个节点需要访问、谁能给它发任务，再选择授权范围。不要在对话、截图、工单或日志里提供明文凭据。

## 选择授权范围 {#scope}

| 场景 | 操作 |
|---|---|
| 一个本地节点使用 | 用 `anet node secret` 配置。值通过标准输入或 `--from-env` 提供，避免把值放进命令历史 |
| 同一 daemon 管理多个节点 | 用 `anet daemon secret` 并用 `--node` 指定目标。只有所有子节点都需要时才选 `--all` |
| 团队节点需要凭据 | 在节点的环境密钥面板确认编辑权限。若写入表单隐藏，按面板提示联系节点主人或具有编辑权限的部门管理员 |
| 个人密钥供私有节点使用 | Hub 0.9.24 支持个人密钥库。节点必须归本人所有，且收件白名单仅允许本人。团队共享节点应使用单独的团队授权 |

个人密钥授权会在收件范围扩大、节点换主或成员被移除时自动撤销。移交节点前先确认哪些任务需要重新授权。

## 验证与撤销 {#access}

1. 运行 `anet node secret list <node>` 核对本地节点的键名。Hub 授权请在对应面板检查。不要让模型输出环境变量值。
2. 发送一个最小只读请求，查看操作是否成功。若显示「无权访问」，请核对当前账号、网络、节点归属和授权范围。反复等待不会获得权限。
3. 不再使用时撤销对应授权。本地键用 `anet node secret unset <node> <KEY>` 删除。怀疑泄露时还要在服务商侧吊销并轮换凭据。

完整命令见[节点与 daemon 环境密钥](/guide/cli#preview-专属能力)。

## 为什么附件被拦截？ {#attachments}

<figure class="guide-shot">
  <a class="shot-light" href="/network/files-light.webp" target="_blank" rel="noopener"><img src="/network/files-light.webp" alt="桌面端右侧的项目文件列表 · 查看原图" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <a class="shot-dark" href="/network/files-dark.webp" target="_blank" rel="noopener"><img src="/network/files-dark.webp" alt="桌面端右侧的项目文件列表 · 查看原图" width="2880" height="1800" loading="lazy" decoding="async"></a>
  <figcaption>右侧「文件」面板展示项目中的文件。即使文件出现在列表中，自动上传时仍会检查敏感内容。</figcaption>
</figure>

从节点 2.5.13 起，自动上传会拦截可能含有凭据的配置、环境文件、私钥、数据库及其备份，例如 `opencode.json`、`config.toml`、`.env` 和 `.pem`。部分文本还会检查密钥特征。

需要协助排障时，另写一份最小复现说明，只保留版本、错误类型和已脱敏的必要字段。不要改名或打包原文件重试。即使上传成功，仍需自行确认内容可分享。

[按现象排查其他问题](/troubleshooting#quick-checks)
