# 测试套件登记与执行建议

[问题 #861](https://github.com/sleep2agi/agent-network/issues/861) 关心哪些测试有稳定的执行入口，以及哪些只应在复现问题或验收发布物时跑。查某套测试时，优先看它的执行文件、触发条件和最近一次运行日志。

## 怎样复核

```bash
python3 scripts/qa-suite-coverage.py --selftest
python3 scripts/qa-suite-coverage.py --json
python3 .github/scripts/check-test-suite-registration.py
bash scripts/qa.sh --list
```

- `gap` 沿用旧脚本的文字搜索。只统计有 `run.sh` 的目录，查工作流和 `scripts/qa.sh` 两处有没有显式引用。保留原来的 `--fail-on-gap` 退出码。
- `registration.gap_by_status` 把上述目录依次分到 L1 标记、其他登记、仅豁免、未登记四组，每个目录只算一次。用它查动态发现漏掉的名字。
- `registration.unassigned` 按[仓库登记脚本](../../.github/scripts/check-test-suite-registration.py)检查所有入口，含只有 Dockerfile 或 Compose 的目录。`new` 是超出[既有清单](../test-suite-orphan-baseline.txt)的未登记项。`also_exempt` 单列同时被登记和豁免的目录。
- 登记脚本也可能匹配到注释或路径过滤器。`qa.l1` 让完整 L1 能发现该套件，按范围跑的 PR 可能跳过它。要证明一次执行，需检查对应 job 的名称、提交和结果。当前 lint 将登记异常作为警告上报。

## 核对结果

以 `e9e3ffca` 为快照。下表的两行范围不同，不能相加。

| 核对范围 | 总数 | 结果 |
| --- | ---: | --- |
| 含 `run.sh` | 372 | 工作流引用 226，qa.sh 引用 11，两者重叠 7。未显式引用的 142 套中，65 套有 L1 标记，20 套仅豁免，57 套未登记。 |
| 登记脚本的所有入口 | 383 | 已登记 302，豁免 23，重叠 1，未登记 59。未登记中有 2 套没有 `run.sh`。 |

[PR #4400](https://github.com/sleep2agi/agent-network/pull/4400) 为权限检查、OpenCode 模型与推理深度、守护进程恢复补了 L1 入口，见[独立复测记录](../tests/report-test861.txt)。这三套补齐后，未登记项只剩既有清单中的 56 套。快照中双重登记的是 `test812-tmux-target-semantics`，需要核对它的实际入口和会话隔离。

## 56 套历史测试的处理建议

以下分类基于入口文件和依赖，记录接下来怎么处置。未批量执行这些历史脚本，未改豁免或基线。按需运行的测试在完成依赖复核前仍保留在未登记清单里。

### 建议加入日常回归（23）

先在独立 Docker 环境证明能稳定复现且能发现一次故意引入的回归，再选择已有单测、完整 L1 或专用工作流。登记时一并核对触发路径和提交绑定。

| 执行入口 | 覆盖目标 | 下一步 |
| --- | --- | --- |
| [qa-222-cross-host-attachments](../../tests/qa-222-cross-host-attachments/run.sh) | 跨机收件、文件摘要与缓存复用 | 优先用带权限的 HTTP 套件复核元数据与下载两条路。合并前后各保存一次异网拒绝与同网命中结果。 |
| [qa-hub-18-delivery-semantics](../../tests/qa-hub-18-delivery-semantics/run.sh) | Hub 投递与任务终态 | 保留任务不存在、任务已终结两种回执。检查晚到的回复不能覆盖旧结果。 |
| [qa-rfc026-create-node](../../tests/qa-rfc026-create-node/run.sh) | RFC-026 的创建节点与主机守护进程 | 拆分远端建节点和授权两组场景。分别保留目录和凭据来源断言。 |
| [test10-token-ratelimit](../../tests/test10-token-ratelimit/run.sh) | 令牌限流 | 改成确定的短窗口样本。核对受限请求与正常账号互不影响。 |
| [test14-agent-node](../../tests/test14-agent-node/run.sh) | 独立 agent-node 的启动与接单 | 改动注册时验证真实空配置启动、首个任务与退出。先核对当前命令行参数。 |
| [test18-error-paths](../../tests/test18-error-paths/run.sh) | 异常启动和 CLI 错误提示 | 把未启动服务、无效配置的返回码纳入 CLI 回归，避免只匹配旧提示文字。 |
| [test26-network-scope](../../tests/test26-network-scope/run.sh) | 网络可见范围 | 保留同一用户多网络选择的正向场景与越界拒绝样例。 |
| [test29-network-alias](../../tests/test29-network-alias/run.sh) | 网络别名 | 覆盖相同别名在不同网络中的解析与显示。 |
| [test292-e2e-agent-registration](../../tests/test292-e2e-agent-registration/run.sh) | 端到端注册夹具 | 核对实际注册身份、服务响应和打包版本。与 test292-e2e-hard-gate 分开运行。 |
| [test292-e2e-contract-drift](../../tests/test292-e2e-contract-drift/run.sh) | 接口契约漂移 | 保留匿名健康检查的字段边界，确认状态字段变更会使检查失败。 |
| [test292-e2e-identity-fixtures](../../tests/test292-e2e-identity-fixtures/run.sh) | 身份夹具 | 将网络选择和接收身份按顺序复核，避免旧测试复用共享账号。 |
| [test30-mock-llm-smoke](../../tests/test30-mock-llm-smoke/run.sh) | 模拟模型的演示流程 | 保留显式启用和删除启用条件后失败两例，防止回退到真实请求。 |
| [test32-agent-network-shell-spawn-audit](../../tests/test32-agent-network-shell-spawn-audit/run.sh) | CLI 启动子进程的调用检查 | 修改进程启动方式时复核命令参数传递和类型检查。 |
| [test34-playwright-discovery](../../tests/test34-playwright-discovery/run.sh) | Playwright 测试发现范围 | 验证 Bun 不误收浏览器测试，同时确认浏览器测试清单仍非空。 |
| [test520-task-runtime-evidence](../../tests/test520-task-runtime-evidence/run.sh) | 任务是否真正进了模型回合 | 保留不同运行时的执行证据和反例，检查成功记账前置条件。 |
| [test575-opencode-reply-ownership](../../tests/test575-opencode-reply-ownership/run.sh) | OpenCode 回复所有权 | 对共享回合核对收件人与最终回复，隔离已有会话目录。 |
| [test587-codex-start-relative-timeout](../../tests/test587-codex-start-relative-timeout/run.sh) | Codex 相对启动超时 | 用可控时钟复核启动与排队阶段各自的超时起点。 |
| [test588-codex-turn-clientid-rebind](../../tests/test588-codex-turn-clientid-rebind/run.sh) | Codex 回合重绑 | 验证客户端重连后的回合归属与重复通知处理。 |
| [test6-networks](../../tests/test6-networks/run.sh) | 多网络成员管理 | 用两个测试账号验证加入、选择和隔离，保持网络身份独立。 |
| [test608-claude-cli-dependency](../../tests/test608-claude-cli-dependency/run.sh) | Claude CLI 依赖预检 | 用本地可执行替身分别测依赖就绪、缺失和错误提示。 |
| [test673-claude-image-attachment-block](../../tests/test673-claude-image-attachment-block/run.sh) | Claude 收到图片的实际路径 | 带一张非敏感测试图片，验证入站、组装和模型内容块。 |
| [test7-config](../../tests/test7-config/run.sh) | 本地配置优先级 | 检查命令行、环境变量、文件三种来源的覆盖顺序。 |
| [test9-permissions](../../tests/test9-permissions/run.sh) | 账号权限及额度 | 把多账号许可和额度检查与新版权限 HTTP 测试对照，保留两者差异。 |

### 按变更或发布需要运行（24）

保留复现入口。按表中条件执行，涉及外部服务的场景先核对环境与授权。确定长期不进入 CI 后再写明执行人、复核日期与撤销条件。

| 执行入口 | 覆盖目标 | 下一步 |
| --- | --- | --- |
| [qa-rfc028-provider-probe](../../tests/qa-rfc028-provider-probe/run.sh) | RFC-028 的 Provider 探测 | 本地模拟服务分开测启动和探测。改动探测协议时运行完整矩阵。 |
| [test-rfc029-pr4-kernel-live](../../tests/test-rfc029-pr4-kernel-live/run.sh) | RFC-029 的真实内核 | 改内核交互时单独跑，记录内核版本及本地替身的应答。 |
| [test1-newuser](../../tests/test1-newuser/run.sh) | 首次从 npm 安装到发送首个任务 | 在空目录验收发布物。源码回归另见 test17-user-journey。 |
| [test15-telegram-mock](../../tests/test15-telegram-mock/run.sh) | Telegram 模拟服务 | 渠道协议变更时复核模拟入站和回复，不连接真实账号。 |
| [test16-channel-plugin](../../tests/test16-channel-plugin/run.sh) | 通道插件 | 插件接口变更时回放本地配置，核对注册和卸载。 |
| [test19-real-collab](../../tests/test19-real-collab/run.sh) | 真实协作演示 | 单独核对模型、外部依赖与预算。日常用本地模型替身。 |
| [test2-collab](../../tests/test2-collab/run.sh) | 多用户协作 | 保留多账号完整流程。身份隔离检查拆成小型固定样本。 |
| [test20-cli-ux](../../tests/test20-cli-ux/run.sh) | 命令行新用户体验 | 发版本前用空配置逐步试帮助、登录与错误恢复。 |
| [test21-quickstart-ux](../../tests/test21-quickstart-ux/run.sh) | 快速开始的多进程流程 | 变更向导或端口策略时在干净容器核对两套服务地址。 |
| [test22-agent-ux](../../tests/test22-agent-ux/run.sh) | 命令行操作节点 | 对照当前交互重新走创建和接单。保留能复现手误的输错样例。 |
| [test226-opencode-preview-release](../../tests/test226-opencode-preview-release/run.sh) | OpenCode 预览版发布矩阵 | 按待发布版本验证锁定值。与平日源码测试分开保存结果。 |
| [test227-opencode-tui-copresence](../../tests/test227-opencode-tui-copresence/run.sh) | OpenCode 原生共处界面 | 变更 TUI 交互时复测。并发收件单元测试已有 test228，不能替代真终端。 |
| [test23-codex-telegram](../../tests/test23-codex-telegram/run.sh) | Codex 与 Telegram 指挥流程 | 保持模拟聊天入口，变更转发和指令路由时运行。 |
| [test24-codex-commander](../../tests/test24-codex-commander/run.sh) | Codex 指挥和多模型执行 | 先区分真实模型与模拟执行器。真实调用单列人工验收。 |
| [test25-agent-telegram](../../tests/test25-agent-telegram/run.sh) | agent-node 接入 Telegram | 改变渠道配置或加载路径时覆盖启动与重启。 |
| [test31-claude-code-cli-resume](../../tests/test31-claude-code-cli-resume/run.sh) | Claude CLI 恢复会话 | 固定 CLI 版本与会话目录，更新 CLI 后核对恢复行为。 |
| [test383-thinking-only-fallback](../../tests/test383-thinking-only-fallback/run.sh) | 只返回思考片段时的兜底回复 | 保留前后两组模拟响应。改动回复提取时对照用户最终看到的文字。 |
| [test384-opencode-local-package-e2e](../../tests/test384-opencode-local-package-e2e/run.sh) | OpenCode 本地打包与安装 | 发布前传入准确的本地包和版本。test621 只核对分层隔离，不能证明安装成功。 |
| [test386-opencode-agent-node-gate](../../tests/test386-opencode-agent-node-gate/run.sh) | OpenCode 节点发布检查 | 按实际包版本运行，记录所有权和客户端交互结果。 |
| [test4-base](../../tests/test4-base/run.sh) | 历史综合 Docker 流程 | 按需保留整套排查。逐项核对小型常驻测试覆盖后再精简。 |
| [test535-codex-copresence-docs](../../tests/test535-codex-copresence-docs/run.sh) | Codex 共处文档命令 | 发版时按当前 channel 核对帮助、安装与旧版说明，避免用固定的历史版本断言。 |
| [test616-feishu-docker-bootstrap](../../tests/test616-feishu-docker-bootstrap/run.sh) | 飞书 Docker 引导 | 变更部署脚本时检查启动参数和文档，不触发外部授权。 |
| [test650-anet-attach](../../tests/test650-anet-attach/run.sh) | 真实终端附着 | 在独立容器核对 Unicode 会话名与精确选择，变更终端实现时重跑。 |
| [qa-core-docs](../../tests/qa-core-docs/run.mjs) | 文档站核心页面 | 由 Dockerfile 执行 run.mjs。更新文档站时同时核对构建结果和页面。 |

### 先迁移仍有效的断言（7）

对照现有覆盖，证明旧用例可由新入口捕获后再清理。当前没有足够证据直接删除整套。

| 执行入口 | 覆盖目标 | 下一步 |
| --- | --- | --- |
| [test-rfc029-pr1-registration](../../tests/test-rfc029-pr1-registration/run.sh) | RFC-029 第一步注册运行时 | 先与目前的 normalize-runtime 测试核对别名和旧配置断言，再决定是否保留旧阶段打包。 |
| [test-rfc029-pr2-acp-shim](../../tests/test-rfc029-pr2-acp-shim/run.sh) | RFC-029 的 ACP 适配器 | 核对三种场景的结构化结果。迁出仍有效的断言后再移除旧入口。 |
| [test-rfc029-pr3-preset](../../tests/test-rfc029-pr3-preset/run.sh) | RFC-029 旧版预设与版本锁定 | 对照当前 OpenCode 预设和固定版本用例。保留旧配置升级样本。 |
| [test292-e2e-rename-command](../../tests/test292-e2e-rename-command/run.sh) | 旧命令改名的测试脚本 | 先核对仍引用旧命令的脚本，再将有效断言转入现有重命名检查。 |
| [test292-e2e-residual-fixtures](../../tests/test292-e2e-residual-fixtures/run.sh) | 旧版端到端夹具的反例 | 将仍能发现假成功的反例迁入 test292-e2e-hard-gate，保留原始输入。 |
| [test313-test-all-v3-fixtures](../../tests/test313-test-all-v3-fixtures/run.sh) | test-all-v3 旧夹具 | 对照当前配置和登录步骤，将仍有效的回归条件迁到新版测试入口。 |
| [test-rename-identity](../../tests/test-rename-identity/run-all.sh) | 历史改名矩阵 | 用 run-all.sh 核对 14 个样例，按现有身份迁移测试逐项对齐后再清理。 |

### 先处理共享环境风险（2）

在容器内隔离 tmux 套接字和会话，确认旁路会话存活、子进程能退出，再评估执行频率。

| 执行入口 | 覆盖目标 | 下一步 |
| --- | --- | --- |
| [test28-pr-review-room](../../tests/test28-pr-review-room/run.sh) | 本地 PR 评审演示 | 先把默认 tmux 清理改为私有套接字和指定会话，再用本地 diff 复测。 |
| [test466-codex-copresence-p3](../../tests/test466-codex-copresence-p3/run.sh) | Codex 共处会话的身份与退出 | 先取消默认 tmux 服务清理并隔离会话，再验证退出时无其他进程受影响。 |
