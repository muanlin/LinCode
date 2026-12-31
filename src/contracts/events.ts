/**
 * LinCode - 强类型事件总线契约 (LinCodeEventMap)
 *
 * 定义微内核与核心业务插件之间的标准事件负载结构。
 * 第三方插件可通过 TypeScript 模块扩充（`declare module "lincode/sdk"`）追加自定义事件类型。
 */

import type { AssistantMessagePhase, ModelProvider, ModelUsage } from "./model.ts";
import type {
  ToolActionCategory,
  ToolArtifact,
  ToolDisplaySnapshot,
  ToolOutcome,
  ToolVisibility
} from "./tool.ts";
import type {
  ApprovalUiEvent,
  PermissionPolicyMode,
  QuestionUiEvent,
  RuntimeMode
} from "./services.ts";

export interface LinCodeEventMap {
  // 微内核保留命名空间（仅由 PluginRuntime 派发，禁止插件伪造）
  "runtime:plugin:activated": { pluginId: string };
  "runtime:plugin:dormant": { pluginId: string; missingRequires: readonly string[] };
  "runtime:plugin:unmounted": { pluginId: string };
  "runtime:plugin:failed": { pluginId: string; error: string };
  "runtime:service:ready": { serviceId: string; ownerId: string };
  "runtime:service:disposing": { serviceId: string; ownerId: string };
  "runtime:service:disposed": { serviceId: string; ownerId: string };

  // Agent 循环与上下文事件
  "agent:turn:start": { sessionId?: string | undefined; userInput: string };
  "agent:turn:steered": { sessionId?: string | undefined; content: string };
  "agent:turn:end": {
    sessionId?: string | undefined;
    status: string;
    reply?: string | undefined;
    steps: number;
    toolCallsExecuted: number;
    usage?: ModelUsage | undefined;
    endReason?: string | undefined;
    error?: string | undefined;
  };
  "agent:step:start": { step: number; sessionId?: string | undefined };
  "agent:step:end": {
    step: number;
    sessionId?: string | undefined;
    modelMs?: number | undefined;
    replyPreview?: string | undefined;
    toolCallCount?: number | undefined;
    phase?: AssistantMessagePhase | undefined;
    usage?: ModelUsage | undefined;
  };
  "agent:tool:start": {
    sessionId?: string | undefined;
    callId: string;
    name: string;
    rawArguments: string;
    visibility?: ToolVisibility | undefined;
    category?: ToolActionCategory | undefined;
    display?: ToolDisplaySnapshot | undefined;
  };
  "agent:tool:progress": {
    sessionId?: string | undefined;
    callId: string;
    name: string;
    stage?: string | undefined;
    message: string;
    current?: number | undefined;
    total?: number | undefined;
    percent?: number | undefined;
    elapsedMs: number;
  };
  "agent:tool:end": {
    sessionId?: string | undefined;
    callId: string;
    name: string;
    ok: boolean;
    executed: boolean;
    readOnly?: boolean | undefined;
    durationMs: number;
    outcome?: ToolOutcome | undefined;
    outputPreview: string;
    fullOutput: string;
    artifactCount?: number | undefined;
    visibility?: ToolVisibility | undefined;
    category?: ToolActionCategory | undefined;
    display?: Partial<ToolDisplaySnapshot> | undefined;
    errorSummary?: string | undefined;
  };
  "agent:prompt:built": {
    sessionId?: string | undefined;
    step: number;
    messageCount: number;
    systemPrompts: readonly string[];
    toolNames: readonly string[];
  };
  "agent:text:delta": { sessionId?: string | undefined; delta: string; step: number };
  "agent:reasoning:delta": { sessionId?: string | undefined; delta: string; step: number };
  "agent:artifact:created": {
    callId: string;
    toolName: string;
    sessionId?: string | undefined;
    artifacts: readonly ToolArtifact[];
  };
  /** 每次工具调用的终态（策略放行后才会派发），供循环守卫、上下文提示等插件观察 */
  "agent:tool:result": {
    sessionId?: string | undefined;
    callId: string;
    toolName: string;
    args: Record<string, unknown>;
    ok: boolean;
    executed: boolean;
  };

  // 会话与压缩事件
  "session:cleared": { sessionId?: string | undefined };
  "session:switched": { sessionId: string; previousSessionId?: string | undefined };
  "session:active-deleted": { oldSessionId: string; newSessionId: string };
  "context:compacted": {
    sessionId: string;
    beforeTokens: number;
    afterTokens: number;
    compactedMessages: number;
  };

  // 策略、权限、模型与交互桥接事件
  "policy:decision": {
    sessionId?: string | undefined;
    toolName: string;
    decision: "allow" | "deny";
    reason?: string | undefined;
    mode?: string | undefined;
    permissionMode?: string | undefined;
  };
  "mode:changed": { mode: RuntimeMode };
  "permission:changed": { permissionMode: PermissionPolicyMode };
  "model:switched": { provider: ModelProvider; presetId?: string | undefined };
  "ui:approval:request": ApprovalUiEvent;
  "ui:question:request": QuestionUiEvent;
  "plugins:changed": { action: string; pluginId?: string | undefined; discoveredIds?: readonly string[] | undefined };
  "subagent:progress": {
    runId: string;
    role: string;
    status: string;
    message?: string | undefined;
  };
  "updater:available": {
    currentVersion: string;
    latestVersion: string;
    targetTag?: string | undefined;
    installMode: string;
    releaseUrl?: string | undefined;
    releaseNotes?: string | undefined;
    publishedAt?: string | undefined;
    targetKind?: string | undefined;
  };
  "updater:progress": {
    id?: string | undefined;
    status: "idle" | "running" | "done" | "error";
    kind?: string | undefined;
    title?: string | undefined;
    currentVersion?: string | undefined;
    targetVersion?: string | undefined;
    releaseNotes?: string | undefined;
    releaseUrl?: string | undefined;
    percent?: number | undefined;
    phase: string;
    error?: string | undefined;
    restarting?: boolean | undefined;
    restartMessage?: string | undefined;
    steps?: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly status: "pending" | "in_progress" | "done" | "error";
      readonly detail?: string | undefined;
    }> | undefined;
    updatedAt?: string | undefined;
  };
  "updater:updated": {
    fromVersion: string;
    toVersion: string;
    installMode: string;
    restartRequired: boolean;
  };

  // 提问引导与团队编排事件
  "clarifier:state:changed": {
    sessionId: string;
    mode: string;
    hasBrief: boolean;
    briefVersion?: number | undefined;
    skipClarify: boolean;
    onceArmed: boolean;
  };
  "clarifier:brief:updated": {
    sessionId: string;
    briefVersion?: number | undefined;
    goal?: string | undefined;
    cleared?: boolean | undefined;
  };
  "team:updated": {
    sessionId: string;
    teamId: string;
    status: string;
    taskCount: number;
    completedCount: number;
  };
  "team:task:updated": {
    sessionId: string;
    teamId: string;
    taskId: string;
    status: string;
    assignee?: string | undefined;
    attempt: number;
  };
  "team:message:sent": {
    sessionId: string;
    teamId: string;
    messageId: string;
    from: string;
    to: string;
    kind: string;
  };
}

export type LinCodeEventName = keyof LinCodeEventMap & string;
