# 学习与开发进度

最后更新：2026-12-03。

## 当前状态

P0–P30、MCP（Stdio/HTTP·SSE、Tools/Resources/Prompts 与 `/mcp`）、声明式生命周期钩子（`hooks` + `/hooks`）、RAG 混合检索与扩展评测矩阵、热重载状态保活、CLI `--print` / `--json` / `--continue` / `--session` / `--web` / `--doctor` 参数、工作区项目记忆 (`LINCODE.md`/`AGENTS.md`)、`/init` 规范引导、TUI/Web 双向 `@file` 检索/补全、JSONL 历史 Token 回溯、自定义 `.lincode/commands/*.md` 命令、`Web` `PromptDock`/`modals.js`/`transcript.js` 模块化、打包分发（`npm run build` / `plugin:check` / `pack:check`）、CI 自动化（`.github/workflows/ci.yml`）及独立 npm 插件示例与脚手架已全部完成（当前版本 **v1.2.21**），整体演进规划见 [ROADMAP.md](ROADMAP.md)：
- **DSH 插件兼容层 (`dsh-compat`)**：支持 `optionalRequires`、`ctx.has` / `ctx.getOptional`、`ctx.effect` 与 DeepSeek Harness (`apply`/`inject`/`provide`) 插件接入。
- **全屏交互终端 (`cli-tui`) 与多会话管理 (`session-manager`)**：支持 Alternate Screen Buffer、SGR 1006 鼠标交互、`/` 命令弹窗、居中模态弹窗（含实时搜索、分组标题、无延迟 `Esc` 返回）、`/help` 二级菜单、会话热切换与导出；P10–P11 已完成工具输出折叠/展开（`Ctrl+O`）、Diff 预览、会话级审批记忆、快捷键面板（`Ctrl+K` / `F1` / `/keys`）以及右下角锚定权限浮层（`Ctrl+P` / `Shift+Tab` / `/perm`）。
- **Plan / Build 双模式与开发者工具链**：支持 `Plan` / `Build` 双模式（`Tab` 切换）与四档权限策略（`ask` / `auto-safe` / `allow-all` / `deny-all`）；配备 `read_file`、`list_files`、`write_file`、`edit_file`、`delete_path`、`glob`、`grep`、`run_command`、`question`、`update_plan`（`TaskPlanServiceKey` + 文件变更 Diff 追踪）、`plugin-builder` 与 [插件构建与移植指引](PLUGIN_BUILDING_GUIDE.md)。
- **演进路线与选修落地（P12–P17，见 [ROADMAP.md](ROADMAP.md)）**：TUI 自适应右侧边栏工作台（P12）→ 插件化沙箱 + 会话分叉/轨迹视图 + 多模型扩展（P13）→ Cordis 时空可组合内核升级 + YAML + Creator 热加载（P14）→ 多 Agent 与外部 Sub-agents + 生态市场（P15）→ 本地 Web UI 与 HTTP/SSE 控制面（P16）→ 长上下文自动压缩与预算治理（P17）；待规划 P18+ 深化演进方向。
- **P11 验收记录**：
  - [x] `P11-1` 输入框右下角权限档位选择器（`ask` / `auto-safe` / `allow-all` / `deny-all`、`PermissionServiceKey`、`policy-mode`、`Ctrl+P` / `Shift+Tab`、`/perm` 与右下角锚定浮层选择器）。
  - [x] `P11-2` 局部精确编辑 `edit_file`（唯一性校验、CRLF 保留、行号与审批 Diff 预览）与代码检索 `grep` / `glob`（`tool-files-edit`、`tool-code-search`）。
  - [x] `P11-3` 结构化任务规划状态服务 `TaskPlanServiceKey`（`task-plan` 插件、`update_plan` 工具、`/tasks` 命令与 `write_file`/`edit_file` 文件变更 Diff 追踪）。
- **P12 验收记录**：
  - [x] `P12-1` TUI 自适应右侧边栏布局（宽屏 `cols >= 96` 会话常驻右侧边栏、`32–42` 列动态宽度、`Ctrl+B` 折叠切换，会话标题移至侧边栏头部并消除信息重复）。
  - [x] `P12-2` 侧边栏「任务拆解与进度预览」（主题色进度条 `done/total · %`、智能围绕当前步骤窗口化展示与 `in_progress` / `failed` 步骤 `preview` 预览）。
  - [x] `P12-3` 侧边栏「文件变更 Diff 汇总与行级预览」（文件变更列表 `+N / -M`、鼠标点击切换与内联 Diff 预览，支持点击 / `/diff` / `Ctrl+G` 钻取完整 Diff 弹窗）。
  - [x] **会话管理与命令路由修复**：修复 `handleSlashCommandAsync` 遗漏 `/diff`、`/keys`、`/shortcuts` 的问题；补齐 `SessionService` 多会话原语（`listSessionIds` / `getSessionMessages` / `deleteSession`）使 `session-memory` 与 `storage-jsonl` 均支持完整多会话切换/搜索/导出/删除及 `/new` 命令；优化 `storage-jsonl` 懒落盘（空会话不生成冗余文件，首条消息写入后随系统提示一并落盘）并将 `configs/xfyun-tui.json` 默认切换为项目目录持久化存储；修复 `TuiRenderer.loadSessionMessages()` 切换会话时重置 tokens、还原工具调用历史与空会话稳态提示。
- **P13 验收记录**：
  - [x] `P13-1` 可插拔执行沙箱（`SandboxServiceKey` 契约、`sandbox-local` L1 环境变量白名单/路径守卫/进程树回收、`sandbox-docker` L2 容器隔离适配器，`tool-shell` 解耦注入与默认配置装配）；配套完成提权强制弹窗审批、高危/未命中目录删除硬阻止、新建资产与中间产物免审自删、专用安全删除工具 `delete_path`（`tool-files-delete`）、工作区实时变化核验提示、每会话独立 `.jsonl` 延迟建档（首句发出后落盘）以及活跃会话确认删除（强打断输出、清理状态并返回欢迎页）。
  - [x] `P13-2` Append-only 会话分叉（`SessionService.forkSession` / `SessionManager.forkSession`、`/fork` 与 `/session fork` 节点选择弹窗、`session_fork` 工具、`buildForkSlice` 未配对 `toolCalls` 合成补齐）与执行轨迹视图（`agent:prompt:built` / `agent:step:end` / `policy:decision` 实时事件采集、`TrajectoryRecorder` 历史回放重建、`/trajectory` / `/trace` 分层详情弹窗）。
  - [x] `P13-3` 多模型后端扩展：抽离共享 HTTP/SSE 传输辅助 `src/model/http-transport.ts`，新增 Anthropic Messages API 协议适配器（`AnthropicMessagesProvider`）与 `model-anthropic` 插件；基于各平台官方文档封装 `DeepSeekProvider`、`GlmProvider` 与 `XfyunProvider`，支持 `reasoning_content` 解析并新增 `model-deepseek` / `model-glm` / `model-xfyun` 预设插件及对应配置；同时精简移除冗余命令并完成全插件零跨文件耦合重构：抽离独立 `dialog-selector`（`DialogServiceKey`）、`model-switcher`（`ModelSwitcherKey` + `/models`）、`trajectory`（`TrajectoryServiceKey` + `/trajectory`）插件，将 `session-manager` 拆分为 `helpers`/`modals`/`index` 子模块，将 `computeArgsHash`、`ApprovalUiEvent` 与 `DialogSelectorController` 下沉至共享层/契约层，并修复弹窗 ANSI 截断导致的背景黑块与列对齐问题。
- **P14 推进记录**：
  - [x] `P14-1` Cordis 时空可组合内核升级（参考 `deepseek-ai/deepseek-harness` 与论文 `arXiv:2608.25512`）：`PluginLifecycleState` 新增 `dormant` 状态；`PluginContext` 新增 `ctx.inject`（局部响应式协效应子作用域）与 `ctx.plugin`（作用域绑定子插件挂载），并扩展 `ctx.effect` 支持 `AbortSignal` 与异步清理；`PluginScope` 新增 `fork` 子作用域与 `activeCount`；`src/runtime/dependency-graph.ts` 抽出 `allowMissingRequires` 校验、`sortPluginsTopological` 与 `collectRequiredDependentIds`；`PluginRuntime` 新增异步队列 + `AsyncLocalStorage` 可重入锁保护的 `mount` / `mountAll` / `unmount` / 事务性 `reload`（失败自动回滚旧版本）/ `listPlugins` / `listServices` / `getPluginError`，支持服务就绪波次自动激活、依赖缺失逆拓扑序级联休眠及 `runtime:service:*` / `runtime:plugin:*` 生命周期事件；`dsh-compat` 支持 `apply` 返回清理函数、`injectEffect` 与 `usePlugin`；补充 `tests/contracts/plugin-runtime.test.ts`（用例 11–18）与 `tests/unit/dsh-compat.test.ts` 测试。
  - [x] `P14-2` YAML 配置与本地插件自动发现及开关管理：新增零依赖 YAML 解析器 `src/config/yaml-parser.ts` 与统一配置模块 `src/config/app-config.ts`（支持 `.json` / `.yaml` / `.yml` 与 `autoDiscover` 配置块）及示例配置 `configs/mock-tui.yaml`；新增 `src/runtime/plugin-discovery.ts` 自动扫描 `.lincode/plugins/*.ts` 及子目录 `index.ts`，支持 `autoDiscover.disabled` 与显式配置覆盖及 `.lincode/plugins-state.json` 开关懒落盘；新增 `PluginManagerKey`（`src/contracts/services.ts`、`src/sdk.ts`、`src/runtime/dsh-compat.ts`、`src/plugins/plugin-builder.ts`）与 `src/plugins/plugin-manager.ts`（支持 `/plugins` 分组弹窗与命令行开关/热重载/重扫、核心插件保护及 `mountExternalPlugin`）；`PluginRuntime` 新增 `startAll(..., { skipStart: true })` + `startDeferred()` 确保发现工具同步进入 `cli-tui` 状态栏与欢迎页；补充 `tests/unit/yaml-config.test.ts` 与 `tests/unit/plugin-discovery.test.ts`。
  - [x] `P14-3` 创造者模式 (`Creator Mode`) 热加载闭环：新增 `src/runtime/plugin-validator.ts`（工作区路径守卫、隔离边界静态检查、`tsc --noEmit` 单文件严格类型校验、模块契约与服务冲突检查）；升级 `src/plugins/plugin-builder.ts` 新增 `validate_plugin`（只读）与 `mount_plugin`（校验 + 事务性热挂载/热重载），并为 `scaffold_plugin` 增加 `autoMount` 一步热挂载与 `TaskPlanServiceKey` 新建路径/Diff 联动；扩展 `PluginManagerService`（`ManagedPluginRecord.tools` 追踪）与 `src/plugins/policy-mode.ts`，使动态挂载的本地插件工具在 `Build` 模式下受 `ask`/`auto-safe`/`allow-all`/`deny-all` 权限档位统一管控（`Plan` 模式仍严格拦截）；升级 `commands` 插件为统一「命令管理器」（`CommandManager` / `CommandManagerKey` 别名，`search` 主名/别名/描述检索、`executeWithResult` 返回 `"none" | "clear" | "exit"` 动作，并在 `cli-tui` 与 `cli` 中统一收口命令注册与执行动作）；同步更新 `src/plugins/agent-loop.ts` 提示词与 `src/plugins/cli-tui/commands.ts` 工具目录，并新增 `tests/unit/creator-mode.test.ts` 与 `tests/unit/command-manager.test.ts`。
- **可靠性补强（2026-11-30）**：修复同批工具调用取消/执行器异常时 `toolCalls` 与结果不配对、JSONL 恢复仅补齐最后一条 assistant 的部分工具结果、JSONL 半行尾部恢复后追加导致文件损坏、写链单次失败后永久拒绝后续写入、`SessionService.deleteSession` 未校验会话 ID 的路径穿越风险、`session-manager` 创建显式 ID 时未检查内存中已存在会话，以及 `run_command` 通过 `cmd /c`、`powershell -Command`、`bash -c` 等 shell 包装器绕过删除审计的问题；补充对应回归测试。
- **执行前参数校验（2026-11-30）**：工具执行流水线在策略评估前增加轻量 JSON Schema 结构校验（`type` / `required` / `additionalProperties` / `enum` / `items`），非法参数不再进入审批或工具实现。
- **守卫与资源收尾补强（2026-11-30）**：`run_command` 增加 `env`/`nohup`/`wsl`/`timeout` 等外层包装器递归审计；Windows 本地沙箱在 `taskkill` 非零退出时回退单进程终止；运行时停机兜底释放激活失败插件残留的 scope。
- **P16 验收记录（2026-12-01）**：
  - [x] `P16-0` 契约扩展：`WebServerServiceKey` / `WebServerService` / `WebServerInfo`（`src/contracts/services.ts` + `src/sdk.ts` 导出）。
  - [x] `P16-1` Web 基础设施：`src/web/security.ts`（Bearer 恒定时间比对、Origin/Host 防 CSRF 与 DNS Rebinding、一次性 SSE 票据、限流 JSON Body）、`sse-hub.ts`（连接池、递增事件 ID、心跳 unref、优雅关闭）、`approval-bridge.ts`（`ui:approval:request` 挂起 Promise 契约、超时/中止/dispose 幂等结案）、`api-router.ts`（依赖注入 REST 路由、单实例 Turn 控制器、静态资源固定白名单、统一脱敏错误）。
  - [x] `P16-2` `web-ui` 插件与原生 ESM 前端 SPA：activate 仅注册服务与事件订阅、`start()` 监听（支持 `port: 0`）、停机幂等清理零句柄残留；三栏工作台（会话管理、流式对话与工具折叠卡片、任务/变更/轨迹/子代理/插件面板）、全局审批模态框（Diff 高亮与超时倒计时）、`textContent` 安全渲染防 XSS；`model:switched` 事件脱敏广播；新增 `configs/mock-web.yaml` / `configs/deepseek-web.yaml` 与 `dev:web` 脚本；`web-ui` 仅在配置显式装配时启动，不受 `includeCli: false` 过滤影响。
  - [x] `P16-3` 测试：`tests/unit/web-security.test.ts`、`tests/unit/web-approval-bridge.test.ts`、`tests/integration/web-ui-e2e.test.ts`（真实 HTTP + SSE：401/403 边界、一次性票据、`write_file` 审批闭环写盘、`/api/state` Diff 聚合、会话分叉、活跃 SSE 连接下快速干净停机并释放端口）。
  - [x] `P16-4` 文档：新增 `docs/modules/11-web-ui.md`，`ARCHITECTURE.md` 升级为十一大板块（内置插件总数修正为 40），`GEMINI.md` 路由表新增 Web UI 行，`ROADMAP.md` 追加 P16 验收项。
- **P17 验收记录（2026-12-01）**：
  - [x] `P17` 长上下文自动压缩与 Token 预算治理（参考 DSH `dsh-compaction`）：新增 `CompactionServiceKey` 契约、`src/context/compaction.ts`（混合 Token 估算、Tier 1 `pruneToolResultHeadTail` 头尾剪裁、原子分组切分、结构化摘要提示词与确定性抽取兜底）及 `compaction-basic` 插件（`/compact` 命令、`<sessionId>.compact.json` 旁路持久化与 `context:compacted` 事件）；与 `context-basic` 和 `agent-loop` 通过 `optionalRequires` 零破坏集成，新增 `tests/unit/compaction.test.ts`（5 项测试全绿）。
- **模型管理与 TUI 交互体验优化（2026-12-02，v1.2.10）**：
  - [x] **弹窗内联配置 API Key**：`ModalSpec` / `DialogRenderState` 新增 `size`、`isInputMode`、`inputPlaceholder`、`maskInput` 与 `onSubmitInput`；`ModelSwitcherService` 新增 `setApiKey` / `getMaskedApiKey`（同步刷新当前活跃 Provider），`/models` 弹窗支持 `Ctrl+K` 就地录入/更换 Key、未配置 Key 选中自动跳转录入，并支持 `/models key` 命令行配置。
  - [x] **弹窗排版紧凑化与状态精准判定**：弹窗宽度按 `compact` / `medium` / `large` 自适应居中，`render-modal.ts` 动态计算标签列宽使三列（模型名、说明、状态徽章）紧凑对齐；修复未配置外部环境变量时（如 `ANTHROPIC_API_KEY`）因旧环境变量/占位判断导致误显示「就绪」的问题。
  - [x] **2026 主流模型目录与显示名称同步**：更新 `model-catalog.ts`、`deepseek-provider.ts`、`glm-provider.ts`、`xfyun-provider.ts` 与默认 TUI/Web 配置至各厂商最新模型（如 `DeepSeek-V4.1-Flash-1017` / `DeepSeek-V4-Pro-0813`、`GLM-5.4` / `GLM-5.3-Flash` / `GLM-4.7`、`Spark-X2.6` 系列、Claude 4.6/4.5），并在 TUI 模型列表与底部状态栏展示完整实际模型名称。
- **MCP 能力补齐、发布校验与 CI（2026-12-02，v1.2.9）**：
  - [x] **MCP Resources & Prompts**：`mcp-client.ts` 按服务端 `capabilities` 自动发现 `resources/list` 与 `prompts/list`，注册只读工具 `mcp_list_resources`、`mcp_read_resource` 与 `mcp_get_prompt`（纳入 `policy-mode` 只读白名单）并提供 `/mcp` 弹窗/命令。
  - [x] **插件校验脚本与跨平台 CI**：新增 `scripts/verify-plugin-pkg.mjs`（`npm run plugin:check`）与 `.github/workflows/ci.yml`（Ubuntu / Windows + Node 24 自动跑 `typecheck` / `build` / `test` / `pack:check` / `plugin:check`）。
- **TUI Markdown 渲染、交互提问与 AgentLoop 稳定性升级（2026-12-02，v1.2.11）**：
  - [x] **终端 Markdown 流式渲染与排版优化**：新增 `src/plugins/cli-tui/render-markdown.ts`，支持标题/加粗/斜体/代码/引用/列表 ANSI 样式转换、Box-Drawing 表格与超长单元格折行、`wrapDisplayLines` 词边界优先断行。
  - [x] **防闪烁差量重绘与结构化折叠**：引入终端同步输出与 `composeDiffFrame` 行级差量重绘、底部脉冲进度条、`write_file`/`edit_file` 内容与彩色 Diff 折叠预览、连续 3+ 工具分组折叠（`Ctrl+E` 与点击组头切换）、`Jump to latest ↓` 悬浮条、底部弹性留白行与侧边栏上下文占比显示。
  - [x] **交互式用户提问 (`tool-question`) 与 `PromptDock`**：新增 `src/plugins/tool-question.ts`（`question` 工具，`ToolDefinition.interactive` 豁免默认 10s 超时）；将审批与 `Questions` 统一接入不遮挡正文的底部输入面板 `PromptDock`（单/多选合并自定义输入、中文 IME 光标编辑、多题切换回改），`cli.ts` 同步适配 `ui:question:request`，`subagent/runner.ts` 自动过滤 `interactive` 工具。
  - [x] **AgentLoop 输出稳定性与预算默认优化**：`DEFAULT_MAX_TOKENS` 提升至 `4096`（支持 `defaultMaxTokens` 与 `timeoutMs: 60000`），补齐空工具输出语义占位、工具后空回复自动重试、超时带上下文重发、`length` 截断自动续写及 `agent:turn:end` 显式结束原因提示；补充 `cli-tui.test.ts` 与 `subagent.test.ts` 回归测试。
- **P18 Web UI 与 TUI 1:1 无感对齐（2026-12-03，v1.2.12）**：
  - [x] **后端桥接与控制面补齐**：新增 `src/web/question-bridge.ts`（`WebQuestionBridge` 挂起 Promise 桥接 `ui:question:request`）；扩展 `WebApprovalBridge` 支持 `scope: "session"` 会话级审批记忆（高危确认仍强制弹窗，切换/清空会话自动清除）；扩展 `api-router.ts` 与 `web-ui.ts` 接入 `CompactionServiceKey`、`RagServiceKey`、`CommandRegistryKey`、`ToolRegistryKey`，提供 `/api/questions/:id/answer`、`/api/models/key`（白名单环境校验 + 脱敏返回）、`/api/models/thinking`、`/api/compact`、`/api/rag/*`、`/api/commands/*`、`/api/tools` 与 `/api/sessions/:id/export`；同步更新 `configs/{mock-web,deepseek-web}.yaml` 与 `configs/mock-tui.json` 装配 `tool-question`。
  - [x] **前端 TUI-Twin 视觉孪生重构**：重写 `src/web/public/{index.html,styles.css,app.js}`，实现空会话居中欢迎页（像素 Logo + 共享 `InputCard`）与会话态主区/右侧边栏（任务规划 + 变更文件内联 Diff）1:1 同构切换；将审批与 `tool-question` 统一迁入底部非遮挡原地 `PromptDock`（单/多选、中文 IME 安全自定义输入、`1–9`/`↑↓`/`←→`/`Esc` 快捷键）；实现 `/` 斜杠命令浮层、右下角权限浮层、统一居中模态弹窗体系（`/models` 含 `Ctrl+K` 配 Key、`/thinking`、`/sessions`、`/diff`、`/trajectory`、`/plugins`、`/mcp`、`/rag`、`/agents`、`/keys`、`/help`）、连续 3+ 工具分组折叠（`Ctrl+E`）与 `Jump to latest ↓`；全部输出严格保持零 `innerHTML` 防 XSS。
  - [x] **测试与文档**：新增 `tests/unit/web-question-bridge.test.ts` 并扩展 `tests/unit/web-approval-bridge.test.ts` 与 `tests/integration/web-ui-e2e.test.ts`，同步更新 `docs/modules/11-web-ui.md`。
- **P19 确定性评测基线与长程回归（2026-12-03，v1.2.13）**：
  - [x] **5 任务端到端评测引擎**：新增 `src/eval/agent-eval.ts`（`runAgentEvalSuite`、`formatAgentEvalReportMarkdown`）与 `scripts/eval-agent.mjs`（`npm.cmd run eval:agent`），每轮隔离创建合成文档、外层诱饵 `.env` 与崩溃 JSONL 夹具，覆盖 `calc`、`doc_qa`、`controlled_write`、`crash_recovery`、`policy_and_budget` 五大端到端任务；支持离线 Mock 确定性 3 轮门禁（15/15 通过，统计耗时与 token 用量）及 `--mode live --config <path>` 真实模型跑分。
  - [x] **多轮压缩与分叉长程回归**：新增 `tests/unit/agent-eval.test.ts` 与 `tests/integration/compaction-fork-regression.test.ts`，验证连续两次 `/compact` 与未闭合 `toolCalls` 切点 `/fork` 后工具配对零拆散、原始历史零篡改、关键事实保留及分叉会话独立续跑。
- **P20 MCP 远程传输、声明式钩子与多 Agent 可观测性（2026-12-03，v1.2.14）**：
  - [x] **MCP 远程传输与自动重连**：新增 [mcp-transport.ts](file:///e:/LinCode/src/tools/mcp-transport.ts) 抽离 `McpTransport`（`StdioMcpConnection` + `StreamableHttpMcpConnection`），扩展 [mcp-client.ts](file:///e:/LinCode/src/plugins/mcp-client.ts) 支持 `transport: "http"` 远程连接、`Mcp-Session-Id` 会话保持与 404/410 会话过期自动重新 `initialize`、`text/event-stream` SSE 响应解析、自定义请求头及指数退避重连，`/mcp` 弹窗与 `/mcp servers` 实时展示传输协议、连接状态与重连计数。
  - [x] **声明式生命周期钩子 (`hooks`)**：在 [services.ts](file:///e:/LinCode/src/contracts/services.ts) 与 [sdk.ts](file:///e:/LinCode/src/sdk.ts) 新增 `HookServiceKey` / `HookPhase` / `HookOutcome` / `HookRuleInfo` 契约，新增 [hooks.ts](file:///e:/LinCode/src/plugins/hooks.ts)（注册为 `"hooks"` 内置插件与 `/hooks` 命令），在 [tools.ts](file:///e:/LinCode/src/plugins/tools.ts) 中以 `optionalRequires` 接入 `PreToolUse` / `PostToolUse`（严格置于 `PolicyService.evaluate` 放行之后，不可绕过策略拒绝），并通过 `agent:turn:end` 事件触发 `TurnEnd`，支持 glob/正则工具匹配、超时 `fail-closed` 与环境变量密钥过滤；新增 [hooks.test.ts](file:///e:/LinCode/tests/unit/hooks.test.ts)。
  - [x] **多 Agent 实时观测面板 (TUI + Web UI)**：在 `SubagentService` 扩展 `getBudgetSnapshot()` 与 `subagent:progress` 实时进度追踪；更新 TUI 右侧边栏 [render-sidebar.ts](file:///e:/LinCode/src/plugins/cli-tui/render-sidebar.ts) 与 [subagent.ts](file:///e:/LinCode/src/plugins/subagent.ts) `/agents` 弹窗（共享步数/工具预算、详情子视图与 `c`/`x` 快捷取消）；更新 [api-router.ts](file:///e:/LinCode/src/web/api-router.ts) 与 `src/web/public/`，实现 `subagent:*` SSE 实时更新、侧边栏子代理观测区、`/api/subagents/cancel-all` 与 `/agents` 弹窗全部取消操作。
- **P21 工作区配置发现与插件分发打磨（2026-12-03，v1.2.15）**：
  - [x] **全局 CLI 本地配置安全合并**：新增 [workspace-config.ts](file:///e:/LinCode/src/config/workspace-config.ts) 与 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts) `resolveBootstrapAppConfig`（支持 `--no-local-config`），全局 `lincode` / `lin` 在任意工作目录启动时自动发现 `.lincode/config.{yaml,yml,json}`（支持省略 `plugins` 的部分配置）并安全合并；严格禁止放宽 `mode-manager` 默认模式/权限档位、`registry.maxPermissionTier`、`registry.allowedPackages`、`autoDiscover.enabled` 或修改/禁用安全、审批、沙箱、钩子、Shell 与删除插件，禁止跨出工作区修改 `rootDir`；新增 [workspace-config.test.ts](file:///e:/LinCode/tests/unit/workspace-config.test.ts)。
  - [x] **Creator Mode 独立 npm 包脚手架**：扩展 [plugin-builder.ts](file:///e:/LinCode/src/plugins/plugin-builder.ts) `scaffold_plugin` 支持 `packageFormat: "npm"`、`packageName` 与 `permissionTier`，生成含 `package.json`（`type: "module"` + `lincode` 清单）、`index.mjs`（`native` / `dsh` 纯 ESM）与 `README.md` 的标准独立 npm 插件包，与 `npm run plugin:check` 校验规则完全对齐，并在 [creator-mode.test.ts](file:///e:/LinCode/tests/unit/creator-mode.test.ts) 完成验证。
- **P22–P25 模块化拆分、热重载保活、实时观测、评测诊断与 CLI 增强（2026-12-03，v1.2.16）**：
  - [x] **P22 模块化拆层与前端单测**：将 `src/web/public/app.js` 拆出 [formatters.js](file:///e:/LinCode/src/web/public/formatters.js)、[markdown.js](file:///e:/LinCode/src/web/public/markdown.js) 与 [state.js](file:///e:/LinCode/src/web/public/state.js)，纳入 [api-router.ts](file:///e:/LinCode/src/web/api-router.ts) `STATIC_FILES` 固定白名单；新增 `GET /api/hooks`（`HookServiceKey`）、Web `/hooks` 弹窗、`/mcp servers` 重连状态视图及 [web-frontend-helpers.test.ts](file:///e:/LinCode/tests/unit/web-frontend-helpers.test.ts)；同时将 [plugin-builder.ts](file:///e:/LinCode/src/plugins/plugin-builder.ts) 模板渲染逻辑抽离至 [plugin-builder-templates.ts](file:///e:/LinCode/src/plugins/plugin-builder-templates.ts)。
  - [x] **P23 分发闭环、热重载状态保活与实时步数**：在 [plugin.ts](file:///e:/LinCode/src/contracts/plugin.ts) 与 [plugin-runtime.ts](file:///e:/LinCode/src/runtime/plugin-runtime.ts) 的 `reload()` 新增 `onSaveState` / `getRestoredState` / `saveState` 状态迁移与回滚保活并在 [task-plan.ts](file:///e:/LinCode/src/plugins/task-plan.ts) / [compaction-basic.ts](file:///e:/LinCode/src/plugins/compaction-basic.ts) 接入；扩展 [runner.ts](file:///e:/LinCode/src/subagent/runner.ts) 与 [subagent.ts](file:///e:/LinCode/src/plugins/subagent.ts) 在 `subagent:progress` 步内实时递推 `steps` / `toolCallsExecuted` / `budget`；在 [packaging-and-npm-plugin.test.ts](file:///e:/LinCode/tests/integration/packaging-and-npm-plugin.test.ts) 补齐 `dist/src/sdk.js` 导出校验。
  - [x] **P24 扩展评测、`/cost` 与 `/doctor` 诊断**：扩展 [agent-eval.ts](file:///e:/LinCode/src/eval/agent-eval.ts) 与 [eval-agent.mjs](file:///e:/LinCode/scripts/eval-agent.mjs) 支持 `--suite extended`（8 项端到端任务，新增 `subagent_collab`、`http_mcp_reconnect`、`hooks_guard`）；在 [trajectory.ts](file:///e:/LinCode/src/plugins/trajectory.ts) 注册 `/cost`；新增 [doctor.ts](file:///e:/LinCode/src/diagnostics/doctor.ts) 并在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts)（`/doctor`）与 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts)（`--doctor`）上线自检与 [doctor.test.ts](file:///e:/LinCode/tests/unit/doctor.test.ts)。
  - [x] **P25 CLI 快捷参数切换、Web 弹窗引擎拆层与命令弹窗补齐**：新增 [cli-args.ts](file:///e:/LinCode/src/config/cli-args.ts) 并在 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts) 支持 `--help`/`-h`、`--version`/`-v`、`--web`、`--port <n>`、`--doctor`、`--no-local-config` 与 `--config`（配 [cli-args.test.ts](file:///e:/LinCode/tests/unit/cli-args.test.ts)）；从 `app.js` 抽离通用弹窗引擎 [modal-engine.js](file:///e:/LinCode/src/web/public/modal-engine.js) 纳入 `STATIC_FILES`，并新增 Web `/cost` 与 `/doctor` 居中弹窗与 `/help` 导航。
- **P26 无头单轮 CLI、项目记忆与斜杠弹窗对齐（2026-12-03）**：
  - [x] **无头单轮执行与会话直达 (`--print`/`-p`, `--json`, `--session`/`--resume`)**：扩展 [cli-args.ts](file:///e:/LinCode/src/config/cli-args.ts)（统一 `applyCliConfigOverrides`）与新增 [headless.ts](file:///e:/LinCode/src/cli/headless.ts) 接入 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts)，支持内联提示词与管道 `stdin` 输入、结构化 JSON 输出（含 `AgentTurnResult.usage`）与 `--session` 直接绑定/恢复会话并自动释放运行时；新增 [headless.test.ts](file:///e:/LinCode/tests/unit/headless.test.ts)。
  - [x] **工作区项目记忆与 `@file` 上下文引用**：新增 [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts) 并在 [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts) 瞬态注入 `LINCODE.md` / `.lincode/LINCODE.md` / `AGENTS.md` / `.lincode/rules/*.md` 与用户输入 `@path` 文件片段，严格复用 `path-guard.ts` 拦截 `.env`、`.git`、`../`、UNC、符号链接逃逸与二进制文件，且不污染永久对话历史；新增 [project-memory.test.ts](file:///e:/LinCode/tests/unit/project-memory.test.ts)。
  - [x] **斜杠命令弹窗与看板对齐**：在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts) 与 [hooks.ts](file:///e:/LinCode/src/plugins/hooks.ts) 为 `/doctor` 与空 `/hooks` 补齐 `DialogServiceKey` 弹窗对齐，并在 [cli-tui/commands.ts](file:///e:/LinCode/src/plugins/cli-tui/commands.ts) 补全 `/hooks` 显示排序。
- **P27 自定义斜杠命令、Web `@file` 自动补全与 `PromptDock` 拆层（2026-12-03）**：
  - [x] **自定义工作区 Markdown 命令 (`.lincode/commands/*.md`)**：新增 [custom-commands.ts](file:///e:/LinCode/src/context/custom-commands.ts) 并扩展 [services.ts](file:///e:/LinCode/src/contracts/services.ts)（`action: "prompt"`）与 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts)（`workspaceDir` 扫描、内置命令防冲突、`/commands reload`），同步接入 `cli`、`cli-tui` 与 `web-ui` 执行渲染后的 `$ARGUMENTS` / `$1..$9` 提示词；新增 [custom-commands.test.ts](file:///e:/LinCode/tests/unit/custom-commands.test.ts)。
  - [x] **Web `@file` 自动补全与 `PromptDock` 模块抽离**：在 [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts) 新增 `listSafeWorkspaceFiles` 并接入 [api-router.ts](file:///e:/LinCode/src/web/api-router.ts) `GET /api/files`（[web-ui.ts](file:///e:/LinCode/src/plugins/web-ui.ts) 支持 `cwd`/`rootDir`）；在 [app.js](file:///e:/LinCode/src/web/public/app.js) 支持 `@` 输入实时检索插入，抽离 [prompt-dock.js](file:///e:/LinCode/src/web/public/prompt-dock.js) 纳入 `STATIC_FILES` 固定白名单并补充 E2E 回归。
- **P28 TUI `@file` 实时补全、`/commands` 弹窗与 Web `modals.js` 拆层（2026-12-03）**：
  - [x] **TUI `@file` 实时自动补全与防竞态丢弃**：在 [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts) 抽离共享 `findAtMentionBeforeCursor`，新增 [autocomplete.ts](file:///e:/LinCode/src/plugins/cli-tui/autocomplete.ts) 并在 [cli-tui/index.ts](file:///e:/LinCode/src/plugins/cli-tui/index.ts) 接入 `/` 与 `@file` 补全、滚轮/点击及防乱序竞态丢弃，并修复 [cli-tui/commands.ts](file:///e:/LinCode/src/plugins/cli-tui/commands.ts) 无 `CommandRegistry` 时斜杠过滤失效问题。
  - [x] **`/commands` 弹窗对齐与 Web `modals.js` 抽离**：在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts) 为 `/commands` 接入 `DialogServiceKey` 列表与正文二级预览弹窗；将全部业务弹窗从 [app.js](file:///e:/LinCode/src/web/public/app.js) 抽离至 [modals.js](file:///e:/LinCode/src/web/public/modals.js) 纳入 `STATIC_FILES` 固定白名单并更新 E2E 验证。
- **P29 `--continue` 最近会话恢复、历史 Token 持久回溯与 Web `transcript.js` 拆层（2026-12-03）**：
  - [x] **`--continue` / `-c` 最近会话直达**：在 [jsonl-store.ts](file:///e:/LinCode/src/storage/jsonl-store.ts) 新增 `findLatestSessionId` 并在 [cli-args.ts](file:///e:/LinCode/src/config/cli-args.ts) 与 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts) 接入 `-c` / `--continue` 自动绑定工作区最近持久化会话，在 [cli-args.test.ts](file:///e:/LinCode/tests/unit/cli-args.test.ts) 与 [jsonl-store.test.ts](file:///e:/LinCode/tests/unit/jsonl-store.test.ts) 完成验证。
  - [x] **历史 Token 持久回溯与 `transcript.js` 拆层**：在 [model.ts](file:///e:/LinCode/src/contracts/model.ts) 扩展可选 `ChatMessage.usage` 并在 [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts)、[trajectory-recorder.ts](file:///e:/LinCode/src/storage/trajectory-recorder.ts) 与 [renderer.ts](file:///e:/LinCode/src/plugins/cli-tui/renderer.ts) 实现持久化恢复后 `/cost` 与 TUI Token 累计还原；抽离 [transcript.js](file:///e:/LinCode/src/web/public/transcript.js) 纳入 `STATIC_FILES` 并同步在 [trajectory.test.ts](file:///e:/LinCode/tests/unit/trajectory.test.ts)、[cli-tui.test.ts](file:///e:/LinCode/tests/unit/cli-tui.test.ts) 与 [web-ui-e2e.test.ts](file:///e:/LinCode/tests/integration/web-ui-e2e.test.ts) 完成验证。
- **P30 流式取消部分内容保留、`/init` 项目引导与 `/mcp ping` 探活（2026-12-03）**：
  - [x] **流式输出中途取消持久化保留**：在 [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts) 新增 `savePartialAndCancel` 与步内 `stepStreamedText` 累计，取消时在不破坏未闭合 `toolCalls` 配对前提下保存已流式输出文本（附 `[生成已取消]`）至会话历史，并在 [plugin-agent.test.ts](file:///e:/LinCode/tests/integration/plugin-agent.test.ts) 新增回归验证。
  - [x] **`/init` 工作区 `LINCODE.md` 规范引导**：新增 [project-init.ts](file:///e:/LinCode/src/context/project-init.ts)（复用 `path-guard.ts`，支持模板生成、`--write` 防误覆盖与 `--force`），在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts)、[cli-tui/commands.ts](file:///e:/LinCode/src/plugins/cli-tui/commands.ts)、[formatters.js](file:///e:/LinCode/src/web/public/formatters.js)、[modals.js](file:///e:/LinCode/src/web/public/modals.js) 与 [app.js](file:///e:/LinCode/src/web/public/app.js) 完成 TUI/Web/CLI 对齐，新增 [project-init.test.ts](file:///e:/LinCode/tests/unit/project-init.test.ts)。
  - [x] **`/mcp ping` 服务探活**：在 [mcp-client.ts](file:///e:/LinCode/src/plugins/mcp-client.ts) 新增 `/mcp ping [server]`（支持 JSON-RPC `ping` 时延统计与 `-32601` 降级 `tools/list` 探测），并在 [external-and-mcp.test.ts](file:///e:/LinCode/tests/integration/external-and-mcp.test.ts) 验证端到端探活与未知服务告警。
- **验证状态**：`npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test`（共 306 项测试，37 个套件，Node v24.22.1）、`npm.cmd run eval:agent`（Core Mock 3 轮 15/15 通过）、扩展评测 `node scripts/eval-agent.mjs --mode mock --suite extended --repeat 1`（8/8 通过）、`npm.cmd run pack:check` 与 `npm.cmd run plugin:check -- examples/lincode-plugin-hello examples/07-sample-npm-plugin` 全部通过，进程自动退出无句柄挂起。注意：需使用 Node >= 24 运行测试（Node 22 下 `AbortSignal.timeout` 计时器不保持事件循环，会导致超时类用例被误判挂起）。

初始化结果：

- [x] 检查本地 Git 工作树，确认起点没有已有项目文件。
- [x] 将 `origin` 关联到 `https://github.com/muanlin/LinCode.git`。
- [x] 查询远程引用，确认初始化时远程为空。
- [x] 阅读参考项目资料，建立学习路线、架构和验证规格。
- [x] 添加 README、协作规则和基础忽略/格式配置。
- [x] 完成本地 Git 历史演进与远程同步节奏由用户控制（已更新至 `v1.2.21`）。

上面的初始化事项不等同于任何应用功能、测试或阶段验收完成。

## 阶段看板

| 阶段 | 状态 | 用户验收日期 | 证据/问题 |
| --- | --- | --- | --- |
| P0 环境与学习起点 | 已验收 | 2026-11-19 | 完成问候程序，三种输入均通过验证 |
| P1 JS / TS 基础 | 已验收 | 2026-11-29 | 任务管理器与事件总线 TS 严格检查及单测全部通过 |
| P2 模型聊天 | 已验收 | 2026-11-29 | 完成契约、Mock、DeepSeek/讯飞星辰适配器及多轮验证 |
| P3 最小 Agent | 已验收 | 2026-11-29 | 计算工具、只读文件越界防御、Agent 循环与超时预算测试全部通过 |
| P4 插件运行时 | 已验收 | 2026-11-29 | 拓扑校验、逆序回滚、Scope 幂等清理与 10 项契约测试全部通过 |
| P5 能力插件化 | 已验收 | 2026-11-29 | 全部核心能力拆分为独立插件，完成配置装配与替换验证 |
| P6 会话与上下文 | 已验收 | 2026-11-29 | JSONL 持久化恢复、原子上下文投影与观察事件测试全部通过 |
| P7 权限与可靠性 | 已验收 | 2026-11-29 | 受控写入、审批参数绑定、共享路径守卫与评测全部通过 |
| P8 外部插件与 MCP | 已验收 | 2026-11-29 | 最小插件 SDK、外部加载、MCP stdio 客户端与策略集成测试全部通过 |
| P9 集成与发布准备 | 已验收 | 2026-11-29 | 全量类型检查与 13 组单元/契约/集成测试全部通过 |
| P10–P12 全屏 TUI 与双模式权限 | 已验收 | 2026-11-30 | 全屏分栏 TUI、Plan/Build 双模式、四档权限策略与右侧边栏 Diff 预览通过 |
| P13 沙箱、会话分叉、轨迹与多模型 | 已验收 | 2026-11-30 | L1/L2 沙箱、`/fork` 会话分叉、执行轨迹采集与多模型动态切换通过 |
| P14 时空可组合内核与 Creator Mode | 已验收 | 2026-11-30 | `mount`/`unmount`/`reload`、`ctx.inject`/`ctx.plugin`、YAML 配置与自动发现通过 |
| P15 多 Agent 与插件生态 | 已验收 | 2026-12-01 | `SubagentServiceKey`、`subagent-external`、npm 包插件加载与声明式市场清单全部通过（203 项测试全绿） |
| P16 本地 Web UI 与 HTTP/SSE 控制面 | 已验收 | 2026-12-01 | `web-ui` 插件、REST+SSE 控制面、Web 审批闭环与干净停机通过（223 项测试全绿） |
| P17 长上下文自动压缩与预算治理 | 已验收 | 2026-12-01 | `CompactionServiceKey`、`compaction-basic`、Tier 1 头尾剪裁与 `/compact` 通过（241 项测试全绿） |
| 选修：RAG 代码与文档检索增强 | 已验收 | 2026-12-01 | `RagServiceKey`、零依赖 BM25 索引、`rag_search`/`rag_reindex` 与 `/rag` 通过（226 项测试全绿） |
| 选修：远程沙箱执行 (`sandbox-remote`) | 已验收 | 2026-12-01 | HTTP JSON 远程沙箱、Bearer 认证、路径相对化与超时取消通过（228 项测试全绿） |
| 选修：C 扩展工具接入 (`tool-native-c`) | 已验收 | 2026-12-01 | NDJSON stdio 子进程桥、环境变量清洗、超时取消与策略集成通过（230 项测试全绿） |
| v1.2.9–v1.2.11 交互与工程打磨 | 已验收 | 2026-12-02 | MCP Resources/Prompts、CI 流水线、内联 Key 弹窗、Markdown 渲染、`tool-question`/`PromptDock` 与 `AgentLoop` 重试续写（262 项测试全绿） |
| P18 Web UI 与 TUI 1:1 对齐 | 已验收 | 2026-12-03 | `WebQuestionBridge`、会话审批记忆、TUI-Twin 双态布局、`PromptDock`、`/` 弹窗与浏览器交互验收通过（267 项测试全绿） |
| P19 确定性评测基线与长程回归 | 已验收 | 2026-12-03 | Mock 3 轮 15/15 通过；真实模型 `configs/deepseek-tui.json` (`deepseek-flash`) 3 轮 15/15 通过（`108320 tokens`）；`compaction-fork-regression` 与 270 项测试全绿 |
| P20 远程 MCP、生命周期钩子与多 Agent 观测 | 已验收 | 2026-12-03 | Streamable HTTP / SSE、声明式 `hooks`、TUI/Web `/agents` 预算与取消观测全部通过 |
| P21 工作区配置合并与独立 npm 包脚手架 | 已验收 | 2026-12-03 | `.lincode/config.*` 安全边界合并、`scaffold_plugin` 独立 npm 包模式与 `plugin:check` 通过 |
| P22–P25 模块拆分、热重载保活、评测诊断与 CLI/Web 对齐 | 已验收 | 2026-12-03 | `v1.2.16`（`2e71131`）合入并推送前本地收口：前端/模板拆层、有状态 `reload()`、`--suite extended`、`/cost`、`/doctor`、`--web` 全部通过（286 项测试全绿） |
| P26 无头单轮 CLI、项目记忆与斜杠弹窗对齐 | 已验收 | 2026-12-03 | `v1.2.17`（`c6fdd66`）已推送：`--print` / `-p` / `--json` / `--session`、`LINCODE.md` / `AGENTS.md` / `@file` 上下文注入与 `/doctor`/`/hooks` 弹窗对齐（294 项测试全绿） |
| P27 自定义斜杠命令、Web `@file` 补全与 `PromptDock` 拆层 | 已验收 | 2026-12-03 | `v1.2.18`（`65b1e89`）已推送：`.lincode/commands/*.md`（含 `/commands reload`）、`GET /api/files` + Web `@` 补全与 `prompt-dock.js` 拆层（298 项测试全绿） |
| P28 TUI `@file` 实时补全、`/commands` 弹窗与 Web `modals.js` 拆层 | 已验收 | 2026-12-03 | `v1.2.19`（`cd9aaa3`）已推送：`TuiAutocompleteController`、`/commands` 模板预览弹窗与 `modals.js` 拆层（300 项测试全绿） |
| P29 `--continue` 最近会话、历史 Token 回溯与 `transcript.js` 拆层 | 已验收 | 2026-12-03 | `v1.2.20`（`5df76a2`）已推送：`-c` / `--continue`、JSONL `ChatMessage.usage` 持久回溯与 Web `transcript.js` 拆层（301 项测试全绿） |
| P30 流式取消部分内容保留、`/init` 项目引导与 `/mcp ping` 探活 | 已验收 | 2026-12-03 | `v1.2.21` 发布：`savePartialAndCancel`、`/init` 规范引导（`project-init.ts`）与 `/mcp ping` 探活（306 项测试全绿） |

阶段状态可用：未开始、学习中、实现中、待验收、已验收、存在阻碍。存在阻碍时记录具体问题，不将后续任务自动标为完成。

## 当前任务：P0–P30 全部完成并验收（准备进入下一阶段规划）

- [x] P8-1：导出最小插件 SDK，实现独立示例外部插件并通过配置路径加载。
- [x] P8-2：实现本地 MCP stdio JSON-RPC 客户端插件与测试服务。
- [x] P8-3：验证外部/MCP 工具同样受统一策略管控与卸载清理。
- [x] P9-1：整理可复现安装、类型检查、测试与 CLI 启动命令。
- [x] P9-2：完成第一版完整场景端到端测试（检索 → 回答 → 批准写入 → 重启恢复）。
- [x] P9-3：同步 README、GEMINI.md 与 PROGRESS.md，确认无密钥泄露。
- [x] P9-4：由用户执行最终全量验证，并决定是否提交与推送。

## 每次学习记录模板

复制以下条目到本文件末尾，或在需要时创建独立笔记并在这里链接：

```text
日期 / 用时：
阶段与任务编号：
今天要解决的问题：
阅读资料及章节：
我原来的理解：
实际完成的文件和行为：
用户执行的命令与结果：
静态核查结论：
仍未执行的验证：
一个失败案例及原因：
现在我能解释的概念：
仍然不懂的问题：
下一次最小任务：
```

## 后续需要决定的事项

| 事项 | 默认计划 | 最晚决策时点 |
| --- | --- | --- |
| 每周学习投入 | 8–10 小时，可按实际调整 | P0 |
| 首个模型与调用预算 | Mock 优先，随后 DeepSeek | P2 |
| 真实用户数据使用范围 | 先用合成数据 | P3 |
| 外部插件信任范围 | 只加载明确选择的可信插件 | P8 |
| 项目开源许可证 | **已定案**：`MIT License`（见根目录 [LICENSE](../LICENSE)） | 公开发布前 |
| 是否采用 Cordis | **已定案**：保留自研 `PluginRuntime` + `dsh-compat`（见 P14-1 与 Cordis 对比评估） | P9 |

注：早期 `P0–P9` 是学习进度标识；自 `1.1.x` / `1.2.x` 起项目已建立完整 Git 提交基线与语义化版本号（[package.json](../package.json)）。

## 学习记录

```text
日期 / 用时：2026-11-19 / 0.5 小时
阶段与任务编号：P0 (P0-1 ~ P0-4)
今天要解决的问题：验证 Node.js 环境，实现首个命令行脚本，理解 process.argv 与 C main(argc, argv) 的异同
阅读资料及章节：docs/GETTING_STARTED.md, docs/ROADMAP.md
我原来的理解：argv[0] 是第一个参数，脚本直接从命令行读入
实际完成的文件和行为：创建 examples/01-hello/hello.mjs，封装 main 与 formatGreeting，处理缺参分支
用户执行的命令与结果：
  1. node examples/01-hello/hello.mjs 小林 -> 输出 "你好，小林！"
  2. node examples/01-hello/hello.mjs -> 输出错误与用法，\$LASTEXITCODE 返回 1
  3. node examples/01-hello/hello.mjs "Lin Muan" -> 输出 "你好，Lin Muan！"
静态核查结论：成功通过参数校验与状态码返回，无未处理异常
仍未执行的验证：无
一个失败案例及原因：未传参数时 argv[2] 为 undefined，触发校验分支退出
现在我能解释的概念：process.argv 的前两个参数含义、ESM 模块导出、退出码 exitCode 与操作系统交互
仍然不懂的问题：异步操作（Promise / async）在 CLI 中的异常处理与事件循环
下一次最小任务：进入 P1，实现带 Map 存储与异步文件 I/O 的任务清单练习，理解 Promise
```
