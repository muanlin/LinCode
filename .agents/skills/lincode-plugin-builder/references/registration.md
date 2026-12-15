# 插件装配与校验

外部插件只从公共 SDK 导入契约和 `ServiceKey`，不导入其他插件内部实现。检查 `PLUGIN_API_VERSION` 和所需服务键时，可用 `inspect_plugin_contracts`。

- 声明 `requires`、`optionalRequires` 或 DSH 的 `inject`。在 `activate` 内用 `ctx.provide` 落实 `provides`。
- 注册项、监听和句柄在取得时用 `ctx.onDispose` 或 `ctx.effect` 登记清理。用 `validateConfig` 在运行时检查字段并处理默认值。
- 新建插件可用 `scaffold_plugin` 指定 `targetPath`、`pluginId`、`style` 和 `kind`。工作区插件位于 `.lincode/plugins/*.ts`。需要热加载时可选 `autoMount: true`，或使用 `validate_plugin` 和 `mount_plugin`。插件开关见 `/plugins`，持久配置见 `configs/*.json` 或 `configs/*.yaml`。
- 新增内置插件在 [createBuiltinCatalog](../../../../src/catalog.ts) 注册，核对[启动入口](../../../../src/bootstrap.ts)和服务契约的向后兼容性。
