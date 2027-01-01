/**
 * LinCode - Agent Skills (SKILL.md) 标准技能包插件 (agent-skills)
 *
 * 自动发现工作区 `.lincode/skills`、`.agents/skills`、`.claude/skills` 与可选用户级 `~/.lincode/skills` 下的 SKILL.md，
 * 以渐进式披露（静态极简索引 + 按需 skill_load 加载全文与附属文档）显著节省上下文预算。
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  CommandRegistryKey,
  DialogServiceKey,
  SkillRegistryServiceKey,
  ToolRegistryKey,
  type LoadedSkill,
  type SkillRegistryService,
  type SkillSummary
} from "../contracts/services.ts";
import { isInsideRoot, resolveSafeExistingPath } from "../core/path-guard.ts";

export interface AgentSkillsConfig {
  readonly rootDir: string;
  readonly workspaceDirs: readonly string[];
  readonly includeUserSkills: boolean;
  readonly userSkillsDir?: string | undefined;
  readonly maxIndexChars: number;
}

interface InternalSkillEntry extends SkillSummary {
  readonly directory: string;
  readonly filePath: string;
}

const DEFAULT_WORKSPACE_DIRS = [".lincode/skills", ".agents/skills", ".claude/skills"];
const DEFAULT_MAX_INDEX_CHARS = 1800;
const MAX_SKILL_BYTES = 128 * 1024;

export function parseSkillFrontmatter(raw: string): {
  name?: string | undefined;
  description?: string | undefined;
  version?: string | undefined;
  tags?: string[] | undefined;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return { body: normalized.trim() };
  }
  const header = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  let name: string | undefined;
  let description: string | undefined;
  let version: string | undefined;
  let tags: string[] | undefined;
  for (const line of header.split("\n")) {
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim().replace(/^["']|["']$/g, "");
    if (key === "name" && val) name = val;
    else if (key === "description" && val) description = val;
    else if (key === "version" && val) version = val;
    else if (key === "tags" && val) {
      const cleaned = val.replace(/^\[|\]$/g, "");
      tags = cleaned.split(",").map((t) => t.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    }
  }
  return { name, description, version, tags, body };
}

async function scanSkillsDirectory(
  baseDir: string,
  source: "workspace" | "user",
  displayPrefix: string
): Promise<InternalSkillEntry[]> {
  let dirEntries;
  try {
    dirEntries = await readdir(baseDir, { withFileTypes: true });
  } catch {
    return [];
  }
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));
  const found: InternalSkillEntry[] = [];
  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue;
    const skillDir = join(baseDir, entry.name);
    const skillFile = join(skillDir, "SKILL.md");
    try {
      const realDir = await realpath(skillDir);
      const realFile = await realpath(skillFile);
      if (!isInsideRoot(realDir, realFile)) continue;
      const st = await stat(realFile);
      if (!st.isFile() || st.size > MAX_SKILL_BYTES) continue;
      const raw = await readFile(realFile, "utf-8");
      const parsed = parseSkillFrontmatter(raw);
      const name = (parsed.name ?? entry.name).trim();
      if (!name) continue;
      found.push({
        name,
        description: parsed.description?.trim() || parsed.body.split("\n")[0]?.slice(0, 120) || "无描述",
        version: parsed.version,
        tags: parsed.tags,
        source,
        path: `${displayPrefix}/${entry.name}/SKILL.md`.replace(/\\/g, "/"),
        directory: realDir,
        filePath: realFile
      });
    } catch {
      continue;
    }
  }
  return found;
}

export function createAgentSkillsPlugin(workspaceDir?: string): PluginDefinition<AgentSkillsConfig> {
  return definePlugin({
    id: "agent-skills",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "技能包 (SKILL.md)",
    description: "自动发现工作区与用户目录 SKILL.md 技能包，支持渐进式按需加载。",
    category: "tools",
    requires: [ToolRegistryKey],
    optionalRequires: [AgentInstructionRegistryKey, CommandRegistryKey, DialogServiceKey],
    provides: [SkillRegistryServiceKey],

    validateConfig(raw: unknown): AgentSkillsConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? resolve(r["rootDir"].trim())
          : resolve(workspaceDir ?? process.cwd());
      const workspaceDirs = Array.isArray(r["workspaceDirs"])
        ? (r["workspaceDirs"] as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "")
        : [...DEFAULT_WORKSPACE_DIRS];
      const includeUserSkills = r["includeUserSkills"] !== false;
      const userSkillsDir =
        typeof r["userSkillsDir"] === "string" && r["userSkillsDir"].trim() !== ""
          ? resolve(r["userSkillsDir"].trim())
          : undefined;
      const maxIndexChars =
        typeof r["maxIndexChars"] === "number" && Number.isInteger(r["maxIndexChars"]) && r["maxIndexChars"] >= 200
          ? r["maxIndexChars"]
          : DEFAULT_MAX_INDEX_CHARS;
      return { rootDir, workspaceDirs, includeUserSkills, userSkillsDir, maxIndexChars };
    },

    async activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const skills = new Map<string, InternalSkillEntry>();

      const toSummary = (e: InternalSkillEntry): SkillSummary => ({
        name: e.name,
        description: e.description,
        ...(e.version ? { version: e.version } : {}),
        ...(e.tags && e.tags.length > 0 ? { tags: e.tags } : {}),
        source: e.source,
        path: e.path
      });

      const rescan = async (): Promise<readonly SkillSummary[]> => {
        const next = new Map<string, InternalSkillEntry>();
        // 按优先级扫描：先工作区再用户目录，同名保留先发现的高优先级技能
        for (const relDir of config.workspaceDirs) {
          let safeDir: string;
          try {
            safeDir = await resolveSafeExistingPath(config.rootDir, relDir);
          } catch {
            continue;
          }
          for (const entry of await scanSkillsDirectory(safeDir, "workspace", relDir)) {
            if (!next.has(entry.name.toLowerCase())) {
              next.set(entry.name.toLowerCase(), entry);
            }
          }
        }
        if (config.includeUserSkills) {
          const userDir = config.userSkillsDir ?? join(homedir(), ".lincode", "skills");
          for (const entry of await scanSkillsDirectory(userDir, "user", "~/.lincode/skills")) {
            if (!next.has(entry.name.toLowerCase())) {
              next.set(entry.name.toLowerCase(), entry);
            }
          }
        }
        skills.clear();
        for (const [k, v] of next) skills.set(k, v);
        return Array.from(skills.values()).map(toSummary);
      };

      await rescan();

      const service: SkillRegistryService = {
        listSkills(query) {
          const q = query?.trim().toLowerCase() ?? "";
          const list = Array.from(skills.values());
          const matched = q
            ? list.filter((s) =>
                `${s.name} ${s.description} ${(s.tags ?? []).join(" ")}`.toLowerCase().includes(q)
              )
            : list;
          return matched.map(toSummary);
        },
        async loadSkill(name): Promise<LoadedSkill | undefined> {
          const entry = skills.get(name.trim().toLowerCase());
          if (!entry) return undefined;
          const raw = await readFile(entry.filePath, "utf-8");
          const parsed = parseSkillFrontmatter(raw);
          return {
            ...toSummary(entry),
            content: parsed.body || raw.trim(),
            directory: entry.directory
          };
        },
        async readSkillReference(name, referencePath): Promise<string> {
          const entry = skills.get(name.trim().toLowerCase());
          if (!entry) throw new Error(`未找到技能 '${name}'`);
          const cleanRef = referencePath.trim().replace(/^[/\\]+/, "");
          if (!cleanRef) throw new Error("参数校验失败: referencePath 必须是非空相对路径");
          const target = resolve(entry.directory, cleanRef);
          if (!isInsideRoot(entry.directory, target)) {
            throw new Error(`权限拒绝: 附属文档路径 '${referencePath}' 超出技能目录边界`);
          }
          const realTarget = await realpath(target);
          if (!isInsideRoot(entry.directory, realTarget)) {
            throw new Error(`权限拒绝: 附属文档符号链接超出技能目录边界`);
          }
          const st = await stat(realTarget);
          if (!st.isFile() || st.size > MAX_SKILL_BYTES) {
            throw new Error(`附属文档 '${referencePath}' 不是可读文件或超过体积上限`);
          }
          return await readFile(realTarget, "utf-8");
        },
        rescan
      };

      ctx.provide(SkillRegistryServiceKey, service);

      const instructions = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructions) {
        ctx.onDispose(
          instructions.register({
            id: "agent-skills-index",
            placement: "static",
            contribute() {
              if (skills.size === 0) return [];
              const header = "可用技能包（需要时请调用 skill_load 加载完整指令）：";
              const lines: string[] = [header];
              let used = header.length;
              for (const entry of skills.values()) {
                const desc = entry.description.length > 80 ? `${entry.description.slice(0, 77)}…` : entry.description;
                const line = `- ${entry.name}: ${desc}`;
                if (used + line.length + 1 > config.maxIndexChars) {
                  lines.push("- …（更多技能请调用 skill_list 查看）");
                  break;
                }
                lines.push(line);
                used += line.length + 1;
              }
              return [lines.join("\n")];
            }
          })
        );
      }

      ctx.onDispose(
        registry.register({
          name: "skill_list",
          description: "列出已发现的 SKILL.md 技能包名称、描述与来源（只读）。",
          metadata: {
            readOnly: true,
            category: "tool",
            shortDescription: "列举可用技能包",
            presentation: { visibility: "secondary", category: "search", label: "列举技能", targetKeys: ["query"] }
          },
          parameters: {
            type: "object",
            properties: { query: { type: "string", description: "可选，按名称、描述或标签筛选" } },
            additionalProperties: false
          },
          async execute(args) {
            const q = typeof args["query"] === "string" ? args["query"] : undefined;
            const list = service.listSkills(q);
            if (list.length === 0) return "(未发现匹配的技能包)";
            return list
              .map((s) => `- ${s.name}${s.version ? ` (v${s.version})` : ""} [${s.source}] — ${s.description}\n  路径: ${s.path}`)
              .join("\n");
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "skill_load",
          description: "按名称加载指定 SKILL.md 技能包的完整指令，或读取该技能目录下的附属参考文档（只读）。",
          metadata: {
            readOnly: true,
            category: "tool",
            shortDescription: "加载技能指令",
            presentation: { visibility: "secondary", category: "search", label: "加载技能", targetKeys: ["name", "referencePath"] }
          },
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "技能名称（来自 skill_list）" },
              referencePath: { type: "string", description: "可选，读取技能目录内的相对参考文档路径" }
            },
            required: ["name"],
            additionalProperties: false
          },
          async execute(args) {
            const name = typeof args["name"] === "string" ? args["name"].trim() : "";
            if (!name) throw new Error("参数校验失败: name 必须是非空字符串");
            const refPath = typeof args["referencePath"] === "string" && args["referencePath"].trim()
              ? args["referencePath"].trim()
              : undefined;
            if (refPath) {
              const content = await service.readSkillReference(name, refPath);
              return `# Skill Reference: ${name}/${refPath}\n\n${content}`;
            }
            const loaded = await service.loadSkill(name);
            if (!loaded) {
              throw new Error(`未找到名为 '${name}' 的技能包；请先调用 skill_list 查看可用技能。`);
            }
            return `# Skill: ${loaded.name}${loaded.version ? ` (v${loaded.version})` : ""}\n来源: ${loaded.path}\n\n${loaded.content}`;
          }
        })
      );

      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/skills",
            description: "浏览、重载或查看 SKILL.md 技能包",
            usage: "/skills [list|reload|show <name>]",
            async execute({ args, io }) {
              const sub = (args[0] ?? "list").toLowerCase();
              if (sub === "reload") {
                const refreshed = await rescan();
                io.info(`已重新扫描技能包，共发现 ${refreshed.length} 个技能。`);
                return;
              }
              if (sub === "show" && args[1]) {
                const loaded = await service.loadSkill(args[1]);
                if (!loaded) {
                  io.warn(`未找到技能 '${args[1]}'。`);
                  return;
                }
                io.raw(`# ${loaded.name} (${loaded.path})\n\n${loaded.content}`);
                return;
              }
              const list = service.listSkills();
              if (list.length === 0) {
                io.info("当前未发现任何 SKILL.md 技能包（可在 .lincode/skills/<name>/SKILL.md 添加）。");
                return;
              }
              if (dialog && sub === "list") {
                dialog.openModal({
                  title: "技能包目录 (/skills)",
                  subtitle: `共 ${list.length} 个技能`,
                  searchable: true,
                  items: list.map((s) => ({
                    id: s.name,
                    label: s.name,
                    description: s.description,
                    badge: s.source
                  })),
                  onSelect: async (selected) => {
                    const loaded = await service.loadSkill(selected.id);
                    if (!loaded) return;
                    const push = dialog.pushModal ?? dialog.openModal;
                    push({
                      title: `技能: ${loaded.name}`,
                      subtitle: loaded.path,
                      lines: loaded.content.split(/\r?\n/)
                    });
                  }
                });
                return;
              }
              for (const s of list) {
                io.raw(`  - ${s.name} [${s.source}] — ${s.description}`);
              }
            }
          })
        );
      }
    }
  });
}
