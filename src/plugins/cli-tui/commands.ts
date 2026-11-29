/**
 * LinCode Official Plugin (cli-tui) - 内置斜杠命令处理器
 */

import os from "node:os";
import { resolve } from "node:path";
import { PLUGIN_API_VERSION } from "../../contracts/plugin.ts";
import { APP_VERSION } from "../../version.ts";
import type { ModelProvider } from "../../contracts/model.ts";
import type {
  CommandRegistry,
  DialogService,
  SessionService,
  SlashCommandIo,
  ToolRegistry
} from "../../contracts/services.ts";
import type { BannerInfo, TuiRenderer } from "./renderer.ts";
import { displayWidth, padDisplayEnd } from "./ansi.ts";

export interface SlashCommandContext {
  renderer: TuiRenderer;
  model: ModelProvider;
  tools: ToolRegistry;
  session: SessionService;
  commands?: CommandRegistry | undefined;
  dialog?: DialogService | undefined;
  cwd: string;
}

export interface SlashCommandItem {
  name: string;
  description: string;
  usage?: string | undefined;
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { name: "/help", description: "诊断与环境信息", usage: "/help" },
  { name: "/tools", description: "查看已装配工具", usage: "/tools" },
  { name: "/status", description: "查看运行状态", usage: "/status" },
  { name: "/history", description: "查看对话历史", usage: "/history" },
  { name: "/clear", description: "清空当前会话", usage: "/clear" },
  { name: "/exit", description: "退出 LinCode", usage: "/exit" }
];

export function listAllSlashCommands(commands?: CommandRegistry): SlashCommandItem[] {
  const seen = new Set<string>();
  const result: SlashCommandItem[] = [];
  for (const item of BUILTIN_SLASH_COMMANDS) {
    seen.add(item.name);
    result.push(item);
  }
  for (const ext of commands?.list() ?? []) {
    if (!seen.has(ext.name)) {
      seen.add(ext.name);
      result.push({
        name: ext.name,
        description: ext.description,
        usage: ext.usage ?? ext.name
      });
    }
  }
  return result;
}

export type SlashCommandOutcome = "handled" | "exit";

function formatBytesMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function buildHelpCategories(ctx: SlashCommandContext): Array<{
  id: string;
  label: string;
  description?: string;
  openDetail: () => void;
}> {
  const dialog = ctx.dialog!;
  const pushDetail = (title: string, lines: string[]): void => {
    const push = dialog.pushModal ?? dialog.openModal;
    push({ title, lines });
  };

  const sessionId = ctx.session.getSessionId?.() ?? "default";
  const sessionDir =
    ctx.session.getStorageDir?.() ?? resolve(ctx.cwd, ".lincode", "sessions");
  const history = ctx.session.getHistory();
  const toolsList = ctx.tools.list();
  const cmdList = listAllSlashCommands(ctx.commands);

  return [
    {
      id: "env",
      label: "本机环境",
      description: `${os.platform()} ${os.arch()} · Node ${process.version}`,
      openDetail: () => {
        const cpus = os.cpus();
        const cpuModel = cpus[0]?.model ?? "unknown";
        const envKeys = ["DEEPSEEK_API_KEY", "XFYUN_API_KEY", "OPENAI_API_KEY", "NO_COLOR"];
        pushDetail("本机环境", [
          `OS   : ${os.platform()} ${os.release()} (${os.arch()})`,
          `Host : ${os.hostname()}`,
          `CPU  : ${cpuModel} (${cpus.length}c)`,
          `Mem  : ${formatBytesMb(os.freemem())} free / ${formatBytesMb(os.totalmem())}`,
          `Node : ${process.version} (pid=${process.pid}, up=${Math.floor(process.uptime())}s)`,
          `CWD  : ${ctx.cwd}`,
          "",
          "Env:",
          ...envKeys.map((k) => `  ${k.padEnd(18)} ${process.env[k] ? "set" : "unset"}`)
        ]);
      }
    },
    {
      id: "runtime",
      label: "版本与契约",
      description: `v${APP_VERSION} · API v${PLUGIN_API_VERSION}`,
      openDetail: () => {
        pushDetail("版本与契约", [
          `LinCode    : v${APP_VERSION}`,
          `Plugin API : v${PLUGIN_API_VERSION}`,
          `DSH Compat : name / inject / apply(ctx) / ctx.effect`,
          "",
          "ServiceKeys:",
          "  model.provider · tool.registry · tool.executor",
          "  policy.service · approval.port · session.service",
          "  session.manager · command.registry · ui.dialog",
          "  context.builder · agent.runner"
        ]);
      }
    },
    {
      id: "model",
      label: "当前模型",
      description: ctx.model.name,
      openDetail: () => {
        pushDetail("当前模型", [
          `Provider  : ${ctx.model.name}`,
          `Streaming : ${typeof ctx.model.completeStream === "function"}`,
          "",
          "Errors:",
          "  401             API Key 未配置或无效",
          "  429 / 5xx       限流或服务端错误",
          "  timeout         网络超时或 Ctrl+C 中断",
          "  budget_exhausted 达到 maxSteps 上限"
        ]);
      }
    },
    {
      id: "session",
      label: "会话存储",
      description: `${sessionId} · ${history.length} msgs`,
      openDetail: () => {
        const counts = { system: 0, user: 0, assistant: 0, tool: 0 };
        for (const m of history) {
          counts[m.role] += 1;
        }
        const recent = history.slice(-5).map((m) => {
          const text = m.content.replace(/\r?\n/g, " ").trim() || "(tool_calls)";
          const short = text.length > 52 ? `${text.slice(0, 49)}...` : text;
          return `  [${m.role}] ${short}`;
        });
        pushDetail("会话存储", [
          `Session : ${sessionId}`,
          `Dir     : ${sessionDir}`,
          `Counts  : total=${history.length} (sys=${counts.system} usr=${counts.user} ast=${counts.assistant} tool=${counts.tool})`,
          `Switch  : ${typeof ctx.session.switchSession === "function"}`,
          "",
          "Recent:",
          ...(recent.length > 0 ? recent : ["  (empty)"])
        ]);
      }
    },
    {
      id: "tools",
      label: `工具目录 (${toolsList.length})`,
      openDetail: () => {
        const push = dialog.pushModal ?? dialog.openModal;
        push({
          title: `工具目录 (${toolsList.length})`,
          searchable: true,
          items: toolsList.map((t) => ({
            id: t.name,
            label: t.name,
            description: t.description
          })),
          onSelect: (selected) => {
            const tool = toolsList.find((t) => t.name === selected.id);
            if (!tool) {
              return;
            }
            pushDetail(`工具: ${tool.name}`, [
              tool.description,
              "",
              ...JSON.stringify(tool.parameters, null, 2).split("\n")
            ]);
          }
        });
      }
    },
    {
      id: "commands",
      label: `命令列表 (${cmdList.length})`,
      openDetail: () => {
        const colW = Math.max(
          22,
          ...cmdList.map((c) => displayWidth(c.usage ?? c.name) + 2)
        );
        pushDetail(
          `命令列表 (${cmdList.length})`,
          cmdList.map((c) => `${padDisplayEnd(c.usage ?? c.name, colW)}${c.description}`)
        );
      }
    },
    {
      id: "dev",
      label: "故障与开发",
      openDetail: () => {
        pushDetail("故障与开发", [
          "Plugins   : 检查 configs/*.json 缺失依赖 / 循环依赖 / provides 未注册",
          "Policy    : policy-readonly 仅放行只读工具; write_file 需 policy-local",
          "PathGuard : 拦截 .. 越界、工作区外路径与 .env 读写",
          "External  : 配置 modulePath 引入外部插件 (支持 DSH apply(ctx))",
          "Checks    : npm run typecheck && npm test"
        ]);
      }
    }
  ];
}

function renderHelp(ctx: SlashCommandContext): void {
  const s = ctx.renderer.style;
  const sessionId = ctx.session.getSessionId?.() ?? "default";
  const sessionDir =
    ctx.session.getStorageDir?.() ?? resolve(ctx.cwd, ".lincode", "sessions");
  const toolsList = ctx.tools.list();
  const cmdList = listAllSlashCommands(ctx.commands);

  const cmdColW = Math.max(
    22,
    ...cmdList.map((c) => displayWidth(c.usage ?? c.name) + 2)
  );
  const lines: string[] = [
    `软件版本 : LinCode v${APP_VERSION} (Plugin API v${PLUGIN_API_VERSION})`,
    `本机信息 : ${os.platform()} ${os.release()} (${os.arch()}) · ${os.hostname()} · Node ${process.version}`,
    `工作目录 : ${ctx.cwd}`,
    `当前模型 : ${ctx.model.name}`,
    `会话目录 : ${sessionDir} (当前会话: ${sessionId}, ${ctx.session.getHistory().length} 条消息)`,
    "",
    `工具目录 (${toolsList.length}):`,
    ...(toolsList.length === 0
      ? ["  (未装配工具)"]
      : toolsList.map((t) => `  ${padDisplayEnd(t.name, 19)}${t.description}`)),
    "",
    `命令列表 (${cmdList.length}):`,
    ...cmdList.map((c) => `  ${padDisplayEnd(c.usage ?? c.name, cmdColW)}${c.description}`)
  ];

  ctx.renderer.renderInfoRaw("");
  ctx.renderer.renderInfoRaw(s.bold("LinCode 诊断与帮助:"));
  for (const line of lines) {
    ctx.renderer.renderInfoRaw(`  ${line}`);
  }
  ctx.renderer.renderInfoRaw("");
}

export function handleSlashCommand(
  rawLine: string,
  ctx: SlashCommandContext
): SlashCommandOutcome {
  const parts = rawLine.trim().split(/\s+/);
  const cmd = (parts[0] ?? "").toLowerCase();
  const s = ctx.renderer.style;

  switch (cmd) {
    case "/exit":
    case "/quit": {
      ctx.renderer.renderInfo("再见！正在关闭 LinCode...");
      return "exit";
    }

    case "/help": {
      if (ctx.dialog) {
        const categories = buildHelpCategories(ctx);
        ctx.dialog.openModal({
          title: "诊断与帮助 (/help)",
          searchable: true,
          items: categories.map((c) => ({
            id: c.id,
            label: c.label,
            description: c.description
          })),
          onSelect: (selected) => {
            categories.find((c) => c.id === selected.id)?.openDetail();
          }
        });
        return "handled";
      }
      renderHelp(ctx);
      return "handled";
    }

    case "/tools": {
      const list = ctx.tools.list();
      if (ctx.dialog) {
        const dialog = ctx.dialog;
        dialog.openModal({
          title: `已装配工具 (${list.length})`,
          searchable: true,
          items: list.map((t) => ({
            id: t.name,
            label: t.name,
            description: t.description
          })),
          onSelect: (selected) => {
            const tool = list.find((t) => t.name === selected.id);
            if (!tool) {
              return;
            }
            const push = dialog.pushModal ?? dialog.openModal;
            push({
              title: `工具: ${tool.name}`,
              lines: [
                tool.description,
                "",
                ...JSON.stringify(tool.parameters, null, 2).split("\n")
              ]
            });
          }
        });
        return "handled";
      }
      if (list.length === 0) {
        ctx.renderer.renderInfo("当前未装配任何工具。");
        return "handled";
      }
      ctx.renderer.renderInfoRaw("");
      ctx.renderer.renderInfoRaw(s.bold(`已装配工具 (${list.length}):`));
      for (const t of list) {
        ctx.renderer.renderInfoRaw(`  ${s.cyan(t.name)}  ${s.dim(t.description)}`);
      }
      ctx.renderer.renderInfoRaw("");
      return "handled";
    }

    case "/status": {
      if (ctx.dialog) {
        const sessionId = ctx.session.getSessionId?.() ?? "default";
        ctx.dialog.openModal({
          title: "当前状态 (Status)",
          lines: [
            `Model   : ${ctx.model.name}`,
            `Session : ${sessionId} (${ctx.session.getHistory().length} 条消息)`,
            `CWD     : ${ctx.cwd}`,
            `Tools   : ${ctx.tools.list().map((t) => t.name).join(", ") || "(无)"}`
          ]
        });
        return "handled";
      }
      const info: BannerInfo = {
        modelName: ctx.model.name,
        cwd: ctx.cwd,
        toolNames: ctx.tools.list().map((t) => t.name),
        sessionCount: ctx.session.getHistory().length
      };
      ctx.renderer.renderInfoRaw("");
      ctx.renderer.renderBanner(info);
      return "handled";
    }

    case "/history": {
      const history = ctx.session.getHistory();
      if (history.length === 0) {
        ctx.renderer.renderInfo("当前会话暂无消息记录。");
        return "handled";
      }
      const recent = history.slice(-10);
      ctx.renderer.renderInfoRaw("");
      ctx.renderer.renderInfoRaw(
        s.bold(`会话历史 (共 ${history.length} 条，显示最近 ${recent.length} 条):`)
      );
      for (const msg of recent) {
        const roleLabel =
          msg.role === "user"
            ? s.accent("你")
            : msg.role === "assistant"
              ? s.cyan("助手")
              : s.dim(msg.role);
        const text = msg.content.replace(/\r?\n/g, " ").trim();
        const preview = text.length > 72 ? `${text.slice(0, 69)}...` : text || "(tool_calls)";
        ctx.renderer.renderInfoRaw(`  [${roleLabel}] ${preview}`);
      }
      ctx.renderer.renderInfoRaw("");
      return "handled";
    }

    case "/clear": {
      ctx.session.clear();
      ctx.renderer.clearScreen();
      ctx.renderer.renderInfo("会话历史已清空。");
      return "handled";
    }

    default: {
      ctx.renderer.renderWarning(`未知命令 '${cmd}'，输入 /help 查看可用命令。`);
      return "handled";
    }
  }
}

export async function handleSlashCommandAsync(
  rawLine: string,
  ctx: SlashCommandContext
): Promise<SlashCommandOutcome> {
  const parts = rawLine.trim().split(/\s+/);
  const cmd = (parts[0] ?? "").toLowerCase();
  const builtinNames = new Set([
    "/exit",
    "/quit",
    "/help",
    "/tools",
    "/status",
    "/history",
    "/clear"
  ]);

  if (builtinNames.has(cmd)) {
    return handleSlashCommand(rawLine, ctx);
  }

  if (ctx.commands) {
    const io: SlashCommandIo = {
      info: (msg) => ctx.renderer.renderInfo(msg),
      warn: (msg) => ctx.renderer.renderWarning(msg),
      error: (msg) => ctx.renderer.renderError(msg),
      raw: (line) => ctx.renderer.renderInfoRaw(line)
    };
    const executed = await ctx.commands.execute(rawLine, ctx.cwd, io);
    if (executed) {
      return "handled";
    }
  }

  ctx.renderer.renderWarning(`未知命令 '${cmd}'，输入 /help 查看可用命令。`);
  return "handled";
}
