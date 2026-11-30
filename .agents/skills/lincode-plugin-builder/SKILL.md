---
name: lincode-plugin-builder
description: >-
  Guide creating, porting (DeepSeek Harness / OpenCode), or modifying LinCode
  plugins and core contracts in Build mode. Use when building a new plugin,
  migrating an external plugin, or checking LinCode plugin lifecycle rules.
---

# LinCode 插件构建与移植流程

在 Build 模式下创建、移植或修改 LinCode 插件时按本流程执行；修改前先核对是否处于 Build 模式（若在 Plan 模式，提示用户按 `Tab` 或执行 `/build` 切换）。

## 核心契约红线

- 外部插件仅从 `src/sdk.ts` 导入公共契约与 `ServiceKey`，禁止直接导入其他插件内部实现。
- 使用服务前必须在 `requires` / `optionalRequires`（或 DSH `inject`）声明；声明 `provides` 必须在 `activate` 内调用 `ctx.provide` 落实。
- 所有注册项、监听或句柄在取得时立即通过 `ctx.onDispose(...)` 或 `ctx.effect(...)` 登记清理。
- `validateConfig` 必须做运行时字段校验与默认值回退，不能只写类型断言。

## 构建或修改步骤

1. **核对契约**：调用 `inspect_plugin_contracts` 或查阅 [src/sdk.ts](../../src/sdk.ts) 与 [src/contracts/services.ts](../../src/contracts/services.ts)，确认 `PLUGIN_API_VERSION` 与所需 `ServiceKey`。
2. **生成或编辑代码**：
   - 新建插件优先调用 `scaffold_plugin`（指定 `targetPath`、`pluginId`、`style`、`kind`，可直接传 `autoMount: true` 一步热挂载，或在编辑完成后调用 `validate_plugin` + `mount_plugin` 热加载生效）。
   - 移植 DeepSeek Harness / Cordis 或 OpenCode 插件时，按需阅读 [迁移对照表](./references/migration-mapping.md)。
   - 修改内置插件（`src/plugins/*`）时，保持 `src/contracts/services.ts` 接口向后兼容；新增内置插件需同步注册到 `src/bootstrap.ts` 的 `createBuiltinCatalog`，并不得绕过 `PolicyServiceKey` 与 `path-guard`。
3. **装配与热加载**：放入 `.lincode/plugins/*.ts` 的插件可自动发现并通过 `validate_plugin` + `mount_plugin`（或 `/plugins`）在运行时热加载与开关；如需固定配置再写入 `configs/*.json` / `configs/*.yaml`。
4. **交付核验**：执行 `npm.cmd run typecheck` 与 `npm.cmd test`。
