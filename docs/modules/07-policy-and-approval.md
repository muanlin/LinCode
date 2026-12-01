# 07 · 权限策略、模式与审批

## 1. 职责与边界

- **负责**：`Plan` / `Build` 运行模式管理（`ModeServiceKey`）、四档权限策略（`ask` / `auto-safe` / `allow-all` / `deny-all`，`PermissionServiceKey`）、工具调用决策评估（`PolicyServiceKey`）以及审批端口实现（`ApprovalPortKey`：默认拒绝或 TUI 交互审批弹窗 + 会话级审批记忆）。
- **不负责**：工具本身的参数校验与具体执行（见 `06-tools-and-sandbox.md`）、TUI 浮层渲染细节（见 `09-tui-cli-and-commands.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **插件实现**：
  - [mode-manager.ts](file:///e:/LinCode/src/plugins/mode-manager.ts)（`ModeServiceKey` 实现、`Plan` / `Build` 切换与命令）
  - [policy-mode.ts](file:///e:/LinCode/src/plugins/policy-mode.ts)（`PolicyServiceKey` + `PermissionServiceKey` 实现、动态插件工具权限统一管控）
  - [policy-local.ts](file:///e:/LinCode/src/plugins/policy-local.ts)（本地基础策略）
  - [policy-readonly.ts](file:///e:/LinCode/src/plugins/policy-readonly.ts)（只读演示策略）
  - [approval-tui.ts](file:///e:/LinCode/src/plugins/approval-tui.ts)（`ApprovalPortKey` 交互实现、事件总线转发至 TUI 与会话级记忆）
  - [approval-deny.ts](file:///e:/LinCode/src/plugins/approval-deny.ts)（非交互环境默认拒绝）
- **相关辅助与测试**：
  - [approval-hash.ts](file:///e:/LinCode/src/tools/approval-hash.ts)（`computeArgsHash` 参数摘要）
  - [files-write-approval.test.ts](file:///e:/LinCode/tests/unit/files-write-approval.test.ts)
  - [build-mode.test.ts](file:///e:/LinCode/tests/unit/build-mode.test.ts)

## 3. 契约接口速查（[services.ts](file:///e:/LinCode/src/contracts/services.ts)）

- **提供**：
  - `ModeServiceKey`（L495），接口 `ModeService`（L332–L338）
  - `PermissionServiceKey`（L496），接口 `PermissionService`（L340–L346）
  - `PolicyServiceKey`（L485），接口 `PolicyService`（L23–L25）
  - `ApprovalPortKey`（L484），接口 `ApprovalPort`（L39–L41）、`ApprovalRequest`（L29–L37）、`ApprovalUiEvent`（L43–L47）
- **消费**：`PluginManagerKey`（可选，查询动态插件工具归属）、`CommandRegistryKey`（注册 `/mode`、`/perm` 等命令）。

## 4. 核心机制与不变量

1. **安全默认拒绝（Fail-Closed）**：`PolicyService` 缺失或抛异常时必须返回 `deny`；无交互 `ApprovalPort` 时所有 `ask` 必须退化为拒绝，绝不由模型自行授予权限。
2. **Plan 模式硬边界**：`Plan` 模式下禁止一切写文件、改配置、危险 Shell 或 `mount_plugin` 等变更操作。
3. **提权与删除强制确认**：`ApprovalKind` 为 `"escalation"` 或 `"delete"`（且 `requireExplicitConfirm: true`）时，即使已缓存过普通审批记忆也必须强制弹窗确认。

## 5. 局部验证命令

```powershell
node --test tests/unit/files-write-approval.test.ts tests/unit/build-mode.test.ts
npm.cmd run typecheck
```
