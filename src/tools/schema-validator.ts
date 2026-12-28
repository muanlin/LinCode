/**
 * LinCode - 工具参数轻量 JSON Schema 校验
 *
 * 只校验当前工具契约实际使用的结构关键字（type / required / anyOf 必填组合 / additionalProperties / enum / items / 数量与数值范围），
 * 对未识别关键字保持宽松，避免误伤 MCP 或外部插件提供的扩展 schema。
 */

import type { JsonSchemaObject } from "../contracts/tool.ts";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

function validateValue(value: unknown, schema: unknown, path: string): void {
  if (!isObject(schema)) {
    return;
  }

  const declaredType = schema["type"];
  if (typeof declaredType === "string" && !matchesType(value, declaredType)) {
    throw new Error(`参数校验失败: '${path}' 必须是 ${declaredType}，实际为 ${describeValue(value)}`);
  }
  if (
    Array.isArray(declaredType) &&
    declaredType.length > 0 &&
    !declaredType.some((item) => typeof item === "string" && matchesType(value, item))
  ) {
    throw new Error(
      `参数校验失败: '${path}' 类型不匹配，允许 ${declaredType.join(" | ")}，实际为 ${describeValue(value)}`
    );
  }

  if (typeof value === "string" && typeof schema.maxLength === "number" && Array.from(value).length > schema.maxLength)
    throw new Error(`参数校验失败: '${path}' 最多 ${schema.maxLength} 个字符`);
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) throw new Error(`参数校验失败: '${path}' 最小为 ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum) throw new Error(`参数校验失败: '${path}' 最大为 ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) throw new Error(`参数校验失败: '${path}' 至少需要 ${schema.minItems} 项`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) throw new Error(`参数校验失败: '${path}' 最多 ${schema.maxItems} 项，收到 ${value.length} 项，请分批传入`);
  }

  const enumValues = schema["enum"];
  if (
    Array.isArray(enumValues) &&
    enumValues.length > 0 &&
    !enumValues.some((candidate) => Object.is(candidate, value))
  ) {
    throw new Error(
      `参数校验失败: '${path}' 的值不在允许范围内（${enumValues.map(String).join(", ")}）`
    );
  }

  if (isObject(value)) {
    const properties = isObject(schema["properties"]) ? schema["properties"] : {};
    const required = Array.isArray(schema["required"])
      ? schema["required"].filter((item): item is string => typeof item === "string")
      : [];

    const missing = required.filter(key => !Object.hasOwn(value, key));
    if (missing.length) {
      throw new Error(`参数校验失败: 缺少必填字段 '${missing.join("', '")}'（路径 ${missing.map(key => path + '.' + key).join(', ')}，请一次补齐并重传完整参数）`);
    }
    // 只解释由 required 组成的备选字段组，不误判其他插件的完整 JSON Schema 分支。
    const choices = schema.anyOf;
    if (Array.isArray(choices) && choices.length && choices.every((c: unknown) =>
      isObject(c) && Object.keys(c).length === 1 && Array.isArray(c.required) && c.required.every(k => typeof k === "string"))) {
      const groups = choices.map((c: { required: string[] }) => c.required);
      if (!groups.some(group => group.every(key => Object.hasOwn(value, key)))) {
        throw new Error(`参数校验失败: ${path} 需提供 ${groups.map(g => g.join(" + ")).join(" 或 ")}`);
      }
    }

    for (const [key, child] of Object.entries(value)) {
      const childSchema = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (childSchema !== undefined) {
        validateValue(child, childSchema, `${path}.${key}`);
        continue;
      }
      if (schema["additionalProperties"] === false) {
        const allowed = Object.keys(properties);
        const allowedText = allowed.length > 0 ? `（允许字段: ${allowed.join(", ")}）` : "";
        throw new Error(`参数校验失败: 存在未知字段 '${key}'（位置 ${path}）${allowedText}`);
      }
    }
  }

  if (Array.isArray(value)) {
    const items = schema["items"];
    if (Array.isArray(items)) {
      for (let index = 0; index < value.length && index < items.length; index += 1) {
        validateValue(value[index], items[index], `${path}[${index}]`);
      }
    } else if (isObject(items)) {
      for (let index = 0; index < value.length; index += 1) {
        validateValue(value[index], items, `${path}[${index}]`);
      }
    }
  }
}

/**
 * 在策略评估与工具执行之前校验模型传入的参数结构。
 */
export function validateToolArguments(
  schema: JsonSchemaObject,
  args: Record<string, unknown>
): void {
  validateValue(args, schema, "参数");
}
