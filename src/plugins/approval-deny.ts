/**
 * LinCode - 默认拒绝审批端口插件 (approval-deny)
 *
 * 用于无交互环境或测试默认拒绝行为：所有需要人类确认的操作一律返回 false。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { ApprovalPortKey } from "../contracts/services.ts";

export function createDenyApprovalPlugin(): PluginDefinition {
  return definePlugin({
    id: "approval-deny",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "默认拒绝审批",
    description: "无人值守场景下自动拒绝所有需人工确认的敏感操作。",
    category: "core",
    provides: [ApprovalPortKey],

    activate(ctx) {
      ctx.provide(ApprovalPortKey, {
        async requestApproval(): Promise<boolean> {
          return false;
        }
      });
    }
  });
}
