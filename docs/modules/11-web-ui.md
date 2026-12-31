# 11 · 本地 Web UI 与 HTTP/SSE 控制面

## 1. 职责与边界

- **负责**：浏览器 TUI-Twin 工作台（`src/web/public/`：与 `cli-tui` 1:1 对齐的欢迎首页/双栏对话流、右侧任务规划与变更 Diff 边栏、底部原地非遮挡 `PromptDock` 审批与 `tool-question` 交互、`/` 斜杠命令浮层、统一居中模态弹窗、零 `innerHTML` Markdown 表格/代码块渲染与可选左侧会话抽屉）、本地 HTTP REST 控制面与 SSE 实时事件流（`web-ui` 插件 + `src/web/` 基础设施）、认证令牌与 Origin/Host 防护、一次性 SSE 票据、`ui:approval:request`（含会话级审批记忆）与 `ui:question:request` 异步桥接。
- **不负责**：具体业务逻辑（对话循环、会话存储、权限策略、插件管理等均由对应板块通过 `ServiceKey` 提供）；`web-ui` 与 `src/web/*` 零导入其他插件实现，是「一切皆插件」的纯替换式 UI：配置中以 `web-ui` 替换 `cli-tui` 即可获得等价工作台能力。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **Web 基础设施（纯模块，不依赖 PluginRuntime）**：
  - [security.ts](../../src/web/security.ts)（`generateAuthToken`、`verifyBearerToken` 恒定时间比对、`validateOriginAndHost`、`SseTicketStore`、`readJsonBody` 限流、`HttpError`）
  - [sse-hub.ts](../../src/web/sse-hub.ts)（`SseHub` 连接池、递增事件 ID、心跳 unref、`closeAll` 强制销毁）
  - [approval-bridge.ts](../../src/web/approval-bridge.ts)（`WebApprovalBridge` 挂起队列、会话级审批记忆、超时/AbortSignal/dispose 结案）
  - [question-bridge.ts](../../src/web/question-bridge.ts)（`WebQuestionBridge` `ui:question:request` 挂起桥接与超时/取消/dispose 结案）
  - [api-router.ts](../../src/web/api-router.ts)（`createWebApiHandler` 依赖注入路由、单实例 Turn 控制器、模型提供商/模型探测端点、Key 脱敏配置、压缩/RAG/导出/命令端点、受守卫保护的 `/api/files/download` 文件下载、插件扩展路由与面板端点、静态资源固定白名单）
- **插件实现**：
  - [web-ui.ts](../../src/plugins/web-ui.ts)（`createWebUiPlugin`：配置校验、事件订阅广播、生命周期管理）
- **前端 SPA（原生 ESM，零依赖）**：
  - [index.html](../../src/web/public/index.html)（TUI-Twin 双态视图、原地 `PromptDock`、居中模态弹窗与会话抽屉骨架）
  - [styles.css](../../src/web/public/styles.css)（对齐 `cli-tui` 配色与等宽终端布局，Plan 蓝 / Build 紫）
  - [formatters.js](../../src/web/public/formatters.js) / [markdown.js](../../src/web/public/markdown.js) / [modal-engine.js](../../src/web/public/modal-engine.js) / [modals.js](../../src/web/public/modals.js) / [prompt-dock.js](../../src/web/public/prompt-dock.js) / [transcript.js](../../src/web/public/transcript.js) / [state.js](../../src/web/public/state.js) / [app.js](../../src/web/public/app.js)（纯函数格式化、零 `innerHTML` DOM/Markdown 与富产物/一键下载卡片渲染、支持复选框/多选与表单字段的通用弹窗引擎、业务弹窗集合含模型提供商管理/模型发现选择器/`/init` 与 `/help`、交互组件 `PromptDock`、对话流与工具分组渲染、状态与 REST/SSE 订阅、`/` 与 `@file` 自动补全、按钮/拖拽/`Ctrl+V` 贴图附件）
- **配置预设**：[default-web.yaml](../../configs/default-web.yaml)、[mock-web.yaml](../../configs/mock-web.yaml)
- **测试文件**：
  - [web-security.test.ts](../../tests/unit/web-security.test.ts)
  - [web-approval-bridge.test.ts](../../tests/unit/web-approval-bridge.test.ts)
  - [web-question-bridge.test.ts](../../tests/unit/web-question-bridge.test.ts)
  - [web-frontend-helpers.test.ts](../../tests/unit/web-frontend-helpers.test.ts)
  - [web-ui-e2e.test.ts](../../tests/integration/web-ui-e2e.test.ts)

## 3. 契约接口速查（[services.ts](../../src/contracts/services.ts)）

- **提供**：`WebServerServiceKey`（`"ui.web.server"`），接口 `WebServerService`（`getInfo(): WebServerInfo`、`getAuthToken()` 仅供进程内集成方读取，严禁写入日志；插件扩展入口 `registerRoute`、`registerPanel` / `listPanels`、`registerSettingsSection` / `listSettingsSections`）。
- **必需消费**：`AgentRunnerKey`、`SessionServiceKey`。
- **可选消费**：`SessionManagerKey`、`ModeServiceKey`、`PermissionServiceKey`、`TaskPlanServiceKey`、`ModelSwitcherKey`、`TrajectoryServiceKey`、`PluginManagerKey`、`SubagentServiceKey`、`CompactionServiceKey`、`RagServiceKey`、`HookServiceKey`、`CommandRegistryKey`、`ToolRegistryKey`（未装配时对应 API 返回 `null`/`[]` 或 `501`）。
- **审批与提问协作**：复用 `approval-tui` 发出的 `ui:approval:request`（`ApprovalUiEvent`）与 `tool-question` 发出的 `ui:question:request`（`QuestionUiEvent`），不直接依赖具体端口或工具实现。

## 4. 核心机制与不变量

1. **激活期不阻塞**：`activate()` 仅实例化基础设施、注册服务与事件订阅；`server.listen()` 必须在 `start()`（由 `startDeferred()` 触发）中执行。`stop()` 与 `ctx.onDispose` 共用幂等清理：中止在途 Turn → `approvalBridge.dispose()` → `sseHub.closeAll()` → `ticketStore.clear()` → `server.close()` + `closeAllConnections()`，保证 `runtime.stop()` 不被活跃 TCP 连接挂起。
2. **审批与提问接管**。Web 监听器同步调用 `ev.claim()` 接管请求，桥接等待用户答复，并在超时、中止或卸载时清理挂起项。普通事件监听器的超时与用户响应期限独立。没有界面接管或答复时，审批默认拒绝，提问返回取消。
3. **安全防线**：
   - 除 `GET /api/health` 与静态资源外全部端点需 `Authorization: Bearer <token>`（`crypto.timingSafeEqual` 恒定时间比对）；`/api/events` 例外改用一次性 SSE 票据（30s TTL、单次消费）。
   - `allowRemote === false`（默认）时 Host 头必须匹配回环地址（防 DNS Rebinding）；携带 `Origin` 头必须精确匹配允许来源（防 CSRF）；非回环绑定必须显式 `allowRemote: true` 且提供长度 >= 32 的固定令牌。
   - 令牌经启动横幅 `#token=` 传递，前端存入 `sessionStorage` 后立即 `history.replaceState` 抹除地址栏；日志、错误与 `/api/health` 绝不包含令牌；`model:switched` 事件脱敏后才广播（原始载荷含 provider 实例）。
   - 请求体限流（默认 256 KB，超出 `413`）；静态资源仅允许 `index.html` / `styles.css` / `app.js` / `formatters.js` / `markdown.js` / `modal-engine.js` / `modals.js` / `prompt-dock.js` / `state.js` / `transcript.js` / `favicon.svg` 固定白名单，严禁拼接用户输入路径。
   - **桌面宿主模式（`LINCODE_DESKTOP_HOST=1`）**：令牌由宿主通过子进程环境变量 `LINCODE_WEB_TOKEN` 传入，不写入 stdout/日志/URL；后端向 stdout 输出不含令牌的 `LINCODE_DESKTOP_READY` JSON 握手行，WebView2 经受控 `window.chrome.webview` 消息通道完成自动鉴权；监听 `stdin` EOF 优雅停机。`model-manager` 监听 `~/.lincode/models.json` 与 `credentials.json` 外部变更并经 SSE 广播 `models:updated` 自动刷新前端。
4. **前端 XSS 防线**：所有模型输出、工具参数、文件路径与 Diff 一律 `textContent` / `createElement` 渲染，严禁对不可信内容拼接 `innerHTML`（防 Prompt Injection 窃取 Bearer Token）。
5. **并发与边界**。同一会话内禁止并发回合（冲突返回 `409`），不同会话间允许在回合执行中切换会话、新建会话并独立运行（`GET /api/state` 与 `GET /api/sessions` 返回 `runningSessionIds`、`pendingApprovalSessionIds`、`pendingQuestionSessionIds`）。左侧会话列表严格按 `updatedAt` 倒序排列并展示相对时间标签（`刚刚`/`5m`/`15h`/`2d`），切换会话不打乱顺序。Body、Query 和路径参数以 `unknown` 接收并运行时收窄。SSE 心跳定时器调用 `unref`，客户端写入异常时移除该连接。
6. **流式增量补丁**：`agent:text:delta` 仅重渲当前 step 的 assistant 文本节点（`patchStreamingAssistantText`），不做全量 `replaceChildren`，保证流式输出期间工具分组/弹层按钮 DOM 稳定、鼠标点击可用；`agent:reasoning:delta` 则独立更新推理段，历史记录从 `reasoningContent` 恢复。结构性事件仍走全量渲染。权限切换 `/api/permission` 不受回合空闲互斥限制。

7. **会话导出**。会话面板支持下载 Markdown 和结构化 JSON。认证后的 `GET /api/session/export?id=<id>&format=transcript` 直接返回结构化 JSON，`GET /api/sessions/:id/export?format=transcript` 返回含 `content` 字段的响应。两条读取路由在回合运行期间可用。

8. **模型提供商与模型探测**。`GET /api/models/providers`、`POST /api/models/providers`、`DELETE /api/models/providers/:id` 与 `POST /api/models/discover` 统一管理 `~/.lincode/models.json` 中的提供商；探测由服务端代理请求并复用已保存凭证，响应只返回脱敏状态，绝不回传明文 Key。模型弹窗提供「提供商管理」入口与可用模型挑选器（实时搜索、全选当前可见项、显示计数与容量标签）；API Key 表单明确保存到 `~/.lincode/credentials.json`。

9. **备份与恢复、原厂插件保障与系统维护**。设置弹窗内置「备份与恢复」页签，对应 `/api/maintenance/overview`、`/api/maintenance/diagnose`、`/api/maintenance/repair`、`/api/maintenance/factory-plugins`、`/api/maintenance/backups`（含 `/preview` 与 `/restore`）、`/api/maintenance/clean` 与 `/api/maintenance/reset/{preview,execute}`；全部端点受 Bearer 令牌与 Origin/Host 守卫保护，且独立于业务插件运行，并按 `productId` 与 `workspaceStateDir` 隔离下游产品数据。
10. **三层叙事时间线与状态一致性**。对话流按 Turn 组织为「用户消息 → 工作过程区 → 永不折叠的 `final_answer` 正文与 `artifact` 卡片 → 尾标」：运行中展示里程碑播报（`commentary`）、底部活跃状态条与原地更新的 `agent:tool:progress` 进度条，失败工具折叠态亦内联单行错误摘要；已完成且含终态回答的回合默认将过程区折叠为一行摘要，`plumbing` 内部工具二级收纳。`/api/state` 下发 `toolMeta` 元数据字典，`task-plan` 与右侧 `Agents` 列表在历史会话切换/重启后分别从 `update_plan` 与子代理回执自动重建。

## 5. 局部验证命令

```powershell
node --test tests/unit/web-security.test.ts tests/unit/web-approval-bridge.test.ts tests/unit/web-question-bridge.test.ts tests/integration/web-ui-e2e.test.ts
npm.cmd run typecheck
# 手动冒烟（浏览器打开启动横幅中的 http://127.0.0.1:3847/#token=...；离线 Mock 可用 npm.cmd run dev:mock:web）
npm.cmd run dev:web
```
