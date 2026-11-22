# Echora 未提交改动审查报告

> **历史快照**：本文记录 2026-11-19 未提交改动树的审查结果，部分高优先级问题此后已修复，仅作审计记录保留。当前行为请以代码和最新文档为准。

> 审查日期：2026-11-19  
> 审查范围：`git status` 中全部未提交改动，包括 19 个修改文件，以及新增的 `desktop/`、`renderer/`、`scripts/`、`src/account.ts`、`src/conversation.ts`、`src/terminal.ts`、`src/workspace.ts` 和对应测试、构建配置。  
> 基线：`npm run check` 通过；`npm test` 的 136 个测试全部通过；`npm run test:desktop` 在本机直接运行会因继承 provider 环境变量失败（见 M-37），清除这些变量后通过。

## 结论摘要

本轮共确认 **63 条唯一问题**：高优先级 5 条、中优先级 37 条、低优先级 21 条。原始审查有 67 条发现通过对抗性复核（其中 3 条来自补充复核），另有 3 条候选被驳回；67 条中 11 条是同一根因的重复上报，按根因合并后为 56 条唯一问题。再加 7 条人工补充项（3 条运行复现、4 条代码路径确认），合计 63 条。

| 级别 | 数量 | 说明 |
| --- | ---: | --- |
| 高 | 5 | 整窗崩溃、静默数据丢失或桌面启动后整体不可用 |
| 中 | 37 | 特定操作下功能失败、数据被改写、服务阻塞或测试失去保护 |
| 低 | 21 | 边缘输入、工具链、性能或交互问题 |

验证方式包括：真实 Electron 45 端到端复现、HTTP `app.inject` 请求、git 命令验证、真实 Pi worker 测试、并发调用压测，以及子代理对代码路径的独立复核。标为“代码路径确认”的补充项没有单独运行复现，但代码路径直接可读。

## 高优先级

### H-1. 并发保存都通过 conflict 检查后互相覆盖，静默丢失一次编辑

- **严重度**：高（high）
- **类别**：race
- **位置**：`src/workspace.ts:125`
- **验证**：2 位独立复核者确认；复核中直接并发调用 workspaceSave 1761/5000 轮出现双方成功，真实 HTTP 并发 PATCH 48/200 轮双方返回 200；复核置信度 high。
- **来源**：原始审查：workspace-terminal-account；原始发现编号 #1

**触发/影响**：两个客户端（例如两个桌面实例、CLI 与桌面，或同一 server 的多客户端）同时对同一文件调用 PATCH /sessions/:id/workspace/file，并携带相同的 expectedContent。两个请求都能在对方执行 rename 之前完成第二次 workspaceFile 读取和比较，因此都不会返回 409；随后两个 rename 依次执行，后一个覆盖前一个，而两个请求都返回 200 和各自写入的内容。

**证据**：直接并发调用 workspaceSave(cwd, 'note.txt', A, 'base') 和 workspaceSave(cwd, 'note.txt', B, 'base')，5 轮中有 2 轮两个 Promise 都 fulfilled，最终文件只保留 A 或 B 中的一个，另一份编辑无任何提示地丢失。代码在 123 行 await 重读内容、124 行比较、125 行 rename，三步之间没有按目标文件路径的互斥；Fastify 并发处理请求，server 端也没有保存队列。

**修复建议**：按 realpath(target) 维护进程内保存互斥（Map&lt;string, Promise&gt; 串行化），把“重读内容、比较 expectedContent、rename”放进同一临界区，第二个并发保存应返回 409；或用锁文件/原子 CAS 替代。外部进程写入仍只能做最终内容比较，但至少本 server 内的并发保存不能再互相覆盖。

### H-2. 复用旧版本 server 时只探测 /sessions，没有 API 版本校验，桌面会在启动阶段不可用

- **严重度**：高（high）
- **类别**：contract-mismatch
- **位置**：`desktop/server-launcher.ts:24`
- **验证**：2 位独立复核者确认；复核者用基线 30a6bb5 的真实 server 实测：采用后 GET /tasks 404、POST /sessions 因 title 字段 400；置信度 high。
- **来源**：原始审查：desktop-main、integration-docs；原始发现编号 #2、#41

**触发/影响**：用户先运行基线 CLI（或旧构建）的 server 并让它常驻（退出桌面不会停止 server，且 ECHORA_DATA_DIR 允许与 CLI 共用），更新代码后再启动新桌面。usableEndpoint 收到 GET /sessions 的 200 就采用该 server；随后 App.start 的 GET /tasks 返回 404（基线 server 没有该路由），POST /sessions 被旧的 strict sessionInput 以 title/kind 未知字段拒绝，GET /sessions 返回的记录又没有 kind/title，deriveSidebar 按 kind === 'orchestrator' 过滤后侧栏为空，用户无法正常创建或进入会话。

**证据**：desktop/server-launcher.ts:21-30 的 usableEndpoint 只发 GET /sessions 并检查 200，从不检查版本；desktop/main.ts:64-75 直接复用该结果。基线 30a6bb5:src/server.ts 没有 /tasks、/models、/sessions/search、/workspace/* 路由，且 sessionInput = z.object({cwd, model}).strict()；renderer/App.tsx:176-177 启动时并发请求 /sessions 和 /tasks，renderer/sidebar-state.ts:265 按 kind === 'orchestrator' 过滤。desktop/server-client.ts:52-55 的 /conversation 回退注释明确承认“server 可能比桌面构建更旧”，说明旧 server 是设计内场景。

**修复建议**：在 /health 增加显式的 API/协议版本（或 probe 一个版本化必需路由），采用前校验；不兼容时先通过 server.json 的 token 调用 /shutdown（或核对 pid/dataDir 后 SIGTERM）停止旧 server，再由当前构建启动，并在 UI 给出明确提示，不要静默复用。

### H-3. 活动视图渲染已删除会话时非空断言导致整窗崩溃

- **严重度**：高（high）
- **类别**：crash
- **位置**：`renderer/SidebarProjects.tsx:429`
- **验证**：2 位独立复核者确认；本会话另用真实 Electron 45 复现：删除 priority 会话后出现 pageerror「Cannot read properties of undefined (reading 'id')」，#root 变为空；置信度 high。
- **来源**：原始审查：renderer-sidebar-pages、renderer-state；原始发现编号 #3、#4

**触发/影响**：打开活动视图（铃铛），对一个未读或正在运行的优先级聊天右键选择“删除聊天”并再次点击确认。删除请求成功后，删除处理先 forget 本地偏好，再 await refreshSessions；中间一次 activity 刷新仍使用旧的 sessions，把已删除 id 留在 priority（refreshSidebarActivity 会保留已读 priority 行）。随后 /sessions 返回不含该 id，activityContent 在本轮渲染执行 sessions.find(...)! 得到 undefined，sessionRow 读取 session.id 抛出 TypeError；App 没有错误边界，窗口变为空白。外部删除会话也能触发。

**证据**：SidebarProjects.tsx:429 直接写 sessions.find(session =&gt; session.id === id)!；activityContent 的 priority 分组来自 sidebar-activity.ts:92-93 的 prioritySidebarActivity，只按 pinned 过滤，不与当前 candidates 求交；SidebarProjects.tsx:70-74 的清理 effect 在渲染提交后才运行。

**修复建议**：渲染前用 sessions 构建 id→session 映射，缺失 id 的行直接跳过；同时在 sessions 更新时从 activitySession.priority/pinned/known 中剔除不存在的 id，不要依赖非空断言。

### H-4. FilePanel 卸载时取消自动保存，未保存编辑静默丢失

- **严重度**：高（high）
- **类别**：data-loss
- **位置**：`renderer/WorkspaceFiles.tsx:312`
- **验证**：2 位独立复核者确认；本会话另用真实 Electron 45 复现：输入后立即收起工作区，磁盘保持原内容，重新展开显示旧内容；置信度 high。
- **来源**：原始审查：renderer-panel-markdown；原始发现编号 #5

**触发/影响**：打开文本文件输入内容后，在 400ms 防抖窗口内点击「收起工作区」、切换会话或离开聊天页：App 条件渲染（App.tsx:702）和 SidePanel 的 key 随会话变化会使 FilePanel 直接卸载，自动保存 effect 的 cleanup 只 clearTimeout，PATCH 从未发出。重新打开并点回该文件标签时 FilePanel 重新从磁盘加载，刚才的编辑消失且没有任何提示（只有单标签关闭才有提示）。若保存冲突已把 error 置位使自动保存暂停，切换会话会丢失全部未保存内容。

**证据**：WorkspaceFiles.tsx:309-313 `if (!dirty || saving || error) return; const timer = setTimeout(() => { void save(); }, 400); return () => clearTimeout(timer);`；组件没有卸载时 flush 逻辑；SidePanel.tsx:178 每个 files 标签都挂载 FilePanel，App.tsx:702 在 rightPanel/page/session 变化时不渲染 SidePanel。

**修复建议**：在 effect cleanup 或组件卸载时立即调用一次 save（保存进行中则排队最后一次文本），或在 SidePanel 卸载/切换会话前遍历 fileStates 对 dirty 文件 await save()；窗口关闭再补充 beforeunload 兜底。

### H-5. 文件预览中的 # 锚点链接会改变主窗口 URL，之后所有桌面 IPC 调用被拒绝

- **严重度**：高（high）
- **类别**：correctness
- **位置**：`desktop/main.ts:84`
- **验证**：独立复核确认；本会话另用真实 Electron 45 直接复现：点击 #section 后 URL 变为 index.html#section，window.echora.bootstrap() 报「Desktop API is only available to the application window」；置信度 high。
- **来源**：原始审查：critic；原始发现编号 #6

**触发/影响**：在右侧文件面板预览一个带脚注或目录锚点的 Markdown 文件，点击 `#user-content-fn-1` 或 TOC 链接。这是同文档导航，`will-navigate` 不会触发（main.ts:452 只拦截跨文档导航），主窗口 URL 变成 `file:///.../index.html#...`。随后的每个 `desktop:*` invoke 在 `assertSender`（main.ts:82-88）因 `event.senderFrame.url !== rendererUrl` 被拒绝，发送消息、保存文件、终端输入、加载会话全部失败；`desktop:unsubscribe`（main.ts:331-338）也静默返回，现有 SSE 订阅无法释放。用户只能重载窗口，未保存的编辑和未发送草稿随之丢失。

**证据**：`assertSender` 用精确字符串相等比较 `event.senderFrame.url` 与 `rendererUrl`（main.ts:84）。`renderer/WorkspaceFiles.tsx:409` 的 Markdown 预览直接使用 `<ReactMarkdown>`，没有像 `renderer/AssistantMarkdown.tsx:155-169` 那样拦截链接点击。我用 Electron 45 实测：对已加载页面执行同文档 `#section` 点击后，`event.senderFrame.url` 从 `file:///.../page.html` 变为 `file:///.../page.html#section`，`will-navigate` 未触发，而 `sameFrame` 仍为 true，只有 URL 校验失败。

**修复建议**：在文件预览中统一拦截链接：非 http(s) 链接 preventDefault，http(s) 链接交给 `openExternal`，与 AssistantMarkdown 保持一致；同时让 `assertSender`（以及 `desktop:unsubscribe` 的校验）接受去掉 fragment 后的文档 URL，或在 `did-navigate-in-page` 时重新校验/恢复 URL，避免同文档导航造成桥接失效。

## 中优先级

### M-1. 删除会话先删 Pi 会话目录、最后才提交删除，中途失败会留下历史已丢失的会话

- **严重度**：中（medium）
- **类别**：data-loss
- **位置**：`src/runtime.ts:213`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：runtime-worker；原始发现编号 #7

**触发/影响**：删除一个带 side_chat 子会话的 orchestrator：deleteSession 的循环先处理父会话，执行停止任务/终端、关闭 worker、await drain、rm 父目录；随后处理子会话时 stopTerminals（或 worker.close/loading）抛错，整个 deleteSession 直接抛出，末尾的 store.deleteSession 从未执行。父/子会话行和事件仍在，但父会话的 JSONL 已删除；之后 snapshot 和任何新 prompt 都以 “Pi session history is missing” 失败。若失败步骤缓存了已拒绝的 promise（Terminals.terminate、WorkerClient.closePromise），重试删除会继续失败，会话无法删除也无法继续使用。

**证据**：src/runtime.ts:213 在循环内 rm 目录，src/runtime.ts:215 才统一调用 store.deleteSession。用本地模型复现：父会话与 side_chat 各运行一次任务后调用 runtime.deleteSession(parent.id, async id =&gt; { if (id === child.id) throw new Error('terminal stop failed') })，delete 抛错，store.getSession(parent.id/child.id) 仍有记录，但父目录已不存在，随后 runtime.snapshot(parent.id) 和提交新 prompt 都返回 “Pi session history is missing”。

**修复建议**：先把所有会话的 worker/终端停止并 await drain，再调用 store.deleteSession 完成数据库删除，最后逐个 rm 目录；这样文件清理失败只会留下孤儿目录，不会留下指向已删历史的存活会话。close/terminate 的清理失败也不应阻止数据库删除。

### M-2. 模型切换在 worker 侧失败会让后续每个任务失败，model_change_pending 永久不清

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`src/runtime.ts:271`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：runtime-worker；原始发现编号 #8

**触发/影响**：PATCH /sessions/:id/model 只按 server 启动时创建的 ModelRuntime 快照校验；worker 在任务开始时才真正执行 setModel，可能拒绝该模型（运行期间 models.json/凭据变化、OAuth 令牌刷新失败，或 set_model 超过 30s snapshotTimeoutMs）。drain 在发送 prompt 前 await worker.setModel(...)，异常直接进入周围的 catch，把用户的 prompt 记为 failed；confirmSessionModel 不执行，model_change_pending 保持 1。之后每个任务都会再次尝试同一个切换并同样失败，直到用户手动重新选择模型。

**证据**：src/runtime.ts:269-272 把 setModel 放进任务 try 块且只在成功后 confirm；src/pi-worker.ts:305 在模型不可用抛错，src/worker-client.ts:248-251 超时 reject。实测：先运行一次任务建立历史，PATCH 到 other，从 models.json 移除 other 并 SIGKILL worker，随后连续提交两个 prompt，两者都 failed(“Pi model is not available: echora-test/other”)，pendingSessionModel 仍返回 other；只有重新 PATCH 回 test 后下一条 prompt 才 completed。

**修复建议**：把模型切换失败与任务执行分开：切换失败时清除或标记失败的 pending 变更并返回可识别的错误，不要用同一个 pending 标记在每个 prompt 上重试；或者让 PATCH 路径同步完成切换/校验。至少在失败后清掉 model_change_pending，让会话用 worker 当前模型继续。

### M-3. /models 报告的默认思考强度是 off，但 worker 实际默认是 medium

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`src/runtime.ts:186`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：runtime-worker；原始发现编号 #9

**触发/影响**：settings.json 没有 defaultThinkingLevel（全新安装的常见状态）时，readModelDefaults 返回 'off'（ENOENT 分支 line 173 也返回 'off'），/models 对外报告 defaultThinkingLevel: 'off'。但会话的 thinkingLevel 为 null 时 loadWorker 向 worker 传 undefined，pi-worker 使用 Pi 的 DEFAULT_THINKING_LEVEL = 'medium'。结果是桌面首页 composer 的“默认”思考强度显示为关闭/off，首条 prompt 却按 medium 运行；用户只切换模型时，picker 会把当前显示的 off 一并 PATCH 给会话，静默关闭思考。

**证据**：src/runtime.ts:173 和 186 在未配置时硬编码 'off'；SDK 的 node_modules/@earendil-works/pi-coding-agent/dist/core/defaults.js 定义 DEFAULT_THINKING_LEVEL = 'medium'。用 reasoning 本地模型、settings.json 不写 defaultThinkingLevel 实测：runtime.listModels() 的 defaultThinkingLevel 为 'off'，创建会话并跑一条 prompt 后 store.getSession(...).thinkingLevel 和 snapshot().thinkingLevel 都是 'medium'。

**修复建议**：两处使用同一个默认值：未配置时返回 Pi 的 DEFAULT_THINKING_LEVEL（'medium'），或在创建/加载会话时把 'off' 显式传给 worker，使 /models 报告的值与实际生效的思考强度一致。

### M-4. 完整但非法的引用提示词会让会话历史接口永久返回 500

- **严重度**：中（medium）
- **类别**：crash
- **位置**：`src/conversation.ts:157`
- **验证**：2 位独立复核者确认；本会话另用 HTTP 复现：POST /prompts 返回 202，随后 GET /conversation 连续两次返回 500；置信度 high。
- **来源**：原始审查：http-server、store-conversation；原始发现编号 #10、#13

**触发/影响**：用户通过 CLI 或任意带 token 的本地客户端提交形如 `<echora_prompt>\n<非法 JSON>\n</echora_prompt>` 的文本时，server 只做 trim/长度校验并原样写入 `tasks.text`。之后每次 `GET /sessions/:id/conversation` 重放该 `task.queued` 事件都会在 `ConversationProjector.apply` 中调用 `decodePromptWithReferences` 并抛错，接口返回 500；checkpoint 永远来不及保存，桌面端 `useSession` 也无法打开该会话（只有删除整个会话才能恢复）。

**证据**：conversation.ts:157 的 `...decodePromptWithReferences(task.text)` 没有捕获。实测 `runtime.submit(session.id, 'desktop', 'prompt', '<echora_prompt>\nnot json\n</echora_prompt>')` 后，第一次 GET /conversation 返回 500 `{"error":"引用消息格式错误：无法读取引用上下文 JSON。"}`，第二次仍 500。`renderer/Pages.tsx` 的 `taskDescription` 对同一个 decoder 做了 try/catch，说明这类文本被视为可恢复输入；而 project 路径没有同样的保护，现有测试也只覆盖了不完整标记。

**修复建议**：在 `apply` 中捕获解码失败并降级为 `{ text: task.text, references: [] }`（或记录一条 notice），保证单条脏任务不会让整个 history 接口失败；或在提交入口校验/转义完整的 wrapper 文本。

### M-5. 会话搜索每次请求同步全量扫描消息文本，阻塞单线程 server

- **严重度**：中（medium）
- **类别**：performance
- **位置**：`src/store.ts:228`
- **验证**：复核确认；复核 benchmark：10k 条消息 144–544ms，20k 条 169–1025ms，期间同步阻塞事件循环。
- **来源**：原始审查：store-conversation；原始发现编号 #11

**触发/影响**：历史较大时 `searchSessions` 会物化全部 `tasks.text` 和所有 `pi.message_end` 的文本，再对每个 session 执行相关子查询逐行 `instr(lower(text), ...)`；`GET /sessions/search` 是同步执行，而 ChatSearch 没有防抖，每敲一个字符都会触发一次。实测 200 个会话 × 50 条 ~1KB 回复（1 万事件）时单次查询 144–544ms，40 个会话 × 500 条消息（2 万事件）时 0.17–1.0s；期间 Node 事件循环被占满，SSE、worker 事件和任务推进都会卡住，搜索框也出现输入延迟。

**证据**：benchmark 结果：10k message_end → 不存在词 144ms、常见词 544ms；20k message_end → 169ms / 1025ms。`EXPLAIN QUERY PLAN` 显示 `CORRELATED SCALAR SUBQUERY` 加临时自动索引，CTE 每次查询都要扫描全部 `tasks` 与 `events`，没有 FTS 或持久索引；`src/store.ts:228-251` 无任何分页/上限（除结果 50）。

**修复建议**：为消息文本建立 FTS5 索引（unicode61）或维护一张写入时归一化的搜索表，用一次 JOIN/GROUP BY 取得每个会话的首个匹配，避免按会话重复扫描；同时在 UI 侧对输入做防抖，避免每个按键都同步跑全量扫描。

### M-6. git diff 继承用户配置，颜色或前缀配置会让变更面板的文件路径全部错误

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`src/workspace.ts:167`
- **验证**：复核确认；本会话用 git 命令验证 color.ui=always（ANSI）、diff.noprefix、diff.mnemonicPrefix 三种配置都会让 renderer 解析失效。
- **来源**：原始审查：workspace-terminal-account；原始发现编号 #12

**触发/影响**：用户 ~/.gitconfig 设置 color.ui=always、diff.noprefix=true 或 diff.mnemonicPrefix=true 时，GET /sessions/:id/workspace/diff 原样返回带 ANSI 或没有 a/ b/ 前缀的 diff。渲染层 changedFiles() 只按 /^diff --git / 和 /^\+\+\+ b\// 提取文件：color.ui=always 时整段 diff 被当成一个文件且路径含 ANSI；noprefix 时每个文件路径变成 "diff --git a.txt a.txt"。点击“打开”会请求这个假路径得到 404，复制出的 git apply 补丁在默认 -p1 下也失效。

**证据**：在临时仓库对同一改动分别用三种配置运行与 workspaceDiff 相同的 git diff：color.ui=always 输出首行为 "\u001b[1mdiff --git a/a.txt b/a.txt\u001b[m"，diff.noprefix=true 为 "diff --git a.txt a.txt"，diff.mnemonicPrefix=true 为 "diff --git i/a.txt w/a.txt"；附加 --no-color --src-prefix=a/ --dst-prefix=b/ 后三种配置都恢复为标准 a/ b/ 无颜色输出。renderer/WorkspaceChanges.tsx:9 依赖该前缀。

**修复建议**：在 workspaceDiff 的 git 参数中固定机器可读格式：加入 --no-color（并可加 -c color.ui=false）以及 --src-prefix=a/ --dst-prefix=b/，覆盖用户的 color.diff/diff.noprefix/diff.mnemonicPrefix 配置。

### M-7. content 与 expectedContent 各 2 MiB 超过 4 MiB 请求体上限，接近上限的文件无法保存

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`src/server.ts:150`
- **验证**：3 位复核者确认；本会话 HTTP 复现：2,097,152 字节文件返回 413；1.1MB 全换行文件同样 413。
- **来源**：原始审查：http-server、workspace-terminal-account；原始发现编号 #14、#51

**触发/影响**：文档允许 2 MiB 文本文件，GET /workspace/file 也能返回满 2 MiB 内容；客户端按契约用 PATCH {path,content,expectedContent} 保存。由于两个字段各允许 2 MiB，JSON 体必然超过全局 bodyLimit=4 MiB（server.ts:76），返回 413；只要文件接近 2 MiB（含引号或换行时更小的文件也会因 JSON 转义放大）就无法保存。桌面 WorkspaceFiles 的自动保存会一直显示错误，用户编辑无法落盘。

**证据**：实测：写入 2,097,152 字节纯 ASCII 文件，GET /workspace/file 返回 200；PATCH 请求体 4,194,444 字节（上限 4,194,304）-&gt; 413 {"error":"Request body is too large"}。同样的字段定义也存在于 /sessions/:id/workspace/file（src/server.ts:156）。

**修复建议**：给这两个 PATCH 路由设置更高的路由级 bodyLimit（例如 8-9 MiB），或降低 content/expectedContent 的字符上限并同步收紧文档中的文件大小上限；也可以只上传内容并用摘要/版本号做冲突检测，避免重复传输旧内容。

### M-8. 永久删除会话时不会关闭该会话的交互终端和内置浏览器，进程/页面泄漏到应用退出

- **严重度**：中（medium）
- **类别**：resource-leak
- **位置**：`desktop/main.ts:462`
- **验证**：1 位独立复核者确认；复核置信度 high；合并重复发现 #15, #43
- **来源**：原始审查：desktop-main、integration-docs；原始发现编号 #15、#43

**触发/影响**：会话面板里有终端或浏览器标签时，在侧栏永久删除该会话（或由另一客户端删除）。SidePanel 因 selected 消失而卸载，但卸载 cleanup 只移除监听和 detach 浏览器 bounds；renderer/SidebarProjects.tsx:258 的删除流程只 POST /sessions/:id/delete 加刷新，从不调用 terminalClose/browserClose。主进程的 InteractiveTerminals.terminals 和 browsers 只在显式关闭标签或窗口 closed 时清理，因此 PTY shell（例如在终端里启动的 dev server）和 WebContentsView 页面会一直运行，且已无法从 UI 关闭。

**证据**：desktop/main.ts:171-178 的 closeBrowser 只从 desktop:browser:close（main.ts:377-380）调用；desktop/interactive-terminal.ts:9,42-48 的终端只由 close()/dispose() 清理，dispose() 只在 owner.on('closed')（main.ts:462-470）调用；desktop/main.ts:405-414 的 terminal open 只接收 tab id，不记录 sessionId，主进程无法在会话删除时定位资源。服务器自己的单次终端会被删除流程停止，但桌面 PTY 不会。

**修复建议**：在桌面终端/浏览器的 open 输入中带上 sessionId，由主进程记录归属并在会话删除事件中关闭；或在 renderer 执行删除前遍历该会话面板状态的所有 terminal/browser 标签调用 close，并清理 echora.panel.&lt;sessionId&gt;。也可以复用 did-start-navigation 的清理逻辑，由会话删除触发。

### M-9. 同一终端 id 的并发 open 会创建两个 PTY，其中一个永久泄漏并重复推送输出

- **严重度**：中（medium）
- **类别**：race
- **位置**：`desktop/interactive-terminal.ts:15`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：desktop-main；原始发现编号 #16

**触发/影响**：React 19 开发模式 StrictMode 会 mount→cleanup→mount；或在首次 terminalOpen 还停在 realpath/stat 时用户收起并重新展开工作区/关闭标签。两次 open 都先看到 terminals 为空，各自经过 await 后 spawn，并先后 terminals.set(id, ...)，后一个覆盖前一个。被覆盖的 PTY 不再能被 close()/dispose() 命中（Map 只保留后一个），但仍通过相同 id 调用 emit，造成重复/错位输出；shell 持续存活。

**证据**：desktop/interactive-terminal.ts:12-24：existing 检查在 await realpath、await stat 之前，this.terminals.set 在 await 之后，没有 in-flight 占位或锁。实测并发调用两次 open({id:'same', cwd:'/tmp'}) 生成了两个 /opt/homebrew/bin/zsh -l，Map size 为 1，close('same') 后另一个进程仍存活并成为孤儿。

**修复建议**：在第一个 await 之前同步登记 opening promise/in-flight 占位，同一 id 的并发 open 复用同一 promise；close 时若存在 pending open，等待它结束后立即终止新进程或标记取消。避免 check-then-await-then-set。

### M-10. desktopIdentity() 的失败被永久缓存，“重新连接”无法恢复；非法 client-id 直接阻塞启动

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`desktop/main.ts:185`
- **验证**：1 位独立复核者确认；复核置信度 high；合并重复发现 #17, #67
- **来源**：原始审查：desktop-main、integration-docs；原始发现编号 #17、#67

**触发/影响**：&lt;userData&gt;/client-id 因非原子 writeFile 写入被截断/损坏，不含合法 UUID；或读取第三方 ChatGPT app.asar 时因结构异常抛错。首次 desktopIdentity() 失败后模块级 identity 保存的是同一个 rejected promise；启动错误页的“重新连接”调用 bootstrap()，主进程仍返回该 promise，永远失败。对非法 client-id，重启也不会修复，必须手动删文件。

**证据**：desktop/main.ts:61 保存单个 identity；487-490 只在 whenReady 调一次 desktopIdentity() 并缓存 rejection；200-204 bootstrap 直接 return identity；185-189 解析失败只对 ENOENT 回退，其他错误（包括 ZodError）抛出，且 189 行用 writeFile(..., {flag:'wx'}) 直接写目标文件。对比 src/cli.ts 的 clientId() 会用锁和临时文件 rename，并在内容非法时重新生成。renderer/App.tsx:564 的重新连接按钮点击后仍走同一 identity。

**修复建议**：identity 失败时清空缓存，让下一次 bootstrap 重新执行；像 CLI 一样对非法/损坏的 client-id 原子重建；brand font 读取失败降级为 null（或仅提示），不要阻断整个桌面启动。

### M-11. 侧栏偏好解析失败会中止启动且没有恢复路径

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/App.tsx:171`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-state；原始发现编号 #18

**触发/影响**：localStorage['echora.sidebar.v1'] 是合法 JSON 但不符合当前 schema（旧版本字段、手工修改、未来版本降级）时，loadSidebarPreferences 抛错。start() 在这一行直接进入 catch：bootstrap 尚未设置、sessions 没有加载，设置页和“新对话”不可用，错误条上的“重新连接”只是重复同一个 start() 并在同一处再次抛错。用户只能打开 devtools 清 localStorage。可选的 brand.load() 失败也会产生同样的致命效果。

**证据**：App.tsx:157-191：171 行解析偏好，174 行才 setBootstrap，187-190 的 catch 只 setError。bootstrap 为 null 时设置页分支（App.tsx:589）不可达，SidePanel 不渲染（702），focus 刷新因 if (bootstrap) 被跳过（218-220）。loadSidebarPreferences 抛错由 test/desktop-sidebar-state.test.ts:152-169 明确断言。

**修复建议**：保留 loadSidebarPreferences 对损坏数据的抛错（测试要求），但在 start() 中单独 try/catch：记录可见错误后继续使用默认偏好并 setBootstrap、加载 sessions；或提供“重置侧栏布局”操作。可选的品牌字体加载失败也不应阻止后续启动步骤。

### M-12. 面板已有持久化状态时会忽略 /side 和“会话详情”的初始标签请求

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`renderer/App.tsx:308`
- **验证**：1 位独立复核者确认；复核置信度 high；合并重复发现 #19, #27
- **来源**：原始审查：renderer-panel-markdown、renderer-state；原始发现编号 #19、#27

**触发/影响**：在某个会话里使用过右侧面板（点击标签、新标签页等会调用 update 写入 echora.panel.&lt;sessionId&gt;），并且保存的激活标签不是“侧边聊天/变更”；收起面板后输入 /side 或点击标题栏“会话详情”。App 先 setPanelTab('side'|'diff') 再打开面板，但 SidePanel 挂载时总是用 loadPanelState 覆盖初始状态，previousRequest 又初始化为新的 tab，所以挂载时的同步 effect 不会调用 openTool。结果打开的是上次的标签（保存的 tabs 为空时甚至固定新建 browser 标签），/side 的草稿还会被 Composer 视为发送成功而清空。

**证据**：SidePanel.tsx:26-31 在 localStorage key 存在时直接 loadPanelState；115-117 只响应挂载后的 tab 变化；111-113 空状态固定 newPanelTab('browser')。App 调用点：App.tsx:307-310（/side）和 492-495（会话详情先设 diff 再 setPanelOpen）。面板关闭时整个 SidePanel 条件卸载（App.tsx:702-710），每次打开都是新挂载。docs/desktop.md 第 32 行说明 /side 应打开右侧讨论入口。

**修复建议**：为“显式打开某标签”传独立 requestId（参考 requestedFile），在挂载时也执行；或挂载时比较 tab 与恢复出的 active.kind，不一致就 openTool(tab)，空状态恢复使用 newPanelTab(tab)。需要区分 App 因切换会话重置的默认 'browser' 与用户显式请求。

### M-13. 首页 Composer 的 @ 文件补全与引用请求使用空 session id，必然失败

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`renderer/Composer.tsx:58`
- **验证**：1 位独立复核者确认；复核置信度 high；合并重复发现 #20, #28, #44
- **来源**：原始审查：integration-docs、renderer-panel-markdown、renderer-state；原始发现编号 #20、#28、#44

**触发/影响**：在首页（尚未选择会话）输入 @greet：Composer 用 App 传入的 sessionId="" 拼出 /sessions//workspace/search?q=greet（Composer.tsx:58）。desktop 桥的路径白名单要求 /sessions/[^/]+/...（desktop/server-client.ts:21-25），该请求直接抛 Unsupported desktop API path，输入框显示错误且没有候选；选择候选后拉取 /sessions//workspace/file?path=...（Composer.tsx:94）同样被拒。首页实际已有 draft 工作目录，但 Composer 没有 cwd 参数。

**证据**：Composer.tsx:57-59 与 92-94 使用 `/sessions/${sessionId}/workspace/...`；App.tsx:621-623 传 `sessionId=""`；desktop/server-client.ts 的 desktopRequestSchema 正则不接受空段 /sessions//。

**修复建议**：给 Composer 增加 draft 模式（传入 workspaceCwd）：sessionId 为空时改用 `/workspace/search?cwd=...` 与 `/workspace/file?cwd=...`，与 FilePanel 的 workspaceRequest 保持一致；或在首页先创建/绑定一个真实会话。

### M-14. 货币金额与后面的行内公式被合并成一个公式，渲染成 KaTeX 错误

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/assistant-markdown-math.ts:110`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-state；原始发现编号 #21

**触发/影响**：助手回复“It costs $5, and $x$ is the variable.”或“Price is $5 and the formula is $x^2$.”。normalizeMarkdownMath 从货币的 $ 开始向后配对，配到后一个行内公式的闭合 $；isInlineMath 允许 body 里再出现 $，于是输出 “It costs $$5, and $x$$ ...”。remark-math 把这段交给 KaTeX，5, and $x 解析失败，正文出现红色 katex-error。

**证据**：实测 normalizeMarkdownMath('It costs $5, and $x$ is the variable.') 返回 'It costs $$5, and $x$$ is the variable.'；经 remark-math + rehype-katex 处理后该段为 katex-error。相关代码：assistant-markdown-math.ts:28-33 的 isInlineMath 不拒绝 body 中的 $，108-114 的配对只检查闭合符；现有测试只有“Currency $5 and $10 stays text.”这种没有后续公式的输入。

**修复建议**：在 isInlineMath 中拒绝未转义的 $（或拒绝后跟数字的起始 $），并增加“货币金额 + 行内公式”的回归测试。

### M-15. 右键菜单动作保存打开菜单时的偏好快照，抹掉期间的后台更新

- **严重度**：中（medium）
- **类别**：race
- **位置**：`renderer/SidebarProjects.tsx:248`
- **验证**：1 位独立复核者确认；复核置信度 high；合并重复发现 #22, #58
- **来源**：原始审查：renderer-sidebar-pages、renderer-state；原始发现编号 #22、#58

**触发/影响**：打开某个会话的右键菜单（items 及其闭包被存进 menu state，捕获打开时的 preferences）。在菜单保持打开期间后台任务完成，App 的未读 effect 通过 updateSidebar 写入 unread。随后点击“置顶”“移至…”等动作会以旧 preferences 为基底整体保存，刚写入的未读标记（以及 reconcile 新加的项目/assignment）从 state 和 localStorage 中被覆盖丢失。

**证据**：SidebarProjects.tsx:120-127 把 items 存入 menu；241-254 的 action 闭包直接使用 preferences；470-474 只有“活动视图选项”每帧重建 items，普通菜单复用旧对象。对比同文件 149-156 的 archiveSessionIds 特意使用 latestPreferences.current 来避免同类覆盖。

**修复建议**：菜单动作改为基于 latestPreferences.current 的函数式更新（或让 onChange 接受 updater），并在偏好变化时重建/关闭旧菜单；固定、移动、归档等动作统一走最新快照。

### M-16. 分区标题和项目行的 drop 无条件 endDrag，聊天拖放被吞掉

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/SidebarProjects.tsx:341`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-sidebar-pages；原始发现编号 #23

**触发/影响**：把聊天拖到自建分区的标题上（或分区内某个项目行上）：customSection 的 onDragOver 已经 preventDefault 并高亮，但 project-heading/project-row 的 onDrop 先执行并调用 endDrag() 清空 drag.current；事件冒泡到 customSection 的 onDrop 时条件不成立，聊天没有移入分区。把分区内的聊天拖到“项目”区任意项目行、或把项目拖到分区标题上也同样无效，只有拖到分区空白列表区域才成功。

**证据**：projectRow 的 onDrop 在 SidebarProjects.tsx:337-342 对任意 drag 都执行 endDrag；分区标题 onDrop 在 :387-395 同样无条件 endDrag；父 customSection 的 onDrop（:377-382）以及 project-section/recent-section 的 exitSection 都依赖 drag.current。

**修复建议**：只有实际处理了对应 kind 的 drop 才调用 endDrag/stopPropagation；聊天拖拽经过项目行、非分区拖拽经过分区标题时应保留 drag.current 让其冒泡给父容器。

### M-17. IME 合成期间按 Enter 会提前保存项目名或选中图标

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/SidebarProjects.tsx:702`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-sidebar-pages；原始发现编号 #24

**触发/影响**：使用中文输入法在项目内联重命名框输入名称，按 Enter 选择候选词时，ProjectNameInput 的 onKeyDown 直接 preventDefault()+blur()；onBlur 随后把当前 input 值（可能还是未提交的拼音或半截名称）交给 onSave，项目名被提前保存。项目标记选择器的搜索框在同样场景下会直接选中第一个 emoji；ProjectEditor/SectionEditor/RenameChat 的表单也可能被合成 Enter 提交。

**证据**：SidebarProjects.tsx:701-708 的 Enter 分支没有检查 event.nativeEvent.isComposing；ProjectMarkerPicker 的搜索框 :916-921 也没有；同一代码库的 ChatSearch.tsx:103 明确有 isComposing 防护，说明这里遗漏了约定。

**修复建议**：所有 keydown 的 Enter 提交/选择前先判断 event.nativeEvent.isComposing（或 keyCode 229），合成中直接 return；表单的 onSubmit 也应在输入组件层拦截合成 Enter。

### M-18. Needs review 过滤在 List 和 Classic 模式仍生效但控件被隐藏

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/Pages.tsx:78`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-sidebar-pages；原始发现编号 #25

**触发/影响**：在 Attention 看板勾选 Needs review，再切换到 List 或 Classic。needsReview 状态仍然过滤 visible，但复选框只在 kanban+attention 渲染，Classic 还完全隐藏 Awaiting you 列，于是列表/看板可能只剩空内容或只有 failed/interrupted，用户看不到过滤条件，也无法在当前视图取消它，只能切回 Attention。

**证据**：Pages.tsx:78-80 无条件用 needsReview 过滤；:182-193 的过滤控件仅在 view==='kanban' &amp;&amp; mode==='attention' 时渲染；:220-221 在 Classic 模式跳过 Awaiting you 列。参考实现只在 Attention 模式下应用该过滤。

**修复建议**：只在 view==='kanban' &amp;&amp; mode==='attention' 时应用 needsReview，或切换到其他视图/模式时重置该状态，并始终显示当前生效的过滤条件。

### M-19. 字号输入只接受范围内的值，重新渲染会重置中间输入

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/Pages.tsx:737`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-sidebar-pages；原始发现编号 #26

**触发/影响**：界面字号默认 14（范围 11–16）。用户全选后键入 15：第一个字符 1 越界，onChange 不更新状态，DOM 暂时显示 1；只要此时 App 重新渲染（SSE 流式事件、后台任务轮询、窗口 focus 刷新都会让未 memo 的 SettingsPage 重渲染），受控 input 会被恢复为 14，随后输入的 5 变成 145 又被拒绝。清空后重输、输入两位数的低位数字同样会被重置。Playwright 的 fill 一次性赋值，现有测试没有覆盖逐键输入。

**证据**：Pages.tsx:729-739 将 value 绑定到 fontSizes，onChange 只在 :737 的范围条件内调用 updateFont；没有本地草稿字符串，blur 也不提交，任何重渲染都会用旧数字覆盖 DOM。

**修复建议**：用本地字符串草稿维护输入（value 或 defaultValue），在 blur/Enter 时解析并 clamp 到范围后再调用 updateFont；无效中间值期间不要让受控值回写。

### M-20. 变更面板从 diff 头部解析路径出错：含空格路径带制表符，重命名/二进制退化为整行

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/WorkspaceChanges.tsx:9`
- **验证**：复核确认；本会话验证 git 对含空格路径输出「+++ b/a b.txt\t」，纯重命名/二进制没有 ---/+++ 行。
- **来源**：原始审查：renderer-panel-markdown；原始发现编号 #29

**触发/影响**：Git 对含空格的路径会输出 `+++ b/added file.txt\t`（tab 作为分隔），第 9 行的 `(.+)` 会把制表符一起捕获，path 变成 `added file.txt\t`；点击文件头的打开按钮（第 80 行）用该路径请求 workspace/file，服务端 realpath 找不到文件返回 404。对于纯重命名或二进制改动，patch 中根本没有 `---`/`+++` 行，path 回退为 `patch.split('\n')[0]`，即整行 `diff --git a/old b/new`，标题、FileGlyph 和打开操作全部使用错误路径。

**证据**：WorkspaceChanges.tsx:9 `const path = /^\+\+\+ b\/(.+)$/m.exec(patch)?.[1] ?? /^--- a\/(.+)$/m.exec(patch)?.[1] ?? patch.split('\n')[0]!;`；实测 git 输出：含空格文件为 `+++ b/added file.txt\t`；纯重命名只有 `diff --git`、`similarity index`、`rename from/to`；二进制只有 `Binary files a/x and b/x differ`。

**修复建议**：优先用 `^diff --git a/(.+) b/(.+)$` 解析目标路径，其次 `+++ b/`、`--- a/`，并去掉末尾 `\t`；对 `rename to` 和 `Binary files b/...` 单独兜底，绝不把原始 diff 首行当作路径。

### M-21. 编辑 CRLF 文件会把整文件行尾静默改写成 LF 并写回磁盘

- **严重度**：中（medium）
- **类别**：data-loss
- **位置**：`renderer/WorkspaceFiles.tsx:410`
- **验证**：复核确认；本会话真实 Electron 复现：打开 CRLF 文件、编辑并等待自动保存后磁盘变为纯 LF。
- **来源**：原始审查：renderer-panel-markdown；原始发现编号 #30

**触发/影响**：打开一个使用 CRLF 的文本文件（Windows 生成或跨平台仓库常见）。textarea 的 value 按 HTML 规范把 `\r\n` 规范化为 `\n`；用户输入任意字符后 onChange 返回全 LF 文本，dirty 变为 true，400ms 后 PATCH 的 expectedContent 仍是原来的 CRLF 内容（服务端逐字符比较通过），于是磁盘内容被写成纯 LF，整文件出现全量 diff，行尾格式被无提示地改变。

**证据**：WorkspaceFiles.tsx:410 `<textarea ... value={text} onChange={event => setText(event.target.value)} ...>`；WorkspaceFiles.tsx:298-300 自动保存提交 `{ content: submitted, expectedContent: file.content }`；src/workspace.ts 的 workspaceSave 直接按字符串内容比较并写入。

**修复建议**：载入时记录文件 EOL 风格（检测 content 中是否存在 `\r\n`），展示层使用规范化文本，保存前把编辑文本还原为原 EOL，并用原始内容作为 expectedContent；或改用能保留换行风格的编辑器。

### M-22. 一次读取/搜索错误会永久停用该文件面板的自动保存

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/WorkspaceFiles.tsx:310`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-panel-markdown；原始发现编号 #31

**触发/影响**：在大仓库的文件筛选触发 workspaceSearch 的 413（超过 10000 项），或 2s 外部轮询 GET 因服务端重启失败：错误被 setError 置位后，后续搜索成功分支只 setMatches、轮询成功分支只 setFile，都不清除 error。而 309-313 的自动保存以 `error` 为门槛，之后的所有编辑都不再自动保存，头部仅显示「未保存」。用户点击错误横幅「重试」会让 generation++ 重新拉取文件并覆盖 text，把当前编辑静默丢弃。

**证据**：WorkspaceFiles.tsx:208-241 搜索成功不 `setError(null)`；:315-326 轮询成功不 `setError(null)`；:309-313 `if (!dirty || saving || error) return;`；src/workspace.ts 的 workspaceSearch 在 inspected &gt; 10000 时抛 413；:394-403 重试按钮递增 generation。

**修复建议**：区分保存冲突与其他读取错误：只有 409 冲突阻止自动保存；搜索/轮询成功后清除对应错误。错误横幅的重试应只重试失败的操作（树/搜索），不要复用 generation 重载文件并覆盖编辑内容。

### M-23. spawn 同步抛错后 DB 留下永久 running 的终端记录且无法停止

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`src/terminal.ts:49`
- **验证**：1 位独立复核者确认；复核置信度 high；合并重复发现 #49, #52
- **来源**：原始审查：http-server、workspace-terminal-account；原始发现编号 #49、#52

**触发/影响**：command 中含 NUL 时（JSON 可合法发送 \u0000，zod 的 trim 不会去掉），或 server 进程环境里 SHELL 为空字符串时，spawn 在 49 行同步抛出 ERR_INVALID_ARG_VALUE。此时 43-47 行已把 TerminalRecord 以 running 写入 SQLite 并发布 terminal.started，但 54-55 行的 running map、error/close 监听和 completion 都还没建立。HTTP 返回 500，记录永远停在 running；stop 因 map 中查不到 entry 直接返回该 running 记录，无法终止；只有重启后 recoverTerminals 才会改成 aborted。

**证据**：对运行中的 server POST /sessions/:id/terminal，body 为 {"command":"echo\u0000hello"}，返回 500 "The argument 'args[1]' must be a string without null bytes"；随后 GET /sessions/:id/terminal 返回该记录 status:"running"（command 还被 SQLite 截断为 "echo"），且同一会话可以再启动新命令，旧记录永远 running。直接调用 Terminals.start 复现同样结果；process.env.SHELL='' 触发同一同步抛出路径。

**修复建议**：在路由/入口用 refine 拒绝包含 \0 的 command，并在 start 中把 spawn 包进 try/catch：同步失败时在同一事务里 finishTerminal(id, 'failed', null, message) 并追加 terminal.exited 事件（或改为 spawn 成功后再写 running 记录、发布 terminal.started），确保不会只留下 running 状态。

### M-24. test:desktop 直接运行已有构建产物，不构建也不校验版本

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`package.json:21`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：tests-quality；原始发现编号 #32

**触发/影响**：修改 renderer/desktop/src 后按 README 的命令直接运行 `npm run test:desktop`（该脚本只执行 playwright test）。Playwright 用 `args: [resolve('.')]` 启动 package.json main 指向的 `dist-desktop/desktop/main.js`，主进程再加载 `dist-renderer/index.html` 和 `dist/cli.js`。如果这些产物是旧版本，e2e 会针对旧代码全部通过，掩盖当前工作树中的回归；在干净检出上则因产物不存在而失败。

**证据**：package.json:21 的 `test:desktop` 只运行 playwright test；package.json:71 的 main 是 `dist-desktop/desktop/main.js`；test/desktop.e2e.ts:61 使用 `resolve('.')`；desktop/main.ts:30、67 分别加载 `dist-renderer/index.html` 和 `dist/cli.js`；playwright.config.ts 没有 build 或 globalSetup。

**修复建议**：让 `test:desktop` 先执行 `npm run build`，或在 Playwright globalSetup 中构建并校验 dist 产物时间戳，缺产物时明确失败，避免静默测试旧代码。

### M-25. 思考强度只在会话字段中断言，从未验证到达模型请求

- **严重度**：中（medium）
- **类别**：test-gap
- **位置**：`test/desktop.e2e.ts:143`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：tests-quality；原始发现编号 #33

**触发/影响**：e2e 把强度从“高”调到“中”后只轮询 GET /sessions 的 thinkingLevel。随后的模型请求从未检查 reasoning_effort。删除 src/pi-worker.ts:125 和 :307 的 `session.setThinkingLevel(...)`（或 runtime.ts:271 传入的 thinkingLevel）后，npm test 与 desktop e2e 仍会通过：fixture 发送的 reasoning 内容是脚本固定的，UI 显示的强度来自 SQLite 字段，模型实际仍使用默认强度。

**证据**：test/desktop.e2e.ts:139-143 只断言 session.thinkingLevel；test/pi-worker.test.ts:225-231 的 setModel 未传 thinkingLevel；test/fixtures/local-model.ts:11-15 的 ModelRequest 没有 reasoning_effort，grep 全部测试无 reasoning_effort 断言。

**修复建议**：在 ModelRequest 增加 reasoning_effort 并在两条路径断言：新 worker 初始化时的 config.thinkingLevel，以及已有 worker 上 setModel 切换强度后的下一次请求；pi-worker 测试传入 thinkingLevel 后检查请求字段。

### M-26. e2e 的模型选择是空操作：唯一模型等于默认模型，断言无法失败

- **严重度**：中（medium）
- **类别**：test-gap
- **位置**：`test/desktop.e2e.ts:146`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：tests-quality；原始发现编号 #34

**触发/影响**：catalog 只有一个 `test` 模型，settings.defaultModel 也是 `test`。点击 menuitemradio 选择 'Local integration fixture' 实际仍选择同一个模型，测试只断言滑动条还是“中”。如果 ModelPicker/useComposerModel 的 onChange 完全没有发 PATCH，或发错 provider/model，后续 prompt 仍使用默认的 `test`，所有断言通过。

**证据**：test/desktop.e2e.ts:48-55 只配置一个模型并把默认模型设为同一个；144-147 选择模型后只断言滑动条文本；175 之后发送的 prompt 从未断言请求的 model 字段。真正使用第二个模型 ('other') 的切换只出现在 test/desktop-server.test.ts:39-55 的 HTTP 层测试，renderer 连线未覆盖。

**修复建议**：在 e2e 的 models.json 中加入第二个模型，选择后断言 picker 文本、GET /sessions 的 model/modelOverride 以及下一次模型请求的 model；同时覆盖重置为默认模型的行为。

### M-27. 终端 e2e 断言的文本就是输入回显，无法证明命令执行

- **严重度**：中（medium）
- **类别**：test-gap
- **位置**：`test/desktop.e2e.ts:321`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：tests-quality；原始发现编号 #35

**触发/影响**：输入的命令本身包含 `terminal-e2e`，zsh 会把整行回显到 .xterm-rows，因此即使 Enter 没有送达、命令没有执行，line 321 的 toContainText 也会通过；reload 后 line 401 断言的仍是同一段回显缓冲区。终端执行、退出和重连这些生命周期没有被验证。

**证据**：test/desktop.e2e.ts:319 输入 `printf 'terminal-e2e\n'`；321 断言包含 terminal-e2e；401 reload 后再次断言同一字符串。命令回显在 Enter 之前就已出现在 xterm 行中。

**修复建议**：使用输出与输入不同的命令，例如 `printf 'terminal-%s\n' "$((6*7))"`，断言输入中不存在的 `terminal-42`；reload 后再执行一条新命令，验证 PTY 仍存活且可交互。

### M-28. e2e 早期失败时清理抛 SyntaxError，掩盖原始错误并泄漏服务和临时目录

- **严重度**：中（medium）
- **类别**：resource-leak
- **位置**：`test/desktop.e2e.ts:95`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：tests-quality；原始发现编号 #36

**触发/影响**：在 line 72 删除 'broken-json' 之前任何失败（_electron.launch 失败、window.echora 轮询超时、.global-error 断言不匹配）都会进入 finally；line 95 读取的仍是 'broken-json'，JSON.parse 抛出 SyntaxError 且 error.code 不是 ENOENT，catch 重新抛出，导致原始失败被替换，model.close/web.close/rm 全部跳过，本地模型 HTTP 服务和临时目录残留。desktop.close() 抛错时也会跳过后续清理。

**证据**：test/desktop.e2e.ts:39 写入 'broken-json'；72 仅在最初两个断言通过后才删除该文件；92-106 的 finally 先 close desktop，再把 server.json 解析和 health/shutdown 断言放在同一个 try 中。

**修复建议**：把 server.json 解析包在独立 try/catch（SyntaxError/ENOENT 视为没有运行中的 server），每个资源用独立 try/finally 或 test.after 清理，清理阶段不要执行会失败的 expect，最后再抛出原始错误。

### M-29. 验收脚本的临时目录从不清理，已累计泄漏 2.7GB

- **严重度**：中（medium）
- **类别**：resource-leak
- **位置**：`scripts/visual-electron-capture.ts:19`
- **验证**：2 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #37

**触发/影响**：反复运行 npm run visual:capture、sidebar:capture、sidebar:cdp、panel:cdp 等命令时，各脚本用 mkdtemp 创建的目录在 finally 中只关闭 Electron/server/model，没有删除；原生参考脚本还会把整个 .app 用 ditto 复制到临时目录。每次运行泄漏约 10-160MB，长期使用会持续占用磁盘。

**证据**：当前 $TMPDIR 下有 270 个 echora-* 目录，合计 2.7G：sidebar-electron 75 个 780M、sidebar-reference 12 个 701M、panel-native 6 个 656M、sidebar-cdp 26 个 148M、panel-cdp 17 个 106M、electron-visual 7 个 83M。所有相关脚本（visual-electron-capture.ts:19、sidebar-electron-capture.ts:45、sidebar-cdp-check.ts:16、sidebar-search-cdp-check.ts:14、panel-cdp-check.ts:17、visual-native-capture.py:23、sidebar-native-capture.py:170、panel-native-capture.py:37、visual-native-resume.py:21）的 finally/退出路径均没有 rm/rmtree。

**修复建议**：在每个脚本的 finally 中删除临时目录（rm(..., { recursive: true, force: true }) / shutil.rmtree）；需要保留证据时只保留显式声明的 artifacts 输出目录，或在下次启动时清理同前缀的旧目录。

### M-30. spawn-helper 只在 postinstall 中按当前 Node 架构 chmod，ignore-scripts 或跨架构时交互终端不可用

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`scripts/prepare-native-runtime.mjs:8`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #38

**触发/影响**：README.md:56 和 docs/desktop.md:14 让禁用安装脚本的用户只运行 electron/install.js，但 ignore-scripts 同样跳过根 postinstall，node-pty 的 spawn-helper 保持不可执行；打开交互终端时 pty.fork 执行 prebuilds/darwin-*/spawn-helper 报 EACCES。另一种失败是 npm_config_arch=x64 在 Apple Silicon 上安装 x64 Electron，而脚本按 Node 的 arm64 chmod；若使用 npm_config_build_from_source=true，prebuilds 被删除，第 9 行 chmod 不存在的路径会让 npm ci 直接失败。

**证据**：scripts/prepare-native-runtime.mjs:7-9 只拼 process.arch 对应的目录并无条件 chmod；当前 node_modules/node-pty/prebuilds/darwin-x64/spawn-helper 是 0644（未被脚本处理），darwin-arm64 是 0755；node_modules/node-pty/lib/unixTerminal.js:29 将 spawn-helper 传给 pty.fork。node-pty 的 prebuild.js 在 npm_config_build_from_source=true 时会删除整个 prebuilds 目录。

**修复建议**：对 prebuilds/darwin-arm64、prebuilds/darwin-x64 以及 build/Release/spawn-helper 中所有存在的文件 chmod，缺失时不中断安装；在 ignore-scripts 文档步骤中补充运行 node scripts/prepare-native-runtime.mjs。

### M-31. panel 参考采集失败后仍以 0 退出，严格验收可以缺少场景

- **严重度**：中（medium）
- **类别**：test-gap
- **位置**：`scripts/panel-native-capture.py:132`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #39

**触发/影响**：npm run panel:reference 的 file-menu 场景在 driver 超时或失败时只记录到 manifest['failures'] 后继续，进程最终退出码为 0；npm run panel:check 读取 reference manifest 时只看 scenes、不读 failures，于是预期场景自动少一个，所有剩余区域达到阈值就可能通过，file-menu 从未被比较。

**证据**：scripts/panel-native-capture.py:132-133 捕获 CalledProcessError/TimeoutExpired 后仅 append failures，脚本结尾没有检查 failures 或 sys.exit(1)；scripts/panel-report.py:24 直接取 manifest['scenes']，全文件没有引用 failures；panel-report.py:57-67 的 passed 也只由缺失实际截图或区域不达标决定。

**修复建议**：参考采集发生任何记录到的失败时让 npm run panel:reference 非零退出；panel-report.py 在 reference manifest.failures 非空或场景数与预期集合不一致时判定失败。

### M-32. cdp-report.json 在清理和 server shutdown 之后才写，失败运行会留下旧报告

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`scripts/panel-cdp-check.ts:279`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #40

**触发/影响**：server 已退出时 fetch(shutdown) 抛 ECONNREFUSED（不是 ENOENT），或 tracing.stop/browser.close/desktop.close 抛错，finally 会在第 279 行 writeFile 之前抛出，失败运行不会生成表示 failed 的 cdp-report.json；目录里仍是上一次运行的成功报告，而 docs/desktop.md:130 让用户以该文件为结果依据。

**证据**：scripts/panel-cdp-check.ts:273-280 的 finally 依次执行 tracing.stop/browser.close、desktop.close、model.close、web.close、fetch(shutdown)，最后才 writeFile cdp-report.json；第 278 行 catch 对非 ENOENT 错误直接 throw。sidebar-cdp-check.ts:1245 与 sidebar-search-cdp-check.ts:291 都在清理之前先写报告。

**修复建议**：在 finally 开头写 cdp-report.json（含 outcome），把清理放在其后或独立 try/finally 中；shutdown 失败只记录到报告，不要阻止报告落盘。

### M-33. Worker 会话的只读终端可通过 Cmd+V 写入 PTY

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`renderer/WorkspaceTerminal.tsx:71`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：integration-docs；原始发现编号 #42

**触发/影响**：选中 Worker 会话后打开右侧工作区并新建终端标签。xterm 以 disableStdin: true 创建，但用户复制一段带换行的命令后按 Cmd+V：自定义按键处理直接调用 window.echora.terminalWrite(id, text)，命令在该 Worker 的 cwd 执行，违反文档承诺的 Worker 终端只读。

**证据**：renderer/SidePanel.tsx:188 把 readOnly={session.kind === 'worker'} 传给 WorkspaceTerminal，但 renderer/WorkspaceTerminal.tsx:71 的 metaKey+v 分支不受 readOnly 约束，仍调用 terminalWrite(id, text)；desktop/main.ts:415-421 的 terminalWrite 只校验 id/data，不校验会话类型。xterm 的 disableStdin 只拦截 CoreService.triggerDataEvent（普通输入），attachCustomKeyEventHandler 在 _keyDown 中先执行，因此粘贴路径绕过限制。docs/desktop.md:49 与 docs/feature-roadmap.md 第 2 节承诺 Worker 的终端详情只读。

**修复建议**：在 WorkspaceTerminal 的自定义按键处理里对 readOnly 直接阻止粘贴（不调用 terminalWrite），并避免为只读会话创建可交互 PTY；如需硬性保证，让 terminalOpen 携带会话 id/kind，由 main 进程校验并拒绝 Worker 会话的 terminalWrite。

### M-34. 引用接近 2 MiB 的文件会生成超过 1,000,000 字符的 prompt，发送必然失败

- **严重度**：中（medium）
- **类别**：contract-mismatch
- **位置**：`renderer/Composer.tsx:99`
- **验证**：复核确认；本会话 HTTP 复现：引用 1.1MB 文本文件生成 1,100,096 字符 prompt，POST 返回 400「text: Too big」。
- **来源**：原始审查：critic；原始发现编号 #45

**触发/影响**：在 Composer 输入 `@` 选择一个大文本文件：`workspaceFile` 允许读取到 2 MiB（src/workspace.ts:11、78），`selectSuggestion` 把完整 `content` 加入 references（Composer.tsx:92-100）。发送时 `App.submit`/`submitHome` 用 `promptWithReferences` 把 references 序列化为 JSON 并作为 `text` POST（renderer/App.tsx:313、424）。`/sessions/:id/prompts` 的 `text` 上限是 1,000,000 字符（src/server.ts:185），请求体另有 4 MiB 上限（src/server.ts:76），而 JSON 转义还会放大内容。结果：一个约 1 MB 的 ASCII 文件加上普通提示就返回 400 `text: Too big`，接近 2 MiB 时还可能 413；界面没有在附加引用时做总大小校验，用户只看到原始 Zod 错误，必须移除引用才能发送。

**证据**：客户端只依赖单文件 2 MiB 的读取限制（src/workspace.ts:78），`Composer.selectSuggestion` 与 `promptWithReferences` 都没有校验序列化后的总长度；服务端 prompt `text` 明确限制 1,000,000 字符（src/server.ts:185），bodyLimit 为 4 MiB（src/server.ts:76）。文档宣称文件引用会附带读取时的内容，但大文件引用无法通过发送边界。

**修复建议**：在附加引用或发送前计算序列化后的总字符数/字节数，超过服务端限制时给出明确提示并阻止发送；或者提高服务端 prompt/body 限制到足以容纳允许的引用大小，并把引用大小上限统一到同一处配置，补充覆盖最大允许引用的测试。

### M-35. 侧边聊天删除成功后刷新失败会留下永久无法关闭的标签和无限加载

- **严重度**：中（medium）
- **类别**：correctness
- **位置**：`renderer/SidePanel.tsx:89`
- **验证**：1 位独立复核者确认；复核置信度 medium
- **来源**：原始审查：critic；原始发现编号 #46

**触发/影响**：关闭一个有消息的侧边聊天并确认。`close()` 先 POST `/sessions/<discussionId>/delete` 成功，再 `await refreshSessions()`；如果刷新失败（服务器重启、连接中断等），catch 会在 `localStorage.removeItem` 和关闭标签之前返回。此时讨论已在服务端删除，但标签和 `localStorage['echora.discussion.<tab>']` 仍指向它；下一次 `sessions` 刷新或窗口重载后 `discussion = sessions.find(...) ?? null` 变为 null（SidePanel.tsx:219-220），而创建逻辑只在挂载时 `if (!selected) create()`（SidePanel.tsx:235），于是永久显示“正在打开侧边聊天…”。再次关闭会对已删除的 ID POST delete 得到 404，catch 再次返回，标签永远无法关闭；重载窗口也不会恢复。

**证据**：SidePanel.tsx:85-93 对“删除失败”和“删除成功但刷新失败”使用同一个 catch 并直接 `setCloseError(...); return;`，于是已完成的服务端删除被回滚成未清理的客户端状态；`selected` 来自 localStorage 且没有与 `sessions` 做存在性校验/重建（SidePanel.tsx:219、235）。同一缺失的收敛逻辑还会在 `SideChat.create` 成功但刷新失败时留下一个不在 `sessions` 列表中的会话，重试会再创建一个新讨论。

**修复建议**：删除成功后无论刷新是否成功都清除 localStorage 并关闭标签；把 404 或 “Session not found” 视为已删除并继续关闭；当 `selected` 不在 `sessions` 中时显示可关闭/重新创建的恢复 UI，而不是无限加载。刷新失败只应影响侧栏数据，不应阻塞已完成的删除。

### M-36. 大文件行号栏渲染 10 万级 DOM 节点，单次按键明显卡顿

- **严重度**：中（medium）
- **类别**：performance
- **位置**：`renderer/WorkspaceFiles.tsx:410`
- **验证**：已复现（真实 Electron 45）
- **来源**：人工补充验证

**触发/影响**：打开一个约 600KB、10 万行的文本文件。FilePanel 为每一行渲染一个行号 &lt;div&gt;，且 text 每次变化都会重新渲染整个行号栏；接近 2MiB 的多行日志文件会放大到数十万节点。

**证据**：在 Electron 中打开 100,000 行文件：.file-line-numbers 下生成 100,000 个 div；从 reload 到编辑器可见约 824ms，单次按键耗时约 380ms。文件越大、行数越多越线性恶化。

**修复建议**：虚拟化行号栏或对超过阈值的大文件关闭行号；也可以用 CSS counter / 单一预渲染列避免为每行创建 React 节点。

### M-37. desktop e2e 未隔离 provider 环境，模型数量断言随本机凭据失败

- **严重度**：中（medium）
- **类别**：test-quality
- **位置**：`test/desktop.e2e.ts:145`
- **验证**：已复现（npm run test:desktop）
- **来源**：人工补充验证

**触发/影响**：测试把 process.env 原样传给 Electron，只排除了 ELECTRON_RUN_AS_NODE。若本机存在 ANTHROPIC_AUTH_TOKEN/ANTHROPIC_BASE_URL 等 provider 凭据，Pi 的内置模型会出现在目录中；测试却断言 .model-picker-row 恰好 2 个。

**证据**：本机直接运行 npm run test:desktop：Expected 2, Received 20，失败在 test/desktop.e2e.ts:145；用 env -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_BASE_URL -u ANTHROPIC_MODEL ... 清掉 provider 变量后同一测试通过（9.7s）。

**修复建议**：测试启动时清除所有 provider 凭据环境变量（或显式构造最小 env），并改为按 fixture 模型名称/数量过滤断言，而不是依赖全局精确数量。

## 低优先级

### L-1. listModels 忽略 ModelRuntime 的目录加载错误，静默返回缺失或空的模型目录

- **严重度**：低（low）
- **类别**：contract-mismatch
- **位置**：`src/runtime.ts:128`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：runtime-worker；原始发现编号 #47

**触发/影响**：models.json 结构非法或可用性刷新失败时，ModelRuntime.create 仍然 resolve，只把原因记录在 getError()；listModels 只映射 getAvailableSnapshot()，ModelCatalog 也没有错误字段。GET /models 因此成功返回一个缺少用户自定义模型（或为空）的目录，桌面模型选择器没有任何错误提示；用户选择缺失的模型后，任务初始化才以 “Unknown Pi model” 失败。

**证据**：src/runtime.ts:124-139 从不读取 runtime.getError()。用非法 models.json 探测 ModelRuntime：create 正常 resolve，getError() 返回 “Invalid models.json schema: ...”，而 /models 的响应仍是 200 且不含任何错误；test/ 中也没有覆盖 /models 错误路径的单元测试。

**修复建议**：在 ModelCatalog 中增加错误字段并返回 getError()，或在目录加载/可用性刷新失败时让 /models 返回明确错误，使桌面能显示配置问题而不是静默展示残缺目录。

### L-2. 搜索的大小写不敏感只对 ASCII 生效，非 ASCII 文本搜不到

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`src/store.ts:247`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：store-conversation；原始发现编号 #48

**触发/影响**：会话标题或消息正文包含非 ASCII 的大小写字母时，用小写形式查询会漏掉结果。例如标题为 `Ärger Protokoll` 的会话，`GET /sessions/search?q=ärger` 返回空数组，而 `q=ÄRGER` 能命中；德语、俄语、希腊语和带重音的拉丁文本都会出现同类漏检。

**证据**：SQLite 的 `lower()` 只折叠 ASCII。store.ts:247 和 :249 用 `instr(lower(text), lower(?))` / `instr(lower(title), lower(?))` 做匹配；实测 `searchSessions('ärger')` 对标题 `Ärger Protokoll` 返回 `[]`，`searchSessions('ÄRGER')` 返回该会话。JS 侧 snippet 用 `toLocaleLowerCase`，因此限制完全在 SQL 匹配端。

**修复建议**：改用 Unicode 感知的匹配方式：使用 FTS5 的 unicode61 tokenizer（或 ICU），或在写入时用 JS `toLowerCase()` 生成一份规范化文本列并对该列做 `instr` 匹配。

### L-3. 长文件名保存时临时名超过 NAME_MAX，合法文件无法保存

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`src/workspace.ts:114`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：workspace-terminal-account；原始发现编号 #50

**触发/影响**：保存文件名接近文件系统 255 字节上限的文件时，临时文件名是 "." + basename + ".echora-save-" + 36 字符 UUID，比原名多约 50 字节；open 抛出 ENAMETOOLONG，fileError 未映射该错误，HTTP 返回 500，用户无法保存这个本来可以正常读取的文件。

**证据**：在 macOS 上对 180 字符文件名调用 workspaceSave 成功，对 220/240/250 字符文件名均失败："ENAMETOOLONG: name too long, open '.../.aaa....echora-save-&lt;uuid&gt;'"；可保存的上限约在 205 字符左右。

**修复建议**：临时文件名不要拼接目标 basename，改用固定短名（如 `.echora-save-${randomUUID()}`）；同时可把 ENAMETOOLONG 映射为 400 而不是 500。

### L-4. 工作区 realpath 的 ELOOP/ENAMETOOLONG 被当作 500 并回传内部绝对路径

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`src/server.ts:40`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：http-server；原始发现编号 #53

**触发/影响**：直连工作区路由的 cwd 是符号链接环时（目录选择器可返回这种路径），parseWorkspaceDirectory 的 realpath 抛 ELOOP，只映射了 ENOENT/ENOTDIR/EACCES/EPERM，其余原样抛出，Fastify 返回 500，error 中包含 realpath 的完整内部路径。同类问题：schema 允许 32,768 字符的 path，超过 macOS/Linux PATH_MAX 时 workspacePath 的 realpath 抛 ENAMETOOLONG，也变成 500。

**证据**：实测：GET /workspace/tree?cwd=&lt;loop-a&gt;（loop-a 与 loop-b 互为符号链接）-&gt; 500 {"error":"ELOOP: too many symbolic links encountered, realpath '/var/folders/...'"}；GET /workspace/file?path=&lt;约 9000 字符的 a/a/.../x&gt; -&gt; 500 {"error":"ENAMETOOLONG: name too long, realpath '/private/var/...'"}。

**修复建议**：在 parseWorkspaceDirectory 与 workspace.ts 的 fileError 中把 ELOOP 映射为 403、ENAMETOOLONG/EINVAL 映射为 400（或把 path/cwd 的长度上限限制到实际文件系统允许的值），避免把无效输入和内部绝对路径当作 500 返回。

### L-5. 被新导航取代的 loadURL 会把 ERR_ABORTED 当加载失败显示给用户

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`desktop/main.ts:351`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：desktop-main；原始发现编号 #54

**触发/影响**：页面 A 尚未加载完成时，用户改地址栏导航到 B（或刷新/点链接后再导航）。Electron 让 A 的 loadURL 以 code: 'ERR_ABORTED' 拒绝；catch 只吞掉“downloads 里存在完全相同 URL 的下载”这一种 abort，于是 A 的 invoke 失败，BrowserPanel.navigate 的 catch 调用 setError，在 B 加载期间显示加载失败提示（B 慢或最终取消时一直保留）。另外下载 URL 用原始字符串比较，https://example.com 与 https://example.com/ 等 canonicalization 不同时会漏吞。

**证据**：desktop/main.ts:348-352：if (failure.code !== 'ERR_ABORTED' || ![...browserDownloads.values()].some(download =&gt; download.url === input.url)) throw cause;；renderer/SidePanel.tsx:421-428 每次 navigate 的 catch 都 setError(String(cause))。同一 handler 自己已经把 ERR_ABORTED 视为可预期错误，但只覆盖下载路径。

**修复建议**：对 ERR_ABORTED 一律当作导航被取代/取消：返回当前 browserState，或给 navigate 加代际/requestId，让 renderer 忽略过期导航的错误；仅在真正的 did-fail-load（code !== -3）时展示错误。下载判断应使用规范化 URL 或与 will-download 事件关联。

### L-6. 移除进行中的下载后，下一次进度事件会把它重新加回列表

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`desktop/main.ts:287`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：desktop-main；原始发现编号 #55

**触发/影响**：大文件下载进行中，打开下载列表点击“从列表中移除”（该按钮只要 download.path 非空就可点，进度中也常见）。remove-download 只执行 browserDownloads.delete(id)；随后 DownloadItem 的 updated/done 回调调用 publish(state)，无条件 browserDownloads.set(id, ...) 并再次推送完整列表，条目重新出现，用户感觉移除无效。

**证据**：desktop/main.ts:117-127 的 publish 每次都 set 并 send；284-289 的 remove 只 delete，没有记录忽略的 id，也没有 cancel；renderer/SidePanel.tsx:461 的移除按钮不按下载状态禁用（只检查 path 用于 reveal）。

**修复建议**：维护 removed/ignored download id 集合，publish 跳过这些 id；或在 remove 时调用 item.cancel() 并等待 done；至少在进行中的条目上禁用移除并提示。

### L-7. 空的 ECHORA_DATA_DIR 被解析成当前工作目录，而不是默认的 ~/.echora

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`desktop/main.ts:39`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：desktop-main；原始发现编号 #56

**触发/影响**：用 ECHORA_DATA_DIR= npm run desktop（shell 变量为空或未展开）或 env 文件空值启动桌面。resolve('') 返回进程 cwd（通常为仓库根目录或 /），server 会在那里创建 server.sqlite、server.lock.sqlite、server.log 并把它当作数据目录，静默偏离文档默认值；CLI 对空 --data-dir 则会报错。

**证据**：desktop/main.ts:39 使用 resolve(process.env.ECHORA_DATA_DIR ?? join(homedir(), '.echora'))，空字符串不会触发 ?? 默认值；同文件 25 行的 ECHORA_USER_DATA_DIR 用 truthiness、68 行的 ECHORA_AGENT_DIR 用三元，都把空值当未设置；src/cli.ts 的 parseOptions 对空的 --data-dir 直接抛错。

**修复建议**：对 ECHORA_DATA_DIR 先 trim 判空，空则使用 join(homedir(), '.echora')（或与 CLI 一致地拒绝），避免 resolve('') 落到 cwd。

### L-8. 缩进代码块中的 \(...\) 会被改写，代码内容被篡改

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/assistant-markdown-math.ts:56`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-state；原始发现编号 #57

**触发/影响**：助手输出包含 4 空格缩进的代码块（例如列表项里的缩进代码），内容为 “    \(x^2\)”。normalizeMarkdownMath 只在行首识别反引号/波浪线围栏，不识别缩进代码，把内容改成 “    $$x^2$$”；Markdown 仍按缩进代码块渲染，用户看到的是被修改后的 $$x^2$$ 而不是原文。

**证据**：实测 normalizeMarkdownMath("    \\(x^2\\)\n    y") 返回 "    $$x^2$$\n    y"。assistant-markdown-math.ts:52-71 的 openingFence 分支只处理 fenced code；108-114 对代码外文本统一转换。

**修复建议**：在行首识别 4 空格或 tab 缩进的代码块并整段跳过（或先解析 Markdown 块结构再处理），补缩进代码的回归测试。

### L-9. 未选择会话时设置中的插件页误报“还没有已安装的插件”

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/Pages.tsx:295`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-sidebar-pages；原始发现编号 #59

**触发/影响**：首次启动或停留在首页草稿（selected 为 null）时打开 设置→插件：CustomPage 的 effect 把 loading 设为 false 后直接 return，resources 保持 null，也没有发出请求。embedded 分支因此渲染“还没有已安装的插件”（技能页为“还没有可管理的技能”）；主界面的“插件”页则显示空白。用户会误以为确实没有插件/技能，而不是因为没有会话而未加载。

**证据**：Pages.tsx:290-296 在 session 为 null 时 setLoading(session !== null) 后提前返回；:489-499 的空列表文案条件包含 embedded/tab，却不区分 resources 是否曾经加载。

**修复建议**：区分“未选择会话/未加载”和“已加载且为空”：session 为 null 时渲染明确提示或错误状态；若要展示全局插件数据，应改用不依赖会话的接口。

### L-10. 删除二次确认菜单重建后焦点落回背景，键盘无法确认删除

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/SidebarProjects.tsx:257`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-sidebar-pages；原始发现编号 #60

**触发/影响**：右键聊天后用方向键选中“删除聊天”按 Enter：choose 会先 close()，SidebarMenu 的 close 在 :602 把焦点移回菜单锚点（聊天行的打开按钮），随后 action 递归打开“再次点击以删除”菜单。两次 setMenu 在同一事件中批处理，SidebarMenu 不会重新挂载，:601 的挂载聚焦 effect 不会重跑，焦点留在覆盖层背后的聊天按钮上。第二次 Enter 会打开该聊天而不是确认删除；菜单仍停在确认状态，键盘用户无法完成二次确认。

**证据**：SidebarProjects.tsx:256-260 的确认分支重新调用 threadOptions，:263 的 openMenu 使用默认 keyboard=false；SidebarMenu 的聚焦只在 :601 的 mount effect 执行，而 :602 的 close 在动作前主动聚焦背后的 anchor。

**修复建议**：不要为确认动作重建菜单：保留同一个菜单实例，只更新删除项文案和选中项（参考实现的做法）；或在重建后显式选择并聚焦“再次点击以删除”，不要在中间 close() 时聚焦背景锚点。

### L-11. 按行文本前缀过滤 diff 会误删内容行并保留扩展头

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/WorkspaceChanges.tsx:92`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-panel-markdown；原始发现编号 #61

**触发/影响**：删除一行 SQL/Lua 注释 `-- sql comment` 时 diff 行是 `--- sql comment`，被 `^--- ` 规则过滤，界面漏掉该删除且后续 oldLine 未递增，行号整体错位；新增内容 `++ x` 变成 `+++ x` 也会被过滤。反过来 `new file mode`、`similarity index 100%`、`rename from/to`、`Binary files ... differ` 不匹配该过滤规则，会被当作正文以 0/1 等假行号渲染（重命名 patch 中尤其明显）。

**证据**：WorkspaceChanges.tsx:91-92 `.filter(line => !/^(diff |index |--- |\+\+\+ )/.test(line))`；实测 git 输出：删除 `-- sql comment` 为 `--- sql comment`；新增 `++ plus line` 为 `+++ plus line`；纯重命名包含 `similarity index`、`rename from`、`rename to` 且无 hunk。

**修复建议**：按 diff 结构解析：跳过 `diff --git` 行及其后到第一个 `@@` 之间的所有元数据行，hunk 内部只用每行首字符（`+`、`-`、空格、`\`）判断类型，不要用整行文本前缀过滤。

### L-12. 重连已退出的内置终端时不显示退出状态，输入持续报错

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/WorkspaceTerminal.tsx:42`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：renderer-panel-markdown；原始发现编号 #62

**触发/影响**：在内置终端执行 exit 退出 shell（或进程自行退出），随后切换会话或收起后重新展开面板：WorkspaceTerminal 重新调用 terminalOpen，主进程对已有 id 返回 `{ output, running:false }`。渲染层忽略 running，只重放 output；而「进程已退出」提示只由在线 exit 事件生成，重放后不存在，光标仍表现为可用。用户继续输入时 terminalWrite 抛 Terminal process has exited，面板底部出现无法消除的错误，也没有重新启动终端的入口。

**证据**：WorkspaceTerminal.tsx:29-33 退出提示只在收到 exit 事件时写入，且未记录 dead 状态；WorkspaceTerminal.tsx:40-45 只使用 `snapshot.output`，完全忽略 `snapshot.running`；desktop/interactive-terminal.ts:12-14 对已存在 id 返回 running=false，:33-36 write 在 running=false 时抛错。

**修复建议**：根据 `snapshot.running` 初始化终端的 dead 状态：为 false 时写入退出提示、禁止 onData/粘贴并隐藏发送输入，或提供「重新启动终端」按钮；也可在该状态下关闭旧记录并重新 spawn。

### L-13. 新增的 Python 视觉对比测试没有任何执行入口

- **严重度**：低（low）
- **类别**：test-gap
- **位置**：`test/visual-compare.test.py:17`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：tests-quality；原始发现编号 #63

**触发/影响**：npm test 只匹配 test/*.test.ts；visual:capture/visual:check 只调用报告脚本，不运行 unittest，README/docs 也没有命令。test/visual-compare.test.py 永远不会执行，visual-compare.py 的指标计算和 99% 验收阈值回归不会被发现。

**证据**：package.json:15 的 test 是 `tsx --test test/*.test.ts`；package.json:24-26 的 visual 脚本只运行 visual-report.py；全仓库没有引用 visual-compare.test 的脚本或文档。

**修复建议**：增加例如 `test:visual` 的 npm 脚本运行 `python3 -m unittest test/visual-compare.test.py`，并在文档或 CI 中调用；或者把这些断言并入 visual:check。

### L-14. 参考 manifest 把 native 二进制记录为临时副本路径，临时目录被清理后 panel/session 脚本失败

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`scripts/visual-native-capture.py:67`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #64

**触发/影响**：visual:reference 把 bundle 复制到 tempfile.mkdtemp 的目录，并把 manifest['binary'] 写成该临时副本；panel-native-capture.py:22 和 visual-native-session.py:126 直接读取这个路径。macOS 周期清理 /var/folders 或手动清理后，npm run panel:reference、visual-native-session.py 会以 FileNotFoundError 失败。sidebar-native-capture.py:165 则改为硬编码包含 worktree digest 的 target 路径，--source 指向其他工作树时同样找不到 bundle。

**证据**：scripts/visual-native-capture.py:40-42 将 internal_bundle 放在 temporary 下，第 67 行写入 manifest['binary']；artifacts/visual-reference/manifest.json 当前值为 /var/folders/.../echora-native-reference-6x4q2mrk/.../gpui-chat-clone。scripts/panel-native-capture.py:22 使用 prior['binary'] 并 read_bytes()，visual-native-session.py:126 同样；sidebar-native-capture.py:165 硬编码 "Echora Electron Reference (echora-1e8977).app"。

**修复建议**：manifest 记录 source/target 下稳定 bundle 路径并校验 hash，或把二进制复制到 artifacts 内的稳定目录；下游统一使用该字段（或 gpui_capture_name.sh 动态解析），不要硬编码 digest。

### L-15. 构建哈希没有覆盖实际加载的 desktop 共享模块和 index.html

- **严重度**：低（low）
- **类别**：contract-mismatch
- **位置**：`scripts/panel-cdp-check.ts:49`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #65

**触发/影响**：桌面主进程运行时从 ../src/conversation.js、../src/errors.js 加载共享代码，但验收脚本只哈希 dist-desktop/desktop 下的文件；panel 脚本还漏掉 dist-renderer/index.html。捕获期间这些文件变化不会被结束时的哈希复核发现，manifest 仍记录为同一构建，截图与构建的对应关系不可信。

**证据**：scripts/panel-cdp-check.ts:49-51 的 buildPaths 只有 dist-desktop/desktop/main.js、preload.cjs 和 dist-renderer/assets 的 js/css；visual-electron-capture.ts:23-27、sidebar-electron-capture.ts:49-51 也只遍历 dist-desktop/desktop。实际桌面构建还产出并被 dist-desktop/desktop/server-client.js 引用的 dist-desktop/src/conversation.js、errors.js，以及 index.html。docs/electron-desktop-research.md:62、docs/desktop.md:128 声称记录构建文件哈希。

**修复建议**：递归遍历 dist-desktop 和 dist-renderer（包含 index.html 与 src/），对全部运行时文件计算哈希；或由构建步骤输出清单供脚本读取。

### L-16. 生成的实际验收产物和嵌套 fixture 仓库未被忽略，git add -A 会加入大量输出和 gitlink

- **严重度**：低（low）
- **类别**：test-gap
- **位置**：`.gitignore:13`
- **验证**：1 位独立复核者确认；复核置信度 high
- **来源**：原始审查：build-scripts；原始发现编号 #66

**触发/影响**：当前 artifacts/*-actual 下是脚本可再生成的输出（comparison 差异图、trace、failure 截图）；执行 git add -A 会把约 90MB、2375 个此类文件加入暂存区。artifacts/panel-reference/project 内含 panel-native-capture.py 创建的 .git，git add 会把它当作 embedded repository，只加入 gitlink，克隆后参考 fixture 内容缺失，panel:cdp 的 changes 场景失去可用仓库。

**证据**：git ls-files --others --exclude-standard 统计约 90MB 未跟踪非忽略文件，其中 artifacts/sidebar-actual 2133 个、panel-actual 135 个、visual-actual 87 个、sidebar-search-actual 20 个；git add -n artifacts/panel-reference/project 输出 "warning: adding embedded git repository"；.gitignore:10-13 只忽略了 codex-home、browser-data、empty-codex-home。

**修复建议**：忽略 artifacts/*-actual/（尤其 comparison/、cdp-trace.zip、failure 截图）与 artifacts/panel-reference/project/.git/；若参考基线需要入库，只保留 *-reference 下的 PNG、manifest 和 fixture 源文件。

### L-17. POST /sessions 的 cwd 含 NUL 时返回 500 并泄露内部路径

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`src/server.ts:44`
- **验证**：已复现（app.inject）
- **来源**：人工补充验证

**触发/影响**：cwd 是绝对路径但包含 \u0000 时，sessionInput 的长度/isAbsolute 校验通过；runtime.createSession 的 realpath 抛出 ERR_INVALID_ARG_VALUE，错误未被映射，最终返回 500。

**证据**：POST /sessions {"cwd":"/tmp/x\u0000"} → 500 {"error":"The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received '/tmp/x\\x00'"}。workspace 路由已有 !path.includes("\0") 的 refine，sessionInput 没有。

**修复建议**：sessionInput.cwd 增加 NUL refine，或把 realpath 的 TypeError 映射为 400；不要回传内部路径。

### L-18. /tasks 返回所有任务全文，桌面按 2s/3s 周期重复拉取

- **严重度**：低（low）
- **类别**：performance
- **位置**：`src/server.ts:200`
- **验证**：代码路径确认（未单独压测）
- **来源**：人工补充（代码审查）

**触发/影响**：GET /tasks 使用 store.listAllTasks() 返回所有会话的所有任务，包含最多 1,000,000 字符的 text（可能含引用文件全文）。App 在启动、focus、每 2s 轮询和每个 task/session 列表更新时请求它；TasksPage 挂载期间每 3s 再请求一次。

**证据**：src/server.ts:200 → src/store.ts:360-362；renderer/App.tsx:148-156,175-180,199-223；renderer/Pages.tsx:63-77。响应和前端 state 随任务数/提示长度线性增长。

**修复建议**：为 /tasks 返回摘要字段（id/session/title/status/时间）或分页；仅在任务面板请求全文；将轮询改为事件驱动或更长间隔。

### L-19. 首页提交在 prompt 失败后会重复创建空会话

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/App.tsx:414`
- **验证**：代码路径确认（未单独复现）
- **来源**：人工补充（代码审查）

**触发/影响**：submitHome 先 POST /sessions 创建会话，再 POST /sessions/:id/prompts。若第二步同步失败（请求体过大、服务端重启、会话被删除等），Composer 保留草稿；用户再次点击发送会再次创建会话，留下多个同标题空聊天。

**证据**：renderer/App.tsx:414-426；Composer.tsx:139-151 在 onSubmit 失败时 finishSubmission(false) 保留草稿。

**修复建议**：失败时删除刚创建的会话，或缓存待提交的 sessionId 并在重试时复用；只有 prompt 被接受后再 placeNewSession/openSession。

### L-20. 拉取请求页面的 Kind(All/PRs) 控件不参与任何过滤

- **严重度**：低（low）
- **类别**：correctness
- **位置**：`renderer/PullRequestsPage.tsx:83`
- **验证**：代码路径确认
- **来源**：人工补充（代码审查）

**触发/影响**：Kind 状态只用于渲染按钮和计数，rows 过滤只使用 status/query/sort；点击 All/PRs 不会改变结果或请求。

**证据**：renderer/PullRequestsPage.tsx:24, 49-51, 83-84；kind 在 rows 计算中从未被引用。

**修复建议**：实现对应过滤（例如 All 包含 issues）或移除该控件，避免误导。

### L-21. Browser find 超时后不移除 found-in-page 监听，重复超时会累积

- **严重度**：低（low）
- **类别**：resource-leak
- **位置**：`desktop/main.ts:388`
- **验证**：代码路径确认
- **来源**：人工补充（代码审查）

**触发/影响**：desktop:browser:find 设置 5s 超时；超时回调只 reject，不移除 contents 上的 found-in-page 监听。每次超时留下一个监听器，后续查找会累积。

**证据**：desktop/main.ts:388-397：timeout 回调中没有 contents.removeListener("found-in-page", found)；只有收到匹配结果的分支才移除。

**修复建议**：超时回调里同样 removeListener；用 try/finally 或统一 cleanup 管理监听器。

## 复核驳回（不计入问题）

以下 3 条是审查中提出、但被对抗性复核驳回的候选，保留以说明审查边界：

### R-1. e2e 只断言会话行可见，从不点击行或使用行菜单

- **位置**：`test/desktop.e2e.ts:471`
- **结论**：复核驳回。同一工作树的 scripts/sidebar-cdp-check.ts 已用真实 Electron + server 覆盖行点击、重命名、置顶、归档和“删除聊天 → 再次点击以删除”的完整流程，故该测试缺口不成立。

### R-2. workspace 保存只测了纯函数，PATCH 路由与编辑器冲突流程零覆盖

- **位置**：`test/workspace.test.ts:108`
- **结论**：复核驳回。scripts/panel-cdp-check.ts 已通过真实 Electron + IPC 向真实 server 发出 PATCH workspace/file，覆盖保存、409 冲突文案与保留编辑流程，故“零覆盖”不成立。

### R-3. visual:check 不看 manifest.completedAt，未完成的采集仍可能严格通过

- **位置**：`scripts/visual-report.py:37`
- **结论**：复核驳回。visual-report.py 的 passed 同时被 stateDifferences 门槛挡住；未完成采集的 manifest 仍会被判失败，故该失败场景当前不可达。

## 已检查且未发现问题的领域

- Electron：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`；CSP 禁止原始 HTML/脚本注入；`setWindowOpenHandler` 拒绝新窗口；主窗口与内置浏览器都有导航拦截；内置浏览器使用独立 session、关闭权限请求、无 preload。
- IPC：`desktop:request` 有路径白名单，拒绝 `/shutdown`、协议相对 URL 和反斜杠路径；renderer 不持有 server token。
- 工作区：路径必须在 cwd 内、realpath 后再次检查、`O_NOFOLLOW` 读取、2 MiB 预览上限、符号链接越界拒绝、原子替换保存、Git 参数使用数组传递。
- server：Bearer token 常量时间比较；拒绝浏览器 Origin 和非本机 Host；SSE 回放、exclusive cursor 与背压有测试；任务状态与事件在同一 SQLite 事务；迁移和恢复路径有测试覆盖。
- 渲染：Markdown 未使用 `dangerouslySetInnerHTML`/`rehype-raw`；链接协议受限；KaTeX/代码高亮走受信任库；未发现可利用的 XSS 或命令注入点。

## 建议修复顺序

1. **H-5**：修复 `#` 锚点导航导致 IPC 失效（同时修文件预览链接与 `assertSender` 的 URL 比较）。
2. **H-3**：活动视图对缺失会话跳过渲染；从 activity 状态中剔除已不存在的 id。
3. **H-4 / M-21**：FilePanel 卸载 flush；载入时记录 EOL/BOM 并在保存前还原。
4. **H-1**：按 `realpath` 串行化 workspace 保存的“重读-比较-rename”。
5. **H-2**：桌面连接 server 前做 API/协议版本握手；旧 server 不兼容时停止并提示。
6. **M-1 / M-2 / M-3**：删除顺序、模型切换 pending、默认思考强度一致性。
7. **M-4 / M-7 / M-23**：历史解码降级、文件/引用大小契约、终端 spawn 事务化。
8. **M-6 / M-20 / M-5**：Git diff 固定格式、变更面板解析、会话搜索 FTS/防抖。
9. 其余中优先级 UI 状态与资源清理，再处理低优先级和测试/脚本问题。

## 附录 A：原始发现与合并映射

原始审查共 67 条发现（含重复上报）。下表保留每条原始发现的编号、级别、位置和标题，便于核对没有遗漏；`合并到` 指向本报告中的唯一问题编号。

| 原始 # | 级别 | 位置 | 标题 | 合并到 |
| ---: | --- | --- | --- | --- |
| #1 | 高 | `src/workspace.ts:125` | 并发保存都通过 conflict 检查后互相覆盖，静默丢失一次编辑 | H-1 |
| #2 | 高 | `desktop/server-launcher.ts:24` | 复用旧版本 server 时只探测 /sessions，没有 API 版本校验，桌面会在启动阶段不可用 | H-2 |
| #3 | 高 | `renderer/sidebar-activity.ts:98` | 活动视图在会话被删除后引用不存在的会话，渲染直接崩溃 | H-3 |
| #4 | 高 | `renderer/SidebarProjects.tsx:429` | 活动视图渲染已删除会话时非空断言导致整窗崩溃 | H-3 |
| #5 | 高 | `renderer/WorkspaceFiles.tsx:312` | FilePanel 卸载时取消自动保存，未保存编辑静默丢失 | H-4 |
| #6 | 高 | `desktop/main.ts:84` | 文件预览中的 # 锚点链接会改变主窗口 URL，之后所有桌面 IPC 调用被拒绝 | H-5 |
| #7 | 中 | `src/runtime.ts:213` | 删除会话先删 Pi 会话目录、最后才提交删除，中途失败会留下历史已丢失的会话 | M-1 |
| #8 | 中 | `src/runtime.ts:271` | 模型切换在 worker 侧失败会让后续每个任务失败，model_change_pending 永久不清 | M-2 |
| #9 | 中 | `src/runtime.ts:186` | /models 报告的默认思考强度是 off，但 worker 实际默认是 medium | M-3 |
| #10 | 中 | `src/conversation.ts:157` | 完整但非法的引用提示词会让会话历史接口永久返回 500 | M-4 |
| #11 | 中 | `src/store.ts:228` | 会话搜索每次请求同步全量扫描消息文本，阻塞单线程 server | M-5 |
| #12 | 中 | `src/workspace.ts:167` | git diff 继承用户配置，颜色或前缀配置会让变更面板的文件路径全部错误 | M-6 |
| #13 | 中 | `src/server.ts:265` | 形似引用包装但 JSON 非法的 prompt 会让该会话历史接口永久 500 | M-4 |
| #14 | 中 | `src/server.ts:150` | content 与 expectedContent 各 2 MiB 超过 4 MiB 请求体上限，接近上限的文件无法保存 | M-7 |
| #15 | 中 | `desktop/main.ts:462` | 永久删除会话时不会关闭该会话的交互终端和内置浏览器，进程/页面泄漏到应用退出 | M-8 |
| #16 | 中 | `desktop/interactive-terminal.ts:15` | 同一终端 id 的并发 open 会创建两个 PTY，其中一个永久泄漏并重复推送输出 | M-9 |
| #17 | 中 | `desktop/main.ts:185` | desktopIdentity() 的失败被永久缓存，“重新连接”无法恢复；非法 client-id 直接阻塞启动 | M-10 |
| #18 | 中 | `renderer/App.tsx:171` | 侧栏偏好解析失败会中止启动且没有恢复路径 | M-11 |
| #19 | 中 | `renderer/App.tsx:308` | 面板已有持久化状态时会忽略 /side 和“会话详情”的初始标签请求 | M-12 |
| #20 | 中 | `renderer/App.tsx:622` | 首页 Composer 的 @ 引用请求使用空 sessionId，被桌面桥拒绝并报错 | M-13 |
| #21 | 中 | `renderer/assistant-markdown-math.ts:110` | 货币金额与后面的行内公式被合并成一个公式，渲染成 KaTeX 错误 | M-14 |
| #22 | 中 | `renderer/SidebarProjects.tsx:248` | 右键菜单动作保存打开菜单时的偏好快照，抹掉期间的后台更新 | M-15 |
| #23 | 中 | `renderer/SidebarProjects.tsx:341` | 分区标题和项目行的 drop 无条件 endDrag，聊天拖放被吞掉 | M-16 |
| #24 | 中 | `renderer/SidebarProjects.tsx:702` | IME 合成期间按 Enter 会提前保存项目名或选中图标 | M-17 |
| #25 | 中 | `renderer/Pages.tsx:78` | Needs review 过滤在 List 和 Classic 模式仍生效但控件被隐藏 | M-18 |
| #26 | 中 | `renderer/Pages.tsx:737` | 字号输入只接受范围内的值，重新渲染会重置中间输入 | M-19 |
| #27 | 中 | `renderer/SidePanel.tsx:116` | 面板从关闭状态打开时忽略 tab 请求，显示旧标签 | M-12 |
| #28 | 中 | `renderer/Composer.tsx:58` | 首页 Composer 的 @ 文件补全与引用请求使用空 session id，必然失败 | M-13 |
| #29 | 中 | `renderer/WorkspaceChanges.tsx:9` | 变更面板从 diff 头部解析路径出错：含空格路径带制表符，重命名/二进制退化为整行 | M-20 |
| #30 | 中 | `renderer/WorkspaceFiles.tsx:410` | 编辑 CRLF 文件会把整文件行尾静默改写成 LF 并写回磁盘 | M-21 |
| #31 | 中 | `renderer/WorkspaceFiles.tsx:310` | 一次读取/搜索错误会永久停用该文件面板的自动保存 | M-22 |
| #32 | 中 | `package.json:21` | test:desktop 直接运行已有构建产物，不构建也不校验版本 | M-24 |
| #33 | 中 | `test/desktop.e2e.ts:143` | 思考强度只在会话字段中断言，从未验证到达模型请求 | M-25 |
| #34 | 中 | `test/desktop.e2e.ts:146` | e2e 的模型选择是空操作：唯一模型等于默认模型，断言无法失败 | M-26 |
| #35 | 中 | `test/desktop.e2e.ts:321` | 终端 e2e 断言的文本就是输入回显，无法证明命令执行 | M-27 |
| #36 | 中 | `test/desktop.e2e.ts:95` | e2e 早期失败时清理抛 SyntaxError，掩盖原始错误并泄漏服务和临时目录 | M-28 |
| #37 | 中 | `scripts/visual-electron-capture.ts:19` | 验收脚本的临时目录从不清理，已累计泄漏 2.7GB | M-29 |
| #38 | 中 | `scripts/prepare-native-runtime.mjs:8` | spawn-helper 只在 postinstall 中按当前 Node 架构 chmod，ignore-scripts 或跨架构时交互终端不可用 | M-30 |
| #39 | 中 | `scripts/panel-native-capture.py:132` | panel 参考采集失败后仍以 0 退出，严格验收可以缺少场景 | M-31 |
| #40 | 中 | `scripts/panel-cdp-check.ts:279` | cdp-report.json 在清理和 server shutdown 之后才写，失败运行会留下旧报告 | M-32 |
| #41 | 中 | `renderer/App.tsx:177` | 复用旧版本 server 时桌面启动失败且无法新建会话 | H-2 |
| #42 | 中 | `renderer/WorkspaceTerminal.tsx:71` | Worker 会话的只读终端可通过 Cmd+V 写入 PTY | M-33 |
| #43 | 中 | `renderer/SidebarProjects.tsx:258` | 删除聊天不会关闭其桌面终端与浏览器视图，进程泄漏 | M-8 |
| #44 | 中 | `renderer/App.tsx:622` | 首页草稿的 @ 文件引用搜索请求被 IPC 白名单拒绝 | M-13 |
| #45 | 中 | `renderer/Composer.tsx:99` | 引用接近 2 MiB 的文件会生成超过 1,000,000 字符的 prompt，发送必然失败 | M-34 |
| #46 | 中 | `renderer/SidePanel.tsx:89` | 侧边聊天删除成功后刷新失败会留下永久无法关闭的标签和无限加载 | M-35 |
| #47 | 低 | `src/runtime.ts:128` | listModels 忽略 ModelRuntime 的目录加载错误，静默返回缺失或空的模型目录 | L-1 |
| #48 | 低 | `src/store.ts:247` | 搜索的大小写不敏感只对 ASCII 生效，非 ASCII 文本搜不到 | L-2 |
| #49 | 低 | `src/terminal.ts:49` | spawn 同步抛错后 DB 留下永久 running 的终端记录且无法停止 | M-23 |
| #50 | 低 | `src/workspace.ts:114` | 长文件名保存时临时名超过 NAME_MAX，合法文件无法保存 | L-3 |
| #51 | 低 | `src/workspace.ts:107` | 文档允许的 2 MiB 文件无法通过 PATCH 保存：两份全文超过 4 MiB 请求体上限 | M-7 |
| #52 | 低 | `src/server.ts:233` | 终端命令 spawn 同步抛错后返回 500 并留下永久 running 记录 | M-23 |
| #53 | 低 | `src/server.ts:40` | 工作区 realpath 的 ELOOP/ENAMETOOLONG 被当作 500 并回传内部绝对路径 | L-4 |
| #54 | 低 | `desktop/main.ts:351` | 被新导航取代的 loadURL 会把 ERR_ABORTED 当加载失败显示给用户 | L-5 |
| #55 | 低 | `desktop/main.ts:287` | 移除进行中的下载后，下一次进度事件会把它重新加回列表 | L-6 |
| #56 | 低 | `desktop/main.ts:39` | 空的 ECHORA_DATA_DIR 被解析成当前工作目录，而不是默认的 ~/.echora | L-7 |
| #57 | 低 | `renderer/assistant-markdown-math.ts:56` | 缩进代码块中的 \(...\) 会被改写，代码内容被篡改 | L-8 |
| #58 | 低 | `renderer/SidebarProjects.tsx:141` | 菜单动作闭包持有打开时的 preferences，后台未读更新会被覆盖 | M-15 |
| #59 | 低 | `renderer/Pages.tsx:295` | 未选择会话时设置中的插件页误报“还没有已安装的插件” | L-9 |
| #60 | 低 | `renderer/SidebarProjects.tsx:257` | 删除二次确认菜单重建后焦点落回背景，键盘无法确认删除 | L-10 |
| #61 | 低 | `renderer/WorkspaceChanges.tsx:92` | 按行文本前缀过滤 diff 会误删内容行并保留扩展头 | L-11 |
| #62 | 低 | `renderer/WorkspaceTerminal.tsx:42` | 重连已退出的内置终端时不显示退出状态，输入持续报错 | L-12 |
| #63 | 低 | `test/visual-compare.test.py:17` | 新增的 Python 视觉对比测试没有任何执行入口 | L-13 |
| #64 | 低 | `scripts/visual-native-capture.py:67` | 参考 manifest 把 native 二进制记录为临时副本路径，临时目录被清理后 panel/session 脚本失败 | L-14 |
| #65 | 低 | `scripts/panel-cdp-check.ts:49` | 构建哈希没有覆盖实际加载的 desktop 共享模块和 index.html | L-15 |
| #66 | 低 | `.gitignore:13` | 生成的实际验收产物和嵌套 fixture 仓库未被忽略，git add -A 会加入大量输出和 gitlink | L-16 |
| #67 | 低 | `desktop/main.ts:185` | client-id 内容无效时 bootstrap 永久失败，重新连接无法恢复 | M-10 |

人工补充项：

| 编号 | 级别 | 位置 | 标题 |
| --- | --- | --- | --- |
| M-36 | 中 | `renderer/WorkspaceFiles.tsx:410` | 大文件行号栏渲染 10 万级 DOM 节点，单次按键明显卡顿 |
| M-37 | 中 | `test/desktop.e2e.ts:145` | desktop e2e 未隔离 provider 环境，模型数量断言随本机凭据失败 |
| L-17 | 低 | `src/server.ts:44` | POST /sessions 的 cwd 含 NUL 时返回 500 并泄露内部路径 |
| L-18 | 低 | `src/server.ts:200` | /tasks 返回所有任务全文，桌面按 2s/3s 周期重复拉取 |
| L-19 | 低 | `renderer/App.tsx:414` | 首页提交在 prompt 失败后会重复创建空会话 |
| L-20 | 低 | `renderer/PullRequestsPage.tsx:83` | 拉取请求页面的 Kind(All/PRs) 控件不参与任何过滤 |
| L-21 | 低 | `desktop/main.ts:388` | Browser find 超时后不移除 found-in-page 监听，重复超时会累积 |

## 附录 B：关键复现摘要

- 并发保存：直接并发调用 `workspaceSave` 1761/5000 轮两份编辑都成功；真实 HTTP 并发 PATCH 48/200 轮两个请求都返回 200，磁盘只保留一份内容。
- 活动视图崩溃：真实 Electron 中删除处于 priority 的会话后触发 `Cannot read properties of undefined (reading 'id')`，`#root` 变空。
- 关闭工作区丢编辑：输入后立即收起面板，磁盘仍为原内容，重新展开显示旧内容。
- CRLF：打开 `first\r\nsecond\r\n`，编辑并等待自动保存后磁盘变为 `first\nsecond\nthird\n`。
- `#` 锚点：点击同文档锚点后 URL 变为 `index.html#section`，随后 `window.echora.bootstrap()` 报 `Desktop API is only available to the application window`。
- 非法引用提示词：POST prompts 返回 202，随后 `/conversation` 连续两次返回 500。
- 文件大小：2,097,152 字节文件 PATCH 返回 413；1.1M 个换行的 1.1MB 文件同样 413。
- 引用大小：引用 1.1MB 文本文件生成的 prompt 长 1,100,096 字符，POST 返回 400 `text: Too big`。
- NUL cwd：POST /sessions 返回 500 并回传 Node 的 `Received '/...\x00'`。
- 行号栏：10 万行文件生成 100,000 个行号节点，单次按键约 380ms（真实 Electron）。
- e2e 环境：本机 `npm run test:desktop` 期望 2 个模型行、实际 20 个；清除 provider 变量后通过。
