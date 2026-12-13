# 01 · 微内核与插件运行时

## 1. 职责与边界

- **负责**：插件生命周期状态机（`registered` → `activating` → `active` → `dormant` → `disposed` / `failed`）、拓扑依赖图排序与逆序卸载、资源 `PluginScope` 与 `ctx.effect` / `ctx.inject` / `ctx.plugin`、事务性热重载（`reload` 失败自动回滚及 `onSaveState` / `getRestoredState` 状态保活）、`dsh-compat` 兼容层、公共 `sdk.ts` 导出、组合根 `bootstrap.ts`（含 `--doctor` / `--check-update` / `--update` / `--init-framework-lock` / `--rollback-update` / `--no-update-check` / `--no-local-config` / `--trust-workspace` / `--no-trust-workspace` / `--patch` / `--dump-config`）以及独立 `updater` 插件（`UpdaterServiceKey`、`src/updater/*`、`src/plugins/updater.ts`）。
- **不负责**：具体业务逻辑（模型、工具、会话、TUI 均在插件层）、配置文件解析（见 `02-config.md`）、本地/npm 插件发现与安全校验实现（见 `03-plugin-management.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **核心契约与 SDK**：
  - [plugin.ts](../../src/contracts/plugin.ts)（`PluginDefinition`、`PluginContext`、`ServiceKey`、`PluginLifecycleState`）
  - [sdk.ts](../../src/sdk.ts)（外部插件公共入口）
  - [bootstrap.ts](../../src/bootstrap.ts)（内置插件目录 `createBuiltinCatalog` 与应用启动装配）
- **运行时内核**：
  - [plugin-runtime.ts](../../src/runtime/plugin-runtime.ts)（`PluginRuntime`：`mount` / `mountAll` / `unmount` / `reload` / `startAll` / `startDeferred`）
  - [dependency-graph.ts](../../src/runtime/dependency-graph.ts)（`sortPluginsTopological`、`collectRequiredDependentIds`、`allowMissingRequires`）
  - [scope.ts](../../src/runtime/scope.ts)（`PluginScope`：`fork`、`activeCount`、LIFO 释放）
  - [dsh-compat.ts](../../src/runtime/dsh-compat.ts)（`adaptDshPlugin`、`apply`/`inject`/`provide` 兼容）
  - [plugin-manifest.ts](../../src/runtime/plugin-manifest.ts)（插件清单/元数据辅助）
- **测试文件**：
  - [plugin-runtime.test.ts](../../tests/contracts/plugin-runtime.test.ts)
  - [dsh-compat.test.ts](../../tests/unit/dsh-compat.test.ts)

## 3. 契约接口与事件

- **不消费业务 `ServiceKey`**，仅提供容器与服务注册表：`provideService`、`getService`、`hasService`、`getOptionalService`。
- **生命周期事件**：`runtime:service:registered`、`runtime:service:unregistered`、`runtime:plugin:activated`、`runtime:plugin:dormant`、`runtime:plugin:unmounted`、`runtime:plugin:failed`。

## 4. 核心机制与不变量

1. **可重入串行队列**：`mount` / `unmount` / `reload` 通过异步队列 + `AsyncLocalStorage` 锁保护；插件 `activate` 内部调用 `ctx.plugin` 时可安全重入当前队列。
2. **级联休眠与波次激活**：缺失必选依赖时，插件进入 `dormant`；依赖服务就绪后自动触发波次激活；卸载服务时按逆拓扑序使下游 `dormant` 并清理其 `PluginScope`。
3. **启动顺序防死锁**：`bootstrap.ts` 使用 `startAll(..., { skipStart: true })` 先完成全部服务注册，再调用 `startDeferred()` 启动交互入口（CLI/TUI），避免「CLI 等 Agent、Agent 等策略、策略等审批」环。
4. **失败兜底释放**：插件 `activate` 或 `start` 抛错时，必须释放该插件已创建的 `scope`（含 `ctx.inject` 子作用域）。
5. **更新互斥与恢复**。更新、初始化框架锁和回滚共用 Node SQLite 的进程级文件锁。获锁后才重读安装状态并制定计划。Manifest 更新在修改文件前登记待完成快照。应用失败按本次快照回滚，中断的更新或回滚在下一次写入型更新操作开始时恢复。

## 5. 局部验证命令

```powershell
node --test tests/contracts/plugin-runtime.test.ts tests/unit/dsh-compat.test.ts
npm.cmd run typecheck
```

## 6. 嵌入 LinCode

`lincode/host` 导出 `startFromAppConfig`、`resolveBootstrapAppConfig` 和 `runBootstrap`。应用显式调用启动入口。嵌入已有进程时，`startFromAppConfig` 返回运行时，调用方负责执行 `runtime.shutdown()`。

```ts
import { runBootstrap } from "lincode/host";

await runBootstrap({
  applicationRootDir: appInstallDir,
  workspaceDir: projectDir,
  workspaceStateDir: ".myapp",
  defaultConfigPath: "configs/default.json",
  argv: process.argv.slice(2)
});
```

- `workspaceDir` 是工程根，默认取进程当前目录。`startFromAppConfig` 使用对应的 `rootDir`，并接受 `applicationRootDir` 和 `workspaceStateDir`。
- `workspaceStateDir` 是工程根下的单个目录名，默认 `.lincode`。局部配置、规则、会话、导出、插件自动发现和启停状态按该目录定位。可信基础配置可单独指定 JSONL 存储目录。框架更新锁继续使用 `.lincode/framework-lock.json`。
- 基础配置的 npm 插件从 `applicationRootDir` 解析，工作区配置新增的 npm 插件从工程根解析。每个条目可通过 `packageName` 和 `subpath` 指定入口。包提供多个插件时省略包级 `lincode.pluginId`，配置条目 ID 须与插件 ID 一致。
- `runBootstrap(defaultConfigPath)` 仍可直接调用。相对 `defaultConfigPath` 以应用安装根为基准，显式 `--config` 以工程根为基准。当指定应用安装根时，由应用管理启动时的更新。
- `lincode/workspace` 提供工作区路径守卫，`lincode/documents` 提供 `extractPdfTextFromBuffer`。当前插件 API 版本为 `1.0`。
