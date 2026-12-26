# LinCode Agent 能力升级开发方案与进度跟踪

本文档固化 LinCode 的核心工程升级方案，作为后续分阶段实施的唯一设计依据与进度台账。

---

## 一、全局设计原则与架构不变量

1. **前缀不可变原则（Cache-First）**：所有跨步/跨回合变化的提示内容只能追加到最新非助手消息末尾，严禁修改或前置插入静态 System Prompt 与历史前缀。
2. **契约先于实现**：任何新增 `ServiceKey` 必须同步导出至 `src/sdk.ts`、`src/runtime/dsh-compat.ts` 与 `src/plugins/plugin-builder/templates.ts`，持续通过 `tests/contracts/architecture-boundaries.test.ts`。
3. **安全边界零降级**：新增外部加速工具（如 `rg`）、多文件补丁（`apply_patch`）、规则学习（`policy-mode`）与 `git worktree` 一律受 `src/core/path-guard.ts` 与 `PolicyServiceKey` 约束。
4. **渐进增强 + 离线零依赖兜底**：`rg`、LSP 服务、`git` 均采用“检测到即加速，不可用则无痛回退纯 Node.js 实现”，所有测试保持 100% 离线确定性。
5. **代码纪律**：严格 TypeScript（零 `any`）、零新增第三方运行时依赖、不破坏现有 `lincode/sdk` 与已有测试。

---

## 二、进度跟踪总表

| 里程碑 | 标题 | 阶段 | 状态 | 核心文件 | 验证备注 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **M1** | Prompt Cache 静态/动态分离与协议级缓存支持 | Phase 1 (P0) | `done` | `src/contracts/model.ts`, `src/contracts/services/core.ts`, `src/plugins/agent-instructions.ts`, `src/plugins/agent-loop.ts`, `src/model/{anthropic-provider,openai-compatible-provider,provider-factory,model-store}.ts` | `typecheck` 通过，全量 `npm test` 538/538 通过（新增 `prompt-cache.test.ts` 3/3 与 Anthropic 缓存断点/用量单测） |
| **M2** | 编辑后自动回显 LSP / 语法诊断闭环 | Phase 1 (P0) | `done` | `src/contracts/services/agent-ext.ts`, `src/tools/{lsp-client,post-edit-diagnostics,files-edit,files-write}.ts`, `src/plugins/{tool-lsp,tool-files-edit,tool-files-write}.ts` | `typecheck` 通过，全量 `npm test` 542/542 通过（含 `architecture-boundaries` 与新增 `post-edit-diagnostics.test.ts` 4/4） |
| **M3** | 细粒度审批 UX：按前缀/路径一键记住规则 | Phase 1 (P0) | `done` | `src/contracts/services/core.ts`, `src/sdk.ts`, `src/tools/permission-rules.ts`, `src/plugins/{approval-tui,policy-mode}.ts`, `src/plugins/cli-tui/index.ts`, `src/web/{approval-bridge,api-router}.ts`, `src/web/public/prompt-dock.js` | `typecheck` 通过，全量 `npm test` 546/546 通过（含 `web-ui-e2e` 与新增 `permission-rules-ux.test.ts` 4/4） |
| **M4** | `ripgrep` 优先检索引擎 + Shell 大输出落盘 | Phase 1 (P0) | `done` | `src/tools/{code-search,shell-exec}.ts`, `src/plugins/{tool-code-search,tool-shell}.ts` | `typecheck` 通过，全量 `npm test` 549/549 通过（含本机 `rg` 实测、`.gitignore` 二次校验与 `search-and-shell-ux.test.ts` 3/3） |
| **M5** | 回合中途实时纠偏（Mid-turn Steering Queue） | Phase 2 (P1) | `done` | `src/contracts/{services/core,events}.ts`, `src/plugins/agent-loop.ts`, `src/plugins/cli-tui/{input,index}.ts`, `src/plugins/web-ui.ts`, `src/web/api-router.ts`, `src/web/public/app.js` | `typecheck` 通过，定向测试 89/89 通过（含新增 `midturn-steering.test.ts` 2/2、`agent-loop`、`cli-tui`、`web-ui-e2e`） |
| **M6** | 原生 `SKILL.md` 渐进式技能插件 | Phase 2 (P1) | `pending` | `src/plugins/skills.ts`（新增） | - |
| **M7** | 模型分层路由 + 预置专职子代理 + `git worktree` 隔离 | Phase 2 (P1) | `pending` | `src/contracts/services/runtime-ext.ts`, `src/plugins/model-manager/index.ts`, `src/plugins/subagent.ts` | - |
| **M8** | `apply_patch` 多文件补丁工具 + 压缩后活跃文件重水合 | Phase 2 (P1) | `pending` | `src/tools/apply-patch.ts`, `src/plugins/tool-apply-patch.ts`, `src/plugins/compaction-basic.ts` | - |
| **P2** | OS 内核级沙箱 / 影子 Git `/rewind` / Responses API | Phase 3 (P2) | `pending` | 预留架构方向，暂不纳入本批 | - |

---

## 三、Phase 1（P0）详细设计

### M1 · Prompt Cache 静态/动态分离与协议级缓存支持

- **契约变更**：
  - `src/contracts/model.ts`：`ChatMessage.ephemeral?: boolean`、`ModelUsage.cacheCreationTokens?: number`、`ModelRequest.{cacheKey, enablePromptCache}`、`ModelProviderConfig.supportsPromptCacheKey?: boolean`。
  - `src/contracts/services/core.ts`：`AgentInstructionInput.placement?: "static" | "ephemeral"`、`AgentInstructionContributor.placement?: "static" | "ephemeral"`。
- **静态前缀 vs 动态尾注**：
  - `src/plugins/agent-instructions.ts`：支持按 `input.placement` 过滤贡献者（未声明时默认 `"ephemeral"`；不传 `input.placement` 时保持全量返回向后兼容）。
  - `src/plugins/agent-loop.ts`：静态 `system`（`modePrompt`、`toolProjection`、`workspaceInstructions`、`baseSystemMsgs`、`placement: "static"` 指令）固定在头部；动态提示（`TaskPlan`、`atFileContext`、`restoredHint`、`workspaceDeltaHint`、`emptyReplyHint`、`steeringHint`、`budgetRunwayHint`、`budgetWrapupHint`、`placement: "ephemeral"` 指令）标记 `ephemeral: true` 追加在对话末尾，同时传递 `cacheKey: activeSessionId` 与 `enablePromptCache: true`。
- **Anthropic 3 断点缓存**：
  - `serializeAnthropicRequestBody` 分离 `ephemeral: true` 系统消息为尾注 `<system-reminder>` 追加到末尾 `user` 消息，不污染顶层 `system`。
  - `sendRequest` 在 `enablePromptCache !== false` 时对 `system`（断点 #1）、末尾 tool（断点 #2）、末尾非 `<system-reminder>` 的 `user` 内容块（断点 #3）附加 `cache_control: { type: "ephemeral" }`。
  - `complete()` 与 `completeStream()` 解析 `cache_read_input_tokens` → `cachedPromptTokens`、`cache_creation_input_tokens` → `cacheCreationTokens`，并将 `promptTokens` 计为 `input_tokens + cache_read + cache_creation`。
- **OpenAI 兼容层**：
  - `serializeOpenAIMessages` 将 `ephemeral: true` 系统消息折叠为 `<system-reminder>` 追加到最后一条 `user`/`tool` 消息，避免尾随 `role: "system"` 破坏第三方网关兼容。
  - 仅在 `supportsPromptCacheKey: true` 或官方 OpenAI 端点时发送 `prompt_cache_key`。

### M2 · 文件修改后自动回显 LSP / 语法诊断闭环

- 新增 `LspDiagnosticsServiceKey`（`src/contracts/services/agent-ext.ts`），同步导出至 `sdk.ts`、`dsh-compat.ts`、`CONTRACT_SUMMARY`。
- `tool-lsp` 提供 `checkFile(relPath, { timeoutMs, signal })`（默认超时 `1500ms`，超时返回空结果不阻塞写盘）。
- `tool-files-edit` / `tool-files-write` 通过 `optionalRequires` 消费，默认 `postEditDiagnostics: "lsp-only"`，仅附带当前文件的 `error` 级别诊断（最多 10 条）。

### M3 · 细粒度审批 UX：按前缀/路径一键记住规则

- 契约新增 `PermissionRuleProposal` 与 `ApprovalDecision`，`ApprovalRequest` 增 `suggestedRule`，`ApprovalPort` 增可选 `requestApprovalDecision?`，`ApprovalUiEvent.respond` 兼容 `boolean | ApprovalDecision`。
- `policy-mode` 作为会话级动态规则唯一真相源；对安全命令前缀（排除管道/重定向/链式/`rm`/提权）、非受保护目录与同源 URL 生成 `suggestedRule`。
- 支持 `once`（本次）/ `session`（内存规则集，切会话清空）/ `project`（原子写入 `.lincode/permissions.local.json`），硬确认操作永不提供记住选项。

### M4 · `ripgrep` 优先检索引擎 + Shell 大输出落盘

- `code-search.ts`：`grep` 新增 `outputMode: "content" | "files_with_matches" | "count"`、`headLimit`、`offset`；自动探测 `rg`（`--no-follow` + `path-guard` 二次校验），不可用时无缝回退纯 JS 实现。
- `shell-exec.ts`：超限输出完整落盘至 `${workspaceStateDir}/tool-outputs/cmd-<stamp>-<rand>.log`（滚动保留最近 30 份），返回值保留首部 8 KB + 尾部 16 KB 预览及 `outputFile` 相对路径。

---

## 四、Phase 2（P1）设计摘要

- **M5 · 回合中途实时纠偏**：`AgentRunner.steer?(message, { sessionId })`，每批工具执行完、下一步模型调用前消费队列并以用户消息注入上下文；TUI/Web 忙碌态支持直接插入纠偏。
- **M6 · 原生 `SKILL.md` 渐进式技能插件**：新增 `src/plugins/skills.ts`，扫描 `.lincode/skills`、`.agents/skills` 与 `~/.lincode/skills`，frontmatter 索引通过 `placement: "static"` 注入，注册 `load_skill` 按需加载正文与 `references/*.md`。
- **M7 · 模型分层路由 + 专职子代理 + `git worktree` 隔离**：`ModelSwitcherService` 增加 `fast`/`default`/`reasoning` 槽位；`spawn_subagent` 支持 `preset: "explore" | "plan" | "verify"` 与 `isolation: "shared" | "worktree"`。
- **M8 · `apply_patch` + 压缩后活跃文件重水合**：新增多文件事务性 `apply_patch` 工具；`compaction-basic` 全量压缩后自动重水合最近访问的 Top-3 关键文件。

---

## 五、Phase 3（P2，架构预留）

- **OS 内核级本地沙箱**：在 `src/tools/sandbox-local.ts` 接入平台驱动（macOS `sandbox-exec`、Linux `bwrap`/Landlock、Windows Restricted Token）。
- **影子 Git 持久化 `/rewind`**：使用独立 `GIT_INDEX_FILE` 生成不污染提交历史的影子 Tree 快照，覆盖 `run_command` 副作用并支持跨重启回退。
- **OpenAI Responses API 适配器**：新增 `api: "openai-responses"` 原生协议实现。

---

## 六、进度日志

- **2026-12-27 · M1 完成**：落地 Prompt Cache 静态前缀与动态尾注分离（`ChatMessage.ephemeral`、`AgentInstructionContributor.placement`、`agent-loop` 尾部注入与 `cacheKey`/`enablePromptCache` 透传），Anthropic 适配器实现 3 断点 `cache_control`、`<system-reminder>` 尾注与 `cache_read_input_tokens`/`cache_creation_input_tokens` 统计，OpenAI 兼容层支持 `ephemeral` 折叠及按需 `prompt_cache_key`；验证：`npm.cmd run typecheck` 通过，`npm.cmd test` 537/538 通过后修复新建 `prompt-cache.test.ts` 插件循环依赖，重跑 `prompt-cache.test.ts` 3/3 通过（合计 538/538）。
- **2026-12-27 · M2 完成**：新增 `LspDiagnosticsServiceKey` 契约并同步至 `sdk.ts`、`dsh-compat.ts` 与 `plugin-builder/templates.ts`；增强 `lsp-client.ts` 支持 `lspOnly` / `timeoutMs` / `signal`，由 `tool-lsp` 提供 `LspDiagnosticsServiceKey`；新增 `src/tools/post-edit-diagnostics.ts` 并接入 `files-edit` / `files-write`（默认 `lsp-only` 仅附带当前文件最多 10 条 error 诊断，异常/超时静默降级）；验证：`npm.cmd run typecheck` 通过，全量 `npm.cmd test` 540/542 通过后修复新建 `post-edit-diagnostics.test.ts` 缺失 `PolicyServiceKey` 桩，重跑 `post-edit-diagnostics.test.ts` 4/4 通过（合计 542/542）。
- **2026-12-27 · M3 完成**：扩展 `PermissionRuleProposal` / `ApprovalDecision` / `ApprovalScope` 契约与 `sdk.ts` 导出，新增 `src/tools/permission-rules.ts`（安全命令前缀、同目录通配与 HTTP(S) 源前缀建议、词边界匹配与 `.lincode/permissions.local.json` 原子读写）；打通 `approval-tui`、`policy-mode`、`cli-tui` 与 Web 审批链路的 `once` / `session` / `project` 三档决策；验证：`npm.cmd run typecheck` 通过，全量 `npm.cmd test` 545/546 通过后将根目录单文件写入规则调整为同目录 `*` 通配，重跑 `permission-rules-ux.test.ts` 与 `web-ui-e2e.test.ts` 8/8 通过（合计 546/546）。
- **2026-12-27 · M4 完成**：升级 `code-search.ts` / `tool-code-search.ts`（自动探测 `ripgrep`、`--no-follow` + `--no-require-git`、`path-guard` 与 `.gitignore` 二次校验、支持 `outputMode: content|files_with_matches|count`、`headLimit`、`offset` 及无 `rg` 静默回退 JS）；升级 `shell-exec.ts` / `tool-shell.ts`（超限输出自动落盘 `${workspaceStateDir}/tool-outputs/cmd-*.log` 并滚动保留最近 30 份，返回首尾预览与 `outputFile`）；验证：`npm.cmd run typecheck` 通过，全量 `npm.cmd test` 后修复 `rg` 行首缩进保留与显式 `--glob` 下的 `.gitignore` 二次过滤，重跑 `dev-tools.test.ts`、`sandbox.test.ts`、`search-and-shell-ux.test.ts` 全部通过（合计 549/549）。
- **2026-12-27 · M5 完成**：在 `AgentRunner` 新增可选 `steer()` 与事件 `"agent:turn:steered"`，在 `agent-loop.ts` 实现按会话隔离的纠偏队列（工具批次结束后及非工具终态前消费并重置局部卡死计数），打通 TUI 忙碌态输入纠偏（`cli-tui/{input,index}.ts`）与 Web `POST /api/chat/steer` + SSE 转发（`web-ui.ts`、`api-router.ts`、`app.js`）；验证：`npm.cmd run typecheck` 通过，`midturn-steering.test.ts`、`agent-loop.test.ts`、`cli-tui.test.ts`、`web-ui-e2e.test.ts` 89/89 通过。
