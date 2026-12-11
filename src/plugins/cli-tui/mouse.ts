/**
 * LinCode - TUI 鼠标左键分发（模态/滚轮/PromptDock 之外的主视图点击）
 *
 * 权限弹层与对话流视图操作（工具分组/工具输出展开、跳回最新）在回合进行中
 * 也允许点击：权限档位即时生效于后续工具执行，展开/收起纯视图状态，均不干扰在途 Turn。
 * 其余可能改写输入或触发模型配置变更的操作仍保持空闲门控。
 */

import type { PermissionPolicyMode } from "../../contracts/services.ts";
import type { SgrMouseEvent } from "./input.ts";
import type { TuiRenderer } from "./renderer.ts";

export interface TuiMouseDeps {
  renderer: TuiRenderer;
  isTurnActive(): boolean;
  isPermPopupOpen(): boolean;
  closePermPopup(): void;
  closePopup(): void;
  togglePermissionPopover(): void;
  setPermissionMode(mode: PermissionPolicyMode): void;
  /** 空闲门控内的回调 */
  applyPopupSelection(index: number): void;
  clickSidebarFile(index: number): void;
  openSelectedFileDiff(): void;
  cycleThinking(): void;
  setInputCursor(cursorIndex: number): void;
  isAutocompleteOpen(): boolean;
  dismissAutocomplete(): void;
}

export function handleTuiLeftPress(ev: SgrMouseEvent, deps: TuiMouseDeps): void {
  if (ev.kind !== "press" || ev.button !== "left") return;
  const hit = deps.renderer.hitTest(ev.x, ev.y);

  if (deps.isPermPopupOpen()) {
    if (hit.target === "perm_item") {
      deps.setPermissionMode(hit.mode);
      deps.closePermPopup();
    } else if (hit.target === "input_permission") {
      deps.closePermPopup();
    } else if (hit.target !== "perm_box") {
      deps.closePermPopup();
    }
    return;
  }
  if (hit.target === "input_permission") {
    deps.closePopup();
    deps.togglePermissionPopover();
    return;
  }
  if (hit.target === "transcript_reasoning") {
    deps.renderer.toggleReasoning(hit.entryIndex);
    return;
  }
  if (hit.target === "transcript_tool_group") {
    deps.renderer.toggleToolGroupById(hit.groupId);
    return;
  }
  if (hit.target === "transcript_tool") {
    deps.renderer.toggleToolOutputById(hit.callId);
    return;
  }
  if (hit.target === "jump_latest") {
    deps.renderer.scrollToLatest();
    return;
  }
  if (deps.isTurnActive()) return;

  if (hit.target === "popup_item") {
    deps.applyPopupSelection(hit.index);
  } else if (hit.target === "sidebar_file") {
    deps.clickSidebarFile(hit.index);
  } else if (hit.target === "sidebar_diff") {
    deps.openSelectedFileDiff();
  } else if (hit.target === "input_thinking") {
    deps.closePopup();
    deps.cycleThinking();
  } else if (hit.target === "input") {
    deps.setInputCursor(hit.cursorIndex);
  } else if (hit.target === "outside" && deps.isAutocompleteOpen()) {
    deps.dismissAutocomplete();
  }
}