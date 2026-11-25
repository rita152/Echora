# 拉取请求与 Automations 面板对齐

Echora 的拉取请求页复刻本机 Synara 1.6.4 的 Code review 面板；Automations 入口使用同一版本的 Tasks/Kanban 体系。两处页面均复用 Echora 的浅色、深色和界面字号设置。运行时固定为 Synara 当前的 Electron `43.8.12` / Chromium `150.0.7871.250`。

## Code review

- 列表覆盖 Pull requests 和 Issues，支持 All/PRs/Issues、搜索或粘贴 GitHub 链接、Newest/Recently updated 排序，以及 Status、Involvement、Projects、Labels 筛选。
- 列表宽度默认沿用侧栏 `--sidebar-width`（288px），拖动或方向键可调，持久化范围限制在 256–416px，并为详情保留至少 288px。
- Pin、分组、Show more/Show less、加载骨架、部分仓库失败和 GitHub 同步错误均有独立状态。
- 详情包含 Summary、Changes、Timeline；Summary 有状态、作者、分支、右侧信息栏和评论，Changes 使用 split/wrapped diff，Timeline 合并提交、评论、评审和状态事件。
- 顶部操作支持 Pin、复制链接、打开 GitHub、Send to agent、Ready for review、Merge 和更多操作。Merge、Close、Comment 等 GitHub 写入操作只在用户明确触发后执行，并在界面上显示失败原因。
- Review 支持 Approve、Request changes、Comment；inline review comment 可原地回复，review thread 可 Resolve/Unresolve，并可在面板内请求 reviewers。
- Ask 使用独立的侧边聊天 dock，保留当前 PR/Issue 标题、编号、URL 和上下文；对话不会替换主聊天草稿。菜单中的 Send to agent 仍会准备可编辑的主聊天草稿。
- 底部 composer 使用 Synara 的 `640×80` 几何、上下文标签、禁用态 side-chat 按钮和系统听写支持。列表、详情操作、文件菜单和 Ask 菜单均支持方向键、Escape 和焦点恢复。
- Issues 使用相同列表和 Search，但不显示 Pull request 专属的 Changes、Merge、Draft、Review、Close 操作。
- Ask、Send to agent 和 Fix findings 会打开可编辑的 Echora 聊天草稿，不会自动发送。
- 页面在详情宽度小于 832px 时折叠信息栏，在窗口小于 768px 时切换为列表/详情单页导航。

GitHub 数据由 Electron 主进程委托本地 server 的 `GitHubSyncService`（`src/github-client.ts` 与 `src/github-sync.ts`）读取，优先通过直连 GitHub REST + GraphQL API（支持 `0600` 本地独立凭据与 ETag 缓存）同步并在需要时回退 `gh` CLI；同时内置自适应后台轮询、`session.github_updated` SSE 实时更新、侧栏 `Linked work` 生命周期绑定，以及聊天顶部的「会话环境栏」与「变更」面板联动展示。读取、同步与缓存逻辑由 `test/github-sync.test.ts` 覆盖。

## Tasks / Automations

- Kanban 默认按项目展示任务总览，点击项目进入四列看板；Classic 模式隐藏 Awaiting you 列。
- 支持 List/Kanban、Attention/Classic、Needs review、项目预选、项目返回、Show more/Show fewer。
- 任务卡展示状态、provider、分支、附件、PR 状态、相对时间和 attention 标记。Draft 支持拖放、Alt+↑/↓ 排序和拖入 In Progress 发送。
- List 同时展示本地待办和会话任务；完成但尚未查看的会话显示 “Ready for you”，并计入 “thing needs you”。支持 quick add、F2 重命名、完成/恢复、详情浮层和右键菜单。
- New task 覆盖项目、Mode 菜单中的 Local/Worktree 环境、权限（Ask for approval / Approve for me / Full access）、模型、effort、图片附件、语音听写、`@` 文件/目录补全、`/` 命令、Send as draft、Send as goal 和快捷键。
- 环境、permission、model、effort 和附件随 Draft 持久化；再次发送时沿用原配置。permission 会加入任务提示约束，Send as goal 会持久化本地 goal 状态并加入目标提示。
- 删除关联本地任务会同时隐藏对应会话卡，避免旧会话重新出现在看板；删除会话任务会归档会话。Provider 图标按 provider 映射，Worktree 任务显示真实创建的分支。
- 本地待办、标题/备注/优先级/截止日期、任务配置、Draft 顺序、已隐藏会话和全部界面选择保存在 `echora.tasks.page.v1`。
- 任务卡点击会话会打开聊天；本地未派发草稿打开任务详情。工作区任务完成后，关联的本地卡会按真实任务的 running/completed/failed 状态自动更新。
- Worktree 模式通过真实 `git worktree add -b echora/task-<id>` 创建隔离目录；图片附件通过 Pi 的图片输入发送。

## 验证

- `npm run check`
- `npm run build`
- `npm test`：运行完整单元测试，通过数随代码与运行环境变化，以实际输出为准。
- `npx playwright test`：运行 `test/desktop.e2e.ts` 的完整桌面端测试，通过数随代码与运行环境变化，以实际输出为准。
- Playwright UI 验收（历史结果；对应 QA 脚本 `test/tasks-parity-qa.mjs` 已在 54f4df1 删除，无法复现）：25 项通过，无 console error 或 page error。覆盖两个面板的菜单、筛选、Pin、粘贴链接、Changes、Timeline、Review 入口、Side chat、Send to agent、清单窄屏、浅深色、List quick add、F2 重命名、详情编辑、右键菜单、mention/command 菜单、项目钻取和 New task 快捷键。

以下视觉指标为当时记录；`artifacts/final-parity`、`artifacts/ui-qa` 及 `artifacts/final-parity/parity-metrics.json` 均已不在仓库中，无法复现。基准均使用相同数据、窗口尺寸和 DPR 1：

| 区域 | RGB 完全一致像素 | RGB SSIM |
|---|---:|---:|
| Tasks 内容区 1389×856 | 99.4346% | 99.9682% |
| Code Review 列表 | 93.3413% | 99.0377% |
| Code Review 完整内容 | 92.7398% | 98.6616% |
| New task 对话框 768×256 | 97.0551% | 96.1366% |

Tasks 内容区同时达到两项 99% 门槛。Code Review 列表达到 SSIM 99%，但 RGB 完全一致率仍为 93.34%；New task 对话框也尚未达到严格 99%。因此，当前实现不能诚实地标记为“两个页面全部达到严格 99% 像素一致”。剩余差异集中在 11–13px 文本和图标边缘的抗锯齿、滚动条以及动态 GitHub 数据；坐标、组件尺寸、主标题、正文排版和关键控件位置已按 Synara 实测对齐。
