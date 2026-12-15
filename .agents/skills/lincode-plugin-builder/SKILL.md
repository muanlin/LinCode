---
name: lincode-plugin-builder
description: Use when creating or porting a LinCode plugin, changing plugin contracts, or reviewing plugin registration, dependencies and lifecycle cleanup.
---

# LinCode 插件构建与移植

在 LinCode 交互环境中写入需处于 Build 模式。直接维护仓库时遵守当前工具的写入权限。

- 新建插件或热加载时查阅[开发指南](../../../docs/PLUGIN_BUILDING_GUIDE.md)和[装配说明](references/registration.md)。
- 修改接口、配置或生命周期时核对[插件契约](../../../docs/PLUGIN_CONTRACT.md)、[公共 SDK](../../../src/sdk.ts) 和[服务键](../../../src/contracts/services.ts)。
- 移植 DeepSeek Harness、Cordis 或 OpenCode 插件时参照[迁移对照表](references/migration-mapping.md)。
- 内置插件注册和兼容性见[装配说明](references/registration.md)。按[贡献规范](../../../CONTRIBUTING.md)验证本次改动。

保持插件隔离、依赖声明、资源清理及配置校验，不绕过 `PolicyServiceKey` 和路径守卫。
