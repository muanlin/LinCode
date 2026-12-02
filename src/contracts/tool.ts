/**
 * LinCode - 工具契约定义 (ToolDefinition / ToolCall / ToolResult)
 */

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  rawArguments: string;
}

export interface ToolResult {
  callId: string;
  toolName: string;
  ok: boolean;
  output: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchemaObject;
  /** 交互式工具（如 question）需要无限等待用户决策，不应用默认执行超时。 */
  readonly interactive?: boolean | undefined;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}
