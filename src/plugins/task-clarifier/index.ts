/**
 * LinCode 官方插件：提问引导 (task-clarifier)
 *
 * 通过显式、可取消的回合输入中间件 (AgentTurnMiddlewareRegistryKey) 在首轮或需求变更时
 * 做一次轻量结构化判断，复用 ui:question:request / WebQuestionBridge / PromptDock 完成交互，
 * 用户确认后生成带版本的任务简报并经 AgentInstructionRegistry 注入上下文。
 *
 * 部分启发式与交互流程设计参考并适配自 MIT 许可项目
 * dsh-help-me-to-ask v1.0.5 (Copyright (c) 2026 Dorei Hime, MIT License)。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  AgentTurnMiddlewareRegistryKey,
  CommandRegistryKey,
  DialogServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  TaskClarifierServiceKey,
  WebServerServiceKey,
  type ClarifierMode,
  type QuestionPromptItem,
  type QuestionUiEvent,
  type TaskBrief,
  type TaskClarifierService
} from "../../contracts/services.ts";
import type { ModelProvider } from "../../contracts/model.ts";
import {
  analyzeRequestWithCurrentModel,
  analyzeRevisionDeltaWithCurrentModel,
  applyBriefDiff,
  buildManualFallbackAnalysis,
  formatBriefForInstruction,
  mergeFollowUpAnswersIntoBrief,
  parseQuestionAnswerMessage,
  synthesizeBriefFromAnswers
} from "./brief.ts";
import {
  hasDriftSignal,
  isContinuationCommand,
  isGreetingOnly,
  isSimpleDirectTask
} from "./heuristics.ts";
import { ClarifierStore, isClarifierMode, normalizeSessionId } from "./store.ts";

export interface TaskClarifierConfig {
  readonly mode: ClarifierMode;
  readonly rootDir: string;
  readonly workspaceStateDir: string;
  readonly analysisTimeoutMs: number;
  readonly confirmBrief: boolean;
  readonly watchRevisions: boolean;
}

type UiAskResult =
  | { readonly kind: "answered"; readonly answers: string[][] }
  | { readonly kind: "cancelled" }
  | { readonly kind: "unclaimed" }
  | { readonly kind: "aborted" };

const ACTION_GENERATE = "确认并生成任务简报";
const ACTION_ASSUMPTIONS = "采用合理假设直接执行";
const ACTION_SKIP = "跳过本次澄清";
const ACTION_CANCEL = "取消本次发送";

const CONFIRM_START = "确认并开始执行";
const CONFIRM_SKIP = "跳过简报直接执行";
const CONFIRM_CANCEL = "取消本次发送";

const DRIFT_APPLY = "确认更新简报并继续";
const DRIFT_IGNORE = "忽略变更按原简报继续";
const DRIFT_CANCEL = "取消本次发送";

export function createTaskClarifierPlugin(): PluginDefinition<TaskClarifierConfig> {
  return {
    id: "task-clarifier",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "提问引导",
    description: "在高价值关键条件缺失时进行一次集中澄清，生成会话级版本化任务简报。",
    category: "workflow",
    categoryLabel: "工作流",
    requires: [ModelProviderKey, SessionServiceKey],
    optionalRequires: [
      AgentTurnMiddlewareRegistryKey,
      AgentInstructionRegistryKey,
      CommandRegistryKey,
      DialogServiceKey,
      WebServerServiceKey
    ],
    provides: [TaskClarifierServiceKey],

    validateConfig(raw: unknown): TaskClarifierConfig {
      const r = typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
      const mode = isClarifierMode(r["mode"]) ? r["mode"] : "smart";
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"].trim()
          : process.cwd();
      const workspaceStateDir =
        typeof r["workspaceStateDir"] === "string" && r["workspaceStateDir"].trim() !== ""
          ? r["workspaceStateDir"].trim()
          : ".lincode";
      const analysisTimeoutMs =
        typeof r["analysisTimeoutMs"] === "number" && Number.isFinite(r["analysisTimeoutMs"]) && r["analysisTimeoutMs"] >= 1000
          ? Math.min(120_000, Math.floor(r["analysisTimeoutMs"]))
          : 20_000;
      return {
        mode,
        rootDir,
        workspaceStateDir,
        analysisTimeoutMs,
        confirmBrief: r["confirmBrief"] !== false,
        watchRevisions: r["watchRevisions"] !== false
      };
    },

    async activate(ctx, config) {
      let model: ModelProvider = ctx.get(ModelProviderKey);
      const session = ctx.get(SessionServiceKey);
      const store = new ClarifierStore({
        rootDir: config.rootDir,
        workspaceStateDir: config.workspaceStateDir,
        defaultMode: config.mode
      });
      await store.loadConfig();

      const activeSid = (override?: string): string =>
        normalizeSessionId(override ?? session.getSessionId?.());

      await store.loadSession(activeSid());

      const emitStateChanged = (sid: string): void => {
        const entry = store.getSession(sid);
        void ctx.emit("clarifier:state:changed", {
          sessionId: sid,
          mode: store.getMode(),
          hasBrief: entry.brief !== undefined,
          ...(entry.brief !== undefined ? { briefVersion: entry.brief.version } : {}),
          skipClarify: entry.skipClarify,
          onceArmed: entry.onceArmed
        }).catch(() => undefined);
      };

      const emitBriefUpdated = (sid: string, brief?: TaskBrief): void => {
        void ctx.emit("clarifier:brief:updated", {
          sessionId: sid,
          ...(brief !== undefined
            ? { briefVersion: brief.version, goal: brief.goal }
            : { cleared: true })
        }).catch(() => undefined);
      };

      ctx.on<{ provider?: ModelProvider }>("model:switched", (ev) => {
        if (ev.provider) model = ev.provider;
      });
      ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
        const sid = activeSid(ev?.sessionId);
        store.deleteSession(sid);
        emitBriefUpdated(sid, undefined);
        emitStateChanged(sid);
      });
      ctx.on<{ sessionId?: string }>("session:deleted", (ev) => {
        if (ev?.sessionId) store.deleteSession(ev.sessionId);
      });
      ctx.on<{ oldSessionId?: string }>("session:active-deleted", (ev) => {
        if (ev?.oldSessionId) store.deleteSession(ev.oldSessionId);
      });

      let followUpQueue: Promise<void> = Promise.resolve();
      const enqueueFollowUp = (task: () => Promise<void>): Promise<void> => {
        const next = followUpQueue.then(task, task);
        followUpQueue = next.catch(() => undefined);
        return next;
      };

      // 同步主代理后续发起并经用户真实确认的 question 回答到已确认的任务简报
      ctx.on<{ sessionId?: string; content: string }>("agent:question:answered", (ev) => {
        if (!config.watchRevisions || typeof ev?.content !== "string" || !ev.content.trim()) {
          return undefined;
        }
        const sid = activeSid(ev.sessionId);
        return enqueueFollowUp(async () => {
          const entry = await store.loadSession(sid);
          if (!entry.brief || !entry.brief.confirmedByUser) return;
          const pairs = parseQuestionAnswerMessage(ev.content);
          if (pairs.length === 0) return;

          const existingKeys = new Set(
            entry.brief.answers.map(
              (item) => `${item.question.trim().toLowerCase()}\0${item.answer.trim().toLowerCase()}`
            )
          );
          const fresh = pairs.filter(
            (pair) => !existingKeys.has(`${pair.question.trim().toLowerCase()}\0${pair.answer.trim().toLowerCase()}`)
          );
          if (fresh.length === 0) return;

          const delta = await analyzeRevisionDeltaWithCurrentModel(
            model,
            entry.brief,
            ev.content,
            ctx.signal,
            config.analysisTimeoutMs
          );
          if (ctx.signal.aborted) return;

          const updated = mergeFollowUpAnswersIntoBrief(entry.brief, fresh, delta);
          if (!updated) return;

          store.updateSession(sid, { brief: updated });
          await store.flush();
          emitBriefUpdated(sid, updated);
          emitStateChanged(sid);
        });
      });

      const askViaUiEvent = (
        questions: readonly QuestionPromptItem[],
        signal: AbortSignal
      ): Promise<UiAskResult> => {
        if (signal.aborted) return Promise.resolve({ kind: "aborted" });
        return new Promise<UiAskResult>((resolve) => {
          let claimed = false;
          let settled = false;
          const finish = (res: UiAskResult): void => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", onAbort);
            resolve(res);
          };
          const onAbort = (): void => finish({ kind: "aborted" });
          signal.addEventListener("abort", onAbort, { once: true });
          const respond = (answers: string[][] | null): void => {
            if (answers === null) finish({ kind: "cancelled" });
            else finish({ kind: "answered", answers });
          };
          const claim = (): boolean => {
            if (settled || claimed) return false;
            claimed = true;
            return true;
          };
          void ctx.emit<QuestionUiEvent>("ui:question:request", {
            request: { questions },
            signal,
            respond,
            claim
          }).then(
            () => {
              if (!claimed) finish({ kind: "unclaimed" });
            },
            onAbort
          );
        });
      };

      const service: TaskClarifierService = {
        getMode: () => store.getMode(),
        setMode(mode) {
          const next = store.setMode(mode);
          emitStateChanged(activeSid());
          return next;
        },
        getBrief: (sessionId) => store.getSession(activeSid(sessionId)).brief,
        clearBrief(sessionId) {
          const sid = activeSid(sessionId);
          store.updateSession(sid, { brief: undefined, intentHandled: false });
          emitBriefUpdated(sid, undefined);
          emitStateChanged(sid);
        },
        getSessionPrefs(sessionId) {
          const entry = store.getSession(activeSid(sessionId));
          return {
            skipClarify: entry.skipClarify,
            onceArmed: entry.onceArmed,
            intentHandled: entry.intentHandled
          };
        },
        setSessionPrefs(sessionId, patch) {
          const sid = activeSid(sessionId);
          const updated = store.updateSession(sid, patch);
          emitStateChanged(sid);
          return {
            skipClarify: updated.skipClarify,
            onceArmed: updated.onceArmed,
            intentHandled: updated.intentHandled
          };
        },
        getStateSnapshot(sessionId) {
          const sid = activeSid(sessionId);
          const entry = store.getSession(sid);
          return {
            mode: store.getMode(),
            sessionId: sid,
            skipClarify: entry.skipClarify,
            onceArmed: entry.onceArmed,
            intentHandled: entry.intentHandled,
            ...(entry.brief !== undefined ? { brief: entry.brief } : {})
          };
        }
      };

      ctx.provide(TaskClarifierServiceKey, service);

      const instructionRegistry = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructionRegistry) {
        ctx.onDispose(
          instructionRegistry.register({
            id: "task-clarifier-brief",
            placement: "ephemeral",
            contribute(input) {
              const brief = store.getSession(input.sessionId).brief;
              if (!brief || !brief.confirmedByUser) return [];
              return [formatBriefForInstruction(brief)];
            }
          })
        );
      }

      const middlewareRegistry = ctx.getOptional(AgentTurnMiddlewareRegistryKey);
      if (middlewareRegistry) {
        ctx.onDispose(
          middlewareRegistry.register({
            id: "task-clarifier",
            priority: 20,
            async beforeTurn(input) {
              const sid = input.sessionId;
              const text = input.userInput.trim();
              if (!text || input.signal.aborted) return {};

              const entry = await store.loadSession(sid);
              const onceArmed = entry.onceArmed;
              const mode = store.getMode();

              if (entry.skipClarify && !onceArmed) return {};
              if (mode === "off" && !onceArmed) return {};
              if (mode === "manual" && !onceArmed) return {};

              if (!onceArmed && (isGreetingOnly(text) || isContinuationCommand(text))) {
                return {};
              }

              // 已有确认简报的后续改口：仅分析并确认增量差异
              if (!onceArmed && entry.brief && config.watchRevisions && hasDriftSignal(text)) {
                const delta = await analyzeRevisionDeltaWithCurrentModel(
                  model,
                  entry.brief,
                  text,
                  input.signal,
                  config.analysisTimeoutMs
                );
                if (input.signal.aborted) return { cancel: true, reason: "用户已取消" };
                if (!delta || !delta.changed) return {};
                const askDelta = await askViaUiEvent(
                  [
                    {
                      header: "简报变更确认",
                      question: `检测到目标/约束可能变更（v${entry.brief.version} → v${entry.brief.version + 1}）：${delta.diffSummary}`,
                      multiple: false,
                      allowCustom: false,
                      options: [
                        { label: DRIFT_APPLY, description: "仅更新变更项，保留未改动内容" },
                        { label: DRIFT_IGNORE, description: "保持原任务简报继续执行" },
                        { label: DRIFT_CANCEL, description: "中止本次发送" }
                      ]
                    }
                  ],
                  input.signal
                );
                if (askDelta.kind === "aborted" || askDelta.kind === "cancelled") {
                  return { cancel: true, reason: "用户取消了简报变更与本轮执行" };
                }
                if (askDelta.kind === "answered") {
                  const pick = askDelta.answers[0]?.[0];
                  if (pick === DRIFT_CANCEL) {
                    return { cancel: true, reason: "用户取消了简报变更与本轮执行" };
                  }
                  if (pick === DRIFT_APPLY) {
                    const updatedBrief = applyBriefDiff(entry.brief, delta);
                    store.updateSession(sid, { brief: updatedBrief });
                    emitBriefUpdated(sid, updatedBrief);
                    emitStateChanged(sid);
                  }
                }
                return {};
              }

              if (!onceArmed) {
                if (entry.intentHandled) return {};
                if (isSimpleDirectTask(text)) return {};
              }

              // 消费一次性接管标记
              store.updateSession(sid, onceArmed ? { onceArmed: false, intentHandled: true } : { intentHandled: true });
              emitStateChanged(sid);

              const analyzed = await analyzeRequestWithCurrentModel(
                model,
                text,
                input.signal,
                config.analysisTimeoutMs
              );
              if (input.signal.aborted) return { cancel: true, reason: "用户已取消" };

              const analysis = analyzed ?? (onceArmed ? buildManualFallbackAnalysis(text) : undefined);
              if (!analysis) {
                return {};
              }
              if (!onceArmed && (!analysis.needClarify || analysis.questions.length === 0)) {
                return {};
              }

              const assumptionHint = analysis.defaultAssumptions.length > 0
                ? analysis.defaultAssumptions.join("；")
                : "沿用项目现有规范与最小改动范围";

              const questions: QuestionPromptItem[] = [
                ...analysis.questions,
                {
                  header: "执行方式",
                  question: analysis.understanding
                    ? `理解：${analysis.understanding}。请选择后续方式：`
                    : "请选择后续执行方式：",
                  multiple: false,
                  allowCustom: false,
                  options: [
                    { label: ACTION_GENERATE, description: "整理上述回答为任务简报" },
                    { label: ACTION_ASSUMPTIONS, description: assumptionHint, skipValidation: true },
                    { label: ACTION_SKIP, description: "不生成简报，直接执行原需求", skipValidation: true },
                    { label: ACTION_CANCEL, description: "取消本次发送", skipValidation: true }
                  ]
                }
              ];

              const askRes = await askViaUiEvent(questions, input.signal);
              if (askRes.kind === "unclaimed") return {};
              if (askRes.kind === "aborted" || askRes.kind === "cancelled") {
                return { cancel: true, reason: "用户取消了提问引导" };
              }

              const actionIdx = questions.length - 1;
              const collectedAnswers: string[][] = analysis.questions.map((_, i) =>
                (askRes.answers[i] ?? []).map((s) => s.trim()).filter(Boolean)
              );
              let chosenAction = askRes.answers[actionIdx]?.[0]?.trim() || "";

              const findMissingIndices = (): number[] =>
                analysis.questions
                  .map((_, i) => i)
                  .filter((i) => (collectedAnswers[i]?.length ?? 0) === 0);

              let missingIndices = findMissingIndices();
              // 若末尾动作未选择或仍有未答题且未明确跳过/取消/采用假设，发起一次补全追问，绝不静默保存不完整简报
              if (
                chosenAction === "" ||
                (chosenAction === ACTION_GENERATE && missingIndices.length > 0)
              ) {
                const retryItems: QuestionPromptItem[] = [
                  ...missingIndices.map((i) => analysis.questions[i]!),
                  {
                    header: "执行方式",
                    question:
                      missingIndices.length > 0
                        ? `仍有 ${missingIndices.length} 项未作答，请补齐后生成简报或选择其他执行方式：`
                        : "请选择后续执行方式：",
                    multiple: false,
                    allowCustom: false,
                    options: [
                      { label: ACTION_GENERATE, description: "整理上述回答为任务简报" },
                      { label: ACTION_ASSUMPTIONS, description: assumptionHint, skipValidation: true },
                      { label: ACTION_SKIP, description: "不生成简报，直接执行原需求", skipValidation: true },
                      { label: ACTION_CANCEL, description: "取消本次发送", skipValidation: true }
                    ]
                  }
                ];
                const retryRes = await askViaUiEvent(retryItems, input.signal);
                if (retryRes.kind === "aborted" || retryRes.kind === "cancelled") {
                  return { cancel: true, reason: "用户取消了提问引导" };
                }
                if (retryRes.kind === "answered") {
                  missingIndices.forEach((origIdx, pos) => {
                    const row = (retryRes.answers[pos] ?? []).map((s) => s.trim()).filter(Boolean);
                    if (row.length > 0) collectedAnswers[origIdx] = row;
                  });
                  chosenAction = retryRes.answers[missingIndices.length]?.[0]?.trim() || "";
                }
                missingIndices = findMissingIndices();
              }

              if (chosenAction === ACTION_CANCEL) {
                return { cancel: true, reason: "用户取消了提问引导" };
              }
              if (chosenAction === ACTION_SKIP) {
                return {};
              }
              // 仍未选择动作或仍缺失问题时，不静默保存为 confirmedByUser: true 的简报
              if (chosenAction === "" || (chosenAction === ACTION_GENERATE && missingIndices.length > 0)) {
                return {};
              }

              const brief = synthesizeBriefFromAnswers({
                sessionId: sid,
                originalRequest: text,
                analysis,
                answers: collectedAnswers,
                source: chosenAction === ACTION_ASSUMPTIONS ? "assumptions" : "answers",
                previousVersion: entry.brief?.version ?? 0
              });

              if (config.confirmBrief && chosenAction !== ACTION_ASSUMPTIONS) {
                const preview = [
                  `目标：${brief.goal}`,
                  `交付物：${brief.deliverable}`,
                  ...(brief.scope.length > 0 ? [`范围：${brief.scope.join("；")}`] : []),
                  ...(brief.constraints.length > 0 ? [`约束：${brief.constraints.join("；")}`] : []),
                  ...(brief.acceptance.length > 0 ? [`验收：${brief.acceptance.join("；")}`] : []),
                  ...(brief.assumptions.length > 0 ? [`假设：${brief.assumptions.join("；")}`] : []),
                  ...(brief.answers.length > 0
                    ? ["已答明细：", ...brief.answers.map((a) => `- ${a.question}: ${a.answer}`)]
                    : [])
                ].join("\n");
                const confirmRes = await askViaUiEvent(
                  [
                    {
                      header: `任务简报确认 (v${brief.version})`,
                      question: preview,
                      multiple: false,
                      allowCustom: true,
                      options: [
                        { label: CONFIRM_START, description: "绑定本会话并开始执行" },
                        { label: CONFIRM_SKIP, description: "不保存简报，直接执行" },
                        { label: CONFIRM_CANCEL, description: "取消本次发送" }
                      ]
                    }
                  ],
                  input.signal
                );
                if (confirmRes.kind === "aborted" || confirmRes.kind === "cancelled") {
                  return { cancel: true, reason: "用户取消了任务简报确认" };
                }
                if (confirmRes.kind === "answered") {
                  const row = confirmRes.answers[0] ?? [];
                  if (row.includes(CONFIRM_CANCEL)) {
                    return { cancel: true, reason: "用户取消了任务简报确认" };
                  }
                  if (row.includes(CONFIRM_SKIP)) {
                    return {};
                  }
                  const extras = row.filter((item) => item !== CONFIRM_START && item !== CONFIRM_SKIP && item !== CONFIRM_CANCEL);
                  const confirmedBrief = extras.length > 0
                    ? { ...brief, constraints: [...brief.constraints, ...extras] }
                    : brief;
                  store.updateSession(sid, { brief: confirmedBrief });
                  emitBriefUpdated(sid, confirmedBrief);
                  emitStateChanged(sid);
                  return {};
                }
              }

              store.updateSession(sid, { brief });
              emitBriefUpdated(sid, brief);
              emitStateChanged(sid);
              return {};
            }
          })
        );
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/clarify",
            description: "配置或主动触发提问引导与任务简报",
            usage: "/clarify [mode <off|manual|smart> | once | skip | unskip | brief | clear | <需求文本>]",
            execute(cmdCtx) {
              const sid = activeSid();
              const sub = cmdCtx.args[0]?.toLowerCase() ?? "";
              if (sub === "mode") {
                const target = cmdCtx.args[1]?.toLowerCase();
                if (!isClarifierMode(target)) {
                  cmdCtx.io.warn("用法：/clarify mode <off|manual|smart>");
                  return;
                }
                service.setMode(target);
                cmdCtx.io.info(`提问引导模式已切换为：${target}`);
                return;
              }
              if (sub === "once") {
                service.setSessionPrefs(sid, { onceArmed: true, skipClarify: false });
                cmdCtx.io.info("已为当前会话预约下一次提问引导（发送需求后触发）。");
                return;
              }
              if (sub === "skip") {
                service.setSessionPrefs(sid, { skipClarify: true, onceArmed: false });
                cmdCtx.io.info("当前会话已跳过提问引导。");
                return;
              }
              if (sub === "unskip") {
                service.setSessionPrefs(sid, { skipClarify: false });
                cmdCtx.io.info("当前会话已恢复提问引导。");
                return;
              }
              if (sub === "clear") {
                service.clearBrief(sid);
                cmdCtx.io.info("已清除当前会话任务简报。");
                return;
              }
              if (sub === "brief") {
                const brief = service.getBrief(sid);
                if (!brief) {
                  cmdCtx.io.info("当前会话暂无任务简报。");
                  return;
                }
                cmdCtx.io.raw(formatBriefForInstruction(brief));
                return;
              }
              if (cmdCtx.rawArgs.trim() !== "") {
                service.setSessionPrefs(sid, { onceArmed: true, skipClarify: false });
                return { action: "prompt", prompt: cmdCtx.rawArgs.trim() };
              }
              if (dialog) {
                const snap = service.getStateSnapshot(sid);
                dialog.openModal({
                  title: "提问引导 (/clarify)",
                  subtitle: `模式: ${snap.mode} · 本会话跳过: ${snap.skipClarify ? "是" : "否"} · 预约一次: ${snap.onceArmed ? "是" : "否"}`,
                  items: [
                    { id: "mode:smart", label: "智能模式 (smart)", description: "仅在高价值关键条件缺失时触发一次澄清", badge: snap.mode === "smart" ? "当前" : undefined },
                    { id: "mode:manual", label: "手动模式 (manual)", description: "仅在主动输入 /clarify 时触发", badge: snap.mode === "manual" ? "当前" : undefined },
                    { id: "mode:off", label: "关闭 (off)", description: "不拦截任何请求", badge: snap.mode === "off" ? "当前" : undefined },
                    { id: "once", label: "预约下一次澄清", description: "下一条需求将强制进行一次澄清分析" },
                    { id: "toggle-skip", label: snap.skipClarify ? "恢复本会话引导" : "本会话跳过引导" },
                    ...(snap.brief ? [{ id: "clear", label: `清除任务简报 (v${snap.brief.version})`, description: snap.brief.goal }] : [])
                  ],
                  onSelect(opt) {
                    if (opt.id.startsWith("mode:")) {
                      const nextMode = opt.id.slice(5);
                      if (isClarifierMode(nextMode)) {
                        service.setMode(nextMode);
                        dialog.updateModal({ statusMessage: `已切换为 ${nextMode} 模式` });
                      }
                      return;
                    }
                    if (opt.id === "once") {
                      service.setSessionPrefs(sid, { onceArmed: true, skipClarify: false });
                      dialog.updateModal({ statusMessage: "已预约下一次提问引导" });
                      return;
                    }
                    if (opt.id === "toggle-skip") {
                      const cur = service.getSessionPrefs(sid);
                      service.setSessionPrefs(sid, { skipClarify: !cur.skipClarify });
                      dialog.updateModal({ statusMessage: !cur.skipClarify ? "本会话已跳过引导" : "本会话已恢复引导" });
                      return;
                    }
                    if (opt.id === "clear") {
                      service.clearBrief(sid);
                      dialog.updateModal({ statusMessage: "已清除任务简报" });
                    }
                  }
                });
                return;
              }
              const snap = service.getStateSnapshot(sid);
              cmdCtx.io.info(
                `提问引导状态：mode=${snap.mode} · skip=${snap.skipClarify} · once=${snap.onceArmed} · brief=${snap.brief ? `v${snap.brief.version}` : "无"}`
              );
            }
          })
        );
      }

      const buildWebStatePayload = (sid: string) => {
        const snap = service.getStateSnapshot(sid);
        const modeLabel =
          snap.mode === "smart"
            ? "智能模式"
            : snap.mode === "manual"
              ? "手动模式"
              : "已关闭";
        const statusText =
          snap.mode === "smart"
            ? "默认已启用：仅在关键条件缺失时主动引导"
            : snap.mode === "manual"
              ? "仅通过 /clarify 手动触发"
              : "已关闭自动提问引导";
        const detail = snap.brief
          ? `当前会话任务简报 v${snap.brief.version}：${snap.brief.goal}`
          : "开箱默认已处于智能模式 (smart)，无需额外配置即可直接使用。";
        return {
          ...snap,
          ok: true,
          statusLevel: snap.mode === "off" ? "warn" : "ok",
          statusBadge: modeLabel,
          statusText,
          detail,
          guide: [
            "smart（默认推荐）：仅当目标、交付物、约束或验收标准确实缺失时提问，简单任务、问候与延续指令自动放行。",
            "manual（手动）：平时不自动拦截，仅在输入 /clarify <需求> 或 /clarify once 时触发一次澄清。",
            "off（关闭）：完全关闭提问引导，与原生对话行为一致。"
          ],
          values: { mode: snap.mode }
        };
      };

      const web = ctx.getOptional(WebServerServiceKey);
      if (web?.registerRoute) {
        ctx.onDispose(
          web.registerRoute({
            pluginId: "task-clarifier",
            method: "GET",
            subpath: "state",
            handler(req) {
              const sid = activeSid(req.query.get("sessionId") ?? undefined);
              return { status: 200, body: buildWebStatePayload(sid) };
            }
          })
        );
        ctx.onDispose(
          web.registerRoute({
            pluginId: "task-clarifier",
            method: "POST",
            subpath: "config",
            handler(req) {
              const body = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : {};
              const nestedValues = typeof body["values"] === "object" && body["values"] !== null && !Array.isArray(body["values"])
                ? (body["values"] as Record<string, unknown>)
                : undefined;
              const sid = activeSid(typeof body["sessionId"] === "string" ? body["sessionId"] : undefined);
              const rawMode = body["mode"] !== undefined ? body["mode"] : nestedValues?.["mode"];
              if (rawMode !== undefined) {
                const normalized = typeof rawMode === "string" ? rawMode.trim().toLowerCase() : rawMode;
                if (!isClarifierMode(normalized)) {
                  return { status: 400, body: { ok: false, error: "mode 仅支持 off | manual | smart" } };
                }
                service.setMode(normalized);
              }
              const patch: { skipClarify?: boolean; onceArmed?: boolean } = {};
              if (typeof body["skipClarify"] === "boolean") patch.skipClarify = body["skipClarify"];
              if (typeof body["onceArmed"] === "boolean") patch.onceArmed = body["onceArmed"];
              if (Object.keys(patch).length > 0) service.setSessionPrefs(sid, patch);
              if (body["clearBrief"] === true) service.clearBrief(sid);
              const statePayload = buildWebStatePayload(sid);
              return {
                status: 200,
                body: {
                  ...statePayload,
                  message: `提问引导配置已保存（当前：${statePayload.statusBadge}）`,
                  state: statePayload
                }
              };
            }
          })
        );
        ctx.onDispose(
          web.registerRoute({
            pluginId: "task-clarifier",
            method: "POST",
            subpath: "reset",
            handler(req) {
              const body = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : {};
              const sid = activeSid(typeof body["sessionId"] === "string" ? body["sessionId"] : undefined);
              service.setMode("smart");
              service.setSessionPrefs(sid, { skipClarify: false, onceArmed: false });
              const statePayload = buildWebStatePayload(sid);
              return {
                status: 200,
                body: {
                  ...statePayload,
                  message: "已恢复默认配置（智能模式 smart）",
                  state: statePayload
                }
              };
            }
          })
        );
      }
      if (web?.registerSettingsSection) {
        ctx.onDispose(
          web.registerSettingsSection({
            id: "task-clarifier",
            pluginId: "task-clarifier",
            navLabel: "提问引导",
            title: "提问引导 (task-clarifier)",
            description: "控制首轮需求澄清触发模式；开箱默认使用智能模式 (smart)。",
            statusApiPath: "/api/plugins/task-clarifier/state",
            saveApiPath: "/api/plugins/task-clarifier/config",
            saveLabel: "保存模式",
            fields: [
              {
                key: "mode",
                label: "触发模式",
                description: "推荐使用默认智能模式，仅在关键条件缺失时提问",
                type: "select",
                options: [
                  { value: "smart", label: "智能模式 (smart · 默认推荐)" },
                  { value: "manual", label: "手动模式 (manual · 仅 /clarify 触发)" },
                  { value: "off", label: "关闭 (off · 不自动拦截)" }
                ]
              }
            ],
            actions: [
              {
                id: "reset-default",
                label: "恢复默认",
                apiPath: "/api/plugins/task-clarifier/reset",
                method: "POST"
              }
            ]
          })
        );
      }

      ctx.onDispose(() =>
        followUpQueue
          .catch(() => undefined)
          .then(() => store.flush())
          .finally(() => {
            store.clearMemory();
          })
      );
    }
  };
}
