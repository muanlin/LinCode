/**
 * LinCode Official Plugin (cli-tui) - 内置斜杠命令处理器
 */

import type { ModelProvider } from "../../contracts/model.ts";
import type { SessionService, ToolRegistry } from "../../contracts/services.ts";
import type { BannerInfo, TuiRenderer } from "./renderer.ts";

export interface SlashCommandContext {
  renderer: TuiRenderer;
  model: ModelProvider;
  tools: ToolRegistry;
  session: SessionService;
  cwd: string;
}

export type SlashCommandOutcome = "handled" | "exit";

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
      const lines = [
        "",
        s.bold("可用命令:"),
        `  ${s.cyan("/help")}      显示此帮助信息`,
        `  ${s.cyan("/tools")}     列出已装配的工具与描述`,
        `  ${s.cyan("/status")}    显示当前模型、目录与会话统计`,
        `  ${s.cyan("/history")}   查看最近对话记录`,
        `  ${s.cyan("/clear")}     清空当前会话历史并清屏`,
        `  ${s.cyan("/exit")}      退出 LinCode (/quit)`,
        "",
        s.dim("快捷键: Ctrl+C 在生成时取消当前回复，空闲时退出"),
        ""
      ];
      for (const line of lines) {
        ctx.renderer.renderInfoRaw(line);
      }
      return "handled";
    }

    case "/tools": {
      const list = ctx.tools.list();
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
