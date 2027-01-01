/**
 * LinCode Official Plugin (cli-tui)
 *
 * 官方第一个可交互命令行窗口插件：
 * - TTY 下自动进入 Alternate Screen Buffer，接管独立全屏视口与 Raw Mode 键盘输入
 * - 顶部状态栏 + 中部可滚动对话/工具卡片区 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell 终端现场与光标状态
 */

import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import type { ContentPart, ImageMediaType, ModelProvider, ModelUsage } from "../../contracts/model.ts";
import type { ToolArtifact } from "../../contracts/tool.ts";
import {
  formatAttachmentSummary,
  MAX_ATTACHMENTS_PER_MESSAGE
} from "../../context/attachments.ts";
import { resolveSafeWritePath } from "../../core/path-guard.ts";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  DialogServiceKey,
  ModeServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  PermissionServiceKey,
  SessionServiceKey,
  SubagentServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  TuiLogoKey,
  type ApprovalUiEvent,
  type DialogOption,
  type DialogService,
  type PermissionPolicyMode,
  type QuestionUiEvent,
  type RuntimeMode
} from "../../contracts/services.ts";
import { DialogSelectorController } from "../../ui/dialog-controller.ts";
import {
  getVisibleTools,
  handleSlashCommandAsync,
  openFileDiffDetailModal,
  openFileDiffListModal,
  openShortcutsModal,
  registerBuiltinSlashCommands
} from "./commands.ts";
import { TuiAutocompleteController } from "./autocomplete.ts";
import { listSafeWorkspaceFiles } from "../../context/project-memory.ts";
import { RawTuiInput, type SgrMouseEvent } from "./input.ts";
import { copyTextToClipboard } from "./clipboard.ts";
import {
  captureClipboardImage,
  cleanupExpiredTempImages,
  createStagedImageAttachment,
  downloadImageUrlToWorkspace,
  extractPastedImagePath,
  extractPastedImageUrl,
  formatBytesShort,
  openImageInSystemViewer,
  readClipboardText,
  resolvePastedImageFile,
  type StagedAttachmentView
} from "./image-paste.ts";
import { handleTuiLeftPress } from "./mouse.ts";
import {
  PERMISSION_MENU_OPTIONS,
  TuiRenderer,
  type TuiOutput
} from "./renderer.ts";
import type { TuiBrand } from "./renderer-types.ts";

export interface CliTuiPluginOptions {
  onExit?: (() => Promise<void>) | undefined;
  input?: NodeJS.ReadStream | undefined;
  output?: TuiOutput | undefined;
  useColor?: boolean | undefined;
  workspaceDir?: string | undefined;
  workspaceStateDir?: string | undefined;
}

export function createCliTuiPlugin(options: CliTuiPluginOptions = {}): PluginDefinition<TuiBrand> {
  const tuiIn = options.input ?? defaultInput;
  let rl: Interface | undefined;
  let rawInput: RawTuiInput | undefined;
  let activeAutocomplete: TuiAutocompleteController | undefined;
  let resizeHandler: (() => void) | undefined;
  let running = false;
  const activeTurns = new Map<string, { controller: AbortController; promise?: Promise<void> }>();
  let viewedSessionId = "default";
  const isViewedRunning = (): boolean => activeTurns.has(viewedSessionId);
  const getViewedTurn = () => activeTurns.get(viewedSessionId);

  const tuiOut: TuiOutput = options.output ?? {
    get isTTY() {
      return Boolean(defaultOutput.isTTY);
    },
    get columns() {
      return defaultOutput.columns ?? 80;
    },
    get rows() {
      return defaultOutput.rows ?? 24;
    },
    write(text: string) {
      defaultOutput.write(text);
    }
  };

  return definePlugin({
    id: "cli-tui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "全屏终端界面",
    description: "提供全屏 TUI 工作台、快捷键、鼠标交互与模态弹窗渲染。",
    category: "core",
    requires: [AgentRunnerKey, ModelProviderKey, ToolRegistryKey, SessionServiceKey],
    optionalRequires: [
      CommandRegistryKey,
      ModeServiceKey,
      ModelSwitcherKey,
      PermissionServiceKey,
      SubagentServiceKey,
      TaskPlanServiceKey,
      DialogServiceKey,
      TuiLogoKey
    ],

    validateConfig(raw: unknown): TuiBrand {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const productName =
        typeof r["productName"] === "string" && r["productName"].trim() !== ""
          ? r["productName"].trim()
          : undefined;
      const productVersion =
        typeof r["productVersion"] === "string" && r["productVersion"].trim() !== ""
          ? r["productVersion"].trim()
          : undefined;
      const logoLines = Array.isArray(r["logoLines"])
        ? r["logoLines"].filter((line): line is string => typeof line === "string")
        : undefined;
      return {
        productName,
        productVersion,
        logoLines: logoLines !== undefined && logoLines.length > 0 ? logoLines : undefined
      };
    },

    activate(ctx, config) {
      const cwd = options.workspaceDir ?? process.cwd();
      const workspaceStateDir = options.workspaceStateDir ?? ".lincode";
      const runner = ctx.get(AgentRunnerKey);
      let model: ModelProvider = ctx.get(ModelProviderKey);
      const tools = ctx.get(ToolRegistryKey);
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const modeService = ctx.getOptional(ModeServiceKey);
      const modelSwitcher = ctx.getOptional(ModelSwitcherKey);
      const permissionService = ctx.getOptional(PermissionServiceKey);
      const taskPlanService = ctx.getOptional(TaskPlanServiceKey);
      const subagentService = ctx.getOptional(SubagentServiceKey);
      const externalDialog = ctx.getOptional(DialogServiceKey);
      const ownDialog = externalDialog ? undefined : new DialogSelectorController();
      const dialogService: DialogService = externalDialog ?? ownDialog!;
      const useAltScreen = tuiOut.isTTY && tuiIn.isTTY && (Boolean(options.input) || !options.output);
      const renderer = new TuiRenderer(
        tuiOut, options.useColor, config, (useColor) => ctx.getOptional(TuiLogoKey)?.renderLines(useColor),
        useAltScreen
      );

      const syncDialogViewport = (): void => {
        dialogService.setViewportLimits?.({
          maxBodyRows: Math.max(4, (tuiOut.rows ?? 24) - 12),
          maxScroll: renderer.getModalMaxScroll()
        });
      };

      if (dialogService.onRenderChange) {
        let printingNonTtyModal = false;
        ctx.onDispose(
          dialogService.onRenderChange((state) => {
            if (!tuiOut.isTTY) {
              if (!state || printingNonTtyModal) {
                return;
              }
              printingNonTtyModal = true;
              try {
                renderer.renderInfoRaw("");
                renderer.renderInfoRaw(
                  state.subtitle ? `${state.title} · ${state.subtitle}` : state.title
                );
                if (state.lines && state.lines.length > 0) {
                  for (const line of state.lines) {
                    renderer.renderInfoRaw(`  ${line}`);
                  }
                } else if (state.items && state.items.length > 0) {
                  for (const item of state.items) {
                    const desc = item.description ? ` — ${item.description}` : "";
                    const badge = item.badge ? ` [${item.badge}]` : "";
                    renderer.renderInfoRaw(`  ${item.label}${badge}${desc}`);
                  }
                }
                renderer.renderInfoRaw("");
                dialogService.closeModal();
              } finally {
                printingNonTtyModal = false;
              }
              return;
            }
            renderer.setModalState(state);
            if (state?.lines && state.lines.length > 0) {
              dialogService.setViewportLimits?.({ maxScroll: renderer.getModalMaxScroll() });
            }
          })
        );
      }
      if (ownDialog) {
        ctx.onDispose(() => {
          ownDialog.dispose();
        });
      }
      let pendingMode: RuntimeMode | undefined;
      let activeTurnPromise: Promise<void> | undefined;
      let suppressTurnEndUi = false;
      const sessionAlwaysAllowed = new Set<string>();
      const sessionTokenTotals = new Map<string, number>();
      const stagedAttachmentViews: StagedAttachmentView[] = [];
      let nextAttachmentSeq = 0;
      void cleanupExpiredTempImages(cwd, workspaceStateDir).catch(() => {});

      const syncAttachmentsToRenderer = (): void => {
        // 重新编号 Image #1, #2... 保持连续可读
        let imgNum = 0;
        const normalized = stagedAttachmentViews.map((item, idx) => {
          if (item.isImage) {
            imgNum += 1;
            const autoLabel = item.label.startsWith("Image #") ? `Image #${imgNum}` : item.label;
            return { ...item, index: idx + 1, label: autoLabel };
          }
          return { ...item, index: idx + 1 };
        });
        stagedAttachmentViews.splice(0, stagedAttachmentViews.length, ...normalized);
        renderer.setStagedAttachments([...stagedAttachmentViews]);
      };

      const stageImageFromAbsPath = async (
        absPath: string,
        mimeType: ImageMediaType,
        label?: string
      ): Promise<void> => {
        if (stagedAttachmentViews.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          renderer.showStatusToast(`⚠ 附件已达上限 (${MAX_ATTACHMENTS_PER_MESSAGE})`);
          return;
        }
        nextAttachmentSeq += 1;
        const imgCount = stagedAttachmentViews.filter((a) => a.isImage).length + 1;
        const view = await createStagedImageAttachment({
          id: `att-${nextAttachmentSeq}`,
          index: stagedAttachmentViews.length + 1,
          absPath,
          cwd,
          workspaceStateDir,
          mimeType,
          label: label ?? `Image #${imgCount}`
        });
        stagedAttachmentViews.push(view);
        syncAttachmentsToRenderer();
        const dimText = view.width && view.height ? ` ${view.width}×${view.height}` : "";
        const sizeText = formatBytesShort(view.sizeBytes);
        renderer.showStatusToast(
          `✓ 已附带 ${view.label}${dimText}${sizeText ? ` · ${sizeText}` : ""}（点击标签查看原图）`
        );
      };

      const stageImageFromUrl = async (imageUrl: string): Promise<boolean> => {
        if (stagedAttachmentViews.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          renderer.showStatusToast(`⚠ 附件已达上限 (${MAX_ATTACHMENTS_PER_MESSAGE})`);
          return true;
        }
        renderer.showStatusToast("正在缓存网页图片...");
        try {
          const downloaded = await downloadImageUrlToWorkspace(imageUrl, cwd, workspaceStateDir);
          await stageImageFromAbsPath(downloaded.absPath, downloaded.mimeType, downloaded.filename);
          return true;
        } catch (err: unknown) {
          renderer.showStatusToast(
            `⚠ 网页图片缓存失败: ${err instanceof Error ? err.message : String(err)}`
          );
          return false;
        }
      };

      const openStagedAttachment = (index: number): boolean => {
        const item = stagedAttachmentViews[index];
        if (!item?.absPath) {
          return false;
        }
        if (openImageInSystemViewer(item.absPath)) {
          renderer.showStatusToast(`已用系统看图器打开 ${item.label}`);
          return true;
        }
        return false;
      };

      const removeAttachmentAt = (index: number): boolean => {
        if (index < 0 || index >= stagedAttachmentViews.length) {
          return false;
        }
        const [removed] = stagedAttachmentViews.splice(index, 1);
        syncAttachmentsToRenderer();
        if (removed) {
          renderer.showStatusToast(`已移除附件 ${removed.label}`);
        }
        return true;
      };

      const attachmentQueue = {
        list: (): readonly ContentPart[] => stagedAttachmentViews.map((v) => v.part),
        add: (part: ContentPart): void => {
          nextAttachmentSeq += 1;
          const label =
            part.type === "file"
              ? part.filename
              : part.type === "image"
                ? part.alt ?? `Image #${stagedAttachmentViews.length + 1}`
                : "text";
          stagedAttachmentViews.push({
            id: `att-${nextAttachmentSeq}`,
            index: stagedAttachmentViews.length + 1,
            label,
            isImage: part.type === "image",
            mimeType: part.type === "file" ? part.mimeType : part.type === "image" && part.source.type === "base64" ? part.source.mediaType : undefined,
            sizeBytes: part.type === "file" ? part.sizeBytes : undefined,
            part
          });
          syncAttachmentsToRenderer();
        },
        addImageFile: async (absPath: string, mimeType: ImageMediaType, label?: string): Promise<void> => {
          await stageImageFromAbsPath(absPath, mimeType, label);
        },
        remove: removeAttachmentAt,
        preview: (index = 0): boolean => openStagedAttachment(index),
        clear: (): void => {
          stagedAttachmentViews.length = 0;
          syncAttachmentsToRenderer();
        }
      };

      const activeSid = (): string => session.getSessionId?.() ?? "default";

      ctx.on<{ callId: string; toolName: string; artifacts: readonly ToolArtifact[] }>(
        "agent:artifact:created",
        (ev) => {
          for (const art of ev.artifacts) {
            const loc = art.path ? ` (${art.path})` : "";
            renderer.renderInfo(`✦ 产物已生成 [${ev.toolName}]: ${art.title}${loc}`);
          }
        }
      );

      ctx.on<{ provider?: ModelProvider; name?: string }>("model:switched", (ev) => {
        if (ev.provider) {
          model = ev.provider;
        }
        renderer.setModelName(ev.name ?? model.name, model.thinkingLevel);
      });

      const refreshVisibleTools = (): void => {
        renderer.setToolNames(getVisibleTools(tools).map((t) => t.name));
      };
      ctx.on("plugins:changed", refreshVisibleTools);
      ctx.on("runtime:plugin:activated", refreshVisibleTools);
      ctx.on("runtime:plugin:unmounted", refreshVisibleTools);
      ctx.on("runtime:plugin:dormant", refreshVisibleTools);

      if (commands) {
        const builtinDisposers = registerBuiltinSlashCommands(commands, () => ({
          renderer,
          model,
          tools,
          session,
          commands,
          dialog: tuiOut.isTTY ? dialogService : undefined,
          taskPlan: taskPlanService,
          attachments: attachmentQueue,
          mode: modeService?.getMode(),
          cwd,
          workspaceStateDir,
        }));
        for (const disposeCmd of builtinDisposers) {
          ctx.onDispose(disposeCmd);
        }
      }

      if (modeService) {
        ctx.onDispose(
          modeService.onChange((nextMode) => {
            if (pendingMode === undefined) {
              renderer.setMode(nextMode);
            }
          })
        );
      }

      if (permissionService) {
        renderer.setPermissionMode(permissionService.getPermissionMode());
        ctx.onDispose(
          permissionService.onChange((nextPerm) => {
            renderer.setPermissionMode(nextPerm);
          })
        );
      }

      if (taskPlanService) {
        renderer.setTaskPlanData(taskPlanService.getPlan(), taskPlanService.getFileChanges());
        ctx.onDispose(
          taskPlanService.onPlanChange((nextPlan) => {
            renderer.setTaskPlanData(nextPlan, taskPlanService.getFileChanges());
          })
        );
        ctx.onDispose(
          taskPlanService.onFileChanges((nextChanges) => {
            renderer.setTaskPlanData(taskPlanService.getPlan(), nextChanges);
          })
        );
      }

      if (subagentService) {
        const syncSubagentSidebar = (): void => {
          const runs = subagentService.listRuns();
          if (runs.length === 0) {
            renderer.setSubagentSummary(undefined);
            return;
          }
          const budget = subagentService.getBudgetSnapshot?.();
          const activeCount = runs.filter((r) => r.status === "running").length;
          const queuedCount = runs.filter((r) => r.status === "queued").length;
          renderer.setSubagentSummary({
            activeCount,
            queuedCount,
            totalCount: runs.length,
            budgetText: budget
              ? `steps ${budget.usedSteps}/${budget.maxTotalSteps} · tools ${budget.usedToolCalls}/${budget.maxTotalToolCalls}`
              : undefined,
            recentRuns: runs
              .slice(-2)
              .reverse()
              .map((r) => ({
                runId: r.runId,
                role: r.role,
                status: r.status,
                progress: r.lastProgress
              }))
          });
        };
        syncSubagentSidebar();
        for (const evName of [
          "subagent:spawned",
          "subagent:progress",
          "subagent:completed",
          "subagent:failed",
          "subagent:cancelled"
        ] as const) {
          ctx.onDispose(ctx.on(evName, syncSubagentSidebar));
        }
      }

      let activePromptDock:
        | {
            handleKey(
              str: string | undefined,
              key: { name?: string | undefined; ctrl?: boolean | undefined; shift?: boolean | undefined }
            ): void;
            handleClick(index: number): void;
            dismiss(): void;
          }
        | undefined;

      ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => {
        if (!tuiOut.isTTY || ev.signal?.aborted || (ev.claim && !ev.claim())) {
          return;
        }
        if (
          !ev.request.requireExplicitConfirm &&
          !ev.request.suggestedRule &&
          sessionAlwaysAllowed.has(ev.request.toolName)
        ) {
          ev.respond(true);
          return;
        }
        const pending = new Promise<void>((resolveDock) => {
          let done = false;
          const finish = (
            approved: boolean,
            scope?: "once" | "session" | "project"
          ): void => {
            if (done) {
              return;
            }
            done = true;
            ev.signal?.removeEventListener("abort", onAbort);
            activePromptDock = undefined;
            renderer.setPromptDockState(undefined);
            if (ev.respondDecision) {
              ev.respondDecision({ approved, ...(scope ? { scope } : {}) });
            } else {
              ev.respond(approved);
            }
            resolveDock();
          };
          const onAbort = (): void => {
            finish(false);
          };
          ev.signal?.addEventListener("abort", onAbort, { once: true });

          const detailLines = [
            `目标: ${ev.request.targetScope}  (${ev.request.summary})`,
            ...(ev.request.diffLines ?? [])
          ];
          const header =
            ev.request.kind === "escalation"
              ? "⚠ 提权授权审批 (Escalation)"
              : ev.request.kind === "delete"
                ? "⚠ 删除确认审批 (Delete)"
                : `Permission · ${ev.request.toolName}`;
          const prompt =
            ev.request.kind === "escalation"
              ? "检测到提权请求，是否授权继续？"
              : ev.request.kind === "delete"
                ? `确认删除 ${ev.request.targetScope}？`
                : `是否允许执行 ${ev.request.toolName}？`;

          const options = [{ id: "allow", label: "允许执行", description: "仅本次放行该操作" }];
          if (!ev.request.requireExplicitConfirm && ev.request.suggestedRule) {
            options.push({
              id: "allow_session",
              label: `本会话记住: ${ev.request.suggestedRule.label}`,
              description: "仅当前会话生效"
            });
            options.push({
              id: "allow_project",
              label: `项目永久记住: ${ev.request.suggestedRule.label}`,
              description: "写入 .lincode/permissions.local.json"
            });
          } else if (!ev.request.requireExplicitConfirm) {
            options.push({
              id: "allow_session",
              label: "本次会话始终允许",
              description: `本会话内自动放行 ${ev.request.toolName}`
            });
          }
          options.push({ id: "deny", label: "拒绝执行", description: "拦截本次工具调用" });

          let selectedIndex = 0;
          const syncDock = (): void => {
            renderer.setPromptDockState({
              kind: "approval",
              header,
              prompt,
              detailLines,
              options,
              selectedIndex,
              footerHint: `↑↓ select  1-${options.length} quick  enter submit  esc dismiss`
            });
          };
          const confirmIdx = (idx: number): void => {
            const opt = options[idx];
            if (!opt) {
              return;
            }
            if (opt.id === "allow_session") {
              if (!ev.request.suggestedRule) {
                sessionAlwaysAllowed.add(ev.request.toolName);
              }
              finish(true, "session");
              return;
            }
            if (opt.id === "allow_project") {
              finish(true, "project");
              return;
            }
            finish(opt.id === "allow", "once");
          };

          activePromptDock = {
            handleClick(index: number) {
              if (index >= 0 && index < options.length) {
                selectedIndex = index;
                confirmIdx(index);
              }
            },
            dismiss() {
              finish(false);
            },
            handleKey(str, key) {
              if (key.name === "up") {
                selectedIndex = (selectedIndex - 1 + options.length) % options.length;
                syncDock();
                return;
              }
              if (key.name === "down") {
                selectedIndex = (selectedIndex + 1) % options.length;
                syncDock();
                return;
              }
              if (key.name === "return" || key.name === "enter") {
                confirmIdx(selectedIndex);
                return;
              }
              if (key.name === "escape") {
                finish(false);
                return;
              }
              if (str && /^[1-9]$/.test(str)) {
                const numIdx = Number(str) - 1;
                if (numIdx >= 0 && numIdx < options.length) {
                  selectedIndex = numIdx;
                  confirmIdx(numIdx);
                }
              }
            }
          };

          syncDock();
        });
        if (!ev.claim) {
          return pending;
        }
        void pending.catch(() => ev.respond(false));
      });

      ctx.on<QuestionUiEvent>("ui:question:request", (ev) => {
        if (!tuiOut.isTTY || ev.request.questions.length === 0 || ev.signal?.aborted || (ev.claim && !ev.claim())) {
          return;
        }
        const pending = new Promise<void>((resolveDock) => {
          let done = false;
          const finish = (answers: string[][] | null): void => {
            if (done) {
              return;
            }
            done = true;
            ev.signal?.removeEventListener("abort", onAbort);
            activePromptDock = undefined;
            renderer.setPromptDockState(undefined);
            ev.respond(answers);
            resolveDock();
          };
          const onAbort = (): void => {
            finish(null);
          };
          ev.signal?.addEventListener("abort", onAbort, { once: true });

          const questions = ev.request.questions;
          interface QuestionDraft {
            selectedIndex: number;
            checkedIndices: Set<number>;
            isEditingCustom: boolean;
            customText: string;
            customCursor: number;
            answer?: string[] | undefined;
          }
          const drafts: QuestionDraft[] = questions.map(() => ({
            selectedIndex: 0,
            checkedIndices: new Set<number>(),
            isEditingCustom: false,
            customText: "",
            customCursor: 0
          }));
          let qIdx = 0;

          const buildOptions = () => {
            const q = questions[qIdx]!;
            const draft = drafts[qIdx]!;
            const opts = q.options.map((o, idx) => ({
              id: `opt-${idx}`,
              label: o.label,
              description: o.description,
              checked: draft.checkedIndices.has(idx),
              isCustom: false,
              skipValidation: o.skipValidation === true
            }));
            if (q.allowCustom !== false) {
              opts.push({
                id: "__custom__",
                label: "Type your own answer",
                description: undefined,
                checked: false,
                isCustom: true,
                skipValidation: false
              });
            }
            return opts;
          };

          const collectMultipleAnswers = (
            q: (typeof questions)[number],
            draft: QuestionDraft
          ): string[] => {
            const chosen = [...draft.checkedIndices]
              .sort((a, b) => a - b)
              .map((i) => q.options[i]?.label)
              .filter((x): x is string => Boolean(x));
            const trimmedCustom = draft.customText.trim();
            if (trimmedCustom !== "" && !chosen.includes(trimmedCustom)) {
              chosen.push(trimmedCustom);
            }
            return chosen;
          };

          const isDraftAnswered = (idx: number): boolean => {
            const q = questions[idx];
            const draft = drafts[idx];
            if (!q || !draft) {
              return false;
            }
            if (q.multiple) {
              return draft.checkedIndices.size > 0 || draft.customText.trim() !== "";
            }
            return Boolean((draft.answer && draft.answer.length > 0) || draft.customText.trim() !== "");
          };

          const syncDraftAnswer = (idx: number): void => {
            const q = questions[idx];
            const draft = drafts[idx];
            if (!q || !draft) {
              return;
            }
            if (q.multiple) {
              const merged = collectMultipleAnswers(q, draft);
              draft.answer = merged.length > 0 ? merged : undefined;
            }
          };

          const syncDock = (): void => {
            const q = questions[qIdx]!;
            const draft = drafts[qIdx]!;
            const opts = buildOptions();
            const title = q.header || "问题确认";
            const headerLabel =
              questions.length > 1
                ? `${title} (${qIdx + 1}/${questions.length})`
                : title;
            const actionLabel = qIdx + 1 < questions.length ? "下一题" : "提交";
            const backHint = qIdx > 0 ? "← 返回  " : "";
            const nextHint =
              qIdx + 1 < questions.length && isDraftAnswered(qIdx) ? "→ 下一题  " : "";
            renderer.setPromptDockState({
              kind: "question",
              header: headerLabel,
              prompt: q.question,
              options: opts,
              selectedIndex: draft.selectedIndex,
              multiple: q.multiple,
              isEditingCustom: draft.isEditingCustom,
              customText: draft.customText,
              customCursor: draft.customCursor,
              footerHint: draft.isEditingCustom
                ? q.options.length === 0
                  ? "enter 确认  esc 取消"
                  : "enter 确认  esc 返回"
                : q.multiple
                  ? `${backHint}${nextHint}↑↓ 选择  space 勾选  enter ${actionLabel}  esc 取消`
                  : `${backHint}${nextHint}↑↓ 选择  enter ${actionLabel}  esc 取消`
            });
          };

          const advanceWith = (answerList: string[], skipValidation = false): void => {
            const draft = drafts[qIdx]!;
            draft.answer = answerList;
            draft.isEditingCustom = false;
            if (skipValidation) {
              finish(drafts.map((d) => d.answer ?? []));
              return;
            }
            if (answerList.length === 0) {
              syncDock();
              return;
            }
            if (qIdx + 1 < questions.length) {
              qIdx += 1;
              syncDock();
              return;
            }
            if (drafts.every((d) => d.answer && d.answer.length > 0)) {
              finish(drafts.map((d) => d.answer!));
              return;
            }
            const nextUnanswered = drafts.findIndex((d) => !d.answer || d.answer.length === 0);
            if (nextUnanswered !== -1) {
              qIdx = nextUnanswered;
              syncDock();
            }
          };

          const activateOption = (idx: number): void => {
            const q = questions[qIdx]!;
            const draft = drafts[qIdx]!;
            const opts = buildOptions();
            const opt = opts[idx];
            if (!opt) {
              return;
            }
            if (opt.isCustom) {
              if (!draft.isEditingCustom) {
                draft.isEditingCustom = true;
                draft.customCursor = draft.customText.length;
                syncDock();
                return;
              }
              const trimmedCustom = draft.customText.trim();
              if (q.multiple) {
                const merged = collectMultipleAnswers(q, draft);
                if (merged.length > 0) {
                  advanceWith(merged);
                }
                return;
              }
              if (trimmedCustom !== "") {
                advanceWith([trimmedCustom]);
              }
              return;
            }
            if (q.multiple) {
              const merged = collectMultipleAnswers(q, draft);
              if (opt.skipValidation || merged.length > 0) {
                advanceWith(merged, opt.skipValidation);
              }
              return;
            }
            advanceWith([opt.label], opt.skipValidation);
          };

          activePromptDock = {
            handleClick(index: number) {
              const draft = drafts[qIdx]!;
              const opts = buildOptions();
              if (index >= 0 && index < opts.length) {
                draft.selectedIndex = index;
                activateOption(index);
              }
            },
            dismiss() {
              finish(null);
            },
            handleKey(str, key) {
              const q = questions[qIdx]!;
              const draft = drafts[qIdx]!;
              const opts = buildOptions();

              if (draft.isEditingCustom) {
                if (key.name === "escape") {
                  if (q.options.length === 0) {
                    finish(null);
                  } else {
                    draft.isEditingCustom = false;
                    syncDock();
                  }
                  return;
                }
                if (key.name === "return" || key.name === "enter") {
                  activateOption(draft.selectedIndex);
                  return;
                }
                if (key.name === "left") {
                  draft.customCursor = Math.max(0, draft.customCursor - 1);
                  syncDock();
                  return;
                }
                if (key.name === "right") {
                  draft.customCursor = Math.min(draft.customText.length, draft.customCursor + 1);
                  syncDock();
                  return;
                }
                if (key.name === "home") {
                  draft.customCursor = 0;
                  syncDock();
                  return;
                }
                if (key.name === "end") {
                  draft.customCursor = draft.customText.length;
                  syncDock();
                  return;
                }
                if (key.ctrl && key.name === "u") {
                  draft.customText = "";
                  draft.customCursor = 0;
                  syncDraftAnswer(qIdx);
                  syncDock();
                  return;
                }
                if (key.name === "backspace") {
                  if (draft.customCursor > 0) {
                    const before = [...draft.customText.slice(0, draft.customCursor)];
                    before.pop();
                    const nextBefore = before.join("");
                    draft.customText = nextBefore + draft.customText.slice(draft.customCursor);
                    draft.customCursor = nextBefore.length;
                    syncDraftAnswer(qIdx);
                    syncDock();
                  }
                  return;
                }
                if (key.name === "delete") {
                  if (draft.customCursor < draft.customText.length) {
                    const after = [...draft.customText.slice(draft.customCursor)];
                    after.shift();
                    draft.customText = draft.customText.slice(0, draft.customCursor) + after.join("");
                    syncDraftAnswer(qIdx);
                    syncDock();
                  }
                  return;
                }
                if (str && !key.ctrl) {
                  const clean = str.replace(/[\x00-\x1f\x7f]/g, "");
                  if (clean.length > 0) {
                    draft.customText =
                      draft.customText.slice(0, draft.customCursor) +
                      clean +
                      draft.customText.slice(draft.customCursor);
                    draft.customCursor += clean.length;
                    syncDraftAnswer(qIdx);
                    syncDock();
                  }
                }
                return;
              }

              if (key.name === "left" || (key.name === "tab" && key.shift)) {
                if (qIdx > 0) {
                  syncDraftAnswer(qIdx);
                  qIdx -= 1;
                  syncDock();
                }
                return;
              }
              if (key.name === "right" || key.name === "tab") {
                if (qIdx + 1 < questions.length && isDraftAnswered(qIdx)) {
                  syncDraftAnswer(qIdx);
                  qIdx += 1;
                  syncDock();
                }
                return;
              }

              if (key.name === "up") {
                draft.selectedIndex = (draft.selectedIndex - 1 + opts.length) % opts.length;
                syncDock();
                return;
              }
              if (key.name === "down") {
                draft.selectedIndex = (draft.selectedIndex + 1) % opts.length;
                syncDock();
                return;
              }
              if (key.name === "space" && q.multiple && !opts[draft.selectedIndex]?.isCustom) {
                if (draft.checkedIndices.has(draft.selectedIndex)) {
                  draft.checkedIndices.delete(draft.selectedIndex);
                } else {
                  draft.checkedIndices.add(draft.selectedIndex);
                }
                syncDraftAnswer(qIdx);
                syncDock();
                return;
              }
              if (key.name === "return" || key.name === "enter") {
                activateOption(draft.selectedIndex);
                return;
              }
              if (key.name === "escape") {
                finish(null);
                return;
              }
              if (str && /^[1-9]$/.test(str)) {
                const numIdx = Number(str) - 1;
                if (numIdx >= 0 && numIdx < opts.length) {
                  draft.selectedIndex = numIdx;
                  if (q.multiple && !opts[numIdx]?.isCustom) {
                    if (draft.checkedIndices.has(numIdx)) {
                      draft.checkedIndices.delete(numIdx);
                    } else {
                      draft.checkedIndices.add(numIdx);
                    }
                    syncDraftAnswer(qIdx);
                    syncDock();
                  } else {
                    activateOption(numIdx);
                  }
                }
              }
            }
          };

          syncDock();
        });
        if (!ev.claim) {
          return pending;
        }
        void pending.catch(() => ev.respond(null));
      });

      let permPopupOpen = false;
      let permPopupSelectedIdx = 0;

      const closePermPopup = (): void => {
        if (!permPopupOpen) {
          return;
        }
        permPopupOpen = false;
        renderer.setPermissionPopupState(false);
      };

      const togglePermissionPopover = (): void => {
        if (!permissionService) {
          renderer.renderWarning("当前配置未启用 PermissionService。");
          return;
        }
        if (permPopupOpen) {
          closePermPopup();
          return;
        }
        const current = permissionService.getPermissionMode();
        const foundIdx = PERMISSION_MENU_OPTIONS.findIndex((o) => o.mode === current);
        permPopupSelectedIdx = foundIdx >= 0 ? foundIdx : 0;
        permPopupOpen = true;
        renderer.setPermissionPopupState(true, permPopupSelectedIdx);
      };

      ctx.on<{ messages?: readonly import("../../contracts/model.ts").ChatMessage[] }>(
        "session:restored",
        (ev) => {
          const history = ev.messages ? [...ev.messages] : session.getHistory();
          renderer.loadSessionMessages(history);
        }
      );

      viewedSessionId = activeSid();
      ctx.on<{ sessionId: string; created?: boolean }>("session:switched", (ev) => {
        viewedSessionId = ev.sessionId;
        sessionAlwaysAllowed.clear();
        closePermPopup();
        const history = session.getHistory();
        const hasVisibleHistory = history.some(
          (m) => m.role === "user" || (m.role === "assistant" && (m.content.trim() !== "" || (m.toolCalls?.length ?? 0) > 0))
        );
        if (!hasVisibleHistory) {
          rawInput?.setText("");
          renderer.clearScreen();
          renderer.renderBanner({
            modelName: model.name,
            thinkingLevel: model.thinkingLevel,
            cwd,
            toolNames: getVisibleTools(tools).map((t) => t.name),
            sessionCount: 0,
            mode: modeService?.getMode(),
            permissionMode: permissionService?.getPermissionMode()
          });
          if (!tuiOut.isTTY) {
            renderer.renderInfo(
              ev.created
                ? `已新建并切换到会话 '${ev.sessionId}'，可直接开始对话。`
                : `已切换到空会话 '${ev.sessionId}'，可直接开始对话。`
            );
          }
          if (!activeTurns.has(ev.sessionId)) {
            renderer.settleTurn();
          }
          return;
        }
        const restoredTokens = sessionTokenTotals.get(ev.sessionId) ?? 0;
        renderer.loadSessionMessages(history, ev.sessionId, restoredTokens);
        if (activeTurns.has(ev.sessionId)) {
          renderer.beginTurn();
        } else {
          renderer.settleTurn();
        }
      });

      // 删除活跃会话前：若模型正在输出，强制打断并等待收敛（带短暂超时防工具自调用死锁）
      ctx.on("session:active-delete:before", async () => {
        const active = getViewedTurn();
        if (active) {
          suppressTurnEndUi = true;
          if (!active.controller.signal.aborted) {
            active.controller.abort();
          }
          if (active.promise) {
            await Promise.race([
              active.promise.catch(() => {}),
              new Promise<void>((resolveWait) => setTimeout(resolveWait, 250))
            ]);
          }
        }
      });

      // 活跃会话被删除后：清空所有运行时状态，重新渲染欢迎页
      ctx.on<{ oldSessionId: string; newSessionId: string }>("session:active-deleted", (ev) => {
        // 清空会话级缓存与输入框草稿
        rawInput?.setText("");
        sessionAlwaysAllowed.clear();
        sessionTokenTotals.delete(ev.oldSessionId);
        pendingMode = undefined;
        closePermPopup();
        // 渲染器恢复到初始欢迎状态（TTY 下保持 entries 为空以展示居中欢迎页）
        renderer.clearScreen();
        renderer.renderBanner({
          modelName: model.name,
          thinkingLevel: model.thinkingLevel,
          cwd,
          toolNames: getVisibleTools(tools).map((t) => t.name),
          sessionCount: 0,
          mode: modeService?.getMode(),
          permissionMode: permissionService?.getPermissionMode()
        });
        if (!tuiOut.isTTY) {
          renderer.renderInfo(
            `已删除活跃会话 '${ev.oldSessionId}'，已自动切换到全新会话 '${ev.newSessionId}'。`
          );
        }
      });

      const cleanup = (): void => {
        running = false;
        for (const entry of activeTurns.values()) {
          entry.controller.abort();
        }
        activeAutocomplete?.dispose();
        activeAutocomplete = undefined;
        if (resizeHandler) {
          defaultOutput.off("resize", resizeHandler);
          resizeHandler = undefined;
        }
        rawInput?.stop();
        rawInput = undefined;
        rl?.close();
        rl = undefined;
        renderer.dispose();
      };

      ctx.on<{ sessionId?: string; step: number }>("agent:step:start", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.startThinking(ev.step);
      });

      ctx.on<{ sessionId?: string; delta: string; step: number }>("agent:reasoning:delta", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.onReasoningDelta(ev.delta, ev.step);
      });

      ctx.on<{
        sessionId?: string;
        step: number;
        phase?: "commentary" | "final_answer";
        usage?: ModelUsage;
      }>("agent:step:end", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.onStepEnd(ev.usage, ev.phase);
      });

      ctx.on<{ sessionId?: string; delta: string; step: number }>("agent:text:delta", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.onTextDelta(ev.delta);
      });

      ctx.on<{
        sessionId?: string;
        callId: string;
        name: string;
        rawArguments?: string;
        display?: { title?: string; subtitle?: string };
      }>("agent:tool:start", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.onToolStart(ev.callId, ev.name, ev.rawArguments, ev.display);
      });

      ctx.on<{
        sessionId?: string;
        callId: string;
        name: string;
        stage?: string;
        message: string;
        percent?: number;
      }>("agent:tool:progress", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.onToolProgress(ev.callId, ev.stage, ev.message, ev.percent);
      });

      ctx.on<{
        sessionId?: string;
        callId: string;
        name: string;
        ok: boolean;
        outputPreview?: string;
        fullOutput?: string;
        errorSummary?: string;
        display?: { summary?: string };
      }>("agent:tool:end", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.onToolEnd(
          ev.callId,
          ev.name,
          ev.ok,
          ev.outputPreview,
          ev.fullOutput,
          ev.errorSummary,
          ev.display
        );
      });

      ctx.on<{ sessionId?: string; content: string }>("agent:question:answered", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.appendUserMessage(ev.content);
      });

      ctx.on<{ sessionId?: string; content: string }>("agent:turn:steered", (ev) => {
        if (suppressTurnEndUi || (ev.sessionId && ev.sessionId !== viewedSessionId)) {
          return;
        }
        renderer.appendUserMessage(ev.content);
      });

      ctx.on<{
        sessionId?: string;
        status: "completed" | "budget_exhausted" | "partial" | "blocked" | "cancelled" | "error";
        steps: number;
        toolCallsExecuted: number;
        usage?: ModelUsage;
        endReason?: string;
      }>("agent:turn:end", (ev) => {
        if (ev.sessionId && ev.sessionId !== viewedSessionId) {
          renderer.showStatusToast(`后台会话 '${ev.sessionId}' 已结束`);
          return;
        }
        if (suppressTurnEndUi) {
          return;
        }
        renderer.onTurnEnd({
          ...ev,
          mode: modeService?.getMode()
        });
        const sid = session.getSessionId?.() ?? "default";
        sessionTokenTotals.set(sid, renderer.getLastTokens());
      });

      ctx.onDispose(() => {
        cleanup();
      });

      const executeUserInput = async (rawLine: string): Promise<"continue" | "exit"> => {
        const trimmed = rawLine.trim();
        if (trimmed === "" && stagedAttachmentViews.length === 0) {
          return "continue";
        }

        let turnPrompt = trimmed;
        if (trimmed.startsWith("/")) {
          let customPrompt: string | undefined;
          const outcome = await handleSlashCommandAsync(
            trimmed,
            {
              renderer,
              model,
              tools,
              session,
              commands,
              dialog: tuiOut.isTTY ? dialogService : undefined,
              taskPlan: taskPlanService,
              attachments: attachmentQueue,
              mode: modeService?.getMode(),
              cwd,
              workspaceStateDir,
            },
            {
              onClear: () => {
                const sid = activeSid();
                sessionAlwaysAllowed.clear();
                sessionTokenTotals.delete(sid);
                void ctx.emit("session:cleared", {}).catch(() => {});
              },
              onPrompt: (prompt) => {
                customPrompt = prompt;
              }
            }
          );
          if (outcome === "exit") {
            return "exit";
          }
          if (!customPrompt) {
            return "continue";
          }
          turnPrompt = customPrompt;
        }

        const outgoingViews = stagedAttachmentViews.splice(0, stagedAttachmentViews.length);
        if (outgoingViews.length > 0) {
          syncAttachmentsToRenderer();
        }
        const outgoingAttachments = outgoingViews.map((v) => v.part);
        if (turnPrompt === "" && outgoingAttachments.length > 0) {
          turnPrompt = "请分析附带的图片内容。";
        }
        const imageBadges = outgoingViews.map((v) => {
          const icon = v.isImage ? "🖼" : "📎";
          const dim = v.width && v.height ? ` ${v.width}×${v.height}` : "";
          const sz = formatBytesShort(v.sizeBytes);
          return `${icon} ${v.label}${dim}${sz ? ` · ${sz}` : ""}`;
        });
        const displayUserLine =
          outgoingAttachments.length > 0 && imageBadges.length === 0
            ? `${trimmed} ${formatAttachmentSummary(outgoingAttachments)}`
            : trimmed || "(已发送图片)";
        renderer.appendUserMessage(
          displayUserLine,
          imageBadges.length > 0 ? { imageBadges } : undefined
        );

        const turnSessionId = activeSid();
        const turnController = new AbortController();
        const turnEntry: { controller: AbortController; promise?: Promise<void> } = { controller: turnController };
        activeTurns.set(turnSessionId, turnEntry);
        suppressTurnEndUi = false;
        const onStop = (): void => turnController.abort();
        ctx.signal.addEventListener("abort", onStop, { once: true });

        renderer.beginTurn();
        const runPromise = (async () => {
          try {
            await runner.runTurn(
              turnPrompt,
              turnController.signal,
              {
                sessionId: turnSessionId,
                ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {})
              }
            );
          } catch (err: unknown) {
            if (!suppressTurnEndUi && turnSessionId === viewedSessionId) {
              const msg = err instanceof Error ? err.message : String(err);
              if (turnController.signal.aborted) {
                renderer.renderWarning("已取消当前生成。");
              } else {
                renderer.renderError(msg);
              }
            }
          } finally {
            // 异常/取消未触发 agent:turn:end 时兜底收口忙碌动画与耗时统计
            if (!suppressTurnEndUi && turnSessionId === viewedSessionId) {
              renderer.settleTurn();
            }
            if (activeTurns.get(turnSessionId) === turnEntry) {
              activeTurns.delete(turnSessionId);
            }
            suppressTurnEndUi = false;
            ctx.signal.removeEventListener("abort", onStop);
            if (pendingMode !== undefined && modeService) {
              const target = pendingMode;
              pendingMode = undefined;
              if (target !== modeService.getMode()) {
                modeService.setMode(target);
              }
            }
          }
        })();
        turnEntry.promise = runPromise;
        await runPromise;
        return "continue";
      };

      this.start = () => {
        running = true;

        // 真实 TTY 模式：进入独立 Alternate Screen Buffer + Raw Mode
        if (useAltScreen) {
          renderer.enterAltScreen();
          const initialHistory = session.getHistory();
          const initialNonSystem = initialHistory.filter((m) => m.role !== "system");
          const initialSessionId = session.getSessionId?.() ?? "default";
          renderer.renderBanner({
            modelName: model.name,
            thinkingLevel: model.thinkingLevel,
            cwd,
            toolNames: getVisibleTools(tools).map((t) => t.name),
            sessionCount: initialHistory.length,
            mode: modeService?.getMode(),
            permissionMode: permissionService?.getPermissionMode()
          });
          if (initialNonSystem.length > 0) {
            renderer.loadSessionMessages(
              initialHistory,
              initialSessionId,
              sessionTokenTotals.get(initialSessionId) ?? 0
            );
            renderer.renderInfo(
              `已恢复历史会话 '${initialSessionId}'（${initialNonSystem.length} 条记录），如需全新空白会话请输入 /new。`
            );
          }

          resizeHandler = (): void => {
            renderer.renderViewport();
          };
          defaultOutput.on("resize", resizeHandler);

          const shutdownGracefully = async (): Promise<void> => {
            cleanup();
            if (options.onExit) {
              await options.onExit();
            }
          };

          const autocomplete = new TuiAutocompleteController({
            commands,
            listWorkspaceFiles: (query) => listSafeWorkspaceFiles(cwd, query, 12),
            onRender: (items, selectedIdx) => {
              renderer.setPopupState([...items], selectedIdx);
            }
          });
          activeAutocomplete = autocomplete;

          const closePopup = (): void => {
            autocomplete.close();
          };

          const syncPopup = (text: string, cursor: number): void => {
            autocomplete.sync(text, cursor);
          };

          const submitLine = (line: string): void => {
            void (async () => {
              const next = await executeUserInput(line);
              if (next === "exit" || !running || ctx.signal.aborted) {
                await shutdownGracefully();
              }
            })();
          };

          const applyPopupSelection = (mode: "tab" | "enter"): boolean => {
            const outcome = autocomplete.confirm(mode);
            if (outcome.type === "replace") {
              rawInput?.setText(outcome.text, outcome.cursor);
              return true;
            }
            if (outcome.type === "submit") {
              rawInput?.setText("");
              submitLine(outcome.line);
              return true;
            }
            return false;
          };

          let mouseDrag:
            | { kind: "input"; anchor: number }
            | { kind: "transcript"; anchor: { line: number; col: number }; moved: boolean; pressEvent: SgrMouseEvent }
            | undefined;

          const copySelectedText = (text: string): void => {
            if (!text) return;
            copyTextToClipboard(text, tuiOut);
            renderer.showStatusToast(`✓ 已复制 ${[...text].length} 个字符`);
          };

          rawInput = new RawTuiInput(tuiIn, {
            isBusy: () => isViewedRunning(),
            onChange: (text, cursor, selection) => {
              renderer.clearTranscriptSelection();
              renderer.setInputState(text, cursor, rawInput?.isMultiline, selection);
              if (rawInput?.isMultiline || text.includes("\n")) closePopup();
              else syncPopup(text, cursor);
            },
            onCopySelection: (text) => {
              copySelectedText(text);
            },
            onCopyTranscriptSelection: () => {
              if (!renderer.hasTranscriptSelection()) {
                return false;
              }
              const text = renderer.getSelectedTranscriptText();
              if (text.length > 0) {
                copySelectedText(text);
              }
              renderer.clearTranscriptSelection();
              return true;
            },
            onClearTranscriptSelection: () => renderer.clearTranscriptSelection(),
            onScroll: (deltaLines) => {
              renderer.scrollBy(deltaLines);
            },
            onClear: () => {
              closePopup();
              renderer.clearScreen();
            },
            onInterrupt: () => {
              const current = getViewedTurn();
              if (current && !current.controller.signal.aborted) {
                current.controller.abort();
                return;
              }
              autocomplete.dispose();
              void shutdownGracefully();
            },
            onSubmit: (line) => {
              closePopup();
              submitLine(line);
            },
            onSteer: (line) => {
              const trimmed = line.trim();
              if (!trimmed) {
                return;
              }
              const firstCmd = trimmed.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
              if (firstCmd === "/new" || firstCmd === "/sessions") {
                submitLine(trimmed);
                return;
              }
              const queued = runner.steer?.(trimmed, { sessionId: viewedSessionId });
              if (queued) {
                renderer.appendUserMessage(`[已排队纠偏] ${trimmed}`);
              }
            },
            isPopupOpen: () => autocomplete.isOpen(),
            onPopupNavigate: (delta) => {
              autocomplete.navigate(delta);
            },
            onPopupConfirm: (mode) => applyPopupSelection(mode),
            onPopupDismiss: () => {
              autocomplete.dismiss();
            },
            onModeToggle: () => {
              if (!modeService) {
                return;
              }
              if (isViewedRunning()) {
                const currentVisual = pendingMode ?? modeService.getMode();
                const nextVisual: RuntimeMode = currentVisual === "plan" ? "build" : "plan";
                pendingMode = nextVisual === modeService.getMode() ? undefined : nextVisual;
                renderer.setMode(nextVisual);
                return;
              }
              pendingMode = undefined;
              modeService.toggleMode();
            },
            onToggleToolOutputs: () => {
              renderer.toggleToolOutputs();
            },
            onToggleToolGroups: () => {
              renderer.toggleToolGroups();
            },
            onToggleSidebar: () => {
              renderer.toggleSidebar();
            },
            onOpenDiffViewer: () => {
              if (!tuiOut.isTTY) {
                return;
              }
              closePopup();
              closePermPopup();
              const selected = renderer.getSelectedFileChange();
              const changes = taskPlanService?.getFileChanges() ?? [];
              if (changes.length <= 1 && selected) {
                openFileDiffDetailModal(dialogService, selected, false);
              } else {
                openFileDiffListModal(dialogService, changes);
              }
            },
            onOpenShortcuts: () => {
              if (tuiOut.isTTY) {
                openShortcutsModal(dialogService, false, renderer.productName);
              }
            },
            onOpenPermissionPicker: () => {
              if (tuiOut.isTTY) {
                closePopup();
                togglePermissionPopover();
              }
            },
            onCyclePermission: () => {
              permissionService?.cyclePermissionMode();
            },
            isPermPopupOpen: () => permPopupOpen,
            onPermPopupKey: (_str, key) => {
              const total = PERMISSION_MENU_OPTIONS.length;
              if (key.name === "escape" || (key.ctrl && key.name === "p")) {
                closePermPopup();
                return;
              }
              if (key.name === "up") {
                permPopupSelectedIdx = (permPopupSelectedIdx - 1 + total) % total;
                renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                return;
              }
              if (key.name === "down") {
                permPopupSelectedIdx = (permPopupSelectedIdx + 1) % total;
                renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                return;
              }
              if (key.shift && key.name === "tab") {
                const next = permissionService?.cyclePermissionMode();
                if (next) {
                  const idx = PERMISSION_MENU_OPTIONS.findIndex((o) => o.mode === next);
                  permPopupSelectedIdx = idx >= 0 ? idx : 0;
                  renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                }
                return;
              }
              if (key.name === "return" || key.name === "enter" || key.name === "space") {
                const opt = PERMISSION_MENU_OPTIONS[permPopupSelectedIdx];
                if (opt && permissionService) {
                  permissionService.setPermissionMode(opt.mode);
                }
                closePermPopup();
              }
            },
            onPasteShortcut: () => {
              if (isViewedRunning()) {
                return;
              }
              void (async () => {
                try {
                  const relPath = join(
                    workspaceStateDir ?? ".lincode",
                    "tmp",
                    `clip-${Date.now()}.png`
                  ).replace(/\\/g, "/");
                  const absPath = await resolveSafeWritePath(cwd, relPath);
                  await mkdir(dirname(absPath), { recursive: true });
                  const captured = await captureClipboardImage(absPath);
                  if (captured.captured && captured.absPath) {
                    await stageImageFromAbsPath(captured.absPath, captured.mimeType ?? "image/png");
                    return;
                  }
                  const clipText = await readClipboardText();
                  if (clipText) {
                    const imgUrl = extractPastedImageUrl(clipText);
                    if (imgUrl) {
                      const ok = await stageImageFromUrl(imgUrl);
                      if (ok) return;
                    }
                    const resolved = await resolvePastedImageFile(clipText, cwd);
                    if (resolved) {
                      await stageImageFromAbsPath(
                        resolved.absPath,
                        resolved.mimeType,
                        basename(resolved.absPath)
                      );
                      return;
                    }
                    rawInput?.insertText(clipText);
                    return;
                  }
                  renderer.showStatusToast("剪贴板为空（无图片或文本）");
                } catch (err: unknown) {
                  renderer.showStatusToast(
                    `⚠ 粘贴失败: ${err instanceof Error ? err.message : String(err)}`
                  );
                }
              })();
            },
            onPasteText: (text: string): boolean => {
              const imgUrl = extractPastedImageUrl(text);
              if (imgUrl) {
                void (async () => {
                  const ok = await stageImageFromUrl(imgUrl);
                  if (!ok) {
                    rawInput?.insertText(text);
                  }
                })();
                return true;
              }
              if (!extractPastedImagePath(text)) {
                return false;
              }
              void (async () => {
                const resolved = await resolvePastedImageFile(text, cwd);
                if (resolved) {
                  await stageImageFromAbsPath(
                    resolved.absPath,
                    resolved.mimeType,
                    basename(resolved.absPath)
                  );
                } else {
                  rawInput?.insertText(text);
                }
              })();
              return true;
            },
            onBackspaceEmpty: () => {
              if (stagedAttachmentViews.length > 0) {
                return removeAttachmentAt(stagedAttachmentViews.length - 1);
              }
              return false;
            },
            isModalOpen: () => dialogService.isModalOpen(),
            onModalKey: (str, key) => {
              syncDialogViewport();
              dialogService.handleKey?.(str ?? "", key);
            },
            onModalPaste: (text) => {
              syncDialogViewport();
              dialogService.handlePaste?.(text);
            },
            isPromptDockOpen: () => Boolean(activePromptDock),
            onPromptDockKey: (str, key) => {
              activePromptDock?.handleKey(str, key);
            },
            onMouse: (ev: SgrMouseEvent) => {
              const hit = renderer.hitTest(ev.x, ev.y);
              if (dialogService.isModalOpen()) {
                syncDialogViewport();
                if (ev.kind === "wheel") {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  dialogService.handleScroll?.(delta);
                  return;
                }
                if (ev.kind === "press" && ev.button === "left") {
                  if (hit.target === "modal_back") {
                    dialogService.popModal?.();
                  } else if (hit.target === "modal_close" || hit.target === "outside") {
                    dialogService.closeModal();
                  } else if (hit.target === "modal_item") {
                    dialogService.handleSelectItem?.(hit.index, hit.item);
                  } else if (hit.target === "modal_action") {
                    dialogService.handleAction?.(hit.key);
                  }
                }
                return;
              }
              if (ev.kind === "wheel") {
                if (permPopupOpen && (hit.target === "perm_item" || hit.target === "perm_box")) {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  const total = PERMISSION_MENU_OPTIONS.length;
                  permPopupSelectedIdx = (permPopupSelectedIdx + delta + total) % total;
                  renderer.setPermissionPopupState(true, permPopupSelectedIdx);
                  return;
                }
                if (
                  autocomplete.isOpen() &&
                  (hit.target === "popup_item" || hit.target === "popup_box")
                ) {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  autocomplete.navigate(delta);
                } else {
                  renderer.scrollBy(ev.button === "wheelUp" ? 3 : -3);
                }
                return;
              }

              if (ev.kind === "press" && ev.button === "left" && activePromptDock) {
                if (hit.target === "prompt_dock_item") {
                  activePromptDock.handleClick(hit.index);
                }
                return;
              }

              const dispatchMainLeftPress = (pressEv: SgrMouseEvent): void => {
                handleTuiLeftPress(pressEv, {
                  renderer,
                  isTurnActive: () => isViewedRunning(),
                  isPermPopupOpen: () => permPopupOpen,
                  closePermPopup,
                  closePopup,
                  togglePermissionPopover,
                  setPermissionMode: (mode) => permissionService?.setPermissionMode(mode),
                  applyPopupSelection: (index) => {
                    autocomplete.setSelectedIndex(index);
                    applyPopupSelection("enter");
                  },
                  clickSidebarFile: (index) => {
                    if (index !== renderer.getSelectedFileIndex()) {
                      renderer.selectSidebarFile(index);
                    } else {
                      const selected = renderer.getSelectedFileChange();
                      if (selected) {
                        openFileDiffDetailModal(dialogService, selected, false);
                      }
                    }
                  },
                  openSelectedFileDiff: () => {
                    const selected = renderer.getSelectedFileChange();
                    if (selected) {
                      openFileDiffDetailModal(dialogService, selected, false);
                    }
                  },
                  cycleThinking: () => {
                    const supported = modelSwitcher?.getSupportedThinkingLevels?.() ?? [];
                    if (supported.length > 0 && modelSwitcher?.setThinkingLevel) {
                      const cycle: Array<typeof model.thinkingLevel> = [undefined, ...supported];
                      const idx = cycle.indexOf(model.thinkingLevel);
                      const next = cycle[(idx + 1) % cycle.length];
                      try {
                        modelSwitcher.setThinkingLevel(next);
                      } catch {
                        // 忽略不可切换模型的点击
                      }
                    }
                  },
                  setInputCursor: (cursorIndex) => rawInput?.setCursor(cursorIndex),
                  isAutocompleteOpen: () => autocomplete.isOpen(),
                  dismissAutocomplete: () => autocomplete.dismiss()
                });
              };

              // 处理拖拽选区（输入框选区复制/删除 & 会话区任意文本选区复制）
              if (ev.kind === "drag" && ev.button === "left") {
                if (mouseDrag?.kind === "input" && !isViewedRunning()) {
                  const nextCursor = renderer.hitTestInputCursor(ev.x, ev.y);
                  if (nextCursor !== undefined) {
                    rawInput?.setSelection(mouseDrag.anchor, nextCursor);
                  }
                } else if (mouseDrag?.kind === "transcript") {
                  const pt = renderer.hitTestTranscriptPoint(ev.x, ev.y);
                  if (pt && (pt.line !== mouseDrag.anchor.line || pt.col !== mouseDrag.anchor.col)) {
                    mouseDrag.moved = true;
                    renderer.setTranscriptSelection(mouseDrag.anchor, pt);
                  }
                }
                return;
              }

              if (ev.kind === "release" && ev.button === "left") {
                const activeDrag = mouseDrag;
                mouseDrag = undefined;
                if (activeDrag?.kind === "transcript") {
                  if (activeDrag.moved) {
                    const text = renderer.getSelectedTranscriptText();
                    if (text.length > 0) {
                      copySelectedText(text);
                    }
                    return;
                  }
                  dispatchMainLeftPress(activeDrag.pressEvent);
                }
                return;
              }

              if (ev.kind === "press" && ev.button === "left") {
                mouseDrag = undefined;
                if (hit.target === "input_attachment_remove") {
                  removeAttachmentAt(hit.index);
                  return;
                }
                if (hit.target === "input_attachment_preview") {
                  openStagedAttachment(hit.index);
                  return;
                }
                if (
                  hit.target === "input" &&
                  !permPopupOpen &&
                  !isViewedRunning()
                ) {
                  renderer.clearTranscriptSelection();
                  rawInput?.setCursor(hit.cursorIndex);
                  mouseDrag = { kind: "input", anchor: hit.cursorIndex };
                  return;
                }
                const transcriptPt =
                  !permPopupOpen &&
                  hit.target !== "input_permission" &&
                  hit.target !== "input_thinking" &&
                  hit.target !== "popup_item" &&
                  hit.target !== "popup_box" &&
                  hit.target !== "sidebar_file" &&
                  hit.target !== "sidebar_diff" &&
                  hit.target !== "sidebar_box" &&
                  hit.target !== "jump_latest"
                    ? renderer.hitTestTranscriptPoint(ev.x, ev.y)
                    : undefined;
                if (transcriptPt) {
                  rawInput?.clearSelection();
                  renderer.clearTranscriptSelection();
                  mouseDrag = { kind: "transcript", anchor: transcriptPt, moved: false, pressEvent: ev };
                  return;
                }
                renderer.clearTranscriptSelection();
              }

              dispatchMainLeftPress(ev);
            }
          });
          rawInput.start();
          return;
        }

        // 非 TTY 降级模式：使用 readline 线性输出（仅当自定义 output 实现 WritableStream 时透传）
        const isWritable = (out: unknown): out is NodeJS.WritableStream =>
          typeof out === "object" &&
          out !== null &&
          typeof (out as { write?: unknown }).write === "function" &&
          typeof (out as { end?: unknown }).end === "function" &&
          typeof (out as { on?: unknown }).on === "function";
        rl = createInterface({
          input: tuiIn,
          output: isWritable(tuiOut) ? tuiOut : defaultOutput,
          terminal: false
        });

        rl.on("SIGINT", () => {
          const current = getViewedTurn();
          if (current && !current.controller.signal.aborted) {
            current.controller.abort();
            return;
          }
          running = false;
          renderer.renderInfo(`正在退出 ${config.productName ?? "LinCode"}...`);
          rl?.close();
        });

        renderer.renderBanner({
          modelName: model.name,
          thinkingLevel: model.thinkingLevel,
          cwd,
          toolNames: getVisibleTools(tools).map((t) => t.name),
          sessionCount: session.getHistory().length,
          mode: modeService?.getMode(),
          permissionMode: permissionService?.getPermissionMode()
        });

        void (async () => {
          try {
            // 使用异步迭代完整消费管道/非 TTY 多行缓冲输入，避免 EOF 提前关闭导致后续命令丢失
            const promptLine = (): void => {
              renderer.renderPromptHeader();
              tuiOut.write(renderer.getPromptPrefix());
            };
            promptLine();
            for await (const line of rl) {
              if (!running || ctx.signal.aborted) {
                break;
              }
              const next = await executeUserInput(line);
              if (next === "exit" || !running || ctx.signal.aborted) {
                break;
              }
              promptLine();
            }
          } catch {
            // readline 被关闭或信号中断时正常退出循环
          } finally {
            cleanup();
            if (options.onExit) {
              await options.onExit();
            }
          }
        })();
      };
    },

    stop() {
      running = false;
      for (const entry of activeTurns.values()) {
        entry.controller.abort();
      }
      rawInput?.stop();
      rl?.close();
    }
  });
}
