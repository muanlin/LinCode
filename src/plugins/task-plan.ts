/**
 * LinCode - P11-3 结构化任务规划与文件变更追踪插件 (task-plan)
 *
 * 1. 提供 TaskPlanServiceKey：维护当前会话的任务拆解步骤、进度状态与预览摘要；
 * 2. 维护本会话文件变更 Diff 汇总记录，供 TUI 右侧边栏等观察者订阅；
 * 3. 注册只读协同工具 `update_plan`（Plan / Build 模式均可使用）与 `/tasks` 命令。
 */

import { isAbsolute, relative } from "node:path";
import type { ChatMessage } from "../contracts/model.ts";
import { PLUGIN_API_VERSION, definePlugin, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  SessionServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type FileChangeDiffRecord,
  type SessionService,
  type TaskPlanService,
  type TaskPlanSnapshot,
  type TaskStepItem,
  type TaskStepStatus
} from "../contracts/services.ts";
import {
  extractMutatedPathsFromToolArgs,
  TurnSnapshotManager
} from "../storage/turn-snapshot.ts";
import { reconstructTaskPlanFromMessages } from "../storage/task-plan-reconstruct.ts";

const VALID_STEP_STATUSES = new Set<TaskStepStatus>([
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed"
]);

function isStepStatus(value: unknown): value is TaskStepStatus {
  return typeof value === "string" && VALID_STEP_STATUSES.has(value as TaskStepStatus);
}

function clonePlan(plan: TaskPlanSnapshot): TaskPlanSnapshot {
  return {
    goal: plan.goal,
    steps: plan.steps.map((s) => ({ ...s })),
    updatedAt: plan.updatedAt
  };
}

function cloneFileChanges(changes: readonly FileChangeDiffRecord[]): FileChangeDiffRecord[] {
  return changes.map((c) => ({ ...c, diffLines: [...c.diffLines] }));
}

export function createTaskPlanPlugin(workspaceDir?: string): PluginDefinition {
  return definePlugin({
    id: "task-plan",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "任务规划与变更追踪",
    description: "维护步骤清单、文件 Diff 台账与 /undo 回合快照。",
    category: "core",
    optionalRequires: [ToolRegistryKey, CommandRegistryKey, SessionServiceKey],
    provides: [TaskPlanServiceKey],

    activate(ctx) {
      const rootDir = workspaceDir ?? process.cwd();
      const getSession = () => ctx.getOptional(SessionServiceKey);
      let fallbackSessionId = getSession()?.getSessionId?.() ?? "default";
      const resolveSid = (): string => getSession()?.getSessionId?.() ?? fallbackSessionId;

      interface SessionTaskState {
        plan: TaskPlanSnapshot;
        planCleared: boolean;
        fileChangesMap: Map<string, FileChangeDiffRecord>;
        createdPathsSet: Set<string>;
        snapshots: TurnSnapshotManager;
      }

      const sessionStates = new Map<string, SessionTaskState>();
      const getTaskState = (sid = resolveSid()): SessionTaskState => {
        let st = sessionStates.get(sid);
        if (!st) {
          st = {
            plan: { steps: [], updatedAt: new Date().toISOString() },
            planCleared: false,
            fileChangesMap: new Map<string, FileChangeDiffRecord>(),
            createdPathsSet: new Set<string>(),
            snapshots: new TurnSnapshotManager({ workspaceDir: rootDir })
          };
          sessionStates.set(sid, st);
        }
        return st;
      };

      const restored = ctx.getRestoredState?.<{
        plan?: TaskPlanSnapshot;
        planCleared?: boolean;
        fileChanges?: FileChangeDiffRecord[];
        createdPaths?: string[];
      }>();
      const initial = getTaskState(fallbackSessionId);
      if (restored?.plan) {
        initial.plan = clonePlan(restored.plan);
      }
      initial.planCleared = restored?.planCleared === true && initial.plan.steps.length === 0;
      for (const ch of restored?.fileChanges ?? []) {
        initial.fileChangesMap.set(ch.path, { ...ch, diffLines: [...ch.diffLines] });
      }
      for (const p of restored?.createdPaths ?? []) {
        initial.createdPathsSet.add(p);
      }
      ctx.onSaveState?.(() => {
        const st = getTaskState();
        return {
          plan: clonePlan(st.plan),
          planCleared: st.planCleared,
          fileChanges: cloneFileChanges([...st.fileChangesMap.values()]),
          createdPaths: [...st.createdPathsSet]
        };
      });
      const planListeners = new Set<(plan: TaskPlanSnapshot) => void>();
      const fileListeners = new Set<(changes: readonly FileChangeDiffRecord[]) => void>();

      const normalizeRel = (p: string): string =>
        p
          .replace(/\\/g, "/")
          .replace(/^\.\//, "")
          .replace(/\/+$/, "");

      const ensurePlanHydrated = (sid = resolveSid()): void => {
        const st = getTaskState(sid);
        if (st.plan.steps.length > 0 || st.planCleared) return;
        const session = getSession();
        if (!session) return;
        if (session.getSessionId && session.getSessionId() !== sid) return;
        const rebuilt = reconstructTaskPlanFromMessages(session.getHistory());
        if (rebuilt) {
          st.plan = rebuilt;
        }
      };

      const emitPlan = (sid = resolveSid()): void => {
        ensurePlanHydrated(sid);
        const snapshot = clonePlan(getTaskState(sid).plan);
        for (const listener of [...planListeners]) {
          try {
            listener(snapshot);
          } catch {
            // 观察者异常不阻断状态传播
          }
        }
        void ctx.emit("task:plan:updated", snapshot).catch(() => {});
      };

      const emitFileChanges = (sid = resolveSid()): void => {
        const list = cloneFileChanges([...getTaskState(sid).fileChangesMap.values()]);
        for (const listener of [...fileListeners]) {
          try {
            listener(list);
          } catch {
            // 观察者异常不阻断状态传播
          }
        }
        void ctx.emit("task:files:updated", list).catch(() => {});
      };

      const emitCreatedPaths = (sid = resolveSid()): void => {
        void ctx.emit<readonly string[]>("task:created-paths:updated", [...getTaskState(sid).createdPathsSet]).catch(() => {});
      };

      const service: TaskPlanService = {
        getPlan(): TaskPlanSnapshot {
          const sid = resolveSid();
          ensurePlanHydrated(sid);
          return clonePlan(getTaskState(sid).plan);
        },

        setPlan(goal: string | undefined, steps: readonly TaskStepItem[]): TaskPlanSnapshot {
          const sid = resolveSid();
          const st = getTaskState(sid);
          st.plan = {
            goal: goal?.trim() ? goal.trim() : undefined,
            steps: steps.map((s, idx) => ({
              id: s.id.trim() || `step-${idx + 1}`,
              title: s.title.trim(),
              status: s.status,
              preview: s.preview?.trim() ? s.preview.trim() : undefined
            })),
            updatedAt: new Date().toISOString()
          };
          st.planCleared = false;
          emitPlan(sid);
          return clonePlan(st.plan);
        },

        clearPlan(): void {
          const sid = resolveSid();
          const st = getTaskState(sid);
          st.plan = {
            steps: [],
            updatedAt: new Date().toISOString()
          };
          st.planCleared = true;
          emitPlan(sid);
        },

        onPlanChange(listener: (plan: TaskPlanSnapshot) => void): Disposer {
          planListeners.add(listener);
          return () => {
            planListeners.delete(listener);
          };
        },

        getFileChanges(): readonly FileChangeDiffRecord[] {
          return cloneFileChanges([...getTaskState().fileChangesMap.values()]);
        },

        recordFileChange(record: Omit<FileChangeDiffRecord, "updatedAt">): FileChangeDiffRecord {
          const sid = resolveSid();
          const st = getTaskState(sid);
          const normalizedPath = normalizeRel(record.path);
          let createdChanged = false;
          if (record.kind === "create" && normalizedPath !== "" && !st.createdPathsSet.has(normalizedPath)) {
            st.createdPathsSet.add(normalizedPath);
            createdChanged = true;
          } else if (record.kind === "delete" && normalizedPath !== "" && st.createdPathsSet.delete(normalizedPath)) {
            createdChanged = true;
          }
          const entry: FileChangeDiffRecord = {
            ...record,
            path: normalizedPath,
            diffLines: [...record.diffLines],
            updatedAt: new Date().toISOString()
          };
          // 保持最近变更文件靠前/更新位置
          if (st.fileChangesMap.has(normalizedPath)) {
            st.fileChangesMap.delete(normalizedPath);
          }
          st.fileChangesMap.set(normalizedPath, entry);
          emitFileChanges(sid);
          if (createdChanged) {
            emitCreatedPaths(sid);
          }
          return { ...entry, diffLines: [...entry.diffLines] };
        },

        clearFileChanges(): void {
          const sid = resolveSid();
          const st = getTaskState(sid);
          const hadCreated = st.createdPathsSet.size > 0;
          st.createdPathsSet.clear();
          if (hadCreated) {
            emitCreatedPaths(sid);
          }
          if (st.fileChangesMap.size === 0) {
            return;
          }
          st.fileChangesMap.clear();
          emitFileChanges(sid);
        },

        getCreatedPaths(): readonly string[] {
          return [...getTaskState().createdPathsSet];
        },

        recordCreatedPath(path: string): void {
          const sid = resolveSid();
          const st = getTaskState(sid);
          const norm = normalizeRel(path);
          if (norm !== "" && !st.createdPathsSet.has(norm)) {
            st.createdPathsSet.add(norm);
            emitCreatedPaths(sid);
          }
        },

        removeCreatedPath(path: string): void {
          const sid = resolveSid();
          const st = getTaskState(sid);
          const norm = normalizeRel(path);
          if (norm !== "" && st.createdPathsSet.delete(norm)) {
            emitCreatedPaths(sid);
          }
        },

        onFileChanges(listener: (changes: readonly FileChangeDiffRecord[]) => void): Disposer {
          fileListeners.add(listener);
          return () => {
            fileListeners.delete(listener);
          };
        }
      };

      ctx.provide(TaskPlanServiceKey, service);

      const restoreSessionMessages = (
        session: SessionService,
        messages: readonly ChatMessage[]
      ): ChatMessage[] => {
        session.clear();
        const base = session.getHistory();
        const startIdx =
          base.length > 0 && base[0]?.role === "system" && messages[0]?.role === "system" ? 1 : 0;
        for (let i = startIdx; i < messages.length; i += 1) {
          session.append(messages[i]!);
        }
        return [...session.getHistory()];
      };

      ctx.on<{ sessionId?: string; userInput?: string }>("agent:turn:start", (ev) => {
        const sid = ev?.sessionId ?? resolveSid();
        getTaskState(sid).snapshots.beginTurn(ev.userInput ?? "", getSession()?.getHistory().length ?? 0);
      });

      ctx.on<{ sessionId?: string; name: string; rawArguments: string }>("agent:tool:start", async (ev) => {
        const sid = ev?.sessionId ?? resolveSid();
        const paths = extractMutatedPathsFromToolArgs(ev.name, ev.rawArguments);
        const st = getTaskState(sid);
        for (const p of paths) {
          await st.snapshots.captureFileBefore(p);
        }
      });

      ctx.on<{ sessionId?: string }>("agent:turn:end", async (ev) => {
        const sid = ev?.sessionId ?? resolveSid();
        await getTaskState(sid).snapshots.commitTurn(getSession()?.getHistory() ?? []);
      });

      ctx.on<{
        sessionId?: string;
        toolName?: string;
        artifacts?: ReadonlyArray<{
          readonly title?: string;
          readonly kind?: string;
          readonly mimeType?: string;
          readonly path?: string;
        }>;
      }>("agent:artifact:created", (ev) => {
        const sid = ev?.sessionId ?? resolveSid();
        const st = getTaskState(sid);
        for (const art of ev.artifacts ?? []) {
          if (typeof art.path !== "string" || art.path.trim() === "") continue;
          const rawPath = art.path.trim();
          const relPath = isAbsolute(rawPath) ? relative(rootDir, rawPath) : rawPath;
          const normPath = normalizeRel(relPath);
          if (!normPath || normPath.startsWith("..")) continue;
          const existing = st.fileChangesMap.get(normPath);
          if (existing && (existing.addedLines > 0 || existing.removedLines > 0)) {
            continue;
          }
          service.recordFileChange({
            path: normPath,
            kind: existing ? "edit" : "create",
            addedLines: 0,
            removedLines: 0,
            diffLines: [
              `[产物] ${art.title || normPath} (${art.kind || "file"}${art.mimeType ? ` · ${art.mimeType}` : ""})${ev.toolName ? ` · 来源: ${ev.toolName}` : ""}`
            ]
          });
        }
      });

      ctx.on<{ sessionId?: string }>("session:switched", (ev) => {
        fallbackSessionId = ev?.sessionId ?? getSession()?.getSessionId?.() ?? "default";
        emitPlan(fallbackSessionId);
        emitFileChanges(fallbackSessionId);
        emitCreatedPaths(fallbackSessionId);
      });
      ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
        const sid = ev?.sessionId ?? resolveSid();
        const st = sessionStates.get(sid);
        if (st) {
          st.plan = { steps: [], updatedAt: new Date().toISOString() };
          st.planCleared = false;
          st.fileChangesMap.clear();
          st.createdPathsSet.clear();
          st.snapshots.clear();
        }
        emitPlan(sid);
        emitFileChanges(sid);
        emitCreatedPaths(sid);
      });
      ctx.on<{ oldSessionId?: string; newSessionId?: string }>("session:active-deleted", (ev) => {
        if (ev?.oldSessionId) {
          sessionStates.get(ev.oldSessionId)?.snapshots.clear();
          sessionStates.delete(ev.oldSessionId);
        }
        fallbackSessionId = ev?.newSessionId ?? getSession()?.getSessionId?.() ?? "default";
        emitPlan(fallbackSessionId);
        emitFileChanges(fallbackSessionId);
        emitCreatedPaths(fallbackSessionId);
      });
      ctx.on<{ sessionId?: string }>("session:deleted", (ev) => {
        if (ev?.sessionId) {
          sessionStates.get(ev.sessionId)?.snapshots.clear();
          sessionStates.delete(ev.sessionId);
        }
      });

      ctx.onDispose(() => {
        planListeners.clear();
        fileListeners.clear();
        for (const st of sessionStates.values()) {
          st.fileChangesMap.clear();
          st.createdPathsSet.clear();
          st.snapshots.clear();
        }
        sessionStates.clear();
      });

      const tools = ctx.getOptional(ToolRegistryKey);
      if (tools) {
        ctx.onDispose(
          tools.register({
            name: "update_plan",
            metadata: {
              readOnly: true,
              presentation: {
                visibility: "plumbing",
                category: "plan",
                label: "更新任务规划"
              }
            },
            description:
              "每次更新都必传完整 steps=[{title,status}]，goal 可选。status 使用 pending、in_progress、done、skipped 或 failed。同步侧边栏任务计划。",
            parameters: {
              type: "object",
              properties: {
                goal: { type: "string", description: "可选，当前总目标摘要" },
                steps: {
                  type: "array",
                  minItems: 1, maxItems: 20, description: "有序任务步骤列表（1-20 项）",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string", description: "可选步骤 ID" },
                      title: { type: "string", description: "步骤标题（简明祈使句）" },
                      status: {
                        type: "string",
                        enum: ["pending", "in_progress", "done", "skipped", "failed"],
                        description: "步骤当前状态"
                      },
                      preview: { type: "string", description: "可选步骤说明或产物预览" }
                    },
                    required: ["title", "status"],
                    additionalProperties: false
                  }
                }
              },
              required: ["steps"],
              additionalProperties: false
            },

            async execute(args: Record<string, unknown>): Promise<string> {
              for (const key of Object.keys(args)) {
                if (key !== "goal" && key !== "steps") {
                  throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
                }
              }

              const goal = args["goal"];
              if (goal !== undefined && typeof goal !== "string") {
                throw new Error("参数校验失败: goal 必须是字符串");
              }

              const rawSteps = args["steps"];
              if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > 20) {
                throw new Error("参数校验失败: steps 必须是包含 1-20 项的非空数组");
              }

              const normalized: TaskStepItem[] = [];
              for (let i = 0; i < rawSteps.length; i++) {
                const item = rawSteps[i];
                if (typeof item !== "object" || item === null) {
                  throw new Error(`参数校验失败: steps[${i}] 必须是对象`);
                }
                const r = item as Record<string, unknown>;
                for (const key of Object.keys(r)) {
                  if (key !== "id" && key !== "title" && key !== "status" && key !== "preview") {
                    throw new Error(`参数校验失败: steps[${i}] 存在未知字段 '${key}'`);
                  }
                }
                if (typeof r["title"] !== "string" || r["title"].trim() === "") {
                  throw new Error(`参数校验失败: steps[${i}].title 必须是非空字符串`);
                }
                if (!isStepStatus(r["status"])) {
                  throw new Error(`参数校验失败: steps[${i}].status 非法`);
                }
                if (r["id"] !== undefined && typeof r["id"] !== "string") {
                  throw new Error(`参数校验失败: steps[${i}].id 必须是字符串`);
                }
                if (r["preview"] !== undefined && typeof r["preview"] !== "string") {
                  throw new Error(`参数校验失败: steps[${i}].preview 必须是字符串`);
                }
                normalized.push({
                  id: (r["id"] as string | undefined) ?? `step-${i + 1}`,
                  title: r["title"],
                  status: r["status"],
                  preview: r["preview"] as string | undefined
                });
              }

              const updated = service.setPlan(goal, normalized);
              const doneCount = updated.steps.filter((s) => s.status === "done").length;
              const active = updated.steps.find((s) => s.status === "in_progress");
              const activeNote = active ? `，当前进行中: ${active.title}` : "";
              return `已更新任务规划 (${doneCount}/${updated.steps.length} 完成)${activeNote}`;
            }
          })
        );
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/tasks",
            aliases: ["/plan-status"],
            description: "查看任务进度与文件变更",
            usage: "/tasks",
            execute(cmdCtx) {
              const plan = service.getPlan();
              const changes = service.getFileChanges();
              if (plan.steps.length === 0 && changes.length === 0) {
                cmdCtx.io.info("当前会话暂无任务规划或文件变更记录。");
                return;
              }
              if (plan.steps.length > 0) {
                cmdCtx.io.info(
                  `任务规划${plan.goal ? ` (${plan.goal})` : ""}: ${plan.steps.filter((s) => s.status === "done").length}/${plan.steps.length} 完成`
                );
                for (const s of plan.steps) {
                  cmdCtx.io.raw(
                    `  [${s.status}] ${s.title}${s.preview ? ` — ${s.preview}` : ""}`
                  );
                }
              }
              if (changes.length > 0) {
                cmdCtx.io.info(`文件变更 (${changes.length} 个文件):`);
                for (const c of changes) {
                  cmdCtx.io.raw(`  ${c.path} (+${c.addedLines} / -${c.removedLines})`);
                }
              }
            }
          })
        );
        ctx.onDispose(
          commands.register({
            name: "/undo",
            description: "回滚上一轮文件修改与对话（支持 /undo list | /undo --files）",
            usage: "/undo [list|--files]",
            async execute(cmdCtx) {
              const snapshots = getTaskState().snapshots;
              const arg = cmdCtx.rawArgs.trim().toLowerCase();
              if (arg === "list") {
                const list = snapshots.listUndo();
                if (list.length === 0) {
                  cmdCtx.io.info("当前会话暂无可回滚的回合快照。");
                  return;
                }
                cmdCtx.io.info(`可回滚回合快照 (${list.length} 个，最新在前)：`);
                for (const item of [...list].reverse()) {
                  const fileSummary =
                    item.files.length > 0
                      ? `${item.files.length} 个文件 (${item.files.map((f) => f.path).slice(0, 3).join(", ")}${item.files.length > 3 ? " 等" : ""})`
                      : "仅对话消息";
                  cmdCtx.io.raw(`  #${item.id}  ${item.promptPreview}  [${fileSummary}]`);
                }
                return;
              }

              const filesOnly = arg === "--files" || arg === "--files-only";
              const res = await snapshots.undo();
              if (!res) {
                cmdCtx.io.warn("没有可回滚的回合记录。");
                return;
              }

              const session = getSession();
              if (!filesOnly && session) {
                const targetMessages = session.getHistory().slice(0, res.entry.messageCountBefore);
                const restored = restoreSessionMessages(session, targetMessages);
                await ctx.emit("session:restored", { messages: restored });
              }

              const parts: string[] = [];
              if (res.restoredFiles.length > 0) {
                parts.push(`恢复 ${res.restoredFiles.length} 个文件`);
              }
              if (res.deletedFiles.length > 0) {
                parts.push(`移除新建 ${res.deletedFiles.length} 个文件`);
              }
              if (!filesOnly && session) {
                parts.push("回退对话记录");
              }
              const detail = parts.length > 0 ? parts.join("，") : "无文件变动";
              cmdCtx.io.info(
                `已回滚回合 #${res.entry.id}（${res.entry.promptPreview}）：${detail}。可使用 /redo 恢复。`
              );
              if (res.skippedFiles.length > 0) {
                cmdCtx.io.warn(`以下文件回滚失败并已跳过: ${res.skippedFiles.join(", ")}`);
              }
            }
          })
        );

        ctx.onDispose(
          commands.register({
            name: "/redo",
            description: "重做最近一次 /undo 回滚的文件修改与对话",
            usage: "/redo [--files]",
            async execute(cmdCtx) {
              const snapshots = getTaskState().snapshots;
              const arg = cmdCtx.rawArgs.trim().toLowerCase();
              const filesOnly = arg === "--files" || arg === "--files-only";
              const res = await snapshots.redo();
              if (!res) {
                cmdCtx.io.warn("没有可重做的回滚记录。");
                return;
              }

              const session = getSession();
              if (!filesOnly && session) {
                const restored = restoreSessionMessages(session, res.entry.messagesAfter);
                await ctx.emit("session:restored", { messages: restored });
              }

              const parts: string[] = [];
              if (res.restoredFiles.length > 0) {
                parts.push(`重应用 ${res.restoredFiles.length} 个文件`);
              }
              if (res.deletedFiles.length > 0) {
                parts.push(`重删除 ${res.deletedFiles.length} 个文件`);
              }
              if (!filesOnly && session) {
                parts.push("恢复对话记录");
              }
              cmdCtx.io.info(
                `已重做回合 #${res.entry.id}（${res.entry.promptPreview}）：${parts.join("，") || "完成"}。`
              );
            }
          })
        );
      }
    }
  });
}
