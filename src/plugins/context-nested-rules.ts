/**
 * LinCode - 就近指令提示插件 (context-nested-rules)
 *
 * 项目根目录的 AGENTS.md 由 context-basic 统一加载；子目录里的 AGENTS.md
 * 只在模型读写该目录下的文件时才有意义。本插件监听成功的文件读写，
 * 把所在目录（及其上级目录，不含根目录）中的指令文件作为一次性补充提示交给模型。
 */

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { AgentInstructionRegistryKey } from "../contracts/services.ts";
import { resolveSafeExistingPath } from "../core/path-guard.ts";

export interface NestedRulesConfig {
  rootDir: string;
  /** 视为指令文件的文件名 */
  fileNames: string[];
  /** 单个指令文件最多注入的字符数 */
  maxChars: number;
  /** 单个会话最多注入的指令文件数量 */
  maxFilesPerSession: number;
}

const DEFAULT_FILE_NAMES = ["AGENTS.md"];
const DEFAULT_MAX_CHARS = 4000;
const DEFAULT_MAX_FILES = 20;
const WATCHED_TOOLS = new Set(["read_file", "edit_file", "write_file", "copy_file", "move_file"]);

export function createNestedRulesPlugin(workspaceDir = process.cwd()): PluginDefinition<NestedRulesConfig> {
  return definePlugin({
    id: "context-nested-rules",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "嵌套规则加载",
    description: "按读写目录自动加载就近 AGENTS.md 项目规范。",
    category: "core",
    requires: [AgentInstructionRegistryKey],

    validateConfig(raw: unknown): NestedRulesConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const fileNamesRaw = r["fileNames"];
      if (
        fileNamesRaw !== undefined &&
        (!Array.isArray(fileNamesRaw) ||
          fileNamesRaw.length === 0 ||
          !fileNamesRaw.every((item) => typeof item === "string" && item.trim() !== ""))
      ) {
        throw new Error("配置格式非法: context-nested-rules.fileNames 必须是非空字符串数组");
      }
      const rootDirRaw = r["rootDir"];
      if (rootDirRaw !== undefined && (typeof rootDirRaw !== "string" || rootDirRaw.trim() === "")) {
        throw new Error("配置格式非法: context-nested-rules.rootDir 必须是非空字符串");
      }
      return {
        rootDir: resolve(rootDirRaw ?? workspaceDir),
        fileNames: (fileNamesRaw as string[] | undefined)?.map((item) => item.trim()) ?? [...DEFAULT_FILE_NAMES],
        maxChars: typeof r["maxChars"] === "number" && r["maxChars"] > 0 ? Math.floor(r["maxChars"]) : DEFAULT_MAX_CHARS,
        maxFilesPerSession:
          typeof r["maxFilesPerSession"] === "number" && r["maxFilesPerSession"] > 0
            ? Math.floor(r["maxFilesPerSession"])
            : DEFAULT_MAX_FILES
      };
    },

    activate(ctx, config) {
      interface NestedRulesSessionState {
        surfaced: Set<string>;
        injectedCount: number;
        pending: string[];
      }
      const sessionStates = new Map<string, NestedRulesSessionState>();
      const getState = (sessionId?: string): NestedRulesSessionState => {
        const key = sessionId ?? "default";
        let st = sessionStates.get(key);
        if (!st) {
          st = { surfaced: new Set<string>(), injectedCount: 0, pending: [] };
          sessionStates.set(key, st);
        }
        return st;
      };

      ctx.onDispose(
        ctx.on<{ sessionId?: string; toolName: string; args: Record<string, unknown>; ok: boolean }>(
          "agent:tool:result",
          (ev) => {
            if (!ev.ok || !WATCHED_TOOLS.has(ev.toolName)) {
              return;
            }
            const st = getState(ev.sessionId);
            const items = Array.isArray(ev.args.items) ? ev.args.items : [ev.args];
            for (const item of items) {
              const path = item?.targetPath ?? item?.path;
              if (typeof path === "string" && st.injectedCount < config.maxFilesPerSession) {
                void collectRulesFor(st, dirname(path.replace(/\\/g, "/")));
              }
            }
          }
        )
      );

      /** 自文件所在目录向上（不含根目录）收集尚未提示过的指令文件 */
      async function collectRulesFor(st: NestedRulesSessionState, relativeDir: string): Promise<void> {
        let dir = relativeDir === "." || relativeDir === "" ? "" : relativeDir;
        while (dir !== "") {
          for (const fileName of config.fileNames) {
            if (st.injectedCount >= config.maxFilesPerSession) {
              return;
            }
            const relativePath = `${dir}/${fileName}`;
            const key = relativePath.toLowerCase();
            if (st.surfaced.has(key)) {
              continue;
            }
            st.surfaced.add(key);
            try {
              const absolute = await resolveSafeExistingPath(config.rootDir, relativePath);
              const content = (await readFile(absolute, "utf8")).trim();
              if (content === "") {
                continue;
              }
              const truncated = content.slice(0, config.maxChars);
              st.injectedCount += 1;
              st.pending.push(
                `以下是目录 "${dir}/" 的 ${fileName}，操作该目录下的文件时请遵守其中的约定：\n${truncated}` +
                  (truncated.length < content.length ? "\n… (内容过长，已截断；可用 read_file 读取完整内容)" : "")
              );
            } catch {
              // 该目录没有指令文件或不可读，属于正常情况
            }
          }
          const slash = dir.lastIndexOf("/");
          dir = slash === -1 ? "" : dir.slice(0, slash);
        }
      }

      ctx.onDispose(
        ctx.get(AgentInstructionRegistryKey).register({
          id: "context-nested-rules",
          contribute(input) {
            const st = sessionStates.get(input.sessionId ?? "default");
            if (!st || st.pending.length === 0) {
              return [];
            }
            const lines = st.pending;
            st.pending = [];
            return lines;
          }
        })
      );

      // 指令文件由模型持续遵守，因此不在会话切换时重复注入
      ctx.onDispose(
        ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
          sessionStates.delete(ev?.sessionId ?? "default");
        })
      );
      ctx.onDispose(
        ctx.on<{ sessionId?: string }>("session:deleted", (ev) => {
          if (ev?.sessionId) sessionStates.delete(ev.sessionId);
        })
      );
      ctx.onDispose(
        ctx.on<{ oldSessionId?: string }>("session:active-deleted", (ev) => {
          if (ev?.oldSessionId) sessionStates.delete(ev.oldSessionId);
        })
      );
    }
  });
}
