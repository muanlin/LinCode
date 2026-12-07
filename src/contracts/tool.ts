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

export interface ToolMetadata {
  /** 是否纯只读无副作用（供策略与只读子代理参考，无需在多处硬编码工具名白名单） */
  readonly readOnly?: boolean | undefined;
  /** 工具归类，用于 UI 分组与帮助面板展示 */
  readonly category?: "core" | "tool" | "mcp" | "plugin" | undefined;
  /** 是否在交互界面默认工具列表中隐藏 */
  readonly hidden?: boolean | undefined;
  /** 用于 UI 紧凑面板显示的简短中文/英文摘要 */
  readonly shortDescription?: string | undefined;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchemaObject;
  /** 交互式工具（如 question）需要无限等待用户决策，不应用默认执行超时。 */
  readonly interactive?: boolean | undefined;
  /** 可选声明式能力元数据，用于解耦策略判断与 UI 展示。 */
  readonly metadata?: ToolMetadata | undefined;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}
