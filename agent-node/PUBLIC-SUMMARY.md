# Codex 官方公开摘要（本机 IPC）

本补丁只映射官方事件，不请求额外模型回合。默认关闭，保持旧版 IPC 行为。仅在独立、获授权的 codex-app-server 节点启动环境设置 `ANET_CODEX_PUBLIC_SUMMARY=1`。运行环境应支持并启用官方 reasoning summary（如 Codex 配置 `model_reasoning_summary = "concise"`）。短任务可能没有增量，不能据此推断失败，也不能用其他事件填充。

主任务由 task_started 确认独占后，按任务、线程、回合核对身份。仅接受 `item/reasoning/summaryTextDelta` 的非空字符串 delta。在该模式下跟踪器不监听原始推理增量，跳过 completed reasoning。共享 steer、恢复跟进、无身份、错配及收口后的事件均不得作为公开摘要使用。

IPC 帧的 kind 为 `public_summary`，task_id 为所属任务，data 只含 source（固定为 `item/reasoning/summaryTextDelta`）和 text。复用本机 IPC 鉴权、脱敏、截断和有限内存回放。仅授权可信本机客户端访问，消费端必须同时核对 kind、source 和当前任务 ID。旧 thinking 不可用作公开摘要。通用 Hub 阶段上报对该事件返回 null。本补丁不包含远程转发、聊天端渲染、凭据或历史迁移。

从仓库根目录用 git apply --check 检查补丁。使用原有构建流程打包 agent-node 并先部署到隔离测试节点，验证实际收到官方增量、跨任务拒收和 Hub 无正文后再考虑生产。运行中的全局 CLI 不会因修改源码生效。回滚可移除开关并按原部署流程重启，或恢复旧镜像。无需新增端口、代理、持久化数据或凭据。不要重启旧镜像 relay。
