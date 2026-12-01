import {
  CommandRegistryKey,
  PLUGIN_API_VERSION,
  ToolRegistryKey
} from "lincode/sdk";

export function createPlugin() {
  return {
    id: "hello-npm",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [CommandRegistryKey],
    provides: [],

    validateConfig(raw) {
      const r = typeof raw === "object" && raw !== null ? raw : {};
      const greeting = typeof r.greeting === "string" && r.greeting.trim() !== ""
        ? r.greeting.trim()
        : "Hello from standalone npm plugin!";
      return { greeting };
    },

    activate(ctx, config) {
      const tools = ctx.get(ToolRegistryKey);
      const commands = ctx.getOptional(CommandRegistryKey);

      ctx.onDispose(
        tools.register({
          name: "hello_npm_plugin",
          description: "来自独立 npm 包插件示例的只读问候工具。",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "可选接收者名称" }
            },
            required: [],
            additionalProperties: false
          },
          async execute(args) {
            const target = typeof args.name === "string" && args.name.trim() !== ""
              ? args.name.trim()
              : "LinCode";
            return `${config.greeting} (${target})`;
          }
        })
      );

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "hello-npm",
            description: "触发独立 npm 插件问候输出",
            usage: "/hello-npm [name]",
            execute(cmdCtx) {
              const target = cmdCtx.args[0] ?? "LinCode";
              cmdCtx.io.info(`${config.greeting} (${target})`);
            }
          })
        );
      }
    }
  };
}

export default createPlugin;
