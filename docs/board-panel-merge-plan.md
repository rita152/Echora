# Echora 统一看板面板（Board Panel）合并设计方案

本文档制定将 Echora 桌面端现有的 **任务面板（Tasks）**、**工作树面板（Worktrees）** 与 **代码评审面板（Code Review / Pull Requests）** 三合一重构为完整 **看板面板（Board Panel）** 的产品、交互与技术架构方案。

---

## 1. 背景与现状诊断

在 AI Agent 驱动的软件研发流程中，一次完整的交付通常遵循同一条连续链路：

> **需求/问题起源**（本地待办草稿 / GitHub Issue / 定时巡检任务）
> → **隔离环境准备**（本机或远端设备 Git Worktree / 分支）
> → **Agent 编码执行**（主会话 `orchestrator` + 并行子工作树 `worker`）
> → **验证与代码审查**（本地 Diff 审查 / 跨设备测试验证 / GitHub PR 评审与 CI 检查）
> → **交付与环境回收**（本地或远端合并 + 自动清理隔离 Worktree 与临时分支）

当前项目中，上述单一生命周期被人为切分在三个顶级导航面板中，前端渲染层累计超过 **10,500 行代码**（`renderer/TasksPage.tsx` 3,519 行 + `renderer/ScheduledTasksPanel.tsx` 1,536 行 + `renderer/WorktreesPage.tsx` 1,582 行 + `renderer/PullRequestsPage.tsx` 3,884 行），既造成显著的功能重复，又在面板边界处产生了严重的数据与体验断层。

### 1.1 现有三面板核心功能重合矩阵

| 重合维度 | 任务面板（`TasksPage`） | 工作树面板（`WorktreesPage`） | 代码评审面板（`PullRequestsPage`） | 聊天工作区（`ChatEnvironmentBar` / `WorkspaceChanges`） |
| --- | --- | --- | --- | --- |
| **导航与双栏壳层** | 独立顶级图标 + 288px 可调左侧栏（`.tasks-page-sidebar`） | 独立顶级图标 + 288px 可调左侧栏（`.worktrees-sidebar`） | 独立顶级图标 + 288px 可调左侧栏（`.cr-list-pane`） | 主会话侧栏 + 右侧多标签面板 |
| **Diff 差异审查** | 无（点击完成卡片直接跳回聊天，无法就地审阅代码改动） | 内置 `diff` 标签页（支持 `uncommitted` / `unstaged` / `staged` / `base`，但无行号、无分栏、无文件树、无折叠） | 内置 `Changes` 标签页（固定四列并排 Diff、支持单文件折叠与菜单，但无范围切换、无统一视图、无文件树） | `WorkspaceChanges`（支持统一/拆分、换行、文件树、跳转、复制 `git apply`） |
| **Worktree 创建与配置** | `NewTaskDialog` 内嵌完整设备、新建/复用、基准分支、自定义目录表单 | `CreateWorktreeModal` 重复实现完全一致的新建/复用表单 | 无（`Fix findings` / `Resolve conflicts` 仅向主目录灌入草稿，无法检出 PR 分支到隔离 Worktree） | `HomeContextBar` 再次实现一套新建/复用 Worktree 浮层 |
| **Git 提交与合并操作** | 无 | 支持本地 `Commit` 与多策略本地合并（`merge` / `squash` / `rebase` / `ff-only`）及合并后清理目录，但无 `Push` 与 `创建 PR` | 支持远端 PR 合并（`merge` / `squash` / `rebase` / Stack Merge）、Draft 切换与评审，但合并后无法联动清理本地 Worktree | 支持 `commit`、`pull`、`push`、`commit_and_push` 及外跳浏览器建 PR |
| **状态与待办提醒体系** | 四列状态（`draft` / `inProgress` / `awaitingYou` / `done`）与 `TaskAttention`（其中 `needs_review`、`awaiting_approval` 无运行时生产者） | 独立筛选（`dirty` / `running` / `retained`）与数据库状态（`active` / `merged` / `removed`） | 服务端 `GitHubLifecycleStage` 十阶段状态机（`linked` → `changes_ready` → `checks_failed` → `ready_to_merge` → `merged`），仅在局部徽章展示 | 顶部/侧栏环境横幅读取 `GitHubLifecycleStage` |
| **Agent 派发与侧边问答** | 新建任务弹窗 + 详情抽屉 `Hand it to an agent` | `复用新建会话` + 并行 `Worker` 派发/停止/`collect` 汇总 | `Send to agent`、`Fix findings`、`Resolve conflicts` + 专属 `Ask` 侧边问答流（`side_chat`） | 主 Composer + 右侧独立 `side_chat` 标签 |

### 1.2 分离架构导致的 6 处真实断层与代码缺陷

通过源码审计，当前三面板割裂还直接引发了以下底层问题，亟需在合并重构中根治：

1. **外置 Worktree 会话在项目看板中“隐身”**（`renderer/tasks-state.ts:458-459`）：`buildBoardCards` 仅通过路径前缀匹配 `sidebarProjectForPath(projects, session.cwd)` 推断所属项目；由于隔离 Worktree 默认创建在 `<dataDir>/worktrees/<slug>`（位于项目根目录之外），通过首页、工作树页或定时任务创建的 Worktree 会话全部得到 `projectId: null`，导致其在项目总览与单项目看板中彻底消失。
2. **任务卡分支徽章成为不可达死代码**（`renderer/tasks-state.ts:488`、`renderer/TasksPage.tsx:1554`）：会话卡硬编码 `branch: null` 且未注入 `WorktreeSummary`，而卡片渲染条件限定 `card.kind === 'session' && card.branch`，导致已保存分支名的本地任务卡与真实会话卡均无法显示分支徽章。
3. **`localStorage` 覆盖键前缀错位导致属性编辑静默丢失**（`renderer/tasks-state.ts:456` vs `renderer/TasksPage.tsx:491-520`）：读取会话卡属性时使用无前缀的 `preferences.overrides[session.id]`，保存备注、优先级、截止日期、Goal 与手动状态时却写入带前缀的 `overrides["session:<id>"]`，下次渲染即失效。
4. **草稿状态与图片脱离 SQLite，存在数据丢失与配额溢出风险**（`renderer/TasksPage.tsx:119-134, 731-747`）：存为草稿时丢失 `deviceId`、`worktreeBaseRef`、`worktreeBranchName`、`worktreeReusePath` 等配置，且直接将 Base64 图片序列化进 `localStorage`（`echora.tasks.page.v1`），既无法跨 CLI/远端/移动端同步，又易触发渲染进程存储上限。
5. **并行 Worker 与远端设备任务脱节**（`renderer/tasks-state.ts:451`、`renderer/App.tsx:706-737`）：任务面板过滤掉了所有 `session.kind === 'worker'` 的并行子会话；同时新建任务在远端设备准备 Worktree 后，创建会话请求却未透传目标 `deviceId`。
6. **任务完成判定过早，缺失“代码审查/待合并”阶段**（`renderer/tasks-state.ts:415-419`）：Agent 一旦结束当前轮回复（`task.status === 'completed'`），看板立即将卡片归入 `Done`，无视工作树中仍有未提交改动、未推送分支、待审 PR 或失败的 CI 检查。

---

## 2. 合并核心理念与统一领域模型

### 2.1 核心抽象：统一工程工作项（`BoardItem`）

合并后的 **Board 面板** 不再按“工具底层对象”（Task / Worktree / PR）切分页面，而是以 **统一工程工作项（`BoardItem`）** 为核心一等公民，将四个维度的实时切面（Facets）聚合在同一张卡片与同一个详情审查工作台中：

```mermaid
flowchart LR
  subgraph Origin["1. 意图与来源层 (Intent)"]
    Draft["本地草稿 / 待办"]
    Issue["GitHub Issue #N"]
    Sched["定时任务触发 (Schedule)"]
  end

  subgraph Env["2. 隔离环境层 (Workspace)"]
    LocalDir["主工作区 (Local)"]
    WT["隔离工作树 (Git Worktree)"]
    RemoteWT["远端设备工作树 (Remote)"]
  end

  subgraph Exec["3. Agent 执行层 (Execution)"]
    Orch["主会话 (Orchestrator)"]
    Workers["并行子代理 (1..16 Workers)"]
    SideChat["上下文问答 (Side Chat)"]
  end

  subgraph Delivery["4. 审查与交付层 (Review & Delivery)"]
    LocalDiff["本地多范围 Diff / Commit"]
    Verify["跨设备同步与命令验证"]
    PR["GitHub PR / CI / 行内评审 / Merge"]
  end

  Origin --> BoardItem["统一工作项 (BoardItem)"]
  BoardItem --> Env
  Env --> Exec
  Exec --> Delivery
  Delivery -. "合并后自动回收 Worktree / 更新状态" .-> BoardItem
```

> [!IMPORTANT]
> **保持独立对象全集能力不降级**：并非所有 GitHub PR 都有本地任务（如审查同事发起的 PR），也并非所有 Git Worktree 都绑定了会话（如用户在终端手动创建的实验分支）。合并后的 Board 面板在「看板 / 列表」视角聚焦工作项全链路的同时，保留专用的 **「代码评审（Review）」**、**「工作树（Worktrees）」** 与 **「定时自动化（Scheduled）」** 视图透镜（Lenses），确保零能力丢失，且任意独立 PR、Issue 或孤立 Worktree 均可一键转化为或关联至看板工作项。

### 2.2 统一五列生命周期状态机（Unified Lifecycle）

为彻底解决原看板“Agent 回复结束即算 Done，跳过 Diff 审查与 PR 合并”的断层，合并后的看板升级为 **五列全链路状态机**（在 `Classic` 精简模式下可将 `Needs Attention` 并入对应阶段显示为三/四列）：

```mermaid
stateDiagram-v2
  [*] --> Draft: 新建草稿 / 导入 Issue / 预建空 Worktree
  Draft --> InProgress: 拖入执行 / 点击派发 (自动准备 Worktree)
  InProgress --> NeedsAttention: 任务失败或中断 / 待审批 / PR 冲突 / CI 失败 / 评审要求修改
  NeedsAttention --> InProgress: 继续执行 / 一键修复冲突或 CI / 批准权限
  InProgress --> InReview: Agent 执行完成且存在本地改动、未合并分支或活跃 PR
  InReview --> InProgress: 提交追加修改指令 / 派发并行 Worker
  InReview --> NeedsAttention: 远端 CI 失败 / 产生合并冲突 / Request Changes
  InReview --> Done: 本地分支合并完成 / PR Merged / 确认无代码改动并归档
  InProgress --> Done: 纯问答或巡检任务完成且无未提交改动与未合并分支
  Done --> InProgress: 重新打开或追加唤醒
```

#### 状态自动推导与优先级映射规则

当用户未设置手动状态锁定时，系统按以下严格优先级实时推导 `BoardColumn`：

| 看板列（`BoardColumn`） | 中文名称 | 自动推导条件（按命中优先级） | 卡片主徽章与快捷动作 |
| --- | --- | --- | --- |
| `draft` | **待办 / 草稿** | 尚未绑定活跃会话的本地草稿、已加入看板但未派发的 GitHub Issue、空闲预建 Worktree | `派发执行`、`编辑草稿` |
| `in_progress` | **执行中** | 主会话或任一并行 `worker` 任务处于 `queued` / `running`；或定时任务正在运行 | 实时流式状态、`Worker 2/4 运行中`、`停止` |
| `needs_attention` | **待介入** | ① 任务 `failed` / `interrupted` 或等待权限审批（兼容第 11/12 阶段 `interaction_requested`）<br>② 关联 PR `mergeable === 'CONFLICTING'`（合并冲突）<br>③ 关联 PR `checksSummary.failure > 0`（CI 失败）或跨设备 `verifyStatus === 'failed'`<br>④ 关联 PR `reviewDecision === 'CHANGES_REQUESTED'` | `继续`、`批准`、`修复 CI`、`解决冲突`、`按评审修复` |
| `in_review` | **待审查** | Agent 当前空闲，且满足任一：① Worktree 存在未提交改动（`dirtyFileCount > 0`）<br>② 隔离分支领先基准分支尚未合并（`ahead > 0` 且 `status === 'active'`）<br>③ 关联 PR 处于 `OPEN`（含 `Draft`、`checks_pending`、`REVIEW_REQUIRED`、`APPROVED`、`ready_to_merge`）<br>④ 会话刚完成但用户尚未审阅（`reviewSeenAt === null`） | `审阅 Diff (+A/-D)`、`提交并建 PR`、`合并分支`、`Merge PR` |
| `done` | **已完成** | PR `MERGED` / `CLOSED`，或本地 Worktree 已标记 `merged`，或无代码改动的已完成会话已审阅/标记完成 | `清理残留 Worktree`、`查看归档记录` |

---

## 3. 合并后 Board 面板交互与界面详情

### 3.1 全局主导航栏（`NavigationRail`）精简方案

左侧 `52px` 图标导航栏从原有的 **7 + 1** 项收敛为清晰的 **5 + 1** 项，彻底消除“找任务去时钟图标、找分支去工作树图标、看 Diff/PR 去拉取请求图标”的高频跨页跳转：

| 顺序 | 导航项（`RailPage`） | 图标 | 职责说明 | 变更说明 |
| :---: | --- | --- | --- | --- |
| 1 | **首页**（`chat`） | `navigation-home` | 项目会话树、流式对话与右侧多标签工作区 | 保持不变 |
| 2 | **看板**（`board`） | `navigation-board`（或看板宫格图标） | **统一承载任务看板/列表、Worktree 环境、本地与 GitHub Code Review、定时自动化** | **合并原 `tasks` + `worktrees` + `pullRequests`**；支持未读/待介入聚合圆点提示 |
| 3 | **插件**（`custom`） | `navigation-plugins` | Skills、MCP 服务器、Pi Extensions 与提示词模板 | 保持不变 |
| 4 | **文件**（`files`） | `panel-files` | 独立全屏工作区目录树与代码/文档编辑器 | 保持不变 |
| 5 | **浏览器**（`browser`） | `panel-browser` | 独立多标签内置浏览器与下载/Cookie 管理 | 保持不变 |
| 底部 | **设置**（`settings`） | `navigation-settings` | 外观、常规、Git 与 Worktree 默认配置、账号凭据与 Token 统计 | 保持不变 |

> [!NOTE]
> **全站深链无缝接管**：原跳转到 `setPage('tasks')`、`setPage('worktrees')`、`setPage('pullRequests')` 的所有内部入口（如 `HomeContextBar` 的“管理工作树…”、`ChatEnvironmentBar` 的“新建 Worktree / 查看 PR / Code Review”、`WorkspaceChanges` 顶部 PR 徽章、定时任务系统通知点击），统一升级为 `openBoard(target: BoardRouteTarget)`，精确打开 `Board` 面板对应的子视图并定位到目标条目。

### 3.2 面板整体布局骨架

`BoardPage` 严格复用 Echora 原生布局栅格（`--navigation-rail-width: 52px`、`--sidebar-width: 288px`、顶部 `46px` 拖拽标题栏避让、浅色/深色/跟随系统主题变量）：

```text
+------+--------------------+----------------------------------------------+----------------------------------+
| Rail | Board 子侧栏        | 主工作区 (随当前所选视图切换)                  | 统一审查与详情台 (BoardInspector) |
| 52px | 288px (256~416px)  | 自适应弹性宽度                                | 按需滑出抽屉 / 主从常驻分栏        |
+------+--------------------+----------------------------------------------+----------------------------------+
| [家] | 看板         [↻][+]| [项目面包屑/标题]  [搜索/筛选条]   [模式切换] | [标题 / 状态胶囊]   [打开对话][×] |
| [板]*|                    |                                              | [全链路进度: 意图→分支→执行→PR]   |
| [插] | [+ 新建工作项    ▾]|  +--------+ +--------+ +--------+ +--------+ | -------------------------------- |
| [文] |                    |  | 待办   | | 执行中 | | 待介入 | | 待审查 | | [概览] [变更与评审] [执行] [日志] |
| [浏] | 视图 (Lenses)      |  +--------+ +--------+ +--------+ +--------+ | -------------------------------- |
|      |  ▣ 看板         12 |  | [卡片] | | [卡片] | | [卡片] | | [卡片] | | (例如：变更与评审标签页)          |
|      |  ☰ 列表         12 |  | #42 PR | | 2 Wkr  | | CI失败 | | +84/-12| | [本地未提交 ▾] [拆分][换行][文件树]|
|      |  ⑂ 代码评审      5 |  +--------+ +--------+ +--------+ +--------+ |  M src/worktree.ts      +42 -10  |
|      |  ⎇ 工作树        4 |                                              |  @@ -120,6 +120,14 @@            |
|      |  ◷ 定时自动化    3 |  (切换至「代码评审」或「工作树」视图时，       |  ...                             |
|      |                    |   左侧列表与右侧 BoardInspector 组成主从双栏) | -------------------------------- |
|      | 智能聚焦           |                                              | [提交改动] [推送并创建 PR] [合并] |
|      |  ● 待我处理      3 |                                              | -------------------------------- |
|      |  ⚡ 运行中       2 |                                              | [Ask 侧边问答输入框 (side_chat)]  |
|      |                    |                                              +----------------------------------+
|      | 项目与设备         |
|      |  [全部设备 ▾]      |
|      |  📁 全部项目    12 |
|      |  🟣 Echora       9 |
| [设] |  🔵 WebApp       3 |
+------+--------------------+
```

#### 响应式断点策略
- **宽屏桌面（`≥ 1280px`）**：看板/列表模式下点击卡片在右侧并排展开 `BoardInspector`（默认 `520px`，支持拖拽调宽至 `65%` 视口或一键最大化审查 Diff）；评审/工作树模式下采用经典「左导航 + 中列表 + 右详情」或「子侧栏内嵌列表 + 右侧宽详情」布局。
- **标准窗口（`768px – 1279px`）**：看板模式下 `BoardInspector` 以右侧浮层抽屉（Overlay Sheet）形式滑出，不挤压看板列宽；详情宽度 `< 832px` 时自动将右侧元数据栏折叠为顶部摘要行。
- **窄窗与未来平板/移动端适配（`< 768px`）**：自动切换为列表/看板与详情页的单栈推入式导航（保留顶部返回按钮与手势返回）。

### 3.3 左侧子侧栏（`BoardSidebar`）设计

1. **顶部栏与分裂式新建按钮**：
   - 标题 **`看板`** + 手动刷新按钮（同步刷新会话任务、多设备 Worktree、GitHub ETag 缓存与定时任务）。
   - 主按钮 **`+ 新建任务`**（快捷键 `⌥⌘T`），右侧附带下拉箭头提供快捷入口：
     - `新建任务 / 草稿…`
     - `新建 / 复用隔离工作树…`
     - `从 GitHub Issue / PR 导入并检出…`
     - `新建常驻定时任务…`
2. **五大核心视图（Views / Lenses）**：
   - **看板（`Kanban`）**：五列可视化全生命周期流转面板（默认视图）。
   - **列表（`List`）**：紧凑型键盘优先清单与分组表格视图。
   - **代码评审（`Review`）**：聚合 **本地未提交/未合并 Worktree Diff** 与 **GitHub PR / Issue 收件箱**。
   - **工作树（`Worktrees`）**：跨本机与远端设备的 Git Worktree 拓扑、磁盘目录与跨设备同步矩阵。
   - **定时任务（`Scheduled`）**：常驻自动化规则（`trigger` / `new_session`）、运行日志与跨端通知中心。
3. **智能聚焦收件箱（Smart Triage）**：
   - **待我处理（`Needs You`）**：汇总所有需要人工决策的事项——Agent 报错/中断/请求权限、PR 存在冲突或 CI 失败、GitHub 指派给我的待审 PR（`viewerReviewRequested`）、以及 Agent 刚完成尚未查看改动的任务。
   - **运行中（`Active`）**：汇总正在执行的主会话、并行 Worker、运行中定时任务以及正在跑 GitHub Actions CI 的关联项。
4. **作用域筛选器（Scope）**：
   - **设备选择器**：`全部设备` / `此计算机 (local)` / 已注册远端设备（显示在线状态绿点）。
   - **项目列表**：`全部项目` + 按侧栏顺序排列的各项目（展示项目专属图标/Emoji/颜色、活跃项数，悬停显示脏工作树数与开启 PR 数）。

### 3.4 五大核心视图（Views）功能详情

#### 视图一：看板视图（`Kanban View`）
- **双层级浏览**：
  - 选择 `全部项目` 时支持切换 **「按状态五列汇总」**（跨项目全局流转）或 **「按项目泳道/列总览」**（延续原 `KanbanOverview`，不再遗漏外置 Worktree 会话與无项目普通任务，无项目任务归入“未分组工作区”列）。
  - 选择具体项目时展示标准五列看板：`待办 (Draft)`、`执行中 (In Progress)`、`待介入 (Needs Attention)`、`待审查 (In Review)`、`已完成 (Done)`，顶部右侧保留 `Attention`（五列完整模式）与 `Classic`（隐藏 `Needs Attention` 并按状态归并的四列紧凑模式）切换器。
- **增强跨列拖放（Drag & Drop）交互**：
  - `Draft` 列内上下拖拽或 `Alt+↑/↓`：自定义待办优先级排序。
  - **从 `Draft` 拖入 `In Progress`**：立即按卡片预设配置（或项目默认 Worktree 策略）自动创建隔离 Worktree、关联 Issue 并启动 Agent 执行。
  - **从 `In Progress` / `Needs Attention` 拖入 `In Review`**：快速定位并打开该卡片的 `BoardInspector → 变更与评审` 标签页。
  - **从 `In Review` 拖入 `Done`**：若无未提交改动与未合并 PR，直接标记审阅完成；若存在未合并 Worktree 或开启中的 PR，自动弹出轻量确认框（「合并本地分支 / Merge PR 并清理 Worktree」或「仅归档卡片」）。
- **搜索与多维过滤条**：补齐原 `TasksPage` 缺失的看板实时搜索框（匹配标题、提示词、分支名、`#PR`/`#Issue` 编号、文件路径）与标签/优先级/设备/Harness 筛选胶囊。

#### 视图二：列表视图（`List View`）
- 按生命周期状态分组折叠展示（`待介入` → `待审查（含原 Ready for you）` → `执行中` → `待办` → `已完成`）。
- 表格列清晰呈现：`状态勾选框`、`标题（含 Goal/置顶标记）`、`所属项目`、`环境/分支（Local 或 Worktree 分支 + 改动行数）`、`关联 PR/Issue 与 CI 状态`、`Agent / 并行 Worker 状态`、`优先级`、`截止日期 / 更新时间`。
- 完整保留键盘高效操作：底部单行快速新建（输入标题按 `Enter` 创建草稿，按 `Tab` 创建并直接展开详情编写备注）、`F2` 或双击行内重命名、多选批量归档/派发/清理。

#### 视图三：代码评审视图（`Code Review View`）
在 100% 保留原 `PullRequestsPage` 全部 GitHub 能力的基础上，打通本地与远端代码评审闭环：
- **双源统一收件箱列表**：
  - **本地待审区（`Local Pending Review`）**：自动置顶列出当前项目存在本地未提交改动（`dirtyFileCount > 0`）或领先基准分支但尚未创建 PR 的活跃 Worktree/任务。无需先推送到 GitHub，即可使用同一套专业 Diff 阅读器审查 Agent 刚写完的代码。
  - **GitHub 收件箱（`All` / `PRs` / `Issues`）**：支持粘贴 GitHub URL 或 `#123` 直达、`Newest / Recently updated` 排序、`Open / Closed / Merged` 状态筛选、`Involving me / Review requested / Authored by me / Assigned to me` 参与度筛选、仓库/标签多选、置顶分组（`Pinned`）与 ETag 条件缓存轮询（存在运行中 CI 时自动加速至 15 秒）。
- **新增关键联动能力**：
  - **一键检出 PR 到隔离 Worktree**：在任意开启的 PR 上点击 `检出到 Worktree 验证 / 修复`，自动调用 `WorktreeService` 基于远端 `headRefName` 创建本机隔离 Worktree、建立 `github_links` 绑定，并可选择直接打开终端/编辑器或派发 Agent 执行 `Fix findings` / `Resolve conflicts`，彻底告别在主目录污染当前分支的痛点。
  - **本地审查直通创建 PR**：在本地待审项审查通过后，直接在面板内填写标题与描述（支持一键由 Agent 总结变更生成 PR 描述），执行 `Commit & Push & Create PR`，无缝升级为远端 PR 阶段。

#### 视图四：工作树视图（`Worktrees View`）
面向多任务并行开发与跨平台联调场景，完整承接并增强原 `WorktreesPage`：
- **跨设备仓库分组矩阵**：汇总本机（`local`）与所有已连接远端设备（Linux / macOS / Windows Server）上的全部主工作区与隔离 Worktree。
- **健康度与生命周期状态一目了然**：展示设备平台、分支名、`↑ahead ↓behind`、`+staged / ~unstaged / ?untracked`、锁定/保留标记（`retained`）、关联的看板卡片标题、活跃 `orchestrator` 与并行 `worker` 数量，以及**新增的关联 GitHub PR 状态与 CI 徽章**。
- **一键批量治理（Housekeeping）**：新增 **「清理已合并工作树」** 按钮，自动识别 `PR === MERGED` 或本地已合并且无未提交改动、未设置 `retained` 锁定的陈旧 Worktree，经用户确认后批量移除目录并删除临时分支，防止 `~/.echora/worktrees` 长期堆积磁盘垃圾。
- **跨设备同步与验证中心**：保留完整的 `Commit Bundle`（精确校验 Commit SHA）与二进制安全 `Patch`（含未跟踪文件）跨设备同步流水线，以及目标设备验证命令（如 `npm test`、`cargo check`）执行与历史审计记录（修复原历史列表未按当前选中工作树过滤的显示问题）。

#### 视图五：定时自动化视图（`Scheduled View`）
完整内嵌并升级原 `ScheduledTasksPanel`：
- 支持 `trigger`（仅限主会话定时唤醒）与 `new_session`（独立新会话，支持每次运行自动创建隔离 Git Worktree）双模式，支持中英文自然语言、固定间隔、每日/每周/每月、5 段 Cron 与 IANA 时区实时预览。
- **双向产物追溯增强**：在定时任务的「运行历史与结构化日志」抽屉中，除原有的日志流与会话跳转外，直接展示该次触发生成的 **看板卡片状态**、**隔离 Worktree 分支（含一键审查 Diff 或清理按钮）** 与 **自动创建的 PR 链接**。

### 3.5 统一工作项卡片（`BoardCard`）解剖

每张看板卡片控制在紧凑的三至四行视觉层级内，高信噪比呈现全链路关键信号：

```text
+----------------------------------------------------------+
| [● 高优] 修复 Chrome 130 Cookie 导入异常          [🎯][📌] |  <- 第 1 行：优先级点 + 标题 + Goal/置顶图标
| [⎇ echora/fix-cookie ↑2] [M 3 文件] [PR #108 · ✓ CI 通过] |  <- 第 2 行：Worktree 分支/脏文件 + PR/Issue/CI 胶囊
| [🤖 Codex · 2/2 Workers 完成]              3m · [审阅变更] |  <- 第 3 行：Harness/模型 + Worker 进度 + 时间 + 上下文快捷动作
+----------------------------------------------------------+
```

- **卡片点击与双击语义分离**：
  - **单击卡片**：在右侧平滑展开 `BoardInspector` 详情与代码审查抽屉（保持看板上下文不丢失）。
  - **双击卡片** 或点击卡片上的 **`打开对话`** 快捷图标：直接跳转至 `首页 (Chat)` 对应流式对话界面。
- **统一右键上下文菜单**：覆盖 `审阅变更 (Diff)`、`打开对话`、`在终端 / Finder / 外部编辑器中打开 Worktree`、`派发并行 Worker…`、`创建 / 关联 PR…`、`设为 Goal`、`修改优先级 / 截止日期`、`保留 Worktree`、`归档 / 删除（可选连带清理 Worktree）`。

### 3.6 统一右侧审查与详情工作台（`BoardInspector`）

`BoardInspector` 是三面板合并的体验核心，通过 **顶部全链路状态条 + 四个自适应标签页 + 底部常驻 `Ask` 侧边问答栏** 彻底打通所有操作：

#### 1. 顶部头部与全链路状态步进条（Lifecycle Stepper）
- 展示可编辑标题、所属项目与设备胶囊、主操作按钮（随阶段动态变为：`立即派发` / `停止运行` / `继续修复` / `提交并创建 PR` / `Merge PR`）以及 `打开完整对话` 按钮。
- 直观展示五步点亮式进度条：`① 意图/Issue` → `② Worktree 分支` → `③ Agent 执行` → `④ Diff 与 CI 验证` → `⑤ PR 评审与合并`，点击任一节点直接切换到对应标签页。

#### 2. 标签页一：`概览 (Overview)`
- **任务与需求描述区**：支持编辑本地备注（Markdown）、优先级、截止日期、Goal 开关；若关联了 GitHub Issue 或 PR，同步渲染正文的 `AssistantMarkdown`、标签（Labels）、负责人（Assignees）与 Stacked PR 栈式依赖链。
- **环境与质量信息栏**：
  - **Worktree 卡片**：路径、基准分支、`↑ahead ↓behind`、`保留` 开关、`Finder / 终端 / VS Code / Cursor` 一键打开。
  - **CI Checks 与跨设备验证卡片**：展示 GitHub Actions 各检查项实时状态与外链，以及最近一次跨设备验证结果（`passed / failed`）。
  - **评审状态卡片**：当前 `Approved / Changes requested / Review required` 结论、评审人列表与 `+ 请求评审人` 输入框。
- **讨论评论流**：展示并发表 Issue / PR 评论，以及行内评审线程摘要。

#### 3. 标签页二：`变更与评审 (Changes & Review)` —— 统一 `<UnifiedDiffViewer />`
将项目中原有的三套 Diff 组件合并为单一高性能 **`<UnifiedDiffViewer />`**（同样复用于聊天页右侧 `WorkspaceChanges`）：
- **多源切换胶囊**：
  - 本地源：`未提交 (Uncommitted)` | `未暂存 (Unstaged)` | `已暂存 (Staged)` | `相对基准分支 (base...HEAD)`（补齐未跟踪新文件预览）。
  - 远端源（当存在关联 PR 时）：`PR #N 远端变更` | 按单个 Commit 过滤查看。
- **完整视图控制栏**：`统一视图 / 左右拆分视图`、`自动换行`、`全部折叠 / 展开`、`右侧更改文件树开关`、`模糊搜索跳转文件`、`复制 git apply 命令`。
- **精细到单文件与单行的交互**：
  - 每个文件头支持：**勾选暂存（Selective File Staging，打通后端 `WorktreeService.commitWorktree` 已支持的 `files[]` 参数）**、`在文件页编辑`、`引用到主会话 (@path)`、`在侧边问答询问变更原因`。
  - 在 PR 模式下，支持直接在代码行下展示、回复 GitHub Review Thread 并一键 `Resolve / Unresolve`。
- **一体化交付操作底栏**：
  - **本地改动阶段**：输入 Commit Message（或点击 `✨ AI 生成提交说明`）→ `提交改动` / `提交并推送` / **`推送并创建 PR`（支持选择 Draft 或 Open）** / `合并到本地目标分支…`（`merge` / `squash` / `rebase` / `ff-only`）。
  - **GitHub PR 阶段**：`提交评审`（`Approve` / `Request changes` / `Comment`）、`切换 Draft / Ready for review`、**`Merge PR`（支持 Stack Merge，并默认提供勾选框：「合并成功后自动移除本地隔离 Worktree 与源分支」）**。

#### 4. 标签页三：`执行与并行 Worker (Execution & Workers)`
- **主会话控制卡**：展示关联 `orchestrator` 会话的引擎类型（原生兼容第 11 阶段 `pi` / `codex` / `claude-code` / `antigravity`）、模型与思考强度、最新一轮输出摘要、Token 消耗及 `打开对话` / `继续` / `中断` 按钮。
- **未启动任务委派台**：若当前条目为草稿、待处理 Issue 或待修复 PR，直接提供内联启动配置（选择运行设备、新建或复用 Worktree、选择 Agent Harness 与模型、权限模式）并一键启动。
- **并行 Worktree Workers 编排区**：
  - 实时列出主会话派发的所有只读保护子 `worker`、各自绑定的子 Worktree 分支、改动文件数与运行状态。
  - **解锁批量派发 UI**：除单个派发外，新增 **「批量并行派发（Batch Spawn 1–16 Workers）」** 表单（对接后端已实现的 `POST /sessions/:id/workers/batch`），支持多方案探索或多模块并行重构，完成后一键 `汇总到主会话 (Collect)`。
- **跨设备同步与验证区**：选择目标远端设备与策略（`Commit Bundle` / `Patch`），填写验证命令并实时查看退出码与 `stdout` / `stderr` 输出流。

#### 5. 标签页四：`时间线与日志 (Timeline & Logs)`
按时间轴统一串联该工作项生命周期内的所有关键事件：任务创建与派发记录、Git 提交记录、跨设备同步与验证输出、定时调度触发结构化日志（`INFO` / `WARN` / `ERROR`），以及 GitHub PR/Issue 的评论、评审与状态流转记录。

#### 6. 底部常驻 `Ask` 侧边问答栏（`BoardSideChat`）
将原 `PullRequestsPage` 备受好评的独立侧边问答推广至全场景：无论正在审查一段本地 Worktree Diff、排查一次失败的跨设备测试，还是阅读一个复杂的 GitHub PR，均可直接在底部输入框提问（支持语音听写），在绑定的独立 `side_chat` 子会话中获得解答，不污染主会话上下文与草稿，并支持一键将讨论结论 `交接 (Handoff)` 回主会话执行修改。

### 3.7 统一新建与派发弹窗（`UnifiedCreateModal`）

合并原 `NewTaskDialog`、`CreateWorktreeModal` 与 PR 检出流程为单一高内聚弹窗：
- 支持顶部分段模式切换：**`执行任务`** | **`存为草稿`** | **`仅创建工作树`** | **`创建定时任务`**。
- 完整保留并持久化所有高级输入能力：`@` 文件/目录/行范围与代码片段引用、`$` 与 `/` Skills 及命令补全、多图粘贴/拖放与非破坏标注预览、语音听写、设为持久目标（`Goal`）、权限级别（`Full access` / `Workspace` / `Ask for approval`）、Agent Harness + 模型 + 思考强度选择，以及完整的设备与新建/复用 Worktree 折叠配置区。

### 3.8 键盘快捷键设计

| 快捷键 | 作用域 | 行为 |
| --- | --- | --- |
| `⌘/Ctrl + B` | 全局 | 切换进入 `看板 (Board)` 面板 |
| `⌥⌘T` / `Alt+Ctrl+T` | 全局 / 看板 | 打开统一新建工作项弹窗（列表视图下聚焦底部快速添加框） |
| `1` – `5` | 看板面板（非输入态） | 依次切换 `看板` / `列表` / `代码评审` / `工作树` / `定时任务` 视图 |
| `/` 或 `⌘/Ctrl + F` | 看板面板 | 聚焦看板全局搜索与 GitHub URL 粘贴框 |
| `J` / `K` 或 `↑` / `↓` | 列表 / 看板 | 上下移动焦点卡片或列表行 |
| `Space` | 焦点卡片 / 行 | 打开或收起右侧 `BoardInspector` 审查详情台 |
| `⌘/Ctrl + Enter` | 焦点卡片 / 弹窗 | 已关联会话时直接进入完整对话；草稿或新建弹窗中立即派发执行 |
| `[` / `]` | `BoardInspector` 打开时 | 在 `概览` / `变更与评审` / `执行与 Worker` / `时间线` 四个标签页间切换 |
| `Alt + ↑ / ↓` | 看板 `Draft` 列 | 键盘调整待办卡片优先顺序 |
| `F2` | 焦点卡片 / 行 | 内联重命名标题 |

### 3.9 全链路六步操作运行预览

以下高保真界面预览以「修复 `GitHub Issue #142`（Chrome 130+ Cookie `v24` 哈希前缀解密失败）」为主线，按实际执行时间序展示合并后 Board 面板从派发、并行执行、异常拦截、原地 Diff 审查、PR 评审合并到跨设备工作树回收的完整运行过程：

#### 步骤 1：新建工作项、绑定 Issue 并配置隔离 Worktree 一键派发
在统一弹窗中关联 `Issue #142` 与 `@` 文件行范围引用，开启隔离 Git Worktree（`echora/fix-cookie-v24`）并直接启动 Agent，消除跨面板重复配置。

![步骤 1：新建工作项并配置隔离 Worktree 派发](screenshots/board-preview/step-01-create-dispatch.png)

#### 步骤 2：自动进入「执行中」列，编排并行子代理与跨设备验证
单击卡片在右侧展开 `BoardInspector → 执行与并行 Worker`，在不跳出看板的前提下实时查看主会话进度、管理 1–16 个并行子工作树 `Worker`（含一键 `Collect` 汇总）并触发远端 Linux 节点同步验证。

![步骤 2：隔离 Worktree 执行与并行 Worker 编排](screenshots/board-preview/step-02-parallel-execution.png)

#### 步骤 3：异常/冲突自动拦截至「待介入」列，配合 Ask 侧边问答辅助决策
当跨平台验证失败、出现分支冲突或等待命令权限审批时，卡片自动浮出至 `待介入 (Needs Attention)` 列并点亮左侧 `待我处理`；底部通用 `Ask` 独立侧边问答流（`side_chat`）支持先旁路核实方案，再一键 `Handoff` 交接回主会话修复。

![步骤 3：待介入自动拦截与 Ask 独立侧边问答](screenshots/board-preview/step-03-needs-attention-sidechat.png)

#### 步骤 4：进入「待审查」列，通过统一 `UnifiedDiffViewer` 原地勾选暂存并创建 PR
Agent 完成修复并通过测试后自动停留在 `待审查 (In Review)` 列；右侧切换至 `变更与评审` 标签页，支持多范围切换、拆分/统一 Diff 对比、单文件勾选暂存及底栏一键「提交、推送并创建 GitHub PR」。

![步骤 4：待审查列原地多源 Diff 审阅与一键建 PR](screenshots/board-preview/step-04-in-review-unified-diff.png)

#### 步骤 5：切换「代码评审」透镜，统一管理本地待审与 GitHub PR 并联动回收环境
左侧切换至 `代码评审` 透镜后，收件箱同屏汇聚「本地工作树待审变更」与「GitHub PRs & Issues」（支持将他人 PR 一键检出到隔离 Worktree）；执行 `Squash and merge` 时默认勾选合并成功后自动清理本地隔离 Worktree 与源分支。

![步骤 5：统一代码评审收件箱与合并自动回收 Worktree](screenshots/board-preview/step-05-code-review-merge-cleanup.png)

#### 步骤 6：交付归档闭环与跨设备「工作树矩阵」批量治理
PR 合并后自动关闭关联 Issue、回收本地临时目录并将看板项归档至 `已完成 (Done)`；切换至 `工作树` 透镜可全景管理本机与远端 Server 工作树及定时任务产物，并支持一键批量清理历史已合并工作树释放磁盘空间。

![步骤 6：闭环归档与跨设备工作树矩阵批量治理](screenshots/board-preview/step-06-complete-worktree-matrix.png)

---

## 4. 数据模型、服务端协议与代码重构方案

### 4.1 SQLite 存储演进（`src/store.ts`，升级至 `user_version = 13`）

为彻底消除前端 `localStorage` 状态孤岛与键错位缺陷，并天然支持 CLI、远端设备与后续第 19 阶段手机客户端共享同一份看板状态，将看板工作项下沉至服务端 SQLite：

1. **新增 `board_items` 表（`STRICT` 模式）**：
   ```sql
   CREATE TABLE IF NOT EXISTS board_items (
     id TEXT PRIMARY KEY,
     project_id TEXT,
     title TEXT NOT NULL,
     notes TEXT NOT NULL DEFAULT '',
     column_override TEXT CHECK(column_override IS NULL OR column_override IN (
       'draft', 'in_progress', 'needs_attention', 'in_review', 'done'
     )),
     sort_order REAL NOT NULL DEFAULT 0,
     priority TEXT NOT NULL DEFAULT 'none' CHECK(priority IN ('none', 'low', 'medium', 'high', 'urgent')),
     due_date TEXT,
     goal TEXT,
     pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
     archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0, 1)),
     session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
     worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
     github_link_id TEXT REFERENCES github_links(id) ON DELETE SET NULL,
     schedule_id TEXT REFERENCES scheduled_tasks(id) ON DELETE SET NULL,
     draft_config_json TEXT,
     review_seen_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     completed_at TEXT
   ) STRICT;
   CREATE INDEX IF NOT EXISTS board_items_project_sort ON board_items(project_id, archived, sort_order);
   CREATE INDEX IF NOT EXISTS board_items_session ON board_items(session_id);
   CREATE INDEX IF NOT EXISTS board_items_worktree ON board_items(worktree_id);
   CREATE INDEX IF NOT EXISTS board_items_github_link ON board_items(github_link_id);
   ```
   - `draft_config_json` 无损保存完整 `DraftTaskConfig`（含 `deviceId`、`worktreeMode`、`baseRef`、`branchName`、`worktreePath`、`reusePath`、`harness`、`model`、`thinkingLevel`、`permission`、`references`，图片统一存储 `image_assets.id` 引用而非原始 Base64）。
   - `review_seen_at` 记录用户最后一次在 `BoardInspector` 或对话中审阅该条目改动的时间戳，精确驱动“待审阅”提醒。

2. **增强现有 `sessions` 与 `github_links` 表关联键**：
   - `sessions` 表新增 `project_id TEXT` 与 `worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL`：确保位于 `<dataDir>/worktrees/...` 的外置工作树会话及定时任务生成的会话始终保留明确的项目归属与工作树血缘，即使后续工作树目录合并清理后历史记录依然不断链。
   - `github_links` 表支持可选 `worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL` 并将 `session_id` 放宽为可空（约束 `CHECK(session_id IS NOT NULL OR worktree_id IS NOT NULL)`）：支持“先把 GitHub Issue 加入看板待办”或“先把 PR 检出到隔离 Worktree 本地编译测试，稍后再按需开启 Agent 会话”。

### 4.2 服务端 API 与实时事件协议扩展（`src/server.ts`）

在保留全部既有 `/sessions`、`/tasks`、`/worktrees`、`/github`、`/schedules` 接口向后兼容的前提下，新增聚合与闭环接口：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /board/snapshot` | 聚合返回指定项目/设备作用域下的 `BoardItem[]`（已联表拼装活跃 `SessionRecord`、`TaskSummary`、并行 `Worker` 计数、`WorktreeSummary` 与 `GitHubLifecycleItem`），消除前端多接口瀑布流请求 |
| `POST /board/items` / `PATCH /board/items/:id` | 创建草稿/待办工作项（或从已有 Issue/PR/Worktree 提升为看板项），更新备注、优先级、截止日期、排序、置顶、手动状态覆盖与审阅已读标记 |
| `POST /board/items/:id/dispatch` | **原子派发接口**：在目标 `deviceId` 上创建/复用 Worktree → 在同一设备上创建 `orchestrator` 会话（修复原跨设备会话错位缺陷）→ 绑定 `github_links` → 提交初始 Prompt 任务 |
| `POST /board/items/reorder` | 批量更新列内排序权重 `sort_order` |
| `DELETE /board/items/:id` | 删除或归档工作项（支持可选参数 `removeWorktree`、`deleteBranch`、`archiveSession`） |
| `POST /github/pull-requests` | **新增闭环接口**：从指定本地分支/Worktree 直接调用 GitHub REST API 创建开启或草稿状态的 Pull Request（支持自动关联 `Closes #N` Issue 并立即写入 `github_links`） |
| `POST /github/pull-request/checkout-worktree` | **新增闭环接口**：拉取指定 PR 的远端头分支引用并检出到隔离 Worktree，自动关联 `github_links` 与 `board_items` |
| `POST /board/migrate-local` | 一次性接收桌面端历史 `localStorage` 数据并幂等导入 SQLite |

同时在全局 SSE 流中补充轻量级 `board.item_updated` / `board.item_deleted` 事件，与既有 `task.*`、`session.github_updated`、`schedule.*` 联动实现多窗口实时同步。

### 4.3 前端模块化目录重构方案（`renderer/board/`）

摒弃原先单个文件动辄近四千行的巨石组件结构，拆分为职责单一、易于测试和维护的模块化目录：

```text
renderer/
├── components/
│   └── diff/
│       ├── UnifiedDiffViewer.tsx      # 统一 Diff 渲染器（供 BoardInspector 与 WorkspaceChanges 共用）
│       ├── DiffToolbar.tsx            # 范围切换、统一/拆分、换行、折叠、跳转与 git apply 复制
│       └── DiffInlineThread.tsx       # GitHub PR 行内评审展示、回复与 Resolve 控件
├── board/
│   ├── BoardPage.tsx                  # Board 顶层容器、路由深链处理与快捷键协调
│   ├── BoardSidebar.tsx               # 左侧 288px 视图切换、智能聚焦、设备与项目导航栏
│   ├── board-model.ts                 # 五列状态推导纯函数、过滤排序与视图投影（单元测试全覆盖）
│   ├── views/
│   │   ├── KanbanView.tsx             # 五列全链路看板、项目总览与跨列拖放交互
│   │   ├── ListView.tsx               # 高密度分组列表、快速新建与行内编辑
│   │   ├── CodeReviewView.tsx         # 本地待审变更 + GitHub PR/Issue 统一收件箱列表
│   │   ├── WorktreesView.tsx          # 多设备工作树矩阵与批量清理工具栏
│   │   └── ScheduledView.tsx          # 定时任务管理与通知中心（复用重构自 ScheduledTasksPanel）
│   ├── inspector/
│   │   ├── BoardInspector.tsx         # 右侧自适应详情与审查台外壳 + 全链路步进条
│   │   ├── InspectorOverviewTab.tsx   # 概览、属性编辑、Issue/PR 描述、Checks 与评审人
│   │   ├── InspectorChangesTab.tsx    # 挂载 UnifiedDiffViewer + 按文件暂存 + 提交/建 PR/合并动作栏
│   │   ├── InspectorExecutionTab.tsx  # 主会话控制、任务委派、并行 Worker 单/批量派发与跨设备验证
│   │   ├── InspectorTimelineTab.tsx   # 融合任务/Git/验证/定时日志/PR 事件的时间线
│   │   └── BoardSideChat.tsx          # 底部通用独立侧边问答流（side_chat）
│   └── modals/
│       ├── UnifiedCreateModal.tsx     # 统一新建任务/草稿/工作树/导入 Issue 弹窗
│       └── MergeAndCleanupDialog.tsx  # 本地分支合并 / 远端 PR 合并及自动清理 Worktree 确认弹窗
└── WorkspaceChanges.tsx               # 精简为薄封装，底层直接复用 components/diff/UnifiedDiffViewer.tsx
```

### 4.4 存量偏好平滑迁移与缺陷修复保障

首次加载升级后的桌面端时，执行一次性自动无损迁移：
1. 读取 `localStorage['echora.tasks.page.v1']`：
   - 将全部 `localTasks` 导入 `board_items`；若包含 Base64 `draftImages`，自动通过 `ImageAssetService` 落盘至 `<dataDir>/image-assets/` 并替换为 `assetId`。
   - 读取 `overrides` 时**自动剥离历史误写的 `"session:"` 前缀**，找回用户此前编辑过的备注、优先级、截止日期与 Goal 并写入对应会话关联的 `board_items` 记录。
   - 保留 `pinned`、`draftOrderByProject` 与 `hiddenSessionIds`（映射为 `archived = 1`）。
2. 读取 `localStorage['echora.codeReview.v1']`：保留用户的 PR/Issue 置顶列表与默认筛选偏好至 `echora.board.preferences.v1`。
3. 迁移成功后保留原键只读备份（写入 `echora.board.migrated.v1 = 'true'` 幂等锁），避免重复导入。

---

## 5. 分阶段落地实施计划与验收标准

建议分 4 个独立可验证的阶段平滑演进，确保每一步均可编译、可测试、不破坏主干稳定性：

| 阶段 | 核心交付内容 | 关键验收指标 |
| --- | --- | --- |
| **阶段一：存储基座与统一 Diff 组件** | 1. 升级 SQLite 至 `user_version = 13`（落地 `board_items`、`sessions.project_id/worktree_id`、`github_links.worktree_id`）<br>2. 实现 `/board/*` 与 `POST /github/pull-requests` 服务端接口及单元测试<br>3. 抽离通用 `<UnifiedDiffViewer />` 并先行替换 `WorkspaceChanges` | `npm run check` 与新增 `test/board-store.test.ts` 全部通过；支持单文件勾选暂存与统一/拆分/文件树切换 |
| **阶段二：Board 核心骨架、五列看板与详情审查台** | 1. 实现 `BoardPage`、`BoardSidebar`、`KanbanView`、`ListView` 与 `UnifiedCreateModal`<br>2. 实现 `BoardInspector` 四大标签页与底部通用 `BoardSideChat`<br>3. 完成存量 `localStorage` 自动迁移逻辑 | 外置 Worktree 会话准确归属项目并显示分支徽章；点击卡片可原地完成 Diff 审查、Commit、建 PR 与派发并行 Worker |
| **阶段三：Code Review、Worktrees 与定时视图完全合入** | 1. 合入 `CodeReviewView`（本地待审 + GitHub 收件箱 + PR 一键检出到 Worktree + 合并后自动清理 Worktree）<br>2. 合入 `WorktreesView`（跨设备矩阵 + 一键批量清理已合并工作树 + 跨设备同步验证）<br>3. 合入 `ScheduledView` 并打通运行产物跳转 | 原三面板全部功能点 100% 对齐无退化；PR 合并后可自动清理本地关联 Worktree 与分支 |
| **阶段四：主导航收敛、全站深链切换与旧代码清理** | 1. `NavigationRail` 收敛为 5+1 项<br>2. 更新 `App.tsx`、`HomeContextBar`、`ChatEnvironmentBar`、`WorkspaceChanges` 与系统通知深链至 `openBoard()`<br>3. 移除旧 `TasksPage.tsx`、`WorktreesPage.tsx`、`PullRequestsPage.tsx` 冗余代码并更新端到端测试与文档 | `npm run check`、`npm test`、`npm run test:desktop`（Playwright 真实 Electron 验收）全绿；前端包体积与重复代码显著下降 |
