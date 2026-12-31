# LinCode 插件核心契约（v1.0）

## 独立角色回合

`lincode/sdk` 导出 `runRoleTurn`、`RoleTurnOptions` 和 `RoleTurnResult`。`maxToolCalls` 按请求计入无效参数和复用。`onToolAttempt` 按处理结果回报执行、拒绝、复用或执行状态未知，签名包含原始业务数据，仅宜存摘要。`reuseToolResult` 可用来源调用 ID 异步核对数据版本。调用方提供本次模型、稳定的公共前缀、专业提示、当前任务、工具白名单、取消信号与回合预算。执行函数应委托 `ToolExecutorKey` 的 `execute`，沿用宿主权限和钩子。执行器不会读取父会话、工作区提示、工具发现记录或其他角色的消息。模型适配器收到 `ModelRequest.restrictTools` 时必须禁用自动附加的搜索等工具。

返回的 `history` 只供同一角色续跑，不含系统前缀。调用方负责按任务和角色分开保存，跨角色传递经过校验的业务产物。审核应使用空历史。用量中的 `cachedPromptTokens` 为服务端报告的实际命中量，未报告时保留未知。公共前缀的顺序和内容应稳定，专业权限优先于缓存命中。

工具插件提供 `AgentGuardRegistryKey`。业务插件可注册 `beforeTool` 在权限与钩子放行后拒绝越序操作，并通过 `pending()` 返回当前任务仍缺的验收条件。未完成时主循环暂存正文，过早结束会收到一次相同条件的纠正机会，仍未通过则以 blocked 结束。无约束返回 undefined，注册句柄随插件释放。

本文档定义 LinCode 微内核（[src/runtime/plugin-runtime.ts](../src/runtime/plugin-runtime.ts)）与所有内置/第三方插件之间的公共协议。源码真相源位于 [src/contracts/plugin.ts](../src/contracts/plugin.ts)、[src/contracts/services.ts](../src/contracts/services.ts)、[src/contracts/events.ts](../src/contracts/events.ts) 与 [src/contracts/errors.ts](../src/contracts/errors.ts)，对外统一由 [src/sdk.ts](../src/sdk.ts)（`lincode/sdk`）导出。

---

## 1. 插件定义契约（`PluginDefinition<TConfig>`）

推荐使用 `definePlugin()` 声明原生插件（自动附带 `LINCODE_PLUGIN_BRAND` 显式标记与完整类型推导）：

| 字段 / 方法 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` | 是 | 全局唯一插件标识（例如 `"acme-metrics"`） |
| `version` | `string` | 是 | 插件语义化版本号（严格 SemVer 2.0.0 且不含前导 `v`，如 `"1.0.0"`；`resolveActivationOrder` 与 `adaptDshPlugin` 启动前强校验） |
| `apiVersion` | `string` | 是 | 目标宿主协议版本（当前为 `PLUGIN_API_VERSION = "1.0"`，校验采用主版本一致且次版本 `<=` 宿主） |
| `displayName` | `string` | 否 | 插件展示名称（供 Web UI 与 TUI `/plugins` 使用） |
| `description` | `string` | 否 | 插件简介说明 |
| `category` | `string` | 否 | 插件分类 ID（如 `"tools"` / `"core"` / `"other"` 或任意自定义分类 ID） |
| `categoryLabel` | `string` | 否 | 自定义分类的显示名称（前端自动据此动态生成页签与分组） |
| `icon` | `readonly string[]` | 否 | 可选 SVG `path` 数据数组（`24x24` 线框图标），用于插件卡片自定义图标 |
| `color` | `string` | 否 | 可选十六进制主题色（`#RGB` / `#RRGGBB` / `#RRGGBBAA`） |
| `provides` | `readonly ServiceKey<unknown>[]` | 否 | 声明本插件提供的单值服务键；未声明而调用 `ctx.provide()` 或 `activate()` 结束未提供均会报错回滚 |
| `requires` | `readonly ServiceKey<unknown>[]` | 否 | 强依赖服务键；`startAll` 中缺失直接拒启，`mount` 中缺失则进入 `dormant` 休眠态并在就绪后自动激活 |
| `optionalRequires` | `readonly ServiceKey<unknown>[]` | 否 | 可选依赖服务键；通过 `ctx.getOptional(key)` 安全读取 |
| `validateConfig(raw)` | `(raw: unknown) => TConfig` | 否 | 启动/重载前纯函数配置校验，在执行任何插件副作用前拦截非法配置 |
| `activate(ctx, config)` | `Promise<void> \| void` | 是 | 注册服务、工具、命令、事件监听与子作用域；受 `activateTimeoutMs` 保护 |
| `start()` | `Promise<void> \| void` | 否 | 全部插件激活后按拓扑序执行（如启动监听、启动 HTTP/TUI）；受 `startTimeoutMs` 保护 |
| `stop()` | `Promise<void> \| void` | 否 | 卸载或停机时按**消费者先、提供者后**逆拓扑序执行（此时依赖服务仍在线）；受 `stopTimeoutMs` 保护 |
| `saveState()` | `Promise<unknown> \| unknown` | 否 | 热重载前导出运行态快照（亦可在 `activate` 内使用 `ctx.onSaveState()` 动态登记） |

---

## 2. 受控插件上下文（`PluginContext`）

| 成员 | 语义与防御边界 |
| :--- | :--- |
| `pluginId` | 当前插件唯一 ID |
| `signal` | `AbortSignal`；卸载、休眠、超时或停机时立即 abort |
| `logger` | 宿主注入的隔离日志器（`info` / `warn` / `error`），严禁插件裸调 `console.*` |
| `get(key)` | 读取已声明依赖服务；未声明抛错，作用域关闭后抛 `LinCodeError("SCOPE_CLOSED")` |
| `has(key)` | 检查已声明服务是否在线；未声明或作用域关闭后返回 `false` |
| `getOptional(key)` | 安全读取可选依赖服务；作用域关闭后抛 `LinCodeError("SCOPE_CLOSED")` |
| `provide(key, impl)` | 注册单值服务实现（仅限 `provides` 中已声明的键），随 `PluginScope` 自动注销 |
| `onDispose(fn)` | 登记幂等清理函数，卸载/回滚时按 **LIFO 逆序**执行 |
| `effect(cb)` | 创建绑定到当前作用域的独立子效应，自动关联子 `AbortSignal` 与同步/异步异常回滚 |
| `inject(keys, cb)` | 局部响应式协效应作用域：当 `keys` 全部就绪时激活，任一服务 `disposing` 时立即回滚，恢复后重新激活（适合避免静态依赖环路） |
| `plugin(def, cfg)` | 在当前作用域内挂载子插件；仅卸载本次调用实际创建的实例，防止冲突误删既有插件 |
| `on(event, fn)` | 订阅强类型 `LinCodeEventMap` 或自定义事件；随 `PluginScope` 自动注销，监听器报错由宿主 logger 捕获归因 |
| `emit(event, payload)` | 派发业务事件；**禁止派发 `"runtime:*"` 内核保留命名空间**（抛 `EVENT_NAMESPACE_RESERVED`）；作用域关闭后忽略迟到派发 |
| `getRestoredState<T>()` | 热重载（`reload()`）重建周期内读取上一实例保存的状态快照 |
| `onSaveState(saver)` | 注册热重载状态快照导出回调，随 `PluginScope` 自动清理 |

---

## 3. 生命周期状态机

```mermaid
stateDiagram-v2
  [*] --> registered
  registered --> activating: startAll() / 依赖满足
  registered --> dormant: mount() 缺失强依赖
  dormant --> activating: 所需服务就绪 (波次激活)
  activating --> active: activate() 成功且 provides 齐全
  activating --> failed: 校验/激活抛错或超时 (Scope 回滚)
  active --> stopping: unmount() / reload() / shutdown() / 强依赖卸载
  stopping --> dormant: 强依赖卸载导致级联休眠
  stopping --> disposed: unmount() / shutdown() 完成释放
  stopping --> failed: stop() 或 Scope.dispose() 异常/超时
  dormant --> disposed: unmount() / shutdown()
  failed --> disposed: unmount() / shutdown()
```

---

## 4. 防故障与安全隔离保证

1. **防重入死锁**：`PluginRuntime` 所有变更操作（`startAll`/`mount`/`unmount`/`reload`/`shutdown`）串行于 `opQueue`；在生命周期回调或事件监听器内同步重入外部变更 API 会立即抛出 `LinCodeError("RUNTIME_REENTRANCY")`，杜绝死锁。
2. **生命周期有界超时**：通过 `PluginRuntimeOptions` 可配置 `activateTimeoutMs`（默认 30s）、`startTimeoutMs`（默认 30s）、`stopTimeoutMs`（默认 10s）、`disposeTimeoutMs`（默认 10s）与 `listenerTimeoutMs`（默认 30s），单个异常挂起插件不会拖垮宿主停机。
3. **无内存泄漏的资源回收**：[PluginScope](../src/runtime/scope.ts) 内部采用 `Set` 维护活跃句柄，长驻插件反复注册与手动释放 `effect`/`on`/`inject` 会立即 O(1) 回收内存；关闭后迟到登记的资源会立刻执行清理并上报错误。
4. **结构化错误码**：[src/contracts/errors.ts](../src/contracts/errors.ts) 定义 `LinCodeError`（含 `TIMEOUT`、`ABORTED`、`POLICY_DENIED`、`VALIDATION_ERROR`、`SERVICE_UNAVAILABLE`、`SCOPE_CLOSED`、`RUNTIME_REENTRANCY`、`EVENT_NAMESPACE_RESERVED`、`SECURITY_VIOLATION`、`PLUGIN_LOAD_ERROR`）并保留标准 `Error.cause` 链。
5. **权限档位声明（`permissionTier`）**：
   - 分级顺序：`readonly (0) < workspace-write (1) < exec (2) < network (3) < full (4)`；
   - 用于 npm 插件包准入校验（`registry.maxPermissionTier`）及 `policy-mode` 对外部工具的 Plan/Build 审批策略；
   - **信任边界声明**：`permissionTier` 属于进程内声明式策略与准入边界，**不构成操作系统级代码沙箱**；仅从可信来源安装并加入 `registry.allowedPackages` 白名单的外部插件包。

---

## 5. 工具元数据与富产物契约（`ToolDefinition` / `ToolRichOutput`）

[src/contracts/tool.ts](../src/contracts/tool.ts) 支持可选的 `metadata` 能力声明与 `ToolRichOutput` 富产物返回：

```ts
export interface ToolMetadata {
  readonly readOnly?: boolean;
  readonly category?: "core" | "tool" | "mcp" | "plugin";
  readonly hidden?: boolean;
  readonly group?: { readonly id: string; readonly label: string };
  readonly shortDescription?: string;
  readonly presentation?: ToolPresentation;
}

export interface ToolRichOutput {
  readonly output: string;                            // 给模型的文本结果（受 maxOutputChars 截断）
  readonly artifacts?: readonly ToolArtifact[];       // 面向 UI/下游的富产物（SVG/图片/JSON/表格/文件，不截断）
  readonly contentParts?: readonly ContentPart[];     // 供模型下一轮视觉自检的多模态块（如渲染截图）
}
```

- **工具展示契约（`ToolPresentation`）**：插件可在 `metadata.presentation` 中声明 `visibility`（`"primary" | "secondary" | "plumbing"`）、`category`、`label`、`targetKeys` 以及可选钩子 `formatStart(args)` / `formatEnd(args, result)`（返回 `ToolDisplaySnapshot`：`title`、`subtitle`、`summary`、`detailBlocks`）；钩子异常由运行时隔离，不影响工具执行；
- **瞬态进度上报（`reportToolProgress`）**：`lincode/sdk` 导出 `reportToolProgress(update)`，可在工具 `execute()` 内上报 `{ stage?, message, percent? }`，经 `AsyncLocalStorage` 隔离与节流后通过 `agent:tool:progress` 事件推送（不落盘 JSONL）；
- **消息语义阶段（`ChatMessage.phase`）**：`assistant` 消息支持可选 `phase?: "commentary" | "final_answer"`，用于区分过程播报与最终交付结论，并在 JSONL 恢复时校验合法性。

- 内置工具声明 `metadata: { readOnly: true }` 后，`policy-mode` 会通过 `ctx.inject([ToolRegistryKey])` 自动识别并放行于 Plan 模式；
- 为防止未受信任外部插件通过伪造 `metadata.readOnly` 绕过审批，`policy-mode` 仅对内置工具或 `permissionTier === "readonly"` 的受控插件采信只读元数据；
- 工具返回 `artifacts` 时，`ToolExecutor` 会自动派发 `agent:artifact:created` 事件（Web UI 实时渲染产物卡片）；返回 `contentParts` 时，`agent-loop` 会自动写入 `tool` 消息的 `parts` 供视觉模型自检。

---

## 6. 多模态消息与 Web UI 扩展契约

- **多模态与文件附件（[src/contracts/model.ts](../src/contracts/model.ts)）**：`ChatMessage` 保留 `content: string` 向下兼容，新增可选 `parts?: readonly ContentPart[]`（支持 `text`、`image` base64/URL 以及 `file` text/base64/path）；`AgentRunner.runTurn(userInput, signal?, { attachments })` 自动经 `path-guard` 安全物化工作区路径附件并在 OpenAI 兼容与 Anthropic Provider 中原生序列化。
- **Web UI 插件扩展点（[src/contracts/services/ui.ts](../src/contracts/services/ui.ts)）**：业务插件可通过 `WebServerService.registerRoute(route)` 在 `/api/plugins/<pluginId>/<subpath>` 挂载受控路由（自动继承 Bearer Token + Host/Origin 安全鉴权），或通过 `registerPanel(panel)` 声明自定义工作台预览面板，均返回 `Disposer` 随 `PluginScope` 自动卸载。下游项目可通过 `web-ui.config.pluginCatalog`（`categories`、`toolCatalogTitle`、`toolCatalogStages`）声明式定制插件分类名称/配色/顺序及通用工具目录的阶段映射；`POST /api/plugins/rescan` 可在运行中热扫描自动发现目录并自动卸载已从磁盘移除的插件。

角色调用可通过 RoleTurnOptions.reasoningEffort 指定 low、high 或 max。框架仅传入当次 ModelRequest，适配器按模型能力处理，省略时沿用提供方设置。

### 工具结果与子角色计量

工具已开始由 toolExecuted 记录。处理器可用 ToolOutcomeError 声明可修正的输入错误，业务检查通过与否由版本化 outcome 表达。角色收到 correct-input 且无状态变更的失败时可以修正请求，该结果不进入成功缓存。显式只读工具执行抛错时，角色保留 execution/unknown 诊断并可继续查询，不自动重放。策略拒绝、显式停止、已改变状态的失败和未确认写入仍中止角色回合。

通过主工具执行链完成的子任务在父工具消息的 subagentUsage 中保留独立计量，按 runId 合并实时与恢复记录。计量不存任务正文、回复和推理。主工具墙钟时间按区间并集计算，不能叠加子角色时间。旧会话缺失的子任务计量不做推算。

待验收插件可实现 AgentGuard.handoff，在无法继续或额度耗尽时，基于已确认事实生成交接报告。所有待验收插件均提供报告才返回 partial，未验收条件继续生效。取消仍返回 cancelled。
