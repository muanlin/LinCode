# Agent 学习与开发路线

这是一条面向「有 C 基础、了解 Agent 概念」的实践路线。先完成能运行的小程序，再逐步把已经理解的能力抽成插件。每一阶段都同时产生代码、验收记录和自己的解释。

本文件描述未来工作，不表示功能已经实现。实际状态见 [PROGRESS.md](PROGRESS.md)。

## 1. 时间与推进方式

默认每周 8–10 小时：概念学习约 2 小时，动手实现约 4–5 小时，验证与复盘约 2–3 小时。建议分成 3–4 次，避免一周只做一次长时间复制代码。

| 阶段 | 周次 | 学时预算 | 阶段结果 |
| --- | --- | --- | --- |
| P0 | 1 | 8–10 | 环境和学习闭环 |
| P1 | 2–4 | 24–30 | 能独立写小型 TS 命令行程序 |
| P2 | 5–6 | 16–20 | 可替换模型的聊天程序 |
| P3 | 7–9 | 24–30 | 最小 Agent：模型 → 工具 → 模型 |
| P4 | 10–13 | 32–40 | 可验证生命周期的插件运行时 |
| P5 | 14–17 | 32–40 | 配置决定 Agent 的能力组合 |
| P6 | 18–20 | 24–30 | 可恢复会话与流式交互 |
| P7 | 21–23 | 24–30 | 受控写入与故障评测 |
| P8 | 24–26 | 24–30 | 外部插件与 MCP 集成 |
| P9 | 27–28 | 16–20 | 可复现的完整演示与发布准备 |

总预算 224–280 小时。每周只有 4–5 小时可按约 56 周安排；每周投入更多也应保留复盘时间。卡在一个阶段时先缩小任务或增加练习，不跳过取消、错误或卸载验证。

每阶段结束满足三个条件再前进：**能够演示、能解释原理、能重现失败路径**。周次只是日历建议。

## 2. P0：建立学习与工程起点

**前置**：知道 C 的变量、函数、结构体、指针和基本文件读写。

**要学**：终端工作目录、相对/绝对路径、Git 工作树/暂存区/提交/远程的区别；运行时、编译器与包管理器各负责什么。

**任务**：

- P0-1：阅读 README 和本路线，写下项目第一版用例及暂缓事项。
- P0-2：核对 Git、Node、npm、编辑器和 UTF-8；记录版本。详见 [第一周安排](GETTING_STARTED.md)。
- P0-3：新建 `examples/01-hello/hello.mjs`，读取一个命令行参数并输出问候，缺参时显示帮助。
- P0-4：学习查看工作树与差异；自己说明「设置 origin」与「上传代码」的区别，写一页学习记录。

**产物**：第一个 JS 文件；环境记录；至少 3 个不理解的问题。

**验收**：能从 PowerShell 找到文件并执行；能解释入口、参数和输出；能说明当前仓库没有提交意味着什么。

**常见误区**：一开始克隆运行庞大的参考项目，把依赖安装问题当成 Agent 学习本身。此阶段不需要 API 密钥。

## 3. P1：从 C 迁移到 JavaScript / TypeScript

**前置**：P0。

**要学**：先 JS 的对象、数组、函数值、闭包、模块、异常和 Promise；再 TS 的类型、接口、联合类型、泛型和收窄。对照表见 [知识地图](LEARNING_GUIDE.md)。

**任务**：

- P1-1（第 2 周）：写内存任务清单，支持添加、列出、标记完成；用 `Map` 按 ID 查找，禁止重复 ID。
- P1-2（第 3 周）：将任务清单保存为 JSON 文件，处理不存在文件、非法 JSON 和异常；通过延迟函数观察串行 `await` 与并发等待。
- P1-3（第 4 周前半）：创建最小 `package.json`、`tsconfig.json`、锁文件，采用 ESM 与严格类型；将任务清单迁移为 TS，并明确开发运行与类型检查是两件事。
- P1-4（第 4 周后半）：写可注册/取消的事件监听练习；用 Node 测试工具验证重复注册、取消监听和异步失败。

**产物**：`examples/02-task-list/`、`examples/03-async-events/`；工程配置；用户运行记录。具体文件按实现需要创建。

**验收**：不借助助手写出一个带参数校验的异步函数；解释为何 `JSON.parse()` 后不能只做类型断言；取消监听后再次触发不再执行回调；没有未处理的 Promise 拒绝。

**延后**：装饰器、复杂类型体操、前端框架、C++/Rust。此时不必重写一个通用事件框架。

## 4. P2：从 HTTP 请求到聊天程序

**前置**：P1 的模块、Promise 和边界校验。

**要学**：HTTP 请求/响应、状态码、JSON、环境变量；模型输入消息、系统提示、上下文、token 和费用；Mock 的作用。

**任务**：

- P2-1：设计最小 `ModelProvider` 契约，先实现按预设顺序返回结果的 Mock；CLI 读取输入并显示响应。
- P2-2：通过受支持的 HTTP API 实现一个真实模型适配器；先非流式、纯文本、固定少量消息。模型名称与支持参数在接入时再次核实。
- P2-3：引入内存会话，保留多轮消息；密钥仅从本地环境读取，不在输出或错误信息中泄露。
- P2-4：处理空输入、缺少密钥、401/429/5xx、网络中断和超时；加入单次响应长度与调用次数限制。

**产物**：CLI 聊天示例、Mock 适配器、真实适配器、脱敏请求/响应说明、失败用例。

**验收**：同一 CLI 可以使用 Mock 或真实模型；Mock 测试无需密钥；失败时给出可理解错误；连续两轮问答具有上下文；日志不包含认证头。

**预算练习**：每次演示记录模型、调用次数、可用的 token 用量与费用估算方法；不在文档中写死会变化的价格。

## 5. P3：实现最小 Agent 闭环

**前置**：P2；理解「模型提出工具调用，程序负责执行」。

**要学**：工具描述与 JSON Schema、调用 ID、状态机、错误结果、停止条件；单次 request、step、turn、session 的区别。

**任务**：

- P3-1：定义 `ToolDefinition` / `ToolResult`；实现接受 `op/a/b` 的计算工具，使用明确运算分支，不使用 `eval`。
- P3-2：循环处理模型结果：最终文本则结束；有工具调用则校验参数、执行、回填结果并再次请求模型。第一版多工具按顺序执行。
- P3-3：增加限定目录内的 `list_files` / `read_file` 只读工具；限制字节数、文件数和路径，错误变成结构化结果。
- P3-4：加入最大步骤、工具调用数、单次超时和取消；保证每个已接受的调用 ID 有明确结果，失败不会无限循环。

**产物**：一个尚未完全插件化但有清晰接口的 Agent；确定性脚本：用户提问 → 请求计算工具 → 获得结果 → 最终回答。

**验收**：离线完成 `2 + 3` 工具链；未知工具与非法参数不被执行；除零受控报错；不断请求工具的 Mock 在预算耗尽时停止；Ctrl+C 能传递取消；读取测试目录外文件被拒绝。

**阶段里程碑**：能够画出每条消息的方向。这是第一个最小 Agent，暂不要求热加载、持久化或 Web UI。

## 6. P4：亲手构建小型插件运行时

**前置**：P3；已经有需要替换的真实能力。

**要学**：控制反转、依赖注入、服务注册、资源作用域、依赖图和拓扑排序；事件与直接服务调用的不同用途。

**任务**：

- P4-1（第 10 周）：独立实现 `Plugin`、`PluginContext` 和类型化服务键；用 logger + clock 两个玩具插件验证注册/获取/注销。
- P4-2（第 11 周）：声明 `requires` / `provides`，启动前检测缺失依赖、重复提供者、循环依赖、API 版本不兼容。
- P4-3（第 12 周）：每个插件拥有 Scope；注册资源即记录 disposer；初始化中途失败能逆序回滚，清理函数重复调用无副作用。
- P4-4（第 13 周）：实现有限事件订阅和串行审批接口；卸载时停止接收任务、取消/等待在途操作、按依赖逆序释放；记录失败和超时。

**产物**：`src/runtime/` 与契约测试；一页插件生命周期图；资源所有权清单。

**验收**：详见 [插件契约](PLUGIN_CONTRACT.md)。至少证明：改变配置顺序不改变依赖正确的启动结果；初始化失败后没有遗留监听；有消费者时拒绝单独移除提供者；卸载不会重复释放资源。

**范围控制**：只支持本地可信插件、显式配置、启动装配和停机卸载。不自动安装 npm 包，不承诺动态卸载后的无缝恢复，不照搬 Cordis 全部语义。

## 7. P5：把 Agent 各部分变成插件

**前置**：P4 生命周期验收通过。

**要学**：契约与实现分离、组合根、配置校验、接口兼容、薄入口；怎样判断抽象真正有效。

**任务**：

- P5-1（第 14 周）：模型实现注册为插件；循环通过 `ModelProvider` 契约使用模型，不导入具体提供者。
- P5-2（第 15 周）：工具注册与执行流水线变成插件；计算、读取工具作为独立插件；默认拒绝的策略也由插件提供。
- P5-3（第 16 周）：会话内存存储、提示组装、Agent 循环、CLI 逐个插件化；每迁移一个能力都回归 P3 演示。
- P5-4（第 17 周）：实现显式插件清单与配置组合；输出脱敏的解析后配置和依赖顺序；用两个配置证明替换能力不需要修改循环。

**产物**：最小运行时 + 默认插件组合；`mock-readonly` 与真实模型只读配置示例；插件依赖图。

**验收**：至少完成模型替换、内存存储替换实验和循环替换实验；禁用读取工具后其 schema 和执行入口都消失；缺少策略插件时启动失败；运行时不导入模型/CLI 的具体代码。

**阶段里程碑**：达到本项目对「一切皆插件」的基本定义。此时再阅读上游架构和 Cordis 入门，比较自己的设计与参考项目的取舍。

## 8. P6：让运行过程可以追踪与恢复

**前置**：P5 的存储和模型边界稳定。

**要学**：持久事件与瞬时事件、JSONL、单写者、序号、格式版本、历史投影、流式增量、token 预算与摘要失真。

**任务**：

- P6-1（第 18 周）：JSONL 存储插件，记录用户输入、模型完整响应、工具调用/结果与结束原因；定义格式版本和恢复规则。
- P6-2（第 19 周）：按会话 ID 查看和继续历史；尾部半行、未知版本、未完成调用都有明确处理；恢复绝不自动重放有副作用的工具。
- P6-3（第 20 周前半）：支持流式展示；按调用 ID/索引组装完整工具参数，完整解析校验前不得执行；取消时保留可解释状态。
- P6-4（第 20 周后半）：历史预算、工具输出截断和可替换上下文策略；先保留完整原始记录，再生成模型可用的视图。

**产物**：JSONL 插件、合成会话样例、恢复演示、流式异常样例、历史投影规则。

**验收**：保存→重启→恢复后的逻辑历史相同；坏尾行不会破坏此前事件；中间损坏停止而非静默忽略；截断不拆开工具调用/结果对；流式中断不误报任务成功。

## 9. P7：权限、可靠性与评测

**前置**：P6；受控写入需要完整日志和故障处理。

**要学**：权限决策、最小能力、审批绑定、路径规范化、提示注入、重试与幂等、取消与超时、可靠性评测。

**任务**：

- P7-1（第 21 周）：默认只读；写文件先展示目标路径和内容差异，审批绑定工具参数、作用域和本次请求，拒绝后不执行。
- P7-2（第 22 周前半）：处理越界、符号链接/junction、Windows 盘符与 UNC 等路径；明确应用路径检查与操作系统沙箱的区别。
- P7-3（第 22 周后半）：有限重试与退避；模型失败和工具副作用分开处理；取消与退出后资源清理，费用和时间预算停止。
- P7-4（第 23 周）：建立 [验证矩阵](TESTING.md) 中的确定性评测，增加至少 5 个端到端任务，记录实际值和失败原因。

**产物**：受控写入插件、审批与审计记录、故障案例集、评测表。

**验收**：拒绝写入时磁盘无变更；批准后只写指定目标；参数变更必须重新审批；工具输出中的「忽略规则」不会扩大权限；超时或崩溃恢复后不盲目重放写入。

**范围控制**：任意 shell 默认不启用。需要时单列后续任务，先设计执行隔离、命令参数边界、输出和超时限制；不靠提示词保证安全。

## 10. P8：外部插件和 MCP

**前置**：P7；外部调用同样必须进入工具执行与审批流水线。

**要学**：插件 SDK、公共契约版本、动态导入、进程边界、JSON-RPC 与 MCP 客户端角色；认证、连接生命周期和错误映射。

**任务**：

- P8-1（第 24 周）：导出最小插件 SDK；在独立示例包中实现一个本地可信工具插件，通过显式路径配置加载。
- P8-2（第 25 周）：用当时官方支持的 MCP SDK 连接一个本地测试服务；先只做工具列举与调用，将名称、参数和错误映射为本项目契约。
- P8-3（第 26 周前半）：处理工具名称冲突、连接中断、超时、取消和卸载；按需维护资源/提示能力，不一次实现全部协议。
- P8-4（第 26 周后半）：添加插件作者指南和兼容测试；禁止会话内容或模型输出直接决定插件安装路径与包名。

**产物**：示例外部插件、MCP 适配插件、受控本地测试服务配置、兼容性说明。

**验收**：外部插件无需修改 Agent 源码即可加入；MCP 工具经过同一策略；断连结果可追踪；卸载释放连接；没有把远程工具描述当作权限授予。

## 11. P9：集成、复盘与发布准备

**前置**：P8 和前面所有阶段验收记录。

**要学**：可复现环境、版本与兼容、发布内容、用户文档与维护成本。

**任务**：

- P9-1：在干净目录复现安装、Mock 演示和测试；由用户完成构建、运行与平台验证。
- P9-2：完成 README 第一版场景：检索示例资料→回答→批准写入总结→重启查看→更换插件配置。
- P9-3：清理教程与源码差异；确定许可证；检查发布内容无密钥或真实历史；记录已知限制和支持的 Node/系统版本。
- P9-4：写复盘：哪些接口值得保留、哪些抽象过早、是否值得迁移到 Cordis；由用户决定是否提交、推送和发布。

**产物**：可复现演示说明、验证结果、插件开发文档、发布检查记录。此处为准备计划，不授权自动发布。

**验收**：另一位只有基础编程经验的人能按文档运行 Mock 演示；维护者能独立写一个插件，并解释失败清理过程。

## 12. P10–P17 实用化演进与 DSH 架构对齐路线（已完成）

在完成 P0–P10 核心微内核与全屏 TUI 基础后，LinCode 按「**底座工具与权限粒度 → TUI 分栏侧边栏 → 插件化沙箱与轨迹分叉 → Cordis 时空可组合内核与创造者模式 → 多 Agent 与生态**」的顺序稳步推进：

### P10：TUI 交互深化与 Plan / Build 双模式（已完成）
- [x] 参考 OpenCode 校准 `Plan`（科技蓝只读分析）与 `Build`（科技紫开发构建）双模式，`Tab` 一键切换。
- [x] 开放受控终端命令执行 (`tool-shell` / `run_command`)，受 `policy-mode` 与高危命令拦截保护。
- [x] 新增 `approval-tui` 居中模态审批弹窗（避免循环依赖，非 TTY 安全回退拒绝）。
- [x] TUI 深化待办：工具输出折叠/展开（`Ctrl+O`）、文件变更 Diff 预览（`write_file` 审批弹窗）、审批“本次会话始终允许”记忆与快捷键面板（`Ctrl+K` / `F1` / `/keys`）。

### P11：细粒度权限档位 + 开发者工具链 + 任务状态服务（已完成）
- [x] **P11-1 输入框右下角权限档位选择器**：扩展 `PermissionServiceKey`（`ask` 每次询问 / `auto-safe` 自动审批安全操作 / `allow-all` 全部允许 / `deny-all` 严格拦截），升级 `policy-mode` 并在 `cli-tui` 输入框右下角提供实时展示、快捷键（`Ctrl+P` / `Shift+Tab`）、`/perm` 命令与鼠标点击选择器。
- [x] **P11-2 局部精确编辑与代码检索工具**：新增 `edit_file`（search/replace 精确替换、行号与 Diff 预览）与 `grep` / `glob` 代码检索工具，减少全量覆写误差。
- [x] **P11-3 结构化任务规划状态服务 (`TaskPlanServiceKey`)**：提供 `update_plan` 工具、`/tasks` 命令、文件变更 Diff 汇总追踪与事件流广播，为侧边栏实时预览提供数据源。

### P12：TUI 自适应右侧边栏工作台（已完成）
- [x] **P12-1 自适应分栏布局**：宽屏（`cols >= 96`）会话模式下常驻右侧边栏（`32–42` 列），窄屏自动折叠，支持 `Ctrl+B` 手动开关与主区/弹窗自适应排版。
- [x] **P12-2 侧边栏「任务拆解与进度预览」**：展示会话标题、主题色进度条（`done/total · %`）、智能聚焦窗口与当前进行中步骤的 `preview` 预览。
- [x] **P12-3 侧边栏「文件变更 Diff 预览」**：汇总本会话文件变更清单（`+N / -M`）、支持鼠标切换文件、内联展示行级 Diff，以及点击/`/diff`/`Ctrl+G` 钻取完整 Diff 弹窗。

### P13：插件化执行沙箱、会话分叉与多模型扩展（已完成）
- [x] **P13-1 可插拔执行沙箱 (`SandboxServiceKey`)**：解耦 `tool-shell` 进程执行，提供 L1 本地进程/环境变量/目录隔离沙箱与 L2 Docker/WSL 容器沙箱适配器。
- [x] **P13-2 Append-only 会话分叉 (`fork`) 与轨迹视图 (`Trajectory`)**：基于 `storage-jsonl` 支持 `/fork` 从指定节点分叉，并支持按步骤检视提示词、工具调用与审批轨迹。
- [x] **P13-3 多模型后端扩展**：补充 Anthropic Messages API 等模型适配器插件。

### P14：Cordis 时空可组合内核升级与创造者模式（已完成，对齐 DSH 核心）
- [x] **P14-1 完整时空可组合性**：升级 `PluginRuntime` 支持运行时动态挂载/卸载、服务就绪自动激活与依赖缺失级联休眠，配合 `PluginScope` 与 `ctx.effect` 精确回收全部副作用。
- [x] **P14-2 YAML 配置与本地插件自动发现**：支持 YAML 配置文件与 `.lincode/plugins/*.ts` 显式扫描及开关管理。
- [x] **P14-3 创造者模式 (`Creator Mode`) 热加载闭环**：对话中用 `scaffold_plugin` 编写并校验插件后直接热挂载生效。

### P15：多 Agent 协同、外部 Sub-agents 与插件生态（已完成）
- [x] **P15-1 子代理编排服务 (`SubagentServiceKey`)**：支持隔离上下文、独立会话分叉、共享预算与父子取消传播。
- [x] **P15-2 外部编码 Agent 子代理接入**：将 Claude Code、Codex 或其他 CLI Agent 作为受控子代理接入编排工作流。
- [x] **P15-3 独立 npm 包插件加载与声明式插件市场清单**：`configs/*.json|yaml` 支持 npm 包名导入、API 版本校验与权限分级清单。

### P16：本地 Web UI 与 HTTP/SSE 控制面（已完成）
- [x] **P16-0 契约扩展**：新增 `WebServerServiceKey` / `WebServerService` / `WebServerInfo` 并经 `src/sdk.ts` 导出。
- [x] **P16-1 Web 基础设施**：`src/web/{security,sse-hub,approval-bridge,api-router}.ts`（恒定时间令牌比对、Origin/Host 防护、一次性 SSE 票据、限流 Body、SSE 连接池与心跳、审批挂起桥接、依赖注入 REST 路由）。
- [x] **P16-2 插件与前端 SPA**：`web-ui` 插件（activate 不 listen / start 监听 / 幂等停机清理）、原生 ESM 三栏工作台（流式对话、任务/变更/轨迹/子代理/插件面板、审批模态框、textContent 安全渲染）、`configs/{mock-web,deepseek-web}.yaml` 与 `npm.cmd run dev:web`。
- [x] **P16-3 测试套件**：`web-security` / `web-approval-bridge` 单测与 `web-ui-e2e` 真实 HTTP+SSE 端到端测试（审批写入、会话分叉、干净停机释放端口），全量 223 项测试通过。
- [x] **P16-4 文档同步**：新增 `docs/modules/11-web-ui.md`，架构索引升级为十一大板块。

### P17：长上下文自动压缩与 Token 预算治理（已完成）
- [x] **P17-1 契约与核心引擎**：新增 `CompactionServiceKey`（`src/contracts/services.ts` + `src/sdk.ts`）与 `src/context/compaction.ts`（Token 估算、Tier 1 工具输出头尾剪裁、原子分组边界切分、结构化摘要提示词与确定性抽取兜底）。
- [x] **P17-2 插件与集成**：新增 `compaction-basic` 插件（`/compact` 命令、`<sessionId>.compact.json` 旁路持久化），与 `context-basic` 和 `agent-loop` 通过 `optionalRequires` 集成。
- [x] **P17-3 测试与文档**：新增 `tests/unit/compaction.test.ts`，同步更新模块文档与进度看板。

### v1.2.9–v1.2.11：交互体验、MCP 完整协议与发布工程化（已完成）
- [x] **MCP 完整能力与发布工程**：`mcp-client` 支持 Tools / Resources / Prompts 与 `/mcp` 弹窗；新增 `scripts/verify-plugin-pkg.mjs`（`plugin:check`）与 `.github/workflows/ci.yml` 跨平台 CI。
- [x] **模型管理与内联配置**：`/models` 支持 `Ctrl+K` / `/models key` 就地配置 API Key、紧凑自适应弹窗排版，并同步 2026 主流模型目录。
- [x] **TUI 渲染与交互提问 (`tool-question`)**：新增终端 Markdown 流式渲染、`composeDiffFrame` 差量防闪烁重绘、连续 3+ 工具分组折叠（`Ctrl+E`）、`tool-question` 交互提问工具与底部非遮挡 `PromptDock`，并强化 `AgentLoop` 超时重发、空回复重试与 `length` 自动续写。

## 13. 后续选修与 P18+ 规划方向（规划中，一次只选一项）

> 以下方向均属**未实现规划**，按「每次聚焦一个可验收小阶段、完成测试与文档闭环后再推进」的节奏演进：

| 方向 | 解决的问题 | 当前基础与待补缺口 |
| --- | --- | --- |
| ~~Web UI~~（P16 / P18 已落地） | 可视化会话、配置和审批 | 已交付：`web-ui` 插件 + `src/web/` 控制面 + TUI-Twin 1:1 复刻（`PromptDock`、`/` 弹窗、内联 Key/压缩控制） |
| ~~RAG / 检索~~（`rag-basic` 已落地） | 大量资料的相关片段选择 | 已交付：`RagServiceKey` + BM25 + 向量相似度 + RRF 混合检索 + `rag_search` / `/rag` |
| ~~多 Agent~~（P15 已落地） | 并行或不同能力的任务协作 | 已交付：`SubagentServiceKey` + `subagent-external`（后续可在 P20 深化实时看板与独立取消） |
| ~~热重载~~（P14 已落地） | 运行时挂载/替换插件而不重启 | 已交付：`PluginRuntime.reload` / `mount_plugin` / `Creator Mode`（后续可扩展状态快照迁移） |
| ~~远程沙箱~~（`sandbox-remote` 已落地） | 隔离不可信代码或命令 | 已交付：HTTP JSON 远程沙箱适配器 + Bearer 认证 + 环境变量清洗 |
| ~~Cordis 迁移~~（已评估定案） | 复用成熟生命周期框架 | 已定案：保留自研 `PluginRuntime` + `dsh-compat` 兼容层，不整体迁移 |
| ~~C 扩展工具~~（`tool-native-c` 已落地） | 将已有 C 能力接入 Agent | 已交付：子进程 NDJSON 通信桥 (`native-bridge`) + `tool-native-c` 插件 |

### P18：Web UI 与 TUI 能力对齐（已完成）
- [x] **Web 提问桥接 (`WebQuestionBridge`)**：在 `src/web/question-bridge.ts` 接入 `ui:question:request` 事件与 `/api/questions/:id/answer` 端点，让 `tool-question` 在 Web 工作台具备与 TUI `PromptDock` 等价的单/多选与自定义文本交互。
- [x] **Web 端模型 Key 与压缩控制**：打通 `ModelSwitcherService.setApiKey` / `getMaskedApiKey` 与 `CompactionService.compact` 的安全 REST 接口（白名单环境校验、不回传明文 Key），在前端提供上下文占比、一键 `/compact` 与内联配置 Key 弹窗。
- [x] **TUI-Twin 视觉孪生与默认预设对齐**：重构 `src/web/public/` 为与 `cli-tui` 1:1 同构的欢迎首页/双栏工作台/`PromptDock`/`/` 命令弹窗体系，并将 `tool-question` 纳入 `mock-web.yaml`、`deepseek-web.yaml` 与 `mock-tui.json`。

### P19：确定性评测基线与真实模型回归（已完成，落实 [TESTING.md](TESTING.md) §4–§5）
- [x] **5 任务端到端评测集**：新增 `src/eval/agent-eval.ts` 与 `scripts/eval-agent.mjs`（`npm.cmd run eval:agent`），覆盖「计算、文档问答、受控写入、中断恢复、拒绝与预算」，已完成 Mock 3 轮门禁（15/15）及 `configs/deepseek-tui.json` 真实模型 3 轮回归（15/15，`108320 tokens`）。
- [x] **多轮压缩与恢复长程回归**：新增 `tests/integration/compaction-fork-regression.test.ts`，验证跨多次 `/compact` 与会话 `/fork` 后的工具调用配对完整性与事实保留率。

### P20：MCP 远程传输、事件钩子与多 Agent 可观测性（已完成）
- [x] **MCP 远程传输与健壮性**：新增 `src/tools/mcp-transport.ts` 抽象 `McpTransport`（`StdioMcpConnection` + `StreamableHttpMcpConnection`），支持 Streamable HTTP POST JSON-RPC、`text/event-stream` SSE 响应解析、`Mcp-Session-Id` 会话追踪与过期自动重初始化、自定义请求头及指数退避重连，`/mcp` 支持展示传输类型、连接状态与重连次数。
- [x] **声明式生命周期钩子 (`hooks`)**：新增 `HookServiceKey`（`src/contracts/services.ts` / `src/sdk.ts`）与 `src/plugins/hooks.ts`（配置注册 `"hooks"`、`/hooks` 命令、`agent:turn:end` 事件触发 `TurnEnd`），在 `tools.ts` 中以 `optionalRequires` 方式在 `PolicyService.evaluate` 放行后执行 `PreToolUse` / `PostToolUse`，支持 glob/正则匹配、超时 `fail-closed` 与环境变量脱敏，严守策略优先与零跨插件耦合边界。
- [x] **子代理实时观测面板**：扩展 `SubagentService.getBudgetSnapshot` 与 `subagent:progress` 实时进度追踪；TUI 侧边栏与 `/agents` 弹窗支持共享步数/工具预算、实时进度、详情钻取与 `c`/`x` 快捷取消；Web UI 补齐 `subagent:*` SSE 实时刷新、侧边栏子代理观测区、`/api/subagents/cancel-all` 与 `/agents` 弹窗全部取消控制。

### P21：工作区配置发现与插件分发打磨（已完成）
- [x] **全局 CLI 本地配置合并**：新增 `src/config/workspace-config.ts` 与 `bootstrap.ts` `resolveBootstrapAppConfig`（支持 `--no-local-config` 关闭），全局 `lincode` / `lin` 在任意工作目录启动时自动按 `.lincode/config.{yaml,yml,json}` 发现并安全合并局部配置（严格禁止放宽 `mode-manager`、`registry.maxPermissionTier`、`registry.allowedPackages`、`autoDiscover.enabled` 或修改受保护安全/审批/沙箱/钩子插件）。
- [x] **Creator Mode 独立包脚手架**：扩展 `plugin-builder` 的 `scaffold_plugin` 新增 `packageFormat: "npm"`、`packageName` 与 `permissionTier` 参数，生成含 `package.json`（`type: "module"` + `lincode` 清单）、`index.mjs`（支持 `native` / `dsh`）与 `README.md` 的标准独立 npm 插件包，与 `npm run plugin:check` 校验规则完全对齐。

### P22：大文件模块化拆分与可维护性治理（已完成）
- [x] **Web 前端原生 ESM 拆分与纯单测**：将 `src/web/public/app.js` 中的纯函数格式化/校验、DOM/Markdown/Diff 渲染与全局状态/REST 封装抽离至 `formatters.js`、`markdown.js`、`state.js`，纳入 `src/web/api-router.ts` `STATIC_FILES` 固定白名单；新增 `tests/unit/web-frontend-helpers.test.ts`，并补齐 `GET /api/hooks`（`HookServiceKey`）、`/hooks` 弹窗与 `/mcp servers` 连接/重连状态展示。
- [x] **构建器模板拆层**：将 `src/plugins/plugin-builder.ts` 的契约摘要与单文件/独立 npm 包模板生成器抽离至 `src/plugins/plugin-builder-templates.ts`，保持零跨插件耦合与契约完全兼容。

### P23：插件分发闭环、热重载状态保活与实时可观测增强（已完成）
- [x] **独立 `dist/` 产物与外部 npm 插件真实消费回归**：在 `tests/integration/packaging-and-npm-plugin.test.ts` 验证 `npm run build` 编译后的 `dist/src/sdk.js` 关键契约导出与独立 npm 插件包端到端执行闭环。
- [x] **PluginRuntime 热重载状态快照保活**：在 `src/contracts/plugin.ts` 与 `src/runtime/plugin-runtime.ts` 的 `reload()` 新增 `onSaveState` / `getRestoredState`（及 `PluginDefinition.saveState`）状态快照迁移与回滚保活能力，并在 `task-plan.ts` 与 `compaction-basic.ts` 接入。
- [x] **子代理步内实时步数与预算递增广播**：在 `src/subagent/runner.ts` 与 `src/plugins/subagent.ts` 实现每步/每次工具调用实时递增并随 `subagent:progress` 广播 `steps`、`toolCallsExecuted` 与 `budget` 快照，联动 TUI 与 Web UI 实时刷新。

### P24：评测扩展、Token/成本看板与 `/doctor` 自检（已完成）
- [x] **进阶 Agent 评测矩阵与 `/cost` 统计**：扩展 `src/eval/agent-eval.ts` 与 `scripts/eval-agent.mjs` 支持 `suite: "extended"`（8 项任务，新增 `subagent_collab`、`http_mcp_reconnect`、`hooks_guard`）；在 `src/plugins/trajectory.ts` 注册 `/cost` 统计当前会话每回合与累计 Token/步数开销。
- [x] **离线诊断命令 `/doctor` 与 `--doctor`**：新增 `src/diagnostics/doctor.ts`，并在 `src/plugins/commands.ts`（`/doctor`）与 `src/bootstrap.ts`（`--doctor`）提供 Node 环境、API Key 就绪度（零明文回传）与 `.lincode/config.*` 工作区安全边界诊断；新增 `tests/unit/doctor.test.ts`。

### P25：CLI 快捷参数切换、Web 弹窗引擎拆层与双向命令补齐（已完成）
- [x] **CLI 启动参数解析与 `--web` 一键切换**：新增 `src/config/cli-args.ts`（`parseBootstrapCliArgs`、`formatCliHelpText`、`applyWebModeOverride`）并接入 `src/bootstrap.ts`，支持 `--help` / `-h`、`--version` / `-v`、`--web`、`--port <n>`、`--doctor`、`--no-local-config` 与 `--config <path>`，允许任意配置一键切换至浏览器 Web 工作台；新增 `tests/unit/cli-args.test.ts`。
- [x] **Web 弹窗引擎拆层与 `/cost` / `/doctor` 弹窗对齐**：从 `src/web/public/app.js` 抽离通用弹窗引擎 [modal-engine.js](file:///e:/LinCode/src/web/public/modal-engine.js) 纳入 `STATIC_FILES` 白名单，并新增 Web `/cost` 与 `/doctor` 居中弹窗与 `/help` 导航入口。

### P26：无头单轮 CLI (`--print`)、工作区项目记忆 (`@file`) 与斜杠弹窗对齐（已完成）
- [x] **无头单轮 CLI 与会话直达 (`--print` / `-p`, `--json`, `--session`)**：扩展 [cli-args.ts](file:///e:/LinCode/src/config/cli-args.ts)（`applyCliConfigOverrides`）与新增 [headless.ts](file:///e:/LinCode/src/cli/headless.ts) 接入 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts)，支持内联提示词与管道 `stdin` 输入、结构化 JSON 输出（含 `usage`）与 `--session` / `--resume` 直接恢复持久化会话并干净退出；新增 [headless.test.ts](file:///e:/LinCode/tests/unit/headless.test.ts)。
- [x] **工作区规范记忆与 `@file` 上下文注入**：新增 [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts) 并在 [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts) 瞬态注入 `LINCODE.md` / `.lincode/LINCODE.md` / `AGENTS.md` / `.lincode/rules/*.md` 与用户 `@path` 文件内容，严格复用 `path-guard.ts` 拦截 `.env`、`.git`、`../`、UNC、符号链接逃逸与二进制文件；新增 [project-memory.test.ts](file:///e:/LinCode/tests/unit/project-memory.test.ts)。
- [x] **TUI 命令弹窗与看板同步收口**：在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts) 与 [hooks.ts](file:///e:/LinCode/src/plugins/hooks.ts) 为 `/doctor` 与空 `/hooks` 补齐 `DialogServiceKey` 弹窗对齐并在 [cli-tui/commands.ts](file:///e:/LinCode/src/plugins/cli-tui/commands.ts) 补全 `/hooks` 排序，同步更新 `README.md` 与 `docs/PROGRESS.md` 阶段看板。

### P27：自定义项目斜杠命令、Web `@file` 自动补全与 `PromptDock` 拆层（已完成）
- [x] **自定义 Markdown 斜杠命令 (`.lincode/commands/*.md`)**：新增 [custom-commands.ts](file:///e:/LinCode/src/context/custom-commands.ts) 并扩展 [services.ts](file:///e:/LinCode/src/contracts/services.ts)（`action: "prompt"`）与 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts)（自动扫描、前置冲突保护、`/commands reload` 热重载），打通 `cli`、`cli-tui` 与 `web-ui` 的 `$ARGUMENTS` / `$1..$9` Prompt 自动提交闭环；新增 [custom-commands.test.ts](file:///e:/LinCode/tests/unit/custom-commands.test.ts)。
- [x] **Web `@file` 自动补全与 `PromptDock` 模块拆层**：在 [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts) 新增 `listSafeWorkspaceFiles` 并接入 [api-router.ts](file:///e:/LinCode/src/web/api-router.ts) `GET /api/files`；在 [app.js](file:///e:/LinCode/src/web/public/app.js) 实现输入 `@` 时实时防抖检索并插入 `@path`；抽离 [prompt-dock.js](file:///e:/LinCode/src/web/public/prompt-dock.js) 纳入 `STATIC_FILES` 白名单并补充 E2E 校验。

### P28：TUI `@file` 实时自动补全、`/commands` 弹窗与 Web `modals.js` 拆层（已完成）
- [x] **TUI `@file` 实时补全与竞态丢弃**：在 [project-memory.ts](file:///e:/LinCode/src/context/project-memory.ts) 抽离共享 `findAtMentionBeforeCursor`；新增 [autocomplete.ts](file:///e:/LinCode/src/plugins/cli-tui/autocomplete.ts)（`TuiAutocompleteController`）并接入 [cli-tui/index.ts](file:///e:/LinCode/src/plugins/cli-tui/index.ts)，支持 `/` 命令与 `@file` 工作区文件实时防抖补全、防乱序竞态丢弃与鼠标滚轮/点击联动，并修复 [cli-tui/commands.ts](file:///e:/LinCode/src/plugins/cli-tui/commands.ts) 无 `CommandRegistry` 时忽略斜杠过滤词的问题。
- [x] **`/commands` 弹窗对齐与 Web `modals.js` 拆层**：在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts) 为 `/commands` 接入 `DialogServiceKey` 搜索与模板正文二级预览弹窗并同步排序；将全部业务弹窗视图从 [app.js](file:///e:/LinCode/src/web/public/app.js) 抽离至独立原生 ESM 模块 [modals.js](file:///e:/LinCode/src/web/public/modals.js) 纳入 `STATIC_FILES` 固定白名单并补充 E2E 校验。

### P29：`--continue` 最近会话恢复、历史 Token 持久回溯与 Web `transcript.js` 拆层（已完成）
- [x] **`--continue` / `-c` 最近会话直达**：在 [jsonl-store.ts](file:///e:/LinCode/src/storage/jsonl-store.ts) 新增 `findLatestSessionId` 并在 [cli-args.ts](file:///e:/LinCode/src/config/cli-args.ts) 与 [bootstrap.ts](file:///e:/LinCode/src/bootstrap.ts) 支持 `-c` / `--continue` 自动绑定工作区最近一次持久化会话（支持 TUI / Web / 无头 `--print`），新增单元测试。
- [x] **历史 Token 用量持久回溯与 `transcript.js` 拆层**：在 [model.ts](file:///e:/LinCode/src/contracts/model.ts) 为 `ChatMessage` 扩展可选 `usage` 元数据（各模型 Wire 序列化器仍严格裁剪不外发），在 [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts)、[trajectory-recorder.ts](file:///e:/LinCode/src/storage/trajectory-recorder.ts) 与 [renderer.ts](file:///e:/LinCode/src/plugins/cli-tui/renderer.ts) 联动实现重启后 `/cost`、执行轨迹与 TUI/Web Token 计数自动回溯；抽离 [transcript.js](file:///e:/LinCode/src/web/public/transcript.js) 纳入 `STATIC_FILES` 固定白名单并完成 E2E 验证。

### P30：流式取消部分内容保留、`/init` 项目引导与 `/mcp ping` 探活（已完成）
- [x] **流式取消部分输出持久化保留**：在 [agent-loop.ts](file:///e:/LinCode/src/plugins/agent-loop.ts) 新增 `savePartialAndCancel` 与步内 `stepStreamedText` 累计，在 `AbortSignal` 取消时（不破坏未闭合 `toolCalls` 配对前提下）保留已流式输出的文本并附 `[生成已取消]` 存入会话历史，在 [plugin-agent.test.ts](file:///e:/LinCode/tests/integration/plugin-agent.test.ts) 补充回归测试。
- [x] **`/init` 工作区 `LINCODE.md` 规范引导**：新增 [project-init.ts](file:///e:/LinCode/src/context/project-init.ts) 扫描工作区 `package.json`、`tsconfig.json` 与目录生成精简 `LINCODE.md` 模板（复用 `path-guard.ts`，默认防误覆盖并支持 `--force`），在 [commands.ts](file:///e:/LinCode/src/plugins/commands.ts)、[cli-tui/commands.ts](file:///e:/LinCode/src/plugins/cli-tui/commands.ts)、[formatters.js](file:///e:/LinCode/src/web/public/formatters.js)、[modals.js](file:///e:/LinCode/src/web/public/modals.js) 与 [app.js](file:///e:/LinCode/src/web/public/app.js) 完成 TUI/Web/CLI 对齐，新增 [project-init.test.ts](file:///e:/LinCode/tests/unit/project-init.test.ts)。
- [x] **`/mcp ping` 服务探活子命令**：在 [mcp-client.ts](file:///e:/LinCode/src/plugins/mcp-client.ts) 扩展 `/mcp ping [server]`（发送 JSON-RPC `ping` 请求测算往返时延，遇 `-32601 Method not found` 自动降级探测 `tools/list`），并在 [external-and-mcp.test.ts](file:///e:/LinCode/tests/integration/external-and-mcp.test.ts) 完成 HTTP MCP 端到端验证。

训练模型、微调、浏览器自动化、在线插件市场与桌面壳仍不属于近期必做项。

## 14. 每阶段固定复盘

1. 我能不看代码描述输入到输出的全过程吗？
2. 这个阶段新增了哪些状态，由谁创建和释放？
3. 我能稳定重现一个失败情况吗？
4. 哪些验证已经由用户执行，哪些仍只是静态判断？
5. 下一阶段真正依赖什么，哪些功能可以继续延后？

把答案写入 [进度记录模板](PROGRESS.md)，然后再进入下一阶段。
