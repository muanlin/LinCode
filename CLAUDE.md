# LinCode 项目上下文

## 当前事实

- 项目目标：从零学习并实现「一切皆插件」的本地 Agent。
- 学习者已有 C 语言基础和 Agent 框架概念，正在学习 JavaScript / TypeScript。
- 当前阶段（v1.1.6）：已完成 P0–P12 与 P13-1、P13-2（含 `SandboxServiceKey` 插件化执行沙箱、提权与 `delete_path` 删除守卫、每会话独立 `.jsonl` 延迟建档及活跃会话确认删除、Append-only 会话分叉 `/fork`、执行轨迹视图 `/trajectory` 与全局 CLI `lincode` / `lin` 入口），下一步推进 P13-3–P15（多模型扩展、Cordis 时空可组合内核与多 Agent 协同），`npm run typecheck` 与 `npm test`（127 项）全量通过。
- 技术路线为教学设计，不能把规划中的功能描述成已实现。
- 本地目录 `E:\LinCode`；远程 `https://github.com/muanlin/LinCode.git`。

## 开始工作

遵守 [AGENTS.md](AGENTS.md)。读本文件时同时读取最近提交的完整信息；尚无提交则跳过。修改前检查工作树，不覆盖归属不明的修改。

先从下表选一份与任务最相关的主文档，再按依赖扩大范围。不要默认读取整个仓库或所有文档。

| 任务范围 | 首选主文档 | 必要时补充 |
| --- | --- | --- |
| 当前阶段、下一步、范围判断 | [进度](docs/PROGRESS.md) | [路线](docs/ROADMAP.md) |
| 环境与首次练习 | [入门](docs/GETTING_STARTED.md) | [知识地图](docs/LEARNING_GUIDE.md) |
| 模型、循环、会话、工具、上下文 | [架构](docs/ARCHITECTURE.md) | [验证](docs/TESTING.md) |
| 插件加载、依赖、事件、资源释放 | [插件契约](docs/PLUGIN_CONTRACT.md) | [架构](docs/ARCHITECTURE.md) |
| 新建、移植、修改插件（Build 模式） | [插件构建指引](docs/PLUGIN_BUILDING_GUIDE.md) | [插件契约](docs/PLUGIN_CONTRACT.md) |
| 测试设计、失败处理、权限 | [验证](docs/TESTING.md) | 对应能力的架构章节 |
| 阅读参考源码与外部资料 | [资料索引](docs/REFERENCES.md) | 当前阶段任务 |
| 文档和协作方式 | [贡献指南](CONTRIBUTING.md) | [路线](docs/ROADMAP.md) |

## 学习协作原则

每次聚焦一个可以验收的小任务。解释输入、输出、状态变化和失败路径；用 C 的熟悉概念辅助理解，但说明类比的边界。先让学习者能复述，再继续扩大抽象。

未明确要求时，不一次生成后续所有阶段的实现。不为了「一切皆插件」引入无消费者的接口、复杂包管理或大量占位文件。

项目状态以实际代码、用户验收记录和工作树为准。完成阶段后同步本文件与 `docs/PROGRESS.md`。
