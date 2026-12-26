export function stableJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJsonStringify(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function normalizeToolCallSignature(call: { name: string; rawArguments: string }): string {
  const raw = call.rawArguments.trim();
  try {
    const parsed: unknown = JSON.parse(raw);
    return `${call.name}::${stableJsonStringify(parsed)}`;
  } catch {
    return `${call.name}::invalid::${raw}`;
  }
}

export function tryStrictToolCallSignature(call: {
  name: string;
  rawArguments: string;
}): { ok: true; signature: string } | { ok: false; error: string } {
  let args: unknown;
  try {
    args = JSON.parse(call.rawArguments);
  } catch {
    return { ok: false, error: "工具参数必须是合法 JSON 对象: " + call.name };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, error: "工具参数必须是 JSON 对象: " + call.name };
  }
  return { ok: true, signature: call.name + "::" + stableJsonStringify(args) };
}
