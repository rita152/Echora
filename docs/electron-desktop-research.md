# Electron 桌面布局调研与实现

桌面端沿用本地 server 的会话、任务和持久化事件。Electron 主进程负责本机连接、窗口、目录选择和浏览器视图；界面通过有限的 preload API 访问这些能力。关闭窗口不会取消已提交的 agent 任务。

## 版本与依据

2026-11-18（Asia/Shanghai）核实 npm 官方 registry，Electron 当前稳定版为 **45.3.4**；项目实际锁定 **43.8.12**，并使用其自带 TypeScript 声明校验主进程 API。

- [Electron npm 发布元数据](https://registry.npmjs.org/electron/latest)
- [安全建议](https://www.electronjs.org/docs/latest/tutorial/security)：远程内容禁用 Node、开启上下文隔离和 Chromium sandbox，限制导航、权限和新窗口，并验证 IPC 调用来源。
- [Context Bridge](https://www.electronjs.org/docs/latest/api/context-bridge)：preload 只公开领域 API，不能将完整 `ipcRenderer` 传入页面。
- [WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)：通过独立视图承载内置浏览器，不向应用 renderer 注入远程网页。
- [BaseWindow 生命周期](https://www.electronjs.org/docs/latest/api/base-window#resource-management)：移除视图或关闭窗口不会自动销毁子视图的 `webContents`，宿主需要明确关闭。
- [Session](https://www.electronjs.org/docs/latest/api/session)：使用 `persist:` partition 保留浏览器登录状态，并统一设置网页权限处理。
- [Electron 环境变量](https://www.electronjs.org/docs/latest/api/environment-variables#electron_run_as_node)：独立 server 使用 `ELECTRON_RUN_AS_NODE=1`，由 Electron 可执行文件运行普通 Node 程序。
- [现有本地协议](local-server.md)：Bearer 认证、顺序任务、持久化事件和排他游标均沿用既有协议。

## 进程和数据流

```text
React renderer
  → preload 有限 API
  → Electron 主进程（连接信息与 Bearer token）
  → 本机 HTTP server（SQLite、事件流、terminal 和工作区）
  → 独立 Pi 执行进程（对话 JSONL 和 agent loop）
```

主进程读取数据目录的 `server.json`，先验证地址为 loopback HTTP，再以现有 token 查询会话。已有可用 server 时复用；连接被拒绝时启动编译后的 CLI `serve`。启动使用脱离桌面生命周期的独立进程，接到 ready 消息后断开父子 IPC 并释放父进程引用。Pi 子进程继承 server 的 Node 模式环境。并发启动通过既有 SQLite 锁协调，失败方等待持锁 server 发布连接信息。

桌面客户端身份保存在 Electron `userData/client-id`，与 CLI 的身份分开。界面只拿到 clientId、本机信息、数据目录和应用版本，不会接触 server token。

会话恢复先读取持久事件，再从最后读取的事件 ID 订阅 SSE。主进程按完整帧解析数据，保留分块 UTF-8，验证事件所属会话并按 ID 去重。连接中断时向界面返回具体错误，由用户重连。重连先重新读取 `server.json`，复用当前 server 或按需启动，再重建会话显示和订阅；不会重新提交历史任务。切换会话、刷新页面或关闭窗口都会取消对应连接。

只有界面调用 `bootstrap()` 时才重新建立 server 连接，同时发生的调用共用一次连接尝试。普通查询与订阅沿用最近一次连接。启动失败后再次点击重新连接会发起新的尝试；server 重启后重新读取新的地址和 token，桌面 clientId 保持不变。

## 窗口与内置浏览器

应用窗口开启 `contextIsolation` 和 Chromium `sandbox`，关闭 `nodeIntegration`。主进程同时验证 IPC 的发送 `webContents`、顶层 frame 和页面 URL；renderer 只能请求会话、任务、工作区和用量 API，不能调用 server shutdown 或任意 URL。

内置浏览器为每个标签使用独立的 `WebContentsView` 和共享的 `persist:echora-browser` Session，支持 HTTP/HTTPS、前进、后退、刷新与持久化登录。它不加载应用 preload。网页的系统权限申请和弹出窗口会被拒绝，文件下载由主进程记录并发布列表；跨出 HTTP/HTTPS 的导航被阻止。浏览器标签隐藏时从窗口移除视图，恢复时重新挂载；关闭窗口时明确关闭网页的 `webContents`。

桌面支持本机设备与手动登记的远端设备；自动 SSH / Tailscale 接入与远程安装按第 18 阶段推进。Cookie 导入和 Agent CDP 控制已接入。这里的 Chromium renderer sandbox 仅隔离页面，与第 12 阶段限制 agent 文件和命令访问的 OS sandbox 是两项能力。

## 原版页面与主题

前端参考 `/Volumes/ExternalSSD/Echora` 的 Rust / GPUI 源码，并对照 ChatGPT 桌面版 26.1117 的启动页与侧栏。左侧由 52px 图标轨道和 288px 会话侧栏组成，工作区从 340px 开始；标题栏保持 46px，输入框最大宽度 736px。浅色、深色与跟随系统共用这套布局。

图标直接使用原项目 SVG。品牌字体只在本机已安装的 ChatGPT 应用含对应资源时读取，与原项目一致，不在仓库分发字体。macOS 下 Chromium 可访问的 PingFang 字体与原生系统界面字体字宽不同，使用本机字体和 `size-adjust` 对齐字宽；关闭描边加粗，并按原生绘制顺序调整阴影。

在当时的 ChatGPT 桌面版 26.1111.71025 的 Codex 模式下，通过 CDP 观察真实 DeepSeek V4.1 Flash 联网运行。助手正文会分开工具行。只有思考摘要夹在工具调用之间时，连续调用保留在同一个区块，标题显示当前思考或工具。工具调用完成后，标题按区块实际发生的操作显示“编辑了文件读取文件运行了命令”，默认折叠，用时显示在下方。

Echora 使用启动事件 ID 保持区块和工具行的身份。思考摘要只出现在活动标题中。展开后按顺序查看工具调用，工具行保留原始参数、输出和错误。区块用时从首个活动事件计至末个活动结束，包含两次工具之间的等待时间。

通过 CDP 测量 ChatGPT 桌面版中真实 DeepSeek V4.1 Flash 会话的 `node_repl.js` 和 `exec_command` 区块。标题及工具行高 21px，标题与首行、相邻工具行之间均相隔 12px。工具行和详情分别向内缩进 24px。纯文本卡片在工具行下方 4px，使用 1px 细边框和 12.5px 圆角。标题栏高 36px，长正文在 331px 高度内独立滚动。Shell 卡片从工具行下方 8px 开始，展示命令、独立滚动的输出和结果状态，输出区域最高 144px。

`visual-native-capture.py` 构建并运行原项目专用 bundle，`visual-electron-capture.ts` 通过 Playwright 启动真实 Electron。两端固定主题、1440×900 窗口及 DPR 1，保留透明通道和捕获元数据。对比脚本同时计算像素一致率、平均误差及结构相似度，不调整原始图像的位置、尺寸或比较区域。场景内容差异单独记录，严格验收仅在全部原始像素相同且状态一致时通过。

## 重现视觉验收

先运行 `npm run visual:reference -- --runtime-shaders` 获取当前 GPUI 源码的原图。命令调用原项目自己的打包脚本，复制专用 capture bundle 到独立目录，再用绝对路径启动。`runtime_shaders` 是原项目支持的构建选项，用于本机缺少离线 Metal Toolchain 的情况，不改原项目源码。已构建的明确 bundle 可以通过 `--bundle '/绝对路径/Reference.app'` 复用。

运行 `npm run visual:capture` 构建 Electron，捕获浅色、深色共 16 个场景，并生成 `artifacts/visual-actual/report.md` 和 `report.json`。Electron 与 server、模型配置、浏览器数据均隔离；会话场景的本地 HTTP 模型服务只提供确定的模型回复，Pi 的文件读取和命令执行仍走真实运行链路。捕获清单记录时间、实跑 Electron 版本，以及 desktop 与 renderer 构建文件的逐项 SHA256，保证原图对应明确构建。

`npm run visual:report` 重新计算全部原图的指标；`npm run visual:check` 执行严格断言。12 个基础场景可通过 `npm run visual:report -- --expected-scenes 12` 单独报告。严格模式要求预期场景齐全、状态相同、每个 RGBA 像素完全一致。SSIM 使用 RGB 三通道、11×11 高斯窗口、sigma 1.5；该指标只用于定位差异。Python 需要 NumPy 和 Pillow，本次运行版本为 2.4.4 与 12.3.0。

主基线保留原生截图 fixture 的真实内容。模型标签、系统技能、常规设置功能，以及原生空会话与 Electron 真实会话的差异都写入 `stateDifferences`；报告不能将这些场景判定为相同状态的 1:1 通过。原 PNG、`.render.json`、全部差异像素图、绝对差图和各项数值都保留，透明通道不铺底。

另有两条独立脚本验证真实持久线程：`visual-native-session.py` 在隔离 `CODEX_HOME` 中通过 Codex app-server 创建项目和会话，连接本地 Responses 服务，实际运行读取文件和命令，再释放线程占用，以原生 `--resume-thread` 恢复。这四张原图会生成本地文件 `artifacts/visual-native-session`（未纳入版本控制）；原生 resume 的截图就绪条件不等待权限读取，首张仍可能显示加载状态，工作过程也保持原生默认折叠。这些原图单独存放，不替换主基线，也不接触用户运行实例。脚本默认保留 `session-evidence/` 中的 JSONL 和配置证据并清理运行时 Codex 目录；需要继续原生交互捕获时显式传入 `--keep-runtime`。

`visual-native-resume.py --session <生成的manifest.json>` 尝试通过原生可访问性控件等待并展开工作过程，再调用应用自己的截图快捷键。本次运行在一次控件定位修复后仍未获得稳定的工作过程控件，命令明确失败，未产生展开状态的验收原图。失败记录会生成本地文件 `artifacts/visual-native-stable`（未纳入版本控制），没有改成按坐标猜测点击或继续重复尝试。

Codex CLI 的 `exec` 来源默认不出现在原生侧栏的 `thread/list` 结果中，仅能被 `thread/read` 读取，因此直接执行 `codex exec` 后截图会等待侧栏超时。使用 app-server 的 `thread/start` 和 `turn/start` 生成可正常列出的线程解决这一点。捕获前必须关闭创建线程的 app-server，释放真实会话占用；否则原生恢复会显示另一 app-server 正在使用该会话的错误。

## 验证

`test/desktop-host.test.ts` 覆盖 SSE 分帧、CRLF、重复事件、会话归属、UTF-8 跨网络块、连接结束、HTTP 错误保留、Bearer 传输和 API 路径限制。桌面 TypeScript 构建使用已安装 Electron 的真实类型声明，校验 `WebContentsView`、导航历史、IPC 和窗口资源释放接口。

实际运行 Electron 43.8.12 核实其内置 Node 为 24.22.1，支持现有 server 使用的 `node:sqlite`。独立启动验证确认 server 可响应 health、重复连接复用相同 PID，启动客户端退出后仍继续运行。

`test/desktop.e2e.ts` 通过 Playwright 启动真实 Electron 与独立 server，使用临时项目、Pi 配置和本地 OpenAI 兼容模型服务驱动界面。文件、工具、terminal、Git 和内置浏览器均实际执行；原生目录选择器由测试直接选择临时项目。测试覆盖引用、工具过程、流式回复、停止与继续、历史恢复、独立讨论与交接、任务导航及 worker 只读。它还验证首次连接失败后可原地重试、server 关闭后可更换 PID/token 重连、恢复不增加模型请求或任务，以及重连后能继续对话。`ECHORA_USER_DATA_DIR` 用于隔离本次安装的桌面身份与 Chromium 数据。

桌面端到端流程还验证缺少项目时发送失败仍保留正文且不调用模型；连续 read/bash 合并、逐项真实输出可查看、完成后折叠；第二个工具到达时第一个详情节点及展开状态保留；主题、界面字号、代码字号及工作区显示偏好在刷新后恢复。
