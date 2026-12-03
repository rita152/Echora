# 本地运行与 API 协议

本地模式通过终端选择工作目录并连接常驻 server。server 管理会话、顺序任务队列、Pi 执行进程、事件与用量。关闭聊天客户端后，server 和已提交任务继续运行。

## 运行方式

先在仓库安装依赖、构建，并按 [README](../README.md) 配置 Pi 认证：

```sh
npm ci
npm run build
npm run local -- --cwd /absolute/project
```

`local` 自动启动或复用数据目录对应的 server。使用 `--prompt '任务内容'` 执行一次任务后退出客户端；省略它进入终端交互聊天。`/continue [说明]` 接续原会话，`/compact [要求]` 压缩上下文，Ctrl+C 中断正在执行的任务；空闲时按 Ctrl+C 或输入 `/exit` 退出聊天。退出聊天后 server 继续运行。

恢复会话时重放已有输出，并继续跟随尚未结束的任务；Ctrl+C 可中断正在跟随的任务。恢复会话和管理 server：

```sh
npm run local -- --session <会话 UUID>
node dist/cli.js list
node dist/cli.js status
node dist/cli.js stop
```

开发时可用 `npm run dev -- --port 0` 前台运行 server，生产构建可用 `npm start -- --port 4317`。`--port 0` 由系统分配空闲端口。前台 server 退出会结束其管理的 Pi 进程。

| 参数 | 用途 |
| --- | --- |
| `--cwd /absolute/project` | 新会话的本地工作目录，必须存在且为目录 |
| `--session UUID` | 恢复已保存会话及其原工作目录 |
| `--harness pi\|codex\|claude-code\|antigravity` | 新建会话默认使用的执行引擎，默认 `pi` |
| `--provider NAME --model ID` | 为新会话指定模型，两者一起提供 |
| `--prompt TEXT` | 执行一次任务后退出客户端 |
| `--data-dir /absolute/data` | Echora 数据目录，默认 `~/.echora` |
| `--agent-dir /absolute/pi` | Pi 认证与资源目录，默认 SDK `getAgentDir()` |
| `--client-id ID` | 本次客户端发起任务的用量归属，默认本地持久 UUID |
| `--port PORT` | `serve` 或 `local` 新启动 server 的端口，默认 `0`；复用已有 server 时沿用其端口 |

另提供子命令 `node dist/cli.js mcp-host`（或 `echora mcp-host`），作为仅在无 HTTP MCP 支持或显式 stdio 桥接模式下使用的宿主 MCP stdio-to-HTTP 转发器。

同一数据目录只允许一个 server。连接已有 server 时继续使用它的 Pi 配置和进程环境；改变 `--agent-dir`、provider 环境变量或模型配置后，先停止再启动 server。使用自定义 `--data-dir` 时，聊天和管理命令必须指向同一目录。

显式提供的路径、会话 ID、模型名称、client-id 和 port 不得为空或只有空白；例如未设置变量时，`--data-dir "$ECHORA_DATA_DIR"` 会报错。`--client-id` 最长 200 字符。

Pi 默认配置目录为 `~/.pi/agent`。`PI_CODING_AGENT_DIR` 可覆盖默认值；显式 `--agent-dir` 用于让 Echora 指向指定目录。API key、OAuth 凭据和自定义模型分别沿用该目录的 `auth.json`、`models.json` 和 Pi 设置。项目 skills、扩展和指令按会话 `cwd` 发现。需要登录时先运行 `npx --no-install pi`，在 Pi 界面输入 `/login`；自定义目录使用 `PI_CODING_AGENT_DIR=/absolute/pi npx --no-install pi`。

## 本地连接与认证

server 监听 loopback 地址。除 `GET /health` 外，接口要求：

```http
Authorization: Bearer <token>
```

`server.json` 保存在 Echora 数据目录中，包含 `url`、`token`、`pid`，权限为 `0600`。它是连接信息；SQLite 保存任务，Pi 会话文件保存对话历史。Pi 使用 JSONL 格式，即每行一个 JSON 对象。API 拒绝浏览器 `Origin` 和非本机 Host；当前供本机 CLI 或其他本地客户端调用。

下面的 shell 示例从默认数据目录读取连接信息。使用自定义目录时改第一行：

```sh
export ECHORA_STATE="$HOME/.echora/server.json"
export ECHORA_URL="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.env.ECHORA_STATE,"utf8")).url')"
export ECHORA_TOKEN="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.env.ECHORA_STATE,"utf8")).token')"
curl -fsS "$ECHORA_URL/health"
```

## 会话与任务 API

请求与响应使用 JSON。创建会话时立即保存索引，Pi 进程在读取会话快照或执行任务时启动。

| 方法与路径 | 请求内容或查询 | 响应 |
| --- | --- | --- |
| `GET /health` | 无需 token | 运行状态、`apiVersion`（当前 `11`）、运行模式、`device` 信息、SDK 名称和版本 |
| `POST /sessions` | `{cwd, harness?, harnessConfig?, model?: {provider, modelId}, thinkingLevel?, explicitModel?, title?, kind?, parentSessionId?, projectId?, worktreeId?}` | `201`，SessionRecord |
| `GET /sessions` | 无 | SessionRecord 数组 |
| `GET /sessions/:id` | 无 | `{session, runtime, lastEventId}` |
| `POST /sessions/:id/prompts` | `{clientId, text, images?: [{type, data, mimeType, assetId?}]}` | `202`，TaskRecord（传 `assetId` 时同时写入 `session_task_images` 绑定） |
| `POST /sessions/:id/continue` | `{clientId, text?}` | `202`，TaskRecord |
| `POST /sessions/:id/compact` | `{clientId, instructions?}` | `202`，TaskRecord |
| `GET /sessions/:id/tasks` | 无 | 该会话的 TaskRecord 数组 |
| `GET /tasks/:id` | 无 | TaskRecord |
| `POST /tasks/:id/abort` | 无请求体 | 当前 TaskRecord |
| `POST /shutdown` | 无请求体 | `{status: "shutting_down"}`，随后关闭 server |

`cwd` 必须是绝对本地目录，服务保存解析后的实际路径。模型可省略，由 Pi 按配置选择；没有可用模型时，任务初始化失败，`error` 提示配置认证。完成认证并重启 server 后可继续使用原会话。空文本和无 clientId 的任务被拒绝。`continue` 没有 text 时使用“请继续上一次未完成的工作。”。

在当前 shell 所在目录创建会话并提交任务：

```sh
export ECHORA_SESSION="$(node -e 'process.stdout.write(JSON.stringify({cwd:process.cwd()}))' |
  curl -fsS "$ECHORA_URL/sessions" \
    -H "Authorization: Bearer $ECHORA_TOKEN" \
    -H 'Content-Type: application/json' --data-binary @- |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')"

curl -fsS "$ECHORA_URL/sessions/$ECHORA_SESSION/prompts" \
  -H "Authorization: Bearer $ECHORA_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"clientId":"api-example","text":"列出当前项目的主要文件。"}'
```

`202` 表示任务已持久化并进入队列，最终状态通过任务查询或事件流获取。任务状态与对应事件在同一个 SQLite 事务中提交。每个会话同一时刻只执行一个任务。新请求进入队列，等待当前任务结束；需要在当前执行过程中插入新指令的 steering 功能尚未开放。

SessionRecord 示例：

```json
{
  "id": "会话 UUID",
  "title": "新会话",
  "kind": "orchestrator",
  "parentSessionId": null,
  "harness": "pi",
  "externalSessionId": null,
  "harnessConfig": null,
  "cwd": "/absolute/project",
  "sessionFile": null,
  "model": { "provider": "openai", "modelId": "已配置的模型 ID" },
  "modelOverride": null,
  "thinkingLevel": null,
  "createdAt": "2026-11-18T01:00:00.000Z",
  "updatedAt": "2026-11-18T01:00:00.000Z"
}
```

`sessionFile` 在 Pi 进程建立持久化目标后变为 JSONL 路径。`runtime` 包含 Pi 消息、模型、thinkingLevel、isStreaming、isIdle、启用的工具、skills、promptTemplates（提示词模板）、扩展路径和会话统计。Pi 历史负责恢复上下文，读取快照不会产生新的模型请求。

TaskRecord 字段为 `id`、`sessionId`、`clientId`、`kind`、`text`、`status`、`error`、`createdAt` 和 `finishedAt`。kind 为 `prompt`、`continue` 或 `compact`；状态如下：

| 状态 | 含义 |
| --- | --- |
| `queued` | 已保存，等待会话进程执行 |
| `running` | 正在初始化或执行 Pi 操作 |
| `completed` | 执行结束，Pi 已空闲 |
| `aborted` | 排队任务被取消，或当前操作已中断 |
| `failed` | 初始化、provider 或执行失败，error 保留原因 |
| `interrupted` | server 重启发现原 running 任务，或 Pi 进程意外退出，无法确认执行完成 |

取消 queued 任务立即得到 aborted。取消 running 任务会记录取消请求：仍在初始化时，初始化结束后会在发送 prompt 前将任务结束为 aborted；已开始执行时向 Pi 发出中断。接口返回时可能仍是 running，应继续等待终态事件。取消已经结束的任务不会再次执行它。

错误响应为 `{"error":"具体原因"}`。无效输入为 `400`，认证失败为 `401`，来源或 Host 被拒绝为 `403`，找不到会话或任务为 `404`。已接受任务中的 Pi 错误通过 TaskRecord 和 `task.failed` 报告。

请求限制如下，长度按字符数计算；HTTP 请求体通常有 `4 MiB` 字节上限，超过后返回 `413`。工作区保存接口需要同时发送编辑前和编辑后的文本，单独使用 `12 MiB` 上限，文件本身仍限制为 `2 MiB`。

| 字段 | 限制 |
| --- | --- |
| `cwd` | 1–32768 字符，且必须是存在的绝对目录 |
| `clientId`、`model.provider`、`model.modelId` | 1–200 字符 |
| prompt 的 `text`、continue 可选的 `text` | 去除首尾空白后为 1–1000000 字符 |
| compact 可选的 `instructions` | 最多 100000 字符，允许空字符串 |
| prompt 的 `images` | 最多 8 张；每张为 `{type: "image", data: Base64, mimeType, assetId?}`，`mimeType` 仅限 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；图片与文本合计受请求体 `4 MiB` 上限约束；continue 和 compact 不接受图片 |

## 事件查询与服务器推送（SSE）

SSE（Server-Sent Events）通过持续打开的 HTTP 连接向客户端推送事件。客户端可用最后处理的事件 ID 重新连接，补回断开期间的事件。

| 方法与路径 | 查询或请求头 | 行为 |
| --- | --- | --- |
| `GET /sessions/:id/events` | `after=0&limit=500` | 返回 ID 大于 after 的事件，按 ID 升序 |
| `GET /sessions/:id/events/stream` | `after=0` 或 `Last-Event-ID` | 先重放已有事件，再投递新事件 |

`after` 是排他的非负整数游标；查询 limit 范围为 1–1000，默认 500。事件 ID 是数据库内递增序号，单个会话的 ID 不要求连续。SSE 同时给出查询 after 和请求头时，以查询 after 为准。

```sh
curl -N "$ECHORA_URL/sessions/$ECHORA_SESSION/events/stream?after=0" \
  -H "Authorization: Bearer $ECHORA_TOKEN"
```

每个 SSE 帧的 data 是完整 EventRecord：

```text
id: 42
event: task.completed
data: {"id":42,"sessionId":"session-uuid","taskId":"task-uuid","type":"task.completed","data":{"id":"task-uuid","sessionId":"session-uuid","clientId":"api-example","kind":"prompt","text":"列出主要文件。","status":"completed","error":null,"createdAt":"2026-11-18T01:00:00.000Z","finishedAt":"2026-11-18T01:00:01.000Z"},"createdAt":"2026-11-18T01:00:01.000Z"}

```

`task.*` 事件的 `data` 都是完整 TaskRecord；例如 `task.failed` 的 `data.status` 为 `failed`，`data.error` 保存失败原因。会话、任务与用量事件如下：

| 事件 | data 的主要内容 |
| --- | --- |
| `session.created` | SessionRecord |
| `session.ready` | Pi 的会话文件路径与选定模型 |
| `session.process_exited` | 进程退出的 `error` 原因 |
| `task.queued` / `task.started` | 当前 TaskRecord |
| `task.completed` / `task.aborted` / `task.failed` / `task.interrupted` | 终态 TaskRecord，含 `error` 和 `finishedAt` |
| `usage.recorded` | 原任务与 Pi 条目 ID、时间、provider、model 和完整 usage |

Pi SDK 事件和执行进程通知以 `pi.` 前缀保存，例如：

| 事件 | data 的主要内容 |
| --- | --- |
| `pi.message_update` | message 和 assistantMessageEvent；text_delta 中的 delta 为文本增量 |
| `pi.message_end` | 完成的 message |
| `pi.tool_execution_start` | toolCallId、toolName、args |
| `pi.tool_execution_update` | 工具执行中的更新 |
| `pi.tool_execution_end` | 工具结果和错误标志 |
| `pi.compaction_start` / `pi.compaction_end` | 上下文压缩过程 |
| `pi.auto_retry_start` / `pi.auto_retry_end` | Pi 自动重试过程 |
| `pi.agent_settled` | Pi 不再自动继续 |
| `pi.extension_error` | 扩展路径、事件名称与错误原因 |
| `pi.model_warning` | 模型自动选择或回退的说明 `message` |
| `pi.history_persisted` | worker 已读取会话文件，确认其中存在 user 或 assistant 对话条目；data 为 `{type: "history_persisted"}` |
| `agent.history_persisted` | 非 Pi 原生引擎确认原生会话上下文已建立持久化标识 |
| `agent.message_start` / `agent.message_update` / `agent.message_end` | 归一化文本增量、思考推理增量与完整消息条目（兼容 Codex / Claude Code / Antigravity） |
| `agent.tool_execution_start` / `agent.tool_execution_update` / `agent.tool_execution_end` | 归一化工具调用开始、增量输出/Diff 与完成状态 |
| `agent.plan_updated` | 原生引擎推送的执行计划步骤快照 |
| `agent.interaction_requested` / `agent.interaction_resolved` | 原生权限审批或提问请求及其响应结算（供 `/sessions/:id/interactions/:interactionId/respond` 使用） |
| `session.handoff` | 跨引擎或同引擎会话交接记录（`sourceSessionId`、`targetSessionId`、`sourceHarness`、`targetHarness`） |

`pi.agent_end` 之后还可能自动重试或压缩，客户端应依据 `task.*` 终态显示任务完成。重连时发送最后已处理的事件 ID，避免重复处理已展示内容。SSE 的 `: connected` 和 `: heartbeat` 是连接注释，不是持久化事件。

快照响应中的 `lastEventId` 可供随后订阅流使用。协议不承诺快照和该游标构成跨 Pi 进程的原子快照；需要精确重建对话记录的客户端应保存自己的最后处理游标，并对重放数据按事件 ID 去重。

## 用量 API

```sh
curl -fsS "$ECHORA_URL/usage?clientId=api-example" \
  -H "Authorization: Bearer $ECHORA_TOKEN"
```

`GET /usage` 必填 clientId，可传 `from` 和 `to`，使用带时区的 ISO 日期时间；两端均包含，from 必须早于或等于 to。例如 `from=2026-11-18T00:00:00Z`。响应按 provider/model 分组：

```json
[
  {
    "provider": "openai",
    "model": "已配置的模型 ID",
    "requests": 1,
    "input": 100,
    "output": 30,
    "cacheRead": 0,
    "cacheWrite": 0,
    "totalTokens": 130,
    "cost": 0.001
  }
]
```

任务用量属于提交任务时的 clientId。恢复或查看会话不会把原用量转给当前客户端；接续时的新任务归新提交端。用量由 Pi 归一化值记录，按 `sessionId:Pi 条目 ID` 去重，并保留原条目时间。

`requests` 是用量记录数，包含可能聚合多次调用的摘要和工具条目，不是严格的 HTTP 请求次数。摘要和工具条目缺少完整模型来源时归当时会话模型；跨模型扩展不能从这类聚合条目准确拆分。cost 沿用 Pi 的 provider 账单值或目录价格估算。

## 持久化与重启边界

默认 Echora 数据目录为 `~/.echora`：

| 内容 | 用途 |
| --- | --- |
| `server.json` | 当前 server 的连接信息，权限 `0600` |
| `server.log` | local 自动启动的 server 日志 |
| `client-id` | 默认 CLI 客户端 UUID，重启后保持一致 |
| `github-credentials.json` | 独立 GitHub API 凭据及传输/刷新偏好，权限 `0600`（不返回原始 token） |
| `server.lock.sqlite` | 数据目录的进程独占锁；文件保留，锁在 server 退出时自动释放 |
| `server.sqlite` 及 WAL 文件 | 会话索引（含 `harness`、`external_session_id`、`harness_config_json`）、任务、事件、用量（含 `harness`）、`github_links`、`board_items`、`image_assets`/`session_task_images`、定时任务调度表（含 `harness`）与 Worktree/同步验证表（`user_version = 15`） |
| `image-assets/<assetId>/` | 按资产 ID 隔离存放原图与合成图二进制文件，权限 `0600`（删除会话时清理独占目录） |
| `sessions/<sessionId>/` | Pi JSONL 历史和 runtime.log |

Pi 的 `agentDir` 独立保存认证、模型、settings 和全局资源，不与 Echora 会话存储混用。备份完整 Echora 数据时先停止 server，再复制数据目录；需要迁移认证时另外处理 Pi 配置目录。

server 在独立的 `server.lock.sqlite` 上保持 SQLite 独占事务，确保同一数据目录只有一个 server。正常退出、崩溃或被 SIGKILL 后，操作系统都会释放锁；可立即重新启动，无需等待锁文件过期。

退出 `local`、关闭事件流或断开客户端不会取消 server 内的工作。主动 stop server 会中断当前 Pi 操作并关闭执行进程。发生崩溃或强制退出后，SQLite 已提交的任务和事件保留；重启将原 running 任务标记为 interrupted，不自动重发原 prompt。已经执行的文件和 bash 副作用不会回滚。queued 任务在重启后继续按原会话顺序执行。

Pi 在第一条 user 或 assistant 消息出现后才实际创建 JSONL。worker 读回文件、确认其中存在对话条目后发送 `pi.history_persisted`，server 据此记录会话已有持久化历史。`pi.message_end` 早于 Pi 写入文件，因此不作为历史已落盘的证据。

没有对话的空会话可重新打开；已确认有持久化对话但 JSONL 丢失时返回真实错误。新进程恢复只包含 Pi 已完成持久化的消息和条目；尚在流式输出中的未完成片段不保证进入上下文，已写入的 SSE 事件仍可重放。

worker 在 Pi 历史中记录 taskId。若 Pi 已落盘用量而 server 在 SQLite 入库前崩溃，恢复会话时按原 taskId 补记。用量行与 usage.recorded 事件在同一 SQLite 事务中提交；恢复时也会补齐旧版本留下的缺失事件。唯一键去重保证查看和重连不重复计费。

## 当前阶段范围

当前支持 local server、Pi 与原生多 Coding Agent（`codex`、`claude-code`、`antigravity`）统一驱动与会话持久化、Echora Host MCP Bridge（`/mcp/host` 与 `echora mcp-host`）、原生交互式审批/提问（`/interactions/:interactionId/respond`）、文件工具与前台 bash、跨引擎 skills/MCP/扩展发现与同步、流式输出、上下文压缩、任务队列、历史恢复、多维度用量查询、定时任务、异构 Worktree 并行开发、GitHub Issue/PR 同步、统一看板与内置浏览器。

文件、命令和扩展以当前本机用户权限运行；OS sandbox 和命令授权规则、完整 TUI 扩展 UI、后台 bash、monitor、多 agent 编排、Web Search、自动化远端接入和手机端按路线图第 12–19 阶段推进（见 [完整功能路线图](feature-roadmap.md)）。

## 桌面工作区与独立讨论

Electron 主进程通过相同 Bearer API 访问本地 server，界面不直接持有 token。现有 CLI 请求保持兼容。桌面使用安装实例独立的 clientId；会话新增必填响应字段 `title`、`kind`、`parentSessionId`，旧数据库自动迁移，原会话归为 `orchestrator`。

| 方法与路径 | 请求或响应 |
| --- | --- |
| `POST /sessions` | 原有输入外可传 `title`、`kind`、`parentSessionId`、`harness`、`harnessConfig`；`kind` 默认 `orchestrator`，`harness` 默认 `pi` |
| `PATCH /sessions/:id` | `{title}`，去除首尾空白后 1–200 字符，返回更新后的 SessionRecord |
| `GET /tasks` | 所有会话的任务摘要，包含 `id`、`sessionId`、`kind`、`title`、`status`、`error`、`createdAt` 和 `finishedAt`。任务全文可通过 `GET /tasks/:id` 查询 |
| `POST /sessions/:id/handoff` | `side_chat` 未传 `targetHarness` 时 `{clientId,text}` 返回父会话新建 TaskRecord（`202`）；传入 `targetHarness`（`pi`/`codex`/`claude-code`/`antigravity`）时创建目标引擎新会话并可选派发首轮摘要任务，返回 `{session,task}`（`201`） |
| `GET /sessions/:id/workspace/tree?path=` | `{path,entries:[{name,path,kind}]}`；kind 为 `directory` 或 `file` |
| `GET /sessions/:id/workspace/search?q=` | `[{path,kind}]`，最多返回 50 项 |
| `PATCH /sessions/:id/workspace/file` | `{path,content,expectedContent}` 保存已有 UTF-8 文本。`expectedContent` 与原文件逐字比较，包括换行和 BOM。内容冲突时返回 `409`，worker 返回 `403` |
| `GET /sessions/:id/workspace/file?path=` | 文本 `{path,kind:"text",content}` 保留原文件的换行和 BOM。图片 `{path,kind:"image",mimeType,data,metadata?}` 的 data 为 Base64；可选 `?includeMetadata=1&deviceId=` 返回设备、Git worktree 与路径元数据 |
| `GET /workspace/search?cwd=&q=` | 用绝对项目目录搜索文件，可在创建会话前调用（支持 `?deviceId=` 与 `allowedRoots` 校验） |
| `GET /workspace/file?cwd=&path=` | 用绝对项目目录读取相对路径下的文件，可在创建会话前调用（支持 `?includeMetadata=1&deviceId=`） |
| `GET /sessions/:id/workspace/diff` | `{diff}`，相对 HEAD 的已跟踪文件改动 |
| `POST /sessions/:id/terminal` | `{command}`，返回新 TerminalRecord（202） |
| `GET /sessions/:id/terminal` | 该会话的 TerminalRecord 数组 |
| `POST /sessions/:id/terminal/:terminalId/stop` | 停止对应命令及进程树，返回当前 TerminalRecord |

`GET /models`（支持可选 `?harness=&deviceId=`）聚合已安装且已注册引擎的模型列表与 `byHarness` 分组（含 `effortLevels`/`defaultEffort` 推理强度档位，自动排除未安装引擎），`GET /sessions/search?q=` 使用 SQLite FTS5 按标题与消息正文搜索主会话（不含 `side_chat` 与 `worker`）。桌面端使用的其余工作区、图片资产、账号与 GitHub 接口：

| 方法与路径 | 请求或响应 |
| --- | --- |
| `GET /sessions/:id/conversation` | 重放后的对话历史 |
| `PATCH /sessions/:id/model` | `{provider, modelId, thinkingLevel?, explicit?}`，切换会话模型 |
| `POST /sessions/:id/delete` | 删除会话，返回 `{deletedIds}` |
| `GET /workspace/tree?cwd=&path=` | 创建会话前读取目录；`path=""` 为根，返回 `{path,entries}` |
| `GET /workspace/summary?cwd=` | 创建会话前统计文件与目录数量 |
| `PATCH /workspace/file` | `{cwd,path,content,expectedContent}`，创建会话前保存文本 |
| `GET /sessions/:id/workspace/summary` | 会话工作区的文件与目录统计 |
| `GET /workspace/worktrees?cwd=` / `GET /sessions/:id/workspace/worktrees` | 读取工作区或会话所属仓库的 Git worktree 列表（支持 `?deviceId=`） |
| `GET /workspace/commands?cwd=` / `GET /sessions/:id/commands` | 读取工作区或会话可用的内置 `/` 命令、原生引擎命令与跨引擎 `$` Skills / 提示词模板 / 扩展命令（支持 `?worktree=&harness=&deviceId=`） |
| `POST /images` / `PATCH /images/:id` | 创建或更新图片资产、标注与评论 |
| `GET /images?lookupKey=&deviceId=` | 按稳定查找键读取图片资产 |
| `GET /images/:id?deviceId=` / `GET /sessions/:id/images` | 读取图片资产或会话绑定列表 |
| `GET /account`、`POST /account/login*`、`POST /account/logout` | Pi 账号快照与 OAuth 登录流程 |
| `GET /github/accounts`、`POST /github/accounts/{token,import-gh,logout}` | GitHub 独立凭据管理 |
| `PATCH /github/preferences` | GitHub 传输方式（`auto`/`api`/`gh`）与自动刷新间隔 |
| `GET /github/inbox`、`/github/pull-request`、`/github/pull-request/diff`、`/github/issue` | GitHub 列表、详情与 diff |
| `POST /github/pull-request/action`、`/github/comment`、`/github/review/*` | GitHub 写操作、评论与评审 |
| `GET /github/links`、`GET /sessions/:id/environment` | 仓库生命周期与会话环境快照 |
| `POST /sessions/:id/github/links`、`.../:linkId/unlink` | 绑定或解除会话与 GitHub 条目 |

`orchestrator` 不设置父会话；`side_chat` 与 `worker` 必须指定一个 `orchestrator` 作为父会话，并使用相同的实际工作目录。`worker` 详情只读，用户 prompt、continue、compact 和终端运行/停止请求返回 `403`。角色与会话关系由 server 验证。

交接内容带讨论标题和会话 ID，提交到父会话队列。side chat 同时保存 `side_chat.handoff` 事件，data 为 `{targetSessionId,taskId,text}`。重命名保存 `session.updated` 事件。交接不会自动复制完整上下文，也不会向 worker 投递用户消息。

工作区路径使用相对会话 cwd 的路径，根目录为 `path=""`。实际路径和符号链接目标必须在项目内；文本文件上限 2 MiB，图片上限 32 MiB。搜索与目录统计跳过 `.git`、`node_modules`、`dist`，界面文件树也会隐藏这三类目录；搜索最多检查 10000 条目。非 Git 目录或没有 HEAD 的仓库无法读取 diff，返回明确错误。

桌面交互终端由 Electron 的 PTY 桥接管理，不使用下述逐条命令 API。

TerminalRecord 包含 `id`、`sessionId`、`command`、`status`、`exitCode`、`error`、`startedAt`、`finishedAt`。状态为 `running`、`completed`、`failed`、`aborted`。每会话最多运行一条终端命令，命令最长 16000 字符，累计输出上限 2 MiB；超限终止命令并记录失败原因。它是独立 shell 命令执行接口，stdin 关闭；每次运行从项目 cwd 启动，不保存 shell 状态。

终端通过所属会话的同一 SSE 流发送事件：

| 事件 | data |
| --- | --- |
| `terminal.started` / `terminal.exited` | 完整 TerminalRecord 与 `terminalId`（等于 id） |
| `terminal.output` | `{terminalId,stream:"stdout"或"stderr",chunk}` |
| `terminal.error` | `{terminalId,error}`，终止命令失败时报告原因 |

终端记录、输出与退出事件持久化保存。关闭桌面不会终止命令；server 关闭会停止其进程树，重启时将遗留 running 记录标为 aborted，并补写终态事件。

## GitHub 同步、独立凭据与会话环境（`apiVersion: 3`）

server 内置 `GitHubClient`、`GitHubCredentials` 与 `GitHubSyncService`，统一通过 Bearer API 与 SSE 对桌面及远端客户端提供 GitHub 数据同步、独立凭据管理与 `Issue → Session → PR` 生命周期追踪：

- **传输方式与凭据解析**：支持 `auto` / `api` / `gh` 三种偏好。`DirectGitHubApi` 直连 GitHub REST 与 GraphQL API，使用有界（500 条目）ETag 条件缓存并在写操作后按仓库失效；凭据支持 `github-credentials.json`（`0600`）、环境变量（`ECHORA_GITHUB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` / `GH_ENTERPRISE_TOKEN`）以及 `gh CLI` 导入，响应与报错严格脱敏，从不返回原始 token。
- **服务端环境变量**：支持 `ECHORA_GITHUB_TOKEN`、仅限服务端配置/测试夹具使用的 `ECHORA_GITHUB_API_URL`（覆盖 GitHub API 基础地址，拒绝从 HTTP 请求体传入）及 `ECHORA_GITHUB_POLL_MS`（覆盖轮询周期）。

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /github/accounts` | 可选 `?host=` | 各 GitHub host 的脱敏连接状态、`transport` 与 `autoRefreshSeconds` |
| `POST /github/accounts/token` | `{host?, token, label?}` | 校验 `/user` 后保存到 `github-credentials.json`，返回脱敏快照 |
| `POST /github/accounts/import-gh` | `{host?}` | 通过本机 `gh auth token` 导入并校验保存 |
| `POST /github/accounts/logout` | `{host?}` | 移除指定 host 的已存独立凭据 |
| `PATCH /github/preferences` | `{transport?, autoRefreshSeconds?}` | 更新接入方式与轮询周期并即时重排后台轮询 |
| `GET /github/inbox` | `?cwd=` | 返回当前项目所在 GitHub 仓库的 PR / Issue 列表 |
| `GET /github/pull-request` | `?cwd=&number=` | PR 详情、Checks、Commits、Review threads 与合并能力 |
| `GET /github/pull-request/diff` | `?cwd=&number=` | PR Unified Diff 文本 |
| `POST /github/pull-request/action` | `{cwd, number, action, method?}` | 执行 `merge` / `ready` / `draft` / `close` / `reopen` |
| `GET /github/issue` | `?cwd=&number=` | Issue 详情与评论列表 |
| `POST /github/comment` | `{cwd, kind, number, body}` | 发表 Issue 或 PR 评论 |
| `POST /github/review/submit` | `{cwd, number, event, body?}` | 提交 `APPROVE` / `REQUEST_CHANGES` / `COMMENT` 评审 |
| `POST /github/review/reply` | `{cwd, number, commentId, body}` | 回复指定行内评审评论 |
| `POST /github/review/thread` | `{cwd, threadId, resolved}` | Resolve 或 Unresolve review thread |
| `POST /github/review/request` | `{cwd, number, reviewers}` | 请求指定 reviewers |
| `POST /github/pull-requests` | `{cwd, title, body?, head?, base?, draft?}` | 从本地分支/Worktree 直接创建 GitHub PR 并关联生命周期 |
| `POST /github/pull-request/checkout-worktree` | `{cwd, number, deviceId?, worktreePath?, branchName?}` | 拉取 PR 头分支并检出到隔离 Worktree，自动关联 `github_links` |
| `GET /github/links` | `?cwd=` | 当前仓库全部活跃的会话生命周期绑定及 `stage` |
| `GET /sessions/:id/environment` | 可选 `?refresh=1` | 会话关联设备、Git 分支与脏文件数、仓库及 `links` 快照 |
| `POST /sessions/:id/github/links` | `{kind?, number?, urlOrRef?, ...}` | 关联 `#N` / GitHub URL；`worker` 会话返回 `403` |
| `POST /sessions/:id/github/links/:linkId/unlink` | 无 | 写入 `unlinked = 1` tombstone 解除绑定；`worker` 返回 `403` |

`GitHubSyncService` 在任务结束（`task.completed` / `failed` / `interrupted`）及后台自适应轮询（存在运行中 PR checks 时加速至 `15s`）中自动同步分支同名 PR 与 `Fixes/Closes/Resolves #N` 关联，并将变更通过 `session.github_updated` 事件写入对应会话的 SSE 流，由桌面或远端客户端实时刷新环境栏与代码评审详情。

## 图片资产与设备边界持久化（`apiVersion: 4`）

server 内置 `ImageAssetService`，在 `<dataDir>/image-assets/<assetId>/` 原子写入原图与合成图二进制（单文件上限 `48 MiB`，请求体上限 `64 MiB`，权限 `0600`），并在 SQLite `image_assets` 与 `session_task_images`（`user_version = 9`）中保存 `annotations` 矢量数组、`comments` 图钉列表及 `ImageSourceMetadata`（`origin`、`device`、`cwd`、`worktree`、`path`、`sourceUrl`）：

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `POST /images` | `{id?, lookupKey?, sessionId?, name, originalDataUrl, compositeDataUrl?, annotations, comments, metadata?, deviceId?}` | 首次创建或按 `id`/`lookupKey` 更新，始终保留最初的原图；`worker` 会话返回 `403` |
| `PATCH /images/:id` | `{sessionId?, name?, compositeDataUrl?, annotations, comments, metadata?, deviceId?}` | 更新可编辑矢量标注、评论与合成图；当 `annotations` 为空时将合成图还原为原图 |
| `GET /images` | `?lookupKey=&deviceId=` | 按唯一 `lookupKey` 读取原图、合成图及编辑图层详情（`ImageAssetDetail`） |
| `GET /images/:id` | 可选 `?deviceId=` | 读取指定资产详情（校验 `assetId` 格式、`deviceId` 与 `allowedRoots`） |
| `GET /sessions/:id/images` | 可选 `?deviceId=` | 返回 `{assets, taskImages}` 快照供会话历史、`@` 引用与侧面板重载恢复 |

- **设备策略与元数据**：`createServer({ device })` 支持配置当前服务端设备标识、名称、平台、模式与 `allowedRoots`；对带有 `deviceId` 的工作区与图片请求进行归属及根目录边界校验（不匹配或越界返回 `403`），并在读取带 `?includeMetadata=1` 的工作区图片及保存图片资产时解析 Git 主仓库、当前 `worktree` 根路径及分支元数据。
- **独占资源清理**：`POST /sessions/:id/prompts` 为带 `assetId` 的图片写入 `session_task_images` 绑定并关联会话；调用 `POST /sessions/:id/delete` 删除会话时，会同步清理不再被其他会话引用的独占 `<dataDir>/image-assets/<assetId>/` 目录。

## 定时任务调度与跨端通知（`apiVersion: 5`）

server 内置常驻 `SchedulerService`（`src/scheduler.ts`、`src/schedule-expr.ts`、`src/schedule-tool.ts`），与内置 `schedule` Pi 工具及桌面/远端界面共用同一 SQLite 持久化调度服务（`user_version = 10`，含 `scheduled_tasks`、`scheduled_task_runs`、`scheduled_notifications`）：

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /schedules` | 可选 `?mode=&status=&sessionId=&projectId=&source=` | 定时任务列表（`ScheduledTaskRecord[]`） |
| `POST /schedules/parse` | `{naturalLanguage?, rule?, timezone?}` | 解析中英文自然语言或结构化规则，返回 `ParsedSchedulePreview` 及后续预计执行时间 |
| `POST /schedules` | `{mode, prompt, clientId, harness?, rule?, naturalLanguage?, timezone?, sessionId?, cwd?, workspaceMode?, initialContext?, model?, ...}` | `201`，创建定时任务（`new_session` 可指定目标 `harness`）；`trigger` 模式仅允许绑定 `orchestrator` 会话（`worker`/`side_chat` 返回 `403`） |
| `GET /schedules/:id` / `PATCH /schedules/:id` | 更新规则、时区、上下文、模型或工作区配置 | `ScheduledTaskRecord` |
| `POST /schedules/:id/pause` / `resume` / `delete` | 无 | 暂停、恢复或删除定时任务（同步支持 `DELETE /schedules/:id`） |
| `POST /schedules/:id/run` | 无 | `202`，立即执行一次并返回 `ScheduledTaskRunRecord` |
| `GET /schedules/:id/runs` / `.../:runId` | 可选 `?limit=50` | 运行历史与结构化日志（`logs: [{timestamp, level, message}]`） |
| `GET /schedules/notifications` | 可选 `?unreadOnly=1&limit=50` | 跨端完成/失败通知列表 |
| `POST /schedules/notifications/:id/read` / `read-all` | 无 | 将单条或全部通知标记为已读 |
| `GET /schedules/stream` | 无 | 全局 SSE 推送 `schedule.{created,updated,deleted,run_started,run_updated,run_completed,run_failed,notification}` |

- **角色隔离**：Pi Worker 仅在 `sessionKind === 'orchestrator'` 时于内置 `schedule` 工具定义中暴露 `trigger` 模式；`worker` 与 `side_chat` 仅可见 `new_session`，且工具执行入口与 `SchedulerService` 均对 `trigger` 强制校验角色与目标会话类型。
- **常驻与重启恢复**：关闭客户端窗口不影响定时任务触发；server 重启后自动校验遗留 `running` 运行记录并重新装载所有 `active` 任务的定时器。

## Worktree 并行开发、并行 Worker 与跨设备同步（`apiVersion: 6`）

server 内置 `WorktreeService`（`src/worktree.ts`、`src/worktree-worker-tool.ts`），使用 SQLite（`user_version = 11`，`device_worktree_configs`、`worktrees`、`worktree_syncs`）持久化按设备的 Worktree 默认目录、Worktree 元数据/保留标记与跨设备同步验证记录：

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /worktrees/config` / `PATCH /worktrees/config` | `?deviceId=` / `{deviceId?, defaultRoot?, branchPrefix?}` | 查询或更新设备默认 Worktree 根目录（受 `allowedRoots` 约束）与分支前缀 |
| `GET /worktrees/refs` | `?cwd=&deviceId=` | 返回本地分支、远端分支与近期 commit 列表供基准版本选择 |
| `GET /worktrees` / `POST /worktrees/list` | `?cwd=&deviceId=` / `{repoPaths?, deviceId?}` | 汇总仓库全部 Worktree 的设备、分支、路径、改动、ahead/behind、保留状态与关联会话/任务 |
| `GET /worktrees/inspect` | `?path=&deviceId=` | 查询单个 Worktree 实时详情 |
| `POST /worktrees` | `{repoPath, mode?: 'create'\|'reuse', baseRef?, branchName?, worktreePath?, reusePath?, ...}` | `201`，按基准分支/commit、自定义分支名与完整目录创建，或复用已有 Worktree |
| `GET /worktrees/diff` | `?path=&scope=uncommitted\|unstaged\|staged\|base&baseRef=` | 获取指定范围的统一 Diff 与变更文件列表 |
| `POST /worktrees/commit` | `{path, message, files?, stageAll?, deviceId?}` | 暂存并提交 Worktree 改动 |
| `POST /worktrees/merge` | `{path, targetBranch, strategy?: 'merge'\|'squash'\|'rebase'\|'ff-only', removeAfter?, deleteBranch?, commitMessage?}` | 合并分支（冲突时自动回滚并返回 `409`），可选移除 Worktree 与源分支 |
| `PATCH /worktrees/retention` | `{path, retained, deviceId?}` | 标记保留或取消保留 Worktree |
| `POST /worktrees/remove` | `{path, force?, deleteBranch?, deviceId?}` | 移除隔离 Worktree（拒绝主仓库，未传 `force` 时保护脏工作区与已保留工作树） |
| `POST /worktrees/sync/export` | `{path, strategy: 'commit'\|'patch', baseRef?, includeUntracked?}` | 导出 Git Commit Bundle 或二进制安全 Patch（含未跟踪文件） |
| `POST /worktrees/sync/import` | `{repoPath, payload, targetBranch?, worktreePath?, reusePath?}` | 在目标设备独立导入 Commit Bundle（校验同版本 SHA）或应用 Patch 到隔离 Worktree |
| `POST /worktrees/sync/verify` | `{path, command, timeoutMs?}` | 在目标设备同步后的 Worktree 中执行验证命令并捕获退出码与输出 |
| `GET /worktrees/sync/records` / `POST /worktrees/sync/records` | `?sourcePath=&commit=&limit=` | 查询或持久化跨设备同步与跨平台验证记录 |
| `GET /sessions/:id/workers` | 无 | 列出 `orchestrator` 会话下的全部并行 Worktree Worker 及其任务与 Worktree 状态 |
| `POST /sessions/:id/workers` / `/workers/batch` | `{title?, prompt, clientId, harness?, harnessConfig?, worktreeMode?, baseRef?, branchName?, worktreePath?, reusePath?}` | `201`，将并行 `worker`（支持同构或异构 `harness`）绑定到隔离 Worktree 并派发执行（用户直接向 `worker` 发送 prompt 仍返回 `403`） |
| `POST /sessions/:id/workers/:workerId/stop` / `collect` | `{handoffToOrchestrator?, clientId?}` | 停止并行 Worker 或汇总其结果/改动统计并可选交接回主会话 |

## 多 Provider 订阅 / API 管理与多维 Token 用量统计（`apiVersion: 7`）

server 升级 `Accounts`（`src/account.ts`）与 SQLite 用量归属表结构（`user_version = 12`）：

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /account` | 无 | 返回脱敏 `AccountSnapshot`，包含 `login`、`loginTarget`、`device`、`defaultProvider`、`defaultModel`、已配置账号/凭据列表 `profiles`（含环境变量凭据）与全量 `providers` 目录 |
| `POST /account/login` | `{providerId?, profileId?, profileName?, setAsDefault?}` | 启动指定 Provider 的 OAuth / 订阅登录（默认 `openai-codex`），支持 `auth_url`、`device_code` 及 `select`/`manual_code`/`text`/`secret` 交互提示 |
| `POST /account/login/respond` / `cancel` | `{id, promptId, value}` / `{id}` | 提交交互输入或取消进行中的 OAuth 授权 |
| `POST /account/api-key` | `{providerId, name?, apiKey?, env?, profileId?, activate?, setAsDefault?}` | 保存或更新指定 Provider 的命名 API Key / 环境变量配置（`0600` 持久化至 `echora-auth-profiles.json` 并按需写入 `auth.json`），返回脱敏快照 |
| `POST /account/profiles/activate` | `{profileId, setAsDefault?}` | 切换指定 Provider 的当前生效配置并即时刷新 `ModelRuntime` |
| `POST /account/profiles/remove` | `{profileId?, providerId?}` | 移除凭据配置；若为当前生效凭据同步从 `auth.json` 注销 |
| `POST /account/logout` | `{providerId?, profileId?}` | 退出当前登录态并保留配置项以便重新登录（不传参默认注销 `openai-codex`） |
| `POST /account/default` | `{providerId, modelId?}` | 更新 `<agentDir>/settings.json` 中的默认 Provider 与默认模型 |
| `GET /usage/report` | 可选 `?clientId=&from=&to=&deviceId=&agentRole=&harness=` | 返回 `UsageReport`，包含总览、按 `provider + model`、按 `harness`（`byHarness`）、按 `agentRole`（`orchestrator`/`worker`/`side_chat`/`scheduled`）、按 `deviceId`、按 `clientId` 及按跨端会话族 `rootSessionId` 的完整明细；桌面主进程自动汇总本机与所有已连接远端设备 |

## Custom 资源管理：Skills、MCP 与 Extensions（`apiVersion: 8` / 跨引擎升级 `apiVersion: 11`）

server 内置跨引擎 `CustomResourceService`（`src/custom.ts`），按执行设备、`harness`（`universal` / `pi` / `codex` / `claude-code` / `antigravity`）及 `global` / `project` 作用域统一管理 Skills、MCP 服务器、Extensions/Plugins/Hooks/Rules 与提示词模板，校验 `deviceId` 与 `allowedRoots` 权限并在变更后等待回收全部关联引擎的空闲 Worker 进程（`recycleIdleWorkers()`）：

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /custom/resources` | 可选 `?cwd=&harness=&deviceId=` | 返回 `CustomResourcesSnapshot`，包含执行设备信息、`agentDir`、`cwd`、跨引擎 Skills（按 `realpath` 去重与 `syncedHarnesses`）、MCP 服务器（含 Codex `config.toml`、Claude `.claude.json`/`.mcp.json`、Antigravity `mcp_config.json`，敏感值严格脱敏）、Pi Extensions 与原生只读 Plugins/Hooks/Rules、Prompt Templates 及诊断列表 |
| `GET /custom/skills/content` / `PATCH /custom/skills/content` | `?path=&cwd=&deviceId=` / `{path, content, cwd?, deviceId?}` | 读取或保存指定技能的 `SKILL.md` 内容并同步更新非符号链接副本（只读包技能返回 `403`） |
| `POST /custom/skills/create` / `import` / `POST /custom/skills/sync` | `{scope, name, description, content, harness?, syncTargets?, ...}` / `{scope, source, ...}` / `{path, targets, scope?, cwd?}` | 新建或导入技能并在指定引擎目录间创建安全符号链接同步（`.pi/skills`、`.agents/skills` / `~/.codex/skills`、`.claude/skills`、`.agent/skills` / `~/.gemini/antigravity/skills`），或将既有技能同步到多个目标引擎 |
| `POST /custom/skills/update` / `toggle` / `remove` | `{path, cwd?}` / `{path, enabled, scope?, cwd?}` | 从本地源/Git 仓库/Pi 包拉取更新，或按引擎目录启停与移除技能 |
| `POST /custom/mcp/servers` / `PATCH /custom/mcp/servers/:name` | `{name, scope, transport: 'stdio'\|'http', command?, args?, cwd?, env?, url?, headers?, exposure?, description?, timeout?, enabled?, projectCwd?}` | 保存全局（`0600`）或项目 `mcp.json` 配置（随新会话自动注入 Codex/Claude/Antigravity 进程），敏感 env/header 脱敏并支持 `keepExisting: true` 保留原值 |
| `POST /custom/mcp/servers/:name/toggle` / `remove` / `POST /custom/mcp/servers/:name/sync` | `{enabled, scope, cwd?}` / `{scope, cwd?}` / `{scope?, targets, cwd?}` | 启停、移除或将 Echora 托管的 MCP 配置同步写入 Codex `config.toml`、Claude `.mcp.json` / `~/.claude.json` 与 Antigravity `mcp_config.json` |
| `POST /custom/mcp/servers/:name/test` | `{scope?, harness?, cwd?, deviceId?}` | 在当前执行设备上离线/直连实测 stdio 或 HTTP MCP 服务器，返回延迟、版本、说明及可用工具列表与 Schema |
| `POST /custom/extensions/install` / `update` / `toggle` / `remove` | `{scope, source, cwd?}` / `{id, scope?, enabled?, cwd?}` | 安装/更新/启停/卸载 Pi 扩展（原生 Codex/Claude/Antigravity 插件、Hooks 与规则为只读展示，写操作返回 `403`） |
| `GET` / `PATCH /custom/templates/content`、`POST /custom/templates/create` / `remove` | 提示词模板读写、新建与移除 | 管理全局与项目 `.pi/prompts` 模板文件 |

## 统一看板 API（`apiVersion: 10`）

看板工作项与五列生命周期由 `BoardService`（`src/board.ts`）聚合；`board_items` 通过外键关联本地会话、Worktree、GitHub link 与定时任务。

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /board/snapshot` | `?projectId=&deviceId=&includeArchived=1&repoPaths=` | 聚合工作项、会话/任务、Worker 计数、Worktree 与 GitHub 生命周期 |
| `GET /board/stream` | SSE | `board.item_updated` / `board.item_deleted` 实时事件 |
| `POST /board/sync-github` | `{repos: [{cwd, projectId?}]}` | 同步指定仓库的 GitHub Issue/PR 到看板工作项，返回各仓库同步结果 |
| `POST /board/queue/run-next` | `{projectId?, clientId?, cwd?}` | `202`，从待执行队列选取并派发下一项任务 |
| `POST /board/items` | `{title, projectId?, notes?, priority?, draftConfig?, githubImport?, ...}` | `201`，创建工作项或从 GitHub Issue/PR 导入 |
| `PATCH /board/items/:id` | 属性、列覆盖、置顶、审阅标记等 | 更新工作项；`markReviewed` 写入 `review_seen_at` |
| `POST /board/items/reorder` | `{entries:[{id, sortOrder}]}` | 批量更新看板列内排序 |
| `POST /board/items/:id/dispatch` | `{clientId, prompt?, harness?, environment?, deviceId?, worktree..., model?...}` | 原子准备 Worktree、按指定 `harness` 创建会话并提交任务 |
| `DELETE /board/items/:id` | `?mode=archive\|delete&removeWorktree=&deleteBranch=&forceWorktree=` | 归档/删除工作项；会话派生卡片以归档 tombstone 隐藏 |

## 原生多 Coding Agent 与 Echora Host MCP Bridge（apiVersion: 11）

server 默认通过 `registerDefaultDrivers()` 注册 `pi`、`codex`、`claude-code`、`antigravity` 四套驱动与探测探针，并提供统一引擎发现、登录引导、限额查询、交互响应与宿主 MCP 工具桥接：

| 方法与路径 | 请求内容或查询 | 响应与说明 |
| --- | --- | --- |
| `GET /harnesses` | 可选 `?deviceId=` | 列出四套引擎的 `HarnessDescriptor[]`（安装状态、版本、认证状态、能力矩阵、账号摘要、`rateLimits` 与 `loginGuide`） |
| `POST /harnesses/:id/check` | `{executablePath?, deviceId?}` | 实时重新探测指定引擎 CLI 路径、版本、认证状态与配额（不提取 OAuth Token、不修改用户原生配置文件） |
| `POST /harnesses/:id/login` / `logout` | `{method?, deviceId?}` / `{deviceId?}` | 返回原生 CLI 登录/登出指令引导与当前状态（`codex login` / `claude auth login` / `agy acp --login`），并触发该引擎空闲 Worker 回收 |
| `GET /harnesses/:id/rate-limits` | 可选 `?deviceId=` | 查询指定引擎的用量限额快照（`rateLimits`）与账号摘要（`account`） |
| `POST /sessions/:id/interactions/:interactionId/respond` | `{decision?: 'allow'\|'allow_session'\|'deny'\|'cancel', answers?, updatedInput?, reason?, clientId?, deviceId?}` | 向处于阻塞等待中的原生驱动（Codex / Claude Code / Antigravity）回传权限审批或用户输入结果 |
| `POST` / `GET` / `DELETE /mcp/host` | MCP JSON-RPC 2.0（携带会话专属短效 Bearer Token） | Echora Host MCP Bridge（Streamable HTTP + `echora mcp-host` stdio 代理），按调用会话角色隔离提供 `schedule`、`worktree_worker` 与 `browser` 工具 |
