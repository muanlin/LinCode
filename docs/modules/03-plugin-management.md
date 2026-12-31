# 03 · 插件管理、发现与系统维护

## 1. 职责与边界

- **负责**：`.lincode/plugins/*.ts` 及子目录 `index.ts` 自动发现、npm 包插件加载（`package-loader.ts`）、`.lincode/plugins-state.json` 开关状态懒持久化、`/plugins` 管理弹窗与命令、以及原厂插件诊断修复、备份恢复与环境自检（`src/maintenance/`）。
- **不负责**：微内核调度本身（见 `01-runtime.md`）、`ModeServiceKey` 状态管理与工具权限执行（见 `07-policy-and-approval.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **运行时发现与校验**：
  - [plugin-discovery.ts](../../src/runtime/plugin-discovery.ts)（`scanLocalPluginFiles`、`loadExternalPluginModule`、`loadDisabledPluginIds`）
  - [package-loader.ts](../../src/runtime/package-loader.ts)（`loadNpmPluginModule`、`lincode` 字段校验）
- **业务插件**：
  - [plugin-manager.ts](../../src/plugins/plugin-manager.ts)（`PluginManagerKey` 实现、`/plugins` 命令与弹窗、核心插件保护、外部插件挂载）
- **测试文件**：
  - [plugin-discovery.test.ts](../../tests/unit/plugin-discovery.test.ts)
  - [npm-plugin-loader.test.ts](../../tests/unit/npm-plugin-loader.test.ts)
  - [build-mode.test.ts](../../tests/unit/build-mode.test.ts)
  - [maintenance.test.ts](../../tests/unit/maintenance.test.ts)
  - [doctor.test.ts](../../tests/unit/doctor.test.ts)
- **原厂插件保障与独立修复（`src/maintenance/`）**：
  - [profile.ts](../../src/maintenance/profile.ts)（产品隔离画像 `MaintenanceProductProfile` 与数据分类路径映射）
  - [repair.ts](../../src/maintenance/repair.ts)（`inspectFactoryPlugins`、`restoreFactoryPlugins`、`diagnoseSystem`、`repairSystem`）
  - [backup.ts](../../src/maintenance/backup.ts)（选择性备份、完整性校验、加密凭据封装与原子回滚恢复）
  - [factory-reset.ts](../../src/maintenance/factory-reset.ts)（三级恢复出厂设置与操作前预览）
  - [cli.ts](../../src/maintenance/cli.ts)（在插件加载前运行的独立 `lincode repair / backup / restore / reset` 入口）

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `PluginManagerKey`、接口 `PluginManagerService`（`services/runtime-ext.ts`）：`listPlugins`、`enablePlugin`、`disablePlugin`、`reloadPlugin`、`rescanLocalPlugins`、`mountExternalPlugin`。
- **消费**：`CommandRegistryKey`（注册 `/plugins`）、`DialogServiceKey`（可选，弹窗 UI）。

## 4. 核心机制与不变量

1. **核心插件保护**：`CORE_PROTECTED_PLUGIN_IDS`（如运行时关键服务、TUI/命令入口）禁止通过 `/plugins` 禁用或卸载，防止系统锁死。
2. **工具权限联动**：动态挂载的插件工具会记录在 `ManagedPluginRecord.tools` 中，在 `Build` 模式下自动受 `policy-mode` 权限档位统一管控，`Plan` 模式下严格拦截。
3. **状态文件懒落盘**：仅当用户显式开启/禁用插件时才写入 `.lincode/plugins-state.json`，避免空项目产生多余文件。

## 5. 局部验证命令

```powershell
node --test tests/unit/plugin-discovery.test.ts tests/unit/npm-plugin-loader.test.ts tests/unit/build-mode.test.ts tests/unit/maintenance.test.ts tests/unit/doctor.test.ts
npm.cmd run typecheck
```
