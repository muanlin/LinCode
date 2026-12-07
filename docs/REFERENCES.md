# 技术参考资料与协议基线

本文件汇总 LinCode 架构设计、运行时基线与外部协议接入所依赖的官方规范和参考资料。

## 1. 架构与生态参考

- **DeepSeek Harness**：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（参考提交：`22ddee3792402c3e70ec5f86a63c3e3e895a2f60`，[架构文档](https://github.com/deepseek-ai/deepseek-harness/blob/22ddee3792402c3e70ec5f86a63c3e3e895a2f60/docs/architecture.md)）。LinCode 的插件微内核（`PluginScope` 逆序回收、`ctx.effect`、`ctx.inject`、`ctx.plugin` 与事务性热重载 `reload`）以及 `src/runtime/dsh-compat.ts` 次级兼容层参考了其插件化时空可组合模型。
- **OpenCode**：[anomalyco/opencode](https://github.com/anomalyco/opencode)。LinCode 的全屏交互终端 `cli-tui`（Alternate Screen Buffer、命令弹窗、居中模态框）与 `Plan / Build` 双模式切换参考了其终端交互与模式隔离理念。

## 2. 运行时与协议官方文档

| 领域 | 官方文档 | 说明 |
| :--- | :--- | :--- |
| Node.js 运行时 | [Node.js v24 API](https://nodejs.org/docs/latest-v24.x/api/) | 原生 TypeScript 执行、`node:test`、`AsyncLocalStorage`、`AbortSignal` |
| TypeScript | [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/intro.html) | 严格模式、`exactOptionalPropertyTypes`、`verbatimModuleSyntax` |
| MCP 协议 | [Model Context Protocol](https://modelcontextprotocol.io/docs/getting-started/intro) | stdio 与 Streamable HTTP/SSE 传输、工具/资源/提示词规范 |
| 模型工具调用 | [DeepSeek Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/) | OpenAI 兼容函数调用与消息回填协议 |

## 3. 设计取舍对照

| 关注点 | LinCode 当前架构实现 | 说明 |
| :--- | :--- | :--- |
| 能力解耦 | `src/contracts/services/*` + `src/sdk.ts` 统一契约 | 由 `tests/contracts/architecture-boundaries.test.ts` 强制守卫 |
| 依赖装配 | 静态拓扑排序 + 动态 `dormant` 休眠与波次唤醒 | 内置超时保护与防重入死锁拦截 |
| 副作用与热重载 | `PluginScope` LIFO 回收 + 事务性 `reload()` 与状态快照迁移 | `onSaveState` / `getRestoredState` 失败自动回滚 |
| 会话与长上下文 | 内存 / JSONL 存储 + 会话分叉 + 非破坏性摘要压缩 | 保留原始 JSONL 历史不改写 |
| 配置与安全边界 | JSON / YAML 显式清单 + `.lincode/config.*` Fail-Closed 合并 | 禁止工作区放宽安全策略或注入任意脚本 |
