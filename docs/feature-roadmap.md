# agent-desktop 功能计划

构建基于 Electron 的 AI agent 桌面工作台，支持手机操控、本地与多设备运行、worktree 并行开发，统一管理会话、后台任务、浏览器与 GitHub 开发流程。

以下章节按实现先后排列，各功能先打通 local，再扩展到远端 device 与手机客户端。

## 1. 本地 Server 与单 agent 基础

已实现。运行方式见 [README](../README.md)，接口和恢复行为见 [本地 Server 协议](local-server.md)，SDK 调研依据见 [Pi SDK 调研](pi-sdk-research.md)。

- `local` 模式直接选择本地工作目录，启动本地 server 与 Pi agent。
- 使用官方 Pi Coding Agent SDK（`@earendil-works/pi-coding-agent`）作为单 agent 框架，当前锁定 `earendil-works/pi` v1.5.2；版本来源与核实日期统一见 [Pi SDK 调研](pi-sdk-research.md#版本与来源)。
- 复用模型接入、agent loop、文件读写与编辑、bash、上下文压缩、工具扩展和 skills；支持流式回复、工具执行展示、中断与继续。
- 通过 Pi 的 `AgentSession` 与 `SessionManager` 管理 agent 和会话历史；server 使用 SQLite 持久化任务、调度、事件与用量，负责后台进程管理和事件投递。

## 2. Electron 桌面布局

- 左侧：设备、项目与会话历史，支持搜索、切换和恢复会话。
- 中间：支持 `/` 命令与 `@` 引用的 composer、agent 回复、工具执行过程与后台事件，支持流式输出和运行控制。
- 右侧：以标签页展示 terminal、文件树、图片预览、code diff、side chat 与内置 browser。
- 提供 Custom 页面、任务面板与设置页的独立导航入口。
- side chat 使用独立会话，可将讨论结果交给 orchestrator；worker 详情提供只读查看。
- agent runtime 由独立 server 进程承载，桌面端通过统一 API 和事件流管理本地及远端会话、任务与执行状态。

## 3. Sandbox / Permission

- 参考 `@openai/codex` 的实现，将 sandbox 与 permission 分开配置：sandbox 约束执行环境的文件和网络访问，permission 决定操作的允许、询问或拒绝规则。
- 提供只读、工作区写入与完整访问预设，底层分别配置文件路径的读写范围与网络权限；支持指定工作目录、worktree 和额外授权路径。网络支持关闭、直接联网或受控代理，域名规则由代理执行，OS 隔离约束直连出口。
- 支持按需审批、仅信任已配置规则和从不询问等策略。审批界面展示设备、命令或工具、目标路径 / 域名与原因，支持单次允许、会话内允许、保存规则及拒绝；从不询问时按已有授权执行，超范围操作返回拒绝。
- 命令规则参考 Codex execpolicy，按可执行程序与参数前缀匹配；设置页可查看和修改规则，保存授权范围与审批记录。
- 按执行设备选择 OS 隔离后端：macOS 参考 Seatbelt，Linux / WSL2 使用 bubblewrap + seccomp，Windows 参考 Codex 的原生隔离进程与权限策略。
- server 管理策略、凭据与审批，Pi 会话及第三方扩展在受隔离策略约束的执行进程中运行；文件工具、命令和扩展子进程统一执行权限检查，模型请求通过 server 接入。
- 后台 bash、monitor、worker 与定时任务继承所属会话的策略，进程树的隔离持续至任务结束，worker 扩大权限需经统一审批；远端任务在对应设备执行隔离，本地 MCP 进程沿用策略，远程 MCP 调用按工具授权，Web Search 与 browser 接入网络授权。

## 4. 设置页：订阅 / API 管理与 Token 统计

- 复用 Pi 的订阅 OAuth 登录与 API key 接入，在设置页统一展示已配置的 provider、登录方式、账号或配置名称、所属设备、登录状态及当前选用配置。
- 支持添加、切换、重新登录、退出和移除订阅账号或 API 配置，让用户清楚掌握各设备上的登录方式。
- 每个桌面或手机客户端安装实例生成独立 `clientId`，仅统计归属于当前客户端的模型请求用量。
- 本地与远端请求均携带来源 `clientId`，orchestrator、worker、side chat 和定时任务的请求沿任务来源归属统计。
- 桌面与手机各自统计自身发起的请求；接续操作后的新请求归当前操作端，查看或同步已有会话不重复计入用量。
- 基于 Pi 归一化的 usage 汇总 token 总数，按 `provider + model` 展示输入、输出、缓存读取与缓存写入明细，支持累计及时间范围查询。
- 用量按唯一请求 ID 持久化记录，重连与事件重放保持统计一致。

## 5. Custom 页面

- 将 Skills、MCP、Extensions 集中到一个 Custom 页面，统一提供搜索、配置与状态管理。
- Skills：支持从本地目录或仓库导入，查看和编辑内容，以及更新、启停与移除。
- MCP：支持添加本地或远程 MCP server，管理连接配置，测试连接并查看可用工具。
- Extensions：支持安装、更新、启停和卸载 Pi 扩展，展示扩展提供的工具与命令。
- 配置按设备及全局 / 项目作用范围保存，展示实际执行设备上的安装、连接和生效状态。

## 6. Pi CLI 扩展 UI 的 GUI 适配

- 以现有 Pi CLI 扩展无需修改源码即可加载、交互和渲染为兼容目标，复用 SDK 的扩展加载、事件、命令和快捷键机制。
- 通过 `session.bindExtensions()` 注入自定义 `ExtensionUIContext`，提供完整 TUI 兼容宿主，向扩展呈现 `ctx.mode === "tui"` 与 `ctx.hasUI === true` 的交互语义。
- 将 `select / confirm / input / editor` 映射为 GUI 对话框，将通知、状态、运行指示、标题与文本 widget 映射到对应界面区域，保留返回值、取消和超时行为。
- 将 editor 文本读写、粘贴、补全与工具输出展开接入 composer 和会话界面；server 维护编辑器、主题和展开状态，使同步 getter 保持原有契约。
- `custom()`、组件式 widget、header / footer 和自定义 editor 通过 Pi TUI 兼容层运行，在 Electron 内嵌终端视图中显示；覆盖 `render(width)`、输入处理、重绘、主题、ANSI、中文字符宽度、光标、焦点、overlay、完成回调与组件释放。
- 工具的 `renderCall / renderResult`、工具 / 消息 / 会话条目 renderer 及 Markdown 转换沿用扩展实现，通过兼容层展示，保留流式更新与展开状态。
- 扩展及组件工厂在所选设备 server 的会话执行进程中运行，通过会话协议传递 UI 请求、状态和渲染帧，回传键盘、鼠标、粘贴与尺寸变化，支持本地和远端连接。
- 使用官方 questionnaire、modal-editor、overlay 和 tool / message renderer 示例验证兼容性，覆盖会话切换与扩展重载时的 UI 生命周期。

## 7. Composer：Slash Command 与 @ 引用

- 参考 Pi、Codex 与 Claude Code，在 composer 中输入 `/` 触发命令候选，展示名称、说明与来源，支持模糊搜索、参数提示和补全。
- 命令来源包括内置会话命令、Skills、prompt 模板和 Extensions 注册的命令，随当前会话与 Custom 配置更新；支持切换模型、压缩上下文、创建会话和调用 skill 等操作。
- 输入 `@` 触发上下文引用候选，支持搜索文件与目录、引用代码片段或指定行范围，在同一条 prompt 中添加多个引用。
- 引用以可见标签展示，发送前可预览和移除；提交时将引用路径、行范围及对应内容加入当前会话上下文。
- 候选搜索与内容读取基于当前会话的运行设备、项目和 worktree，支持本地及远端工作目录。
- 桌面与手机共用命令和引用能力，支持键盘或触屏选择；选中候选后可继续编辑，提交时执行命令或发送 prompt。

## 8. 图片应用内预览与标注

- 从文件树、会话附件、`@` 图片引用、拖入 / 粘贴的图片及浏览器截图打开应用内预览，支持适应窗口、原尺寸、缩放与拖动。
- 支持矩形框选、箭头、画笔与文字标注，可调整颜色和线宽，提供选择、移动、删除、撤销、重做与清空操作。
- 标注使用原图坐标保存，缩放与拖动时同步变换；保留原图、可编辑标注图层及合成标注稿。
- 将标注稿添加到 composer，附上文字说明，通过 Pi 的 `session.prompt(text, { images })` 发给 orchestrator；会话中可重新打开查看与继续标注。
- 本地与远端图片经所属设备 server 按文件权限读取，保留设备、worktree 和路径信息；标注结果可保存或导出到用户指定位置。

## 9. Bash 后台执行

- 为 Pi 内置 `bash` 增加后台模式，支持启动后台命令和将运行中的前台命令转入后台。
- `cargo check` 等长命令进入后台后立即返回 `taskId`，agent 继续推理和调用工具。
- 命令完成或超时后，向所属会话投递一次事件，包含退出状态、退出码、耗时和日志位置，唤醒 agent 自行决定下一步。
- 支持查看实时输出、读取完整日志和停止任务；terminal 面板同步展示运行状态。

## 10. Monitor 工具

- 新增内置 `monitor` 工具，接收监控命令、工作目录、描述与超时参数，启动后立即返回 `monitorId`。
- stdout 每行作为独立事件发送到当前会话，唤醒 agent 处理；stderr 写入日志。适用于日志错误、文件变化和任务进度监听。
- 命令退出、超时或主动停止后结束监控，发送最终状态；可使用 `tail -F`、文件监听器和进度脚本产生事件。
- 后台任务与 monitor 统一接入持久化事件队列：空闲时唤醒 agent，执行中在当前轮次结束后顺序处理事件。

## 11. Worktree 并行开发

- 支持为并行任务创建独立 Git branch 与 worktree，将 worker 绑定到对应工作目录。
- 创建时选择设备、仓库、基准分支或 commit、分支名与 worktree 完整目录；用户可按设备配置默认根目录，也可逐任务指定路径，或复用已有 worktree。
- worktree 路径属于所选运行设备：`local` 使用本机目录，`device` 使用对应远端设备上的目录。
- 各设备独立管理仓库和 worktree，跨设备通过 Git commit 或 patch 同步代码，支持同版本代码的跨平台验证。
- 展示每个 worktree 的设备、分支、路径、改动和关联任务，支持审查 diff、提交、合并，以及保留、复用或移除 worktree。

## 12. Orchestrator 与 worker

- 用户可指定 orchestrator 和多个 worker。每个实例对应独立的 Pi `AgentSession`，使用同一运行时与基础工具集，通过 prompt 配置角色，各自维护上下文。
- orchestrator 分派任务、协调进度、汇总结果；worker 可向 orchestrator 汇报、提问并接收后续指令。
- 用户 prompt 统一进入 orchestrator；worker 会话只读。运行时限制消息来源，禁止用户直接向 worker 投递 prompt。
- agent 间消息通过会话消息队列路由，携带发送方、接收方与任务标识，支持并行执行、状态查看和任务停止。

## 13. 定时任务与任务面板

- **当前会话 `trigger`**：仅向 orchestrator 暴露，worker 不可用。orchestrator 创建定时触发器，自动绑定其当前 `sessionId`，工具立即返回。到期后向原会话投递事件，唤醒 orchestrator 并延续当前上下文；orchestrator 可先结束本轮，无需通过 `wait` 或轮询等待。
- **新会话 `new_session`**：选择项目、初始上下文、运行设备、工作目录或 worktree、模型与初始 prompt，每次触发都创建独立的新会话并发送 prompt。例如按用户时区每天 09:00，在指定项目的新 Codex 会话中发送 `hello`。
- 支持指定日期时间、延迟执行、固定间隔、每日 / 每周 / 每月循环与 cron；支持自然语言输入，保存时区并展示下次执行时间。
- 提供内置 `schedule` 工具，显式选择 `trigger` 或 `new_session` 模式，支持创建、查询、修改、暂停、恢复与删除任务，与用户界面共用同一调度服务；工具定义与调用入口均按角色限制 `trigger`，仅允许 orchestrator 使用。
- 调度器随设备 server 常驻运行，持久化保存任务和执行状态，桌面或手机界面关闭后继续调度。
- 用户与 agent 创建的两类定时任务统一汇总到任务面板，展示执行模式、创建来源、目标会话或项目及上下文配置、执行设备、时间规则、状态和下次运行时间。
- 面板支持编辑、暂停、恢复、删除与立即执行，提供运行历史、日志、结果和关联会话；桌面与手机同步任务状态及完成通知。

## 14. Web Search 工具

- 新增内置 `websearch`，以统一参数调用不同搜索 provider，支持查询词、域名筛选与时间范围。
- 接入 DeepSeek Responses API 的 Web Search、Codex 原生 Web Search、Claude Code 原生 WebSearch。DeepSeek 使用 API，Codex 与 Claude Code 通过各自 SDK / CLI 适配原生搜索能力。
- 返回统一结构化结果：`provider`、`query`、`results[{title, url, snippet, publishedAt}]` 与 `citations`，保留来源链接，供 agent 引用及界面展示。

## 15. 内置 Browser

- 使用 Electron `WebContentsView` 与持久化 `Session`，支持多标签、导航和登录状态保存。
- 通过 Chrome 桥接扩展或 cookie 导出文件导入 Chrome cookies，写入 Electron cookie 存储，保留域名、路径、有效期等属性。
- agent 通过 CDP 获取 DOM、无障碍树和截图，执行打开页面、点击、输入、滚动与标签页切换；用户可在右侧查看和操作同一页面。

## 16. 远端 Device 与多设备运行

- `device` 模式选择用户自己的设备及远端工作目录；orchestrator 与各 worker 可分别指定设备。
- 支持 macOS、Linux、Windows 设备；同平台设备并行开发，跨平台设备执行兼容性测试，结果回传 orchestrator。
- 提供 SSH 与 Tailscale 接入：SSH 直接连接；Tailscale 提供私网连接，首次部署通过该网络上的 OpenSSH 或 Tailscale SSH 执行。
- 设备在手边：提供接入向导，现场配置 SSH 或 Tailscale、远程登录与连接测试，然后安装 server。
- 设备不在手边：要求已预先配置可用的远程接入与登录能力；未完成配置的设备不可使用。
- 首次连接参考 VS Code Remote SSH 与 t3code：探测系统、CPU 架构和 shell → 下载匹配的 server 与运行时 → 安装到用户目录 → 启动并建立 SSH 隧道或 Tailscale 连接。支持设备直接下载，也支持本地下载后通过 SSH 传输。
- 每台设备的 server 管理 Pi agent、工作目录、文件、terminal、diff、后台 bash、monitor 与会话存储；后续连接复用 server，并支持版本更新。
- 保存设备身份与连接方式；断线后重新连接原会话，恢复任务状态与未读事件，后台任务继续由设备 server 管理。

## 17. GitHub Issue / PR 面板

- 通过 GitHub API 同步指定仓库的 issues 与 PR，按状态、标签和负责人筛选，自动更新评论、提交与 CI 状态。
- Issue 可关联会话并交给 orchestrator 处理，跟踪从分析、修复到关联 PR 的进度。
- PR 展示描述、评论、diff、检查结果及合并状态，支持交给 agent 审查、修复反馈和合并 PR。

## 18. 手机客户端

- 提供 iOS / Android 客户端，参考 t3code 的共享 server 模型，通过一次性配对链接或二维码添加用户设备，经局域网或 Tailscale 连接设备 server。
- 手机端可选择设备、仓库、工作目录和 worktree，创建或恢复会话，向 orchestrator 发送 prompt，暂停、继续或停止任务。
- 桌面与手机展示同一会话、执行进度、后台事件、terminal 和 code diff；支持多端接续操作，agent 在所选电脑上持续运行。
- 手机端可查看 worker 进度、任务完成通知与 Issue / PR 状态，worker 会话沿用只读规则。

## 参考

- [Pi v1.5.2](https://github.com/earendil-works/pi/releases/tag/v1.5.2) · [Pi SDK](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/sdk.md) · [会话管理示例](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/examples/sdk/11-sessions.ts)
- [Pi Prompt Templates](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/prompt-templates.md) · [Skills](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/skills.md) · [Extensions](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/extensions.md)
- [Extension UI 契约](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/extensions/types.ts) · [交互模式 UI 实现](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/modes/interactive/interactive-mode.ts) · [Pi TUI](https://github.com/earendil-works/pi/blob/v1.5.2/packages/tui/README.md) · [RPC UI 支持范围](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/rpc-extension-ui.md)
- [扩展 UI 验证示例](https://github.com/earendil-works/pi/tree/v1.5.2/packages/coding-agent/examples/extensions)：`questionnaire.ts`、`modal-editor.ts`、`overlay-test.ts`、`built-in-tool-renderer.ts`、`message-renderer.ts`
- [Codex sandbox 调度](https://github.com/openai/codex/blob/main/codex-rs/core/src/sandboxing/mod.rs) · [Linux 隔离实现](https://github.com/openai/codex/blob/main/codex-rs/linux-sandbox/README.md) · [Windows 原生隔离](https://github.com/openai/codex/blob/main/codex-rs/mxc-sandbox/README.md) · [命令授权规则](https://github.com/openai/codex/blob/main/codex-rs/execpolicy/README.md)
- [Pi 图片输入接口](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/agent-session.ts) · [Electron nativeImage](https://www.electronjs.org/docs/latest/api/native-image)
- [Claude Code 更新记录：后台 Bash 与 Monitor](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
- [DeepSeek Responses API](https://api-docs.deepseek.com/api/create-response) · [Codex Web Search](https://developers.openai.com/codex/web-search/)
- [Electron WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view) · [Electron CDP](https://www.electronjs.org/docs/latest/api/debugger) · [Chrome Cookies API](https://developer.chrome.com/docs/extensions/reference/api/cookies)
- [VS Code Remote SSH](https://code.visualstudio.com/docs/remote/ssh) · [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)
- [t3code](https://github.com/pingdotgg/t3code) · [远程接入](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) · [远端架构](https://github.com/pingdotgg/t3code/blob/main/docs/internals/remote.md)
- [t3code 手机客户端](https://github.com/pingdotgg/t3code/blob/main/apps/mobile/package.json) · [Worktree 目录配置](https://github.com/pingdotgg/t3code/blob/main/docs/user/project-settings.md#worktree-location)
- [Git worktree](https://git-scm.com/docs/git-worktree)
