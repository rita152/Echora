# Echora

Echora 是基于 Electron 的本地 AI Agent 工作台，通过独立常驻的本地 Server 统一托管内置 Pi Coding Agent（`@earendil-works/pi-coding-agent` v1.5.2）以及原生 OpenAI Codex（`codex app-server`）、Anthropic Claude Code（`@anthropic-ai/claude-agent-sdk`）与 Google Antigravity CLI（`agy acp`），在三栏桌面界面与 CLI 中统一管理项目会话、流式对话、工具执行、交互终端、文件与图片标注、Git Diff、右侧停靠环境面板、GitHub Issue/PR、内置浏览器、定时任务、Worktree 并行开发以及跨引擎插件生态。任务、工作树、代码审查与定时自动化统一收拢在 **看板（Board）** 面板中，并通过 SQLite 持久化。

桌面端与 CLI 共用同一套本地 Server、SQLite 存储与事件流；关闭桌面窗口或退出 CLI 后，已提交任务与常驻定时调度仍继续在后台运行，重新打开可无缝重放历史并接续状态。

> 当前进度：路线图 **第 1–11 阶段已全部完成**（已原生接入 Pi、Codex、Claude Code 与 Antigravity CLI）；后续按第 12–19 阶段推进 Sandbox / 权限隔离、Pi 扩展 GUI 适配、后台 Bash / Monitor 工具、多 Agent 编排、Web Search、远端自动接入与手机端，详见 [完整功能路线图](docs/feature-roadmap.md)。

![Echora 三栏桌面工作台（浅色主题）](docs/screenshots/workspace-light.png)

## 界面预览

以下截图由真实构建的 Electron 桌面端采集（`1440×900`）；界面微调后个别细节可能与当前构建略有差异：

### 深色主题与右侧 Git Diff 工作区

![Echora 深色主题与 Git 变更视图](docs/screenshots/workspace-dark.png)

### 统一看板（Board）

将三列任务队列（底层基于五态生命周期模型）、自动同步的 GitHub Issue/PR、单页滚动任务详情抽屉（含可折叠 Diff 审查与引擎配置）以及可按需深链接打开的隔离 Worktree 与定时自动化覆盖视图收拢为统一面板，并支持项目筛选与多引擎任务派发。

### Custom 页面（插件、技能、MCP 与模板）

按设备、引擎作用域（通用 / Pi / Codex / Claude Code / Antigravity）及全局 / 项目作用域管理与同步 Skills、MCP 服务器、Pi Extensions（及原生只读 Plugins/Hooks/Rules）与提示词模板，变更后即时生效：

![Custom 技能与资源管理页](docs/screenshots/custom-skills.png)

### 设置页：Token 用量统计与多维归属

按客户端、日期范围、Agent 引擎（`harness`）、Provider + 模型、Agent 角色（`orchestrator` / `worker` / `side_chat` / `scheduled`）与执行设备统计 Token 与费用：

![Token 用量统计面板](docs/screenshots/settings-usage.png)

## 核心能力

- **原生多 Coding Agent 运行时（Multi-Harness）**：通过统一 `AgentSessionDriver` 原生托管 Pi（`@earendil-works/pi-coding-agent` v1.5.2）、Codex（`codex app-server`）、Claude Code（`@anthropic-ai/claude-agent-sdk`）与 Antigravity CLI（`agy acp`）进程，保留各引擎原生认证、工具循环与会话恢复；内置 `Echora Host MCP Bridge`（`/mcp/host` 与 `echora mcp-host`）按会话角色隔离注入 `browser`、`schedule`、`worktree_worker` 工具，并在对话流中统一呈现执行计划与交互式权限审批/问答卡片。
- **独立常驻 Server 与多端恢复**：基于 Fastify + SQLite 的本地控制面，提供顺序任务队列、SSE 游标重放、全文搜索（FTS5）、图片输入（最多 8 张 PNG/JPEG/WebP/GIF）与重启恢复；支持 CLI 与桌面端协同接入。
- **三栏 Electron 桌面工作台**：浅色 / 深色 / 跟随系统主题；左侧管理项目、自建分区、置顶、普通对话、最近活动与归档；中栏采用精简会话标题栏并展示流式 Markdown / KaTeX / 代码高亮、可折叠思考与工具活动块、计划及交互卡片；右侧提供可切换的停靠 **环境面板（EnvironmentPanel）**（Git 分支/提交推送、本地服务检测、外部编辑器与 GitHub 关联）及多标签工作区（文件、Git 变更、真实交互式终端 `node-pty` + `xterm.js`、独立侧边聊天、内置浏览器与图片查看器）。
- **统一看板（Board）**：以三列任务队列（`待执行队列` / `执行中` / `已完成`，底层由五态生命周期模型驱动）聚合会话任务、本地草稿、自动同步的 GitHub Issue/PR 与定时运行产物；支持单页滚动详情抽屉（含可折叠 Diff 审查与目标引擎选择）、深链接打开的工作树与定时任务覆盖视图、项目筛选与 SQLite 持久化。
- **GitHub 同步与代码审查**：直连 GitHub REST/GraphQL API 与 `0600` 独立凭据（支持 PAT、企业版域名、`gh CLI` 导入与 `auto` 回退），内置 ETag 条件缓存与 CI 运行态 15 秒加速轮询；支持 `Issue → Session → PR` 生命周期绑定、右侧环境面板与变更页状态条、看板详情抽屉查看 Issue/PR 与 Diff，以及用户显式触发的 PR 合并与清理（服务端 API 同时提供评论、Review 与 Resolve 写接口）。
- **图片应用内预览与非破坏标注**：统一查看消息附件、`@` 图片引用、工作区图片与浏览器截图；支持 5%–800% 缩放平移、矢量标注（选择/画笔/文本/8 种形状/橡皮擦）、图钉评论与导出；原图与可编辑矢量图层/评论基于 SQLite 非破坏持久化，重开会话或标签后可继续编辑。
- **内置浏览器与 Agent CDP 控制**：基于 Electron `WebContentsView` 的多标签浏览器，右侧工作区与左侧独立「浏览器」页实时共享实例；支持模型输出网址内联预览与全屏跳转、下载管理、macOS 本机一键直读 Chrome/Edge/Brave/Arc Cookie 及 [Chrome 桥接扩展](extensions/chrome-cookie-bridge/README.md)/文件导入；内置 `browser` 工具通过 CDP 1.3 让 Agent 操控页面、读取 DOM/无障碍树与截图。
- **Composer：统一模型选择器、Slash 命令、Skills 与 `@` 引用**：统一 `ModelPicker` 按已安装引擎分组展示模型、支持收藏与推理强度调节（草稿态切模型同步切换引擎）；支持 `/` 单行候选浮层（内置 `/new`、`/continue`、`/compact`、`/side`、`/model`、当前引擎原生 Slash 命令、Skills `/skill:<name>`、提示词模板与扩展命令）与 `$` 快捷唤起 Skills；支持 `@` 模糊搜索文件、目录、图片及 `@path:10-25` 行范围与代码片段引用，按目标保存草稿并支持多图/文本拖放与粘贴。
- **看板 · 定时自动化覆盖视图**：支持 `trigger`（原会话定时唤醒）与 `new_session`（独立会话，可指定目标引擎并自动创建隔离 Git Worktree）两种模式；支持中英文自然语言、固定间隔、每日/每周/每月、Cron 表达式与 IANA 时区解析、运行日志及跨端完成通知。
- **看板 · 工作树覆盖视图**：统一管理本机与远端设备的 Git Worktree；支持内置 `worktree_worker` 工具在隔离工作树中派发与汇总同构或异构多引擎并行只读保护 `worker`；支持跨设备 Commit Bundle / Patch 代码同步、跨平台验证、多策略合并（merge / squash / rebase / ff-only）与合并后清理。
- **Coding Agents 管理、多 Provider 凭据与 Token 用量统计**：设置页「配置」集中提供四引擎安装/认证状态探测、原生 CLI 登录引导与限额查看（`CodingAgentsPanel`），并统一管理 Pi 内置及自定义 Provider 的订阅 OAuth 登录与 API Key / 环境变量配置库（`0600` 权限、响应脱敏，即时刷新可用模型）；「用量统计」面板按客户端、日期范围、Agent 引擎（`harness`）、执行设备、Provider + 模型、Agent 角色（`orchestrator` / `worker` / `side_chat` / `scheduled`）与跨端接续会话族汇总 Token、缓存命中率与估算费用。
- **Custom 页面（插件、技能、MCP 与模板）**：在「插件」页按设备、引擎作用域与全局/项目作用域管理 Skills（本地/Git 导入、创建、编辑 `SKILL.md`、跨引擎安全符号链接同步、更新、启停）、MCP 服务器（本地 `stdio` 与远程 `Streamable HTTP` 配置、实时连通性测试、工具 Schema 查看与跨引擎同步）以及 Pi Extensions（`npm:` / Git / 本地模块安装、更新、启停与卸载，原生 Codex/Claude/Antigravity 插件、Hooks 与规则只读展示），变更后自动回收空闲 Worker 即时生效。

## 项目结构

| 目录 / 文件 | 说明 |
| --- | --- |
| `src/` | 本地 Server、CLI、SQLite 持久化、Pi 与多 Coding Agent 原生驱动（`src/drivers/`）、Host MCP Bridge、调度器、Worktree、GitHub 同步、账号用量与 Custom 资源管理 |
| `desktop/` | Electron 主进程、受限 Preload IPC、Server 生命周期管理、交互终端、Cookie 导入与 CDP 桥接 |
| `renderer/` | React 19 + Vite 桌面渲染界面（三栏工作台、统一看板与代码审查、图片查看器、浏览器、文件页、Custom 与设置页） |
| `extensions/chrome-cookie-bridge/` | Chrome Cookie 桥接 Manifest V3 扩展 |
| `docs/` | 桌面使用说明、本地 Server 协议与完整功能路线图 |
| `test/` & `scripts/` | 单元测试、Playwright 真实 Electron 端到端测试及运行时准备脚本 |

## 安装与首次运行

需要 Node.js **24.12.0 或更新版本**。在仓库目录执行：

```sh
npm ci
npm run build
```

选择一种认证方式。可以直接启动桌面端后在 **设置 → 配置** 中管理多 Provider 订阅 OAuth / API Key 与查看原生 Coding Agents（Codex / Claude Code / Antigravity CLI）登录状态，也可以先通过随依赖安装的 Pi CLI 登录：

```sh
npx --no-install pi
```

在 Pi 界面输入 `/login`，按提示选择 Provider 并完成登录，再退出 Pi。Echora 默认复用 `~/.pi/agent` 下的凭据和配置。

也可以使用 Provider 环境变量，例如 OpenAI API key：

```sh
export OPENAI_API_KEY='你的 API key'
```

随后即可启动本地 CLI 聊天（将路径换为实际项目的绝对路径）：

```sh
npm run local -- --cwd /absolute/project
```

显式选择模型并执行一次任务：

```sh
npm run local -- --cwd /absolute/project \
  --provider openai --model gpt-5.4 \
  --prompt '查看这个项目，说明主要文件和运行方式。'
```

提供 `--prompt` 时完成该任务后退出客户端；省略则进入交互聊天。`local` 会自动启动或复用本地独立 Server，并输出会话 ID。已启动的 Server 保留启动时的进程环境变量；更改环境变量认证后，需先停止 Server 再启动。

## Electron 桌面端

构建并启动桌面端：

```sh
npm run desktop
```

构建完成后可用 `npm run desktop:start` 直接启动。如果 npm 禁用了安装脚本，先执行 `node node_modules/electron/install.js` 下载 Electron 运行时，再执行 `node scripts/prepare-native-runtime.mjs` 准备交互终端（`node-pty`）原生依赖。

- 常用快捷键：`⌘/Ctrl+N` 新建会话、`⌘/Ctrl+B` 打开看板、`⌘/Ctrl+K` 搜索会话、`⌘/Ctrl+P` 搜索文件、`⌘/Ctrl+O` 添加项目、`⌘/Ctrl+,` 打开设置、`⌥⌘U` 切换任务动态。
- 左侧图标栏提供 **首页、看板、插件（Custom）、文件、浏览器** 与底部 **设置** 入口；看板默认展示三列任务队列与自动同步的 GitHub 工作项，并支持深链接打开工作树与定时任务覆盖视图。
- 完整操作说明、环境变量与测试验证见 [Electron 桌面使用说明](docs/desktop.md)。

## CLI 聊天与会话恢复

终端直接输入文字发送消息，支持以下操作：

| 操作 | 行为 |
| --- | --- |
| `/continue [说明]` | 在原会话中继续未完成的工作 |
| `/compact [要求]` | 压缩当前上下文，并保留 Pi 历史 |
| `Ctrl+C` | 中断正在执行的任务；空闲时退出聊天 |
| `/exit` | 退出当前聊天，Server 保持运行 |

使用已有会话 ID 恢复（自动重放历史并接续未结束任务）：

```sh
npm run local -- --session <会话 UUID>
```

查看会话列表、Server 状态与停止后台 Server：

```sh
node dist/cli.js status
node dist/cli.js list
node dist/cli.js stop
```

常用参数：`--harness pi|codex|claude-code|antigravity` 指定新建会话使用的执行引擎（默认 `pi`）；`--data-dir /absolute/data` 指定 Echora 数据目录（默认 `~/.echora`，恢复与管理命令需传入同一目录）；`--client-id` 指定用量归属客户端标识（默认自动生成并持久化本地 UUID）。

## 自定义 Pi 配置目录

`--agent-dir` 用于指定 Pi 的认证与资源配置目录（默认调用 SDK `getAgentDir()`，通常为 `~/.pi/agent`）。为自定义目录登录时，让 Pi 使用相同路径：

```sh
PI_CODING_AGENT_DIR=/absolute/pi-config npx --no-install pi
```

完成 `/login` 后运行：

```sh
npm run local -- --cwd /absolute/project --agent-dir /absolute/pi-config
```

认证配置或环境变量变更后重启 Server 以应用新环境。

## 开发、安全边界与测试

前台运行开发 Server（`--port 0` 自动分配空闲端口）：

```sh
npm run dev -- --port 0
```

运行构建后的 Server：

```sh
npm start -- --port 4317
```

- Server 仅监听本机回环地址，连接信息写入数据目录 `server.json`（含 URL、Bearer token 与 PID，权限 `0600`）。
- 关闭客户端不影响任务与定时调度执行；Server 重启后，遗留 `running` 任务标记为 `interrupted`（不自动重发），`queued` 任务继续按序执行。
- 当前文件工具、bash 与扩展使用本机用户权限运行；OS Sandbox 与权限审批规则库、Pi 扩展 GUI 适配、后台 Bash / Monitor 工具、多 Agent 编排、Web Search、自动化远端设备接入及手机客户端按路线图第 12–19 阶段推进。

运行类型检查、单元测试与 Electron 端到端测试：

```sh
npm run check
npm test
npm run test:desktop
```

## 文档

- [完整功能路线图](docs/feature-roadmap.md)
- [Electron 桌面使用说明](docs/desktop.md)
- [本地运行与 API 协议](docs/local-server.md)
- [Chrome Cookie 桥接扩展说明](extensions/chrome-cookie-bridge/README.md)
