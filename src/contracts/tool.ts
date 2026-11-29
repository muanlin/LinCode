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
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}
