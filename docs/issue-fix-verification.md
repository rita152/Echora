# 问题修复与验证记录

> **历史记录**：本文记录 2026-11-18 的修复与验证结果，测试数量为当时快照；当前行为与测试数以代码和最新输出为准。

2026-11-18（Asia/Shanghai）。本记录区分修复前核对与新增回归证据，测试通过表示列出的场景已在本地实际运行。

最终覆盖 24 个唯一问题：3 个 P1、14 个 P2、7 个 P3；P3-7 分别记录 HTTP 与 CLI。运行结果：`npm run check` 通过、`npm run build` 通过、`npm test` **55/55 通过**。另启动构建后的 CLI/server，实际核对 `/health` 的 SDK 版本与安装包一致，已认证未知路由返回 `404` 和单一 `{error}` 字段，并通过 `/shutdown` 正常退出。

## 运行时与持久化

| 问题 | 修复前真实验证 | 修改与回归证据 |
| --- | --- | --- |
| P1-1：worker 崩溃消耗后续队列 | 用真实 Pi 执行挂起的模型回复，预先提交两条后续任务，再 SIGKILL worker；第一条 interrupted，第二条也直接 interrupted，模型没有收到后续请求。新增回归先失败。 | WorkerClient 先标记不可用再拒绝当前调用，Runtime 只复用可用实例，并等旧进程确实退出后再创建新实例。相同回归中当前任务 interrupted，预排队的两条都 completed，模型共收到三次请求。另用断开 IPC、忽略中断的慢扩展工具验证新旧 worker 不会同时写同一 JSONL。 |
| P1-3：unknown/unknown 被持久化 | 空 agentDir 并清除 provider 环境变量，真实 worker 的 ready.model 为 unknown/unknown；prompt 报无 API key，再以其模型初始化报 Unknown Pi model。 | 未选中真实模型时初始化失败，保留 model_warning 原因，不发送占位 ready。之后配置模型可继续用原 session ID；也处理旧版写入的占位配置。真实 worker 回归覆盖失败后配置、重新初始化与提交任务。 |
| P2-1：初始化期间 abort 等待 | 真实 session_start 扩展阻塞初始化后发送 HTTP abort；500ms 内没有响应，释放扩展后才返回。修复前回归因等待初始化失败。 | 取消请求只记下任务 ID，并仅向已准备好的 worker 发送中断；drain 在发送 prompt 前检查取消。真实 HTTP 回归立即得到 200，最终 aborted，模型请求数为零。 |
| P2-2：初始化错误误报 interrupted | 创建会话后删除 cwd，再提交 prompt；真实 spawn ENOENT，任务状态为 interrupted。 | 仅已派发命令遇到进程故障才使用 WorkerTaskInterruptedError；初始化或发送前失败保持 failed。回归核对 failed 和真实 spawn ENOENT 原因。 |
| P2-3：坏 IPC 消息杀死 server | 隔离父进程中真实 WorkerClient 接收 null 后，抛未捕获 TypeError，父进程 exit 1；未知类型和缺字段消息未被解析而拖到初始化超时。 | IPC 入口用 schema 解析完整 envelope 和用量字段；解析失败或事件处理失败只使该 worker 不可用，保留 cause。四项真实子进程回归覆盖 null、缺 event、未知 type、坏 usage；独立 server 回归发出引用未知 taskId 的 usage，快照返回错误而 /health 仍正常。 |
| P2-4：用量行和事件分开提交 | 在真实 server 的 insertUsage 返回后、appendEvent 前执行 SIGKILL。重启并恢复会话后，/usage 有一条记录，usage.recorded 数为零。 | 用量行与事件在同一 SQLite 事务中提交，提交后才通知订阅者。相同 SIGKILL 回归重启后恰好一条用量和事件；额外制造旧版“行存在、事件缺失”的数据库状态，确认恢复会补齐事件且不重复计费。 |
| P2-5：message_end 被当作落盘证明 | session_start 扩展发送 custom message，真实 worker 发出 message_end，但目标 JSONL 不存在；按原 hasHistory=true 重启报 missing history。 | worker 读回实际 JSONL，确认 user/assistant 条目后才发送 history_persisted；Store 使用此事件或旧用量行判断历史。真实 worker 回归验证 custom-only 会话可重复打开，Store 回归验证 message_end 单独存在时不算已持久化历史。 |
| P2-6：崩溃后锁需过期 | SIGKILL IPC ready 中报告的真实 server PID，立即启动第二个真实 server，第二个进程 exit 1，原因为 ELOCKED。 | 独立 server.lock.sqlite 的独占事务持有操作系统锁。相同真实 SIGKILL 回归无需删除锁即可重启，running 任务变 interrupted，queued 任务完成；已有测试继续确认两个活动 server 不能同时取得同一目录。 |
| P2-9：零字节/header-only 会话恢复 | 真实 worker 打开零字节文件后报 session ID mismatch，文件被 SDK 写成随机 ID header；header-only 文件请求 test 模型，却被 settings 默认 other 替换。 | 打开前检查空文件；没有已知历史时以原 ID 创建新目标。模型是否从历史恢复取决于是否存在真实对话。回归覆盖零字节、header-only、选定模型保留，以及已知历史被清空时明确失败。 |
| P2-10：缺真实 server 崩溃回归 | 核对原测试只用 app.close 或 /shutdown 正常关闭，未杀真实 server；新增真实 SIGKILL 回归先因旧锁失败。 | 新测试 fork server，通过 IPC 核对 server.pid 等于被杀进程 PID；真正 SIGKILL 后立即重启，分别验证 interrupted 与 queued 续跑。 |
| P2-11：缺初始化期间取消回归 | 原 HTTP abort 只取消 queued；CLI 测试在模型输出后取消。新增阻塞真实扩展的回归先因 abort 等待失败。 | 回归在 session_start 阻塞窗口取消，检查 HTTP 及时响应、终态 aborted、模型从未收到 prompt。 |
| P2-12：缺运行中 worker 崩溃回归 | 原 worker SIGKILL 仅用于初始化测试清理；新真实运行中 SIGKILL 测试先因后续队列 interrupted 失败。 | 模型挂起期间预排队两条任务并杀实际 worker；同时验证第一条 interrupted、后续两条 completed、没有重发原任务。 |
| P3-4：health 版本硬编码 | 临时将安装包元数据 version 改为 1.5.99-probe 后请求真实 /health，仍返回 1.5.2；验证后恢复原安装包文件。 | server 从实际安装的 SDK package.json 读取版本，健康响应使用该值；构建后的服务也核对安装版本与响应一致。 |
| P3-5：未知路由错误形状不同 | 已认证请求 /unknown，真实响应为 Fastify 的 message/error/statusCode 三字段。 | 注册 not-found handler，保留 404 并统一返回单一 error 字段；修复后真实 HTTP 再次核对。 |

## CLI

| 问题 | 修复前真实验证 | 修改与回归证据 |
| --- | --- | --- |
| P1-2：恢复跟随跳过其他任务终态 | 真实 CLI 子进程恢复运行中 A 与排队 B；跟随 A 时本地 HTTP 服务先发 B 的 aborted，再发 A 的 completed。CLI 六秒后仍卡在 Following B，本次 prompt 未提交。 | 共享游标同时保存其他任务终态，跟随后续任务时直接处理。相同回归完成 B 跟随并提交本次 prompt，客户端正常退出。 |
| P2-7：显式空参数写入 cwd | 旧 CLI 在临时 cwd 中传空 --data-dir，未拒绝而将目录用于状态文件；空 agent-dir/client-id 同样进入默认/解析路径。 | 在 CLI 入口拒绝显式空或只有空白的路径、标识和端口。真实子进程回归分别验证 data-dir、agent-dir、client-id 返回一行错误。 |
| P2-8：空/部分 client-id 破坏后续启动 | 将 client-id 截断为空，连续两次真实 CLI 启动都输出 Zod issue JSON，文件仍为空。 | 完整临时文件写完后原子 rename，创建/修复在同一短锁中重读并串行完成。回归用空文件和多个并发 CLI 验证获得同一个完整 UUID；已有 UUID 直接读取。 |
| P3-1：参数和状态错误泄露堆栈 | 真实 CLI 的 status --bogus、local --cwd 缺值输出 node:internal 堆栈；坏 server.json/client-id 输出解析详情 JSON。 | parseArgs 移入 main 的错误处理范围；连接文件格式错误转成含文件路径的一行说明，坏 UUID 在锁内修复。真实子进程回归核对没有堆栈或原始 issue 数组。 |
| P3-6：旧 server.json 只报 fetch failed | 给真实 CLI 指向已无监听者的有效本机地址，status 输出 fetch failed 且旧文件保留。 | 仅对 ECONNREFUSED 清理仍匹配 token 的连接文件，并说明服务已停止及重新启动命令；status/list/stop 分别回归。 |
| P3-7：缺 /continue、/compact 映射回归 | 核对原 CLI 测试未执行两个斜杠命令；新增改前真实 CLI 探针确认映射本身有效。 | 回归执行两个命令，核对路径、clientId、continue.text、compact.instructions。真实模型 CLI 集成继续覆盖流式输出、恢复与中断。 |

并发 local 启动也进行了改前验证：两个客户端同时启动时，一个会收到 Local server exited (1)。修复仅在子进程明确报告 ELOCKED 时短暂等待并认证已有 endpoint；真实并发回归确认两个客户端复用同一 daemon。空闲 Ctrl+C 回归确认只退出聊天，daemon 保持运行。

## 协议、文档与测试覆盖

| 问题 | 修复前验证 | 修改与回归证据 |
| --- | --- | --- |
| P2-13：SSE 覆盖不足 | 阅读原 `test/server.test.ts`，重放测试只追加两条事件，使用 Last-Event-ID 后仅验证第二条；没有跨 100 条批次、查询优先级、打开流后的新事件与 drain 场景。 | `test/server-contracts.test.ts` 用真实 HTTP 连接重放 210 条事件，穿插其他会话事件，验证顺序和完整性；同时传入有效 `after` 和非法 Last-Event-ID，确认查询参数优先；重放后再发布事件，确认实时投递。另一测试控制一个输出阻塞点，确认阻塞时不继续写入，drain 后原有 105 条及阻塞期间的新事件完整送达。 |
| P2-14：用量断言不足 | 阅读原端到端测试，只断言 requests 和 totalTokens；fixture 原先固定返回缓存读取 5、缓存写入 0，无法检出缓存写入映射遗漏。 | 扩展 fixture 的可选 usage，默认回复保持原值。真实 Pi 回复指定 prompt 30、output 10、缓存读取 5、缓存写入 7；模型价格为 input 1、output 2、cacheRead 0.1、cacheWrite 3。HTTP 测试核对归一化 input 18、output 10、cacheRead 5、cacheWrite 7、totalTokens 40、cost 约 0.0000595、provider/model、usage.recorded 的任务归属和字段。以记录时间同时作为 from/to，验证两端包含；前后各偏移 1ms 验证排除；from 晚于 to 返回 400。 |
| P3-2：术语未解释 | 搜索并阅读文档，原文直接使用 JSONL、SSE、steering、transcript；这些词承担历史格式、事件连接与排队语义说明，没有首次解释。 | `local-server.md` 与 `pi-sdk-research.md` 在首次出现处解释 JSONL、SSE 和 steer/followUp；将 transcript 改为“对话记录”。结合真实事件连接与历史恢复测试核对描述。 |
| P3-3：任务事件示例缺字段 | 真实 Pi 完成任务后读取事件，`task.completed.data` 与任务查询返回的完整 TaskRecord 相同，原文档却写成空对象。 | 新增回归直接断言 `task.completed.data` 与终态 TaskRecord 深度相等；文档示例补齐任务字段，并说明 failed 事件通过 data.error 提供原因。 |
| P3-7：HTTP compact 缺覆盖 | 原 `pi-worker.test.ts` 直接调用 worker compact，原 HTTP 测试没有发送 `/sessions/:id/compact`；CLI 命令映射由另一组测试负责。 | 新增 HTTP 回归检查 202 响应的 kind 和 instructions 映射、最终 completed、`pi.compaction_end` 事件，并读取实际 JSONL 确认存在 compaction 条目。 |

本组执行结果：`npx tsx --test test/server-contracts.test.ts` **5/5 通过**；`npm run check` **通过**。这五个测试同时覆盖下表列出的协议边界与自动重试证据。

## 文档一致性补全

| 缺口 | 验证与更新 |
| --- | --- |
| 核实日期不一致 | 对照路线图与 SDK 调研，原路线图写 2026-11-17、调研写 2026-11-18。路线图改为链接调研的版本来源段落，核实日期只维护一处；锁定版本仍为 1.5.2。 |
| 事件表缺项 | 对照 runtime 发布的事件、worker 的初始化事件与真实任务事件记录，补入 session.ready、session.process_exited、pi.model_warning；同时列出任务各终态和 usage.recorded 的 data。新增的 pi.history_persisted 也已记录，并说明它来自实际 JSONL 检查。 |
| 快照缺少 promptTemplates | 真实 `GET /sessions/:id` 返回的 runtime.promptTemplates 为数组，新增协议测试对此断言；文档补上字段及“提示词模板”含义。 |
| 参数表缺少 --port | 对照 CLI 参数解析及自动启动 server 的参数传递，补上 serve/local 的端口用途、默认 0 和复用已有 server 时沿用原端口。 |
| 请求限制未记录 | 对照入口 schema 后通过 HTTP 实际提交超长 cwd/provider/model/clientId/prompt/continue/compact，均返回 400；超过 4MiB 的 JSON 请求体返回 413，响应仍为 `{error}`。文档增加完整限制表。 |
| 空闲 Ctrl+C 未说明 | 对照 CLI 空闲时关闭输入的处理，并由 CLI 回归在空闲时发送 SIGINT，核对客户端正常退出且 daemon PID 不变；README 和协议文档补上空闲时退出聊天。 |
| 自动重试缺事件证据 | 原 Pi 与 HTTP 集成设置都禁用了 retry。新增测试启用一次重试，本地模型先返回“429 rate limit exceeded”错误，后返回正常文本；真实 Pi 发出 auto_retry_start、auto_retry_end，后者 success 为 true，两者都先于 task.completed，模型共收到两次请求。 |
| 崩溃后的目录锁说明 | 协议文档与 SDK 调研记录独立 server.lock.sqlite 的独占事务，以及退出后由操作系统释放锁的行为。锁相关的真实 SIGKILL 回归由运行时修复部分记录。 |
| 已落盘历史的判定 | 对照 worker 实际读回 JSONL 的实现和 Store 查询，文档明确 message_end 不是落盘证据；pi.history_persisted 和既有用量记录用于确认历史存在。Pi worker 与 Store 的历史恢复回归由持久化修复部分记录。 |
