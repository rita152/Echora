# Echora

Echora 是基于 Electron 的本地 AI agent 工作台。当前已完成路线图第 1、2 阶段，并已落地 GitHub/PR 面板、图片查看器、内置浏览器、Composer 引用、任务面板、Worktree、设置与 Custom 页的主体能力：通过独立 server 运行 Pi Coding Agent，在三栏桌面界面中管理项目与会话、流式回复、工具执行、终端、文件与图片、Git diff、独立讨论和内置浏览器。

单个会话使用一个 Pi agent，默认提供文件读取、写入、编辑和 bash，复用 Pi 的模型接入、skills、扩展与上下文压缩。桌面与 CLI 共用会话、任务和事件，关闭客户端后已提交任务继续运行。

## 安装与首次运行

需要 Node.js **24.12.0 或更新版本**。在仓库目录执行：

```sh
npm ci
npm run build
```

选择一种认证方式。使用 Pi 支持的订阅或保存 API key 时，先启动随依赖安装的 Pi：

```sh
npx --no-install pi
```

在 Pi 界面输入 `/login`，按提示选择 provider 并完成登录，再退出 Pi。Echora 默认复用 `~/.pi/agent` 下的凭据和配置。

也可以使用 provider 环境变量。例如用 OpenAI API key：

```sh
export OPENAI_API_KEY='你的 API key'
```

随后启动本地聊天，将路径换为实际项目的绝对路径：

```sh
npm run local -- --cwd /absolute/project
```

显式选择模型并执行一次任务：

```sh
npm run local -- --cwd /absolute/project \
  --provider openai --model gpt-5.4 \
  --prompt '查看这个项目，说明主要文件和运行方式。'
```

提供 `--prompt` 时完成这一条任务后退出客户端；省略它进入交互聊天。模型 ID 必须是当前 provider 已配置、账户可用的模型；省略模型参数时由 Pi 选择。`local` 自动启动或连接本地独立 server，并输出会话 ID。已启动的 server 保留启动时的环境变量；更换环境变量认证后，先停止 server 再启动。

## Electron 桌面端

完成上述认证后启动：

```sh
npm run desktop
```

点击“选择项目”开始工作。左侧管理项目与历史，中间聊天并控制运行，右侧通过独立标签打开文件与图片、交互终端、Git 变更、侧边聊天和浏览器；Custom、任务面板与设置各有独立入口。Composer 支持 `/new`、`/continue`、`/compact`、`/side` 和 `@` 文本文件引用。

构建后可用 `npm run desktop:start` 直接启动。npm 禁止安装脚本时，先执行 `node node_modules/electron/install.js` 下载 Electron 运行时，再执行 `node scripts/prepare-native-runtime.mjs` 准备交互终端依赖。完整操作、目录配置与当前能力见 [桌面使用说明](docs/desktop.md)。

## 聊天与恢复

终端直接输入文字发送消息，支持以下操作：

| 操作 | 行为 |
| --- | --- |
| `/continue [说明]` | 在原会话中继续未完成的工作 |
| `/compact [要求]` | 压缩当前上下文，并保留 Pi 历史 |
| Ctrl+C | 中断正在执行的任务；空闲时退出聊天 |
| `/exit` | 退出当前聊天，server 保持运行 |

使用已有会话 ID 恢复：

```sh
npm run local -- --session <会话 UUID>
```

恢复时会重放会话输出并接上尚未结束的任务，Ctrl+C 可中断正在跟随的任务。

查看和停止后台 server：

```sh
node dist/cli.js status
node dist/cli.js list
node dist/cli.js stop
```

`--data-dir /absolute/data` 指定 Echora 数据目录，默认 `~/.echora`。使用自定义目录时，为恢复、status、list 和 stop 传入同一个参数。`--client-id` 可指定用量归属；默认使用本地持久保存的客户端 UUID。

## 自定义 Pi 配置

`--agent-dir` 指向 Pi 的认证和资源配置目录，默认调用 SDK 的 `getAgentDir()`，通常为 `~/.pi/agent`。为自定义目录登录时，让 Pi 使用相同路径：

```sh
PI_CODING_AGENT_DIR=/absolute/pi-config npx --no-install pi
```

完成 `/login` 后运行：

```sh
npm run local -- --cwd /absolute/project --agent-dir /absolute/pi-config
```

认证配置变更后重启 server，以使用新的进程环境和模型配置。

## 开发与 API

前台运行开发 server，自动分配端口：

```sh
npm run dev -- --port 0
```

运行构建后的 server：

```sh
npm start -- --port 4317
```

server 只监听本机。连接信息保存在数据目录的 `server.json`，包含 URL、Bearer token 和 PID，文件权限为 `0600`。任务和事件独立于聊天客户端存活：关闭聊天不会停止任务；重启 server 后，原 running 任务标记为 interrupted，不会自动重发，queued 任务继续执行。

当前文件工具、bash 和扩展使用本机用户权限执行。OS sandbox 和权限审批属于第 11 阶段；后台 bash 工具、monitor、定时工具以及完整扩展 GUI 宿主在后续阶段实现。

```sh
npm run check
npm test
npm run test:visual
npm run test:desktop
```

- [Electron 桌面使用说明](docs/desktop.md)
- [Electron 架构调研](docs/electron-desktop-research.md)
- [本地运行与 API 协议](docs/local-server.md)
- [Pi SDK 调研与集成约束](docs/pi-sdk-research.md)
- [完整功能路线图](docs/feature-roadmap.md)
