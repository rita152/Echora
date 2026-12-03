# Echora 功能计划

构建基于 Electron 的 AI agent 桌面工作台，支持手机操控、本地与多设备运行、worktree 并行开发，统一管理会话、后台任务、浏览器与 GitHub 开发流程。

以下章节按实际推进与后续实现顺序排列，各功能先打通 `local`，再扩展到远端 `device` 与手机客户端。

> **历史说明**：本文档保留原始路线图表述。第 3/7/8 节中的 `TasksPage`、`WorktreesPage`、`PullRequestsPage` 与 `ScheduledTasksPanel` 已在后续统一看板重构中合并为三列任务队列 Board 面板及按需覆盖视图（原新建任务弹窗中的图片附件与语音听写、以及旧审查详情内的 `Ask` 问答停靠栏亦已在该次重构中精简），原聊天顶部环境栏亦已演进为右侧停靠环境面板（`EnvironmentPanel`）；当前界面与协议以源码、README 及 [桌面使用说明](desktop.md) 为准。

## 进度总览

| 顺序 | 模块 | 状态 | 摘要 |
| --- | --- | --- | --- |
| 1 | 本地 Server 与单 agent 基础 | 已完成 | `local` 模式、CLI、SQLite 持久化、SSE 重放、图片输入与重启恢复 |
| 2 | Electron 桌面布局 | 已完成 | 三栏工作台、导航栏、首页项目上下文栏、工作区多标签及验证体系 |
| 3 | GitHub Issue / PR 面板 | 已完成 | 直连 GitHub API 与独立凭据、ETag 后台自动同步、`Issue → Session → PR` 生命周期绑定及会话环境栏（协议已支持跨端同步，远端设备与手机客户端界面见第 18/19 节） |
| 4 | 图片应用内预览与标注 | 已完成 | 统一查看器、缩放平移、矢量标注、图钉评论与导出、`@` 图片引用与内置浏览器截图直开预览、直接加入输入区与清空全部标注、原图与可编辑矢量图层/评论非破坏持久化、按设备权限校验及设备/worktree/路径元数据保留 |
| 5 | 内置 Browser | 已完成 | 独立 Browser 功能区与右侧面板多标签浏览、模型输出网址内联预览与全屏跳转、下载与清理、Chrome Cookie 文件/扩展导入及 Agent CDP 控制 |
| 6 | Composer：Slash Command 与 @ 引用 | 已完成 | 内置 `/` 命令（含 `/model` 模型切换）、Skills（`/skill:` 与 `$`）、提示词模板与扩展命令动态发现，`@` 文件/目录/图片/行范围/代码片段引用与 worktree/设备范围支持，交互与视觉对齐 ChatGPT App |
| 7 | 任务面板与定时任务 | 已完成 | Tasks 列表/四列看板/定时任务视图与新建弹窗；内置角色受限 `schedule` 工具、`trigger`/`new_session` 模式、自然语言与 Cron/时区解析、常驻调度器、运行历史/日志与跨端通知 |
| 8 | Worktree 并行开发 | 已完成 | 多设备 Worktree 创建/复用与默认根目录配置、并行 Worker 隔离工作树协同、跨设备 Commit/Patch 同步与同版本跨平台验证及统一 Worktree 管理界面 |
| 9 | 设置页：订阅 / API 管理与 Token 统计 | 已完成 | 多 Provider 订阅 OAuth 与 API Key 配置库管理、多设备同步切换、设置页 Token 明细统计及多设备/多 Agent/跨端接续归属视图 |
| 10 | Custom 页面 | 已完成 | 按设备及全局 / 项目作用范围管理 Skills（导入/创建/编辑/更新/启停/移除）、MCP（本地 stdio 与远程 HTTP 连接配置/测试/可用工具查看）与 Pi Extensions（安装/更新/启停/卸载及工具与命令展示），并实时生效于 Pi 会话 |
| 11 | 原生多 Coding Agent 接入 | 已完成 | 原生接入 Codex、Claude Code 与 Antigravity CLI，统一 Agent Harness 运行时（`PiSessionDriver` / `CodexSessionDriver` / `ClaudeCodeSessionDriver` / `AntigravitySessionDriver`）、`HarnessRegistry`、`Echora Host MCP Bridge`、权限审批、跨引擎 `CustomResourceService`、用量统计及桌面端多引擎 UI / 异构 Worktree 编排 |
| 12 | Sandbox / Permission | 未实现 | 文件与网络隔离、按需审批与命令授权规则 |
| 13 | Pi CLI 扩展 UI 的 GUI 适配 | 未实现 | 自定义 `ExtensionUIContext`、TUI 兼容渲染与对话框映射 |
| 14 | Bash 后台执行 | 未实现 | 长命令后台转入、事件唤醒与实时日志查看 |
| 15 | Monitor 工具 | 未实现 | 内置 `monitor` 工具、行输出事件与持久事件队列 |
| 16 | Orchestrator 与 worker | 未实现 | 已区分会话角色并强制 `worker` 只读；多 agent 编排与消息路由待实现 |
| 17 | Web Search 工具 | 未实现 | 内置 `websearch` 工具及 DeepSeek、Codex、Claude Code 搜索适配 |
| 18 | 远端 Device 与多设备运行 | 未实现 | SSH / Tailscale 自动接入、远程安装与多设备协同（手动远端端点与跨设备同步已随第 8 阶段提供） |
| 19 | 手机客户端 | 未实现 | iOS / Android 配对连接、多端接续与进度查看 |

## 1. 本地 Server 与单 agent 基础

已完成。运行方式见 [README](../README.md)，接口和恢复行为见 [本地 Server 协议](local-server.md)。

- `local` 模式直接选择本地工作目录，启动本地 server 与 Pi agent。
- 使用官方 Pi Coding Agent SDK（`@earendil-works/pi-coding-agent`）作为单 agent 框架，当前锁定 [earendil-works/pi v1.5.2](https://github.com/earendil-works/pi/releases/tag/v1.5.2)（`1.5.2`）。
- 复用模型接入、agent loop、文件读写与编辑、bash、上下文压缩、工具扩展和 skills；支持流式回复、图片输入（`POST /sessions/:id/prompts` 支持最多 8 张 PNG/JPEG/WebP/GIF 图片、总请求体上限 4 MiB）、工具执行展示、中断与继续。
- 通过 Pi 的 `AgentSession` 与 `SessionManager` 管理 agent 和会话历史；server 使用 SQLite 持久化会话、任务、终端命令、事件、全文搜索索引、对话检查点与用量，负责后台进程管理和事件投递。

## 2. Electron 桌面布局

已完成本机 Electron 三栏桌面工作台。界面支持浅色、深色和跟随系统主题，桌面通过受限的主进程接口连接独立本地 server，渲染界面不接触 server token。关闭窗口后已提交任务继续运行。运行与验证方式见 [桌面使用说明](desktop.md)。

- 标题栏提供侧栏开关、返回/前进、环境面板开关与工作区开关；聊天头部精简为可点击重命名的会话标题。窗口缩放时保持中栏可用，左右栏可折叠、拖动调宽，工作区可全屏。快捷键 `⌘/Ctrl+N/B/K/P/O/,` 依次用于新建会话、打开看板、搜索会话、搜索文件、添加项目和打开设置，`⌥⌘U` 切换任务动态。
- 左侧图标栏提供首页、看板（整合原任务面板、工作树与代码审查，见第 3/7/8 节）、插件（见第 10 节）、文件（独立文件页）和浏览器（见第 5 节），设置固定在底部。
- 左侧导航包含本机设备、置顶、自建分区、项目、普通对话、最近活动和归档聊天。列表可折叠、按项目或合并显示；会话支持最近更新或手动排序，项目、会话和分区均可拖动。
- 自建分区支持编辑、排序、新建会话、拖入项目或会话、批量归档和移除。活动视图按未读、运行中和空闲排序，以优先级和本地日期分组，支持置顶、全部标为已读、清除已读及停止运行后归档。
- 项目支持多个源目录，添加时解析真实路径并去重；可从现有目录添加，也可在 `Documents/Echora` 新建唯一目录并初始化 Git 仓库。
- 项目可新建会话、固定、编辑名称和源目录、设置图标、Emoji 与颜色，并支持 Finder 定位、批量归档聊天和移除。悬停卡片展示聊天与运行状态、Git 仓库和全部源目录。
- 普通会话和项目会话支持新建、固定、归档与恢复、双击重命名、移动项目、拖动排序和永久删除。普通会话可选择工作目录，新建会话可填写标题、Provider 和模型 ID。
- 首页在空会话状态下提供项目上下文栏，支持查看当前工作位置、切换或新建项目、切换与新建 Git 分支以及开关新建工作树（详见第 8 节）。
- 移除项目保留聊天；永久删除需在菜单中再次确认，并先停止所属任务与终端，再删除会话、子会话记录及私有会话文件，项目文件保留。
- 会话搜索覆盖标题、用户消息和助手回复，并显示正文片段；默认列出置顶和最近九个会话，支持方向键、Enter、`⌘/Ctrl+1–9`，以及新建会话、打开项目等快捷操作。文件搜索按路径模糊匹配文件和目录，并直接打开结果。
- Composer 支持 Enter 发送、Shift+Enter 换行、内置 `/` 命令与 `@` 引用，支持点击添加、拖入与粘贴图片和纯文本附件，可选择模型和思考强度并按目标保存草稿（详见第 6 节）。
- 中栏展示流式回复、图片附件预览、任务交接、压缩、重试和失败事件；支持自动跟随滚动，手动上滑或展开细节时暂停贴底，发送新消息或回到底部后恢复。运行中的新消息进入队列，“停止”取消当前运行和排队任务。
- 助手回复支持 Markdown、表格、任务列表、数学公式（KaTeX）、代码高亮、代码自动换行与复制，HTTP 链接通过系统浏览器打开，Markdown 图片点击可在查看器中预览。
- 连续思考和工具调用合并为可折叠活动块，展开后可查看文件读写、命令、参数、输出、错误和耗时；完成摘要按实际发生过的操作展示。
- 事件流断开时显示原因；重新连接会补齐历史并按事件游标恢复订阅。
- 右侧工作区按会话保存开关、标签顺序和当前标签，支持文件、变更、终端、侧边聊天、浏览器（见第 5 节）与图片（见第 4 节）标签，支持新增、拖动排序、方向键切换、中键或按钮关闭、双击重命名浏览器标签和全屏显示；关闭最后一个标签会收起工作区。
- 文件工具（支持右侧标签与左侧独立“文件”页）提供目录树、路径筛选、键盘选择、文本编辑、Markdown 预览与源码切换、图片预览、650ms 自动保存、`⌘/Ctrl+S` 保存和外部修改冲突处理。项目草稿可直接浏览和预览文件。
- 文件可通过默认应用、macOS 系统终端、Finder 打开或重新加载；Worker 的文件编辑只读。
- 工作区读取限制在会话目录内，拒绝越界路径和指向目录外的符号链接，文本文件上限 2 MiB，图片上限 32 MiB。
- Git diff 支持未提交、未暂存和已暂存范围，展示已跟踪文件改动，提供折叠、自动换行、统一或拆分视图、文件跳转、刷新和 `git apply` 命令复制。
- 终端区使用真实交互 shell，支持键盘输入、`cd`、Ctrl+C、复制粘贴、选择和尺寸调整；隐藏面板或重载界面保留进程，关闭标签或退出桌面结束进程。
- server 持久化会话命令记录、标准输出、错误输出与退出状态，支持停止；重启后会保留记录并将遗留的运行命令标为中止。
- 侧边聊天使用独立 Pi 会话，可新建讨论、确认后关闭并删除讨论，并将填写好的结论交给主会话。Worker 的消息、文件、工具和终端详情只读。
- 设置支持主题、界面字号、代码字号、环境面板默认展开和已归档聊天管理，并展示执行设备、数据目录、桌面客户端 ID、版本及 Pi 登录方式（账号与用量界面见第 9 节）。
- 桌面复用现有本地 server；连接不可用时启动编译后的 `serve`，server 重启后点击重新连接会读取新的连接信息并恢复事件订阅。
- 桌面保存固定的客户端 ID，通过受限接口和 Bearer token 访问本地 server；侧栏偏好、项目与分区、工作区标签、主题和字号保存在桌面端，草稿在界面导航中保留，会话、任务和事件从 server 恢复。
- 应用只运行一个实例，重复启动会聚焦现有窗口。
- 验证使用 `npm run check`、`npm test` 和 `npm run test:desktop`。Playwright 启动真实 Electron 与本地模型服务，覆盖会话、模型、工具、终端、文件、浏览器、独立讨论、重载恢复和 server 重启重连。

## 3. GitHub Issue / PR 面板

已完成。接口与同步协议见 [本地 Server 协议](local-server.md)。

**已实现**

- 支持通过 GitHub REST + GraphQL API 直接同步仓库数据与独立凭据接入（凭据以 `0600` 权限保存在服务端 `github-credentials.json` 中，支持个人访问令牌与企业版域名验证、脱敏快照、环境变量接入、`gh CLI` 导入与移除，并在 `auto` 模式下无令牌或 `gh` 时自动适配回退）。
- 列表、详情与写操作全部通过服务端统一路由提供（桌面主进程通过受限 IPC 委托本地 Server，同时天然供远端与手机客户端复用）：支持 All / PRs / Issues 切换、搜索及粘贴 GitHub 链接直达、Newest / Recently updated 排序，以及 Status、Involvement、Projects、Labels 筛选，支持 Pin、分组、每次增展 10 条（Show more / Show less）、加载骨架、部分仓库失败告警与窄屏自适应布局。
- 详情包含 Summary、Changes（split / wrapped diff）与 Timeline（合并提交、评论、评审与状态事件），展示检查（CI checks）、标签、负责人、评审人、Linked work 关联会话卡片、同步来源与 Stacked PR 链信息。
- 支持 ETag 条件缓存（`304 Not Modified`）与写后自动失效，以及评论、提交和 CI 状态的后台自动刷新：存在运行中 CI 检查时服务端与桌面界面自动加速至 15 秒轮询，通过 `session.github_updated` SSE 事件实时推送至所有活跃客户端，并在页面隐藏时暂停前端轮询、恢复可见后按 30 秒节流刷新。
- 支持用户明确触发的 GitHub 写操作：Merge（支持 merge / squash / rebase 及 Stack merge）、Ready for review / Draft、Close / Reopen、PR/Issue 评论、Submit review（Approve / Request changes / Comment）、行内评审回复、Resolve / Unresolve review thread 及请求 reviewers。
- 支持通过 `Send to agent`、`Fix findings` 与 `Resolve conflicts` 生成可编辑的主聊天草稿，并在创建会话后自动写入持久化生命周期绑定（SQLite `github_links` 表），结合分支匹配与 `Fixes/Closes/Resolves #N` 关键字持续将 Issue、关联会话、修复进度与关联 PR 合并跟踪；`worker` 会话保持只读（`403`），手动取消关联会记录 tombstone 避免后续轮询重复自动绑定；另可在详情内置 `Ask` 侧边聊天 dock（独立 `side_chat` 会话）中保留当前 PR/Issue 上下文进行问答。
- 支持在右侧停靠「环境面板」（`EnvironmentPanel`，位于 `renderer/ChatEnvironmentBar.tsx`）及右侧工作区「变更」标签顶部横幅展示执行设备、关联仓库、当前分支与未提交文件数、`Issue → Session → PR` 阶段标签及可展开的 CI 检查详情，支持弹窗内直接跳转对应 Issue/PR 或手动关联/解绑，并在“设置 → 常规 → 环境面板”（`代码仓库` / `拉取请求` / `外部编辑器` 开关）和“设置 → Git”及看板凭据弹窗中管理偏好与凭据。
- 与远端 Device（第 18 节）及手机客户端（第 19 节）的 UI 配对连接属于对应阶段工作，本阶段已完成 `apiVersion: 3` 的完整服务端 HTTP + SSE 多端同步契约。

## 4. 图片应用内预览与标注

已完成。

**已实现**

- 从工作区文件树 / 文件页、Composer 输入区附件（文件选择 / 拖入 / 粘贴）、`@` 工作区图片引用、内置浏览器“截取屏幕截图”、Tasks 新建任务附件与图片引用、会话用户消息图片与图片引用及助手 Markdown 图片直接打开统一的应用内查看器；支持全屏模态查看与“在侧面板中打开”。
- 支持适应窗口（`0`）、原尺寸 100%（`1`）、5%–800% 缩放（滚轮缩放、`⌘/Ctrl+±`、双击切换适应/原尺寸及缩放菜单 25%–200% 预设）与拖动画布平移。
- 支持基于原图自然坐标系的非破坏式矢量标注图层：选择（命中边框或内部选中、拖动移动、修改颜色与线宽、Delete/Backspace 删除）、画笔、文本输入、8 种形状（直线、箭头、矩形、椭圆、三角形、菱形、星形、心形）与标注橡皮擦；提供 13 种预设颜色、自定义取色器、2–32px 垂直滑块调粗细/字号、80 步撤销/重做、取消回退基线、清空全部标注（支持撤销与保存还原原图）以及直接添加到当前 Composer 输入区（同步更新输入区附件或 `@` 图片引用，不重复追加）。
- 支持图钉评论模式：点击图像放置评论图钉，查看、编辑与删除评论，气泡随位置自动翻转并自动持久化。
- 基于 SQLite（`image_assets`、`session_task_images`）与 `<dataDir>/image-assets/` 原子非破坏持久化保存原图、合成图、可编辑矢量标注 JSON、评论与来源元数据（`origin`、`device`、`cwd`、`worktree`、`path`、`sourceUrl`），重开会话、草稿或重载侧面板图片标签页后可直接恢复并继续编辑既有矢量对象与评论，并在删除会话时清理独占资产目录；按设备标识与 `allowedRoots` 策略校验并转发远端设备图片请求（桌面宿主通过 `DeviceEndpointRegistry` 按设备权限路由，`worker` 会话保持只读 `403`）。
- 支持复制图像到剪贴板、在默认应用中打开、在文件夹中定位以及另存为本地文件（支持保留原格式并在超过 48 MiB 限制时自动压缩或缩放导出）。
- Composer 支持将本地图片与 `@` 图片引用通过 Pi 的 `session.prompt(text, { images })` 发给会话（合并去重最多 8 张，不将 Base64 写入文本消息，支持 PNG/JPEG/WebP/GIF）。

## 5. 内置 Browser

已完成。

**已实现**

- 使用 Electron `WebContentsView` 与持久化 `Session`，为每个标签保存独立网页和导航历史，共享本机登录状态。
- 左侧导航栏提供独立「浏览器」功能区（对齐独立「文件」页的可折叠/可调宽侧栏、多标签列表、模型输出网址列表与常用站点），右侧工作区与独立浏览器页共享实时 `WebContentsView` 实例。
- 侧边栏浏览器自动内联模型输出的新网址并在对话中点击 HTTP/HTTPS 链接直接于侧栏浏览器打开，支持快捷切换模型输出的多个网址；侧边栏浏览器提供「全屏预览」按钮，可无重载跳转至独立浏览器功能区继续查看与操作，并支持返回原会话。
- 支持多标签、前进/后退、刷新、地址输入与搜索、页面内查找、缩放、打印、在系统浏览器中打开、网页截图到应用内查看器与剪贴板，以及清除 Cookies、缓存与下载记录。
- 提供下载列表（支持打开、定位或移除记录）、新标签页工具入口与常用站点记录，标签可双击重命名。
- 支持 macOS 本机一键直读 Chrome（及 Edge/Brave/Arc 等 Chromium 浏览器多配置文件）加密 Cookie 数据库（自动兼容 Chrome 130+ `v24` 主机哈希前缀，支持按当前站点或全部站点一键导入并在导入后自动刷新当前页面），同时兼容 Chrome 桥接扩展（内置 `extensions/chrome-cookie-bridge` Manifest V3 扩展与本机回环鉴权桥接服务）与 Cookie 导出文件 / 文本（JSON 数组与 Netscape `cookies.txt`，支持 `#HttpOnly_`），写入 Electron `persist:echora-browser` Cookie 存储并保留域名、路径、HttpOnly、Secure、SameSite 与有效期等属性。
- 为 Pi Agent 注册内置 `browser` 工具，通过 Electron `webContents.debugger`（CDP 1.3）与本机回环鉴权桥接执行打开页面、获取 DOM、获取无障碍树、截取截图（直接返回图像内容）、点击（支持 CSS 选择器、`backendNodeId` 与坐标）、输入文本、按键、滚动及标签页列举/新建/切换/关闭；Agent 操控的标签页实时同步到右侧工作区与独立浏览器功能区，用户可同步查看和操作同一页面。

## 6. Composer：Slash Command 与 @ 引用

已完成。

**已实现**

- 在 Composer（及 Tasks 新建弹窗）中输入 `/` 触发对齐 ChatGPT App 样式的单行候选浮层，统一覆盖内置命令（`/new`、`/continue`、`/compact`、`/side`、`/model`）、Skills（`/skill:<name>`）、提示词模板（Prompt Templates）与 Extensions 注册的命令；展示图标、名称、参数提示、单行说明与右侧来源标记（`内置` / `个人` / `项目` / `模板` / `扩展`），通过 `GET /workspace/commands` 与 `GET /sessions/:id/commands` 随当前会话、工作树与 Custom 配置动态刷新。
- 支持 `/model` 内联子菜单及 `/model <模型名>` 快捷切换模型与思考强度；支持 `$` 快捷唤起 ChatGPT 同款 Skills 候选面板并在输入区展示活跃技能标签；通过 Pi Worker 原生展开 `/skill:`、提示词模板与扩展命令并完整携带 `@` 上下文引用。
- 输入 `@` 触发本地/远端设备与指定 Git worktree 的工作区文件、目录、图片模糊搜索，支持 `@path:10-25` / `@path#L10-L25` 内联行范围语法、每行快捷“行范围”可视化预览与调整器、自定义代码片段引用弹窗，以及文件编辑器选区一键“引用 Lx–Ly”到输入区。
- 候选菜单、行范围/片段编辑浮层与引用标签全面适配桌面与触屏/移动端交互（`pointer: coarse` 增大点击热区与常驻操作按钮）；支持点击预览/编辑引用内容、图片直开应用内查看器与标注、拖放和粘贴多张图片与 UTF-8 文本文件附件，草稿与引用按目标保存，发送失败保留、成功仅清除已提交内容。

## 7. 任务面板与定时任务

已完成。调度器、看板与 HTTP/SSE 协议见 [本地 Server 协议](local-server.md)。

**已实现**

- 左侧图标栏“任务面板”统一汇总所有会话的 `prompt`、`continue` 和 `compact` 任务、本地待办与草稿，以及用户与 agent 创建的定时任务。
- 支持 List / Kanban / Scheduled 视图、按项目总览与四列钻取看板（Draft / In Progress / Awaiting you / Done）、Attention / Classic 模式切换、Needs review 筛选、“Ready for you”提示、置顶、快速添加、F2 重命名、详情浮层（备注、优先级、截止日期、Goal）、Draft 拖放/键盘排序、拖入 In Progress 发送、停止运行任务与跳转对应会话。
- 新建任务支持选择项目、Local / Worktree 运行环境、权限级别提示、模型与思考强度、图片附件、语音听写、`@` 文件引用、`/` 内置命令、存为草稿、设为目标以及草稿持久化。
- **当前会话 `trigger`**：仅向 orchestrator 暴露，worker（与 `side_chat`）在工具定义、执行入口及服务端接口均不可用。orchestrator 创建定时触发器后自动绑定当前 `sessionId` 并立即返回，可先结束本轮无需 `wait` 或轮询；到期后向原会话写入 `scheduled_task.triggered` 事件并提交唤醒任务，延续原有上下文。
- **新会话 `new_session`**：支持选择项目、初始上下文、运行设备、工作目录或隔离 Git `worktree`（自动创建独立分支与 worktree 目录）、模型与思考强度及初始 prompt，每次触发均创建独立新会话并发送 prompt。
- **时间规则、自然语言与时区**：支持指定日期时间（`once`）、延迟执行（`delay`）、固定间隔（`interval`）、每日（`daily`）/ 每周（`weekly`）/ 每月（`monthly`，自动适配大小月与闰年）与 5 段 `cron`（含 `@daily`/`@hourly` 等别名）；支持中英文自然语言解析与实时预览，持久化 IANA 时区并展示下次执行时间与倒计时。
- **内置 `schedule` 工具**：通过 Pi Worker IPC 接入服务端同一 `SchedulerService`，显式选择 `trigger` 或 `new_session` 模式，支持 `create`、`list`、`get`、`update`、`pause`、`resume`、`delete`、`run_now` 与 `history`；工具 schema 与服务端入口均严格校验会话角色。
- **常驻调度与重启恢复**：`SchedulerService` 随设备 server 常驻运行，基于 SQLite（`user_version = 10`，`scheduled_tasks` / `scheduled_task_runs` / `scheduled_notifications`）持久化任务配置、执行历史、结构化日志与通知，关闭桌面或手机界面后继续调度，重启后自动恢复运行记录与排期。
- **任务面板集成与跨端完成通知**：任务面板“定时任务”视图统一展示用户与 agent 创建的任务（执行模式、创建来源、目标会话或项目/目录/Worktree/上下文/模型、执行设备、时间规则、时区、状态与下次运行时间），支持新建/编辑、暂停/恢复、删除、立即执行、运行历史与结构化日志抽屉；服务端通过 `GET /schedules/stream` SSE 实时推送状态变更与跨端完成通知，桌面端同时提供应用内通知横幅、通知中心与系统级 OS 通知点击直达会话。

## 8. Worktree 并行开发

已完成。服务端 Worktree、并行 Worker 与跨设备同步协议见 [本地 Server 协议](local-server.md)。

**已实现**

- 首页项目上下文栏支持检测 Git 仓库、显示当前分支与未提交文件数、搜索并切换本地分支、创建并检出新分支、切换运行设备、开启工作树并配置基准分支/commit、自定义分支名、完整 worktree 目录或复用已有 worktree。
- 任务面板新建任务与草稿支持切换 Local / Worktree 模式、选择运行设备、基准分支或 commit、自定义分支名与 worktree 完整目录或复用已有 worktree，并在看板/列表卡片展示关联分支名；设置页 Git 分组支持按设备配置默认 Worktree 根目录、默认分支前缀以及管理远端执行设备（凭据以 `0600` 权限保存在 `remote-devices.json` 中）。
- 服务端通过 `WorktreeService` 与 SQLite（`user_version = 11`，`device_worktree_configs` / `worktrees` / `worktree_syncs`）统一管理本机与远端设备 Worktree（包括定时任务隔离 Worktree），支持按设备 `allowedRoots` 校验与元数据持久化。
- 支持将并行 `worker` 实例绑定到父 `orchestrator` 所属仓库的隔离 worktree 目录并行执行多任务协同（保留用户对 `worker` 会话直接写操作的 `403` 只读保护），提供 `/sessions/:id/workers`、`/workers/batch`、`/stop`、`/collect` 接口及仅对 `orchestrator` 暴露的内置 `worktree_worker` 工具，并在任务结束时向主会话推送 `worker.dispatched` / `worker.task_finished` 事件。
- 支持远端设备独立管理仓库与 worktree，跨设备通过 Git Commit Bundle（精确同步同版本 Commit SHA）或 Git Patch（二进制安全补丁及未跟踪文件）同步代码，并在目标设备隔离 worktree 中执行跨平台验证命令与持久化验证记录。
- 左侧导航栏提供独立「工作树」管理界面（`WorktreesPage`），统一汇总全部已连接设备的 worktree（设备、平台、分支、路径、未提交改动、ahead/behind、保留状态与关联会话/任务/并行 Worker），支持新建/复用 worktree、审查多范围 diff（未提交/未暂存/已暂存/相对基准分支）、提交、多策略合并（merge/squash/rebase/ff-only）、派发与汇总并行 Worker、跨设备同步与验证，以及保留、复用或移除 worktree。

## 9. 设置页：订阅 / API 管理与 Token 统计

已完成。服务端多 Provider 凭据管理与多维用量聚合协议见 [本地 Server 协议](local-server.md)。

**已实现**

- 桌面与 CLI 安装实例均生成并持久化独立 `clientId`，提交任务时随请求携带来源 `clientId`。
- 服务端 SQLite（`user_version = 12`）按唯一请求 ID 去重持久化 Pi 归一化用量，扩展记录 `device_id`、`device_name`、`agent_role`（`orchestrator` / `worker` / `side_chat` / `scheduled`）、`root_session_id` 与 `schedule_id`，保留 `GET /usage` 兼容接口并新增 `GET /usage/report` 多维汇总接口，重连与恢复重放保持一致。
- 服务端 `Accounts` 支持全部 Pi 内置及自定义 Provider 的订阅 OAuth 登录（覆盖 `auth_url`、`device_code`、`select`、`manual_code`、`text`、`secret` 交互提示）与 API Key / Provider 环境变量配置库（`echora-auth-profiles.json`，`0600` 权限，响应严格脱敏且不执行 `!command` 凭据），与 `auth.json`、`settings.json` 双向同步并在变更后即时刷新 `ModelRuntime` 可用模型目录。
- 设置页「配置」接入多 Provider 订阅与 API 凭据管理界面（`ProviderAccountsPanel`），支持按设备查看并统一展示已配置 Provider、登录方式（订阅 OAuth / OAuth / API Key / 环境变量）、账号/配置名称、所属设备、登录状态与当前选用/默认配置，支持添加、切换启用、设为默认、重新登录/更新 Key、退出登录与移除。
- 设置页新增「用量统计」视图（`TokenUsagePanel`），支持按当前客户端 `clientId`、全部客户端或指定客户端、累计/今日/近 7 天/近 30 天/自定义日期范围、执行设备及 Agent 角色筛选，展示输入、输出、缓存读取、缓存写入、总 Token、缓存命中率与估算费用，并提供按 `provider + model`、Agent 角色（`orchestrator` / `worker` / `side_chat` / `scheduled`）、执行设备（本机与已连接远端设备自动聚合）、来源客户端与跨端接续会话族的归属统计。

## 10. Custom 页面

已完成。服务端 Custom 资源管理、MCP 连接探测与扩展生命周期协议见 [本地 Server 协议](local-server.md)。

**已实现**

- 在左侧图标栏（“插件”）和设置页「集成 → 插件」提供统一的 Custom 资源管理界面，覆盖插件（Extensions）、技能（Skills）、MCP 与提示词模板（Prompt Templates）四个分类，支持搜索、作用范围筛选（全部 / 全局 / 项目）、手动刷新及加载诊断展示。
- **Skills**：支持从本地目录/文件或 Git 仓库（含子路径）导入技能、新建技能、应用内查看与编辑 `SKILL.md` 内容、从上游本地源目录 / Git 仓库 / Pi 包拉取更新、基于 Pi `settings.json` 规则启停与移除，并在变更后自动刷新 Composer `/` 与 `$` 候选目录。
- **MCP**：支持添加与编辑本地 `stdio`（命令、参数、工作目录、环境变量）及远程 `Streamable HTTP`（URL、Headers）MCP 服务器，敏感环境变量与认证 Header 响应严格脱敏并在编辑时支持保留原值；支持按全局（`<agentDir>/mcp.json`）与项目（`<cwd>/.pi/mcp.json`，含项目级覆盖）保存、启停、移除，直接通过 `@earendil-works/pi-mcp` 在实际执行设备上测试连接并展示延迟、版本、服务端说明与全部可用工具及参数 Schema；Pi Worker 在存在 MCP 配置时自动挂载内置 `createMcpExtension()` 使配置在会话中生效。
- **Extensions**：支持从 `npm:` 包、Git 仓库、本地 Pi 包目录或单个 `.ts/.js` 模块安装到全局或项目作用域，支持更新、启停（本地路径覆盖或 Pi 包 `extensions: []` 过滤）与卸载，通过 Pi `DefaultResourceLoader` 实时解析并展示各扩展注册的工具（`tools`）与 Slash 命令（`commands`）及加载错误。
- **按设备与作用域管理及实时生效**：支持在 Custom 页面切换本机与已连接远端执行设备及项目目录，服务端校验设备归属与 `allowedRoots` 权限边界，展示实际执行设备上的配置目录、安装、连接与生效状态，并在资源变更后自动回收空闲 Pi Worker 进程使改动即时生效。

## 11. 原生多 Coding Agent 接入（Codex / Claude Code / Antigravity CLI）

已完成（`apiVersion: 11`、`user_version = 15`；`local` Server 运行时、协议与 Electron 桌面端渲染进程多引擎 UI 已全部落地，接口与事件定义见 [本地 Server 协议](local-server.md)）。

**已实现**

- **四引擎原生驱动与默认注册**：通过 `registerDefaultDrivers()` 默认注册 `PiSessionDriver`、`CodexSessionDriver`、`ClaudeCodeSessionDriver` 与 `AntigravitySessionDriver`，并由 `HarnessRegistry` 提供版本探测、账号摘要/限额快照（`/harnesses`、`/harnesses/:id/check`、`/harnesses/:id/login`、`/harnesses/:id/logout`、`/harnesses/:id/rate-limits`）与原生 CLI 登录引导。
- **Echora Host MCP Bridge & 交互协议**：内置 `/mcp/host`（Streamable HTTP + `echora mcp-host` stdio 代理）按会话角色隔离暴露 `schedule`、`worktree_worker` 与 `browser` 工具；提供 `POST /sessions/:id/interactions/:interactionId/respond` 处理跨引擎审批、用户输入与表单问答；`POST /sessions/:id/handoff` 支持跨 `targetHarness` 会话交接。
- **统一事件投影、命令目录、用量统计与跨引擎资源同步**：`ConversationProjector` 统一持久化与重放 `agent.*` 归一化事件；`GET /models` 与 `GET /workspace/commands` / `GET /sessions/:id/commands` 聚合多引擎模型（含推理强度档位）与原生命令/`$` 技能；`GET /usage/report` 支持按 `harness` 过滤与 `byHarness` 聚合；`CustomResourceService` 支持 Codex TOML / Claude JSON / Antigravity JSON 原生 MCP 检测与同步、跨 `.pi`/`.agents`/`.claude`/`.agent` 的 `SKILL.md` Universal 符号链接同步、只读插件/Hook 诊断与配置/凭据变更后的空闲 Worker 自动回收。
- **桌面端多引擎 UI 与异构 Worktree 编排**：`ModelPicker`（首页草稿通过选择对应引擎模型自动切换目标 Harness）与 `NewSessionDialog` 支持新建会话时选择目标 Harness；`ModelPicker` 按已安装 Harness 分组展示模型、支持收藏并联动推理/思考强度滑块（`ModelPowerSlider`）；`Composer` 统一内置 `/` 命令并按当前 Harness 合并原生 Slash 命令、`$` 技能、`@` 引用与图片附件；右侧停靠 `EnvironmentPanel`（位于 `renderer/ChatEnvironmentBar.tsx`）展示会话引擎标识、Git 操作、本地服务、外部编辑器与 GitHub 关联（服务端 `POST /sessions/:id/handoff` 已支持跨 `targetHarness` 会话交接）；`Conversation` 与 `renderer/tool-groups.ts` 支持渲染跨引擎工具分组/Diff、实时执行计划卡片（`agent-plan-card`）、交互式审批与问答表单卡片（`agent-interaction-card`）及子 Agent 嵌套工具轨迹；设置页 `CodingAgentsPanel` 与 `TokenUsagePanel` 分别提供四引擎健康诊断/原生登录引导/限额查看与按 `harness` 筛选的用量归属统计；`CustomPage` 与 `BoardPage`（含 `CreateTaskModal`、`TaskDetailDrawer`、`QueueBoardView`、`ScheduledView`、`WorktreesView`）全面支持跨引擎资源同步及看板/定时任务/异构 Worktree 批量派发、汇总与合并。

### 11.1 设计目标与核心边界

- **坚持官方原生进程接入，严禁 API 反代方案**：不提取订阅 OAuth / Session 凭据搭建本地或第三方反向代理（即不伪装成 OpenAI `/v1/chat/completions` 或 Anthropic `/v1/messages` 接口交由 Pi `ModelRuntime` 调用）。反代方案仅借用底层模型推理配额，会彻底丢失各 Coding Agent 原生的 Agentic Loop、文件读写与补丁引擎、终端与 OS 沙箱、上下文压缩策略、原生权限评估链、子 Agent 编排以及项目级规则生态（`AGENTS.md` / `CLAUDE.md` / `.agent/rules`），同时存在凭据风控与协议脆弱性风险。
- **统一控制面 + 多原生 Harness 运行时（Multi-Harness Runtime）**：Echora Server 作为跨设备 AI 桌面控制面，在完整保留现有内置 `pi`（`@earendil-works/pi-coding-agent`）的基础上，新增 `codex`、`claude-code`、`antigravity` 三类原生 Agent Harness。各 Coding Agent 均由其**官方 CLI / Server / SDK 子进程**在目标 `cwd`（或隔离 Git Worktree）中直接执行推理循环、内置工具调用、上下文压缩与自身会话落盘；Echora 通过官方结构化进程间协议（stdio JSON-RPC 2.0 / 双向 NDJSON 流）托管生命周期，统一归一化事件投影、权限审批、宿主工具、资源管理与用量统计。
- **保留 Echora 核心不变量**：会话任务仍先写入 SQLite `tasks` 表顺序调度；SSE 事件流仍以 SQLite `events` 表递增游标为唯一重放事实源；关闭 Electron 窗口或断开客户端连接不影响后台 Agent 进程继续运行；Server 重启后将遗留 `running` 任务收敛为 `interrupted`，后续任务通过各 Agent 原生会话恢复机制（`thread/resume` / `--resume` / ACP Session Resume）无缝接续，不重复回放或丢失原生上下文。

### 11.2 三大 Coding Agent 原生协议调研结论与选型

基于本机 CLI 实测（`codex-cli 0.169+`、`claude 2.1.328+`）与官方最新协议文档（核实日期：2026-11-27），各引擎的官方原生接入协议与能力矩阵如下：

| 维度 | Pi（现有基线） | OpenAI Codex | Anthropic Claude Code | Google Antigravity CLI |
| --- | --- | --- | --- | --- |
| **原生接入主通道** | Node IPC 子进程 + `@earendil-works/pi-coding-agent` | `codex app-server --listen stdio://`（JSON-RPC 2.0，支持 `generate-ts` 强类型契约） | `@anthropic-ai/claude-agent-sdk`（底层 `claude -p --input-format stream-json --output-format stream-json --permission-prompts host`） | `agy acp --process-per-session`（Agent Client Protocol v1 JSON-RPC over `stdio` + `@agentclientprotocol/sdk`） |
| **辅助 / 探测通道** | `ModelRuntime` / `DefaultResourceLoader` | `codex --version`、`codex doctor`、`codex login` | `claude --version`、`claude auth status/login`、`claude doctor` | `agy --version`、`agy models`、`agy agents`、`agy acp --login`、`agy -p --output-format stream-json` |
| **原生会话持久化** | `<dataDir>/sessions/<id>/*.jsonl` | `~/.codex/` 线程存储（`threadId`：`thread/start`、`thread/resume`、`thread/fork`） | `~/.claude/projects/.../*.jsonl`（`session_id`：`--session-id`、`--resume`、`--fork-session`） | Antigravity 目录作用域会话存储（`conversation_id`：ACP `session/load`、`/fork`、`--conversation`） |
| **多模态与上下文** | `session.prompt(text, { images })` | `turn/start` `UserInput`（支持文本与本地图片路径/内联附件） | `stream-json` 用户消息 `text` + Base64 `image` 内容块 | `agy acp` 原生支持 Images 与 Embedded Resources（注：`agy` `stream-json` 仅支持 `text` 块） |
| **交互式权限与提问** | 规划于第 12/13 节 | `ServerRequest`：`item/{commandExecution,fileChange,permissions}/requestApproval`、`item/tool/requestUserInput` | SDK `canUseTool` 回调（stdio `control_request` / `control_response`）及 `AskUserQuestion` | ACP Permission Request（Allow / Deny）与 ACP Elicitation 提问表单（注：`agy` `stream-json` 不支持 `control_request`） |
| **运行中控制与压缩** | `abort()`、`compact()`、`steer`/`followUp` | `turn/interrupt`、`turn/steer`、`thread/compact/start` | `AbortController` 中断、`setModel()`、透传 `/compact` | ACP Cancel（终止工具与挂起审批）、运行中 Prompt Steer、`/compact` |
| **宿主专属工具注入** | 进程内 `customTools` | 会话级 MCP 注入（`-c mcp_servers.echora_host=...`）或 `item/tool/call` 动态工具 | SDK `mcpServers` / `--mcp-config` 叠加挂载（不启用 `--strict-mcp-config`） | ACP 会话 `mcpServers` 原生挂载（配合 `--process-per-session` 支持 stdio 与 HTTP MCP） |
| **原生认证复用** | `<agentDir>/auth.json` + 环境变量 | `~/.codex/auth.json`（ChatGPT 订阅 OAuth / Device Auth / API Key / `--oss`） | 系统 Keychain / `~/.claude` OAuth（Claude Pro/Max/Team/Enterprise）、`ANTHROPIC_API_KEY`、Bedrock/Vertex/Foundry | 系统安全钥匙串（Google OAuth / Gemini Enterprise）、`GEMINI_API_KEY`（需 `modelProvider: "gemini"`）、GCP ADC、`agy acp --login` |

关键技术选型依据：

1. **Codex 选用 `codex app-server` 而非 `codex exec --json`**：`codex exec --json` 为单轮非交互退出模式，不支持运行中交互式命令/补丁审批、不支持 `turn/steer` 与 `thread/compact/start`，且每轮冷启动开销高；`codex app-server` 是官方为 VS Code 扩展与 Codex Desktop 提供的一等公民长连接 JSON-RPC 2.0 服务，内置 `codex app-server generate-ts` / `generate-json-schema` 可直接生成精确 TypeScript 协议绑定，原生覆盖线程管理、实时流式增量、Diff/Plan 推送、审批回调、账号登录与配额查询。
2. **Claude Code 选用 `@anthropic-ai/claude-agent-sdk` 驱动本机/受管原生 `claude` 进程**：SDK 底层并非直连 HTTP API，而是启动原生 Claude Code CLI 子进程建立双向 `stream-json` 管道，支持 `--include-partial-messages`（实时流式 `text_delta` / `thinking_delta`）、`--forward-subagent-text`（携带 `parent_tool_use_id` 的子 Agent 轨迹）与 `--include-hook-events`。默认**不传 `--bare`**，从而完整保留用户的 Keychain/OAuth 订阅态、`CLAUDE.md` 自动发现、Hooks、LSP、Skills 与已安装 Plugins。
3. **Antigravity CLI 采用 `agy acp` 为主通道、`agy` CLI 子命令为辅助通道**：官方无头文档明确指出 `agy --input-format stream-json` 仅接受纯文本 `text` 内容块（发送图片块会以退出码 `1` 报错终止）、拒绝 `control_request` / `control_response`（退出码 `2`），且需要审批的工具会被静默 soft-deny。而官方 `agy acp`（`Antigravity ACP Server`，ACP v1 over `stdio`）原生完整支持图片与内嵌文件资源、流式工具与文件 Diff、交互式 Allow/Deny 权限审批、ACP Elicitation 提问表单、ACP Session Options 模型与思考强度切换（`Low` / `Medium` / `High` / `Extra` / `Max`）、会话恢复、Steer 插话与 Cancel 取消，并通过 `--process-per-session` 实现会话级进程与 HTTP MCP 隔离。

### 11.3 Echora 统一架构重构设计

#### 1. 领域模型与 SQLite 存储演进（`src/domain.ts`、`src/store.ts`）

- 新增引擎标识 `AgentHarnessId = 'pi' | 'codex' | 'claude-code' | 'antigravity'`。
- SQLite 升级 `user_version`（平滑向后兼容迁移）：
  - `sessions` 表新增 `harness TEXT NOT NULL DEFAULT 'pi'`、`external_session_id TEXT`（记录 Codex `threadId`、Claude `session_id`、Antigravity `conversation_id`）与 `harness_config_json TEXT`（保存会话级权限模式、沙箱策略、指定子 Agent 名称等可选参数）。已有历史记录的会话锁定其 `harness` 以确保原生上下文完整；若需切换不同 Coding Agent 接力，支持从当前会话一键「跨 Agent 分支（Handoff / Fork）」，创建目标 `harness` 新会话并注入前序结论与文件引用。
  - `usage` 表新增 `harness TEXT NOT NULL DEFAULT 'pi'`，使多维用量报表可同时按 `harness`、`provider + model`、`device`、`agentRole` 与 `clientId` 聚合。
  - `scheduled_tasks` 表（`new_session` 模式）与并行 Worktree Worker 接口新增可选 `harness` 字段，默认继承项目或全局默认 Harness。

#### 2. `AgentSessionDriver` 抽象与生命周期托管（`src/runtime.ts`、`src/drivers/`）

将当前 `Runtime` 对 `WorkerClient`（`pi-worker.ts`）的直接依赖解耦为统一的会话驱动接口 `AgentSessionDriver`：

- **统一驱动契约**：`initialize(config)`、`run(task, images)`（覆盖 `prompt` / `continue` / `compact`）、`steer(text)`、`abort()`、`setModel(model, effort)`、`snapshot()`、`respondInteraction(id, decision)`（处理权限审批与用户提问）、`close()`。
- **四套原生驱动实现**：
  - `PiSessionDriver`：封装现有 `WorkerClient` + `pi-worker.ts`，保持现有 Pi 行为、扩展加载与测试 100% 兼容；
  - `CodexSessionDriver`：启动并监管 `codex app-server --listen stdio://` 子进程，通过生成的 v2 协议类型收发 JSON-RPC 请求/通知，支持按工作区或会话隔离进程组并在异常退出时安全终止子进程树；
  - `ClaudeCodeSessionDriver`：在隔离 Worker 进程中驱动 `@anthropic-ai/claude-agent-sdk`（优先解析用户配置的本机 `claude` 可执行文件，回退至受管二进制），维持单会话 `stream-json` 热通道；
  - `AntigravitySessionDriver`：启动 `agy acp --process-per-session` 子进程，基于 `@agentclientprotocol/sdk` 建立 stdio JSON-RPC 连接，映射 ACP Session 创建/加载、Session Options 与流式更新。
- **空闲回收与配置热生效**：扩展 `Runtime.recycleIdleWorkers()` 为跨 Harness 空闲进程回收机制；当 Custom 资源、MCP 配置或账号凭据变更时，优雅关闭对应空闲驱动进程并在下次交互时按原生 `externalSessionId` 恢复。

#### 3. 事件流归一化与对话投影升级（`src/conversation.ts`、`renderer/tool-groups.ts`）

在完整保留既有 `pi.*` 事件重放兼容性的前提下，新增引擎无关的归一化事件命名空间 `agent.*`（事件载荷附带 `harness` 与可选原始字段摘要）：

- **流式消息与思考链**：将 Codex `item/agentMessage/delta` 与 `item/reasoning/*`、Claude `stream_event`（`text_delta` / `thinking_delta`）、Antigravity ACP 流式文本与 Thought 更新统一归一化为 `agent.message_start` / `agent.message_update` / `agent.message_end`，直接复用现有 `ConversationProjector` 与 Markdown / KaTeX 渲染管线。
- **工具调用、文件 Diff 与子 Agent 轨迹**：归一化为 `agent.tool_execution_start` / `agent.tool_execution_update` / `agent.tool_execution_end`，并在载荷中附带标准化 `category`（`read` / `edit` / `command` / `search` / `browser` / `mcp` / `subagent` / `other`）与可选 `patch` / `parentToolCallId`。升级 `renderer/tool-groups.ts` 的 `describeTool()`，适配 Codex（`commandExecution`、`fileChange`、`webSearch`）、Claude Code（`Read`、`Edit`、`MultiEdit`、`Write`、`Bash`、`Grep`、`Glob`、`WebSearch`、`Task`）与 Antigravity（`read_file`、`edit_file`、`write_file`、`run_command`、`invoke_subagent`）原生工具命名与参数结构，呈现一致的可折叠中文活动块、终端输出流与内联补丁视图。
- **实时计划与步骤列表**：新增 `agent.plan_updated` 事件，统一映射 Codex `turn/plan/updated`、Claude `TodoWrite` 与 Antigravity `update_steps` / Implementation Plan，在会话中栏或侧栏实时展示步骤进度。
- **交互式权限审批与提问事件**：新增 `agent.interaction_requested` / `agent.interaction_resolved` 事件及 `POST /sessions/:id/interactions/:interactionId/respond` 接口，统一承载三大原生 Agent 的命令/文件/MCP 权限确认与结构化提问（Elicitation / `AskUserQuestion` / `requestUserInput`），支持桌面与远端多客户端同步查看和响应，并与第 12 节 Sandbox / Permission 规则库共用持久化授权引擎。

#### 4. Echora 宿主专属工具桥接（`Echora Host MCP Bridge`）

为使外部原生 Coding Agent 同样无缝拥有 Echora 桌面工作台的三大内置宿主能力——**内置 CDP 浏览器控制（`browser`）**、**常驻定时任务调度（`schedule`）** 与 **并行隔离工作树派发（`worktree_worker`）**：

- 在 Echora Server 内实现标准 **`Echora Host MCP Bridge`**（同时支持本机回环鉴权 Streamable HTTP 端点与轻量 stdio 桥接命令 `echora mcp-host`），每个会话分配绑定 `sessionId` 与 `sessionKind` 的受限短期凭据：
  - `orchestrator` 会话暴露 `browser`、`schedule`（含 `trigger` 与 `new_session`）与 `worktree_worker`；
  - `side_chat` 与 `worker` 会话仅暴露 `browser` 与受限 `schedule`（仅 `new_session`），严格延续服务端角色边界。
- 会话启动时按各引擎原生会话级配置动态挂载 `echora_host` MCP 服务（Codex 通过 `thread/start` `config.mcp_servers` 注入；Claude Code 通过 SDK `mcpServers` 叠加注入且不覆盖用户 `.mcp.json`；Antigravity 通过 `agy acp` 会话 `mcpServers` 注入），**不篡改用户的全局 CLI 配置文件**。

#### 5. 全功能模块协同适配

- **二进制自动发现与健康诊断（`HarnessRegistry`）**：服务端启动及手动刷新时自动扫描系统 `PATH` 与标准安装位置（如 `~/.nvm`、`/opt/homebrew/bin`、`~/.local/bin`、`~/.claude/local`、`~/.gemini/antigravity/bin`）及用户自定义可执行路径，缓存各 CLI 的安装状态、版本号、协议能力与健康检查结果，通过 `GET /harnesses` 与 `POST /harnesses/:id/check` 暴露给前端。
- **设置页账号、认证与模型目录（衔接第 9 节）**：
  - 设置页「配置」新增「Coding Agents」管理分区：展示 Pi、Codex、Claude Code、Antigravity CLI 的连接状态、当前登录账号/订阅层级与速率限制（如 Codex `account/rateLimits/read`）；提供一键原生登录引导（本地浏览器 OAuth、Device Code、SSH 粘贴授权码 `agy acp --login` / `claude setup-token`、API Key 环境变量配置）与退出登录。
  - `GET /models` 与 Composer `ModelPicker` 升级为二级或分组结构（先选 `Agent Harness` 或按 Harness 分组展示模型，联动对应的思考强度档位：如 Codex `ReasoningEffort`、Claude `--effort`、Antigravity `Thinking level`）。
- **Composer：Slash 命令、`$` 技能、`@` 引用与图片（衔接第 4、6 节）**：
  - 内置 `/new`、`/continue`、`/compact`、`/side`、`/model` 对所有 Harness 统一生效；同时按当前会话所属 Harness 动态合并其原生 Slash 命令与技能目录（Codex `skills/list`、Claude `supportedCommands()`、Antigravity ACP Slash Commands），右侧来源标签标注 `Codex` / `Claude` / `Antigravity`。
  - `@` 文件/目录/行范围/代码片段引用统一编码并在驱动层转换为结构化 `<reference>` 上下文（Antigravity ACP 同步映射 Embedded Resources）；应用内标注后的合成图按各驱动原生多模态协议直传，不把 Base64 拼入纯文本历史。
- **Custom 页面跨引擎资源管理（衔接第 10 节）**：
  - Custom 页面支持按引擎作用域（`通用同步 / Pi / Codex / Claude Code / Antigravity`）浏览和管理自定义资源：
  - **Skills 一处编辑、多端生效**：利用四大引擎共同遵循的 `SKILL.md` 规范，支持在 Echora 中新建或导入技能后按需同步/软链至全局或项目级多引擎目录（`.pi/skills`、`.agents/skills` / `~/.codex/skills`、`.claude/skills`、`.agent/skills` / `~/.gemini/antigravity/skills`）。
  - **MCP 与插件生态**：支持读取并测试各引擎原生配置文件中的 MCP 服务器（`~/.codex/config.toml`、`~/.claude.json` & `.mcp.json`、`~/.gemini/config/mcp_config.json`），支持将 Echora 托管的 MCP 服务器一键同步或按会话注入目标引擎；分类展示 Pi Extensions、Codex Plugins、Claude Plugins/Hooks 与 Antigravity Plugins/Rules。
- **异构多 Agent 并行 Worktree 编排与跨设备运行（衔接第 7、8、16、18、19 节）**：
  - 支持在同一个项目中混合使用不同原生 Coding Agent：例如由 Claude Code 担任主会话 `orchestrator` 拆解架构，通过 `worktree_worker` 在三个隔离 Git Worktree 中同时派发 `codex`、`claude-code`、`antigravity` 并行实现或交叉执行 Code Review，并在 `Board` 面板的工作树与代码审查透镜中统一对比 Diff、运行验证与合并分支。
  - 第 18 节远端设备接入时，远端设备上的 Echora Server 直接探测并驱动远端本机安装的 `codex` / `claude` / `agy`；第 19 节手机客户端复用同一 HTTP + SSE 接口即可远程选择 Agent、发起任务并审批权限请求。

### 11.4 分阶段实施计划与验收标准

按风险可控、增量可测、现有功能零回归的原则分为五个阶段推进：

1. **阶段一：Multi-Harness 运行时底座与 `Echora Host MCP Bridge`**
   - 完成 SQLite schema 迁移（`sessions.harness`、`sessions.external_session_id`、`usage.harness`、`scheduled_tasks.harness`）与 `GET /harnesses` 探测接口；
   - 抽离 `AgentSessionDriver` 接口并将现有 Pi 迁移为 `PiSessionDriver`，升级 `ConversationProjector` 支持 `agent.*` 归一化事件与 `agent.interaction_*` 审批通道；
   - 实现 `Echora Host MCP Bridge`，将 `browser`、`schedule`、`worktree_worker` 封装为带会话角色鉴权的标准 MCP 工具服务；
   - **验收**：`npm run check`、`npm test` 与现有 `npm run test:desktop` 全量通过，Pi 会话零回归，MCP 宿主桥接通过独立协议单测。
2. **阶段二：OpenAI Codex 原生接入（`codex app-server`）**
   - 使用 `codex app-server generate-ts` 生成协议类型并实现 `CodexSessionDriver`；
   - 打通 `initialize`、`thread/start`、`thread/resume`、`turn/start`（含图片附件与 `effort`）、`turn/interrupt`、`thread/compact/start`、流式通知归一化、命令/文件修改审批回调、宿主 MCP 注入与 Token 用量入库；
   - **验收**：基于本地 Fake JSON-RPC `app-server` 覆盖建连、流式输出、工具与 Diff 投影、审批允许/拒绝、中断恢复、崩溃重连与用量去重集成测试；本机已安装 `codex` 时完成真实端到端冒烟验证。
3. **阶段三：Anthropic Claude Code 原生接入（`@anthropic-ai/claude-agent-sdk`）**
   - 引入 `@anthropic-ai/claude-agent-sdk` 并实现独立子进程托管的 `ClaudeCodeSessionDriver`；
   - 打通双向 `stream-json` 会话创建与 `--resume` 恢复、图片内容块输入、实时 `text_delta` / `thinking_delta`、子 Agent `parent_tool_use_id` 嵌套活动展示、`canUseTool` 权限与提问回调、宿主 MCP 挂载以及 `result.modelUsage` 分模型精确计费入库；
   - **验收**：基于模拟 `stream-json` CLI 桩程序覆盖多轮对话、权限拦截、`/compact`、异常退出恢复与分模型用量对账测试；本机 `claude` 环境完成真实会话与工具调用验证。
4. **阶段四：Google Antigravity CLI 原生接入（`agy acp` + `agy` CLI）**
   - 引入 `@agentclientprotocol/sdk` 实现 `AntigravitySessionDriver`，管理 `agy acp --process-per-session` 子进程；
   - 打通 ACP 会话创建与按 `conversationId` 恢复、Images 与 Embedded Resources 多模态上下文投递、ACP Permission Request 与 Elicitation 提问表单、ACP Session Options 模型与思考强度切换、宿主 MCP 注入、五种认证方式状态识别与增量 Token 统计；
   - **验收**：基于本地 Mock ACP Server 覆盖完整 ACP JSON-RPC 生命周期、权限审批、取消中断与会话恢复单测；在安装 `agy` 的环境中验证 CLI 探测、`agy acp` 交互与内置浏览器工具联动。
5. **阶段五：桌面工作台 UI、Custom 跨引擎协同与异构编排验收**
   - 升级首页 `HomeContextBar`、新建会话、`ModelPicker`、`ChatEnvironmentBar` 与 `Board` 面板（看板 / 定时任务 / 工作树视图）支持选择与展示原生 Coding Agent，在中栏对话流接入统一的权限审批与提问交互卡片；
   - 升级设置页「Coding Agents」状态/登录管理面板、`TokenUsagePanel` 按 Harness 筛选维度以及 `CustomPage` 的跨引擎 `SKILL.md` / MCP 同步与插件浏览；
   - **验收**：扩展 Playwright 桌面端 E2E 测试（`npm run test:desktop`），覆盖多 Coding Agent 切换、会话重启接续、交互式权限审批、宿主 `browser` / `schedule` 工具调用及异构 Worktree Workers 并行派发与结果汇总。

## 12. Sandbox / Permission

未实现。当前文件工具、bash 与扩展以本机用户权限运行。

- 参考 `@openai/codex` 的实现，将 sandbox 与 permission 分开配置：sandbox 约束执行环境的文件和网络访问，permission 决定操作的允许、询问或拒绝规则。
- 提供只读、工作区写入与完整访问预设，底层分别配置文件路径的读写范围与网络权限；支持指定工作目录、worktree 和额外授权路径。网络支持关闭、直接联网或受控代理，域名规则由代理执行，OS 隔离约束直连出口。
- 支持按需审批、仅信任已配置规则和从不询问等策略。审批界面展示设备、命令或工具、目标路径 / 域名与原因，支持单次允许、会话内允许、保存规则及拒绝；从不询问时按已有授权执行，超范围操作返回拒绝。
- 命令规则参考 Codex execpolicy，按可执行程序与参数前缀匹配；设置页可查看和修改规则，保存授权范围与审批记录。
- 按执行设备选择 OS 隔离后端：macOS 参考 Seatbelt，Linux / WSL2 使用 bubblewrap + seccomp，Windows 参考 Codex 的原生隔离进程与权限策略。
- server 管理策略、凭据与审批，Pi 会话及第三方扩展在受隔离策略约束的执行进程中运行；文件工具、命令和扩展子进程统一执行权限检查，模型请求通过 server 接入。
- 后台 bash、monitor、worker 与定时任务继承所属会话的策略，进程树的隔离持续至任务结束，worker 扩大权限需经统一审批；远端任务在对应设备执行隔离，本地 MCP 进程沿用策略，远程 MCP 调用按工具授权，Web Search 与 browser 接入网络授权。

## 13. Pi CLI 扩展 UI 的 GUI 适配

未实现。

- 以现有 Pi CLI 扩展无需修改源码即可加载、交互和渲染为兼容目标，复用 SDK 的扩展加载、事件、命令和快捷键机制。
- 通过 `session.bindExtensions()` 注入自定义 `ExtensionUIContext`，提供完整 TUI 兼容宿主，向扩展呈现 `ctx.mode === "tui"` 与 `ctx.hasUI === true` 的交互语义。
- 将 `select / confirm / input / editor` 映射为 GUI 对话框，将通知、状态、运行指示、标题与文本 widget 映射到对应界面区域，保留返回值、取消和超时行为。
- 将 editor 文本读写、粘贴、补全与工具输出展开接入 composer 和会话界面；server 维护编辑器、主题和展开状态，使同步 getter 保持原有契约。
- `custom()`、组件式 widget、header / footer 和自定义 editor 通过 Pi TUI 兼容层运行，在 Electron 内嵌终端视图中显示；覆盖 `render(width)`、输入处理、重绘、主题、ANSI、中文字符宽度、光标、焦点、overlay、完成回调与组件释放。
- 工具的 `renderCall / renderResult`、工具 / 消息 / 会话条目 renderer 及 Markdown 转换沿用扩展实现，通过兼容层展示，保留流式更新与展开状态。
- 扩展及组件工厂在所选设备 server 的会话执行进程中运行，通过会话协议传递 UI 请求、状态和渲染帧，回传键盘、鼠标、粘贴与尺寸变化，支持本地和远端连接。
- 使用官方 questionnaire、modal-editor、overlay 和 tool / message renderer 示例验证兼容性，覆盖会话切换与扩展重载时的 UI 生命周期。

## 14. Bash 后台执行

未实现。

- 为 Pi 内置 `bash` 增加后台模式，支持启动后台命令和将运行中的前台命令转入后台。
- `cargo check` 等长命令进入后台后立即返回 `taskId`，agent 继续推理和调用工具。
- 命令完成或超时后，向所属会话投递一次事件，包含退出状态、退出码、耗时和日志位置，唤醒 agent 自行决定下一步。
- 支持查看实时输出、读取完整日志和停止任务；terminal 面板同步展示运行状态。

## 15. Monitor 工具

未实现。

- 新增内置 `monitor` 工具，接收监控命令、工作目录、描述与超时参数，启动后立即返回 `monitorId`。
- stdout 每行作为独立事件发送到当前会话，唤醒 agent 处理；stderr 写入日志。适用于日志错误、文件变化和任务进度监听。
- 命令退出、超时或主动停止后结束监控，发送最终状态；可使用 `tail -F`、文件监听器和进度脚本产生事件。
- 后台任务与 monitor 统一接入持久化事件队列：空闲时唤醒 agent，执行中在当前轮次结束后顺序处理事件。

## 16. Orchestrator 与 worker

未实现。数据模型和接口已区分 `orchestrator`、`side_chat` 与 `worker`，并对 `worker` 会话强制只读。

- 用户可指定 orchestrator 和多个 worker。每个实例对应独立的 Pi `AgentSession`，使用同一运行时与基础工具集，通过 prompt 配置角色，各自维护上下文。
- orchestrator 分派任务、协调进度、汇总结果；worker 可向 orchestrator 汇报、提问并接收后续指令。
- 用户 prompt 统一进入 orchestrator；worker 会话只读。运行时限制消息来源，禁止用户直接向 worker 投递 prompt。
- agent 间消息通过会话消息队列路由，携带发送方、接收方与任务标识，支持并行执行、状态查看和任务停止。

## 17. Web Search 工具

未实现。

- 新增内置 `websearch`，以统一参数调用不同搜索 provider，支持查询词、域名筛选与时间范围。
- 接入 DeepSeek Responses API 的 Web Search、Codex 原生 Web Search、Claude Code 原生 WebSearch。DeepSeek 使用 API，Codex 与 Claude Code 通过各自 SDK / CLI 适配原生搜索能力。
- 返回统一结构化结果：`provider`、`query`、`results[{title, url, snippet, publishedAt}]` 与 `citations`，保留来源链接，供 agent 引用及界面展示。

## 18. 远端 Device 与多设备运行

未实现。

- `device` 模式选择用户自己的设备及远端工作目录；orchestrator 与各 worker 可分别指定设备。
- 支持 macOS、Linux、Windows 设备；同平台设备并行开发，跨平台设备执行兼容性测试，结果回传 orchestrator。
- 提供 SSH 与 Tailscale 接入：SSH 直接连接；Tailscale 提供私网连接，首次部署通过该网络上的 OpenSSH 或 Tailscale SSH 执行。
- 设备在手边：提供接入向导，现场配置 SSH 或 Tailscale、远程登录与连接测试，然后安装 server。
- 设备不在手边：要求已预先配置可用的远程接入与登录能力；未完成配置的设备不可使用。
- 首次连接参考 VS Code Remote SSH 与 t3code：探测系统、CPU 架构和 shell → 下载匹配的 server 与运行时 → 安装到用户目录 → 启动并建立 SSH 隧道或 Tailscale 连接。支持设备直接下载，也支持本地下载后通过 SSH 传输。
- 每台设备的 server 管理 Pi agent、工作目录、文件、terminal、diff、后台 bash、monitor 与会话存储；后续连接复用 server，并支持版本更新。
- 保存设备身份与连接方式；断线后重新连接原会话，恢复任务状态与未读事件，后台任务继续由设备 server 管理。

## 19. 手机客户端

未实现。

- 提供 iOS / Android 客户端，参考 t3code 的共享 server 模型，通过一次性配对链接或二维码添加用户设备，经局域网或 Tailscale 连接设备 server。
- 手机端可选择设备、仓库、工作目录和 worktree，创建或恢复会话，向 orchestrator 发送 prompt，暂停、继续或停止任务。
- 桌面与手机展示同一会话、执行进度、后台事件、terminal 和 code diff；支持多端接续操作，agent 在所选电脑上持续运行。
- 手机端可查看 worker 进度、任务完成通知与 Issue / PR 状态，worker 会话沿用只读规则。

## 参考

- [Pi v1.5.2](https://github.com/earendil-works/pi/releases/tag/v1.5.2) · [Pi SDK](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/sdk.md) · [会话管理示例](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/examples/sdk/11-sessions.ts)
- [Pi Prompt Templates](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/prompt-templates.md) · [Skills](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/skills.md) · [Extensions](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/extensions.md)
- [Extension UI 契约](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/extensions/types.ts) · [交互模式 UI 实现](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/modes/interactive/interactive-mode.ts) · [Pi TUI](https://github.com/earendil-works/pi/blob/v1.5.2/packages/tui/README.md) · [RPC UI 支持范围](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/docs/rpc-extension-ui.md)
- [扩展 UI 验证示例](https://github.com/earendil-works/pi/tree/v1.5.2/packages/coding-agent/examples/extensions)：`questionnaire.ts`、`modal-editor.ts`、`overlay-test.ts`、`built-in-tool-renderer.ts`、`message-renderer.ts`
- [Codex CLI 与 App Server](https://github.com/openai/codex) · [Codex TypeScript SDK (`@openai/codex-sdk`)](https://www.npmjs.com/package/@openai/codex-sdk) · [Codex sandbox 调度](https://github.com/openai/codex/blob/main/codex-rs/core/src/sandboxing/mod.rs) · [Linux 隔离实现](https://github.com/openai/codex/blob/main/codex-rs/linux-sandbox/README.md) · [Windows 原生隔离](https://github.com/openai/codex/blob/main/codex-rs/mxc-sandbox/README.md) · [命令授权规则](https://github.com/openai/codex/blob/main/codex-rs/execpolicy/README.md)
- [Claude Agent SDK TypeScript (`@anthropic-ai/claude-agent-sdk`)](https://github.com/anthropics/claude-agent-sdk-typescript) · [Claude Code CLI 更新记录](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
- [Antigravity CLI 命令与配置参考](https://antigravity.google/docs/cli/reference) · [Antigravity CLI ACP 服务](https://antigravity.google/docs/cli/acp) · [ACP 编辑器集成指南](https://antigravity.google/docs/ide/extensions/acp) · [Antigravity CLI Headless / Stream-JSON](https://antigravity.google/docs/cli/headless) · [Agent Client Protocol SDK (`@agentclientprotocol/sdk`)](https://github.com/agentclientprotocol/typescript-sdk) · [Antigravity Python SDK](https://github.com/google-antigravity/antigravity-sdk-python)
- [Pi 图片输入接口](https://github.com/earendil-works/pi/blob/v1.5.2/packages/coding-agent/src/core/agent-session.ts) · [Electron nativeImage](https://www.electronjs.org/docs/latest/api/native-image)
- [DeepSeek Responses API](https://api-docs.deepseek.com/api/create-response) · [Codex Web Search](https://developers.openai.com/codex/web-search/)
- [Electron WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view) · [Electron CDP](https://www.electronjs.org/docs/latest/api/debugger) · [Chrome Cookies API](https://developer.chrome.com/docs/extensions/reference/api/cookies)
- [VS Code Remote SSH](https://code.visualstudio.com/docs/remote/ssh) · [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh)
- [t3code](https://github.com/pingdotgg/t3code) · [远程接入](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md) · [远端架构](https://github.com/pingdotgg/t3code/blob/main/docs/internals/remote.md)
- [t3code 手机客户端](https://github.com/pingdotgg/t3code/blob/main/apps/mobile/package.json) · [Worktree 目录配置](https://github.com/pingdotgg/t3code/blob/main/docs/user/project-settings.md#worktree-location)
- [Git worktree](https://git-scm.com/docs/git-worktree)
