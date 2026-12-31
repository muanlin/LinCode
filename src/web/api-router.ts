/**
 * LinCode - P16 REST 路由与静态资源分发 (api-router)
 *
 * 控制器风格纯函数路由：所有协作服务通过 WebApiDeps 依赖注入，
 * 不导入任何插件实现，便于独立单元测试。
 * 边界输入（Body / Query / 路径参数）一律以 unknown 接收并运行时收窄。
 */

import { readFile, stat } from "node:fs/promises";
import { loadClientPrefs, saveClientPrefsPatch } from "../config/client-prefs.ts";
import { getSeaAssetBuffer } from "../core/sea-assets.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { isSessionExportFormat } from "../contracts/services.ts";
import type {
  AgentRunner,
  CommandRegistry,
  CompactionService,
  HookService,
  ManagedPluginRecord,
  ModeService,
  ModelSwitcherService,
  PermissionService,
  PluginManagerService,
  SessionManager,
  SessionService,
  SessionSummary,
  SlashCommandIo,
  SubagentService,
  TaskPlanService,
  ToolRegistry,
  TrajectoryService,
  WebPanelSpec,
  WebPluginCatalogConfig,
  WebPluginRoute,
  WebSettingsSectionSpec
} from "../contracts/services.ts";
import type { ChatMessage as ModelChatMessage, ContentPart } from "../contracts/model.ts";
import { inferMimeTypeFromFilename, validateContentParts } from "../context/attachments.ts";
import { resolveSafeExistingPath } from "../core/path-guard.ts";
import { listSafeWorkspaceFiles } from "../context/project-memory.ts";
import { APP_VERSION } from "../version.ts";
import type { ApprovalScope, WebApprovalBridge } from "./approval-bridge.ts";
import type { MaintenanceProductProfile } from "../maintenance/index.ts";
import type { WebQuestionBridge } from "./question-bridge.ts";
import {
  HttpError,
  readJsonBody,
  validateOriginAndHost,
  verifyBearerToken,
  type SseTicketStore
} from "./security.ts";
import type { SseHub } from "./sse-hub.ts";
import { asRecord, assertSessionId, isPermissionMode, isRuntimeMode, isThinkingLevel, requireService, sendJson, sendJsonText } from "./http-helpers.ts";
import { handleMaintenanceRoute } from "./routes-maintenance.ts";
import { handleModelsRoute } from "./routes-models.ts";

export interface WebApiDeps {
  agentRunner: AgentRunner;
  sessionService: SessionService;
  sessionManager?: SessionManager | undefined;
  modeService?: ModeService | undefined;
  permissionService?: PermissionService | undefined;
  taskPlanService?: TaskPlanService | undefined;
  modelSwitcher?: ModelSwitcherService | undefined;
  trajectoryService?: TrajectoryService | undefined;
  pluginManager?: PluginManagerService | undefined;
  subagentService?: SubagentService | undefined;
  compactionService?: CompactionService | undefined;
  hookService?: HookService | undefined;
  commandRegistry?: CommandRegistry | undefined;
  toolRegistry?: ToolRegistry | undefined;
  pluginRoutes?: ReadonlyMap<string, WebPluginRoute> | undefined;
  pluginPanels?: ReadonlyMap<string, WebPanelSpec> | undefined;
  pluginSettingsSections?: ReadonlyMap<string, WebSettingsSectionSpec> | undefined;
  sseHub: SseHub;
  approvalBridge: WebApprovalBridge;
  questionBridge?: WebQuestionBridge | undefined;
  ticketStore: SseTicketStore;
  authToken: string;
  maxBodyBytes: number;
  publicDir: string;
  cwd?: string | undefined;
  maintenanceProfile?: MaintenanceProductProfile | undefined;
  brand?: {
    readonly productName?: string | undefined;
    readonly productVersion?: string | undefined;
    readonly tagline?: string | undefined;
    readonly cliCommand?: string | undefined;
    readonly stateDir?: string | undefined;
    readonly welcomeChips?: readonly { readonly label: string; readonly prompt: string }[] | undefined;
  } | undefined;
  pluginCatalog?: WebPluginCatalogConfig | undefined;
  hostCheck: { host: string; port: number; allowRemote: boolean };
  /** 异步 Turn 失败时的脱敏日志出口（不含令牌） */
  onTurnError?: ((message: string, sessionId?: string) => void) | undefined;
  /** Turn 控制器变化通知：插件停机时据此中止进行中的回合 */
  onTurnController?: ((controller: AbortController | undefined) => void) | undefined;
  /** 活跃回合集合变化通知：插件停机时据此中止所有后台会话回合 */
  onActiveTurnsChanged?: ((turns: ReadonlyMap<string, AbortController>) => void) | undefined;
}

const SSE_TICKET_TTL_MS = 30_000;

/** 静态资源固定白名单：严禁拼接用户输入路径访问文件系统 */
const STATIC_FILES: Readonly<Record<string, { file: string; contentType: string }>> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/styles/tokens.css": { file: "styles/tokens.css", contentType: "text/css; charset=utf-8" },
  "/styles/layout.css": { file: "styles/layout.css", contentType: "text/css; charset=utf-8" },
  "/styles/plugins.css": { file: "styles/plugins.css", contentType: "text/css; charset=utf-8" },
  "/styles/chat.css": { file: "styles/chat.css", contentType: "text/css; charset=utf-8" },
  "/styles/composer.css": { file: "styles/composer.css", contentType: "text/css; charset=utf-8" },
  "/styles/settings.css": { file: "styles/settings.css", contentType: "text/css; charset=utf-8" },
  "/styles/overlays.css": { file: "styles/overlays.css", contentType: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/composer.js": { file: "composer.js", contentType: "text/javascript; charset=utf-8" },
  "/formatters.js": { file: "formatters.js", contentType: "text/javascript; charset=utf-8" },
  "/markdown.js": { file: "markdown.js", contentType: "text/javascript; charset=utf-8" },
  "/modal-engine.js": { file: "modal-engine.js", contentType: "text/javascript; charset=utf-8" },
  "/modals.js": { file: "modals.js", contentType: "text/javascript; charset=utf-8" },
  "/model-popup.js": { file: "model-popup.js", contentType: "text/javascript; charset=utf-8" },
  "/plugins-page.js": { file: "plugins-page.js", contentType: "text/javascript; charset=utf-8" },
  "/prompt-dock.js": { file: "prompt-dock.js", contentType: "text/javascript; charset=utf-8" },
  "/sessions-drawer.js": { file: "sessions-drawer.js", contentType: "text/javascript; charset=utf-8" },
  "/settings-maintenance.js": { file: "settings-maintenance.js", contentType: "text/javascript; charset=utf-8" },
  "/settings-models.js": { file: "settings-models.js", contentType: "text/javascript; charset=utf-8" },
  "/settings-panel.js": { file: "settings-panel.js", contentType: "text/javascript; charset=utf-8" },
  "/sidebar-review.js": { file: "sidebar-review.js", contentType: "text/javascript; charset=utf-8" },
  "/sse-client.js": { file: "sse-client.js", contentType: "text/javascript; charset=utf-8" },
  "/state.js": { file: "state.js", contentType: "text/javascript; charset=utf-8" },
  "/transcript.js": { file: "transcript.js", contentType: "text/javascript; charset=utf-8" },
  "/updater-client.js": { file: "updater-client.js", contentType: "text/javascript; charset=utf-8" },
  "/favicon.svg": { file: "favicon.svg", contentType: "image/svg+xml; charset=utf-8" }
};

function parseQuestionAnswers(raw: unknown): string[][] | null | undefined {
  if (raw === null) {
    return null;
  }
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const result: string[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.some((item) => typeof item !== "string")) {
      return undefined;
    }
    result.push([...row]);
  }
  return result;
}

export function createWebApiHandler(
  deps: WebApiDeps
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // 按会话隔离的 Turn 控制器：允许不同会话并发执行与切换，同一会话禁止并发 runTurn
  const activeTurns = new Map<string, AbortController>();
  let switchChain: Promise<void> = Promise.resolve();

  const notifyActiveTurns = (): void => {
    deps.onActiveTurnsChanged?.(new Map(activeTurns));
    deps.onTurnController?.(activeTurns.values().next().value);
  };

  const isSessionRunning = (sessionId: string): boolean => activeTurns.has(sessionId);

  const assertSessionIdle = (sessionId: string): void => {
    if (isSessionRunning(sessionId)) {
      throw new HttpError(409, "当前会话正在运行，请等待当前回合结束或切换其他会话");
    }
  };

  const assertIdle = (): void => {
    if (activeTurns.size > 0) {
      throw new HttpError(409, "当前有会话正在运行，请等待当前操作结束");
    }
  };

  const withSessionSwitchLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = switchChain;
    let release!: () => void;
    switchChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };

  const withIdle = async <T>(operation: () => Promise<T>): Promise<T> => {
    assertIdle();
    return withSessionSwitchLock(operation);
  };

  const currentSessionId = (): string =>
    deps.sessionManager?.getCurrentSessionId() ?? deps.sessionService.getSessionId?.() ?? "";

  const sessionRuns = (id: string) => (deps.subagentService?.listRuns() ?? []).filter(run =>
    run.ownerSessionId === undefined || run.ownerSessionId === id);

  const requireService = <T>(service: T | undefined, name: string): T => {
    if (service === undefined) {
      throw new HttpError(501, `当前配置未装配 ${name} 服务`);
    }
    return service;
  };

  const handleChatTurn = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 支持携带图片或文件附件，单独放宽对话回合请求体上限至 8 MiB（仍受 Bearer + Origin + validateContentParts 约束）
    const chatMaxBytes = Math.max(deps.maxBodyBytes, 8 * 1024 * 1024);
    const body = asRecord(await readJsonBody(req, chatMaxBytes));
    const rawInput = body["input"];
    const input = typeof rawInput === "string" ? rawInput : "";
    let attachments: ContentPart[] | undefined;
    if (body["attachments"] !== undefined) {
      try {
        attachments = validateContentParts(body["attachments"]);
      } catch (err: unknown) {
        throw new HttpError(400, err instanceof Error ? err.message : "attachments 格式非法");
      }
    }
    if (input.trim() === "" && (!attachments || attachments.length === 0)) {
      throw new HttpError(400, "input 必须是非空字符串，或提供至少一个合法附件");
    }
    const rawTargetId = body["sessionId"];
    if (rawTargetId !== undefined && typeof rawTargetId !== "string") {
      throw new HttpError(400, "sessionId 必须是字符串");
    }
    const sessionId =
      typeof rawTargetId === "string" && rawTargetId.trim() !== ""
        ? assertSessionId(rawTargetId.trim())
        : currentSessionId();
    assertSessionIdle(sessionId);

    const controller = new AbortController();
    activeTurns.set(sessionId, controller);
    notifyActiveTurns();
    sendJson(res, 202, { accepted: true, sessionId });

    // 异步执行 Turn，过程事件由 agent-loop 经 SSE 推送；此处只负责生命周期收尾
    void deps.agentRunner
      .runTurn(input, controller.signal, {
        ...(attachments ? { attachments } : {}),
        sessionId
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        deps.onTurnError?.(message, sessionId);
      })
      .finally(() => {
        if (activeTurns.get(sessionId) === controller) {
          activeTurns.delete(sessionId);
          notifyActiveTurns();
        }
      });
  };

  const handleSessionCreate = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const rawId = body["sessionId"];
    if (rawId !== undefined && typeof rawId !== "string") {
      throw new HttpError(400, "sessionId 必须是字符串");
    }
    const manager = deps.sessionManager;
    if (rawId !== undefined) {
      const sessionId = assertSessionId(rawId);
      const result = await withSessionSwitchLock(() => manager
        ? manager.switchSession(sessionId)
        : requireService(deps.sessionService.switchSession?.bind(deps.sessionService), "会话切换")(sessionId));
      sendJson(res, 200, { sessionId: result.sessionId, created: result.created });
      return;
    }
    const createSession = requireService(manager?.createSession?.bind(manager), "会话创建");
    const result = await withSessionSwitchLock(() => createSession());
    sendJson(res, 200, { sessionId: result.sessionId, created: result.created });
  };

  const handleSessionFork = async (
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string
  ): Promise<void> => {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const upToIndex = body["upToIndex"];
    const newSessionId = body["newSessionId"];
    if (upToIndex !== undefined && (typeof upToIndex !== "number" || !Number.isInteger(upToIndex) || upToIndex < 0)) {
      throw new HttpError(400, "upToIndex 必须是非负整数");
    }
    if (newSessionId !== undefined) {
      if (typeof newSessionId !== "string") {
        throw new HttpError(400, "newSessionId 必须是字符串");
      }
      assertSessionId(newSessionId);
    }
    assertSessionIdle(sessionId);
    if (sessionId !== currentSessionId()) {
      throw new HttpError(400, "仅支持分叉当前活跃会话，请先切换到目标会话");
    }
    if (deps.sessionManager?.forkSession) {
      const fork = deps.sessionManager.forkSession.bind(deps.sessionManager);
      const result = await withSessionSwitchLock(() => fork({ upToIndex, newSessionId }));
      sendJson(res, 200, result);
      return;
    }
    const fork = requireService(deps.sessionService.forkSession?.bind(deps.sessionService), "会话分叉");
    const result = await withSessionSwitchLock(() => fork(
      typeof newSessionId === "string" ? newSessionId : `fork-${Date.now()}`,
      upToIndex
    ));
    sendJson(res, 200, result);
  };

  const listSessionSummaries = async (): Promise<SessionSummary[]> => {
    if (deps.sessionManager) {
      return deps.sessionManager.listSessions();
    }
    // 未装配 SessionManager 时回退到 SessionService 的轻量列表
    const listIds = deps.sessionService.listSessionIds?.bind(deps.sessionService);
    if (!listIds) {
      return [];
    }
    const ids = await listIds();
    const active = currentSessionId();
    return ids.map((id) => ({
      sessionId: id,
      messageCount: 0,
      updatedAt: "",
      preview: "",
      active: id === active
    }));
  };

  const getSessionMessages = async (sessionId: string): Promise<ModelChatMessage[] | undefined> => {
    const getter = deps.sessionService.getSessionMessages?.bind(deps.sessionService);
    if (!getter) {
      return undefined;
    }
    return getter(sessionId);
  };

  const handleApi = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string
  ): Promise<void> => {
    const method = req.method ?? "GET";

    // 免鉴权探活端点（附带公开品牌元信息，供首屏/令牌门禁零额外请求渲染）
    if (method === "GET" && pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        version: deps.brand?.productVersion ?? APP_VERSION,
        ...(deps.brand ? { brand: deps.brand } : {})
      });
      return;
    }

    // SSE 事件流：一次性票据认证（EventSource 无法携带 Authorization 头，
    // 因此该端点必须在 Bearer 校验之前分流）
    if (method === "GET" && pathname === "/api/events") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const ticket = url.searchParams.get("ticket") ?? "";
      if (ticket === "" || !deps.ticketStore.consume(ticket)) {
        throw new HttpError(401, "SSE 票据无效或已过期");
      }
      deps.sseHub.addClient(res);
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, deps.authToken)) {
      throw new HttpError(401, "缺少或非法的认证令牌");
    }

    if (method === "POST" && pathname === "/api/auth/sse-ticket") {
      const ticket = deps.ticketStore.issue(SSE_TICKET_TTL_MS);
      sendJson(res, 200, { ticket, expiresInMs: SSE_TICKET_TTL_MS });
      return;
    }

    if (method === "GET" && pathname === "/api/state") {
      const sid = currentSessionId();
      const currentModel = deps.modelSwitcher?.getCurrentModel();
      const entries = deps.modelSwitcher?.listEntries() ?? [];
      const activeEntry = entries.find((e) => e.active);
      const contextPressure = deps.compactionService
        ? deps.compactionService.evaluatePressure(deps.sessionService.getHistory(), sid || undefined)
        : null;
      const clientPrefs = loadClientPrefs();
      sendJson(res, 200, {
        version: deps.brand?.productVersion ?? APP_VERSION,
        ...(deps.brand ? { brand: deps.brand } : {}),
        cwd: deps.cwd ?? process.cwd(),
        sessionId: sid,
        mode: deps.modeService?.getMode() ?? null,
        permissionMode: deps.permissionService?.getPermissionMode() ?? null,
        uiPrefs: {
          archivedSessions: clientPrefs.archivedSessions ?? {},
          ...(clientPrefs.leftSidebarWidth !== undefined ? { leftSidebarWidth: clientPrefs.leftSidebarWidth } : {}),
          ...(clientPrefs.rightSidebarWidth !== undefined ? { rightSidebarWidth: clientPrefs.rightSidebarWidth } : {})
        },
        isRunning: isSessionRunning(sid),
        runningSessionIds: [...activeTurns.keys()],
        model: currentModel
          ? {
              name: currentModel.name,
              configured: Boolean(activeEntry?.configured),
              thinkingLevel: currentModel.thinkingLevel ?? null,
              supportedThinkingLevels: activeEntry?.configured ? (activeEntry.thinkingLevels ?? []) : []
            }
          : null,
        toolNames: deps.toolRegistry ? deps.toolRegistry.list().map((t) => t.name) : [],
        toolMeta: deps.toolRegistry
          ? Object.fromEntries(
              deps.toolRegistry
                .list()
                .filter((t) => t.metadata?.presentation || t.metadata?.readOnly === true)
                .map((t) => {
                  const p = t.metadata?.presentation;
                  return [
                    t.name,
                    {
                      ...(p?.visibility ? { visibility: p.visibility } : {}),
                      ...(p?.category ? { category: p.category } : {}),
                      ...(p?.label ? { label: p.label } : {}),
                      ...(p?.targetKeys ? { targetKeys: p.targetKeys } : {}),
                      ...(t.metadata?.readOnly === true ? { readOnly: true } : {})
                    }
                  ];
                })
            )
          : {},
        contextPressure,
        taskPlan: deps.taskPlanService?.getPlan() ?? null,
        fileDiffs: deps.taskPlanService?.getFileChanges() ?? [],
        pendingApprovals: deps.approvalBridge.listPending(sid),
        pendingQuestions: deps.questionBridge?.listPending(sid) ?? [],
        pendingApprovalSessionIds: deps.approvalBridge.listPendingSessionIds(),
        pendingQuestionSessionIds: deps.questionBridge?.listPendingSessionIds() ?? [],
        subagents: sessionRuns(sid),
        subagentBudget: deps.subagentService?.getBudgetSnapshot?.() ?? null,
        plugins: deps.pluginManager?.listPlugins() ?? [],
        panels: Array.from(deps.pluginPanels?.values() ?? []),
        settingsSections: Array.from(deps.pluginSettingsSections?.values() ?? [])
      });
      return;
    }

    if (method === "GET" && pathname === "/api/panels") {
      sendJson(res, 200, { panels: Array.from(deps.pluginPanels?.values() ?? []) });
      return;
    }

    if (await handleMaintenanceRoute(req, res, method, pathname, deps)) {
      return;
    }

    // 业务插件通过 WebServerService.registerRoute 注册的扩展路由（已过 Bearer + Origin/Host 鉴权）
    const pluginRoute = deps.pluginRoutes?.get(`${method} ${pathname}`);
    if (pluginRoute) {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const reqBody = method === "POST" ? await readJsonBody(req, deps.maxBodyBytes) : undefined;
      const result = await pluginRoute.handler({
        method,
        pathname,
        query: parsedUrl.searchParams,
        ...(reqBody !== undefined ? { body: reqBody } : {})
      });
      const status = result.status ?? 200;
      if (result.contentType && (typeof result.body === "string" || Buffer.isBuffer(result.body))) {
        res.writeHead(status, {
          "Content-Type": result.contentType,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(result.body);
      } else {
        sendJson(res, status, result.body);
      }
      return;
    }

    if (method === "POST" && pathname === "/api/chat/turn") {
      await handleChatTurn(req, res);
      return;
    }

    if (method === "POST" && pathname === "/api/chat/cancel") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes).catch(() => ({})));
      const rawTargetId = body["sessionId"];
      const targetId =
        typeof rawTargetId === "string" && rawTargetId.trim() !== ""
          ? assertSessionId(rawTargetId.trim())
          : currentSessionId();
      const controller = activeTurns.get(targetId);
      if (controller) {
        controller.abort();
      }
      sendJson(res, 200, { cancelled: controller !== undefined, sessionId: targetId });
      return;
    }

    if (method === "POST" && pathname === "/api/chat/steer") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const message = body["message"];
      if (typeof message !== "string" || message.trim() === "") {
        throw new HttpError(400, "message 必须是非空字符串");
      }
      const rawTargetId = body["sessionId"];
      const targetId =
        typeof rawTargetId === "string" && rawTargetId.trim() !== ""
          ? assertSessionId(rawTargetId.trim())
          : currentSessionId();
      const queued =
        deps.agentRunner.steer?.(message.trim(), { sessionId: targetId }) === true;
      if (!queued) {
        throw new HttpError(409, "当前没有正在执行的回合，无法插入中途纠偏");
      }
      sendJson(res, 200, { ok: true, queued: true });
      return;
    }

    if (method === "GET" && pathname === "/api/sessions") {
      sendJson(res, 200, {
        currentSessionId: currentSessionId(),
        runningSessionIds: [...activeTurns.keys()],
        sessions: await listSessionSummaries()
      });
      return;
    }

    if (method === "GET" && pathname === "/api/session/export") {
      const manager = requireService(deps.sessionManager, "会话导出");
      const { searchParams } = new URL(req.url ?? "/", "http://127.0.0.1");
      if ((searchParams.get("format") ?? "transcript") !== "transcript") {
        throw new HttpError(400, "format 仅支持 transcript");
      }
      const sessionId = assertSessionId(searchParams.get("id") ?? manager.getCurrentSessionId());
      const { content } = await manager.exportSession({ sessionId, format: "transcript" });
      sendJsonText(res, 200, content);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions") {
      await handleSessionCreate(req, res);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions/batch-delete") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const rawIds = body["sessionIds"];
      if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) {
        throw new HttpError(400, "sessionIds 必须是包含 1-500 项的非空数组");
      }
      const uniqueIds: string[] = [];
      const seen = new Set<string>();
      for (const item of rawIds) {
        if (typeof item !== "string") {
          throw new HttpError(400, "sessionIds 中的每一项必须是字符串");
        }
        const valid = assertSessionId(item.trim());
        if (!seen.has(valid)) {
          seen.add(valid);
          uniqueIds.push(valid);
        }
      }
      try {
        for (const id of uniqueIds) {
          assertSessionIdle(id);
        }
        const summary = await withSessionSwitchLock(async () => {
          const deletedIds: string[] = [];
          const notFoundIds: string[] = [];
          let activeReset = false;
          for (const id of uniqueIds) {
            if (deps.sessionManager) {
              if (id === currentSessionId() && deps.sessionManager.deleteActiveSession) {
                await deps.sessionManager.deleteActiveSession();
                deletedIds.push(id);
                activeReset = true;
              } else {
                try {
                  await deps.sessionManager.deleteSession(id);
                  deletedIds.push(id);
                } catch (err: unknown) {
                  const code =
                    err instanceof Error && "code" in err
                      ? String((err as NodeJS.ErrnoException).code ?? "")
                      : "";
                  const msg = err instanceof Error ? err.message : String(err);
                  if (code === "ENOENT" || msg.includes("不存在")) {
                    notFoundIds.push(id);
                  } else {
                    throw err;
                  }
                }
              }
            } else if (deps.sessionService.deleteSession) {
              const ok = await deps.sessionService.deleteSession(id);
              if (ok) {
                deletedIds.push(id);
              } else {
                notFoundIds.push(id);
              }
            } else {
              notFoundIds.push(id);
            }
          }
          return {
            ok: true,
            deletedIds,
            notFoundIds,
            deletedCount: deletedIds.length,
            activeReset,
            currentSessionId: currentSessionId()
          };
        });
        sendJson(res, 200, summary);
        return;
      } catch (err: unknown) {
        if (err instanceof HttpError) {
          throw err;
        }
        const code =
          err instanceof Error && "code" in err
            ? String((err as NodeJS.ErrnoException).code ?? "")
            : "";
        if (code === "EPERM" || code === "EACCES") {
          throw new HttpError(
            403,
            "无法删除会话文件：目录权限拒绝删除（请检查工作区会话目录的文件系统权限）"
          );
        }
        throw new HttpError(400, err instanceof Error ? err.message : "批量删除会话失败");
      }
    }

    if (method === "GET" && pathname === "/api/trajectory") {
      sendJson(res, 200, { turns: deps.trajectoryService?.getTurns() ?? [] });
      return;
    }

    if (method === "POST" && pathname === "/api/mode") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const mode = body["mode"];
      if (!isRuntimeMode(mode)) {
        throw new HttpError(400, "mode 仅支持 'plan' 或 'build'");
      }
      requireService(deps.modeService, "运行模式").setMode(mode);
      sendJson(res, 200, { mode });
      return;
    }

    if (method === "POST" && pathname === "/api/permission") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const permissionMode = body["permissionMode"];
      if (!isPermissionMode(permissionMode)) {
        throw new HttpError(400, "permissionMode 仅支持 ask | auto-safe | allow-all | deny-all");
      }
      requireService(deps.permissionService, "权限档位").setPermissionMode(permissionMode);
      sendJson(res, 200, { permissionMode });
      return;
    }

    if (method === "POST" && pathname === "/api/ui-prefs") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const patch: {
        archivedSessions?: Record<string, string[]>;
        leftSidebarWidth?: number;
        rightSidebarWidth?: number;
      } = {};
      if (typeof body["archivedSessions"] === "object" && body["archivedSessions"] !== null && !Array.isArray(body["archivedSessions"])) {
        const cleaned: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(body["archivedSessions"] as Record<string, unknown>)) {
          if (Array.isArray(v)) {
            cleaned[k] = v.filter((id): id is string => typeof id === "string" && id.trim() !== "");
          }
        }
        patch.archivedSessions = cleaned;
      }
      if (typeof body["leftSidebarWidth"] === "number" && Number.isFinite(body["leftSidebarWidth"])) {
        patch.leftSidebarWidth = Math.max(180, Math.min(460, Math.round(body["leftSidebarWidth"])));
      }
      if (typeof body["rightSidebarWidth"] === "number" && Number.isFinite(body["rightSidebarWidth"])) {
        patch.rightSidebarWidth = Math.max(240, Math.min(640, Math.round(body["rightSidebarWidth"])));
      }
      saveClientPrefsPatch(patch);
      sendJson(res, 200, { ok: true, ...patch });
      return;
    }

    if (await handleModelsRoute(req, res, method, pathname, deps, assertIdle)) {
      return;
    }

    if (method === "POST" && pathname === "/api/compact") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const instructions = typeof body["instructions"] === "string" ? body["instructions"] : undefined;
      const force = typeof body["force"] === "boolean" ? body["force"] : true;
      assertSessionIdle(currentSessionId());
      const compaction = requireService(deps.compactionService, "上下文压缩");
      const result = await compaction.compact({
        sessionId: currentSessionId() || undefined,
        force,
        instructions
      });
      const pressure = compaction.evaluatePressure(
        deps.sessionService.getHistory(),
        currentSessionId() || undefined
      );
      sendJson(res, 200, { ...result, contextPressure: pressure });
      return;
    }

    if (method === "GET" && pathname === "/api/commands") {
      const list = deps.commandRegistry
        ? deps.commandRegistry.list().map((c) => ({
            name: c.name,
            aliases: c.aliases ?? [],
            description: c.description,
            usage: c.usage ?? c.name
          }))
        : [];
      sendJson(res, 200, { commands: list });
      return;
    }

    if (method === "POST" && pathname === "/api/commands/execute") {
      const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
      const line = body["line"];
      if (typeof line !== "string" || !line.trim().startsWith("/")) {
        throw new HttpError(400, "line 必须是以 '/' 开头的非空命令");
      }
      const registry = requireService(deps.commandRegistry, "命令管理器");
      const lines: Array<{ kind: "info" | "warn" | "error" | "raw"; text: string }> = [];
      const io: SlashCommandIo = {
        info: (msg) => lines.push({ kind: "info", text: msg }),
        warn: (msg) => lines.push({ kind: "warn", text: msg }),
        error: (msg) => lines.push({ kind: "error", text: msg }),
        raw: (msg) => lines.push({ kind: "raw", text: msg })
      };
      const trimmedLine = line.trim();
      const firstToken = trimmedLine.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
      const allowWhileRunning = firstToken === "/new" || firstToken === "/sessions";
      if (!allowWhileRunning) {
        assertSessionIdle(currentSessionId());
      }
      const result = await withSessionSwitchLock(() =>
        registry.executeWithResult(trimmedLine, deps.cwd ?? process.cwd(), io)
      );
      sendJson(res, 200, {
        handled: result.handled,
        action: result.action,
        ...(result.prompt !== undefined ? { prompt: result.prompt } : {}),
        lines
      });
      return;
    }

    if (method === "GET" && pathname === "/api/files") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const q = url.searchParams.get("q") ?? "";
      const rawLimit = Number(url.searchParams.get("limit") ?? "20");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50, Math.floor(rawLimit)) : 20;
      const files = await listSafeWorkspaceFiles(deps.cwd ?? process.cwd(), q, limit);
      sendJson(res, 200, { files });
      return;
    }

    if (method === "GET" && pathname === "/api/files/download") {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const relPath = (url.searchParams.get("path") ?? "").trim();
      if (!relPath) {
        throw new HttpError(400, "缺少 path 查询参数");
      }
      let safeAbs: string;
      try {
        safeAbs = await resolveSafeExistingPath(deps.cwd ?? process.cwd(), relPath);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("权限拒绝:") || msg.startsWith("路径非法:")) {
          throw new HttpError(403, msg);
        }
        throw new HttpError(404, msg);
      }
      const st = await stat(safeAbs);
      if (!st.isFile()) {
        throw new HttpError(400, "目标路径不是普通文件");
      }
      const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
      if (st.size > MAX_DOWNLOAD_BYTES) {
        throw new HttpError(413, `文件体积 (${st.size} 字节) 超出下载上限 (${MAX_DOWNLOAD_BYTES} 字节)`);
      }
      const content = await readFile(safeAbs);
      const filename = basename(safeAbs);
      const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      const encodedName = encodeURIComponent(filename);
      res.writeHead(200, {
        "Content-Type": inferMimeTypeFromFilename(filename),
        "Content-Length": String(content.length),
        "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(content);
      return;
    }

    if (method === "GET" && pathname === "/api/tools") {
      const tools = deps.toolRegistry
        ? deps.toolRegistry.list().map((t) => ({
            name: t.name,
            description: t.description,
            interactive: t.interactive === true
          }))
        : [];
      sendJson(res, 200, { tools });
      return;
    }

    if (method === "GET" && pathname === "/api/plugins") {
      const plugins: readonly ManagedPluginRecord[] = deps.pluginManager?.listPlugins() ?? [];
      const toolGroups = deps.toolRegistry?.list().flatMap(({ name, metadata, description }) =>
        metadata?.group && !metadata.hidden ? [{
          name, group: metadata.group, summary: metadata.shortDescription, description
        }] : []) ?? [];
      sendJson(res, 200, {
        plugins,
        toolGroups,
        ...(deps.pluginCatalog ? { pluginCatalog: deps.pluginCatalog } : {})
      });
      return;
    }

    if (method === "POST" && pathname === "/api/plugins/rescan") {
      const manager = requireService(deps.pluginManager, "插件管理");
      const scan = await manager.rescanLocalPlugins();
      const toolGroups = deps.toolRegistry?.list().flatMap(({ name, metadata, description }) =>
        metadata?.group && !metadata.hidden ? [{
          name, group: metadata.group, summary: metadata.shortDescription, description
        }] : []) ?? [];
      sendJson(res, 200, {
        ok: true,
        ...scan,
        plugins: manager.listPlugins(),
        toolGroups,
        ...(deps.pluginCatalog ? { pluginCatalog: deps.pluginCatalog } : {})
      });
      return;
    }

    if (method === "GET" && pathname === "/api/hooks") {
      sendJson(res, 200, { hooks: deps.hookService?.listHooks() ?? [] });
      return;
    }

    if (method === "GET" && pathname === "/api/subagents") {
      sendJson(res, 200, {
        sessionId: currentSessionId(),
        runs: sessionRuns(currentSessionId()),
        backends: deps.subagentService?.listBackends() ?? [],
        budget: deps.subagentService?.getBudgetSnapshot?.() ?? null
      });
      return;
    }

    if (method === "POST" && pathname === "/api/subagents/cancel-all") {
      const cancelledCount = deps.subagentService?.cancelAll() ?? 0;
      sendJson(res, 200, { cancelledCount });
      return;
    }

    // 参数化路由：/api/approvals/:id/decision、/api/sessions/:id[/action]、
    // /api/plugins/:id/action、/api/subagents/:id/cancel
    const segments = pathname.split("/").filter((s) => s !== "");
    if (segments[0] === "api" && segments.length >= 3) {
      const [, resource, rawId, action] = segments;

      if (method === "POST" && resource === "approvals" && action === "decision" && segments.length === 4) {
        const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
        const approved = body["approved"];
        const rawScope = body["scope"];
        if (typeof approved !== "boolean") {
          throw new HttpError(400, "approved 必须是布尔值");
        }
        if (
          rawScope !== undefined &&
          rawScope !== "once" &&
          rawScope !== "session" &&
          rawScope !== "project"
        ) {
          throw new HttpError(400, "scope 仅支持 'once'、'session' 或 'project'");
        }
        const scope: ApprovalScope =
          rawScope === "session" || rawScope === "project" ? rawScope : "once";
        const approvalId = rawId!;
        if (!deps.approvalBridge.resolve(approvalId, approved, scope)) {
          throw new HttpError(404, "审批不存在或已过期");
        }
        sendJson(res, 200, { ok: true, approvalId, approved, scope });
        return;
      }

      if (method === "POST" && resource === "questions" && action === "answer" && segments.length === 4) {
        const bridge = requireService(deps.questionBridge, "交互提问桥接");
        const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
        const answers = parseQuestionAnswers(body["answers"]);
        if (answers === undefined) {
          throw new HttpError(400, "answers 必须是 string[][] 或 null");
        }
        const questionId = rawId!;
        if (!bridge.resolve(questionId, answers)) {
          throw new HttpError(404, "提问不存在或已过期");
        }
        sendJson(res, 200, { ok: true, questionId, answered: answers !== null });
        return;
      }

      if (resource === "sessions") {
        const sessionId = assertSessionId(rawId!);
        if (method === "GET" && action === "export" && segments.length === 4) {
          const manager = requireService(deps.sessionManager, "会话导出");
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          const rawFmt = url.searchParams.get("format") ?? "md";
          if (!isSessionExportFormat(rawFmt)) {
            throw new HttpError(400, "format 仅支持 md | json | jsonl | transcript");
          }
          const exported = await manager.exportSession({ sessionId, format: rawFmt });
          sendJson(res, 200, {
            sessionId: exported.sessionId,
            format: exported.format,
            content: exported.content
          });
          return;
        }
        if (method === "GET" && action === "messages" && segments.length === 4) {
          const messages = await getSessionMessages(sessionId);
          if (messages === undefined) {
            throw new HttpError(404, `会话 '${sessionId}' 不存在或存储未装配`);
          }
          sendJson(res, 200, { sessionId, messages });
          return;
        }
        if (method === "POST" && action === "switch" && segments.length === 4) {
          const manager = deps.sessionManager;
          const result = await withSessionSwitchLock(() => manager
            ? manager.switchSession(sessionId)
            : requireService(
                deps.sessionService.switchSession?.bind(deps.sessionService),
                "会话切换"
              )(sessionId));
          sendJson(res, 200, { sessionId: result.sessionId, messages: result.messages });
          return;
        }
        if (method === "POST" && action === "fork" && segments.length === 4) {
          await handleSessionFork(req, res, sessionId);
          return;
        }
        if (method === "DELETE" && action === undefined && segments.length === 3) {
          try {
            assertSessionIdle(sessionId);
            if (deps.sessionManager) {
              if (sessionId === currentSessionId() && deps.sessionManager.deleteActiveSession) {
                const deleteActive = deps.sessionManager.deleteActiveSession.bind(deps.sessionManager);
                const switched = await withSessionSwitchLock(() => deleteActive());
                sendJson(res, 200, {
                  deleted: true,
                  activeReset: true,
                  sessionId: switched.sessionId
                });
                return;
              }
              const deleteSession = deps.sessionManager.deleteSession.bind(deps.sessionManager);
              await withSessionSwitchLock(() => deleteSession(sessionId));
              sendJson(res, 200, { deleted: true });
              return;
            }
            const deleter = deps.sessionService.deleteSession?.bind(deps.sessionService);
            const deleted = deleter ? await withSessionSwitchLock(async () => deleter(sessionId)) : false;
            sendJson(res, 200, { deleted });
            return;
          } catch (err: unknown) {
            if (err instanceof HttpError) {
              throw err;
            }
            const code =
              err instanceof Error && "code" in err
                ? String((err as NodeJS.ErrnoException).code ?? "")
                : "";
            if (code === "EPERM" || code === "EACCES") {
              throw new HttpError(
                403,
                "无法删除会话文件：目录权限拒绝删除（请检查工作区 .lincode/sessions 的文件系统权限）"
              );
            }
            throw new HttpError(400, err instanceof Error ? err.message : "删除会话失败");
          }
        }
      }

      if (resource === "plugins" && segments.length === 4 && method === "POST") {
        const pluginId = rawId!;
        const manager = requireService(deps.pluginManager, "插件管理");
        if (action === "toggle") {
          const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
          const enabled = body["enabled"];
          if (typeof enabled !== "boolean") {
            throw new HttpError(400, "enabled 必须是布尔值");
          }
          try {
            if (enabled) {
              await manager.enablePlugin(pluginId);
            } else {
              await manager.disablePlugin(pluginId);
            }
          } catch (err: unknown) {
            throw new HttpError(400, err instanceof Error ? err.message : "插件开关操作失败");
          }
          sendJson(res, 200, { ok: true, pluginId, enabled });
          return;
        }
        if (action === "reload") {
          try {
            await manager.reloadPlugin(pluginId);
          } catch (err: unknown) {
            throw new HttpError(400, err instanceof Error ? err.message : "插件热重载失败");
          }
          sendJson(res, 200, { ok: true, pluginId });
          return;
        }
      }

      if (method === "POST" && resource === "subagents" && action === "cancel" && segments.length === 4) {
        const cancelled = deps.subagentService?.cancelRun(rawId!) ?? false;
        sendJson(res, 200, { cancelled });
        return;
      }
    }

    throw new HttpError(404, `未知 API 端点: ${method} ${pathname}`);
  };

  const serveStatic = async (res: ServerResponse, pathname: string): Promise<void> => {
    const entry = STATIC_FILES[pathname];
    if (!entry) {
      throw new HttpError(404, "资源不存在");
    }
    // 固定白名单文件名，绝不拼接用户输入路径
    const content =
      deps.publicDir.startsWith("sea:")
        ? getSeaAssetBuffer(`src/web/public/${entry.file}`)
        : await readFile(join(deps.publicDir, entry.file));
    if (!content) {
      throw new HttpError(404, "内嵌静态资源缺失");
    }
    res.writeHead(200, {
      "Content-Type": entry.contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'"
    });
    res.end(content);
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const check = validateOriginAndHost(req, deps.hostCheck);
      if (!check.ok) {
        throw new HttpError(403, check.reason ?? "来源校验失败");
      }

      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname.startsWith("/api/")) {
        await handleApi(req, res, pathname);
        return;
      }
      await serveStatic(res, pathname);
    } catch (err: unknown) {
      if (res.headersSent) {
        // SSE 等已提交响应头的连接无法再改写状态码，只能销毁
        try {
          res.destroy();
        } catch {
          // 忽略销毁异常
        }
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      // 未知错误统一 500 并脱敏，不泄露内部路径或令牌
      sendJson(res, 500, { error: "服务器内部错误" });
    }
  };
}
