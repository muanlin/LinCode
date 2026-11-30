/**
 * LinCode - 插件构建辅助插件 (plugin-builder)
 *
 * 为 Build 模式（以及大模型/工具）提供符合 LinCode 契约的插件脚手架与协议查询工具：
 * 1. inspect_plugin_contracts：查询当前插件 API 版本、ServiceKey 清单、DSH 兼容映射与构建规范（只读）。
 * 2. scaffold_plugin：在工作区安全路径内生成符合 src/sdk.ts 或 DSH 风格的插件模板（需 Build 模式）。
 */

import { access, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  PluginManagerKey,
  TaskPlanServiceKey,
  ToolRegistryKey
} from "../contracts/services.ts";
import { validatePluginFile } from "../runtime/plugin-validator.ts";
import { buildFileDiffPreview } from "../tools/diff.ts";
import { resolveSafeWritePath } from "../tools/path-guard.ts";

const LINCODE_SDK_ABS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "sdk.ts"
);

export interface PluginBuilderConfig {
  rootDir: string;
}

const CONTRACT_SUMMARY = {
  apiVersion: PLUGIN_API_VERSION,
  sdkEntry: "src/sdk.ts",
  guideDoc: "docs/PLUGIN_BUILDING_GUIDE.md",
  serviceKeys: [
    { key: "ModelProviderKey", id: "model.provider", dshNames: ["model", "llm", "modelProvider"] },
    { key: "ModelSwitcherKey", id: "model.switcher", dshNames: ["modelSwitcher", "model.switcher"] },
    { key: "ToolRegistryKey", id: "tool.registry", dshNames: ["tools", "toolRegistry"] },
    { key: "ToolExecutorKey", id: "tool.executor", dshNames: ["toolExecutor"] },
    { key: "PolicyServiceKey", id: "policy.service", dshNames: ["policy"] },
    { key: "ApprovalPortKey", id: "approval.port", dshNames: ["approval"] },
    { key: "SessionServiceKey", id: "session.service", dshNames: ["session"] },
    { key: "SessionManagerKey", id: "session.manager", dshNames: ["sessions", "sessionManager"] },
    { key: "CommandRegistryKey", id: "command.registry", dshNames: ["commands", "commandRegistry"] },
    { key: "DialogServiceKey", id: "ui.dialog", dshNames: ["dialog", "modal"] },
    { key: "ContextBuilderKey", id: "context.builder", dshNames: ["context"] },
    { key: "AgentRunnerKey", id: "agent.runner", dshNames: ["agent", "agentRunner"] },
    { key: "ModeServiceKey", id: "runtime.mode", dshNames: ["mode", "runtime.mode"] },
    { key: "PermissionServiceKey", id: "permission.service", dshNames: ["permission", "permission.service"] },
    { key: "TaskPlanServiceKey", id: "task.plan", dshNames: ["plan", "task.plan"] },
    { key: "SandboxServiceKey", id: "sandbox.service", dshNames: ["sandbox", "sandbox.service"] },
    { key: "TrajectoryServiceKey", id: "agent.trajectory", dshNames: ["trajectory", "agent.trajectory"] },
    { key: "PluginManagerKey", id: "plugin.manager", dshNames: ["plugins", "pluginManager", "plugin.manager"] }
  ],
  pluginStyles: {
    native: "export default function createPlugin(): PluginDefinition { id, version, apiVersion: PLUGIN_API_VERSION, requires, optionalRequires, provides, validateConfig, activate(ctx, config) }",
    dsh: "export const name = '...'; export const inject = ['tools']; export function apply(ctx, config) { ctx.effect(...); }"
  }
};

function toPosixImport(fromDir: string, sdkAbsPath: string): string {
  let rel = relative(fromDir, sdkAbsPath).replace(/\\/g, "/");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

function toSafeIdentifier(pluginId: string): string {
  const cleaned = pluginId.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 && !/^[0-9]/.test(cleaned) ? cleaned : `plugin_${cleaned}`;
}

function renderNativeTemplate(
  pluginId: string,
  kind: "tool" | "command" | "service",
  sdkImportPath: string,
  description: string
): string {
  const fnName = `create_${toSafeIdentifier(pluginId)}_plugin`;
  if (kind === "command") {
    return `import {
  CommandRegistryKey,
  PLUGIN_API_VERSION,
  type PluginDefinition
} from "${sdkImportPath}";

export default function ${fnName}(): PluginDefinition {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [CommandRegistryKey],

    activate(ctx) {
      const commands = ctx.get(CommandRegistryKey);
      ctx.onDispose(
        commands.register({
          name: "/${pluginId}",
          description: ${JSON.stringify(description)},
          usage: "/${pluginId} [arg]",
          execute(cmdCtx) {
            cmdCtx.io.info(\`[${pluginId}] 收到参数: \${cmdCtx.rawArgs || "(无)"}\`);
          }
        })
      );
    }
  };
}
`;
  }

  if (kind === "service") {
    return `import {
  PLUGIN_API_VERSION,
  defineServiceKey,
  type PluginDefinition
} from "${sdkImportPath}";

export interface CustomService {
  ping(): string;
}

export const CustomServiceKey = defineServiceKey<CustomService>("custom.${pluginId}");

export default function ${fnName}(): PluginDefinition {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [CustomServiceKey],

    activate(ctx) {
      ctx.provide(CustomServiceKey, {
        ping: () => "pong"
      });
    }
  };
}
`;
  }

  const toolName = toSafeIdentifier(pluginId);
  return `import {
  PLUGIN_API_VERSION,
  ToolRegistryKey,
  type PluginDefinition
} from "${sdkImportPath}";

export default function ${fnName}(): PluginDefinition {
  return {
    id: ${JSON.stringify(pluginId)},
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(
        registry.register({
          name: ${JSON.stringify(toolName)},
          description: ${JSON.stringify(description)},
          parameters: {
            type: "object",
            properties: {
              input: { type: "string", description: "输入文本" }
            },
            required: ["input"],
            additionalProperties: false
          },
          async execute(args) {
            const input = args["input"];
            if (typeof input !== "string") {
              throw new Error("参数校验失败: input 必须是字符串");
            }
            return \`[${pluginId}] \${input}\`;
          }
        })
      );
    }
  };
}
`;
}

function renderDshTemplate(
  pluginId: string,
  kind: "tool" | "command" | "service",
  sdkImportPath: string,
  description: string
): string {
  if (kind === "command") {
    return `import { defineTool, type DshContext } from "${sdkImportPath}";

export const name = ${JSON.stringify(pluginId)};
export const inject = ["commands"] as const;

export function apply(ctx: DshContext): void {
  ctx.effect(() =>
    ctx.commands.register({
      name: "/${pluginId}",
      description: ${JSON.stringify(description)},
      usage: "/${pluginId} [arg]",
      execute(cmdCtx) {
        cmdCtx.io.info(\`[${pluginId}] 收到参数: \${cmdCtx.rawArgs || "(无)"}\`);
      }
    })
  );
}

void defineTool;
`;
  }

  if (kind === "service") {
    return `import type { DshContext } from "${sdkImportPath}";

export const name = ${JSON.stringify(pluginId)};
export const provide = ["custom.${pluginId}"] as const;

export function apply(ctx: DshContext): void {
  ctx.set("custom.${pluginId}", {
    ping: () => "pong"
  });
}
`;
  }

  const toolName = toSafeIdentifier(pluginId);
  return `import { defineTool, type DshContext } from "${sdkImportPath}";

export const name = ${JSON.stringify(pluginId)};
export const inject = ["tools"] as const;

export function apply(ctx: DshContext): void {
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: ${JSON.stringify(toolName)},
        description: ${JSON.stringify(description)},
        parameters: {
          type: "object",
          properties: {
            input: { type: "string", description: "输入文本" }
          },
          required: ["input"],
          additionalProperties: false
        },
        async execute(args) {
          const input = args["input"];
          if (typeof input !== "string") {
            throw new Error("参数校验失败: input 必须是字符串");
          }
          return \`[${pluginId}] \${input}\`;
        }
      })
    )
  );
}
`;
}

async function resolveSdkImportSpecifier(realRoot: string, targetFile: string): Promise<string> {
  const localSdk = resolve(realRoot, "src/sdk.ts");
  try {
    await access(localSdk);
    return toPosixImport(dirname(targetFile), localSdk);
  } catch {
    return pathToFileURL(LINCODE_SDK_ABS).href;
  }
}

function summarizeDiffCounts(diffLines: readonly string[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diffLines) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removed += 1;
    }
  }
  return { added, removed };
}

export function createPluginBuilderPlugin(): PluginDefinition<PluginBuilderConfig> {
  return {
    id: "plugin-builder",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [PluginManagerKey, TaskPlanServiceKey],

    validateConfig(raw: unknown): PluginBuilderConfig {
      if (typeof raw === "object" && raw !== null && "rootDir" in raw) {
        const rootDir = (raw as { rootDir: unknown }).rootDir;
        if (typeof rootDir === "string" && rootDir.trim() !== "") {
          return { rootDir };
        }
      }
      return { rootDir: process.cwd() };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const pluginManager = ctx.getOptional(PluginManagerKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);

      ctx.onDispose(
        registry.register({
          name: "inspect_plugin_contracts",
          description:
            "查询 LinCode 插件契约、PLUGIN_API_VERSION、可用 ServiceKey、DSH 兼容映射与构建规范（只读）。",
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: false
          },
          async execute(): Promise<string> {
            return JSON.stringify(CONTRACT_SUMMARY, null, 2);
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "validate_plugin",
          description:
            "对工作区内的插件文件执行路径安全、隔离边界、TypeScript 类型检查与模块契约校验（只读）。",
          parameters: {
            type: "object",
            properties: {
              targetPath: {
                type: "string",
                description: "相对于工作区的插件文件路径，例如 .lincode/plugins/my-tool.ts"
              },
              pluginId: {
                type: "string",
                description: "可选插件 ID（默认取文件名）"
              },
              config: {
                type: "object",
                description: "可选插件配置对象，用于校验 validateConfig"
              },
              skipTypecheck: {
                type: "boolean",
                description: "是否跳过 tsc 类型检查（默认 false）"
              }
            },
            required: ["targetPath"],
            additionalProperties: false
          },
          async execute(args): Promise<string> {
            const rawPath = args["targetPath"];
            if (typeof rawPath !== "string" || rawPath.trim() === "") {
              throw new Error("参数校验失败: targetPath 必须是非空字符串");
            }
            const pluginId =
              typeof args["pluginId"] === "string" && args["pluginId"].trim() !== ""
                ? args["pluginId"].trim()
                : undefined;

            const result = await validatePluginFile({
              rootDir: config.rootDir,
              targetPath: rawPath.trim(),
              pluginId,
              config: args["config"],
              skipTypecheck: args["skipTypecheck"] === true,
              existingPlugins: pluginManager?.listPlugins()
            });
            return JSON.stringify(result, null, 2);
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "mount_plugin",
          description:
            "校验并热挂载（或事务性热重载）工作区插件文件到当前运行中的 LinCode，无需重启即可生效（需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              targetPath: {
                type: "string",
                description: "相对于工作区的插件文件路径，例如 .lincode/plugins/my-tool.ts"
              },
              pluginId: {
                type: "string",
                description: "可选插件 ID（默认取文件名）"
              },
              config: {
                type: "object",
                description: "可选传给插件 validateConfig / activate 的配置对象"
              },
              skipTypecheck: {
                type: "boolean",
                description: "是否跳过 tsc 类型检查（默认 false）"
              }
            },
            required: ["targetPath"],
            additionalProperties: false
          },
          async execute(args): Promise<string> {
            if (!pluginManager) {
              throw new Error("未装配 plugin-manager 服务，无法在运行时热挂载插件");
            }
            const rawPath = args["targetPath"];
            if (typeof rawPath !== "string" || rawPath.trim() === "") {
              throw new Error("参数校验失败: targetPath 必须是非空字符串");
            }
            const pluginId =
              typeof args["pluginId"] === "string" && args["pluginId"].trim() !== ""
                ? args["pluginId"].trim()
                : undefined;

            const validation = await validatePluginFile({
              rootDir: config.rootDir,
              targetPath: rawPath.trim(),
              pluginId,
              config: args["config"],
              skipTypecheck: args["skipTypecheck"] === true,
              existingPlugins: pluginManager.listPlugins()
            });

            if (!validation.valid) {
              throw new Error(
                `插件校验未通过，已阻止热挂载:\n${validation.errors.join("\n")}`
              );
            }

            const record = await pluginManager.mountExternalPlugin({
              id: validation.pluginId,
              modulePath: validation.relPath,
              config: args["config"],
              reloadIfExists: true
            });

            return JSON.stringify(
              {
                mounted: true,
                id: record.id,
                version: record.version,
                state: record.state,
                provides: record.provides,
                requires: record.requires,
                missingRequires: record.missingRequires,
                tools: record.tools ?? [],
                typecheck: validation.typecheck,
                warnings: validation.warnings,
                message: `插件 '${record.id}' 已校验并热挂载生效（当前状态: ${record.state}）。`
              },
              null,
              2
            );
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "scaffold_plugin",
          description:
            "在工作区安全路径内生成符合 LinCode 契约的插件脚手架（支持 native 与 dsh 风格，可选 autoMount 直接校验并热挂载，需 Build 模式）。",
          parameters: {
            type: "object",
            properties: {
              targetPath: {
                type: "string",
                description: "相对于工作区的输出文件路径，例如 .lincode/plugins/my-tool.ts"
              },
              pluginId: {
                type: "string",
                description: "插件唯一 ID，例如 my-tool"
              },
              style: {
                type: "string",
                description: "插件格式：native（默认）或 dsh"
              },
              kind: {
                type: "string",
                description: "插件类型：tool（默认）、command 或 service"
              },
              description: {
                type: "string",
                description: "插件或工具的功能描述"
              },
              overwrite: {
                type: "boolean",
                description: "目标文件已存在时是否允许覆盖（默认 false）"
              },
              autoMount: {
                type: "boolean",
                description: "生成并校验通过后是否立即热挂载生效（默认 false）"
              },
              skipTypecheck: {
                type: "boolean",
                description: "autoMount 时是否跳过 tsc 类型检查（默认 false）"
              }
            },
            required: ["targetPath", "pluginId"],
            additionalProperties: false
          },
          async execute(args): Promise<string> {
            const rawPath = args["targetPath"];
            const rawId = args["pluginId"];
            if (typeof rawPath !== "string" || rawPath.trim() === "") {
              throw new Error("参数校验失败: targetPath 必须是非空字符串");
            }
            if (typeof rawId !== "string" || !/^[a-z0-9][a-z0-9-_]*$/i.test(rawId.trim())) {
              throw new Error("参数校验失败: pluginId 必须由字母、数字、连字符或下划线组成");
            }

            const pluginId = rawId.trim();
            const style = args["style"] === "dsh" ? "dsh" : "native";
            const kind =
              args["kind"] === "command" || args["kind"] === "service" ? args["kind"] : "tool";
            const description =
              typeof args["description"] === "string" && args["description"].trim() !== ""
                ? args["description"].trim()
                : `自定义插件 ${pluginId}`;
            const overwrite = args["overwrite"] === true;
            const autoMount = args["autoMount"] === true;
            const skipTypecheck = args["skipTypecheck"] === true;

            const realRoot = await realpath(config.rootDir);
            const targetFile = await resolveSafeWritePath(config.rootDir, rawPath);
            const relPath = relative(realRoot, targetFile).replace(/\\/g, "/");

            let existed = false;
            try {
              await access(targetFile);
              existed = true;
            } catch (err: unknown) {
              if (err instanceof Error && !("code" in err && err.code === "ENOENT")) {
                throw err;
              }
            }

            if (existed && !overwrite) {
              throw new Error(`目标文件 '${rawPath}' 已存在；如需覆盖请传入 overwrite: true`);
            }

            const sdkImportPath = await resolveSdkImportSpecifier(realRoot, targetFile);
            const source =
              style === "dsh"
                ? renderDshTemplate(pluginId, kind, sdkImportPath, description)
                : renderNativeTemplate(pluginId, kind, sdkImportPath, description);

            const diffLines = taskPlan
              ? await buildFileDiffPreview(config.rootDir, rawPath, source)
              : [];

            await mkdir(dirname(targetFile), { recursive: true });
            await writeFile(targetFile, source, "utf-8");

            if (taskPlan) {
              if (!existed) {
                taskPlan.recordCreatedPath?.(relPath);
              }
              const counts = summarizeDiffCounts(diffLines);
              taskPlan.recordFileChange({
                path: relPath,
                kind: existed ? "write" : "create",
                addedLines: counts.added,
                removedLines: counts.removed,
                diffLines
              });
            }

            if (autoMount) {
              if (!pluginManager) {
                throw new Error(
                  `已生成 '${rawPath}'，但当前未装配 plugin-manager 服务，无法 autoMount`
                );
              }
              const validation = await validatePluginFile({
                rootDir: config.rootDir,
                targetPath: relPath,
                pluginId,
                skipTypecheck,
                existingPlugins: pluginManager.listPlugins()
              });
              if (!validation.valid) {
                throw new Error(
                  `已生成 '${rawPath}'，但契约校验未通过:\n${validation.errors.join("\n")}`
                );
              }
              const record = await pluginManager.mountExternalPlugin({
                id: validation.pluginId,
                modulePath: validation.relPath,
                reloadIfExists: true
              });

              return JSON.stringify(
                {
                  created: relPath,
                  pluginId: record.id,
                  style,
                  kind,
                  mounted: true,
                  state: record.state,
                  tools: record.tools ?? [],
                  typecheck: validation.typecheck,
                  warnings: validation.warnings,
                  message: `已生成并热挂载插件 '${record.id}'（状态: ${record.state}），无需重启即可使用。`
                },
                null,
                2
              );
            }

            return JSON.stringify(
              {
                created: relPath,
                pluginId,
                style,
                kind,
                mounted: false,
                configSnippet: { id: pluginId, modulePath: relPath },
                nextSteps: [
                  `如需定制逻辑，可用 edit_file / write_file 编辑 '${relPath}'`,
                  `调用 validate_plugin 校验类型与契约，再调用 mount_plugin 热挂载立即生效`
                ]
              },
              null,
              2
            );
          }
        })
      );
    }
  };
}
