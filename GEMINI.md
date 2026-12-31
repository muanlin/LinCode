# LinCode 项目上下文

「牢固的基础框架 + 可插拔的业务插件」本地 TypeScript AI Agent 框架（Node.js >= 24）。所有功能判断均以实际代码、工作树与自动化契约测试为准。

## 非标准命令与项目约束

- **阶段与发布**：WIP 用于仍有较大开发改动；维护者确认功能定型后进入 Beta，只做测试与必要修复。两阶段按正式基线独立递增编号，退回阶段延续原编号，不改写历史。正式提交、合并、CI、标签、Release 与开发线回同步必须遵守 [CONTRIBUTING.md](CONTRIBUTING.md) 的发布检查清单，未获发布授权不得触发发布。
- **开发迭代与提交**：一轮集中解决当前确认的已知问题（允许多项及必要关联改动），禁止叠加无关新功能或无实证优化；完成后按 [CONTRIBUTING.md](CONTRIBUTING.md) 验证，必需检查通过后自动生成并执行一次本地 WIP/Beta 提交，交由维护者实测，新增问题在下一轮处理。不自动推送、改写历史或正式发布；只要求提交信息时不执行 Git 操作。

- **命令与入口差异**：Windows PowerShell 下使用 `npm.cmd run typecheck`、`npm.cmd test`、`npm.cmd run dev:tui`（`configs/default-tui.json`）与 `npm.cmd run dev:web`（`configs/default-web.yaml`）。全局入口 `bin/lincode.ts`（`lincode` / `lin`）默认加载 `configs/default-tui.json`，而 `npm.cmd start`（`src/bootstrap.ts`）默认加载 `configs/mock-readonly.json`；离线 Mock 入口为 `npm.cmd run dev:mock:tui` / `dev:mock:web`。
- **版本号单一来源**：[src/version.ts](src/version.ts) 运行时直接读取 [package.json](package.json) 的 `version`，更新版本时只同步受本次改动影响的文档。
- **插件隔离边界**：业务协作仅通过 [src/contracts/services.ts](src/contracts/services.ts) 的 `ServiceKey` 与 [src/sdk.ts](src/sdk.ts) 完成，禁止插件之间互相导入实现，并由 [tests/contracts/architecture-boundaries.test.ts](tests/contracts/architecture-boundaries.test.ts) 自动化强制守卫。
- **改动与代码风格**：遵循周围 TypeScript 代码的既有命名、严格类型习惯与注释密度（边界输入用 `unknown` 运行时校验，注释说明原因与资源所有权）；每次聚焦一个可验收小任务，按需使用 `.agents/skills/` 中的对应 Skill。

## 按需阅读路由（板块隔离，避免通读全仓）

下表用于定位模块的文档、源码和测试。已有上下文足够时可直接核对实现，跨模块时按实际依赖补充阅读。

| 开发板块 | 适用任务范围 | 参考文档 | 核心源码入口 |
| :--- | :--- | :--- | :--- |
| **微内核与运行时** | 生命周期、依赖图、热重载、`sdk`、`catalog`、`bootstrap` | [01-runtime.md](docs/modules/01-runtime.md) | `src/core/*`, `src/runtime/*`, `src/contracts/*`, `src/sdk.ts`, `src/catalog.ts`, `src/bootstrap.ts` |
| **配置解析与装配** | JSON / YAML 解析、配置校验、`configs/` | [02-config.md](docs/modules/02-config.md) | `src/config/*`, `src/core/yaml-parser.ts`, `configs/*` |
| **插件管理与热挂载** | 插件发现、npm 加载、`/plugins`、`/update` 更新插件与系统维护 | [03-plugin-management.md](docs/modules/03-plugin-management.md) | `src/runtime/{plugin-discovery,package-loader}.ts`, `src/updater/*`, `src/maintenance/*`, `src/plugins/{plugin-manager,updater}.ts` |
| **模型接入与切换** | 统一模型管理器、模型探测、SSE 流式、`/models` 热切换 | [04-models.md](docs/modules/04-models.md) | `src/model/*`, `src/contracts/model.ts`, `src/plugins/model-manager/` |
| **循环、上下文与轨迹** | Agent 循环、历史裁剪、`update_plan`、`/trajectory` | [05-agent-loop-and-context.md](docs/modules/05-agent-loop-and-context.md) | `src/context/*`, `src/storage/trajectory-recorder.ts`, `src/plugins/{agent-loop,context-basic,compaction-basic,task-plan,trajectory}.ts` |
| **工具、沙箱与 MCP** | 工具执行流水线、文件/Shell/搜索工具、沙箱、MCP | [06-tools-and-sandbox.md](docs/modules/06-tools-and-sandbox.md) | `src/tools/*`, `src/contracts/tool.ts`, `src/plugins/{tools,tool-*,sandbox-*,mcp-client}.ts` |
| **权限策略与审批** | `Plan`/`Build` 模式、4 档权限、交互审批端口 | [07-policy-and-approval.md](docs/modules/07-policy-and-approval.md) | `src/plugins/{mode-manager,policy-*,approval-*}.ts`, `src/tools/approval-hash.ts` |
| **会话管理与存储** | 内存/JSONL 存储、多会话管理、会话分叉 | [08-session-and-storage.md](docs/modules/08-session-and-storage.md) | `src/storage/{jsonl-store,fork-helper}.ts`, `src/plugins/{session-memory,storage-jsonl,session-manager*}.ts` |
| **TUI、CLI 与命令** | 全屏 TUI、基础 CLI、命令管理器、弹窗服务 | [09-tui-cli-and-commands.md](docs/modules/09-tui-cli-and-commands.md) | `src/ui/*`, `src/plugins/{cli,cli-tui/*,commands,dialog-selector}.ts` |
| **子代理与外部适配** | 子代理编排、预算隔离、外部 CLI 适配器 | [10-subagents.md](docs/modules/10-subagents.md) | `src/subagent/*`, `src/plugins/{subagent,subagent-external}.ts` |
| **Web UI 与控制面** | 浏览器工作台、HTTP REST / SSE、令牌与来源防护、Web 审批桥接 | [11-web-ui.md](docs/modules/11-web-ui.md) | `src/web/*`, `src/web/public/*`, `src/plugins/web-ui.ts` |

### 全局与阶段辅助文档（仅在对应场景按需读取）

| 场景 | 文档 | 说明 |
| :--- | :--- | :--- |
| 了解全局架构与 Turn 流程 | [架构索引](docs/ARCHITECTURE.md) | 顶层设计边界与模块关系总览 |
| 新建或移植外部插件 | [插件开发指南](docs/PLUGIN_BUILDING_GUIDE.md) | 配合 [插件契约](docs/PLUGIN_CONTRACT.md) 与 [配置手册](docs/CONFIGURATION.md) 使用 |
| 测试规范 / 参考资料 / 贡献 | [验证](docs/TESTING.md) / [资料](docs/REFERENCES.md) / [贡献](CONTRIBUTING.md) | 按需查阅 |
