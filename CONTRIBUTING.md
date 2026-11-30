# 开发、多 Agent 协作与贡献约定

本文件汇总 LinCode 的开发节奏、验证分工、架构红线与多 Agent 协作规则（与 [AGENTS.md](AGENTS.md)、[GEMINI.md](GEMINI.md) 保持一致），供人类开发者与各类编码 Agent 共同遵守。

## 1. 一次任务的节奏

1. 先运行 `git status --short` 检查当前工作树，不覆盖归属不明或无关的未提交修改。
2. 从 [进度表](docs/PROGRESS.md) 与 [开发路线](docs/ROADMAP.md) 确认当前阶段与目标任务，按 [GEMINI.md](GEMINI.md) 的路由先读主文档，再检索相关符号、契约与调用方。
3. 先完成一个可验证的纵向闭环，再按需抽象复用；不为了抽象引入无消费者的接口或占位文件。
4. 代理修改代码后，**必须主动执行本地类型检查（`npm.cmd run typecheck`）与测试套件（`npm.cmd test`）并自行修复全部报错**，再向用户交付结果。
5. 仅真实 API 密钥联调、人工 TUI 交互演示或硬件/平台验收交由用户确认。

## 2. 验证与实事求是原则

- **代理主动验证**：每次代码或配置修改完成后，代理必须在 PowerShell 下运行 `npm.cmd run typecheck` 与 `npm.cmd test` 验证通过；未执行的检查不得描述为已通过，也不得把规划中的功能写成已实现。
- **事实依据**：报告中提及的文件路径、符号名、实现行为与测试结果，必须来自本次会话实际读取或工具输出。
- **确定性测试**：单测/契约/集成测试默认不联网、不付费、不修改工程真实数据；涉及磁盘写入的测试使用 `os.tmpdir()` 下的 `mkdtemp` 临时目录并在 `finally` 中清理。

## 3. 代码、契约与插件规范

- **严格 TypeScript**：遵守 `tsconfig.json` 的 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`verbatimModuleSyntax`；边界输入（JSON/YAML/tool args/外部配置）使用 `unknown` 并做运行时校验，禁用类型断言掩盖缺字段。
- **插件隔离边界**：业务协作仅通过 [src/contracts/services.ts](src/contracts/services.ts) 的 `ServiceKey` 与 [src/sdk.ts](src/sdk.ts) 完成，禁止插件之间互相导入内部实现。
- **时空可组合生命周期**：所有工具、命令、事件监听、定时器与子进程在取得时立即通过 `ctx.onDispose`、`ctx.effect`、`ctx.inject` 或 `ctx.plugin` 纳入 `PluginScope`，保证卸载、休眠与事务性热重载（`reload`）时精确回收。
- **安全边界**：文件与路径操作必须经过 [src/tools/path-guard.ts](src/tools/path-guard.ts)，命令执行受 `PolicyServiceKey` 与沙箱管控，严禁绕过策略向模型暴露无边界写入或命令能力。
- **零运行依赖优先**：优先使用 Node.js >= 24 内置能力，避免引入重型第三方运行时依赖。

## 4. 文档同步与版本管理

- **版本号单一来源**：[src/version.ts](src/version.ts) 运行时直接读取 [package.json](package.json) 的 `version`；升级版本时同步更新 `package.json`、[README.md](README.md) 与 [docs/PROGRESS.md](docs/PROGRESS.md)。
- **按需同步文档**：每次功能或契约变更同步更新受影响的架构、契约、指引与进度文档，记录实际已验证结果与已知限制。

## 5. Git 与提交规范

- **提交边界**：未经用户明确授权，绝不执行 `git add`、`git commit`、`git push` 等提交或推送操作。
- **提交信息格式**：当用户要求生成提交信息时，依据 `git status --short`、`git diff` 与最近提交基线生成版本化提交信息：
  - 第 1 行为语义化版本号（如 `1.1.9`），第 2 行留空，第 3 行起按 `1.`、`2.` 编号简述改动。
  - 每条说明对应文件、修改内容、实现机制与改动原因；不单列常规编译/测试通过流水账，不引用外部参考项目名称。

## 6. 学习与协作提问建议

- 阶段复盘需能回答：数据由谁拥有、生命周期由谁创建与释放、失败路径如何触发并回滚。
- 向助手排查问题时提供：复现命令、相关文件、完整报错与预期/实际结果；注意脱敏，勿粘贴真实 API 密钥或私密会话。

公开发布前需确认本项目开源许可证、插件兼容策略与支持范围。
