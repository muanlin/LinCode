/**
 * LinCode - tool-github 离线单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createGitHubTools } from "../../src/tools/github-tools.ts";

test("tool-github 工具集合、鉴权边界与路径校验", async () => {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input.toString();
    const headers = new Headers(init?.headers);
    calls.push({ url, method: init?.method ?? "GET", auth: headers.get("Authorization") });

    if (url.includes("/search/repositories")) {
      return new Response(JSON.stringify({
        items: [{ full_name: "muanlin/LinCode", stargazers_count: 100, language: "TypeScript", html_url: "https://github.com/muanlin/LinCode", description: "Agent framework" }]
      }), { status: 200 });
    }
    if (url.includes("/search/code")) {
      return new Response(JSON.stringify({
        items: [{ path: "src/sdk.ts", html_url: "https://github.com/muanlin/LinCode/blob/master/src/sdk.ts", repository: { full_name: "muanlin/LinCode" } }]
      }), { status: 200 });
    }
    if (url.includes("/issues/1/comments") && (init?.method ?? "GET") === "POST") {
      return new Response(JSON.stringify({ html_url: "https://github.com/muanlin/LinCode/issues/1#comment-1" }), { status: 201 });
    }
    if (url.includes("/issues/1/comments")) {
      return new Response(JSON.stringify([{ user: { login: "bob" }, body: "looks good" }]), { status: 200 });
    }
    if (url.includes("/issues/1")) {
      return new Response(JSON.stringify({ state: "open", title: "Bug", user: { login: "alice" }, html_url: "https://github.com/muanlin/LinCode/issues/1", body: "details", comments: 1 }), { status: 200 });
    }
    if (url.endsWith("/issues") && init?.method === "POST") {
      return new Response(JSON.stringify({ number: 2, html_url: "https://github.com/muanlin/LinCode/issues/2" }), { status: 201 });
    }
    if (url.includes("/pulls/5")) {
      if (headers.get("Accept")?.includes("diff")) return new Response("diff --git a/a b/b", { status: 200 });
      return new Response(JSON.stringify({ state: "open", merged: false, title: "Feat", user: { login: "alice" }, additions: 10, deletions: 2, changed_files: 1, html_url: "https://github.com/muanlin/LinCode/pull/5", body: "pr body" }), { status: 200 });
    }
    if (url.includes("/contents/README.md")) {
      return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from("# Hello GitHub").toString("base64") }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const tools = new Map(createGitHubTools({ fetchImpl, env: {} }).map((t) => [t.name, t]));
  assert.match(await tools.get("github_search_repos")!.execute({ query: "lincode", language: "typescript" }), /不可信/);
  assert.match(await tools.get("github_search_code")!.execute({ query: "definePlugin", repo: "muanlin/LinCode" }), /src\/sdk\.ts/);
  assert.match(await tools.get("github_get_issue")!.execute({ owner: "muanlin", repo: "LinCode", issueNumber: 1 }), /looks good/);
  assert.match(await tools.get("github_get_pr")!.execute({ owner: "muanlin", repo: "LinCode", pullNumber: 5, includeDiff: true }), /diff --git/);
  assert.match(await tools.get("github_read_file")!.execute({ owner: "muanlin", repo: "LinCode", path: "README.md" }), /# Hello GitHub/);

  // 写操作无 Token 必须拒绝
  await assert.rejects(() => tools.get("github_create_issue")!.execute({ owner: "muanlin", repo: "LinCode", title: "T" }), /GITHUB_TOKEN/);
  await assert.rejects(() => tools.get("github_get_issue")!.execute({ owner: "../bad", repo: "LinCode", issueNumber: 1 }), /格式非法/);

  const authTools = new Map(createGitHubTools({ fetchImpl, env: { GITHUB_TOKEN: "ghp_secret_tok" } }).map((t) => [t.name, t]));
  assert.match(await authTools.get("github_create_issue")!.execute({ owner: "muanlin", repo: "LinCode", title: "New" }), /#2/);
  assert.match(await authTools.get("github_add_comment")!.execute({ owner: "muanlin", repo: "LinCode", issueNumber: 1, body: "hi" }), /comment-1/);
  assert.ok(calls.some((c) => c.auth === "Bearer ghp_secret_tok"));
});
