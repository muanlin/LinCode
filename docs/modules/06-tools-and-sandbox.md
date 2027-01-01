# 06 · 工具体系、沙箱与 MCP

## 1. 职责与边界

- **负责**：`ToolRegistry` 注册表与 `ToolExecutor` 统一执行流水线（工具别名与入参修复 → JSON Schema 校验 → 权限评估/审批 → `PreToolUse` / `PostToolUse` 钩子 → 执行 → 输出裁剪与密钥脱敏 → 派发 `agent:tool:result`）、内置文件/代码搜索/计算器/Shell/交互提问工具（`tool-question`）、联网工具 v2.0（`tool-web`：`web_search` 支持 Tavily/Exa/Serper/Brave/Bocha/Jina/SearXNG/DDG/DDG Lite/Bing RSS 多引擎自动降级、并发多查询 RRF 融合、域名/时效/主题/深度参数与 LRU+TTL 缓存；`web_fetch` 支持 `extractMain`、分页与缓存复用；`web_find_in_page` 纯本地缓存页内检索；抓取默认需审批，并拒绝本机、内网、云元数据地址与带账号密码的地址）、原生 Git 工作流（`tool-git`：`git_status`/`git_diff`/`git_log`/`git_blame`/`git_branch`/`git_commit`/`git_stash`/`git_worktree`）、GitHub 协作（`tool-github`）、SKILL.md 技能包（`agent-skills`）、跨会话持久化记忆（`agent-memory`）、LSP 代码智能 v1.2（`tool-lsp`：新增 `outline` 与 `workspace_symbols` 静态回退）、后台命令任务（`run_command` 超时转后台，`job_output` / `wait_for_job` 查询等待，`list_jobs` 列举，`kill_job` 终止，完整输出写入 `.lincode/jobs/`）、循环守卫（`loop-guard`：相同参数连续重复调用时提醒模型）与就近指令提示（`context-nested-rules`：读写子目录文件时提示该目录的 `AGENTS.md`）、混合检索（`rag-basic`：BM25 + 向量相似度 + RRF 融合）、L1/L2/L3 执行沙箱（`sandbox-local` / `sandbox-docker` / `sandbox-remote`）、C 扩展桥接（`tool-native-c`）、声明式生命周期钩子（`hooks` + `/hooks`）、路径与命令安全守卫以及 MCP 客户端适配 v1.1（Stdio `env` 透传、图像/资源富输出 `defineRichTool`、`annotations.readOnlyHint`、Streamable HTTP·SSE 传输、自动重连、Tools / Resources / Prompts 与 `/mcp`（含 `ping` 探活））。
- **不负责**：权限策略判定规则与用户交互审批 UI（见 `07-policy-and-approval.md`）。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **契约与基础工具库**：
  - [tool.ts](../../src/contracts/tool.ts)（`ToolDefinition`、`ToolCall`、`ToolResult`、`ToolContext`）
  - [schema-validator.ts](../../src/tools/schema-validator.ts)（执行前轻量 JSON Schema 校验）
  - [path-guard.ts](../../src/core/path-guard.ts)（工作区边界与路径穿越防护）
  - [command-guard.ts](../../src/tools/command-guard.ts)（命令审计与 `cmd`/`powershell`/`bash`/`env` 等包装器递归解析）
  - [approval-hash.ts](../../src/tools/approval-hash.ts)、[diff.ts](../../src/tools/diff.ts)、[atomic-write.ts](../../src/tools/atomic-write.ts)（原子写盘、覆写前 `.lincode/file-backups/` 滚动备份、残缺/截断内容守卫与 `.lincode/interrupted-writes/` 草稿抢救）
  - [sandbox-local.ts](../../src/tools/sandbox-local.ts)（L1 环境变量白名单、进程树回收）
- **工具实现与插件**：
  - [calculator.ts](../../src/tools/calculator.ts)、[code-search.ts](../../src/tools/code-search.ts)、[shell-exec.ts](../../src/tools/shell-exec.ts)、[shell-jobs.ts](../../src/tools/shell-jobs.ts)
  - [glob-match.ts](../../src/core/glob-match.ts)（`{a,b}` 花括号、`**`、字符类通配符，供权限规则与代码搜索共用）
  - [files-read.ts](../../src/tools/files-read.ts)、[files-edit.ts](../../src/tools/files-edit.ts)、[files-write.ts](../../src/tools/files-write.ts)、[files-delete.ts](../../src/tools/files-delete.ts)
  - [document.ts](../../src/tools/document.ts)、[document-pdf.ts](../../src/tools/document-pdf.ts)、[document-office-com.ts](../../src/tools/document-office-com.ts)（配合 `src/core/{zip-archive,ooxml}.ts` 实现 `.docx`/`.xlsx`/`.pptx`/`.pdf` 分层文档引擎）
  - [native-bridge.ts](../../src/tools/native-bridge.ts)、[mcp-transport.ts](../../src/tools/mcp-transport.ts)（Stdio + Streamable HTTP/SSE 传输与指数退避重连）、`src/rag/{bm25-index,vector-embedder,hybrid-index,eval}.ts`
  - 插件入口：[tools.ts](../../src/plugins/tools.ts)、[hooks.ts](../../src/plugins/hooks.ts)、`src/plugins/tool-*.ts`（含 [tool-question.ts](../../src/plugins/tool-question.ts)、[tool-document.ts](../../src/plugins/tool-document.ts)、[tool-native-c.ts](../../src/plugins/tool-native-c.ts)）、[rag-basic.ts](../../src/plugins/rag-basic.ts)、`src/plugins/sandbox-*.ts`、[mcp-client.ts](../../src/plugins/mcp-client.ts)
- **测试文件**：
  - [tools-executor.test.ts](../../tests/unit/tools-executor.test.ts)、[hooks.test.ts](../../tests/unit/hooks.test.ts)、[tool-schema.test.ts](../../tests/unit/tool-schema.test.ts)、[command-guard.test.ts](../../tests/unit/command-guard.test.ts)、[sandbox.test.ts](../../tests/unit/sandbox.test.ts)、[sandbox-remote.test.ts](../../tests/unit/sandbox-remote.test.ts)
  - [files-read.test.ts](../../tests/unit/files-read.test.ts)、[files-write-approval.test.ts](../../tests/unit/files-write-approval.test.ts)、[dev-tools.test.ts](../../tests/unit/dev-tools.test.ts)、[document-engine.test.ts](../../tests/unit/document-engine.test.ts)
  - [rag-basic.test.ts](../../tests/unit/rag-basic.test.ts)、[rag-hybrid-eval.test.ts](../../tests/unit/rag-hybrid-eval.test.ts)、[native-c-bridge.test.ts](../../tests/unit/native-c-bridge.test.ts)
  - [external-and-mcp.test.ts](../../tests/integration/external-and-mcp.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：
  - `ToolRegistryKey`、接口 `ToolRegistry`（`services/core.ts`）
  - `ToolExecutorKey`、接口 `ToolExecutor`（`services/core.ts`）
  - `read_file` 按行分页：`offset`（起始行，从 1 开始）/ `limit`（行数，默认上限 2000）/ `maxBytes`（单页字节上限，默认 50 KiB），输出带行号，超长行截断显示，二进制与非 UTF-8 文件拒绝读取
  - `SandboxServiceKey`、接口 `SandboxService`（`services/runtime-ext.ts`）
- **消费**：`PolicyServiceKey`（执行前策略复核）、`ApprovalPortKey`（需审批时请求人类确认）、`HookServiceKey`（可选，在策略放行后执行声明式 `PreToolUse` / `PostToolUse` 钩子）、`TaskPlanServiceKey`（可选，写入/编辑后记录 Diff）。

### 工作区文件管理

| 插件 | 工具 | 参数与行为 |
| --- | --- | --- |
| `tool-files-read` | `file_info` | `path` 返回类型、修改时间及文件字节数。设置 `sha256: true` 可流式计算文件摘要。 |
| `tool-files-read` | `compare_files` | 比较 `path` 与 `targetPath` 的大小和 SHA-256，返回 `identical` 和两个文件各自的大小。 |
| `tool-files-write` | `create_directory` | 递归建目录。使用 `path` 或批量 `paths`，已有目录保留内容。 |
| `tool-files-write` | `copy_file` | 复制普通文件或整个目录（含二进制文件及空目录）。 |
| `tool-files-write` | `move_file` | 移动或重命名文件或目录；先在同一文件系统独占创建目录和文件硬链接，再逐项移除源名称。 |

`tool-files-write` 省略 `config.enabledTools` 时注册上述三种工具和 `write_file`。可信宿主可用 `{"enabledTools":["copy_file","create_directory"]}` 限定工具。空数组不注册；未知或重复名称会使配置校验失败。

- 单项：`copy_file({"path":"assets/logo.png","targetPath":"output/logo.png"})` 或 `move_file({"path":"draft","targetPath":"archive/draft"})`。
- 批量：`copy_file({"items":[{"path":"assets","targetPath":"backup/assets"},{"path":"notes.txt","targetPath":"backup/notes.txt"}]})`。`move_file` 的参数相同。建目录用 `create_directory({"paths":["draft/a","draft/b"]})`。单项和批量参数互斥，数组不能为空。
- 以上工具只接受工作区相对路径，不允许绝对路径、`..`、工作区根目录、状态目录、敏感路径、符号链接或目录联接。自动创建父目录；复制、移动目标必须是不存在的完整新路径。拒绝目标落在源目录内、目标互相嵌套或重叠、移动源互相嵌套或重叠。
- 先预检整批和所有后代，失败不开始写入。实际执行不是文件系统事务：中途出错会报告已处理项数和中止路径。移动时若创建目标阶段失败，源名称仍在，部分目标可能与源共享硬链接；请先复核再处理，不要直接编辑残留副本。读取和审批要求见[权限策略](07-policy-and-approval.md)。启用参数修复时可用别名 `stat_file`、`mkdir`、`rename_file`。

### 代码搜索、批量编辑与后台任务

- `glob` / `grep`：复用 `src/core/glob-match.ts`（支持 `{a,b}`、`**`、`?`、字符类），自动跳过 `.git`、`node_modules`、`dist`、`.lincode`、`.venv`、`__pycache__`、`target`、`build`、`coverage`、`.next`、`out`，解析工作区根 `.gitignore`（支持目录规则与 `!` 否定），并透传 `AbortSignal` 支持取消；敏感路径与越界防线保持不变。
- `edit_file`：保留 `target` / `replacement` / `replaceAll` 单点模式，新增互斥的 `edits: Array<{target, replacement, replaceAll?}>` 批量模式。全部编辑按顺序在内存中预演，任一处（含未知字段、空数组、重复匹配）失败则整批中止不写盘，全部成功后单次原子写盘并生成合并 Unified Diff；匹配失败时返回最相近行号片段提示。审批预览同步支持 `edits`。
- `list_jobs`（只读）：列出当前全部后台任务的 `jobId`、`command`、`status`、`startedAt`、`exitCode`、`logPath`。
- `kill_job`（写类，Build 模式 / `auto-safe` 下可免审批终止本会话自建任务）：按 `jobId` 终止运行中的后台任务并返回最新状态；对已结束任务调用是幂等的。

## 4. 核心机制与不变量

`discover_tools` 仅搜索当前注册表。查询先按完整工具名、完整短语排序，再按空白分隔的不同关键词命中数降序返回，最多 20 项。发现工具不改变执行权限。

1. **统一执行流水线**：所有模型工具（含内置、MCP、动态插件）必须经过 `ToolExecutor`：`Schema 校验` → `PolicyService.evaluate` → `ApprovalPort`（如需） → `HookService.runPreToolUse` → `tool.execute`（默认 60s 超时） → `HookService.runPostToolUse` → `头尾保留输出截断`。声明式 `hooks` 可追加阻断但绝不可绕过或覆盖 `PolicyService` 拒绝。
2. **执行前 Schema 校验**：非法参数在进入策略/审批前直接被 `schema-validator.ts` 拦截并返回结构化错误。
3. **安全删除与包装器审计**：`delete_path` 对高危/未命中目录硬阻止；`run_command` 递归拆解 `cmd /c`、`powershell -Command`、`bash -c`、`env` 等包装器，防止绕过删除审计。
4. **后台任务可观测与可终止**：后台任务结束（完成 / 失败 / 被终止）时通过 `ShellJobRegistry.onFinished` 通知模型下一步；`list_jobs` / `job_output` / `wait_for_job` 始终只读，`kill_job` 与 `run_command` 同属 Build 工具，受权限策略与审批控制。
5. **声明式展示契约与实时进度**：`ToolMetadata.presentation` 支持声明 `visibility`（`"primary" | "secondary" | "plumbing"`）、`category`、`label`、`targetKeys` 与 `formatStart` / `formatEnd` 钩子（异常隔离不影响主循环）；内置 `discover_tools` / `read_tool_output` / `update_plan` 标为 `"plumbing"`。长耗时工具可通过 `lincode/sdk` 导出的 `reportToolProgress({ stage, message, current, total, percent })` 上报实时进度（基于 `AsyncLocalStorage`，内置 250ms 节流与去重），经 `agent:tool:progress` 瞬态广播，不落盘 JSONL。

## 5. 局部验证命令

```powershell
node --test tests/unit/tools-executor.test.ts tests/unit/tool-schema.test.ts tests/unit/command-guard.test.ts tests/unit/sandbox.test.ts tests/unit/files-read.test.ts tests/unit/files-write-approval.test.ts tests/unit/dev-tools.test.ts
npm.cmd run typecheck
```
