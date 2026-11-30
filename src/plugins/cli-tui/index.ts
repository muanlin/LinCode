/**
 * LinCode Official Plugin (cli-tui)
 *
 * 官方第一个可交互命令行窗口插件：
 * - TTY 下自动进入 Alternate Screen Buffer，接管独立全屏视口与 Raw Mode 键盘输入
 * - 顶部状态栏 + 中部可滚动对话/工具卡片区 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell 终端现场与光标状态
 */

import { createInterface, type Interface } from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import type { ModelUsage } from "../../contracts/model.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  DialogServiceKey,
  ModeServiceKey,
  ModelProviderKey,
  PermissionServiceKey,
  SessionServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type DialogOption,
  type DialogService,
  type ModalSpec,
  type PermissionPolicyMode,
  type RuntimeMode
} from "../../contracts/services.ts";
import {
  getVisibleTools,
  handleSlashCommandAsync,
  listAllSlashCommands,
  openFileDiffDetailModal,
  openFileDiffListModal,
  openShortcutsModal,
  type SlashCommandItem
} from "./commands.ts";
import { RawTuiInput, type SgrMouseEvent } from "./input.ts";
import {
  PERMISSION_MENU_OPTIONS,
  TuiRenderer,
  type TuiOutput
} from "./renderer.ts";
import { TrajectoryRecorder } from "./trajectory.ts";
import type { ApprovalUiEvent } from "../approval-tui.ts";

export interface CliTuiPluginOptions {
  onExit?: (() => Promise<void>) | undefined;
  output?: TuiOutput | undefined;
  useColor?: boolean | undefined;
}

export function createCliTuiPlugin(options: CliTuiPluginOptions = {}): PluginDefinition {
  let rl: Interface | undefined;
  let rawInput: RawTuiInput | undefined;
  let resizeHandler: (() => void) | undefined;
  let running = false;
  let activeTurnController: AbortController | undefined;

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

  return {
    id: "cli-tui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [DialogServiceKey],
      requires: [AgentRunnerKey, ModelProviderKey, ToolRegistryKey, SessionServiceKey],
      optionalRequires: [
        CommandRegistryKey,
        ModeServiceKey,
        PermissionServiceKey,
        TaskPlanServiceKey
      ],

    activate(ctx) {
      const runner = ctx.get(AgentRunnerKey);
      const model = ctx.get(ModelProviderKey);
      const tools = ctx.get(ToolRegistryKey);
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const modeService = ctx.getOptional(ModeServiceKey);
      const permissionService = ctx.getOptional(PermissionServiceKey);
      const taskPlanService = ctx.getOptional(TaskPlanServiceKey);
      const renderer = new TuiRenderer(tuiOut, options.useColor);
      let pendingMode: RuntimeMode | undefined;
      let activeTurnPromise: Promise<void> | undefined;
      let suppressTurnEndUi = false;
      const sessionAlwaysAllowed = new Set<string>();
      const sessionTokenTotals = new Map<string, number>();
      const trajectory = new TrajectoryRecorder();

      const activeSid = (): string => session.getSessionId?.() ?? "default";

      ctx.on<{ userInput: string }>("agent:turn:start", (ev) => {
        trajectory.onTurnStart(activeSid(), ev.userInput);
      });
      ctx.on<{ step: number }>("agent:step:start", (ev) => {
        trajectory.onStepStart(activeSid(), ev.step);
      });
      ctx.on<{
        step: number;
        messageCount: number;
        systemPrompts: readonly string[];
        toolNames: readonly string[];
      }>("agent:prompt:built", (ev) => {
        trajectory.onPromptBuilt(activeSid(), ev);
      });
      ctx.on<{ step: number; replyPreview: string; usage?: ModelUsage }>("agent:step:end", (ev) => {
        trajectory.onStepEnd(activeSid(), ev);
      });
      ctx.on<{ callId: string; name: string; rawArguments: string }>("agent:tool:start", (ev) => {
        trajectory.onToolStart(activeSid(), ev);
      });
      ctx.on<{
        toolName: string;
        mode: string;
        permissionMode: string;
        decision: "allow" | "deny";
        reason?: string;
      }>("policy:decision", (ev) => {
        trajectory.onPolicyDecision(activeSid(), ev);
      });
      ctx.on<{ callId: string; ok: boolean; outputPreview: string }>("agent:tool:end", (ev) => {
        trajectory.onToolEnd(activeSid(), ev);
      });
      ctx.on<{ status: "completed" | "cancelled" | "budget_exhausted" }>("agent:turn:end", (ev) => {
        trajectory.onTurnEnd(activeSid(), ev.status);
      });
      ctx.on<{ sourceSessionId: string; sessionId: string }>("session:forked", (ev) => {
        trajectory.forkSession(ev.sourceSessionId, ev.sessionId);
      });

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

      ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => {
        if (!tuiOut.isTTY) {
          ev.respond(false);
          return;
        }
        if (!ev.request.requireExplicitConfirm && sessionAlwaysAllowed.has(ev.request.toolName)) {
          ev.respond(true);
          return;
        }
        return new Promise<void>((resolveModal) => {
          let done = false;
          const finish = (approved: boolean): void => {
            if (done) {
              return;
            }
            done = true;
            ev.signal?.removeEventListener("abort", onAbort);
            ev.respond(approved);
            resolveModal();
          };
          const onAbort = (): void => {
            dialogService.closeModal();
            finish(false);
          };
          ev.signal?.addEventListener("abort", onAbort, { once: true });

          const lines = [
            `工具: ${ev.request.toolName}`,
            `目标: ${ev.request.targetScope}`,
            `摘要: ${ev.request.summary}`,
            `Hash: ${ev.request.argsHash.slice(0, 16)}...`
          ];
          if (ev.request.diffLines && ev.request.diffLines.length > 0) {
            lines.push("", "详情预览:", ...ev.request.diffLines);
          }

          const title =
            ev.request.kind === "escalation"
              ? "⚠️ 提权授权审批 (Escalation)"
              : ev.request.kind === "delete"
                ? "⚠️ 删除确认审批 (Delete Approval)"
                : "权限审批 (Approval)";
          const subtitle =
            ev.request.kind === "escalation"
              ? "检测到提权请求，必须经由您明确授权后才可继续"
              : ev.request.kind === "delete"
                ? "请核实待删除的目标路径，确认无误后再放行"
                : "请确认是否允许执行以下高权限操作";

          const items: DialogOption[] = [{ id: "allow", label: "允许执行", description: "仅本次放行该操作" }];
          if (!ev.request.requireExplicitConfirm) {
            items.push({
              id: "allow_session",
              label: "本次会话始终允许",
              description: `本会话内自动放行 ${ev.request.toolName}`
            });
          }
          items.push({ id: "deny", label: "拒绝执行", description: "拦截本次工具调用" });

          dialogService.openModal({
            title,
            subtitle,
            lines,
            items,
            footerHint:
              ev.request.diffLines && ev.request.diffLines.length > 0
                ? "↑/↓ 选择 · PgUp/PgDn 滚动预览 · Enter 确认 · Esc 拒绝"
                : "↑/↓ 选择 · Enter 确认 · Esc 拒绝",
            onSelect: (item) => {
              if (item.id === "allow_session") {
                sessionAlwaysAllowed.add(ev.request.toolName);
                finish(true);
                dialogService.closeModal();
                return;
              }
              finish(item.id === "allow");
              dialogService.closeModal();
            },
            onClose: () => {
              finish(false);
            }
          });
        });
      });

      interface SavedModalFrame {
        spec: ModalSpec;
        query: string;
        selectedIdx: number;
        scrollOffset: number;
      }

      const modalStack: SavedModalFrame[] = [];
      let activeModal: ModalSpec | undefined;
      let modalQuery = "";
      let modalSelectedIdx = 0;
      let modalScrollOffset = 0;

      const filterModalItems = (spec: ModalSpec, query: string): readonly DialogOption[] => {
        const items = spec.items ?? [];
        const q = query.trim().toLowerCase();
        if (!q) {
          return items;
        }
        return items.filter(
          (item) =>
            !item.isHeader &&
            (item.label.toLowerCase().includes(q) ||
              (item.description?.toLowerCase().includes(q) ?? false) ||
              item.id.toLowerCase().includes(q))
        );
      };

      const stepSelectableIndex = (
        items: readonly DialogOption[],
        current: number,
        delta: number
      ): number => {
        if (items.length === 0) {
          return 0;
        }
        const dir = delta >= 0 ? 1 : -1;
        const steps = Math.max(1, Math.abs(delta));
        let idx = ((current % items.length) + items.length) % items.length;
        for (let s = 0; s < steps; s++) {
          for (let tries = 0; tries < items.length; tries++) {
            idx = (idx + dir + items.length) % items.length;
            if (!items[idx]?.isHeader) {
              break;
            }
          }
        }
        return idx;
      };

      const renderActiveModal = (): void => {
        if (!activeModal) {
          renderer.setModalState(undefined);
          return;
        }
        const hasLines = activeModal.lines !== undefined && activeModal.lines.length > 0;
        const filtered = filterModalItems(activeModal, modalQuery);
        if (hasLines) {
          modalSelectedIdx = 0;
          modalScrollOffset = Math.max(0, modalScrollOffset);
        } else if (filtered.length === 0) {
          modalSelectedIdx = 0;
          modalScrollOffset = 0;
        } else {
          modalSelectedIdx = Math.max(0, Math.min(filtered.length - 1, modalSelectedIdx));
          if (filtered[modalSelectedIdx]?.isHeader) {
            const firstValid = filtered.findIndex((item) => !item.isHeader);
            if (firstValid !== -1) {
              modalSelectedIdx = firstValid;
            }
          }
          const maxBody = Math.max(4, (tuiOut.rows ?? 24) - 12);
          if (modalSelectedIdx < modalScrollOffset) {
            modalScrollOffset = modalSelectedIdx;
          } else if (modalSelectedIdx >= modalScrollOffset + maxBody) {
            modalScrollOffset = modalSelectedIdx - maxBody + 1;
          }
        }
        renderer.setModalState({
          title: activeModal.title,
          subtitle: activeModal.subtitle,
          searchable: activeModal.searchable,
          canGoBack: modalStack.length > 0,
          query: modalQuery,
          items: filtered,
          selectedIndex: modalSelectedIdx,
          scrollOffset: modalScrollOffset,
          lines: activeModal.lines,
          actions: activeModal.actions,
          footerHint: activeModal.footerHint,
          statusMessage: activeModal.statusMessage
        });
        if (hasLines) {
          const maxScroll = renderer.getModalMaxScroll();
          if (modalScrollOffset > maxScroll) {
            modalScrollOffset = maxScroll;
          }
        }
      };

      const dialogService: DialogService = {
        openModal(spec: ModalSpec): void {
          modalStack.length = 0;
          activeModal = spec;
          modalQuery = spec.initialQuery ?? "";
          modalSelectedIdx = 0;
          modalScrollOffset = 0;
          renderActiveModal();
        },
        pushModal(spec: ModalSpec): void {
          if (activeModal) {
            modalStack.push({
              spec: activeModal,
              query: modalQuery,
              selectedIdx: modalSelectedIdx,
              scrollOffset: modalScrollOffset
            });
          }
          activeModal = spec;
          modalQuery = spec.initialQuery ?? "";
          modalSelectedIdx = 0;
          modalScrollOffset = 0;
          renderActiveModal();
        },
        popModal(): void {
          const prev = modalStack.pop();
          if (!prev) {
            dialogService.closeModal();
            return;
          }
          activeModal = prev.spec;
          modalQuery = prev.query;
          modalSelectedIdx = prev.selectedIdx;
          modalScrollOffset = prev.scrollOffset;
          renderActiveModal();
        },
        updateModal(patch: Partial<ModalSpec>): void {
          if (!activeModal) {
            return;
          }
          activeModal = { ...activeModal, ...patch };
          renderActiveModal();
        },
        closeModal(): void {
          if (!activeModal) {
            return;
          }
          const onClose = activeModal.onClose;
          modalStack.length = 0;
          activeModal = undefined;
          modalQuery = "";
          modalSelectedIdx = 0;
          modalScrollOffset = 0;
          renderer.setModalState(undefined);
          onClose?.();
        },
        isModalOpen(): boolean {
          return activeModal !== undefined;
        }
      };

      ctx.provide(DialogServiceKey, dialogService);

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

      ctx.on<{ sessionId: string; created?: boolean }>("session:switched", (ev) => {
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
            cwd: process.cwd(),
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
          return;
        }
        const restoredTokens = sessionTokenTotals.get(ev.sessionId) ?? 0;
        renderer.loadSessionMessages(history, ev.sessionId, restoredTokens);
      });

      // 删除活跃会话前：若模型正在输出，强制打断并等待收敛（带短暂超时防工具自调用死锁）
      ctx.on("session:active-delete:before", async () => {
        if (activeTurnController) {
          suppressTurnEndUi = true;
          if (!activeTurnController.signal.aborted) {
            activeTurnController.abort();
          }
          if (activeTurnPromise) {
            await Promise.race([
              activeTurnPromise.catch(() => {}),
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
        trajectory.clearSession(ev.oldSessionId);
        pendingMode = undefined;
        closePermPopup();
        // 渲染器恢复到初始欢迎状态（TTY 下保持 entries 为空以展示居中欢迎页）
        renderer.clearScreen();
        renderer.renderBanner({
          modelName: model.name,
          cwd: process.cwd(),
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
        activeTurnController?.abort();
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

      ctx.on<{ step: number }>("agent:step:start", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.startThinking(ev.step);
      });

      ctx.on<{ delta: string; step: number }>("agent:text:delta", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.onTextDelta(ev.delta);
      });

      ctx.on<{ callId: string; name: string; rawArguments?: string }>(
        "agent:tool:start",
        (ev) => {
          if (suppressTurnEndUi) {
            return;
          }
          renderer.onToolStart(ev.callId, ev.name, ev.rawArguments);
        }
      );

      ctx.on<{
        callId: string;
        name: string;
        ok: boolean;
        outputPreview?: string;
        fullOutput?: string;
      }>("agent:tool:end", (ev) => {
        if (suppressTurnEndUi) {
          return;
        }
        renderer.onToolEnd(ev.callId, ev.name, ev.ok, ev.outputPreview, ev.fullOutput);
      });

      ctx.on<{
        status: "completed" | "budget_exhausted" | "cancelled";
        steps: number;
        toolCallsExecuted: number;
        usage?: ModelUsage;
      }>("agent:turn:end", (ev) => {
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
        if (trimmed === "") {
          return "continue";
        }

        if (trimmed.startsWith("/")) {
          if (trimmed.split(/\s+/)[0]?.toLowerCase() === "/clear") {
            const sid = activeSid();
            sessionAlwaysAllowed.clear();
            sessionTokenTotals.delete(sid);
            trajectory.clearSession(sid);
            void ctx.emit("session:cleared", {}).catch(() => {});
          }
          const outcome = await handleSlashCommandAsync(trimmed, {
            renderer,
            model,
            tools,
            session,
            commands,
            dialog: tuiOut.isTTY ? dialogService : undefined,
            taskPlan: taskPlanService,
            trajectory,
            mode: modeService?.getMode(),
            cwd: process.cwd()
          });
          return outcome === "exit" ? "exit" : "continue";
        }

        renderer.appendUserMessage(trimmed);

        const turnController = new AbortController();
        activeTurnController = turnController;
        suppressTurnEndUi = false;
        const onStop = (): void => turnController.abort();
        ctx.signal.addEventListener("abort", onStop, { once: true });

        renderer.beginTurn();
        const runPromise = (async () => {
          try {
            await runner.runTurn(trimmed, turnController.signal);
          } catch (err: unknown) {
            if (!suppressTurnEndUi) {
              const msg = err instanceof Error ? err.message : String(err);
              if (turnController.signal.aborted) {
                renderer.renderWarning("已取消当前生成。");
              } else {
                renderer.renderError(msg);
              }
            }
          } finally {
            activeTurnController = undefined;
            activeTurnPromise = undefined;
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
        activeTurnPromise = runPromise;
        await runPromise;
        return "continue";
      };

      this.start = () => {
        running = true;

        // 真实 TTY 模式：进入独立 Alternate Screen Buffer + Raw Mode
        if (tuiOut.isTTY && defaultInput.isTTY && !options.output) {
          renderer.enterAltScreen();
          const initialHistory = session.getHistory();
          const initialNonSystem = initialHistory.filter((m) => m.role !== "system");
          const initialSessionId = session.getSessionId?.() ?? "default";
          renderer.renderBanner({
            modelName: model.name,
            cwd: process.cwd(),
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

          let currentInputText = "";
          let popupItems: SlashCommandItem[] = [];
          let popupSelectedIdx = 0;
          let popupDismissedText: string | undefined;

          const closePopup = (): void => {
            popupItems = [];
            popupSelectedIdx = 0;
            renderer.setPopupState([], 0);
          };

          const syncPopup = (text: string): void => {
            const textChanged = text !== currentInputText;
            currentInputText = text;
            if (popupDismissedText !== undefined && text !== popupDismissedText) {
              popupDismissedText = undefined;
            }
            if (!text.startsWith("/") || /\s/.test(text) || popupDismissedText === text) {
              if (popupItems.length > 0) {
                closePopup();
              }
              return;
            }
            const q = text.toLowerCase();
            const all = listAllSlashCommands(commands);
            const matched = all
              .filter((item) => item.name.toLowerCase().includes(q))
              .sort((a, b) => {
                const aPrefix = a.name.toLowerCase().startsWith(q) ? 0 : 1;
                const bPrefix = b.name.toLowerCase().startsWith(q) ? 0 : 1;
                return aPrefix - bPrefix;
              });
            popupItems = matched;
            if (textChanged) {
              popupSelectedIdx = 0;
            } else if (popupItems.length > 0) {
              popupSelectedIdx = Math.min(popupSelectedIdx, popupItems.length - 1);
            }
            renderer.setPopupState(popupItems, popupSelectedIdx);
          };

          const submitLine = (line: string): void => {
            void (async () => {
              const next = await executeUserInput(line);
              if (next === "exit" || !running || ctx.signal.aborted) {
                await shutdownGracefully();
              }
            })();
          };

          const applyPopupSelection = (item: SlashCommandItem, mode: "tab" | "enter"): void => {
            const needsArg = item.usage?.includes("<") ?? false;
            if (mode === "tab" || (needsArg && currentInputText.trim() !== item.name)) {
              closePopup();
              rawInput?.setText(`${item.name} `);
              return;
            }
            closePopup();
            rawInput?.setText("");
            submitLine(item.name);
          };

          rawInput = new RawTuiInput(defaultInput, {
            isBusy: () => activeTurnController !== undefined,
            onChange: (text, cursor) => {
              renderer.setInputState(text, cursor);
              syncPopup(text);
            },
            onScroll: (deltaLines) => {
              renderer.scrollBy(deltaLines);
            },
            onClear: () => {
              closePopup();
              renderer.clearScreen();
            },
            onInterrupt: () => {
              if (activeTurnController && !activeTurnController.signal.aborted) {
                activeTurnController.abort();
                return;
              }
              void shutdownGracefully();
            },
            onSubmit: (line) => {
              closePopup();
              submitLine(line);
            },
            isPopupOpen: () => popupItems.length > 0,
            onPopupNavigate: (delta) => {
              if (popupItems.length === 0) {
                return;
              }
              popupSelectedIdx =
                (((popupSelectedIdx + delta) % popupItems.length) + popupItems.length) %
                popupItems.length;
              renderer.setPopupState(popupItems, popupSelectedIdx);
            },
            onPopupConfirm: (mode) => {
              const item = popupItems[popupSelectedIdx];
              if (!item) {
                return false;
              }
              applyPopupSelection(item, mode);
              return true;
            },
            onPopupDismiss: () => {
              popupDismissedText = currentInputText;
              closePopup();
            },
            onModeToggle: () => {
              if (!modeService) {
                return;
              }
              if (activeTurnController !== undefined) {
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
                openShortcutsModal(dialogService, false);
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
            isModalOpen: () => dialogService.isModalOpen(),
            onModalKey: (str, key) => {
              if (!activeModal) {
                return;
              }
              if (key.name === "escape") {
                if (modalStack.length > 0) {
                  dialogService.popModal?.();
                } else {
                  dialogService.closeModal();
                }
                return;
              }
              if (key.name === "backspace" && !activeModal.searchable && modalStack.length > 0) {
                dialogService.popModal?.();
                return;
              }
              const filtered = filterModalItems(activeModal, modalQuery);
              if (key.name === "up") {
                if (filtered.length > 0) {
                  modalSelectedIdx = stepSelectableIndex(filtered, modalSelectedIdx, -1);
                } else if (activeModal.lines && activeModal.lines.length > 0) {
                  modalScrollOffset = Math.max(0, modalScrollOffset - 1);
                }
                renderActiveModal();
                return;
              }
              if (key.name === "down") {
                if (filtered.length > 0) {
                  modalSelectedIdx = stepSelectableIndex(filtered, modalSelectedIdx, 1);
                } else if (activeModal.lines && activeModal.lines.length > 0) {
                  const maxOff = renderer.getModalMaxScroll();
                  modalScrollOffset = Math.min(maxOff, modalScrollOffset + 1);
                }
                renderActiveModal();
                return;
              }
              if (key.name === "pageup") {
                if (activeModal.lines && activeModal.lines.length > 0) {
                  modalScrollOffset = Math.max(0, modalScrollOffset - 5);
                } else if (filtered.length > 0) {
                  modalSelectedIdx = stepSelectableIndex(filtered, modalSelectedIdx, -5);
                }
                renderActiveModal();
                return;
              }
              if (key.name === "pagedown") {
                if (activeModal.lines && activeModal.lines.length > 0) {
                  const maxOff = renderer.getModalMaxScroll();
                  modalScrollOffset = Math.min(maxOff, modalScrollOffset + 5);
                } else if (filtered.length > 0) {
                  modalSelectedIdx = stepSelectableIndex(filtered, modalSelectedIdx, 5);
                }
                renderActiveModal();
                return;
              }
              if (key.name === "return" || key.name === "enter") {
                const selected = filtered[modalSelectedIdx];
                if (selected && !selected.isHeader && activeModal.onSelect) {
                  void activeModal.onSelect(selected);
                } else if (!activeModal.items || activeModal.items.length === 0) {
                  dialogService.closeModal();
                }
                return;
              }
              if (key.ctrl && key.name === "e") {
                const selected = filtered[modalSelectedIdx];
                if (selected && activeModal.onAction) {
                  void activeModal.onAction("export", selected);
                }
                return;
              }
              if ((key.ctrl && key.name === "d") || key.name === "delete") {
                const selected = filtered[modalSelectedIdx];
                if (selected && activeModal.onAction) {
                  void activeModal.onAction("delete", selected);
                }
                return;
              }
              if (activeModal.searchable) {
                if (key.name === "backspace") {
                  if (modalQuery.length > 0) {
                    const chars = [...modalQuery];
                    chars.pop();
                    modalQuery = chars.join("");
                    modalSelectedIdx = 0;
                    modalScrollOffset = 0;
                    renderActiveModal();
                  }
                  return;
                }
                if (!key.ctrl && !key.meta && str && str.length > 0 && str >= " ") {
                  modalQuery += str;
                  modalSelectedIdx = 0;
                  modalScrollOffset = 0;
                  renderActiveModal();
                }
              }
            },
            onMouse: (ev: SgrMouseEvent) => {
              const hit = renderer.hitTest(ev.x, ev.y);
              if (dialogService.isModalOpen() && activeModal) {
                const filtered = filterModalItems(activeModal, modalQuery);
                if (ev.kind === "wheel") {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  if (activeModal.lines && activeModal.lines.length > 0) {
                    modalScrollOffset = Math.max(
                      0,
                      Math.min(renderer.getModalMaxScroll(), modalScrollOffset + delta)
                    );
                  } else if (filtered.length > 0) {
                    modalSelectedIdx =
                      (((modalSelectedIdx + delta) % filtered.length) + filtered.length) %
                      filtered.length;
                  }
                  renderActiveModal();
                  return;
                }
                if (ev.kind === "press" && ev.button === "left") {
                  if (hit.target === "modal_back") {
                    dialogService.popModal?.();
                  } else if (hit.target === "modal_close" || hit.target === "outside") {
                    dialogService.closeModal();
                  } else if (hit.target === "modal_item") {
                    modalSelectedIdx = hit.index;
                    renderActiveModal();
                    if (activeModal.onSelect) {
                      void activeModal.onSelect(hit.item);
                    }
                  } else if (hit.target === "modal_action") {
                    const selected = filtered[modalSelectedIdx];
                    if (selected && activeModal.onAction) {
                      void activeModal.onAction(hit.key, selected);
                    }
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
                  popupItems.length > 0 &&
                  (hit.target === "popup_item" || hit.target === "popup_box")
                ) {
                  const delta = ev.button === "wheelUp" ? -1 : 1;
                  popupSelectedIdx =
                    (((popupSelectedIdx + delta) % popupItems.length) + popupItems.length) %
                    popupItems.length;
                  renderer.setPopupState(popupItems, popupSelectedIdx);
                } else {
                  renderer.scrollBy(ev.button === "wheelUp" ? 3 : -3);
                }
                return;
              }

              if (ev.kind === "press" && ev.button === "left" && !activeTurnController) {
                if (permPopupOpen) {
                  if (hit.target === "perm_item") {
                    permissionService?.setPermissionMode(hit.mode);
                    closePermPopup();
                  } else if (hit.target === "input_permission") {
                    closePermPopup();
                  } else if (hit.target !== "perm_box") {
                    closePermPopup();
                  }
                  return;
                }
                if (hit.target === "popup_item") {
                  popupSelectedIdx = hit.index;
                  applyPopupSelection(hit.item, "enter");
                } else if (hit.target === "sidebar_file") {
                  if (hit.index !== renderer.getSelectedFileIndex()) {
                    renderer.selectSidebarFile(hit.index);
                  } else {
                    const selected = renderer.getSelectedFileChange();
                    if (selected) {
                      openFileDiffDetailModal(dialogService, selected, false);
                    }
                  }
                } else if (hit.target === "sidebar_diff") {
                  const selected = renderer.getSelectedFileChange();
                  if (selected) {
                    openFileDiffDetailModal(dialogService, selected, false);
                  }
                } else if (hit.target === "input_permission") {
                  closePopup();
                  togglePermissionPopover();
                } else if (hit.target === "input") {
                  rawInput?.setCursor(hit.cursorIndex);
                } else if (hit.target === "outside" && popupItems.length > 0) {
                  popupDismissedText = currentInputText;
                  closePopup();
                }
              }
            }
          });
          rawInput.start();
          return;
        }

        // 非 TTY 降级模式：使用 readline 线性输出
        rl = createInterface({
          input: defaultInput,
          output: defaultOutput,
          terminal: false
        });

        rl.on("SIGINT", () => {
          if (activeTurnController && !activeTurnController.signal.aborted) {
            activeTurnController.abort();
            return;
          }
          running = false;
          renderer.renderInfo("正在退出 LinCode...");
          rl?.close();
        });

        renderer.renderBanner({
          modelName: model.name,
          cwd: process.cwd(),
          toolNames: getVisibleTools(tools).map((t) => t.name),
          sessionCount: session.getHistory().length,
          mode: modeService?.getMode()
        });

        void (async () => {
          try {
            while (running && !ctx.signal.aborted) {
              renderer.renderPromptHeader();
              const line = await rl.question(renderer.getPromptPrefix());
              const next = await executeUserInput(line);
              if (next === "exit") {
                break;
              }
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
      activeTurnController?.abort();
      rawInput?.stop();
      rl?.close();
    }
  };
}
