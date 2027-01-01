/**
 * LinCode - P16 本地 Web UI 插件 (web-ui)
 *
 * 薄插件层：仅依赖 ServiceKey 契约与运行时事件总线，不导入任何其他插件实现。
 * 生命周期约束：
 * - activate() 只注册服务与事件订阅，绝不 listen（由 startDeferred 触发 start()）。
 * - stop()/onDispose 幂等关闭全部 SSE 长连接、拒绝挂起审批并关闭 HTTP Server，
 *   保证 runtime.stop() 不因活跃 TCP 连接挂起。
 */

import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSeaRuntime } from "../core/sea-assets.ts";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  CompactionServiceKey,
  HookServiceKey,
  ModeServiceKey,
  ModelSwitcherKey,
  PermissionServiceKey,
  PluginManagerKey,
  SessionManagerKey,
  SessionServiceKey,
  SubagentServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  TrajectoryServiceKey,
  WebServerServiceKey,
  type ApprovalUiEvent,
  type PluginCategorySpec,
  type QuestionUiEvent,
  type ToolCatalogStageSpec,
  type WebPanelSpec,
  type WebPluginCatalogConfig,
  type WebPluginRoute,
  type WebServerService,
  type WebSettingsSectionSpec
} from "../contracts/services.ts";
import { createWebApiHandler } from "../web/api-router.ts";
import { createMaintenanceProductProfile, type MaintenanceProductProfile } from "../maintenance/index.ts";
import { WebApprovalBridge } from "../web/approval-bridge.ts";
import { WebQuestionBridge } from "../web/question-bridge.ts";
import { generateAuthToken, SseTicketStore } from "../web/security.ts";
import { SseHub } from "../web/sse-hub.ts";

export interface WebUiWelcomeChip {
  readonly label: string;
  readonly prompt: string;
}

export interface WebUiBrandConfig {
  readonly productName?: string | undefined;
  readonly productVersion?: string | undefined;
  readonly tagline?: string | undefined;
  readonly cliCommand?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly welcomeChips?: readonly WebUiWelcomeChip[] | undefined;
}

export interface WebUiPluginConfig {
  host: string;
  port: number;
  allowRemote: boolean;
  authToken: string | undefined;
  approvalTimeoutMs: number;
  maxBodyBytes: number;
  heartbeatIntervalMs: number;
  cwd?: string | undefined;
  workspaceStateDir?: string | undefined;
  homeDir?: string | undefined;
  productId?: string | undefined;
  factoryPluginIds?: readonly string[] | undefined;
  brand?: WebUiBrandConfig | undefined;
  pluginCatalog?: WebPluginCatalogConfig | undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** 原样转发的运行时事件（载荷本身不含敏感信息） */
const FORWARDED_EVENTS: readonly string[] = [
  "agent:turn:start",
  "agent:step:start",
  "agent:reasoning:delta",
  "agent:text:delta",
  "agent:step:end",
  "agent:tool:start",
  "agent:tool:progress",
  "agent:tool:end",
  "agent:artifact:created",
  "agent:question:answered",
  "agent:turn:steered",
  "agent:turn:end",
  "context:compacted",
  "task:plan:updated",
  "task:files:updated",
  "policy:decision",
  "runtime:mode:changed",
  "runtime:permission:changed",
  "session:switched",
  "session:forked",
  "session:deleted",
  "session:cleared",
  "session:active-deleted",
  "models:updated",
  "plugins:changed",
  "subagent:spawned",
  "subagent:progress",
  "subagent:completed",
  "subagent:failed",
  "subagent:cancelled",
  "updater:available",
  "updater:progress",
  "updater:updated",
  "clarifier:state:changed",
  "clarifier:brief:updated",
  "team:updated",
  "team:task:updated",
  "team:message:sent"
];

function readPositiveInt(raw: unknown, fallback: number, min: number, max: number, name: string): number {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`web-ui 配置 '${name}' 必须是 ${min}–${max} 的整数`);
  }
  return raw;
}

export function createWebUiPlugin(): PluginDefinition<WebUiPluginConfig> {
  // start/stop 钩子无 ctx 参数：用工厂闭包在 activate 与生命周期钩子间传递实现，
  // 每次 createWebUiPlugin() 拥有独立闭包，多实例互不串扰。
  let startImpl: (() => Promise<void>) | undefined;
  let stopImpl: (() => Promise<void>) | undefined;

  return definePlugin({
    id: "web-ui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "桌面与 Web 控制面",
    description: "提供本地 HTTP/SSE 控制面、审批桥接与工作台界面。",
    category: "core",
    requires: [AgentRunnerKey, SessionServiceKey],
    optionalRequires: [
      SessionManagerKey,
      ModeServiceKey,
      PermissionServiceKey,
      TaskPlanServiceKey,
      ModelSwitcherKey,
      TrajectoryServiceKey,
      PluginManagerKey,
      SubagentServiceKey,
      CompactionServiceKey,
          HookServiceKey,
      CommandRegistryKey,
      ToolRegistryKey
    ],
    provides: [WebServerServiceKey],

    validateConfig(raw: unknown): WebUiPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};

      const host = typeof r["host"] === "string" && r["host"].trim() !== "" ? r["host"].trim() : "127.0.0.1";
      const allowRemote = r["allowRemote"] === true;

      let port = 3847;
      if (r["port"] !== undefined) {
        const p = r["port"];
        if (typeof p !== "number" || !Number.isInteger(p) || (p !== 0 && (p < 1024 || p > 65535))) {
          throw new Error("web-ui 配置 'port' 必须为 0（系统随机端口）或 1024–65535 的整数");
        }
        port = p;
      }

      let authToken: string | undefined;
      if (r["authToken"] !== undefined) {
        if (typeof r["authToken"] !== "string" || r["authToken"].trim() === "") {
          throw new Error("web-ui 配置 'authToken' 必须是非空字符串");
        }
        authToken = r["authToken"];
      } else {
        const envToken = process.env["LINCODE_WEB_TOKEN"];
        if (typeof envToken === "string" && envToken.trim() !== "") {
          authToken = envToken;
        }
      }

      // 非回环绑定必须显式声明 allowRemote 并提供足够强度的固定令牌
      if (!LOOPBACK_HOSTS.has(host)) {
        if (!allowRemote) {
          throw new Error(
            `web-ui 拒绝绑定非回环地址 '${host}'：如确需远程访问，请显式设置 allowRemote: true 并提供长度 >= 32 的 authToken（或环境变量 LINCODE_WEB_TOKEN）`
          );
        }
        if (typeof authToken !== "string" || authToken.length < 32) {
          throw new Error(
            "web-ui 远程模式必须提供长度 >= 32 的 authToken（显式配置或环境变量 LINCODE_WEB_TOKEN）"
          );
        }
      }

      const rawCwd =
        typeof r["cwd"] === "string" && r["cwd"].trim() !== ""
          ? r["cwd"].trim()
          : typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
            ? r["rootDir"].trim()
            : undefined;

      const rawBrand = typeof r["brand"] === "object" && r["brand"] !== null && !Array.isArray(r["brand"])
        ? (r["brand"] as Record<string, unknown>)
        : undefined;
      const optStr = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
      let brand: WebUiBrandConfig | undefined;
      if (rawBrand) {
        const chipsRaw = Array.isArray(rawBrand["welcomeChips"]) ? rawBrand["welcomeChips"] : undefined;
        const welcomeChips: WebUiWelcomeChip[] | undefined = chipsRaw
          ? chipsRaw
              .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null && !Array.isArray(c))
              .map((c) => ({ label: optStr(c["label"]) ?? "", prompt: optStr(c["prompt"]) ?? "" }))
              .filter((c) => c.label !== "" && c.prompt !== "")
          : undefined;
        brand = {
          ...(optStr(rawBrand["productName"]) ? { productName: optStr(rawBrand["productName"]) } : {}),
          ...(optStr(rawBrand["productVersion"]) ? { productVersion: optStr(rawBrand["productVersion"]) } : {}),
          ...(optStr(rawBrand["tagline"]) ? { tagline: optStr(rawBrand["tagline"]) } : {}),
          ...(optStr(rawBrand["cliCommand"]) ? { cliCommand: optStr(rawBrand["cliCommand"]) } : {}),
          ...(optStr(rawBrand["stateDir"]) ? { stateDir: optStr(rawBrand["stateDir"]) } : {}),
          ...(welcomeChips && welcomeChips.length > 0 ? { welcomeChips } : {})
        };
      }

      const rawCatalog = typeof r["pluginCatalog"] === "object" && r["pluginCatalog"] !== null && !Array.isArray(r["pluginCatalog"])
        ? (r["pluginCatalog"] as Record<string, unknown>)
        : undefined;
      let pluginCatalog: WebPluginCatalogConfig | undefined;
      if (rawCatalog) {
        const categories: PluginCategorySpec[] | undefined = Array.isArray(rawCatalog["categories"])
          ? rawCatalog["categories"]
              .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null && !Array.isArray(c))
              .flatMap((c): PluginCategorySpec[] => {
                const id = optStr(c["id"]);
                const label = optStr(c["label"]);
                if (!id || !label) return [];
                const title = optStr(c["title"]);
                const color = optStr(c["color"]);
                const order = typeof c["order"] === "number" && Number.isFinite(c["order"]) ? c["order"] : undefined;
                return [{
                  id,
                  label,
                  ...(title ? { title } : {}),
                  ...(color ? { color } : {}),
                  ...(order !== undefined ? { order } : {})
                }];
              })
          : undefined;
        const toolCatalogTitle = optStr(rawCatalog["toolCatalogTitle"]);
        const toolCatalogStages: ToolCatalogStageSpec[] | undefined = Array.isArray(rawCatalog["toolCatalogStages"])
          ? rawCatalog["toolCatalogStages"]
              .filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null && !Array.isArray(s))
              .flatMap((s): ToolCatalogStageSpec[] => {
                const id = optStr(s["id"]);
                const title = optStr(s["title"]);
                const groups = Array.isArray(s["groups"])
                  ? s["groups"].filter((g): g is string => typeof g === "string" && g.trim() !== "").map((g) => g.trim())
                  : [];
                if (!id || !title || groups.length === 0) return [];
                const color = optStr(s["color"]);
                return [{
                  id,
                  title,
                  ...(color ? { color } : {}),
                  groups
                }];
              })
          : undefined;
        if ((categories && categories.length > 0) || toolCatalogTitle || (toolCatalogStages && toolCatalogStages.length > 0)) {
          pluginCatalog = {
            ...(categories && categories.length > 0 ? { categories } : {}),
            ...(toolCatalogTitle ? { toolCatalogTitle } : {}),
            ...(toolCatalogStages && toolCatalogStages.length > 0 ? { toolCatalogStages } : {})
          };
        }
      }

      return {
        host,
        port,
        allowRemote,
        authToken,
        approvalTimeoutMs: readPositiveInt(r["approvalTimeoutMs"], 120_000, 1000, 600_000, "approvalTimeoutMs"),
        maxBodyBytes: readPositiveInt(r["maxBodyBytes"], 262_144, 1024, 64 * 1024 * 1024, "maxBodyBytes"),
        heartbeatIntervalMs: readPositiveInt(r["heartbeatIntervalMs"], 15_000, 1000, 300_000, "heartbeatIntervalMs"),
        ...(rawCwd ? { cwd: resolve(rawCwd) } : {}),
        ...(typeof r["workspaceStateDir"] === "string" && r["workspaceStateDir"].trim() !== ""
          ? { workspaceStateDir: r["workspaceStateDir"].trim() }
          : {}),
        ...(typeof r["homeDir"] === "string" && r["homeDir"].trim() !== ""
          ? { homeDir: resolve(r["homeDir"].trim()) }
          : {}),
        ...(typeof r["productId"] === "string" && r["productId"].trim() !== ""
          ? { productId: r["productId"].trim() }
          : {}),
        ...(Array.isArray(r["factoryPluginIds"])
          ? {
              factoryPluginIds: r["factoryPluginIds"].filter(
                (x): x is string => typeof x === "string" && x.trim() !== ""
              )
            }
          : {}),
        ...(brand ? { brand } : {}),
        ...(pluginCatalog ? { pluginCatalog } : {})
      };
    },

    activate(ctx, config) {
      const authToken = config.authToken ?? generateAuthToken();
      const publicDir = isSeaRuntime()
        ? "sea:src/web/public"
        : resolve(dirname(fileURLToPath(import.meta.url)), "..", "web", "public");

      const sseHub = new SseHub({ heartbeatIntervalMs: config.heartbeatIntervalMs });
      const ticketStore = new SseTicketStore();
      const approvalBridge = new WebApprovalBridge({
        timeoutMs: config.approvalTimeoutMs,
        onPending: (item) => {
          sseHub.broadcast("approval:pending", item);
        },
        onResolved: (ev) => {
          sseHub.broadcast("approval:resolved", ev);
        }
      });
      const questionBridge = new WebQuestionBridge({
        timeoutMs: config.approvalTimeoutMs,
        onPending: (item) => {
          sseHub.broadcast("question:pending", item);
        },
        onResolved: (ev) => {
          sseHub.broadcast("question:resolved", ev);
        }
      });

      // start() 前端口可能为 0（动态分配），listen 后回填实际端口
      const hostCheck = { host: config.host, port: config.port, allowRemote: config.allowRemote };
      let server: Server | undefined;
      let actualPort = config.port;
      let running = false;
      let activeTurnControllers: ReadonlyMap<string, AbortController> = new Map();
      let cleanedUp = false;
      const sessionService = ctx.get(SessionServiceKey);
      const pluginRoutes = new Map<string, WebPluginRoute>();
      const pluginPanels = new Map<string, WebPanelSpec>();
      const pluginSettingsSections = new Map<string, WebSettingsSectionSpec>();

      const normalizeSubpath = (raw: string): string =>
        raw.trim().replace(/^\/+/, "").replace(/\/+$/, "");

      const maintenanceProfile: MaintenanceProductProfile = createMaintenanceProductProfile({
        productId: config.productId ?? (config.brand?.productName ? config.brand.productName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-") : undefined),
        productName: config.brand?.productName,
        productVersion: config.brand?.productVersion,
        workspaceDir: config.cwd ?? process.cwd(),
        workspaceStateDir: config.workspaceStateDir ?? config.brand?.stateDir,
        homeDir: config.homeDir,
        sessionsDir: sessionService.getStorageDir?.(),
        factoryPluginIds: config.factoryPluginIds
      });

      const handler = createWebApiHandler({
        agentRunner: ctx.get(AgentRunnerKey),
        sessionService,
        sessionManager: ctx.getOptional(SessionManagerKey),
        maintenanceProfile,
        modeService: ctx.getOptional(ModeServiceKey),
        permissionService: ctx.getOptional(PermissionServiceKey),
        taskPlanService: ctx.getOptional(TaskPlanServiceKey),
        modelSwitcher: ctx.getOptional(ModelSwitcherKey),
        trajectoryService: ctx.getOptional(TrajectoryServiceKey),
        pluginManager: ctx.getOptional(PluginManagerKey),
        subagentService: ctx.getOptional(SubagentServiceKey),
        compactionService: ctx.getOptional(CompactionServiceKey),
        hookService: ctx.getOptional(HookServiceKey),
        commandRegistry: ctx.getOptional(CommandRegistryKey),
        toolRegistry: ctx.getOptional(ToolRegistryKey),
        pluginRoutes,
        pluginPanels,
        pluginSettingsSections,
        sseHub,
        approvalBridge,
        questionBridge,
        ticketStore,
        authToken,
        maxBodyBytes: config.maxBodyBytes,
        publicDir,
        cwd: config.cwd ?? process.cwd(),
        ...(config.brand ? { brand: config.brand } : {}),
        ...(config.pluginCatalog ? { pluginCatalog: config.pluginCatalog } : {}),
        hostCheck,
        onTurnError: (message, sessionId) => {
          ctx.logger.error(`对话回合执行失败: ${message}`);
          sseHub.broadcast("web:turn:error", {
            error: message,
            ...(sessionId ? { sessionId } : {})
          });
        },
        onActiveTurnsChanged: (turns) => {
          activeTurnControllers = turns;
        }
      });

      const GLOBAL_FORWARDED_EVENTS = new Set([
        "models:updated",
        "plugins:changed",
        "runtime:mode:changed",
        "runtime:permission:changed",
        "updater:available",
        "updater:progress",
        "updater:updated"
      ]);

      // 运行时事件 → SSE 广播（ctx.on 随 PluginScope 自动回收）
      for (const eventName of FORWARDED_EVENTS) {
        ctx.on<unknown>(eventName, (payload) => {
          const sid = sessionService.getSessionId?.();
          if (eventName === "task:files:updated" && Array.isArray(payload) && sid) {
            sseHub.broadcast(eventName, { sessionId: sid, files: payload });
            return;
          }
          if (
            sid &&
            !GLOBAL_FORWARDED_EVENTS.has(eventName) &&
            typeof payload === "object" &&
            payload !== null &&
            !Array.isArray(payload) &&
            !("sessionId" in payload)
          ) {
            sseHub.broadcast(eventName, { ...(payload as Record<string, unknown>), sessionId: sid });
            return;
          }
          sseHub.broadcast(eventName, payload);
        });
      }

      // model:switched 载荷携带 provider 实例（可能含 API Key 字段），必须脱敏后再广播
      ctx.on<{ name?: unknown; presetId?: unknown }>("model:switched", (ev) => {
        sseHub.broadcast("model:switched", { name: ev.name, presetId: ev.presetId });
      });

      ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => {
        const sid = sessionService.getSessionId?.();
        if (!ev.claim) {
          return approvalBridge.handleApprovalEvent(ev, sid);
        }
        if (ev.claim()) {
          void approvalBridge.handleApprovalEvent(ev, sid).catch(() => ev.respond(false));
        }
      });
      ctx.on<QuestionUiEvent>("ui:question:request", (ev) => {
        const sid = sessionService.getSessionId?.();
        if (!ev.claim) {
          return questionBridge.handleQuestionEvent(ev, sid);
        }
        if (ev.claim()) {
          void questionBridge.handleQuestionEvent(ev, sid).catch(() => ev.respond(null));
        }
      });

      ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
        approvalBridge.clearSessionMemory(ev?.sessionId ?? sessionService.getSessionId?.());
      });
      ctx.on<{ oldSessionId?: string }>("session:active-deleted", (ev) => {
        approvalBridge.clearSessionMemory(ev?.oldSessionId);
      });

      const webService: WebServerService = {
        getInfo() {
          const displayHost = config.host === "::1" ? "[::1]" : config.host;
          return {
            host: config.host,
            port: actualPort,
            url: `http://${displayHost}:${actualPort}/`,
            running,
            connectedClients: sseHub.clientCount
          };
        },
        getAuthToken() {
          return authToken;
        },
        registerRoute(route: WebPluginRoute) {
          const pluginId = route.pluginId.trim();
          const sub = normalizeSubpath(route.subpath);
          if (!/^[a-zA-Z0-9._-]+$/.test(pluginId)) {
            throw new Error(`非法插件路由命名空间 pluginId: '${route.pluginId}'`);
          }
          if (!sub || sub.includes("..")) {
            throw new Error(`非法插件路由 subpath: '${route.subpath}'`);
          }
          const key = `${route.method} /api/plugins/${pluginId}/${sub}`;
          if (pluginRoutes.has(key)) {
            throw new Error(`插件路由冲突: '${key}' 已被注册`);
          }
          pluginRoutes.set(key, route);
          return () => {
            if (pluginRoutes.get(key) === route) {
              pluginRoutes.delete(key);
            }
          };
        },
        registerPanel(panel: WebPanelSpec) {
          const panelId = panel.id.trim();
          if (!panelId) {
            throw new Error("WebPanelSpec.id 不能为空");
          }
          if (pluginPanels.has(panelId)) {
            throw new Error(`Web 面板 ID 冲突: '${panelId}' 已被注册`);
          }
          pluginPanels.set(panelId, panel);
          return () => {
            if (pluginPanels.get(panelId) === panel) {
              pluginPanels.delete(panelId);
            }
          };
        },
        listPanels() {
          return Array.from(pluginPanels.values());
        },
        registerSettingsSection(section: WebSettingsSectionSpec) {
          const sectionId = section.id.trim();
          if (!sectionId) {
            throw new Error("WebSettingsSectionSpec.id 不能为空");
          }
          if (pluginSettingsSections.has(sectionId)) {
            throw new Error(`Web 设置分区 ID 冲突: '${sectionId}' 已被注册`);
          }
          pluginSettingsSections.set(sectionId, section);
          return () => {
            if (pluginSettingsSections.get(sectionId) === section) {
              pluginSettingsSections.delete(sectionId);
            }
          };
        },
        listSettingsSections() {
          return Array.from(pluginSettingsSections.values());
        }
      };

      ctx.provide(WebServerServiceKey, webService);

      /** 幂等清理：stop() 与 onDispose 共用，绝不留下悬空句柄或挂起审批 */
      const cleanup = async (): Promise<void> => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        for (const controller of activeTurnControllers.values()) {
          controller.abort();
        }
        approvalBridge.dispose();
        questionBridge.dispose();
        sseHub.closeAll();
        ticketStore.clear();
        pluginRoutes.clear();
        pluginPanels.clear();
        running = false;
        if (server) {
          const closing = server;
          server = undefined;
          await new Promise<void>((resolveClose) => {
            closing.close(() => {
              resolveClose();
            });
            // 强制断开 keep-alive 与 SSE 残留连接，确保 close 回调及时触发
            closing.closeAllConnections?.();
          });
        }
      };

      ctx.onDispose(cleanup);

      // 生命周期钩子通过闭包共享：start 在 startDeferred 阶段执行
      startImpl = async (): Promise<void> => {
        if (running || cleanedUp) {
          return;
        }
        const created = createServer((req, res) => {
          void handler(req, res);
        });
        server = created;
        await new Promise<void>((resolveListen, rejectListen) => {
          created.once("error", rejectListen);
          created.listen(config.port, config.host, () => {
            created.removeListener("error", rejectListen);
            resolveListen();
          });
        });
        const address = created.address();
        if (address !== null && typeof address === "object") {
          actualPort = address.port;
          hostCheck.port = actualPort;
        }
        running = true;
        const displayHost = config.host === "::1" ? "[::1]" : config.host;
        const baseUrl = `http://${displayHost}:${actualPort}/`;
        if (process.env["LINCODE_DESKTOP_HOST"] === "1") {
          // 桌面宿主模式：严禁将令牌写入日志、标准输出或 URL，仅输出就绪元信息供宿主校验端口与 PID
          ctx.logger.info(`[web-ui] 桌面宿主模式已启动: ${baseUrl}`);
          process.stdout.write(
            `LINCODE_DESKTOP_READY ${JSON.stringify({
              host: config.host,
              port: actualPort,
              url: baseUrl,
              pid: process.pid
            })}\n`
          );
        } else {
          // 浏览器模式：启动横幅仅输出一次；令牌通过 URL hash 传递，前端读取后立即抹除地址栏
          ctx.logger.info(`[web-ui] 服务已启动: ${baseUrl}#token=${authToken}`);
        }
      };

      stopImpl = cleanup;
    },

    start() {
      return startImpl?.();
    },

    stop() {
      return stopImpl?.();
    }
  });
}
