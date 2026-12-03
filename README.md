# LinCode

从零构建一个「一切皆插件」的 Agent，同时记录从 C 语言基础走向 TypeScript、异步编程和 Agent 工程的学习过程。

本项目参考 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的插件化思路与 [OpenCode](https://github.com/anomalyco/opencode) 的 TUI / Plan-Build 双模式设计，独立设计和实现。

> 当前状态（v1.2.21）：已完成 P0–P30（含流式输出中途取消部分文本保留、`/init` 项目 `LINCODE.md` 引导与 `/mcp ping` 探活、`-c` / `--continue` 最近会话直达、JSONL Token 用量持久回溯、Web `transcript.js` / `modals.js` / `PromptDock` 模块拆层、TUI 与 Web 双向 `@file` 实时自动补全、自定义 `.lincode/commands/*.md` 斜杠命令与 `/commands` 弹窗/热重载、无头单轮执行 `--print` / `-p`、`--json`、`--session`、`--web`、`--doctor`、工作区 `LINCODE.md` / `AGENTS.md` 与 `@file` 上下文注入、长上下文自动压缩 `compaction-basic`、Web UI / TUI 1:1 视觉孪生对齐、声明式生命周期钩子 `hooks`、热重载状态保活、核心与扩展评测矩阵）、MCP（Stdio / Streamable HTTP & SSE、Tools / Resources / Prompts 与 `/mcp`）、RAG 混合检索（BM25 + 向量相似度 + RRF 融合）、TUI Markdown 流式渲染与 `PromptDock`、内联 API Key 弹窗配置、打包分发（`tsconfig.build.json` / `npm run build` / `plugin:check`）、跨平台 CI 与独立 npm 插件示例（`examples/lincode-plugin-hello`），可运行 `npm.cmd test`（306 项测试）、`npm.cmd run eval:agent`（5 任务 3 轮基线）、`npm.cmd run dev:tui`（TUI）、`npm.cmd run dev:web`（Web 工作台）或 `lincode -p "..." --json`（无头单轮模式）。

## 项目目标

构建一个本地运行、以命令行为入口的 Agent：接收任务，调用模型，按需执行工具，记录过程，输出结果。进一步让模型、工具、会话存储、策略、Agent 循环和交互入口都通过插件组合。

「一切皆插件」仍需要一个小型运行时负责装配、依赖和资源生命周期。业务能力放在插件里，运行时不依赖某家模型或某个工具。

第一版完整验收场景：在限定工作目录内，让 Agent 查找并阅读几份示例文本、回答问题并标注来源；用户批准后写入一份总结；重启后可以查看历史，并能通过配置切换模型或存储插件。

## 从这里开始

1. 阅读 [学习与开发路线](docs/ROADMAP.md)，了解阶段、预计投入和验收门槛。
2. 按 [入门与第一周任务](docs/GETTING_STARTED.md) 完成环境检查和第一个 JavaScript 练习。
3. 配合 [从 C 到 Agent 的知识地图](docs/LEARNING_GUIDE.md) 学习当前阶段需要的概念。
4. 到插件化阶段再精读 [架构设计](docs/ARCHITECTURE.md) 和 [插件契约](docs/PLUGIN_CONTRACT.md)。
5. 每完成一个阶段，更新 [进度与学习记录](docs/PROGRESS.md)，按 [验证方案](docs/TESTING.md) 留下验收证据。

不需要先学完机器学习、训练大模型或读完整个参考仓库。前期使用离线假模型完成流程练习，真实模型调用从 P2 开始。

## 技术路线

| 项目 | 当前计划 | 原因 |
| --- | --- | --- |
| 语言 | JavaScript 入门，TypeScript 主开发 | 学会运行时语义后再引入类型；方便阅读参考项目 |
| 运行环境 | Node.js 24 LTS，Windows / PowerShell 优先 | 当前机器已有 Node 24；文件、网络、进程 API 集中 |
| 工程组织 | 初期单包，npm 管理依赖 | 减少同时学习 monorepo 和构建系统的负担 |
| 交互方式 | CLI 优先，Web 后续可选 | 先验证 Agent 行为与插件边界 |
| 模型 | 脚本化 Mock + 首个 DeepSeek 适配器 | 核心验收不依赖网络和付费 API |
| 存储 | 内存起步，之后 JSONL | 先理解状态，再加入恢复与版本管理 |
| 插件系统 | 自写有限的教学运行时 | 亲手理解注册、依赖、释放；后续评估 Cordis |
| 测试 | 计划采用 Node 内置测试工具 | 前期减少框架数量；由用户执行验证 |

环境与资料核对日期：2026-10-25。Node 24 在核对时属于 LTS；依赖精确版本在对应阶段创建工程配置和锁文件时确定。[Node 官方发布状态](https://nodejs.org/en/about/previous-releases)

## 阶段概览

默认每周 8–10 小时，约 28 周、224–280 小时；这是学习预算，不是交付承诺。以验收通过为推进条件。

| 阶段 | 参考周次 | 交付目标 |
| --- | --- | --- |
| P0 | 1 | 环境、Git 基础和第一个小程序 |
| P1 | 2–4 | JS / TS / 异步 / 文件读写基础 |
| P2 | 5–6 | Mock 与真实 API 的命令行聊天 |
| P3 | 7–9 | 带工具调用和停止条件的最小 Agent |
| P4 | 10–13 | 插件运行时、依赖、作用域与清理 |
| P5 | 14–17 | Agent 各能力插件化和配置装配 |
| P6 | 18–20 | 事件记录、会话恢复、流式与上下文管理 |
| P7 | 21–23 | 受控文件写入、审批、故障恢复和评测 |
| P8 | 24–26 | 外部插件与 MCP 接入 |
| P9 | 27–28 | 集成演示、文档整理和发布准备 |

P3 是「最小 Agent」里程碑，P5 是「插件架构」里程碑，P7 才开始完整的受控写入场景。Web、向量检索、多 Agent、远程执行与热重载属于之后的选修方向。

## 当前仓库

```text
LinCode/
├── README.md
├── AGENTS.md                 # 协作约束
├── GEMINI.md                 # 项目背景与按需阅读入口
├── CONTRIBUTING.md           # 开发与学习协作方式
├── .gitignore
├── .gitattributes
├── .editorconfig
└── docs/
    ├── ROADMAP.md
    ├── GETTING_STARTED.md
    ├── LEARNING_GUIDE.md
    ├── ARCHITECTURE.md
    ├── PLUGIN_CONTRACT.md
    ├── PLUGIN_BUILDING_GUIDE.md  # Build 模式与插件构建/移植指引
    ├── TESTING.md
    ├── REFERENCES.md
    └── PROGRESS.md
```

## 快速运行（Node.js >= 24）

```powershell
# 1. 安装开发依赖（TypeScript 与 Node 类型定义）
npm.cmd install

# 2. 静态类型检查与全量测试（离线确定性运行）
npm.cmd run typecheck
npm.cmd test

# 3. 启动全屏交互终端 TUI（默认 Mock + Plan/Build 模式，支持 Tab 切换模式及 /models 热切换提供商/模型）
npm.cmd run dev:tui

# 4. 直接以 Build 模式启动 TUI（允许新建/修改本地插件与客户端）
npm.cmd start -- --config configs/build-tui.json

# 5. 通过显式插件配置启动基础 CLI（默认 Mock 只读模式）
npm.cmd start

# 6. 使用 JSONL 会话持久化配置启动
npm.cmd start -- --config configs/mock-jsonl.json

# 7. 使用讯飞星辰 spark-x2.6-4b TUI 配置启动（需先设置 $env:XFYUN_API_KEY）
npm.cmd start -- --config configs/xfyun-tui.json

# 8. 使用 Anthropic / DeepSeek / 智谱 GLM 官方适配器 TUI 配置启动（需先设置对应 API_KEY）
npm.cmd start -- --config configs/anthropic-tui.json
npm.cmd start -- --config configs/deepseek-tui.json
npm.cmd start -- --config configs/glm-tui.json

# 9. 全局链接后在任意目录直接输入 lincode 或 lin 启动（默认使用 configs/xfyun-tui.json）
npm.cmd link
lincode

# 10. 常用 CLI 快捷参数（支持无头单轮执行、Web 一键切换与离线自检）
lincode -p "总结 package.json 脚本" --config configs/mock-readonly.json --json
lincode --config configs/mock-tui.json --web --port 3847
lincode --doctor
lincode --session my-session-01
```

练习、源码、配置与测试目录分布在 `examples/`、`src/`、`configs/` 与 `tests/` 下。构建或移植插件请先阅读 [插件构建与移植指引](docs/PLUGIN_BUILDING_GUIDE.md)。

## 仓库与协作约定

- 远程仓库：[muanlin/LinCode](https://github.com/muanlin/LinCode)，本地远程名为 `origin`。
- 本地目录名 `LinCode` 与远程项目名 `LinCode` 不同，不影响 Git 关联。
- 当前本地分支为 `master`（已演进至 `v1.2.20`）；代理不执行暂存、提交、推送，仅在用户明确要求「生成提交信息」或明确授权时执行。
- 代理主动执行 `npm.cmd run typecheck`、`npm.cmd test` 等本地检查；真实 API 密钥联调与人工交互验收由用户确认。
- API 密钥、真实会话、运行日志和本地配置不进入 Git；测试使用合成数据。

## 参考与许可

参考项目的插件设计和阅读顺序见 [资料索引](docs/REFERENCES.md)。本次没有复制上游源码。

本项目采用 [MIT License](LICENSE) 开源许可；参考项目的 MIT 许可证与本仓库独立维护的许可文件各自生效。
