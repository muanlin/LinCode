# LinCode 项目上下文

从零学习并实现「一切皆插件」的本地 TypeScript Agent（Node.js >= 24）。教学路线项目，不得把规划中的功能描述成已实现；当前实现以实际代码、工作树与 [docs/PROGRESS.md](docs/PROGRESS.md) 为准。

## 非标准命令与项目约束

- **命令与入口差异**：Windows PowerShell 下使用 `npm.cmd run typecheck`、`npm.cmd test`、`npm.cmd run dev:tui`。全局入口 `bin/lincode.ts`（`lincode` / `lin`）默认加载 `configs/xfyun-tui.json`，而 `npm.cmd start`（`src/bootstrap.ts`）默认加载 `configs/mock-readonly.json`。
- **版本号单一来源**：[src/version.ts](src/version.ts) 运行时直接读取 [package.json](package.json) 的 `version`，更新版本时只同步受本次改动影响的文档。
- **插件隔离边界**：业务协作仅通过 [src/contracts/services.ts](src/contracts/services.ts) 的 `ServiceKey` 与 [src/sdk.ts](src/sdk.ts) 完成，禁止插件之间互相导入实现；不为了抽象引入无消费者的接口或大量占位文件。
- **学习与改动风格**：遵循周围 TypeScript 代码的既有命名、严格类型习惯与注释密度（边界输入用 `unknown` 运行时校验，注释说明原因与资源所有权）；每次聚焦一个可验收小任务，按需使用 `.agents/skills/` 中的对应 Skill。

## 按需阅读路由

先按当前任务范围选一份主文档阅读，再按依赖扩大范围：

| 任务范围 | 首选主文档 | 必要时补充 |
| --- | --- | --- |
| 当前阶段、下一步、范围判断 | [进度](docs/PROGRESS.md) | [路线](docs/ROADMAP.md) |
| 环境与首次练习 | [入门](docs/GETTING_STARTED.md) | [知识地图](docs/LEARNING_GUIDE.md) |
| 模型、循环、会话、工具、上下文 | [架构](docs/ARCHITECTURE.md) | [验证](docs/TESTING.md) |
| 插件加载、依赖、事件、资源释放 | [插件契约](docs/PLUGIN_CONTRACT.md) | [架构](docs/ARCHITECTURE.md) |
| 新建、移植、修改插件 | [插件构建指引](docs/PLUGIN_BUILDING_GUIDE.md) | [插件契约](docs/PLUGIN_CONTRACT.md) |
| 测试设计、失败处理、权限 | [验证](docs/TESTING.md) | 对应能力的架构章节 |
| 参考源码与外部资料 | [资料索引](docs/REFERENCES.md) | 当前阶段任务 |
| 文档与协作约定 | [贡献指南](CONTRIBUTING.md) | [路线](docs/ROADMAP.md) |
