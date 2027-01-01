/**
 * LinCode - TUI 交互式审批端口插件 (approval-tui)
 *
 * 通过事件总线向 cli-tui 发起人类确认弹窗，避免在插件依赖图中引入循环依赖；
 * 若当前处于非 TTY 环境或未装配 UI 监听方，则安全回退为拒绝 (false)。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ApprovalPortKey,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalUiEvent
} from "../contracts/services.ts";
import { requestUiResponse } from "../ui/request-response.ts";

export type { ApprovalUiEvent };

export function createTuiApprovalPlugin(): PluginDefinition {
  return definePlugin({
    id: "approval-tui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "终端审批交互",
    description: "通过事件总线向 TUI 或 Web 端发起文件修改、删除与命令执行审批。",
    category: "core",
    provides: [ApprovalPortKey],

    activate(ctx) {
      const requestApprovalDecision = async (
        request: ApprovalRequest,
        signal?: AbortSignal
      ): Promise<ApprovalDecision> => {
        const requestSignal = signal ? AbortSignal.any([ctx.signal, signal]) : ctx.signal;
        return requestUiResponse<ApprovalDecision>(
          { approved: false },
          requestSignal,
          (respondDecision, claim) =>
            ctx.emit<ApprovalUiEvent>("ui:approval:request", {
              request,
              signal: requestSignal,
              respond: (approved) => respondDecision({ approved }),
              respondDecision,
              claim
            })
        );
      };
      ctx.provide(ApprovalPortKey, {
        requestApprovalDecision,
        async requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean> {
          return (await requestApprovalDecision(request, signal)).approved;
        }
      });
    }
  });
}
