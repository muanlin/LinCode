/**
 * LinCode - 通用参数化更新器插件 (updater)
 *
 * 下游项目（如 LinEDA）可直接传入自身 productName / repo / frameworkRepo 复用，
 * 自动获得 /update 斜杠命令、UpdaterServiceKey 与 Web UI 标准更新弹窗契约。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  UpdaterServiceKey,
  WebServerServiceKey,
  type UpdaterCheckSummary,
  type UpdaterService,
  type UpdaterStatusView
} from "../contracts/services.ts";
import {
  checkForUpdates,
  detectInstallMode,
  formatUpdateCheckLines,
  formatUpdateResultLines,
  runUpdate,
  type UpdaterHostConfig
} from "../updater/index.ts";
import { resolveLinCodePackageRoot } from "../core/package-root.ts";
import { APP_VERSION } from "../version.ts";

export interface UpdaterPluginConfig extends UpdaterHostConfig {
  readonly routePrefix?: string | undefined;
}

export function createUpdaterPlugin(
  defaults: Partial<UpdaterPluginConfig> = {}
): PluginDefinition<UpdaterPluginConfig> {
  return definePlugin({
    id: "updater",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "版本更新",
    description: "检查并安装 LinCode 或宿主产品新版本。",
    category: "other",
    optionalRequires: [CommandRegistryKey, WebServerServiceKey],
    provides: [UpdaterServiceKey],

    validateConfig(raw: unknown): UpdaterPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const str = (k: string): string | undefined =>
        typeof r[k] === "string" && r[k].trim() !== "" ? r[k].trim() : undefined;
      return {
        productName: str("productName") ?? defaults.productName ?? "LinCode",
        currentVersion: str("currentVersion") ?? defaults.currentVersion ?? APP_VERSION,
        repo: str("repo") ?? defaults.repo ?? "muanlin/LinCode",
        packageName: str("packageName") ?? defaults.packageName ?? "lincode",
        seaAssetPrefix: str("seaAssetPrefix") ?? defaults.seaAssetPrefix ?? "lincode",
        frameworkName: str("frameworkName") ?? defaults.frameworkName,
        frameworkRepo: str("frameworkRepo") ?? defaults.frameworkRepo,
        frameworkVersion: str("frameworkVersion") ?? defaults.frameworkVersion,
        projectRoot: str("projectRoot") ?? defaults.projectRoot ?? resolveLinCodePackageRoot(import.meta.url),
        routePrefix: str("routePrefix") ?? defaults.routePrefix ?? "lincode-updater",
        fetchImpl: defaults.fetchImpl
      };
    },

    activate(ctx, config) {
      interface JobStepState {
        id: string;
        label: string;
        status: "pending" | "in_progress" | "done" | "error";
        detail?: string;
      }

      const createInitialSteps = (kind: "full" | "rely"): JobStepState[] =>
        kind === "rely"
          ? [
              { id: "check", label: "检查框架版本", status: "pending" },
              { id: "install", label: "更新框架依赖", status: "pending" }
            ]
          : [
              { id: "check", label: "检查版本", status: "pending" },
              { id: "download", label: "下载更新包", status: "pending" },
              { id: "verify", label: "校验完整性", status: "pending" },
              { id: "install", label: "安装替换", status: "pending" },
              { id: "restart", label: "重启生效", status: "pending" }
            ];

      let lastCheck: UpdaterStatusView["available"];
      let lastCheckResult: UpdaterCheckSummary | undefined;
      let job: {
        status: "idle" | "running" | "done" | "error";
        kind?: "full" | "rely";
        phase: string;
        percent?: number;
        error?: string;
        restarting?: boolean;
        restartMessage?: string;
        steps?: JobStepState[];
        updatedAt?: string;
      } = { status: "idle", phase: "就绪" };

      const emitProgress = () => {
        void ctx.emit("updater:progress", {
          status: job.status,
          ...(job.kind ? { kind: job.kind } : {}),
          phase: job.phase,
          ...(job.percent !== undefined ? { percent: job.percent } : {}),
          ...(job.steps ? { steps: job.steps.map((s) => ({ ...s })) } : {}),
          ...(job.error ? { error: job.error } : {}),
          ...(job.restarting ? { restarting: true } : {}),
          ...(job.restartMessage ? { restartMessage: job.restartMessage } : {}),
          ...(job.updatedAt ? { updatedAt: job.updatedAt } : {})
        }).catch(() => {});
      };

      const advanceStep = (
        stepId: string,
        phase: string,
        percent?: number,
        detail?: string
      ) => {
        if (job.steps) {
          const targetIdx = job.steps.findIndex((s) => s.id === stepId);
          if (targetIdx !== -1) {
            for (let i = 0; i < job.steps.length; i += 1) {
              const s = job.steps[i]!;
              if (i < targetIdx) {
                s.status = "done";
              } else if (i === targetIdx) {
                s.status = "in_progress";
                if (detail !== undefined) s.detail = detail;
              }
            }
          }
        }
        job.phase = phase;
        if (percent !== undefined) job.percent = percent;
        job.updatedAt = new Date().toISOString();
        emitProgress();
      };
      const hasFramework = Boolean(config.frameworkRepo);
      const routePrefix = config.routePrefix ?? "lincode-updater";
      const statusPath = `/api/plugins/${routePrefix}/status`;

      const buildWebStatus = () => {
        const installMode = detectInstallMode(config.projectRoot);
        const currentVersion = config.currentVersion ?? APP_VERSION;
        const productName = config.productName ?? "LinCode";
        const canInstall = installMode === "sea" || installMode === "npm" || installMode === "git";
        const prodHasUpdate = Boolean(lastCheckResult?.ok && lastCheckResult.hasUpdate);
        const fwHasUpdate = Boolean(hasFramework && lastCheckResult?.ok && lastCheckResult.hasFrameworkUpdate);
        const anyUpdate = prodHasUpdate || fwHasUpdate;
        const statusLevel: "ok" | "warn" | "error" =
          job.status === "error" || lastCheckResult?.ok === false ? "error" : anyUpdate ? "warn" : "ok";
        const statusBadge = anyUpdate
          ? `新版本 v${prodHasUpdate ? lastCheckResult?.latestVersion : lastCheckResult?.frameworkLatestVersion}`
          : `v${currentVersion}`;
        const statusText =
          lastCheckResult?.ok === false
            ? (lastCheckResult.error ?? "检查更新失败")
            : anyUpdate
              ? (lastCheck?.summary ?? "发现新版本")
              : lastCheckResult?.ok
                ? "已是最新版本"
                : "就绪";

        return {
          ok: lastCheckResult ? lastCheckResult.ok : true,
          productName,
          installMode,
          currentVersion,
          repo: config.repo ?? "muanlin/LinCode",
          statusLevel,
          statusBadge,
          statusText,
          checked: Boolean(lastCheckResult),
          hasFramework,
          product: {
            name: productName,
            currentVersion,
            ...(lastCheckResult?.latestVersion ? { latestVersion: lastCheckResult.latestVersion } : {}),
            hasUpdate: prodHasUpdate,
            canInstall,
            ...(lastCheckResult?.releaseNotes ? { releaseNotes: lastCheckResult.releaseNotes } : {}),
            ...(lastCheckResult?.releaseUrl ? { releaseUrl: lastCheckResult.releaseUrl } : {}),
            ...(lastCheckResult?.publishedAt ? { publishedAt: lastCheckResult.publishedAt } : {})
          },
          ...(hasFramework
            ? {
                frameworkName: config.frameworkName,
                frameworkRepo: config.frameworkRepo,
                frameworkCurrentVersion: config.frameworkVersion,
                framework: {
                  name: config.frameworkName ?? "LinCode",
                  repo: config.frameworkRepo,
                  currentVersion: config.frameworkVersion ?? APP_VERSION,
                  ...(lastCheckResult?.frameworkLatestVersion
                    ? { latestVersion: lastCheckResult.frameworkLatestVersion }
                    : {}),
                  ...(lastCheckResult?.frameworkReleaseNotes
                    ? { releaseNotes: lastCheckResult.frameworkReleaseNotes }
                    : {}),
                  ...(lastCheckResult?.frameworkReleaseUrl
                    ? { releaseUrl: lastCheckResult.frameworkReleaseUrl }
                    : {}),
                  ...(lastCheckResult?.frameworkPublishedAt
                    ? { publishedAt: lastCheckResult.frameworkPublishedAt }
                    : {}),
                  hasUpdate: fwHasUpdate,
                  canInstall: true
                }
              }
            : {}),
          ...(lastCheck ? { available: lastCheck } : {}),
          job
        };
      };

      const service: UpdaterService = {
        async check(opts) {
          const res = await checkForUpdates({ ...config, forceCheck: opts?.forceCheck });
          lastCheckResult = res;
          if (res.ok && (res.hasUpdate || (hasFramework && res.hasFrameworkUpdate))) {
            const primaryKind: "full" | "rely" = res.hasUpdate ? "full" : "rely";
            const latestVersion = (res.hasUpdate ? res.latestVersion : res.frameworkLatestVersion) ?? "";
            const publishedAt = res.hasUpdate ? res.publishedAt : res.frameworkPublishedAt;
            const summary = res.hasUpdate
              ? `发现 ${res.productName} v${res.latestVersion}`
              : `发现 ${res.frameworkName ?? "LinCode"} v${res.frameworkLatestVersion}`;
            lastCheck = {
              hasUpdate: true,
              primaryKind,
              summary,
              ...(latestVersion ? { latestVersion } : {}),
              ...(publishedAt ? { publishedAt } : {})
            };
            void ctx.emit("updater:available", {
              currentVersion: res.hasUpdate ? res.currentVersion : (res.frameworkCurrentVersion ?? res.currentVersion),
              latestVersion,
              targetTag: res.targetTag,
              installMode: res.hasUpdate ? res.installMode : "framework",
              releaseUrl: res.hasUpdate ? res.releaseUrl : res.frameworkReleaseUrl,
              releaseNotes: res.hasUpdate ? res.releaseNotes : res.frameworkReleaseNotes,
              ...(publishedAt ? { publishedAt } : {}),
              targetKind: primaryKind
            }).catch(() => {});
          } else if (res.ok) {
            lastCheck = { hasUpdate: false, primaryKind: null, summary: "当前已是最新版本" };
          } else {
            lastCheck = undefined;
          }
          return res;
        },
        async apply(opts) {
          const targetKind = opts?.target ?? "full";
          if (job.status === "running") {
            return {
              ok: true,
              updated: false,
              installMode: detectInstallMode(config.projectRoot),
              message: "更新任务正在进行中"
            };
          }
          job = {
            status: "running",
            kind: targetKind,
            steps: createInitialSteps(targetKind),
            phase: "正在启动更新任务…",
            percent: 5,
            updatedAt: new Date().toISOString()
          };
          emitProgress();
          let res: Awaited<ReturnType<typeof runUpdate>>;
          try {
            res = await runUpdate({
              ...config,
              target: targetKind,
              dryRun: opts?.dryRun,
              onProgress: (ev) => advanceStep(ev.stepId, ev.phase, ev.percent, ev.detail)
            });
          } catch (err: unknown) {
            const errMsg = err instanceof Error ? err.message : String(err);
            res = {
              ok: false,
              updated: false,
              installMode: detectInstallMode(config.projectRoot),
              message: errMsg
            };
          }
          const updatedAt = new Date().toISOString();
          if (res.ok) {
            const nextSteps = (job.steps ?? []).map((s) =>
              res.updated && s.id === "restart"
                ? { ...s, status: "in_progress" as const, detail: "等待重启并自动重连…" }
                : { ...s, status: "done" as const }
            );
            job = {
              status: "done",
              kind: targetKind,
              steps: nextSteps,
              phase: res.message,
              percent: 100,
              updatedAt,
              ...(res.updated
                ? {
                    restarting: true,
                    restartMessage: "更新已完成，正在重启并等待自动重连…"
                  }
                : {})
            };
          } else {
            const nextSteps = (job.steps ?? []).map((s) => ({ ...s }));
            const activeIdx = nextSteps.findIndex((s) => s.status === "in_progress");
            const failIdx = activeIdx !== -1 ? activeIdx : nextSteps.findIndex((s) => s.status !== "done");
            if (failIdx !== -1) {
              nextSteps[failIdx] = {
                ...nextSteps[failIdx]!,
                status: "error",
                detail: res.message
              };
            }
            job = {
              status: "error",
              kind: targetKind,
              steps: nextSteps,
              phase: res.message,
              error: res.message,
              updatedAt
            };
          }
          emitProgress();
          if (res.ok && res.updated) {
            void ctx.emit("updater:updated", {
              fromVersion: config.currentVersion ?? APP_VERSION,
              toVersion: "latest",
              installMode: res.installMode,
              restartRequired: true
            }).catch(() => {});
          }
          return res;
        },
        async getStatus() {
          return {
            productName: config.productName ?? "LinCode",
            installMode: detectInstallMode(config.projectRoot),
            currentVersion: config.currentVersion ?? APP_VERSION,
            repo: config.repo ?? "muanlin/LinCode",
            ...(config.frameworkName ? { frameworkName: config.frameworkName } : {}),
            ...(config.frameworkRepo ? { frameworkRepo: config.frameworkRepo } : {}),
            ...(config.frameworkVersion ? { frameworkCurrentVersion: config.frameworkVersion } : {}),
            ...(lastCheck ? { available: lastCheck } : {})
          };
        }
      };

      ctx.provide(UpdaterServiceKey, service);

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(commands.register({
          name: "/update",
          description: hasFramework ? "检查或更新当前产品与底层框架版本" : "检查或更新当前版本",
          usage: hasFramework ? "/update [check|apply|rely|status]" : "/update [check|apply|status]",
          async execute({ args, io }) {
            const sub = (args[0] || "check").trim().toLowerCase();
            if (sub === "apply" || sub === "full") {
              for (const line of formatUpdateResultLines(await service.apply({ target: "full" }))) io.info(line);
              return;
            }
            if (sub === "rely" || sub === "framework") {
              if (!hasFramework) {
                io.info("[update] 当前产品无独立底层框架，请使用 /update apply");
                return;
              }
              for (const line of formatUpdateResultLines(await service.apply({ target: "rely" }))) io.info(line);
              return;
            }
            if (sub === "status") {
              const st = await service.getStatus();
              io.info(`[update] ${st.productName} v${st.currentVersion} (${st.installMode}) · ${st.repo}`);
              return;
            }
            for (const line of formatUpdateCheckLines(await service.check({ forceCheck: true }))) io.info(line);
          }
        }));
      }

      const web = ctx.getOptional(WebServerServiceKey);
      if (web?.registerRoute) {
        ctx.onDispose(web.registerRoute({
          pluginId: routePrefix,
          method: "GET",
          subpath: "status",
          async handler() { return { status: 200, body: buildWebStatus() }; }
        }));
        ctx.onDispose(web.registerRoute({
          pluginId: routePrefix,
          method: "POST",
          subpath: "check",
          async handler(req) {
            const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
            const forceCheck = typeof body["forceCheck"] === "boolean" ? body["forceCheck"] : true;
            const res = await service.check({ forceCheck });
            const message = res.ok
              ? (res.hasUpdate || (hasFramework && res.hasFrameworkUpdate)
                  ? (lastCheck?.summary ?? "发现新版本")
                  : "当前已是最新版本")
              : (res.error ?? "检查更新失败");
            return { status: 200, body: { ...res, message, state: buildWebStatus() } };
          }
        }));
        ctx.onDispose(web.registerRoute({
          pluginId: routePrefix,
          method: "POST",
          subpath: "update-full",
          async handler() {
            if (job.status === "running") {
              return { status: 200, body: { ok: true, started: false, message: "更新任务正在进行中", state: buildWebStatus() } };
            }
            void service.apply({ target: "full" });
            return { status: 200, body: { ok: true, started: true, message: "已开始更新，请查看进度", state: buildWebStatus() } };
          }
        }));
        if (hasFramework) {
          ctx.onDispose(web.registerRoute({
            pluginId: routePrefix,
            method: "POST",
            subpath: "update-rely",
            async handler() {
              if (job.status === "running") {
                return { status: 200, body: { ok: true, started: false, message: "更新任务正在进行中", state: buildWebStatus() } };
              }
              void service.apply({ target: "rely" });
              return { status: 200, body: { ok: true, started: true, message: "已开始更新框架，请查看进度", state: buildWebStatus() } };
            }
          }));
        }
      }
      if (web?.registerSettingsSection) {
        ctx.onDispose(web.registerSettingsSection({
          id: routePrefix,
          pluginId: routePrefix,
          navLabel: "版本与更新",
          title: "版本与更新",
          statusApiPath: statusPath,
          saveApiPath: `/api/plugins/${routePrefix}/check`,
          fields: [],
          actions: hasFramework
            ? [
                { id: "update-rely", label: "更新框架", apiPath: `/api/plugins/${routePrefix}/update-rely` },
                { id: "update-full", label: "更新产品", apiPath: `/api/plugins/${routePrefix}/update-full` }
              ]
            : [
                { id: "update-full", label: "立即更新", apiPath: `/api/plugins/${routePrefix}/update-full` }
              ]
        }));
      }
    }
  });
}
