# LinCode

[![CI](https://github.com/muanlin/LinCode/actions/workflows/ci.yml/badge.svg)](https://github.com/muanlin/LinCode/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](package.json)

**「牢固的基础框架 + 可插拔的业务插件」** —— 基于 Node.js >= 24 与严格 TypeScript 的零运行时依赖本地 AI Agent 框架。

> 当前版本：`v1.4.2`（由 [package.json](package.json) 单一维护，[src/version.ts](src/version.ts) 运行时读取）。  
> LinCode 核心仅维护高内聚、低耦合、强容错的微内核与契约层；模型、工具、权限策略、审批交互、会话存储、沙箱、MCP、子代理、RAG、TUI 与 Web 控制面全部以**可替换插件**形态按配置装配。

---

## 核心特性

- **微内核与防御边界（Core / Harness）**：
  - 静态依赖图拓扑排序、循环依赖与单值服务冲突拦截；
  - `PluginScope` LIFO 逆序资源回收、`ctx.effect` / `ctx.inject` 局部响应式作用域、`ctx.plugin` 作用域绑定子树；
  - 事务性热重载（`reload()` 状态快照保活与失败自动回滚）、生命周期超时保护、`opQueue` 重入死锁拦截、`runtime:*` 事件命名空间隔离；
  - 自动化架构边界守卫测试（`tests/contracts/architecture-boundaries.test.ts`）强制零 `any`、零跨插件直接耦合与严格单向分层。
- **开箱即用的 48 个内置插件**：
  - **模型与多模态层**：DeepSeek / 讯飞星辰 / 智谱 GLM / Anthropic Claude / 通用 OpenAI 兼容 / Mock，内置各厂商官方上下文窗口规格（1M / 256K / 200K / 128K / 小模型自适应），支持 SSE 流式输出、`/models` 热切换以及**图像与文件附件（PDF / Office `.docx`/`.xlsx`/`.pptx` 自动解包 / 文本 / 工程数据）多模态输入**；
  - **工具、文档引擎与安全**：文件读写编辑删除（含原子写盘、覆写前滚动备份与残缺/截断文件拦截抢救）、代码检索（`glob`/`grep`）、受控 Shell、本地/Docker/远程沙箱、MCP（stdio & Streamable HTTP/SSE）、原生外部进程桥接、**官方办公文档读写与导出插件（`tool-document`）**、结构化富产物（`ToolArtifact`）与工具视觉自检闭环、默认 Build 模式的 Plan/Build 双模式策略与 4 档权限审批；
  - **上下文、循环韧性与持久化**：内存 / JSONL 会话存储、会话分叉（`/fork`）、**随当前模型上下文窗口动态调整阈值的长上下文压缩（`/compact`）**、上下文溢出自动压缩重试、只读工具自动并发、Doom-Loop 重复调用纠偏、项目记忆（`LINCODE.md` / `@file`）、任务计划与 Diff 追踪、执行轨迹（`/trajectory`）；
  - **自动检查更新与子集同步（`updater` 插件）**：启动自动从 GitHub Releases/Tags 探测并更新（同主版本自动更新与重启防护，跨主版本/脏工作树安全保护）；支持其他基于 LinCode 的衍生项目仅按订阅模块差量更新所含框架子集（`.lincode/framework-lock.json`），带冲突 `.lincode-upstream` 侧车保护与一键回滚；
  - **多代理与检索**：内置/外部 CLI 子代理编排与共享预算隔离、混合检索 RAG（BM25 + Vector）、声明式生命周期钩子（`PreToolUse`/`PostToolUse`/`TurnEnd`）；
  - **多端控制面**：全屏交互式 TUI（`cli-tui`，支持 `@file` 与 `/attach <路径|paste>`）、基础 CLI（`cli`）、无头单轮执行（`--print` / `-i` / `-f` / `--json`）以及本地 Web 工作台（`web-ui`）。
- **低门槛插件扩展**：
  - 通过 `lincode/sdk` 的 `definePlugin()` 与类型化 `ServiceKey` 编写原生插件（同时保留 DeepSeek Harness / Cordis 风格次级兼容层）；
  - 支持工作区 `.lincode/plugins/` 自动发现、显式 `modulePath`、独立 npm 插件包（`packageName` + `npm run plugin:check` 发布校验）以及运行时热挂载。

---

## 5 分钟快速上手

> 环境要求：**Node.js >= 24.0.0**（无需全局打包工具，零第三方运行时依赖）。Windows PowerShell 下如遇到策略限制可将 `npm` 替换为 `npm.cmd`。

### 方式一：本地开发 / 离线快速体验（无需 API Key）

```bash
# 1. 克隆并安装开发依赖（仅 TypeScript 与 @types/node）
git clone https://github.com/muanlin/LinCode.git
cd LinCode
npm install

# 2. 启动全屏交互终端 TUI（Mock 模型）
npm run dev:tui

# 3. 启动本地 Web UI 工作台（Mock 模型，默认监听 127.0.0.1:3847）
npm run dev:web
# 启动后复制终端输出的带 #token=... 链接到浏览器打开即可

# 4. 启动基础行式 CLI（默认只读 Mock 配置）
npm start

# 5. 无头单轮执行（支持 -i 附带图片、-f 附带文档/代码、--json 输出）
node src/bootstrap.ts --config configs/mock-readonly.json -p "计算 12 * 34" --json

# 6. 运行环境与 API Key 自检（绝不输出明文密钥）
node src/bootstrap.ts --doctor
```

### 方式二：安装全局命令 `lincode` / `lin` 并接入真实模型

```bash
# 编译并注册全局命令 lincode / lin
npm run build
npm link

# 配置模型密钥（以 DeepSeek 为例，更多模型见 .env.example）
# macOS / Linux:   export DEEPSEEK_API_KEY="sk-..."
# Windows PowerShell:
$env:DEEPSEEK_API_KEY="sk-..."

# 在任意工作区目录启动全屏 CLI / TUI
lincode --config configs/deepseek-tui.json

# 在任意工作区目录启动 Web UI 浏览器工作台（自动停用 TUI，支持 --port 指定端口）
lincode --config configs/deepseek-tui.json --web --port 3847
# 或直接加载 Web 预设：
lincode --config configs/deepseek-web.yaml
```

> **入口默认配置差异提示**：
> - `npm start`（`node src/bootstrap.ts`）默认加载 `configs/mock-readonly.json`（免 Key 离线只读基础 CLI）；
> - 全局 CLI 命令 `lincode` / `lin`（`bin/lincode.ts` → `dist/bin/lincode.js`）默认加载 `configs/xfyun-tui.json`（需配置 `XFYUN_API_KEY`，或通过 `--config configs/deepseek-tui.json` / `configs/anthropic-tui.json` / `configs/glm-tui.json` 切换，附加 `--web` 即可一键切换为 Web UI 模式）。

---

## 仓库目录结构

```text
LinCode/
├── bin/                   # 全局 CLI 入口 (lincode / lin)
├── configs/               # 开箱即用的 JSON / YAML 装配配置与市场清单示例
├── docs/                  # 框架架构、插件契约、开发指南、配置手册与模块索引
│   └── modules/           # 11 个核心板块的按需开发索引
├── examples/              # 单文件插件、独立 npm 插件包、Mock MCP / 外部子代理示例
├── scripts/               # 构建 (build.mjs)、插件包校验 (verify-plugin-pkg.mjs) 与离线评测
├── src/
│   ├── core/shared/       # 零依赖公共基础工具（路径守卫、YAML 解析、ZIP/OOXML 引擎、包根定位、npm 包名校验）
│   ├── contracts/         # 纯契约层（plugin / model / tool / errors / events / services/*）
│   ├── runtime/           # 微内核运行时（PluginRuntime / Scope / EventBus / DependencyGraph / 发现与加载）
│   ├── sdk.ts             # 面向第三方插件的唯一公共 SDK 出口 (lincode/sdk)
│   ├── catalog.ts         # 48 个内置插件组合目录
│   ├── bootstrap.ts       # 配置合并、CLI 解析、启动更新与运行时装配根
│   ├── config/            # AppConfig、工作区安全合并 (.lincode/config.*)、CLI 参数解析
│   ├── plugins/           # 全部 48 个内置业务插件（严格零跨插件直接导入）
│   └── model/tools/storage/context/subagent/rag/ui/web/cli/diagnostics/updater/eval/
└── tests/                 # 契约测试、架构边界守卫、单元测试与端到端集成测试
```

---

## 常用研发命令

```bash
npm run typecheck          # 严格 TypeScript 类型检查 (tsc --noEmit)
npm run build              # 编译生成 dist/ 产物与声明文件 (.d.ts)
npm test                   # 运行全量契约、架构边界、单元与集成测试
npm run plugin:check -- examples/lincode-plugin-hello   # 校验独立 npm 插件包发布契约
npm run eval:agent         # 运行确定性 Agent 端到端评测基线
```

---

## 文档导航

| 文档 | 适用对象与内容 |
| :--- | :--- |
| [快速上手指南](docs/GETTING_STARTED.md) | 首次运行 TUI / Web / Headless、配置模型密钥与诊断排错 |
| [架构总览](docs/ARCHITECTURE.md) | 四层依赖边界、ServiceKey 分层图、工具流水线、Turn 数据流与热重载机制 |
| [插件开发指南](docs/PLUGIN_BUILDING_GUIDE.md) | **推荐**：5 分钟手写第一个原生插件、自定义 ServiceKey、事件目录、单测配方与 npm 发布 |
| [插件核心契约](docs/PLUGIN_CONTRACT.md) | `PluginDefinition` / `PluginContext` / `PluginScope` / 错误码 / 权限档位与防故障保证 |
| [配置与环境变量手册](docs/CONFIGURATION.md) | `AppConfig` 全量 Schema、48 个内置插件速查、`.lincode/` 安全合并规则与 CLI 参数 |
| [测试与验收规范](docs/TESTING.md) | 契约测试、架构守卫、端到端评测基线与 CI 流程 |
| [贡献指南](CONTRIBUTING.md) | 开发工作流、分支提交规范与代码边界要求 |
| [示例索引](examples/README.md) | 单文件外部插件、独立 npm 插件包、Mock MCP 与外部子代理示例 |
