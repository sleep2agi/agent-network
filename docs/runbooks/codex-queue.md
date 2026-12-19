# Codex 任务排队回执

当 Codex 共用会话正在工作，来自 Hub、要求回复的请求可能进入本机等待队列。只有这一行真实存在、未尝试提交且仍在等待时，节点才发送排队回执。模型收件沿用原有 runtime_submitted_at 和 consumed_at。检查时按 task_id 对应，不能用会话在线、工作中或 started_at 推断本条消息已开工。

## 节点

使用现有 agent-node 的 codex-app-server 配置，无需新端口、密钥或开关。回执请求走同一个 Hub 源地址和本节点认证，禁止跟随重定向。代理沿用 /api/tasks/ 路径。旧 Hub 拒收时不重发模型请求。回退到旧节点后，既有消息处理不依赖此信号。

- POST /api/tasks/{task_id}/queue 仅发送版本 1、本次收件编号 inbox_id、一次排队的随机 ticket、阶段、已等毫秒数、队列上限和采样时排在前面的等待项数量。没有任务正文、阻塞者身份或密钥。前面没有等待项也可能有一项正在执行。
- 进入时 waiting，等待满 3 分钟 delayed，满 10 分钟 attention。只在本次等待预算内发送，不轮询模型、不延长超时。已提交、已开始、已跳过或已结束便停止提醒。
- not_started 仅在确认尚未尝试提交且已经成功从本机队列移除后发送。未收到回执、移除失败或模型调用结果未知都不构成允许重发的证据。原任务仍经原有链路送达终态。默认普通任务 30 分钟，经 Hub 认证的人类交互 4 小时，显式 ANET_QUEUE_TIMEOUT_MS 保持原有优先级。

## 验证

从 agent-node 目录用 Bun 在隔离环境执行 src/runtime/codex-app-server/queue-receipt.test.ts 与 interactive-queue.test.ts。使用虚拟时钟覆盖不同预算、移出队列与开始提交的竞争和旧 Hub。不要以重发真实任务验证。无新增本机持久化数据。测试通过不代表生产节点已升级。
