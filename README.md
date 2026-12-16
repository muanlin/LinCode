# LinCode

[![CI](https://github.com/muanlin/LinCode/actions/workflows/ci.yml/badge.svg)](https://github.com/muanlin/LinCode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](package.json)

LinCode 是一个面向本地工作区的 TypeScript AI Agent 框架，无第三方运行时依赖。微内核管理插件的依赖、生命周期和热重载，模型、工具、权限、存储与交互界面均可通过配置替换。

当前版本 [v1.6.0](https://github.com/muanlin/LinCode/releases/tag/v1.6.0)，需要 Node.js 24 或更高版本。

## 快速开始

```bash
git clone https://github.com/muanlin/LinCode.git
cd LinCode
npm install
npm run dev:mock:tui
```

以上命令使用 Mock 模型启动全屏终端，无需 API 密钥。配置模型提供商后也可使用 `npm run dev:tui` 启动默认终端；其他入口如下。

| 入口 | 命令 |
| --- | --- |
| 默认终端（使用已配置模型） | `npm run dev:tui` |
| 离线 Mock 终端 | `npm run dev:mock:tui` |
| 本地 Web 工作台 | `npm run dev:web`（离线演示 `npm run dev:mock:web`），打开终端输出的访问链接 |
| 完整能力终端（含联网工具、子代理、检索、钩子） | `npm run dev:full` |
| 只读行式 CLI | `npm start` |
| 单轮执行并输出 JSON | `npm start -- -p "计算 12 * 34" --json` |
| 环境诊断 | `npm start -- --doctor` |

Windows PowerShell 如限制执行 npm 脚本，可使用 `npm.cmd`。

TUI 中按 `Ctrl+J` 换行，按 `Enter` 发送。粘贴多行内容时可按 `Ctrl+N` 进入多行模式，粘贴后再按一次退出。

在 Build 模式下可以直接要求 Agent “把 assets/logo.png 复制到 output/logo.png，再比对两个文件”。内置文件工具支持新建目录、复制、移动、重命名、查看文件信息和校验内容。复制与移动保留原始字节，遇到同名目标会停止。[文件工具与参数](docs/modules/06-tools-and-sandbox.md#工作区文件管理)

### 接入模型

以 DeepSeek 为例，在当前终端设置 `DEEPSEEK_API_KEY`，然后执行以下命令。讯飞星辰、智谱 GLM、Anthropic Claude 和 OpenAI 兼容服务均通过 `model-manager` 统一接入，配置见 [配置手册](docs/CONFIGURATION.md) 和 [.env.example](.env.example)；也可在 `/models` 或 Web 提供商管理中将凭证保存到 `~/.lincode/credentials.json`。

```bash
npm start -- --config configs/default-tui.json
npm start -- --config configs/default-web.yaml
```

### 安装全局命令

```bash
npm run build
npm link
lincode --version
```

`lincode` 和 `lin` 默认加载 `configs/default-tui.json`（统一 `model-manager`）。在其他工作区启动时，可通过 `--config` 指定配置文件的绝对路径，或在工作区配置 `.lincode/config.yaml`。

TUI 中点击「思考过程」可以折叠或展开模型返回的内容。向上滚动可以在生成期间继续浏览历史，滚回底部或点击 `Jump to latest ↓` 恢复跟随。右侧任务规划显示当前或最近回合的用时和 Token。

工作区交付物默认写入 `output/`，交互式 `/export` 和会话菜单默认写入 `output/sessions/`。支持显式指定导出位置。命令行 `lincode export` 默认输出到标准输出，可用 `--out` 写入文件。`output/` 由 Git 忽略且不随框架发布。

## 功能

- **模型与会话**支持流式输出、`/models` 切换模型、图像与文档附件、JSONL 持久化、会话分叉和上下文压缩。
- **工具与权限**提供文件操作、代码检索、Shell、办公文档处理和 MCP。Plan / Build、审批和沙箱控制可执行的操作。
- **任务执行**支持子代理、混合检索、生命周期钩子、任务计划和执行轨迹。
- **插件与更新**支持通过 `lincode/sdk` 编写插件，从工作区或 npm 包加载，以及运行时热重载。更新器可检查 GitHub 版本，同步下游项目订阅的框架模块，并支持回滚。

## 开发文档

| 文档 | 内容 |
| --- | --- |
| [快速上手](docs/GETTING_STARTED.md) | 模型接入、交互入口与诊断 |
| [配置手册](docs/CONFIGURATION.md) | 配置文件、环境变量、插件与 CLI 参数 |
| [架构总览](docs/ARCHITECTURE.md) | 模块边界、运行时与数据流 |
| [插件开发指南](docs/PLUGIN_BUILDING_GUIDE.md) · [插件契约](docs/PLUGIN_CONTRACT.md) · [示例](examples/README.md) | 插件编写、测试与打包 |
| [测试指南](docs/TESTING.md) · [贡献指南](CONTRIBUTING.md) | 验证命令和开发约定 |

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- **Team roles**:
  - **Committers & Authors**: `linmuan` ([@muanlin](https://github.com/muanlin)) — sole project maintainer.
  - **Reviewers**: `linmuan` ([@muanlin](https://github.com/muanlin)) — all pull requests from external contributors require maintainer review before merge.
  - **Approvers**: `linmuan` ([@muanlin](https://github.com/muanlin)) — every signed release requires manual signing approval by the maintainer.
- **Build & release integrity**: Official Windows binaries and installers are built reproducibly from this repository via GitHub Actions (`.github/workflows/release.yml`) and published with `SHA256SUMS.txt` on [GitHub Releases](https://github.com/muanlin/LinCode/releases).
- **Privacy policy**: This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. (All sessions, model configurations, and API credentials are stored locally under `~/.lincode/`; network requests are only made to user-configured LLM API endpoints, user-invoked web/MCP tools, or explicit update checks.)
