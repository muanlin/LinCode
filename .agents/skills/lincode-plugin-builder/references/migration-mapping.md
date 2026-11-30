# 外部插件移植对照表

## 1. DeepSeek Harness / Cordis 插件映射

`src/runtime/dsh-compat.ts` 支持命名导出（`name`、`inject`、`provide`、`apply`）、默认导出对象与默认函数导出。

| DeepSeek Harness / Cordis 写法 | LinCode 兼容情况 | 迁移注意事项 |
| --- | --- | --- |
| `import ... from '@deepseek-ai/...'` | 需改写导入路径 | 改为从 `src/sdk.ts` 导入 `DshContext`、`defineTool` |
| `export const inject = ['tools', 'commands']` | 原生支持 | 自动映射为对应 `ServiceKey`（如 `ToolRegistryKey`、`CommandRegistryKey`） |
| `inject: { required: [...], optional: [...] }` | 原生支持 | 对应 `requires` 与 `optionalRequires` |
| `ctx.tools.register(...)` / `ctx.commands.register(...)` | 原生支持 | 包裹在 `ctx.effect(() => ...)` 中保证自动释放 |
| `ctx.effect(() => disposer)` | 原生支持 | 映射到 `ctx.onDispose(disposer)` |
| `ctx.set('my.service', impl)` + `provide: ['my.service']` | 原生支持 | 自动生成或复用 `ServiceKey` |
| 动态热重载 / `ctx.middleware` / Cordis 子树隔离 | 暂不支持 | 当前采用启动前静态拓扑装配，改用 `ctx.on(...)` 或契约服务 |

## 2. OpenCode 插件与扩展映射

| OpenCode 概念 | LinCode 对应机制 | 移植步骤 |
| --- | --- | --- |
| `.opencode/plugin/*.ts` 自动发现 | `configs/*.json` 显式声明 `modulePath` | 放入 `.lincode/plugins/` 并在配置文件登记 |
| `tool({ description, args, execute })` | `ToolRegistryKey.register(ToolDefinition)` | 将 schema 转为标准 JSON Schema（含 `required` 与 `additionalProperties: false`） |
| `event` 钩子 (`session.idle`, `tool.execute.before`) | `ctx.on(...)` / `PolicyServiceKey` | 观察逻辑用 `ctx.on(...)`；权限拦截必须放入 `PolicyServiceKey` 插件 |
| `build` vs `plan` 模式 | `ModeServiceKey` (`plan` / `build`) + `policy-mode` | 通过 `ModeServiceKey.getMode()` 区分只读规划与构建权限 |
| MCP Server 配置 | 内置 `mcp-client` 插件 | 直接在 `configs/*.json` 装配 `mcp-client` 并配置 stdio 命令 |
