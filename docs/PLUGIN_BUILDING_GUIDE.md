# LinCode 插件构建与移植指引

> 本指引面向 **开发者、大模型 (LLM) 与自动化构建工具**，用于在 **Build 模式** 下指导用户从零创建插件、移植外部工具插件（DeepSeek Harness / OpenCode）或修改已安装插件与客户端功能，确保产物严格符合 LinCode 微内核契约与生命周期规范。

---

## 1. Plan 模式与 Build 模式

LinCode 参考 [OpenCode](https://github.com/anomalyco/opencode) 的主模式隔离设计，将运行时划分为两种模式（由 [mode-manager.ts](../src/plugins/mode-manager.ts) 与 [policy-mode.ts](../src/plugins/policy-mode.ts) 协同管控）：

| 模式 | 定位 | 允许的工具能力 | 适用场景 |
| --- | --- | --- | --- |
| **Plan 模式** | 只读分析与方案规划 | `calculator`、`list_files`、`read_file`、`glob`、`grep`、`update_plan`、`inspect_plugin_contracts`、`validate_plugin`、`session_fork` | 日常问答、代码阅读、方案设计、契约查询（禁止修改文件、插件或执行终端命令） |
| **Build 模式**（默认） | 开发与构建模式 | 以上全部 + `write_file`、`edit_file`、`delete_path`、`scaffold_plugin`、`mount_plugin`、`run_command`（仍受 `path-guard` 与高危命令拦截保护） | 修改业务代码、从零新建/移植/修改插件、更新 `configs/*.json` 与客户端源码、运行 `typecheck`/`test` |

### 如何切换模式

- 在 TUI 中：在**未打开斜杠弹窗/模态框时按 `Tab`** 键快速切换 Plan / Build 模式。
- 状态栏与主题指示：Plan 模式采用科技蓝 (`38;5;75`) 呈现 `Plan` 标签与卡片/弹窗高亮；Build 模式切换为科技紫 (`38;5;141`) 呈现 `Build` 标签、卡片左边框与弹窗高亮。
- 启动即进入 Build 模式：

```powershell
npm.cmd start -- --config configs/build-tui.json
```

> 安全边界：即使在 Build 模式下，`path-guard`（[path-guard.ts](../src/tools/path-guard.ts)）仍强制拦截 `../` 越界、工作区外路径、网络 UNC 路径以及 `.env` / `.git/` 敏感文件写入，`policy-mode` 也会拦截高危终端命令。如需在 Build 模式下叠加人类逐次确认，可在 `configs/*.json` 中为 `policy-mode` 配置 `"requireApprovalInBuild": true` 并装配 `approval-tui`（TUI 居中审批弹窗）或 `approval-deny`。

---

## 2. 框架契约与硬性规范（避免插件无法使用）

所有外部插件 **必须仅从 [src/sdk.ts](../src/sdk.ts) 导入公共契约与 `ServiceKey`**，禁止直接导入其他插件的内部实现文件。

### 2.1 原生插件 (`PluginDefinition`) 必填与可选字段

```ts
import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "../../src/sdk.ts";

export default function createMyPlugin(): PluginDefinition<MyConfig> {
  return {
    id: "my-plugin",                 // 必填：同一配置组合中唯一
    version: "1.0.0",                // 必填：语义化实现版本
    apiVersion: PLUGIN_API_VERSION,  // 必填：当前必须为 "1.0"
    requires: [ToolRegistryKey],     // 可选：强依赖服务键，缺失则启动前拒绝
    optionalRequires: [],            // 可选：弱依赖服务键，用于 ctx.has / ctx.getOptional
    provides: [],                    // 可选：当前插件提供的单值 ServiceKey

    validateConfig(raw) {            // 建议：对 configs/*.json 传入的 config 做运行时校验
      return { enabled: true };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const unregister = registry.register({ /* ... */ });
      ctx.onDispose(unregister);     // 必填原则：任何注册/监听/句柄必须立即纳入 Scope
    }
  };
}
```

### 2.2 常见导致插件无法加载或运行失败的错误

1. **未声明依赖即调用 `ctx.get` / `ctx.getOptional`**：运行时会直接抛出 `试图获取未在 requires/optionalRequires 中声明的服务` 并回滚整个启动流程。
2. **声明了 `provides` 但未在 `activate` 中调用 `ctx.provide`**：激活完成后运行时会校验落盘情况，未落实则直接判失败并逆序回滚。
3. **重复提供同一单值服务**：两个启用的插件声明了相同的 `provides`（如同时启用 `policy-readonly` 与 `policy-mode`，或 `session-memory` 与 `storage-jsonl`），启动前拓扑检查会直接拒绝。
4. **忘记登记清理函数 (`ctx.onDispose` / `ctx.effect`)**：导致插件停机或失败回滚时工具、命令、定时器或子进程残留。
5. **在 `validateConfig` 中只写 `as MyConfig` 类型断言**：外部 JSON 配置在运行时可能缺字段或类型错误，必须做运行时字段检查与默认值回退。
6. **未在 `configs/*.json` 注册或路径错误**：外部插件需在配置中添加 `{ "id": "my-plugin", "modulePath": ".lincode/plugins/my-plugin.ts" }`（路径相对于工作区根目录）。

### 2.3 官方 `ServiceKey` 速查表

| ServiceKey | 字符串 ID | DSH 快捷名 (`inject` / `ctx.*`) | 职责 |
| --- | --- | --- | --- |
| `ModelProviderKey` | `model.provider` | `model`, `llm`, `modelProvider` | 模型补全与流式响应 |
| `ToolRegistryKey` | `tool.registry` | `tools`, `toolRegistry` | 工具注册与 Schema 枚举 |
| `ToolExecutorKey` | `tool.executor` | `toolExecutor` | 经过策略与超时的统一工具执行 |
| `PolicyServiceKey` | `policy.service` | `policy` | 工具执行前权限决策 (`allow` / `deny`) |
| `ApprovalPortKey` | `approval.port` | `approval` | 人类审批端口 |
| `SessionServiceKey` | `session.service` | `session` | 当前会话消息历史读写与切换 |
| `SessionManagerKey` | `session.manager` | `sessions`, `sessionManager` | 多会话列表、搜索、导出、删除 |
| `CommandRegistryKey` | `command.registry` | `commands`, `commandRegistry` | 斜杠命令注册与分发 |
| `DialogServiceKey` | `ui.dialog` | `dialog`, `modal` | TUI 居中模态弹窗服务 |
| `ContextBuilderKey` | `context.builder` | `context` | 会话历史到模型输入视图的无损投影 |
| `AgentRunnerKey` | `agent.runner` | `agent`, `agentRunner` | Agent 主循环入口 (`runTurn`) |
| `ModeServiceKey` | `runtime.mode` | `mode`, `runtime.mode` | 运行模式 (`plan` / `build`) 查询与切换 |
| `PermissionServiceKey` | `permission.service` | `permission`, `permission.service` | 四档权限策略 (`ask` / `auto-safe` / `allow-all` / `deny-all`) 查询与切换 |
| `TaskPlanServiceKey` | `task.plan` | `plan`, `task.plan` | 任务拆解步骤、进度状态与文件变更 Diff 汇总追踪 |
| `SandboxServiceKey` | `sandbox.service` | `sandbox`, `sandbox.service` | 受控命令执行沙箱 (`sandbox-local` / `sandbox-docker`) |
| `PluginManagerKey` | `plugin.manager` | `plugins`, `pluginManager` | 本地插件扫描、运行时开关管理与热挂载 |
| `ModelSwitcherKey` | `model.switcher` | `modelSwitcher`, `model.switcher` | 运行时模型预设枚举与动态切换 |
| `TrajectoryServiceKey` | `agent.trajectory` | `trajectory`, `agent.trajectory` | 执行轨迹采集与历史回放重建 |
| `CommandManagerKey` | `command.registry` | `commands`, `commandRegistry` | `CommandRegistryKey` 兼容别名 |

---

## 3. 场景一：从零开始构建插件

### 3.1 使用内置脚手架与 Creator Mode 热加载（推荐）

在 Build 模式下，大模型或开发者可直接调用 `plugin-builder` 提供的创造者闭环工具：

1. 先调用 `inspect_plugin_contracts` 获取当前 `PLUGIN_API_VERSION` 与全部 `ServiceKey`。
2. 调用 `scaffold_plugin` 生成符合契约的骨架代码（如需直接热挂载可传 `autoMount: true`）：
   - `targetPath`: 例如 `.lincode/plugins/hello-tool.ts` 或 `examples/04-external-plugin/hello-tool.ts`
   - `pluginId`: 例如 `hello-tool`
   - `style`: `"native"`（LinCode 原生）或 `"dsh"`（DeepSeek Harness 风格）
   - `kind`: `"tool"`（注册工具）、`"command"`（注册斜杠命令）或 `"service"`（提供自定义 `ServiceKey`）
3. 如需定制逻辑，先用 `edit_file` / `write_file` 修改插件源码，再调用 `validate_plugin` 完成边界、TypeScript 类型与契约检查。
4. 调用 `mount_plugin` 校验并事务性热挂载（或热重载）到当前运行中的 LinCode，无需重启即可在同一轮对话中直接调用新工具或新命令。

### 3.2 装配与持久化说明

- 放入 `.lincode/plugins/*.ts` 的插件会在下次启动时自动扫描加载，并可通过 `/plugins` 命令或弹窗实时开关。
- 如需在 `configs/*.json` 或 `configs/*.yaml` 中显式固定配置，可在 `plugins` 数组中添加：

```json
{
  "id": "hello-tool",
  "modulePath": ".lincode/plugins/hello-tool.ts"
}
```

然后执行静态检查与测试：

```powershell
npm.cmd run typecheck
npm.cmd test
```

> 权限说明：由 `.lincode/plugins/` 自动发现或 `mount_plugin` 热挂载的本地自定义工具，在 **Build 模式** 下会自动受 `policy-mode` 的权限档位管控（`ask` 询问 / `auto-safe` 与 `allow-all` 放行 / `deny-all` 拦截），在 **Plan 模式** 下仍严格禁止执行；若使用的是 `policy-readonly`，仍需在 `config.allowedTools` 中显式加入工具名。

---

## 4. 场景二：将其他工具的插件移植到 LinCode

### 4.1 移植 DeepSeek Harness (`deepseek-ai/deepseek-harness`) / Cordis 插件

LinCode 内置了 DSH 兼容适配层（[dsh-compat.ts](../src/runtime/dsh-compat.ts)），在通过 `modulePath` 加载外部模块时会自动识别以下导出形式：

- **命名导出模块**：`export const name = '...'`、`export const inject = [...]`（或 `{ required, optional }`）、`export const provide = [...]`、`export function apply(ctx, config) { ... }`
- **默认导出对象**：`export default { name, inject, provide, apply(ctx, config) }`
- **函数式默认导出**：`export default function apply(ctx, config) { ... }`

DSH 移植对照表：

| DeepSeek Harness / Cordis 写法 | LinCode 兼容情况 | 迁移注意事项 |
| --- | --- | --- |
| `import ... from '@deepseek-ai/...'` | 需改写导入路径 | 改为从 `src/sdk.ts` 导入 `DshContext`、`defineTool` |
| `export const inject = ['tools', 'commands']` | 原生支持 | 自动映射为 `ToolRegistryKey`、`CommandRegistryKey` |
| `inject: { required: [...], optional: [...] }` | 原生支持 | 对应 `requires` 与 `optionalRequires` |
| `ctx.tools.register(...)` / `ctx.commands.register(...)` | 原生支持 | 建议包裹在 `ctx.effect(() => ...)` 中以保证自动释放 |
| `ctx.effect(() => disposer)` | 原生支持 | 映射到 `ctx.onDispose(disposer)` |
| `ctx.set('my.service', impl)` + `provide: ['my.service']` | 原生支持 | 自动生成或复用 `ServiceKey` |
| 动态热重载 / `ctx.middleware` / Cordis 子树隔离 | **已部分支持** | 支持事务性热重载 (`reload`)、局部响应式子作用域 (`ctx.inject` / `ctx.plugin`) 与自动清理；事件拦截仍推荐显式事件 `ctx.on(...)` 或策略服务 |

### 4.2 移植 OpenCode (`anomalyco/opencode`) 插件与扩展

OpenCode 的插件生态通常包含工具、事件钩子、斜杠命令以及 `Build / Plan` 模式约束。移植到 LinCode 时按以下映射改写：

| OpenCode 概念 | LinCode 对应机制 | 移植步骤 |
| --- | --- | --- |
| `.opencode/plugin/*.ts` 自动发现 | `.lincode/plugins/*.ts` 自动发现或 `configs/*.json|yaml` 声明 | 放入 `.lincode/plugins/` 即可自动扫描（也可用 `/plugins` 开关或在配置中显式声明 `modulePath`） |
| `tool({ description, args, execute })` | `ToolRegistryKey.register(ToolDefinition)` | 将 Zod/OpenCode schema 转为标准 `JsonSchemaObject`（`type: "object"`, `properties`, `required`, `additionalProperties: false`） |
| `event` 钩子 (`session.idle`, `tool.execute.before`) | `ctx.on("agent:turn:end", ...)` / `PolicyServiceKey` | 观察型逻辑用 `ctx.on(...)`；权限拦截型逻辑必须放入 `PolicyServiceKey` 插件 |
| 自定义 Agent / `build` vs `plan` 模式 | `ModeServiceKey` (`plan` / `build`) + `policy-mode` | 通过 `ModeServiceKey.getMode()` 区分只读规划与构建执行权限 |
| MCP Server 配置 (`opencode.json`) | 内置 `mcp-client` 插件 | 无需手写适配代码，直接在配置中装配 `mcp-client` 并配置 stdio 命令即可 |

---

## 5. 场景三：修改已安装插件或客户端功能

在 Build 模式下修改现有代码时，遵守以下约束以避免破坏已通过验收的核心能力：

1. **修改外部插件（`modulePath` 指向的文件）**：
   - 保持导出签名（原生 `PluginDefinition` 或 DSH `apply`）与 `id` 稳定。
   - 若新增了对其他服务的访问，必须同步更新 `requires` / `optionalRequires` 或 `inject`。
2. **修改内置插件（`src/plugins/*`）或客户端（`src/runtime/*`、`src/bootstrap.ts`）**：
   - 先用代码检索确认 `ServiceKey` 与调用方影响面，不得破坏 [contracts/services.ts](../src/contracts/services.ts) 中既有接口签名（只能向后兼容地新增可选字段）。
   - 如果新增了内置插件，需在 [src/bootstrap.ts](../src/bootstrap.ts) 的 `createBuiltinCatalog` 中注册。
   - 不得绕过 `PolicyServiceKey` 与 `path-guard` 直接向模型暴露无边界的文件写入或命令执行工具。
3. **修改后必做验证**：
   - 运行 `npm.cmd run typecheck` 确认无 TypeScript 类型错误。
   - 运行 `npm.cmd test` 确认全量单元、契约与集成测试通过。

---

## 6. 大模型 / 工具构建自检清单 (LLM Checklist)

当大模型在 Build 模式下协助用户构建、移植或修改插件时，应按以下顺序执行：

- [ ] 确认当前处于 **Build 模式**（若处于 Plan 模式，提示用户按 `Tab` 切换）。
- [ ] 调用 `inspect_plugin_contracts` 或阅读 [src/sdk.ts](../src/sdk.ts)，核对 `PLUGIN_API_VERSION` 与 `ServiceKey`。
- [ ] 新建插件时优先使用 `scaffold_plugin` 生成骨架，再按需求填充业务逻辑与 `validateConfig`。
- [ ] 核对所有外部资源/注册项均已通过 `ctx.onDispose(...)` 或 `ctx.effect(...)` 登记清理。
- [ ] 核对插件已写入 `configs/*.json`（以及必要时更新策略插件白名单 `readOnlyTools` / `buildTools`）。
- [ ] 提醒或执行 `npm.cmd run typecheck` 与 `npm.cmd test` 验证。
