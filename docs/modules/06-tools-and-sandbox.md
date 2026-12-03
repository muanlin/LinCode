# 06 · 工具体系、沙箱与 MCP

## 1. 职责与边界

- **负责**：`ToolRegistry` 注册表与 `ToolExecutor` 统一执行流水线（JSON Schema 校验 → 权限评估/审批 → `PreToolUse` / `PostToolUse` 钩子 → 执行 → 输出裁剪）、内置文件/代码搜索/计算器/Shell/交互提问工具（`tool-question`）、混合检索（`rag-basic`：BM25 + 向量相似度 + RRF 融合）、L1/L2/L3 执行沙箱（`sandbox-local` / `sandbox-docker` / `sandbox-remote`）、C 扩展桥接（`tool-native-c`）、声明式生命周期钩子（`hooks` + `/hooks`）、路径与命令安全守卫以及 MCP 客户端适配（Stdio / Streamable HTTP·SSE 传输、自动重连、Tools / Resources / Prompts 与 `/mcp`（含 `ping` 探活））。
- **不负责**：权限策略判定规则与用户交互审批 UI（见 `07-policy-and-approval.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **契约与基础工具库**：
  - [tool.ts](file:///e:/LinCode/src/contracts/tool.ts)（`ToolDefinition`、`ToolCall`、`ToolResult`、`ToolContext`）
  - [schema-validator.ts](file:///e:/LinCode/src/tools/schema-validator.ts)（执行前轻量 JSON Schema 校验）
  - [path-guard.ts](file:///e:/LinCode/src/tools/path-guard.ts)（工作区边界与路径穿越防护）
  - [command-guard.ts](file:///e:/LinCode/src/tools/command-guard.ts)（命令审计与 `cmd`/`powershell`/`bash`/`env` 等包装器递归解析）
  - [approval-hash.ts](file:///e:/LinCode/src/tools/approval-hash.ts)、[diff.ts](file:///e:/LinCode/src/tools/diff.ts)
  - [sandbox-local.ts](file:///e:/LinCode/src/tools/sandbox-local.ts)（L1 环境变量白名单、进程树回收）
- **工具实现与插件**：
  - [calculator.ts](file:///e:/LinCode/src/tools/calculator.ts)、[code-search.ts](file:///e:/LinCode/src/tools/code-search.ts)、[shell-exec.ts](file:///e:/LinCode/src/tools/shell-exec.ts)
  - [files-read.ts](file:///e:/LinCode/src/tools/files-read.ts)、[files-edit.ts](file:///e:/LinCode/src/tools/files-edit.ts)、[files-write.ts](file:///e:/LinCode/src/tools/files-write.ts)、[files-delete.ts](file:///e:/LinCode/src/tools/files-delete.ts)
  - [native-bridge.ts](file:///e:/LinCode/src/tools/native-bridge.ts)、[mcp-transport.ts](file:///e:/LinCode/src/tools/mcp-transport.ts)（Stdio + Streamable HTTP/SSE 传输与指数退避重连）、`src/rag/{bm25-index,vector-embedder,hybrid-index,eval}.ts`
  - 插件入口：[tools.ts](file:///e:/LinCode/src/plugins/tools.ts)、[hooks.ts](file:///e:/LinCode/src/plugins/hooks.ts)、`src/plugins/tool-*.ts`（含 [tool-question.ts](file:///e:/LinCode/src/plugins/tool-question.ts)、[tool-native-c.ts](file:///e:/LinCode/src/plugins/tool-native-c.ts)）、[rag-basic.ts](file:///e:/LinCode/src/plugins/rag-basic.ts)、`src/plugins/sandbox-*.ts`、[mcp-client.ts](file:///e:/LinCode/src/plugins/mcp-client.ts)
- **测试文件**：
  - [tools-executor.test.ts](file:///e:/LinCode/tests/unit/tools-executor.test.ts)、[hooks.test.ts](file:///e:/LinCode/tests/unit/hooks.test.ts)、[tool-schema.test.ts](file:///e:/LinCode/tests/unit/tool-schema.test.ts)、[command-guard.test.ts](file:///e:/LinCode/tests/unit/command-guard.test.ts)、[sandbox.test.ts](file:///e:/LinCode/tests/unit/sandbox.test.ts)、[sandbox-remote.test.ts](file:///e:/LinCode/tests/unit/sandbox-remote.test.ts)
  - [files-read.test.ts](file:///e:/LinCode/tests/unit/files-read.test.ts)、[files-write-approval.test.ts](file:///e:/LinCode/tests/unit/files-write-approval.test.ts)、[dev-tools.test.ts](file:///e:/LinCode/tests/unit/dev-tools.test.ts)
  - [rag-basic.test.ts](file:///e:/LinCode/tests/unit/rag-basic.test.ts)、[rag-hybrid-eval.test.ts](file:///e:/LinCode/tests/unit/rag-hybrid-eval.test.ts)、[native-c-bridge.test.ts](file:///e:/LinCode/tests/unit/native-c-bridge.test.ts)
  - [external-and-mcp.test.ts](file:///e:/LinCode/tests/integration/external-and-mcp.test.ts)

## 3. 契约接口速查（[services.ts](file:///e:/LinCode/src/contracts/services.ts)）

- **提供**：
  - `ToolRegistryKey`（L486），接口 `ToolRegistry`（L49–L54）
  - `ToolExecutorKey`（L487），接口 `ToolExecutor`（L56–L58）
  - `SandboxServiceKey`（L498），接口 `SandboxService`（L327–L330）
- **消费**：`PolicyServiceKey`（执行前策略复核）、`ApprovalPortKey`（需审批时请求人类确认）、`HookServiceKey`（可选，在策略放行后执行声明式 `PreToolUse` / `PostToolUse` 钩子）、`TaskPlanServiceKey`（可选，写入/编辑后记录 Diff）。

## 4. 核心机制与不变量

1. **统一执行流水线**：所有模型工具（含内置、MCP、动态插件）必须经过 `ToolExecutor`：`Schema 校验` → `PolicyService.evaluate` → `ApprovalPort`（如需） → `HookService.runPreToolUse` → `tool.execute` → `HookService.runPostToolUse` → `输出截断`。声明式 `hooks` 可追加阻断但绝不可绕过或覆盖 `PolicyService` 拒绝。
2. **执行前 Schema 校验**：非法参数在进入策略/审批前直接被 `schema-validator.ts` 拦截并返回结构化错误。
3. **安全删除与包装器审计**：`delete_path` 对高危/未命中目录硬阻止；`run_command` 递归拆解 `cmd /c`、`powershell -Command`、`bash -c`、`env` 等包装器，防止绕过删除审计。

## 5. 局部验证命令

```powershell
node --test tests/unit/tools-executor.test.ts tests/unit/tool-schema.test.ts tests/unit/command-guard.test.ts tests/unit/sandbox.test.ts tests/unit/files-read.test.ts tests/unit/files-write-approval.test.ts tests/unit/dev-tools.test.ts
npm.cmd run typecheck
```
