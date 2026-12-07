# LinCode 插件核心契约（v1.0）

本文档定义 LinCode 微内核（[src/runtime/plugin-runtime.ts](../src/runtime/plugin-runtime.ts)）与所有内置/第三方插件之间的公共协议。源码真相源位于 [src/contracts/plugin.ts](../src/contracts/plugin.ts)、[src/contracts/services.ts](../src/contracts/services.ts)、[src/contracts/events.ts](../src/contracts/events.ts) 与 [src/contracts/errors.ts](../src/contracts/errors.ts)，对外统一由 [src/sdk.ts](../src/sdk.ts)（`lincode/sdk`）导出。

---

## 1. 插件定义契约（`PluginDefinition<TConfig>`）

推荐使用 `definePlugin()` 声明原生插件（自动附带 `LINCODE_PLUGIN_BRAND` 显式标记与完整类型推导）：

| 字段 / 方法 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `id` | `string` | 是 | 全局唯一插件标识（例如 `"acme-metrics"`） |
| `version` | `string` | 是 | 插件语义化版本号（例如 `"1.0.0"`） |
| `apiVersion` | `string` | 是 | 目标宿主协议版本（当前为 `PLUGIN_API_VERSION = "1.0"`，校验采用主版本一致且次版本 `<=` 宿主） |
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

## 5. 工具元数据契约（`ToolDefinition.metadata`）

[src/contracts/tool.ts](../src/contracts/tool.ts) 支持可选的 `metadata` 字段，用于声明工具能力：

```ts
export interface ToolMetadata {
  readonly readOnly?: boolean;
  readonly category?: "core" | "tool" | "mcp" | "plugin";
  readonly hidden?: boolean;
  readonly shortDescription?: string;
}
```

- 内置工具声明 `metadata: { readOnly: true }` 后，`policy-mode` 会通过 `ctx.inject([ToolRegistryKey])` 自动识别并放行于 Plan 模式；
- 为防止未受信任外部插件通过伪造 `metadata.readOnly` 绕过审批，`policy-mode` 仅对内置工具或 `permissionTier === "readonly"` 的受控插件采信只读元数据。
