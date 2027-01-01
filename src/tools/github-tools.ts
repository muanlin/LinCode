/**
 * LinCode - GitHub REST API 工具集合 (tool-github)
 *
 * 零第三方运行时依赖（内置 fetch）：
 * - 只读：github_search_repos / github_search_code / github_get_issue / github_get_pr / github_read_file
 * - 写操作（需 Token + Build 模式审批）：github_create_issue / github_add_comment
 * - 所有外部文本正文附带 UNTRUSTED_CONTENT_NOTICE 提示，严格校验 owner/repo 防路径注入，绝不回显 Token。
 */

import type { ToolDefinition } from "../contracts/tool.ts";
import { UNTRUSTED_CONTENT_NOTICE } from "./web-fetch.ts";

export interface GitHubToolsOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputChars?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const DEFAULT_API_BASE_URL = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_OUTPUT_CHARS = 24_000;
const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+$/;

function validateBaseUrl(raw?: string): string {
  const base = (raw?.trim() || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const parsed = new URL(base);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`tool-github.apiBaseUrl 仅支持 http/https 协议，当前为 '${parsed.protocol}'`);
  }
  return base;
}

function assertSegment(value: unknown, label: string): string {
  if (typeof value !== "string" || !OWNER_REPO_RE.test(value.trim()) || value.trim() === "." || value.trim() === "..") {
    throw new Error(`参数校验失败: ${label} 格式非法`);
  }
  return value.trim();
}

function assertPositiveInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`参数校验失败: ${label} 必须是正整数`);
  }
  return value;
}

function resolveToken(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const t = env["GITHUB_TOKEN"]?.trim() || env["GH_TOKEN"]?.trim();
  return t ? t : undefined;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n... (已截断，原长 ${text.length} 字符)`;
}

async function githubRequest(
  path: string,
  options: GitHubToolsOptions & {
    method?: "GET" | "POST";
    body?: Record<string, unknown>;
    accept?: string;
    requireAuth?: boolean;
    signal?: AbortSignal | undefined;
  }
): Promise<Response> {
  const base = validateBaseUrl(options.apiBaseUrl);
  const env = options.env ?? process.env;
  const token = resolveToken(env);
  if (options.requireAuth && !token) {
    throw new Error("缺少 GitHub 凭据：请设置环境变量 GITHUB_TOKEN 或 GH_TOKEN 后再执行写操作。");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  const headers: Record<string, string> = {
    Accept: options.accept ?? "application/vnd.github+json",
    "User-Agent": "LinCode/tool-github",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (options.body) headers["Content-Type"] = "application/json";

  const response = await fetchImpl(`${base}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    signal
  });
  if (!response.ok) {
    let hint = "";
    if (response.status === 401) hint = "（认证失败，请检查 GITHUB_TOKEN / GH_TOKEN）";
    else if (response.status === 403) hint = "（可能触发速率限制或权限不足）";
    else if (response.status === 404) hint = "（目标不存在或为私有仓库需授权）";
    throw new Error(`GitHub API 请求失败: HTTP ${response.status}${hint}`);
  }
  return response;
}

export function createGitHubTools(options: GitHubToolsOptions = {}): ToolDefinition[] {
  const maxChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  const searchRepos: ToolDefinition = {
    name: "github_search_repos",
    description: "搜索 GitHub 开源仓库，返回名称、星标、语言、描述与链接（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "搜索 GitHub 仓库",
      presentation: { visibility: "secondary", category: "search", label: "GitHub 搜库", targetKeys: ["query"] }
    },
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词" },
        language: { type: "string", description: "可选，按语言过滤（如 typescript）" },
        sort: { type: "string", enum: ["stars", "forks", "updated"], description: "排序方式，默认 stars" },
        limit: { type: "number", description: "返回条数（1-20，默认 8）" }
      },
      required: ["query"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const qRaw = typeof args["query"] === "string" ? args["query"].trim() : "";
      if (!qRaw) throw new Error("参数校验失败: query 必须是非空字符串");
      const lang = typeof args["language"] === "string" && args["language"].trim() ? ` language:${args["language"].trim()}` : "";
      const sort = args["sort"] === "forks" || args["sort"] === "updated" ? args["sort"] : "stars";
      const limit = typeof args["limit"] === "number" && Number.isInteger(args["limit"]) ? Math.max(1, Math.min(20, args["limit"])) : 8;
      const qs = new URLSearchParams({ q: `${qRaw}${lang}`, sort, per_page: String(limit) });
      const res = await githubRequest(`/search/repositories?${qs.toString()}`, { ...options, signal });
      const data = (await res.json()) as { items?: Array<Record<string, unknown>> };
      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length === 0) return "(未找到匹配的 GitHub 仓库)";
      const lines = items.map(
        (repo, i) =>
          `${i + 1}. ${String(repo["full_name"] ?? "")} (★${String(repo["stargazers_count"] ?? 0)}${repo["language"] ? ` · ${String(repo["language"])}` : ""})\n   ${String(repo["html_url"] ?? "")}${repo["description"] ? `\n   ${String(repo["description"])}` : ""}`
      );
      return `${UNTRUSTED_CONTENT_NOTICE}\n\n${lines.join("\n\n")}`;
    }
  };

  const searchCode: ToolDefinition = {
    name: "github_search_code",
    description: "在 GitHub 上搜索代码片段（支持限定 repo / language / path，注意通常需配置 GITHUB_TOKEN）（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "搜索 GitHub 代码",
      presentation: { visibility: "secondary", category: "search", label: "GitHub 搜代码", targetKeys: ["query", "repo"] }
    },
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "代码关键词" },
        repo: { type: "string", description: "可选，限定仓库 owner/repo" },
        language: { type: "string", description: "可选，语言过滤" },
        path: { type: "string", description: "可选，路径过滤" },
        limit: { type: "number", description: "返回条数（1-20，默认 10）" }
      },
      required: ["query"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const qRaw = typeof args["query"] === "string" ? args["query"].trim() : "";
      if (!qRaw) throw new Error("参数校验失败: query 必须是非空字符串");
      const qualifiers = [qRaw];
      if (typeof args["repo"] === "string" && args["repo"].trim()) qualifiers.push(`repo:${args["repo"].trim()}`);
      if (typeof args["language"] === "string" && args["language"].trim()) qualifiers.push(`language:${args["language"].trim()}`);
      if (typeof args["path"] === "string" && args["path"].trim()) qualifiers.push(`path:${args["path"].trim()}`);
      const limit = typeof args["limit"] === "number" && Number.isInteger(args["limit"]) ? Math.max(1, Math.min(20, args["limit"])) : 10;
      const qs = new URLSearchParams({ q: qualifiers.join(" "), per_page: String(limit) });
      const res = await githubRequest(`/search/code?${qs.toString()}`, { ...options, signal });
      const data = (await res.json()) as { items?: Array<Record<string, unknown>> };
      const items = Array.isArray(data.items) ? data.items : [];
      if (items.length === 0) return "(未找到匹配的 GitHub 代码)";
      const lines = items.map((it, i) => {
        const repo = it["repository"] as Record<string, unknown> | undefined;
        return `${i + 1}. ${String(repo?.["full_name"] ?? "")}/${String(it["path"] ?? "")}\n   ${String(it["html_url"] ?? "")}`;
      });
      return `${UNTRUSTED_CONTENT_NOTICE}\n\n${lines.join("\n\n")}`;
    }
  };

  const getIssue: ToolDefinition = {
    name: "github_get_issue",
    description: "获取 GitHub Issue 详情及可选评论列表（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "读取 GitHub Issue",
      presentation: { visibility: "secondary", category: "search", label: "读取 Issue", targetKeys: ["owner", "repo", "issueNumber"] }
    },
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        issueNumber: { type: "number" },
        includeComments: { type: "boolean", description: "是否附带前 10 条评论，默认 true" }
      },
      required: ["owner", "repo", "issueNumber"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const owner = assertSegment(args["owner"], "owner");
      const repo = assertSegment(args["repo"], "repo");
      const num = assertPositiveInt(args["issueNumber"], "issueNumber");
      const res = await githubRequest(`/repos/${owner}/${repo}/issues/${num}`, { ...options, signal });
      const issue = (await res.json()) as Record<string, unknown>;
      const user = issue["user"] as Record<string, unknown> | undefined;
      const parts = [
        `#${num} [${String(issue["state"] ?? "")}] ${String(issue["title"] ?? "")}`,
        `作者: ${String(user?.["login"] ?? "unknown")} · ${String(issue["html_url"] ?? "")}`,
        String(issue["body"] ?? "(无正文)")
      ];
      if (args["includeComments"] !== false && Number(issue["comments"] ?? 0) > 0) {
        const cRes = await githubRequest(`/repos/${owner}/${repo}/issues/${num}/comments?per_page=10`, { ...options, signal });
        const comments = (await cRes.json()) as Array<Record<string, unknown>>;
        if (Array.isArray(comments) && comments.length > 0) {
          parts.push(
            "--- 评论 ---",
            ...comments.map((c) => {
              const cu = c["user"] as Record<string, unknown> | undefined;
              return `@${String(cu?.["login"] ?? "unknown")}: ${String(c["body"] ?? "")}`;
            })
          );
        }
      }
      return truncateText(`${UNTRUSTED_CONTENT_NOTICE}\n\n${parts.join("\n\n")}`, maxChars);
    }
  };

  const getPr: ToolDefinition = {
    name: "github_get_pr",
    description: "获取 GitHub Pull Request 详情、变更文件摘要与可选 Diff（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "读取 GitHub PR",
      presentation: { visibility: "secondary", category: "search", label: "读取 PR", targetKeys: ["owner", "repo", "pullNumber"] }
    },
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        pullNumber: { type: "number" },
        includeDiff: { type: "boolean", description: "是否附带截断 Diff，默认 false" }
      },
      required: ["owner", "repo", "pullNumber"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const owner = assertSegment(args["owner"], "owner");
      const repo = assertSegment(args["repo"], "repo");
      const num = assertPositiveInt(args["pullNumber"], "pullNumber");
      const res = await githubRequest(`/repos/${owner}/${repo}/pulls/${num}`, { ...options, signal });
      const pr = (await res.json()) as Record<string, unknown>;
      const user = pr["user"] as Record<string, unknown> | undefined;
      const parts = [
        `PR #${num} [${String(pr["state"] ?? "")}${pr["merged"] === true ? ", merged" : ""}] ${String(pr["title"] ?? "")}`,
        `作者: ${String(user?.["login"] ?? "unknown")} · +${String(pr["additions"] ?? 0)}/-${String(pr["deletions"] ?? 0)} (${String(pr["changed_files"] ?? 0)} files)`,
        String(pr["html_url"] ?? ""),
        String(pr["body"] ?? "(无描述)")
      ];
      if (args["includeDiff"] === true) {
        const dRes = await githubRequest(`/repos/${owner}/${repo}/pulls/${num}`, {
          ...options,
          accept: "application/vnd.github.v3.diff",
          signal
        });
        parts.push("--- Diff ---", truncateText(await dRes.text(), Math.floor(maxChars * 0.6)));
      }
      return truncateText(`${UNTRUSTED_CONTENT_NOTICE}\n\n${parts.join("\n\n")}`, maxChars);
    }
  };

  const readFileTool: ToolDefinition = {
    name: "github_read_file",
    description: "读取 GitHub 仓库指定路径的文本文件内容或目录条目列表（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "读取 GitHub 仓库文件",
      presentation: { visibility: "secondary", category: "search", label: "读取仓库文件", targetKeys: ["owner", "repo", "path"] }
    },
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        path: { type: "string", description: "仓库内相对路径（留空列举根目录）" },
        ref: { type: "string", description: "可选，分支、标签或提交 SHA" }
      },
      required: ["owner", "repo"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const owner = assertSegment(args["owner"], "owner");
      const repo = assertSegment(args["repo"], "repo");
      const rawPath = typeof args["path"] === "string" ? args["path"].trim().replace(/^\/+/, "") : "";
      if (rawPath.split("/").some((s) => s === "..")) {
        throw new Error("参数校验失败: path 不能包含 '..'");
      }
      const ref = typeof args["ref"] === "string" && args["ref"].trim() ? `?ref=${encodeURIComponent(args["ref"].trim())}` : "";
      const encodedPath = rawPath ? `/${rawPath.split("/").map(encodeURIComponent).join("/")}` : "";
      const res = await githubRequest(`/repos/${owner}/${repo}/contents${encodedPath}${ref}`, { ...options, signal });
      const payload: unknown = await res.json();
      if (Array.isArray(payload)) {
        const lines = payload.map((item) => {
          const rec = item as Record<string, unknown>;
          return `${rec["type"] === "dir" ? "[DIR]" : "[FILE]"} ${String(rec["path"] ?? "")}`;
        });
        return `${UNTRUSTED_CONTENT_NOTICE}\n\n${lines.join("\n")}`;
      }
      const file = payload as Record<string, unknown>;
      if (file["encoding"] === "base64" && typeof file["content"] === "string") {
        const text = Buffer.from(file["content"].replace(/\s+/g, ""), "base64").toString("utf-8");
        return truncateText(`${UNTRUSTED_CONTENT_NOTICE}\n\n# ${owner}/${repo}:${rawPath}\n\n${text}`, maxChars);
      }
      return `${UNTRUSTED_CONTENT_NOTICE}\n\n无法解码文件 ${rawPath}（size=${String(file["size"] ?? "?")}）`;
    }
  };

  const createIssue: ToolDefinition = {
    name: "github_create_issue",
    description: "在 GitHub 仓库创建新 Issue（需要 GITHUB_TOKEN 与 Build 模式审批）。",
    metadata: {
      readOnly: false,
      category: "tool",
      shortDescription: "创建 GitHub Issue",
      presentation: { visibility: "primary", category: "edit", label: "创建 Issue", targetKeys: ["owner", "repo", "title"] }
    },
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        labels: { type: "array", items: { type: "string" } }
      },
      required: ["owner", "repo", "title"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const owner = assertSegment(args["owner"], "owner");
      const repo = assertSegment(args["repo"], "repo");
      const title = typeof args["title"] === "string" ? args["title"].trim() : "";
      if (!title) throw new Error("参数校验失败: title 必须是非空字符串");
      const bodyPayload: Record<string, unknown> = { title };
      if (typeof args["body"] === "string") bodyPayload["body"] = args["body"];
      if (Array.isArray(args["labels"])) bodyPayload["labels"] = args["labels"].map(String);
      const res = await githubRequest(`/repos/${owner}/${repo}/issues`, {
        ...options,
        method: "POST",
        body: bodyPayload,
        requireAuth: true,
        signal
      });
      const created = (await res.json()) as Record<string, unknown>;
      return `已创建 Issue #${String(created["number"] ?? "")}: ${String(created["html_url"] ?? "")}`;
    }
  };

  const addComment: ToolDefinition = {
    name: "github_add_comment",
    description: "在 GitHub Issue 或 PR 下发表评论（需要 GITHUB_TOKEN 与 Build 模式审批）。",
    metadata: {
      readOnly: false,
      category: "tool",
      shortDescription: "评论 GitHub Issue/PR",
      presentation: { visibility: "primary", category: "edit", label: "发表评论", targetKeys: ["owner", "repo", "issueNumber"] }
    },
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        issueNumber: { type: "number" },
        body: { type: "string" }
      },
      required: ["owner", "repo", "issueNumber", "body"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const owner = assertSegment(args["owner"], "owner");
      const repo = assertSegment(args["repo"], "repo");
      const num = assertPositiveInt(args["issueNumber"], "issueNumber");
      const body = typeof args["body"] === "string" ? args["body"].trim() : "";
      if (!body) throw new Error("参数校验失败: body 必须是非空字符串");
      const res = await githubRequest(`/repos/${owner}/${repo}/issues/${num}/comments`, {
        ...options,
        method: "POST",
        body: { body },
        requireAuth: true,
        signal
      });
      const created = (await res.json()) as Record<string, unknown>;
      return `已发表评论: ${String(created["html_url"] ?? "")}`;
    }
  };

  return [searchRepos, searchCode, getIssue, getPr, readFileTool, createIssue, addComment];
}
