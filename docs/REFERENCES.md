# 官方资料与参考项目阅读路线

核对日期：2026-11-29。链接优先指向官方文档或项目自身资料。只阅读当前阶段需要的章节，不把资料数量当成进度。

## 1. 参考项目基线

- **DeepSeek Harness**：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（固定参考提交：`22ddee3792402c3e70ec5f86a63c3e3e895a2f60`，[架构文档](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/docs/architecture.md)）及其支撑论文 [arXiv:2608.25512 — A Programming Paradigm for Spatiotemporal Composability](https://arxiv.org/abs/2608.25512)。LinCode 的插件微内核（可逆副作用 `PluginScope`/`ctx.effect`、响应式协效应 `requires`/`ctx.inject`、子树 `ctx.plugin` 与事务性热重载 `reload`）以及 `src/runtime/dsh-compat.ts` 兼容层均对齐其 Cordis 时空可组合模型。
- **OpenCode**：[anomalyco/opencode](https://github.com/anomalyco/opencode)。LinCode 的全屏交互终端 `cli-tui`（Alternate Screen Buffer、命令弹窗、居中模态框）与 `Agent / Build` 双模式切换设计参考其交互与模式隔离模型。
- 插件构建、移植与契约规范见 [插件构建与移植指引](PLUGIN_BUILDING_GUIDE.md)。

上游文档说明：插件通过 Context 提供服务与事件，注册资源随生命周期撤销；模型、工具、会话与 Agent 循环均可通过插件组成。LinCode 借鉴这些边界，先实现更小的教学系统，不复制完整产品结构。[架构来源](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/docs/architecture.md)

上游 README 将项目标为开发者预览。阅读源码时记录提交号；未来目录或 API 变化时，以所选提交和实际源码为准。[README](https://github.com/deepseek-ai/deepseek-harness/blob/master/README.md)

## 2. 与阶段对应的学习资源

| 阶段 | 资料 | 阅读重点 | 看完之后做什么 |
| --- | --- | --- | --- |
| P0 | [Pro Git 中文](https://git-scm.com/book/zh/v2) | 起步、基础、远程仓库 | 解释工作树、提交和 origin |
| P1 | [MDN JavaScript 指南](https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Guide) | 类型、函数、对象、模块、Promise | 完成任务清单与异步练习 |
| P1 | [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/intro.html) | 基础、常用类型、收窄、函数、泛型 | 给练习加类型和输入校验 |
| P1 | [TypeScript 常用类型](https://www.typescriptlang.org/docs/handbook/2/everyday-types.html) | 对象、接口、联合、断言局限 | 解释类型与运行时的区别 |
| P1+ | [Node 24 文档](https://nodejs.org/docs/latest-v24.x/api/) | `fs`、`path`、`process`、取消信号 | 只查当前使用 API |
| P1+ | [Node 24 测试工具](https://nodejs.org/docs/latest-v24.x/api/test.html) | 测试、断言、异步测试、Mock | 编写可重现失败用例 |
| P2 | [Node 官方版本状态](https://nodejs.org/en/about/previous-releases) | 支持周期与 LTS | 核对工程基线而非追逐新版本 |
| P2–P3 | [DeepSeek Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/) | 工具 schema、调用结果回填 | 手写一条工具调用消息链 |
| P4–P5 | [Cordis Primer](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-primer.md) | Context、服务依赖、可撤销资源 | 比较自己的 Scope 与注入机制 |
| P5 | [上游架构](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/docs/architecture.md) | 能力划分、事件、turn 流程 | 检查自己是否写死了具体实现 |
| P5–P6 | [Agent 循环入口](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/agent-loop/src/index.ts) | 创建、取消、资源所有权与有序清理 | 追一条失败清理路径 |
| P8 | [MCP 官方入门](https://modelcontextprotocol.io/docs/getting-started/intro) | 客户端、服务器与外部工具连接 | 设计一个 MCP→Tool 契约适配器 |

TypeScript 官方手册建议先具备 JavaScript 基础，因此本路线先学 JS 再进入 TS。Node 文档采用 v24 版本入口，避免把其他大版本的新功能直接当作本机已有能力。

## 3. 怎样读 DeepSeek Harness

第一轮只看 README，确认它解决什么问题，不照着完整部署步骤搭建整个产品。

P4 后依次读 Cordis 入门、架构文档，再针对一个能力读实现。建议第一次源码问题选「插件退出时怎样停止在途 Agent」，从 Agent 循环入口找创建、取消与释放代码，画出所有权关系。

之后每次只追一个问题：

1. 模型契约在哪，具体提供者如何接入？
2. 工具 schema 如何进入模型请求，执行如何经过策略？
3. 会话事件怎样变成下一次模型请求的历史？
4. 一个插件部分初始化失败时，已经注册的资源怎样撤销？

需要更深入时，从已读架构文档的链接进入对应子系统和直接调用方。不自动阅读全部 `packages/` 或 `vendor/`。

## 4. 借鉴与简化

| 参考思路 | LinCode 首轮做法 | 暂缓内容 |
| --- | --- | --- |
| 能力通过服务契约解耦 | 一个接口配至少两种可替换实现实验 | 大规模包拆分 |
| 插件依赖驱动装配 | 启动前拓扑检查，错误即停止 | 动态服务恢复与复杂隔离域 |
| 注册与生命周期绑定 | Scope 自动登记 disposer | 热重载与状态迁移 |
| 会话记录支撑历史 | 内存后 JSONL 与纯投影 | 完整存储迁移体系 |
| 运行入口由组合决定 | JSON 显式插件清单 | 多层 bundle/profile patch 体系 |

这些是本项目的教学选择，不是上游缺陷或兼容性承诺。

## 5. 使用资料的边界

不复制上游大段实现来替代练习。确需复用代码时，先确认来源、版本、许可与需要保留的声明，再记录引用。技术方案发生变化时优先更新本项目设计依据，不盲目跟随上游所有新增功能。
