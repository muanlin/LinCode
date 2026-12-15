# 07 · 权限策略、模式与审批

## 1. 职责与边界

- **负责**：`Plan` / `Build` 运行模式管理（默认 `build` 模式，`ModeServiceKey`）、四档权限策略（`ask` / `auto-safe` / `allow-all` / `deny-all`，`PermissionServiceKey`；`auto-safe` 仅自动放行查询类 git 命令、测试命令等无副作用的只读命令）、工具调用决策评估（`PolicyServiceKey`；`web_fetch` 除 `allow-all` 外均需审批）以及审批端口实现（`ApprovalPortKey`：默认拒绝或 TUI 交互审批弹窗 + 会话级审批记忆）。
- **不负责**：工具本身的参数校验与具体执行（见 `06-tools-and-sandbox.md`）、TUI 浮层渲染细节（见 `09-tui-cli-and-commands.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **插件实现**：
  - [mode-manager.ts](../../src/plugins/mode-manager.ts)（`ModeServiceKey` 实现、`Plan` / `Build` 切换与命令）
  - [policy-mode.ts](../../src/plugins/policy-mode.ts)（`PolicyServiceKey` + `PermissionServiceKey` 实现、动态插件工具权限统一管控）
  - [policy-local.ts](../../src/plugins/policy-local.ts)（本地基础策略）
  - [policy-readonly.ts](../../src/plugins/policy-readonly.ts)（只读演示策略）
  - [approval-tui.ts](../../src/plugins/approval-tui.ts)（`ApprovalPortKey` 交互实现、事件总线转发至 TUI 与会话级记忆）
  - [approval-deny.ts](../../src/plugins/approval-deny.ts)（非交互环境默认拒绝）
- **相关辅助与测试**：
  - [approval-hash.ts](../../src/tools/approval-hash.ts)（`computeArgsHash` 参数摘要）
  - [files-write-approval.test.ts](../../tests/unit/files-write-approval.test.ts)
  - [build-mode.test.ts](../../tests/unit/build-mode.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `ModeServiceKey`、接口 `ModeService`（`services/runtime-ext.ts`）
  - `PermissionServiceKey`、接口 `PermissionService`（`services/runtime-ext.ts`）
  - `PolicyServiceKey`、接口 `PolicyService`（`services/core.ts`）
  - `ApprovalPortKey`、接口 `ApprovalPort` / `ApprovalRequest` / `ApprovalUiEvent`（`services/core.ts`）
- **消费**：`PluginManagerKey`（可选，查询动态插件工具归属）、`CommandRegistryKey`（注册 `/mode`、`/perm` 等命令）。

## 4. 核心机制与不变量

1. **安全默认拒绝（Fail-Closed）**：`PolicyService` 缺失或抛异常时必须返回 `deny`；无交互 `ApprovalPort` 时所有 `ask` 必须退化为拒绝，绝不由模型自行授予权限。
2. **Plan 模式硬边界**：`Plan` 模式下禁止一切写文件、改配置、危险 Shell 或 `mount_plugin` 等变更操作。
3. **提权与删除强制确认**：`ApprovalKind` 为 `"escalation"` 或 `"delete"`（且 `requireExplicitConfirm: true`）时，即使已缓存过普通审批记忆也必须强制弹窗确认。

应用的可信基础配置可通过 `policy-mode.additionalReadOnlyTools`、`additionalBuildTools` 扩充工具名单。原有 `readOnlyTools` 和 `buildTools` 可覆盖默认名单。只读权限由可信名单授予。Build 工具根据当前权限档位执行或申请审批。`protectedSourceDirs` 可保护源码目录及配置文件，文件工具修改受保护路径或删除其父目录时会被拒绝。

默认只读名单覆盖 `glob` / `grep` / `read_document` / `rag_search` / `list_subagents` / `session_list` / `session_search` / `discover_tools` / `read_tool_output` / `list_jobs` / `job_output` / `wait_for_job` 等无副作用工具；`kill_job` 与 `run_command` 同属 Build 工具。`policy-local` 作为历史策略保留，只读名单已与 `policy-mode` 同步，`kill_job` 等写类工具仍受审批控制。

4. **声明式权限规则**：`permissionRules` 按「工具名通配 + 可选的路径 / 命令前缀 / 地址前缀」匹配，`deny` 优先，`ask` 强制逐次确认，`allow` 免除审批提示但不解除 Plan 模式、严格拦截档位与删除 / 提权的明确确认（配置示例见 [CONFIGURATION.md 第 5 节](../CONFIGURATION.md#5-声明式权限规则与先读后改)）。
5. **先读后改**：`requireReadBeforeEdit`（默认开启）要求覆盖、编辑、删除已有文件前必须先用 `read_file` 读取过它；文件在读取后被外部改动时拒绝修改并提示重新读取。读取与工具写入成功的结果记录在内存中（[file-observation.ts](../../src/tools/file-observation.ts)），切换会话后清空。

复制、移动与比对同时检查源和目标；批量建目录检查每一个 `paths` 成员，批量复制、移动检查全部 `items` 及所有目录后代（含映射后的目标路径）。任一路径命中拒绝或询问规则即生效，放行规则须覆盖全部路径。优先级为拒绝、逐次确认、放行。默认移动前须成功读取源文件，也可先调用 `file_info` 并设置 `sha256: true` 校验二进制文件。摘要校验仅用于移动。移动目录时，先读后改要求适用于每一个源文件，不能以读取目录代替。移动的所有源路径按删除策略判断，需明确确认时一次列出整批源和目标。审批期间如源清单发生变化则中止，不自动纳入新文件。

## 5. 局部验证命令

```powershell
node --test tests/unit/files-write-approval.test.ts tests/unit/build-mode.test.ts
npm.cmd run typecheck
```
