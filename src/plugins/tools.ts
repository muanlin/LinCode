/**
 * LinCode - 工具注册与统一执行流水线插件 (tools)
 *
 * 依赖 PolicyServiceKey，提供 ToolRegistryKey 与 ToolExecutorKey。
 * 所有工具调用必须经过统一流水线：查表 -> 参数 JSON 校验 -> 策略评估 -> 超时执行。
 */

import { PLUGIN_API_VERSION, definePlugin, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentGuardRegistryKey,
  type AgentGuard,
  HookServiceKey,
  PolicyServiceKey,
  SessionServiceKey,
  type SessionService,
  ToolExecutorKey,
  ToolRegistryKey,
  type ToolExecutor,
  type ToolRegistry
} from "../contracts/services.ts";
import type { ContentPart, ModelToolSpec } from "../contracts/model.ts";
import type {
  ToolBusinessOutcome,
  ToolArtifact,
  ToolCall,
  ToolDefinition,
  ToolResult,
  ToolRichOutput
} from "../contracts/tool.ts";
import { ToolOutcomeError } from "../contracts/tool.ts";
import { validateToolArguments } from "../tools/schema-validator.ts";
import { parseToolArgumentText, repairToolCall, TOOL_NAME_ALIASES } from "../tools/arg-repair.ts";
import { createSecretRedactor } from "../tools/secret-redact.ts";

export interface ToolsPluginConfig {
  toolTimeoutMs: number;
  maxOutputChars: number;
  /** 是否把工具输出中出现的密钥值替换为占位符（默认开启） */
  redactSecrets: boolean;
  /** 是否修复工具别名与轻微的参数格式错误（默认开启） */
  repairArguments: boolean;
}

const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_CHARS = 48_000;
const MAX_INLINE_ARTIFACT_CHARS = 2 * 1024 * 1024; // 2 MiB per inline artifact
const MAX_STORED_OUTPUT_CHARS = 8 * 1024 * 1024;
const MAX_STORED_OUTPUT_TOTAL_CHARS = 32 * 1024 * 1024;

function isToolRichOutput(value: unknown): value is ToolRichOutput {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { output?: unknown }).output === "string"
  );
}

function readBusinessOutcome(value: unknown): ToolBusinessOutcome | undefined {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, "outcome")) {
    return undefined;
  }
  const raw = (value as { outcome?: unknown }).outcome;
  if (
    typeof raw !== "object" ||
    raw === null ||
    (raw as { version?: unknown }).version !== 1 ||
    !["succeeded", "failed", "unknown"].includes(String((raw as { status?: unknown }).status)) ||
    ("stateChanged" in raw && typeof raw.stateChanged !== "boolean") ||
    ("stopToolCalls" in raw && typeof raw.stopToolCalls !== "boolean") ||
    !["safe", "correct-input", "approval-required", "verify-first", "do-not-replay"].includes(
      String((raw as { retryAdvice?: unknown }).retryAdvice)
    ) ||
    ((raw as { message?: unknown }).message !== undefined &&
      typeof (raw as { message?: unknown }).message !== "string")
  ) {
    throw new Error("工具返回了不受支持或格式错误的 outcome (expected version 1)");
  }
  return raw as ToolBusinessOutcome;
}

function sanitizeArtifacts(
  artifacts: readonly ToolArtifact[] | undefined
): readonly ToolArtifact[] | undefined {
  if (!artifacts || artifacts.length === 0) {
    return undefined;
  }
  return artifacts.map((item) => {
    if (typeof item.content === "string" && item.content.length > MAX_INLINE_ARTIFACT_CHARS) {
      return {
        ...item,
        content: item.content.slice(0, MAX_INLINE_ARTIFACT_CHARS)
      };
    }
    return item;
  });
}

function truncateToolOutput(output: string, maxChars: number): string {
  if (output.length <= maxChars) {
    return output;
  }
  // 保留头部结构与尾部关键报错/测试总结（55% 头 + 45% 尾），避免传统尾部截断丢失根因
  const notice = `\n...[输出已截断（保留头尾），原长 ${output.length} 字符，上限 ${maxChars} 字符]...\n`;
  const usable = Math.max(0, maxChars - notice.length);
  if (usable < 200) {
    return `${output.slice(0, usable)}${notice}`;
  }
  const headChars = Math.floor(usable * 0.55);
  const tailChars = usable - headChars;
  return `${output.slice(0, headChars)}${notice}${output.slice(output.length - tailChars)}`;
}

async function executeWithAbortRace(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string | ToolRichOutput> {
  if (signal?.aborted) {
    throw new Error("工具执行已取消");
  }

  const useTimeout = !tool.interactive && timeoutMs > 0;
  const timeoutSignal = useTimeout ? AbortSignal.timeout(timeoutMs) : undefined;
  const combined =
    signal && timeoutSignal
      ? AbortSignal.any([signal, timeoutSignal])
      : (signal ?? timeoutSignal);

  return await new Promise<string | ToolRichOutput>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(
        new Error(
          timeoutSignal?.aborted
            ? `工具 '${tool.name}' 执行超时 (${timeoutMs}ms)`
            : `工具 '${tool.name}' 执行已取消`
        )
      );
    };

    combined?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(
        (): Promise<string | ToolRichOutput> =>
          tool.executeRich ? tool.executeRich(args, combined) : tool.execute(args, combined)
      )
      .then((res) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(res);
      })
      .catch((err: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(err);
      })
      .finally(() => {
        combined?.removeEventListener("abort", onAbort);
      });
  });
}

function parseArgs(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseToolArgumentText(raw);
  } catch (err: unknown) {
    const trimmed = raw.trim();
    const looksTruncated =
      trimmed.length > 0 && (!trimmed.endsWith("}") || /Unexpected end of JSON|Unterminated string/i.test(String(err)));
    if (looksTruncated) {
      throw new Error(
        `工具参数不是合法的 JSON（疑似输出截断，已接收 ${raw.length} 字符）。未执行。请按定义缩小单批输入并重新传入完整 JSON，不要重放残缺参数。`
      );
    }
    throw new Error("工具参数不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("工具参数根节点必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export function createToolsPlugin(): PluginDefinition<ToolsPluginConfig> {
  return definePlugin({
    id: "tools",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "工具执行流水线",
    description: "统一负责工具注册、参数修复校验、审批、超时与脱敏。",
    category: "core",
    requires: [PolicyServiceKey],
    optionalRequires: [HookServiceKey],
    provides: [ToolRegistryKey, ToolExecutorKey, AgentGuardRegistryKey],

    validateConfig(raw: unknown): ToolsPluginConfig {
      let toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS;
      let maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS;
      if (typeof raw === "object" && raw !== null) {
        const r = raw as Record<string, unknown>;
        if (typeof r["toolTimeoutMs"] === "number" && r["toolTimeoutMs"] > 0) {
          toolTimeoutMs = r["toolTimeoutMs"];
        }
        if (typeof r["maxOutputChars"] === "number" && r["maxOutputChars"] > 0) {
          maxOutputChars = Math.floor(r["maxOutputChars"]);
        }
      }
      const redactSecrets =
        typeof raw === "object" && raw !== null && (raw as Record<string, unknown>)["redactSecrets"] === false
          ? false
          : true;
      const repairArguments =
        typeof raw === "object" && raw !== null && (raw as Record<string, unknown>)["repairArguments"] === false
          ? false
          : true;
      return { toolTimeoutMs, maxOutputChars, redactSecrets, repairArguments };
    },

    activate(ctx, config) {
      const policy = ctx.get(PolicyServiceKey);
      const hooks = ctx.getOptional(HookServiceKey);
      const guards = new Set<AgentGuard>();
      ctx.provide(AgentGuardRegistryKey, {
        register(guard) {
          guards.add(guard);
          return () => { guards.delete(guard); };
        },
        async handoff(reason) {
          const active = [...guards].filter(guard => guard.pending());
          if (!active.length || active.some(guard => !guard.handoff)) return;
          const reports = await Promise.all(active.map(guard => guard.handoff!(reason)));
          if (reports.every(report => report?.trim())) return reports.join("\n\n");
          return undefined;
        },
        pending() {
          for (const guard of guards) {
            const reason = guard.pending();
            if (reason) return reason;
          }
          return undefined;
        }
      });
      const map = new Map<string, ToolDefinition>();
      const outputReferences = new Map<string, string>();
      const redactor = config.redactSecrets ? createSecretRedactor(process.env) : undefined;
      let outputReferenceSequence = 0;
      let storedOutputChars = 0;

      let activeSession: SessionService | undefined;
      ctx.inject([SessionServiceKey], (subCtx) => {
        activeSession = subCtx.get(SessionServiceKey);
        return () => { activeSession = undefined; };
      });
      const notifyToolResult = (payload: {
        callId: string;
        toolName: string;
        args: Record<string, unknown>;
        ok: boolean;
        executed: boolean;
      }): Promise<void> => {
        const sid = activeSession?.getSessionId?.();
        return ctx.emit("agent:tool:result", sid ? { ...payload, sessionId: sid } : payload).catch((emitErr: unknown) => {
          ctx.logger.warn(`派发 agent:tool:result 事件失败: ${emitErr instanceof Error ? emitErr.message : String(emitErr)}`);
        });
      };

      const storeOutputReference = (content: string): string | undefined => {
        if (
          content.length === 0 ||
          content.length > MAX_STORED_OUTPUT_CHARS ||
          storedOutputChars + content.length > MAX_STORED_OUTPUT_TOTAL_CHARS
        ) {
          return undefined;
        }
        const reference = `tool-output-${++outputReferenceSequence}`;
        outputReferences.set(reference, content);
        storedOutputChars += content.length;
        return reference;
      };

      const registry: ToolRegistry = {
        maxOutputChars: config.maxOutputChars,
        register(tool: ToolDefinition): Disposer {
          if (map.has(tool.name)) {
            throw new Error(`工具 '${tool.name}' 已注册，禁止重复注册`);
          }
          map.set(tool.name, tool);
          let removed = false;
          return () => {
            if (removed) {
              return;
            }
            removed = true;
            if (map.get(tool.name) === tool) {
              map.delete(tool.name);
            }
          };
        },

        list(): ToolDefinition[] {
          return Array.from(map.values());
        },

        listSpecs(): ModelToolSpec[] {
          return Array.from(map.values()).map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters
          }));
        },

        get(name: string): ToolDefinition | undefined {
          return map.get(name);
        }
      };

      ctx.onDispose(
        registry.register({
          name: "discover_tools",
          description: "按工具名或空格分隔的关键词查找已注册工具，优先返回完整匹配和命中关键词较多的结果。",
          parameters: {
            type: "object",
            properties: { query: { type: "string", description: "要查找的能力或工具关键词" } },
            required: ["query"],
            additionalProperties: false
          },
          metadata: {
            readOnly: true,
            category: "core",
            presentation: {
              visibility: "plumbing",
              category: "search",
              label: "检索可用工具",
              targetKeys: ["query"]
            }
          },
          async execute(args) {
            const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : "";
            if (query === "") {
              throw new Error("参数校验失败: query 必须是非空字符串");
            }
            const terms = [...new Set(query.split(/[\s,，、]+/u).filter(Boolean))];
            const tools = registry.list();
            const exact = tools.filter((tool) => terms.includes(tool.name.toLowerCase()));
            const matches = (exact.length ? exact : tools)
              .map((tool) => {
                const name = tool.name.toLowerCase();
                const text = `${name}\n${tool.description}\n${tool.metadata?.category ?? ""}\n${tool.metadata?.group?.id ?? ""} ${tool.metadata?.group?.label ?? ""} ${tool.metadata?.shortDescription ?? ""}`.toLowerCase();
                const score = name === query ? terms.length + 2 : text.includes(query) ? terms.length + 1
                  : terms.filter((term) => text.includes(term)).length;
                return { tool, score };
              })
              .filter(({ score }) => score > 0)
              .sort((a, b) => b.score - a.score)
              .slice(0, 20)
              .map(({ tool }) => ({
                name: tool.name,
                description: tool.description,
                category: tool.metadata?.category ?? "plugin"
              }));
            return JSON.stringify(matches);
          }
        })
      );
      ctx.onDispose(
        registry.register({
          name: "read_tool_output",
          description: "按引用和字符偏移分块取回被摘要的完整工具输出或文本产物。",
          parameters: {
            type: "object",
            properties: {
              reference: { type: "string" },
              offset: { type: "number", description: "从 0 开始的字符偏移，默认 0" },
              length: { type: "number", description: "读取字符数，默认不超过本次工具输出上限" }
            },
            required: ["reference"],
            additionalProperties: false
          },
          metadata: {
            readOnly: true,
            category: "core",
            presentation: {
              visibility: "plumbing",
              category: "search",
              label: "读取工具分段输出",
              targetKeys: ["reference"]
            }
          },
          async execute(args) {
            const reference = typeof args["reference"] === "string" ? args["reference"] : "";
            const content = outputReferences.get(reference);
            if (content === undefined) {
              throw new Error(`未找到工具输出引用 '${reference}'（可能不存在或已卸载）`);
            }
            const offset = typeof args["offset"] === "number" && args["offset"] >= 0
              ? Math.floor(args["offset"])
              : 0;
            const requestedLength = typeof args["length"] === "number" && args["length"] > 0
              ? Math.floor(args["length"])
              : config.maxOutputChars;
            const header = `引用 ${reference} · 字符 ${offset}-`;
            const length = Math.min(
              requestedLength,
              Math.max(0, config.maxOutputChars - header.length - String(content.length).length - 12)
            );
            const end = Math.min(content.length, offset + length);
            return `引用 ${reference} · 字符 ${offset}-${end}/${content.length}\n${content.slice(offset, end)}`;
          }
        })
      );
      ctx.onDispose(() => {
        outputReferences.clear();
        storedOutputChars = 0;
      });

      const executor: ToolExecutor = {
        async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
          let tool = map.get(call.name);
          if (!tool && config.repairArguments) {
            // 模型沿用了其他 Agent 的工具名：在原名未注册时按别名解析
            const alias = TOOL_NAME_ALIASES.get(call.name);
            if (alias !== undefined && map.has(alias)) {
              tool = map.get(alias);
            }
          }
          if (!tool) {
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              output: `错误: 未知工具 '${call.name}'`,
              executed: false,
              outcome: {
                version: 1,
                category: "execution",
                status: "failed",
                retryAdvice: "correct-input"
              }
            };
          }

          let parsedArgs: Record<string, unknown> | undefined;
          let policyAllowed = false;
          let executionStarted = false;
          let repairNotes: readonly string[] = [];
          let effectiveToolName = call.name;
          try {
            let args = parseArgs(call.rawArguments);
            parsedArgs = args;
            if (config.repairArguments) {
              const repaired = repairToolCall(
                call.name,
                args,
                (name) => map.has(name),
                (name) => map.get(name)?.parameters
              );
              args = repaired.args;
              parsedArgs = args;
              repairNotes = repaired.notes;
              effectiveToolName = repaired.toolName;
              if (repaired.toolName !== call.name) {
                tool = map.get(repaired.toolName) ?? tool;
              }
            }
            validateToolArguments(tool.parameters, args);
            const decision = await policy.evaluate(effectiveToolName, args, signal);
            if (decision.decision === "deny") {
              return {
                callId: call.id,
                toolName: call.name,
                ok: false,
                output: decision.reason ?? `策略拒绝执行工具 '${call.name}'`,
                executed: false,
                outcome: {
                  version: 1,
                  category: "policy",
                  status: "failed",
                  retryAdvice: "approval-required",
                  ...(decision.reason ? { message: decision.reason } : {})
                }
              };
            }
            policyAllowed = true;

            if (hooks) {
              const preOutcome = await hooks.runPreToolUse(
                { callId: call.id, toolName: effectiveToolName, args },
                signal
              );
              if (!preOutcome.allow) {
                return {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output: preOutcome.reason ?? `PreToolUse 钩子拦截工具 '${call.name}'`,
                  executed: false,
                  outcome: {
                    version: 1,
                    category: "policy",
                    status: "failed",
                    retryAdvice: "approval-required",
                    ...(preOutcome.reason ? { message: preOutcome.reason } : {})
                  }
                };
              }
            }

            for (const guard of guards) {
              const reason = await guard.beforeTool(effectiveToolName, structuredClone(args));
              if (reason) return {
                callId: call.id, toolName: call.name, ok: false, executed: false, output: reason,
                outcome: { version: 1, category: "business", status: "failed", retryAdvice: "correct-input", message: reason }
              };
            }
            executionStarted = true;
            const rawResult = await executeWithAbortRace(tool, args, config.toolTimeoutMs, signal);
            const richOutput = isToolRichOutput(rawResult) ? rawResult : undefined;
            const businessOutcome = readBusinessOutcome(rawResult);
            let rawOutput =
              richOutput?.output ?? (typeof rawResult === "string" ? rawResult : undefined);
            if (rawOutput === undefined) {
              throw new Error("工具返回了不受支持的输出格式");
            }
            rawOutput = redactor ? redactor(rawOutput) : rawOutput;
            const artifactReferenceLines = (richOutput?.artifacts ?? []).map((artifact) => {
              const reference =
                artifact.content !== undefined ? storeOutputReference(artifact.content) : undefined;
              return `- ${artifact.title} (${artifact.id})${
                reference ? ` · 完整内容引用: ${reference}` : ""
              }${artifact.path ? ` · 文件: ${artifact.path}` : ""}`;
            });
            const artifacts = richOutput ? sanitizeArtifacts(richOutput.artifacts) : undefined;
            const contentParts: readonly ContentPart[] | undefined =
              richOutput?.contentParts && richOutput.contentParts.length > 0
                ? richOutput.contentParts
                : undefined;

            const outputReference =
              rawOutput.length > config.maxOutputChars
                ? storeOutputReference(rawOutput)
                : undefined;
            let output: string;
            if (outputReference) {
              const referenceNote =
                  `\n[输出已截断；完整引用: ${outputReference}，用 read_tool_output 分块回取]`;
              const textBudget = Math.max(0, config.maxOutputChars - referenceNote.length);
                output = truncateToolOutput(rawOutput, textBudget);
              if (output.length + referenceNote.length > config.maxOutputChars) {
                output = output.slice(0, Math.max(0, config.maxOutputChars - referenceNote.length));
              }
              output += referenceNote.slice(0, config.maxOutputChars - output.length);
              output = output.trimEnd();
              if (output.length < referenceNote.length) {
                output = referenceNote.slice(-config.maxOutputChars);
              }
            } else if (rawOutput.length > config.maxOutputChars) {
              output =
                `${truncateToolOutput(rawOutput, Math.max(0, config.maxOutputChars - 48))}` +
                "\n[完整输出未能保留]";
            } else {
              output = truncateToolOutput(rawOutput, config.maxOutputChars);
            }
            if (artifactReferenceLines.length > 0) {
              output += `\n\n[产物引用]\n${artifactReferenceLines.join("\n")}`;
            }
            const businessFailed =
              businessOutcome?.status === "failed" || businessOutcome?.status === "unknown";
            if (hooks) {
              const postOutcome = await hooks.runPostToolUse(
                { callId: call.id, toolName: effectiveToolName, args, ok: !businessFailed, output },
                signal
              );
              if (!postOutcome.allow) {
                return {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output: postOutcome.reason ?? `PostToolUse 钩子拦截工具 '${call.name}'`,
                  executed: true,
                  outcome: {
                    version: 1,
                    category: "policy",
                    status: "failed",
                    retryAdvice: "verify-first",
                    ...(postOutcome.reason ? { message: postOutcome.reason } : {})
                  }
                };
              }
              if (postOutcome.notes && postOutcome.notes.length > 0) {
                output = truncateToolOutput(
                  `${output}\n\n[Hook 提示]\n${postOutcome.notes.join("\n")}`,
                  config.maxOutputChars
                );
              }
            }
            if (artifacts && artifacts.length > 0) {
              const sid = activeSession?.getSessionId?.();
              await ctx.emit("agent:artifact:created", {
                ...(sid ? { sessionId: sid } : {}),
                callId: call.id,
                toolName: call.name,
                artifacts
              });
            }
            // JSON 回执由发现器和业务工作流直接解析。追加文字会破坏协议。
            if (repairNotes.length > 0 && !/^[\s]*[\[{]/.test(output)) {
              output = truncateToolOutput(
                `${output}\n\n[调用纠正]\n${repairNotes.join("\n")}`,
                config.maxOutputChars
              );
            }
            await notifyToolResult({
              callId: call.id,
              toolName: effectiveToolName,
              args,
              ok: !businessFailed,
              executed: true
            });
            return {
              callId: call.id,
              toolName: call.name,
              ok: !businessFailed,
              output,
              executed: true,
              outcome: businessOutcome
                ? {
                    ...businessOutcome,
                    category: "business"
                  }
                : {
                    version: 1,
                    category: "execution",
                    status: "succeeded",
                    retryAdvice: "do-not-replay"
                  },
              ...(outputReference ? { outputReference } : {}),
              ...(artifacts ? { artifacts } : {}),
              ...(contentParts ? { contentParts } : {})
            };
          } catch (err: unknown) {
            const rawMsg = err instanceof Error ? err.message : String(err);
            const msg = redactor ? redactor(rawMsg) : rawMsg;
            if (hooks && policyAllowed && parsedArgs !== undefined) {
              try {
                await hooks.runPostToolUse(
                  { callId: call.id, toolName: effectiveToolName, args: parsedArgs, ok: false, output: msg },
                  signal
                );
              } catch {
                // 工具已失败时忽略非致命 PostToolUse 通知异常
              }
            }
            if (policyAllowed && parsedArgs !== undefined) {
              await notifyToolResult({
                callId: call.id,
                toolName: effectiveToolName,
                args: parsedArgs,
                ok: false,
                executed: executionStarted
              });
            }
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              output: `错误: ${msg}`,
              executed: executionStarted,
              outcome: err instanceof ToolOutcomeError
                ? { ...err.outcome, ...(err.outcome.message ? { message: redactor ? redactor(err.outcome.message) : err.outcome.message } : {}) }
                : {
                    version: 1,
                    category: "execution",
                    status: executionStarted ? "unknown" : "failed",
                    retryAdvice: executionStarted ? "verify-first" : "correct-input",
                    message: msg
                  }
            };
          }
        }
      };

      ctx.provide(ToolRegistryKey, registry);
      ctx.provide(ToolExecutorKey, executor);
    }
  });
}
