/**
 * LinCode - 工具入参修复与工具别名 (arg-repair)
 *
 * 模型偶尔会把参数写成形似正确的错误形式：整段参数被序列化成字符串、
 * 数字或布尔写成字符串，或沿用其他 Agent 的工具名与字段名（如 Bash、file_path）。
 * 在参数校验之前按工具自身的 schema 做保守修复：
 * - 仅当 schema 明确声明了字段类型、且修复结果唯一时才改写；
 * - 未知字段不会被凭空保留，仍交给后续的 schema 校验处理。
 */

/** 模型可能沿用的其他 Agent 工具名 -> LinCode 内置工具名（仅在原名未注册时生效） */
export const TOOL_NAME_ALIASES: ReadonlyMap<string, string> = new Map([
  ["bash", "run_command"],
  ["Bash", "run_command"],
  ["pwsh", "run_command"],
  ["powershell", "run_command"],
  ["shell", "run_command"],
  ["read", "read_file"],
  ["Read", "read_file"],
  ["ReadImage", "read_image"],
  ["write", "write_file"],
  ["Write", "write_file"],
  ["edit", "edit_file"],
  ["Edit", "edit_file"],
  ["Grep", "grep"],
  ["Glob", "glob"],
  ["rename_file", "move_file"],
  ["mkdir", "create_directory"],
  ["stat_file", "file_info"],
  ["ls", "list_files"],
  ["LS", "list_files"],
  ["WebFetch", "web_fetch"],
  ["open_page", "web_fetch"],
  ["WebSearch", "web_search"],
  ["search_web", "web_search"],
  ["find_in_page", "web_find_in_page"],
  ["ReadFile", "read_file"],
  ["todowrite", "update_plan"],
  ["TodoWrite", "update_plan"],
  ["todo_write", "update_plan"],
  ["ask_user", "question"],
  ["AskUserQuestion", "question"]
]);

/** 其他 Agent 的字段名 -> LinCode 字段名（仅当目标字段存在于 schema 且参数中尚未提供时生效） */
const FIELD_ALIASES: ReadonlyMap<string, string> = new Map([
  ["file_path", "path"],
  ["filePath", "path"],
  ["filename", "path"],
  ["old_string", "target"],
  ["oldString", "target"],
  ["new_string", "replacement"],
  ["newString", "replacement"],
  ["replace_all", "replaceAll"],
  ["include", "glob"],
  ["cmd", "command"]
]);

export interface RepairedToolCall {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  /** 给模型看的说明：发生了哪些修复，以及下次应如何调用 */
  readonly notes: readonly string[];
}

type SchemaMap = Record<string, unknown>;

function isSchemaObject(value: unknown): value is SchemaMap {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function declaredType(schema: unknown): string | undefined {
  const type = isSchemaObject(schema) ? schema["type"] : undefined;
  return typeof type === "string" ? type : undefined;
}

function coerceScalar(value: unknown, type: string): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if ((type === "number" || type === "integer") && /^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    return type === "integer" && !Number.isInteger(num) ? value : num;
  }
  if (type === "boolean" && /^(true|false)$/.test(trimmed)) {
    return trimmed === "true";
  }
  if ((type === "object" || type === "array") && /^[{[]/.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return type === "object"
        ? isSchemaObject(parsed)
          ? parsed
          : value
        : Array.isArray(parsed)
          ? parsed
          : value;
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * 按 schema 修复单个对象层级的字段值；返回修复后的新对象与是否发生改动。
 */
function repairObject(args: Record<string, unknown>, schema: unknown, depth: number): {
  value: Record<string, unknown>;
  changed: boolean;
} {
  const properties = isSchemaObject(schema) && isSchemaObject(schema["properties"]) ? schema["properties"] : {};
  const result: Record<string, unknown> = { ...args };
  let changed = false;

  for (const [key, value] of Object.entries(args)) {
    if (
      properties[key] === undefined &&
      (key === "_omittedArgs" || key === "_originalChars" || key === "_omitted" || key === "_omittedKeys")
    ) {
      if ((key === "_omittedArgs" || key === "_omittedKeys") && Array.isArray(value)) {
        const missing = value.filter(k => typeof k === "string" && !Object.hasOwn(args, k));
        if (missing.length) throw new Error("历史参数已省略 " + missing.join(", ") + "，请按工具定义重传完整参数，禁止复制压缩标记");
      }
      delete result[key];
      changed = true;
      continue;
    }
    if (properties[key] === undefined && FIELD_ALIASES.has(key)) {
      const target = FIELD_ALIASES.get(key)!;
      if (properties[target] !== undefined && !(target in args)) {
        result[target] = value;
        delete result[key];
        changed = true;
        continue;
      }
    }
  }

  for (const [key, value] of Object.entries(result)) {
    const childSchema = properties[key];
    const type = declaredType(childSchema);
    if (type === undefined) {
      continue;
    }
    const coerced = coerceScalar(value, type);
    if (coerced !== value) {
      result[key] = coerced;
      changed = true;
    }
    if (type === "object" && isSchemaObject(coerced) && depth < 3) {
      const nested = repairObject(coerced, childSchema, depth + 1);
      if (nested.changed) {
        result[key] = nested.value;
        changed = true;
      }
      continue;
    }
    if (
      type === "array" &&
      Array.isArray(coerced) &&
      depth < 3 &&
      isSchemaObject(childSchema) &&
      isSchemaObject(childSchema["items"]) &&
      declaredType(childSchema["items"]) === "object"
    ) {
      const itemSchema = childSchema["items"];
      let arrayChanged = false;
      const repairedItems = coerced.map((elem) => {
        if (!isSchemaObject(elem)) return elem;
        const nested = repairObject(elem, itemSchema, depth + 1);
        if (nested.changed) {
          arrayChanged = true;
          return nested.value;
        }
        return elem;
      });
      if (arrayChanged) {
        result[key] = repairedItems;
        changed = true;
      }
    }
  }
  return { value: result, changed };
}

/**
 * 解析模型给出的参数文本。整段参数被多包了一层 JSON 字符串时（如 "\"{\\\"a\\\":1}\""）
 * 自动再解析一层；其余解析失败交由调用方按原错误处理。
 */
export function parseToolArgumentText(raw: string): unknown {
  let parsed: unknown = JSON.parse(raw);
  for (let round = 0; round < 2 && typeof parsed === "string"; round += 1) {
    const trimmed = parsed.trim();
    if (!/^[{[]/.test(trimmed)) {
      break;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      break;
    }
  }
  return parsed;
}

/**
 * 解析工具名别名并修复参数；无法可靠修复时原样返回，明确缺失的压缩参数禁止重放。
 */
export function repairToolCall(
  toolName: string,
  rawArgs: Record<string, unknown>,
  resolveTool: (name: string) => boolean,
  schemaOf: (name: string) => unknown
): RepairedToolCall {
  const notes: string[] = [];
  let resolvedName = toolName;

  if (!resolveTool(toolName)) {
    const alias = TOOL_NAME_ALIASES.get(toolName);
    if (alias !== undefined && resolveTool(alias)) {
      notes.push(`没有名为 "${toolName}" 的工具，本次已按 "${alias}" 执行；下次请直接调用 "${alias}"。`);
      resolvedName = alias;
    }
  }

  const repaired = repairObject(rawArgs, schemaOf(resolvedName), 0);
  if (repaired.changed) {
    notes.push("部分参数的类型或字段名与工具定义不符，本次已自动纠正；下次请按工具定义的字段名和类型传参。");
  }
  return { toolName: resolvedName, args: repaired.value, notes };
}
