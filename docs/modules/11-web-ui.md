# 11 · 本地 Web UI 与 HTTP/SSE 控制面

## 1. 职责与边界

- **负责**：浏览器单页工作台（`src/web/public/`：三栏布局、流式对话、任务/变更/轨迹/子代理/插件面板、审批模态框）、本地 HTTP REST 控制面与 SSE 实时事件流（`web-ui` 插件 + `src/web/` 基础设施）、认证令牌与 Origin/Host 防护、一次性 SSE 票据、`ui:approval:request` 与 Web 端审批决策的异步桥接。
- **不负责**：具体业务逻辑（对话循环、会话存储、权限策略、插件管理等均由对应板块通过 `ServiceKey` 提供）；`web-ui` 与 `src/web/*` 零导入其他插件实现，是「一切皆插件」的纯替换式 UI：配置中以 `web-ui` 替换 `cli-tui` 即可获得等价工作台能力。

## 2. 代码与测试白名单

开发本板块时，**仅需按需读取以下文件**：

- **Web 基础设施（纯模块，不依赖 PluginRuntime）**：
  - [security.ts](file:///e:/LinCode/src/web/security.ts)（`generateAuthToken`、`verifyBearerToken` 恒定时间比对、`validateOriginAndHost`、`SseTicketStore`、`readJsonBody` 限流、`HttpError`）
  - [sse-hub.ts](file:///e:/LinCode/src/web/sse-hub.ts)（`SseHub` 连接池、递增事件 ID、心跳 unref、`closeAll` 强制销毁）
  - [approval-bridge.ts](file:///e:/LinCode/src/web/approval-bridge.ts)（`WebApprovalBridge` 挂起队列、超时/AbortSignal/dispose 结案）
  - [api-router.ts](file:///e:/LinCode/src/web/api-router.ts)（`createWebApiHandler` 依赖注入路由、单实例 Turn 控制器、静态资源固定白名单）
- **插件实现**：
  - [web-ui.ts](file:///e:/LinCode/src/plugins/web-ui.ts)（`createWebUiPlugin`：配置校验、事件订阅广播、生命周期管理）
- **前端 SPA（原生 ESM，零依赖）**：
  - [index.html](file:///e:/LinCode/src/web/public/index.html)（三栏工作台骨架与审批模态框）
  - [styles.css](file:///e:/LinCode/src/web/public/styles.css)（深色科技风 CSS Variables，Plan 蓝 / Build 紫）
  - [app.js](file:///e:/LinCode/src/web/public/app.js)（令牌管理、SSE 订阅重连、流式渲染、Diff 高亮与交互控制）
- **配置预设**：[mock-web.yaml](file:///e:/LinCode/configs/mock-web.yaml)、[deepseek-web.yaml](file:///e:/LinCode/configs/deepseek-web.yaml)
- **测试文件**：
  - [web-security.test.ts](file:///e:/LinCode/tests/unit/web-security.test.ts)
  - [web-approval-bridge.test.ts](file:///e:/LinCode/tests/unit/web-approval-bridge.test.ts)
  - [web-ui-e2e.test.ts](file:///e:/LinCode/tests/integration/web-ui-e2e.test.ts)

## 3. 契约接口速查（[services.ts](file:///e:/LinCode/src/contracts/services.ts)）

- **提供**：`WebServerServiceKey`（`"ui.web.server"`），接口 `WebServerService`（`getInfo(): WebServerInfo`、`getAuthToken()` 仅供进程内集成方读取，严禁写入日志）。
- **必需消费**：`AgentRunnerKey`、`SessionServiceKey`。
- **可选消费**：`SessionManagerKey`、`ModeServiceKey`、`PermissionServiceKey`、`TaskPlanServiceKey`、`ModelSwitcherKey`、`TrajectoryServiceKey`、`PluginManagerKey`、`SubagentServiceKey`（未装配时对应 API 返回 `null`/`[]` 或 `501`）。
- **审批协作**：复用 `approval-tui` 发出的 `ui:approval:request` 事件（`ApprovalUiEvent`），不直接依赖 `ApprovalPortKey`。

## 4. 核心机制与不变量

1. **激活期不阻塞**：`activate()` 仅实例化基础设施、注册服务与事件订阅；`server.listen()` 必须在 `start()`（由 `startDeferred()` 触发）中执行。`stop()` 与 `ctx.onDispose` 共用幂等清理：中止在途 Turn → `approvalBridge.dispose()` → `sseHub.closeAll()` → `ticketStore.clear()` → `server.close()` + `closeAllConnections()`，保证 `runtime.stop()` 不被活跃 TCP 连接挂起。
2. **审批挂起 Promise 契约**：`approval-tui` 在 `ctx.emit("ui:approval:request")` resolve 后若未 `respond()` 会立即默认拒绝。因此 `WebApprovalBridge.handleApprovalEvent` 必须返回挂起的 `Promise<void>`，直到用户决策 / 超时 / `signal` 中止 / 卸载时**先 `ev.respond(approved)` 再 resolve**。
3. **安全防线**：
   - 除 `GET /api/health` 与静态资源外全部端点需 `Authorization: Bearer <token>`（`crypto.timingSafeEqual` 恒定时间比对）；`/api/events` 例外改用一次性 SSE 票据（30s TTL、单次消费）。
   - `allowRemote === false`（默认）时 Host 头必须匹配回环地址（防 DNS Rebinding）；携带 `Origin` 头必须精确匹配允许来源（防 CSRF）；非回环绑定必须显式 `allowRemote: true` 且提供长度 >= 32 的固定令牌。
   - 令牌经启动横幅 `#token=` 传递，前端存入 `sessionStorage` 后立即 `history.replaceState` 抹除地址栏；日志、错误与 `/api/health` 绝不包含令牌；`model:switched` 事件脱敏后才广播（原始载荷含 provider 实例）。
   - 请求体限流（默认 256 KB，超出 `413`）；静态资源仅允许 `index.html` / `styles.css` / `app.js` 固定白名单，严禁拼接用户输入路径。
4. **前端 XSS 防线**：所有模型输出、工具参数、文件路径与 Diff 一律 `textContent` / `createElement` 渲染，严禁对不可信内容拼接 `innerHTML`（防 Prompt Injection 窃取 Bearer Token）。
5. **并发与边界**：单实例 `activeTurnController` 防止并发 `runTurn` 污染同一会话（运行中返回 `409`）；所有 Body/Query/路径参数以 `unknown` 接收并运行时收窄；SSE 心跳定时器 `unref`，单客户端写入异常自动移除不连累其他客户端。

## 5. 局部验证命令

```powershell
node --test tests/unit/web-security.test.ts tests/unit/web-approval-bridge.test.ts tests/integration/web-ui-e2e.test.ts
npm.cmd run typecheck
# 手动冒烟（浏览器打开启动横幅中的 http://127.0.0.1:3847/#token=...）
npm.cmd run dev:web
```