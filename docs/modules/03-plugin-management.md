# 03 · 插件管理、发现与 Creator Mode

## 1. 职责与边界

- **负责**：`.lincode/plugins/*.ts` 及子目录 `index.ts` 自动发现、npm 包插件加载（`package-loader.ts`）、`.lincode/plugins-state.json` 开关状态懒持久化、`/plugins` 管理弹窗与命令、Creator Mode 插件脚手架（单文件 `.ts` 与标准独立 npm 包 `packageFormat='npm'`，与 `npm run plugin:check` 对齐）/静态与类型校验/事务性热挂载（`validate_plugin`、`mount_plugin`、`scaffold_plugin`）。
- **不负责**：微内核调度本身（见 `01-runtime.md`）、`ModeServiceKey` 状态管理与工具权限执行（见 `07-policy-and-approval.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **运行时发现与校验**：
  - [plugin-discovery.ts](../../src/runtime/plugin-discovery.ts)（`scanLocalPluginFiles`、`loadExternalPluginModule`、`loadDisabledPluginIds`）
  - [package-loader.ts](../../src/runtime/package-loader.ts)（`loadNpmPluginModule`、`lincode` 字段校验）
  - [plugin-validator.ts](../../src/runtime/plugin-validator.ts)（路径守卫、隔离边界静态检查、`tsc --noEmit` 单文件类型校验、服务冲突检查）
- **业务插件**：
  - [plugin-manager.ts](../../src/plugins/plugin-manager.ts)（`PluginManagerKey` 实现、`/plugins` 命令与弹窗、核心插件保护、外部插件挂载）
  - [plugin-builder/index.ts](../../src/plugins/plugin-builder/index.ts)（`scaffold_plugin`、`validate_plugin`、`mount_plugin` 工具）与 [plugin-builder/templates.ts](../../src/plugins/plugin-builder/templates.ts)（模板与契约摘要渲染）
- **测试文件**：
  - [plugin-discovery.test.ts](../../tests/unit/plugin-discovery.test.ts)
  - [npm-plugin-loader.test.ts](../../tests/unit/npm-plugin-loader.test.ts)
  - [creator-mode.test.ts](../../tests/unit/creator-mode.test.ts)
  - [build-mode.test.ts](../../tests/unit/build-mode.test.ts)
  - [maintenance.test.ts](../../tests/unit/maintenance.test.ts)
- **原厂插件保障与独立修复（`src/maintenance/`）**：
  - [profile.ts](../../src/maintenance/profile.ts)（产品隔离画像 `MaintenanceProductProfile` 与数据分类路径映射）
  - [repair.ts](../../src/maintenance/repair.ts)（`inspectFactoryPlugins`、`restoreFactoryPlugins`、`diagnoseSystem`、`repairSystem`）
  - [backup.ts](../../src/maintenance/backup.ts)（选择性备份、完整性校验、加密凭据封装与原子回滚恢复）
  - [factory-reset.ts](../../src/maintenance/factory-reset.ts)（三级恢复出厂设置与操作前预览）
  - [cli.ts](../../src/maintenance/cli.ts)（在插件加载前运行的独立 `lincode repair / backup / restore / reset` 入口）

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `PluginManagerKey`、接口 `PluginManagerService`（`services/runtime-ext.ts`）：`listPlugins`、`enablePlugin`、`disablePlugin`、`reloadPlugin`、`rescanLocalPlugins`、`mountExternalPlugin`。
  - `plugin-builder` 向 `ToolRegistryKey` 注册工具：`scaffold_plugin`、`validate_plugin`、`mount_plugin`。
- **消费**：`CommandRegistryKey`（注册 `/plugins`）、`DialogServiceKey`（可选，弹窗 UI）、`ToolRegistryKey`、`TaskPlanServiceKey`（可选，新建路径/Diff 追踪）。

## 4. 核心机制与不变量

1. **核心插件保护**：`CORE_PROTECTED_PLUGIN_IDS`（如运行时关键服务、TUI/命令入口）禁止通过 `/plugins` 禁用或卸载，防止系统锁死。
2. **热挂载前双重校验**：`mount_plugin` 必须先通过 `plugin-validator.ts`（工作区路径限制、禁止跨插件相对路径导入、严格 `tsc` 类型检查、服务冲突检测），再调用 `PluginManagerService.mountExternalPlugin` 事务性挂载或重载。
3. **工具权限联动**：动态挂载的插件工具会记录在 `ManagedPluginRecord.tools` 中，在 `Build` 模式下自动受 `policy-mode` 权限档位统一管控，`Plan` 模式下严格拦截。
4. **状态文件懒落盘**：仅当用户显式开启/禁用插件时才写入 `.lincode/plugins-state.json`，避免空项目产生多余文件。

## 5. 局部验证命令

```powershell
node --test tests/unit/plugin-discovery.test.ts tests/unit/npm-plugin-loader.test.ts tests/unit/creator-mode.test.ts tests/unit/build-mode.test.ts
npm.cmd run typecheck
```
