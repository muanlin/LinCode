# LinCode 基础架构与板块索引

状态：已实现（对应 `src/` 微内核、47 个内置插件与 `configs/` 装配）。

> **按需阅读原则**：日常开发某个功能时，**不要通读全仓代码**。请先通过下表定位目标板块，只阅读对应板块文档及其列出的代码白名单。

## 1. 设计边界

LinCode 是面向单机单用户的本地 TypeScript Agent（Node.js >= 24）。

「一切皆插件」的可检验定义：**模型、工具、沙箱、会话存储、上下文策略、权限审批、Agent 循环、子代理与交互界面均通过配置替换；插件之间禁止互相导入实现，所有业务协作仅通过 [services.ts](file:///e:/LinCode/src/contracts/services.ts) 中的 `ServiceKey` 与事件总线完成。**

## 2. 总体结构

```mermaid
flowchart TD
  Boot["启动入口 (bootstrap.ts / bin/lincode.ts)"] --> Config["配置解析 (src/config)"]
  Boot --> Runtime["微内核运行时 (src/runtime)"]
  Runtime --> Bus["ServiceKey 服务总线与事件总线"]
  Bus --> UI["TUI / CLI / 命令 / 弹窗"]
  Bus --> WebUI["Web UI / HTTP·SSE 控制面"]
  Bus --> Loop["Agent 循环 / 上下文 / 轨迹"]
  Bus --> Models["模型提供商与热切换"]
  Bus --> Tools["工具执行 / 沙箱 / MCP"]
  Bus --> Policy["权限策略 / 模式 / 审批"]
  Bus --> Session["会话管理 / JSONL 存储"]
  Bus --> Subagent["子代理编排 / 外部 CLI"]
  Bus --> PluginMgr["插件发现 / 校验 / Creator Mode"]
```

## 3. 十一大独立开发板块

| 编号 | 板块名称 | 职责摘要 | 板块开发文档 |
| :--- | :--- | :--- | :--- |
| 01 | **微内核与运行时** | 生命周期状态机、拓扑排序、Scope、热重载、`sdk.ts`、`bootstrap.ts` | [01-runtime.md](file:///e:/LinCode/docs/modules/01-runtime.md) |
| 02 | **配置解析与装配** | JSON / 零依赖 YAML 解析、配置校验、`configs/` 预设 | [02-config.md](file:///e:/LinCode/docs/modules/02-config.md) |
| 03 | **插件管理与热挂载** | `.lincode/plugins` 发现、npm 加载、`/plugins`、Creator Mode 校验 | [03-plugin-management.md](file:///e:/LinCode/docs/modules/03-plugin-management.md) |
| 04 | **模型接入与切换** | Mock / OpenAI / Anthropic / DeepSeek / GLM / 讯飞、SSE、`/models` | [04-models.md](file:///e:/LinCode/docs/modules/04-models.md) |
| 05 | **循环、上下文与轨迹** | 多轮 turn 控制、历史裁剪、`update_plan`、`/trajectory` | [05-agent-loop-and-context.md](file:///e:/LinCode/docs/modules/05-agent-loop-and-context.md) |
| 06 | **工具、沙箱与 MCP** | `ToolRegistry`/`ToolExecutor`、Schema 校验、声明式 `hooks`、读写删搜、BM25 RAG、本地/Docker/远程沙箱、MCP (Stdio/HTTP·SSE)、C 扩展桥接 | [06-tools-and-sandbox.md](file:///e:/LinCode/docs/modules/06-tools-and-sandbox.md) |
| 07 | **权限策略与审批** | `Plan`/`Build` 模式、4 档权限策略、`ApprovalPort` 审批交互 | [07-policy-and-approval.md](file:///e:/LinCode/docs/modules/07-policy-and-approval.md) |
| 08 | **会话管理与存储** | 内存/JSONL 懒落盘、多会话切换与导出、Append-only 会话分叉 | [08-session-and-storage.md](file:///e:/LinCode/docs/modules/08-session-and-storage.md) |
| 09 | **TUI、CLI 与命令** | 全屏 TUI（边栏/鼠标/快捷键）、基础 CLI、命令管理器、弹窗服务 | [09-tui-cli-and-commands.md](file:///e:/LinCode/docs/modules/09-tui-cli-and-commands.md) |
| 10 | **子代理与外部适配** | `SubagentServiceKey` 编排、预算与上下文隔离、外部 CLI 适配器 | [10-subagents.md](file:///e:/LinCode/docs/modules/10-subagents.md) |
| 11 | **Web UI 与控制面** | 浏览器三栏工作台、REST + SSE 实时事件流、令牌/Origin 防护与 Web 审批桥接 | [11-web-ui.md](file:///e:/LinCode/docs/modules/11-web-ui.md) |

## 4. 一个 Turn 的核心执行流

```text
用户输入 → 记录到 SessionService → 创建 Turn 预算与 AbortSignal
  → ContextBuilder 生成本轮消息与可见工具快照
  → ModelProvider 请求模型（支持流式与取消）
      ├─ 仅文本：记录并结束 (completed)
      └─ 工具调用：ToolExecutor 逐个执行 [Schema校验 → Policy评估 → Approval审批 → 执行 → 输出截断]
            ├─ 未超预算：回填结果并进入下一轮请求
            └─ 已超预算 / 取消 / 异常：收尾并进入对应终态
```

核心状态机：`idle → requesting → executing → requesting ... → completed | failed | cancelled | budget_exhausted`。

## 5. 跨板块通用契约与参考文档

- **公共契约源码**：[plugin.ts](file:///e:/LinCode/src/contracts/plugin.ts)、[services.ts](file:///e:/LinCode/src/contracts/services.ts)、[model.ts](file:///e:/LinCode/src/contracts/model.ts)、[tool.ts](file:///e:/LinCode/src/contracts/tool.ts)
- **进阶规范**：[插件契约](file:///e:/LinCode/docs/PLUGIN_CONTRACT.md) | [插件构建指引](file:///e:/LinCode/docs/PLUGIN_BUILDING_GUIDE.md) | [测试与验证](file:///e:/LinCode/docs/TESTING.md)

## 6. 架构融合与标杆对齐

LinCode 集成了当前主流编码 Agent 与插件微内核的核心优秀设计：

| 参考来源 | 吸收的核心设计 | LinCode 对应实现 |
| :--- | :--- | :--- |
| **OpenCode** | `Plan` / `Build` 双主模式隔离、工具输出折叠与变更 Diff 预览 | `mode-manager` + `policy-mode`（`Tab` 一键切换）、`cli-tui` 折叠卡片与右侧 Diff 面板 |
| **DeepSeek Harness / Cordis** | 时空可组合微内核、协效应作用域与事务性热重载 | `PluginRuntime`（`mount`/`unmount`/`reload`/`ctx.inject`/`ctx.plugin`）、`PluginScope` 与 `dsh-compat` |
| **Codex** | 纵深沙箱隔离、命令递归审计与最小权限子代理 | L1 本地 / L2 Docker / L3 远程沙箱、`command-guard`、`sandbox-local` 密钥清洗与 `SubagentServiceKey` |
| **Antigravity** | 极简暗色三栏工作台、结构化任务拆解与可追溯执行轨迹 | `web-ui`（面包屑、`Review` 胶囊、悬浮输入卡片、零 `innerHTML` Markdown）、`task-plan` 与 `trajectory` |
