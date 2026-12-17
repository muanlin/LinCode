# 开发与构建指南 (Development & Build Guide)

本指南面向希望参与 **LinCode** 核心开发、从源码构建各类发行产物，或基于 LinCode 底座集成自有领域 Agent 的开发者。

---

## 1. 仓库结构速览

```text
LinCode/
├── bin/                   # 全局 CLI 入口（lincode / lin）
├── configs/               # 开箱即用配置预设（TUI / Web / Full / Mock）
├── desktop/               # Windows 原生 WebView2 桌面宿主（.NET 8 / C#）
├── docs/                  # 架构、配置、插件开发与 11 个模块文档
├── examples/              # 外部插件与 npm 插件示例
├── installer/             # Inno Setup 6 Windows 安装包脚本
├── scripts/               # 构建、SEA 打包、桌面端打包、评测与校验脚本
├── src/
│   ├── core/shared/       # 零业务依赖的内核工具（路径守卫、YAML 解析等）
│   ├── contracts/         # 公共类型与 ServiceKey 契约层
│   ├── runtime/           # PluginRuntime / PluginScope / EventBus / 依赖图
│   ├── plugins/           # 49 个内置可插拔业务插件（严禁跨插件互导）
│   ├── web/               # 本地 Web UI 控制面与原生 ESM 前端（零依赖）
│   ├── sdk.ts             # 面向插件的公共 SDK（lincode/sdk）
│   ├── host.ts            # 面向下游应用的宿主启动入口（lincode/host）
│   ├── workspace.ts       # 安全路径守卫导出（lincode/workspace）
│   ├── documents.ts       # 文档提取导出（lincode/documents）
│   └── updater/           # 框架模块同步与更新器（lincode/updater）
└── tests/                 # 单元、契约、集成与端到端测试（自动收集）
```

如需深入某个子模块，可查阅 [GEMINI.md](../GEMINI.md) 中的板块路由表与 [docs/ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 2. 本地开发与调试

### 2.1 环境要求

- **Node.js**：`>= 24.0.0`（仓库源码由 Node.js 原生 TypeScript 剥离直接运行，无需先编译即可开发调试）
- **包管理器**：`npm`（Windows PowerShell 如受执行策略限制，请使用 `npm.cmd`）

```bash
npm install
```

### 2.2 日常调试命令

| 用途 | 命令 | 说明 |
| --- | --- | --- |
| 离线 Mock TUI | `npm run dev:mock:tui` | 调试终端交互与工具流水线，免 API Key |
| 离线 Mock Web UI | `npm run dev:mock:web` | 调试浏览器工作台、REST/SSE 与插件面板 |
| 默认 TUI / Web | `npm run dev:tui` / `npm run dev:web` | 连接真实模型提供商 |
| 完整能力 TUI | `npm run dev:full` | 启用钩子与 MCP 客户端模板 |
| 无头单轮执行 | `npm start -- -p "计算 12 * 34" --json` | 快速验证单轮输出与 JSON 协议 |
| 离线环境自检 | `npm start -- --doctor` | 检查配置、工作区信任与安全边界 |

### 2.3 验证与测试命令

所有测试默认**离线、确定性、不修改真实目录**，与 [.github/workflows/ci.yml](../.github/workflows/ci.yml) 保持一致：

```bash
# 类型检查（严格模式，零 any）
npm run typecheck

# 全量测试（单元 / 契约 / 架构边界守卫 / 集成）
npm test

# 运行单个测试文件（示例）
node --test tests/contracts/architecture-boundaries.test.ts

# 离线 3 轮基准评测（5 项核心端到端任务）
npm run eval:agent

# 校验 npm 发布包内容与外部插件示例
npm run pack:check
npm run plugin:check -- examples/lincode-plugin-hello examples/07-sample-npm-plugin
```

---

## 3. 构建与打包方式

LinCode 提供四类构建产物，均通过 `scripts/` 下的独立脚本驱动：

### 3.1 标准 TypeScript 编译与 npm 包（跨平台）

```bash
npm run build
```

- 执行 `tsc -p tsconfig.build.json` 编译 `src/` 与 `bin/` 到 `dist/`；
- 复制 `src/web/public/` 静态资源到 `dist/src/web/public/`；
- 自动生成/刷新 `lincode-manifest.json`。

构建完成后可本地全局链接测试：

```bash
npm link
lincode --version
```

### 3.2 单文件 CLI 可执行程序（Node.js 24 Native SEA）

```bash
npm run build:exe
```

- 通过 `esbuild` 将 `bin/lincode.ts` 打包为单文件 CJS；
- 内嵌 `package.json`、`lincode-manifest.json`、`configs/*` 与 `src/web/public/*` 资产；
- 利用 Node.js 24 `--experimental-sea-config` 与 `postject` 注入生成单文件可执行程序（Windows 下产出 `dist/lincode.exe` 与 `dist/lincode-win-x64.exe`），并自动运行 `--version` 冒烟验证。

### 3.3 Windows 桌面端宿主（WebView2 + .NET 8）

前提：**Windows 平台 + .NET 8 SDK**。

```powershell
# 默认：自包含模式（内含 .NET 8 运行时，零外部依赖）
npm.cmd run build:desktop

# 开发期轻量模式（框架依赖，体积更小、编译更快）
npm.cmd run build:desktop -- --framework-dependent
```

- 输出到独立目录 `dist-desktop/LinCodeDesktop.exe`，不会覆盖 `dist/lincode.exe`；
- 构建完成后自动执行 `--smoke-test` 冒烟验证。

### 3.4 Windows 一键安装包（Inno Setup 6）

前提：**Windows 平台 + .NET 8 SDK + Inno Setup 6（`ISCC.exe`）**（可通过环境变量 `INNO_SETUP_ISCC` 指定路径）。

```powershell
# 完整构建（依次构建 CLI EXE -> 桌面端宿主 -> 安装包）
npm.cmd run build:installer

# 复用已有 dist/lincode.exe 与 dist-desktop/ 产物
npm.cmd run build:installer -- --skip-builds

# 仅构建桌面端或仅构建 CLI 安装包
npm.cmd run build:installer -- --desktop-only
npm.cmd run build:installer -- --cli-only
```

产物输出在 `dist-installer/`：
- `LinCode-Setup-<version>-x64.exe`（桌面端 + 内置 CLI）
- `LinCode-CLI-Setup-<version>-x64.exe`（独立 CLI 安装包）

---

## 4. 作为「通用 Agent 底座」嵌入下游项目

LinCode 在 [package.json](../package.json) 中提供了 5 个面向下游项目的稳定子路径导出，支持构建自定义的垂直领域 Agent 应用：

| 导出入口 | 典型用途 |
| --- | --- |
| `lincode/sdk` | 使用 `definePlugin()`、`ServiceKey`、`PLUGIN_API_VERSION`、`WebPanelSpec`、`WebSettingsSectionSpec` 等契约编写插件 |
| `lincode/host` | 使用 `startFromAppConfig`、`resolveBootstrapAppConfig`、`runBootstrap` 以宿主方式启动和装配 LinCode 运行时 |
| `lincode/workspace` | 复用 `isInsideRoot`、`isSensitivePath`、`resolveSafeExistingPath`、`resolveSafeWritePath` 路径安全守卫 |
| `lincode/documents` | 复用内置文档提取能力（如 `extractPdfTextFromBuffer`） |
| `lincode/updater` | 集成框架模块版本检查、订阅同步与回滚能力 |

业务插件在 `activate(ctx)` 中不仅可以通过 `ToolRegistryKey` / `CommandRegistryKey` 注册工具与命令，还可通过 `WebServerServiceKey`（如已装配 `web-ui`）向浏览器工作台动态注册：
- `registerRoute()`：自定义插件 HTTP 路由；
- `registerPanel()`：自定义工作台扩展面板；
- `registerSettingsSection()`：自定义 Web 设置弹窗独立配置页。

完整的插件编写与打包流程请参阅 [插件开发指南](PLUGIN_BUILDING_GUIDE.md) 与 [插件契约](PLUGIN_CONTRACT.md)。
