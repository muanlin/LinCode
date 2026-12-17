<div align="center">

# LinCode

**零第三方运行时依赖的通用 TypeScript AI Agent 底座**

*微内核 + 强类型插件契约，一套底座驱动 CLI、TUI、Web 工作台、桌面端与领域 Agent*

[![CI](https://github.com/muanlin/LinCode/actions/workflows/ci.yml/badge.svg)](https://github.com/muanlin/LinCode/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/muanlin/LinCode?label=release)](https://github.com/muanlin/LinCode/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](package.json)

**简体中文** · [English](README.en.md)

</div>

---

LinCode 是一个面向本地工作区与下游应用的 **TypeScript 通用 AI Agent 底座（Agent Harness）**，坚持**零第三方运行时依赖**与**「牢固微内核 + 可插拔业务插件」**架构。微内核只负责依赖拓扑装配、作用域资源回收、事件派发与故障隔离；模型提供商、工具流水线、权限审批、沙箱隔离、会话存储、检索增强与交互界面均以插件形式按配置组合或替换。

你可以直接将其作为本地开发与办公 Agent 使用，也可以通过 `lincode/sdk`、`lincode/host` 等公共入口将其嵌入自己的垂直领域 Agent 产品中。

## 核心特性

- **微内核与插件隔离**：内置 49 个可按需装配的模块；插件间禁止互相导入实现，统一经 `lincode/sdk` 与类型化 `ServiceKey` 协作，支持作用域资源精确回收与事务性热重载。
- **多形态交互表面**：同一套运行时无缝切换全屏终端（TUI）、本地浏览器工作台（Web UI）、Windows 原生 WebView2 桌面端与无头脚本模式（`-p` / `--json`）。
- **面向底座的扩展能力**：提供 `lincode/sdk`、`lincode/host`、`lincode/workspace`、`lincode/documents` 与 `lincode/updater` 导出；业务插件不仅可注册工具与斜杠命令，还可向 Web 工作台注册自定义路由、扩展面板与独立设置页。
- **统一模型接入**：通过 `model-manager` 统一对接 DeepSeek、智谱 GLM、讯飞星辰、阿里云百炼、Anthropic Claude、OpenAI 兼容服务及离线 Mock，支持流式推理、多模态附件、模型探测与 `/models` 运行时热切换。
- **纵深安全治理**：`Plan`（只读规划）/ `Build`（受控读写）双模式、4 档权限策略、路径越界与敏感文件守卫、交互审批桥接、本地/容器沙箱与本地加密级凭证存储（`~/.lincode/credentials.json`）。
- **完整执行闭环**：内置文件管理、代码搜索、Shell、办公文档处理、MCP 客户端、子代理编排、混合检索、上下文压缩、任务计划、生命周期钩子与 JSONL 轨迹持久化。

## 架构一览

```text
+-------------------------------------------------------------------+
|  交互表面 (Surfaces)   TUI · Web UI · Windows Desktop · Headless   |
+-------------------------------------------------------------------+
|  可插拔业务插件层       Models · Tools · Policy · Storage · MCP     |
|  (仅通过 lincode/sdk 与 ServiceKey 通信，CI 强制零跨插件导入)        |
+-------------------------------------------------------------------+
|  微内核与运行时         PluginRuntime · PluginScope · EventBus · DAG |
+-------------------------------------------------------------------+
```

详细分层、依赖图与安全治理流水线见 [架构总览](docs/ARCHITECTURE.md)。

## 快速开始

环境要求：**Node.js >= 24.0.0**（Windows PowerShell 如受执行策略限制，可将 `npm` 替换为 `npm.cmd`）。

```bash
git clone https://github.com/muanlin/LinCode.git
cd LinCode
npm install
npm run dev:mock:tui
```

以上命令使用离线 Mock 模型启动全屏终端，**无需任何 API Key** 即可体验完整交互流程。

### 常用运行入口

| 场景 | 命令 | 说明 |
| --- | --- | --- |
| 离线 Mock 终端 | `npm run dev:mock:tui` | 零密钥体验全屏 TUI |
| 离线 Mock Web 工作台 | `npm run dev:mock:web` | 零密钥体验浏览器工作台 |
| 默认终端（真实模型） | `npm run dev:tui` | 加载 `configs/default-tui.json` |
| 本地 Web 工作台 | `npm run dev:web` | 加载 `configs/default-web.yaml`，打开终端输出的本地链接 |
| 完整能力终端 | `npm run dev:full` | 额外装配生命周期钩子与 MCP 示例 |
| 无头单轮执行 | `npm start -- -p "计算 12 * 34" --json` | 适合脚本与 CI 管道集成 |
| 环境与配置诊断 | `npm start -- --doctor` | 离线检查运行环境与安全边界（不输出密钥） |

### 接入大模型

以 DeepSeek 为例，设置环境变量后即可启动（其他厂商见 [.env.example](.env.example) 与 [配置手册](docs/CONFIGURATION.md)）：

```bash
# macOS / Linux
export DEEPSEEK_API_KEY="your_api_key"
npm run dev:tui

# Windows PowerShell
$env:DEEPSEEK_API_KEY="your_api_key"
npm.cmd run dev:tui
```

也可以直接启动后在 TUI 中输入 `/models`，或在 Web 工作台「提供商管理」中配置并保存凭证至 `~/.lincode/credentials.json`。

### 全局命令行安装

```bash
npm run build
npm link
lincode --version
```

全局命令 `lincode` / `lin` 默认加载 `configs/default-tui.json`；在任意工作区中可通过 `--config <path>` 指定配置，或放置 `.lincode/config.yaml` 做局部覆盖。

## 构建与打包

LinCode 支持从源码构建标准 npm 包、单文件原生可执行程序、Windows 桌面端与一键安装包：

| 目标产物 | 命令 | 平台 / 依赖说明 |
| --- | --- | --- |
| 编译 `dist/` 与类型声明 | `npm run build` | 全平台，Node.js >= 24 |
| 单文件 CLI 可执行程序（Node SEA） | `npm run build:exe` | 产出 `dist/lincode.exe` 等原生二进制 |
| Windows 桌面端（WebView2 原生宿主） | `npm run build:desktop` | Windows + .NET 8 SDK，产出 `dist-desktop/` |
| Windows 一键安装包（桌面端 + CLI） | `npm run build:installer` | Windows + .NET 8 SDK + Inno Setup 6 |
| 类型检查 / 测试 / 离线评测 | `npm run typecheck` · `npm test` · `npm run eval:agent` | 零联网、确定性验证 |

完整的本地开发、调试、打包参数与下游底座集成说明请参阅 [开发与构建指南](docs/DEVELOPMENT.md)。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [快速上手](docs/GETTING_STARTED.md) | 5 分钟体验、快捷键、模型接入与自检 |
| [开发与构建指南](docs/DEVELOPMENT.md) | 源码结构、构建打包、验证命令与下游底座嵌入 |
| [架构总览](docs/ARCHITECTURE.md) | 四层依赖边界、ServiceKey 依赖图与安全治理流水线 |
| [配置手册](docs/CONFIGURATION.md) | JSON / YAML 配置、环境变量、插件声明与 CLI 参数 |
| [插件开发指南](docs/PLUGIN_BUILDING_GUIDE.md) · [插件契约](docs/PLUGIN_CONTRACT.md) · [示例](examples/README.md) | 使用 `lincode/sdk` 编写、测试与发布外部插件 |
| [测试与评测指南](docs/TESTING.md) | 分层测试矩阵、架构边界守卫与离线基准评测 |
| [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) | 参与方式、PR 流程、代码规范与漏洞报告 |

## 参与贡献与反馈

LinCode 正在持续演进为更易扩展、更可靠的通用 AI Agent 底座，**非常欢迎任何形式的使用反馈、建议与代码贡献**：

- **提交 Issue**：发现 Bug、文档疏漏或有新契约/能力想法，欢迎通过 [GitHub Issues](https://github.com/muanlin/LinCode/issues/new/choose) 反馈。
- **编写与分享插件**：通过 `lincode/sdk` 构建自定义工具、模型适配器、Web 面板或垂直领域 Agent，欢迎在 Issue 中分享你的插件或案例。
- **提交 Pull Request**：阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [开发与构建指南](docs/DEVELOPMENT.md)，运行 `npm run typecheck` 和 `npm test` 后即可提交 PR。
- **安全漏洞披露**：如发现路径越界、沙箱逃逸或凭证泄露等安全问题，请勿公开提交 Issue，请参阅 [SECURITY.md](SECURITY.md) 私密上报。

如果 LinCode 对你的项目或研究有帮助，欢迎点亮 Star 或向社区朋友推荐。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。

## Code signing policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- **Team roles**:
  - **Committers & Authors**: `linmuan` ([@muanlin](https://github.com/muanlin)) — sole project maintainer.
  - **Reviewers**: `linmuan` ([@muanlin](https://github.com/muanlin)) — all pull requests from external contributors require maintainer review before merge.
  - **Approvers**: `linmuan` ([@muanlin](https://github.com/muanlin)) — every signed release requires manual signing approval by the maintainer.
- **Build & release integrity**: Official Windows binaries and installers are built reproducibly from this repository via GitHub Actions (`.github/workflows/release.yml`) and published with `SHA256SUMS.txt` on [GitHub Releases](https://github.com/muanlin/LinCode/releases).
- **Privacy policy**: This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. (All sessions, model configurations, and API credentials are stored locally under `~/.lincode/`; network requests are only made to user-configured LLM API endpoints, user-invoked web/MCP tools, or explicit update checks.)
