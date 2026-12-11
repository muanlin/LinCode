import type { ChatMessage } from "../contracts/model.ts";
import type { SessionTurnEndEvent } from "../contracts/services/core.ts";

export function formatAsMarkdown(sessionId: string, messages: readonly ChatMessage[], turns: readonly SessionTurnEndEvent[] = []): string {
  const lines: string[] = [
    `# LinCode 会话导出: ${sessionId}`,
    "",
    `- 导出时间: ${new Date().toISOString()}`,
    `- 消息数: ${messages.length}`,
    ""
  ];

  for (const turn of turns) {
    lines.push(`## [turn_end] ${turn.status}`);
    lines.push("");
    lines.push(`- 模型: ${turn.modelId}`);
    lines.push(`- 耗时: ${Math.max(0, turn.time.end - turn.time.start)}ms`);
    if (turn.endReason) lines.push(`- 结束原因: ${turn.endReason}`);
    if (turn.usage) lines.push(`- Token: ${turn.usage.totalTokens} (输入 ${turn.usage.promptTokens} / 输出 ${turn.usage.completionTokens})`);
    lines.push("");
  }

  for (const msg of messages) {
    lines.push(`## [${msg.role}]`);
    lines.push("");
    if (msg.reasoningContent && msg.reasoningContent.trim() !== "") {
      lines.push("### 思考链");
      lines.push("");
      lines.push(msg.reasoningContent);
      lines.push("");
    }
    if (msg.content.trim() !== "") {
      lines.push(msg.content);
      lines.push("");
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      lines.push("```json");
      lines.push(JSON.stringify(msg.toolCalls, null, 2));
      lines.push("```");
      lines.push("");
    }
    // 附上工具名、状态及耗时，供离线分析。
    if (msg.role === "tool" && (msg.toolName || msg.toolStatus || msg.time)) {
      const meta: string[] = [];
      if (msg.toolName) meta.push(`tool: ${msg.toolName}`);
      if (msg.toolStatus) meta.push(`status: ${msg.toolStatus}`);
      if (msg.time) meta.push(`elapsed: ${Math.max(0, msg.time.end - msg.time.start)}ms`);
      lines.push(`> ${meta.join(" · ")}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}
