# 本地 Server 与 Pi SDK 调研

本阶段使用官方 Pi Coding Agent SDK 管理单个 agent 的对话和执行，Echora server 管理任务队列、进程、事件投递和用量。对话历史交给 Pi 的 `SessionManager`，服务数据保存在 SQLite。

## 版本与来源

2026-11-18（Asia/Shanghai）同时核实官方 npm registry 和 GitHub `v1.5.2` 文档，`@earendil-works/pi-coding-agent` 最新发布版为 **1.5.2**。仓库锁定此版本，并使用同版本 `@earendil-works/pi-ai`。SDK 要求 Node.js `>=22.19.0`；Echora 选择 Node.js `>=24.12.0`，同时使用内置 `node:sqlite`，避免额外编译 SQLite 原生扩展。

主要依据：

- [官方 npm 发布元数据](https://registry.npmjs.org/@earendil-works/pi-coding-agent/latest)
- [Pi v1.5.2 release](https://github.com/earendil-works/pi/releases/tag/v1.5.2)
- [SDK 文档](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/sdk.md)
- [会话管理示例](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/examples/sdk/11-sessions.ts)
- [认证示例](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/examples/sdk/09-api-keys-and-oauth.ts)
- [模型和兼容接口配置](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/models.md)
- [AgentSession 源码](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/agent-session.ts)、[SessionManager 源码](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/session-manager.ts)、[ModelRuntime 源码](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/model-runtime.ts)
- [ResourceLoader 源码](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/resource-loader.ts)、[扩展契约](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/extensions/types.ts)、[Usage 类型](https://github.com/earendil-works/pi/blob/v1.5.2/packages/ai/src/types.ts)

实现以已安装 npm 包的 TypeScript 声明和运行结果为最终校验，不能套用旧版 `@mariozechner/pi-coding-agent` 示例。

## SDK 契约与集成方法

### 会话与历史

`createAgentSession()` 创建 `AgentSession`。传入明确的 `cwd`，让文件工具、项目指令、skills 和项目扩展都基于用户选中的本地目录工作。默认工具为 `read`、`bash`、`edit`、`write`，文件路径和命令执行沿用 SDK 实现。

新会话使用 `SessionManager.create(cwd, sessionDir, { id })`；恢复使用 `SessionManager.open(sessionFile)`。Echora 会话 ID 同时作为 Pi 会话 ID，每个会话使用独立存储目录。Pi 用 JSONL（每行一个 JSON 对象）保存条目树和当前分支，并据此重建模型上下文；直接修改 `agent.state.messages` 不能替换持久化历史。

Pi 直到出现第一条 user 或 assistant 消息才创建 JSONL 文件。`getSessionFile()` 返回路径不代表文件已经存在，也没有公开的强制落盘接口。worker 读取实际 JSONL、确认存在 user 或 assistant 对话条目后，发出 `history_persisted`，由 server 保存为 `pi.history_persisted`。`message_end` 在写文件前发出，不能用来判定已有持久化历史。

Echora 允许没有历史的空会话用同一 ID 重新创建；已确认持久化对话的会话如果文件丢失，则明确报错。恢复时同时以已有用量记录作为历史存在的证据，兼容此前已正常执行过的会话。

### 流式事件、完成与中断

在发送 prompt 前调用 `session.subscribe()`。`message_update` 内的 `assistantMessageEvent.type === 'text_delta'` 提供文本增量；工具的开始、更新和结束分别通过 `tool_execution_start`、`tool_execution_update`、`tool_execution_end` 展示。Echora 保留 SDK 原始事件，并在外层附上会话、任务和服务事件序号。

`agent_end` 只表示一次底层 agent loop 结束，之后仍可能自动压缩、重试或处理后续消息。`agent_settled` 表示 Pi 不会再自动继续；任务结果等待 `prompt()` 返回及 `waitForIdle()`，避免过早标记完成。自动重试由 Pi 负责，server 不再重试同一 prompt，以免重复执行工具。

`session.abort()` 取消当前操作并等待空闲，保留已产生的历史。SDK 没有公开的 `AgentSession.continue()`；本阶段的“继续”向同一会话发送新 prompt，默认文字为“请继续上一次未完成的工作。”。这会让模型结合保留的上下文决定后续动作。

Pi 支持运行中明确选择 `streamingBehavior: 'steer' | 'followUp'`：`steer` 把新指令插入当前执行过程，`followUp` 等当前执行结束后再发新消息。本阶段 server 按会话顺序执行任务，使用明确的任务队列，基础接口不隐式改变正在执行的一轮。

### 模型、认证和资源

模型和凭据通过 `ModelRuntime` 接入。`auth.json`、`models.json` 使用传入的 `agentDir`；环境变量、已配置 API key 和 Pi OAuth 凭据沿用 SDK 规则。恢复会话时优先使用 Pi 历史中的模型选择。服务退出前等待 `settleCredentialWrites()`，防止 OAuth 刷新后新的凭据尚未写入磁盘。

`SettingsManager` 与 `DefaultResourceLoader` 共用 `cwd` 和 `agentDir`，加载项目指令、skills、prompt 模板和扩展。创建会话后调用 `bindExtensions({ mode: 'json' })`，触发扩展的 `session_start` 和资源发现。扩展加载错误会阻止初始化；运行时扩展错误作为事件报告。

当前提供无交互 UI 的 SDK 宿主。完整 TUI 扩展界面、GUI 对话框和终端组件适配属于路线图后续阶段。SDK 默认也不会启用 Pi CLI 的 codemode、tool_search 和 MCP 内置扩展，本阶段保留默认工具及用户已配置扩展。Custom 页现提供 Skills、提示词模板、MCP 与扩展的安装、编辑、启停和连接管理。

## 服务架构选择

- **独立 HTTP server**：桌面界面和终端客户端通过同一 API 使用任务与事件。关闭某个客户端连接不取消任务；server 进程承载执行生命周期。
- **数据目录独占**：server 在独立的 `server.lock.sqlite` 上保持 `BEGIN EXCLUSIVE` 事务；SQLite 的进程锁由操作系统释放，SIGKILL 后可立即重启。锁文件本身可以保留，不以文件存在或修改时间判断 server 是否仍在运行。
- **每个已加载会话一个 Pi 子进程**：会话拥有独立的 cwd、SDK 对象和扩展运行状态；通过 IPC 接收 prompt、continue、compact、abort、snapshot 和 shutdown。父进程断连时子进程中断并退出。
- **会话内顺序调度**：任务先进入 SQLite，再交给会话进程执行。服务重启后，先前处于运行中的任务标记为 interrupted，由用户决定是否继续；已排队任务继续按顺序执行。
- **两种数据存储各有职责**：Pi JSONL 保存对话及上下文压缩；SQLite 保存会话索引、任务状态、可重放事件和用量。不会另外重建一份模型上下文。
- **SQLite 事件序号驱动服务器推送（SSE）**：SSE 通过持续打开的 HTTP 连接推送事件；客户端用事件 ID 恢复连接并读取缺失事件，查看或重放历史不重新调用模型。
- **仅本地 API**：server 使用 loopback 地址、Bearer token 和来源检查。本阶段工具沿用本机权限，OS sandbox、审批规则和远端设备接入按后续章节实现。

本阶段的调度指会话任务队列。日期、间隔和 cron 等定时触发器已在第 7 阶段接入常驻调度器、`schedule` 工具与任务面板，并持久化到 SQLite。

## 用量记录与恢复

Pi 的归一化 `Usage` 提供 input、output、cacheRead、cacheWrite、totalTokens 和 cost。assistant 消息与独立 usage 条目还带 provider/model。Echora 将每个可记录用量的 Pi 条目保存一次，SQLite 唯一键为 `sessionId:entryId`，时间使用原始 `entry.timestamp`，因此恢复或事件重放不会重复累计，也不会改变历史用量所在的时间范围。

每次执行前向 Pi 追加 `echora_task` 自定义条目，保存 taskId。之后的用量由这个标记关联到原任务及其 clientId。恢复进程时重新扫描历史，补入此前未写进 SQLite 的用量；没有 Echora 任务标记的既有条目不会被计入当前客户端。这覆盖了 Pi 已写入 JSONL、但 server 尚未完成用量入库时崩溃的情况。

`entry_appended` 不覆盖全部普通消息和压缩条目；公开的 `message_end` 也在 Pi 写入对应历史条目前发出。因此 worker 会在消息、压缩、settled 事件及执行结束时扫描条目，按稳定 ID 去重。

以下两点影响统计解释：

- **摘要与工具的模型归属**：compaction、branch_summary 和 toolResult.usage 只有聚合用量，没有完整的模型来源。本阶段将它们归属到当时会话模型。默认摘要使用该模型；扩展若跨模型生成摘要或在工具内调用其他模型，不能仅从这些条目准确拆分 provider/model。
- **requests 的含义**：API 中 requests 统计持久化用量记录数，包含摘要和工具用量条目。一个压缩条目可能汇总多次模型调用，一个工具条目也可能聚合内部调用，因此它不是严格的 HTTP 请求次数。

cost 沿用 Pi 提供的值：provider 支持时可能是其报告的账单费用，否则来自模型价格目录估算。本阶段不把估算值展示为经核对的实际账单。

## 验证依据

真实 SDK 集成测试通过本地 OpenAI 兼容流式服务驱动 Pi agent loop，覆盖文件写入、编辑、读取、bash、文本增量、工具事件、历史恢复、空会话恢复、中断与继续、手动压缩和 provider 错误。用量恢复测试验证原 taskId 和条目 ID 保持稳定。

HTTP 协议测试覆盖 SSE 的多批重放、游标优先级、实时事件及输出阻塞后的继续投递；用量测试核对输入、输出、缓存、费用、模型归属和日期范围边界。另通过一次可重试错误触发真实 Pi 自动重试，验证 `pi.auto_retry_start`、`pi.auto_retry_end` 都出现在任务终态之前，并验证 HTTP compact 路由生成持久化压缩条目。

此测试验证 SDK 接入和本地协议行为；真实 provider 的 OAuth 登录、模型网络可达性与账户额度仍由用户实际配置决定。
