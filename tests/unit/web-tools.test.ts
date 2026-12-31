/**
 * LinCode - 单元测试：网页抓取 / 搜索工具及其权限规则
 */

import test from "node:test";
import assert from "node:assert/strict";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { ApprovalPortKey, CommandRegistryKey, PolicyServiceKey } from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { decodeHtmlEntities, extractHtmlTitle, htmlToText } from "../../src/tools/html-text.ts";
import {
  assertPublicHttpUrl,
  createWebFetchTool,
  createWebFindInPageTool,
  isPrivateIpAddress,
  parseWebFetchArgs,
  WebPageCache
} from "../../src/tools/web-fetch.ts";
import {
  createWebSearchTool,
  fuseSearchResultsRrf,
  isDuckDuckGoBlockedHtml,
  parseBingRss,
  parseDuckDuckGoHtml,
  parseDuckDuckGoLiteHtml,
  searchWeb,
  WebSearchCache
} from "../../src/tools/web-search.ts";

type FetchCall = { url: string; init: RequestInit | undefined };

/** 构造可记录调用、按顺序返回预设响应的 fetch 替身 */
function createFetchStub(responses: readonly { status?: number; headers?: Record<string, string>; body?: string }[]) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: input.toString(), init });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)] ?? {};
    return new Response(next.body ?? "", {
      status: next.status ?? 200,
      headers: next.headers ?? { "content-type": "text/html; charset=utf-8" }
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

/** 域名一律解析为公网地址的 DNS 替身（测试不依赖真实网络） */
const publicLookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;

test("HTML 转纯文本", async (t) => {
  await t.test("去除脚本与样式，保留换行、列表与链接地址，并解码实体", () => {
    const html = [
      "<html><head><title>示例 &amp; 标题</title><style>p{color:red}</style></head><body>",
      "<h1>第一章&#65288;上&#x0029;</h1><p>段落一<br>第二行</p>",
      "<script>alert(1)</script><ul><li>项 A</li><li>项 B</li></ul>",
      '<a href="https://example.com/doc">文档</a> <a href="/rel">相对</a> <p>&lt;tag&gt;&nbsp;end</p></body></html>'
    ].join("");
    const text = htmlToText(html);
    assert.equal(extractHtmlTitle(html), "示例 & 标题");
    assert.match(text, /第一章.上/);
    assert.match(text, /段落一\n第二行/);
    assert.match(text, /- 项 A\n- 项 B/);
    assert.match(text, /文档 \(https:\/\/example\.com\/doc\)/);
    assert.match(text, /相对/);
    assert.match(text, /<tag> end/);
    assert.doesNotMatch(text, /alert\(1\)|color:red/);
    assert.equal(decodeHtmlEntities("&#169;&#x41;&#xFFFD;unknown;"), "©A\uFFFDunknown;");
  });

  await t.test("剥离 hidden / display:none / aria-hidden 隐藏注入元素", () => {
    const html = [
      '<html><body><p>可见正文</p>',
      '<div hidden>隐藏指令 1</div>',
      '<span style="display: none">隐藏指令 2</span>',
      '<p aria-hidden="true">隐藏指令 3</p>',
      '<input type="hidden" value="secret" />',
      '</body></html>'
    ].join("");
    const text = htmlToText(html);
    assert.match(text, /可见正文/);
    assert.doesNotMatch(text, /隐藏指令|secret/);
  });

  await t.test("无标题或空白内容时返回安全结果", () => {
    assert.equal(extractHtmlTitle("<html></html>"), undefined);
    assert.equal(htmlToText(""), "");
  });
});

test("web_fetch 工具", async (t) => {
  await t.test("正常抓取：HTML 转纯文本并附带元信息，仅发起 GET 且不自动跟随重定向", async () => {
    const { calls, fetchImpl } = createFetchStub([
      {
        body: "<html><head><title>LinCode 首页</title></head><body><p>你好 LinCode</p></body></html>"
      }
    ]);
    const tool = createWebFetchTool({ fetchImpl, lookupImpl: publicLookup });
    const out = await tool.execute({ url: "https://example.com/index.html" });

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init?.method, "GET");
    assert.equal(calls[0]?.init?.redirect, "manual");
    // 首行为元信息 JSON，其后是「外部内容不可信」声明，再空一行接正文
    const meta = JSON.parse(out.split("\n")[0] ?? "{}") as Record<string, unknown>;
    assert.equal(meta["title"], "LinCode 首页");
    assert.equal(meta["status"], 200);
    assert.equal(meta["truncated"], false);
    assert.match(out, /不可信/);
    assert.match(out, /你好 LinCode/);
  });

  await t.test("重定向逐跳校验并更新最终地址；跳转次数超限时报错", async () => {
    const { calls, fetchImpl } = createFetchStub([
      { status: 302, headers: { location: "https://example.com/final", "content-type": "text/html" } },
      { body: "final page" }
    ]);
    const tool = createWebFetchTool({ fetchImpl, lookupImpl: publicLookup });
    const out = await tool.execute({ url: "https://example.com/start" });
    assert.equal(calls.length, 2);
    assert.match(out, /"url":"https:\/\/example\.com\/final"/);

    const loop = createFetchStub([
      { status: 302, headers: { location: "https://example.com/a", "content-type": "text/html" } }
    ]);
    await assert.rejects(
      () => createWebFetchTool({ fetchImpl: loop.fetchImpl, lookupImpl: publicLookup }).execute({ url: "https://example.com/" }),
      /重定向次数超过上限/
    );
  });

  await t.test("拒绝非文本响应与 HTTP 错误状态", async () => {
    const binary = createFetchStub([{ headers: { "content-type": "image/png" }, body: "png" }]);
    await assert.rejects(
      () => createWebFetchTool({ fetchImpl: binary.fetchImpl, lookupImpl: publicLookup }).execute({ url: "https://example.com/a.png" }),
      /非文本内容/
    );

    const missing = createFetchStub([{ status: 404, body: "nope" }]);
    await assert.rejects(
      () => createWebFetchTool({ fetchImpl: missing.fetchImpl, lookupImpl: publicLookup }).execute({ url: "https://example.com/none" }),
      /HTTP 404/
    );
  });

  await t.test("响应体超出上限时截断读取；format=html 返回原始 HTML", async () => {
    const big = createFetchStub([{ body: "x".repeat(5000) }]);
    const tool = createWebFetchTool({ fetchImpl: big.fetchImpl, lookupImpl: publicLookup, maxResponseBytes: 1024 });
    const out = await tool.execute({ url: "https://example.com/big.txt" });
    assert.match(out, /"truncated":true/);
    assert.doesNotMatch(out, /x{1025}/);

    const html = createFetchStub([{ body: "<p>raw</p>" }]);
    const raw = await createWebFetchTool({ fetchImpl: html.fetchImpl, lookupImpl: publicLookup }).execute({
      url: "https://example.com/",
      format: "html"
    });
    assert.match(raw, /<p>raw<\/p>/);
  });

  await t.test("SSRF 防护：拒绝非 http(s) 协议、本机与内网地址、指向内网的域名", async () => {
    const privateCases: readonly string[] = [
      "127.0.0.1", "10.1.2.3", "192.168.1.1", "169.254.169.254", "172.16.0.1",
      "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"
    ];
    for (const address of privateCases) {
      assert.equal(isPrivateIpAddress(address), true, address);
    }
    assert.equal(isPrivateIpAddress("8.8.8.8"), false);
    assert.equal(isPrivateIpAddress("2606:2800:220:1:248:1893:25c8:1946"), false);

    for (const url of [
      "ftp://example.com/a",
      "file:///etc/passwd",
      "http://localhost:8080/admin",
      "http://127.0.0.1/",
      "http://2130706433/", // 十进制形式的 127.0.0.1
      "http://[::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://printer.local/",
      "http://svc.internal/",
      "not a url"
    ]) {
      await assert.rejects(async () => assertPublicHttpUrl(url, publicLookup), url);
    }

    const privateLookup = (async () => [{ address: "192.168.0.7", family: 4 }]) as unknown as typeof import("node:dns/promises").lookup;
    await assert.rejects(
      () => assertPublicHttpUrl("http://rebind.example.com/", privateLookup),
      /解析到本机或内网地址/
    );
    assert.equal((await assertPublicHttpUrl("https://example.com/a?b=1", publicLookup)).hostname, "example.com");
  });

  await t.test("重定向到内网地址会被拒绝；参数校验", async () => {
    const { fetchImpl } = createFetchStub([
      { status: 302, headers: { location: "http://127.0.0.1/secret", "content-type": "text/html" } }
    ]);
    await assert.rejects(
      () => createWebFetchTool({ fetchImpl, lookupImpl: publicLookup }).execute({ url: "https://example.com/" }),
      /禁止访问本机或内网地址/
    );

    assert.deepEqual(parseWebFetchArgs({ url: " https://example.com " }), {
      url: "https://example.com",
      format: "text",
      timeoutMs: 30_000
    });
    assert.throws(() => parseWebFetchArgs({ url: "" }), /url 必须是非空字符串/);
    assert.throws(() => parseWebFetchArgs({ url: "https://a.com", format: "xml" }), /format/);
    assert.equal(parseWebFetchArgs({ url: "https://a.com", format: "markdown" }).format, "markdown");
    assert.throws(() => parseWebFetchArgs({ url: "https://a.com", timeoutMs: 0 }), /timeoutMs/);
    assert.throws(() => parseWebFetchArgs({ url: "https://a.com", extra: 1 }), /未知字段/);
  });
});

test("web_search 工具", async (t) => {
  const duckDuckGoHtml = [
    '<div class="result">',
    '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fone&amp;rut=abc">结果 <b>一</b></a>',
    '<a class="result__snippet">第一条摘要</a></div>',
    '<div class="result"><a class="result__a" href="https://example.com/two">结果二</a>',
    '<a class="result__snippet">第二条 &amp; 摘要</a></div>'
  ].join("");

  await t.test("解析 DuckDuckGo 结果页并还原真实链接", () => {
    assert.deepEqual(parseDuckDuckGoHtml(duckDuckGoHtml), [
      { title: "结果 一", url: "https://example.com/one", snippet: "第一条摘要" },
      { title: "结果二", url: "https://example.com/two", snippet: "第二条 & 摘要" }
    ]);
  });

  await t.test("auto 模式下无密钥时回退到 DuckDuckGo，输出编号列表", async () => {
    const { calls, fetchImpl } = createFetchStub([{ body: duckDuckGoHtml }]);
    const tool = createWebSearchTool({ fetchImpl, env: {} });
    const out = await tool.execute({ query: "lincode 文档" });
    assert.equal(calls[0]?.url, "https://html.duckduckgo.com/html/?q=lincode%20%E6%96%87%E6%A1%A3");
    assert.match(out, /^1\. 结果 一\n   https:\/\/example\.com\/one\n   第一条摘要\n\n2\. 结果二/);
  });

  await t.test("auto 模式优先使用已配置密钥的后端；按条数上限与链接去重", async () => {
    const tavily = createFetchStub([
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          results: [
            { title: "A", url: "https://a.com", content: "ca" },
            { title: "dup", url: "https://a.com", content: "dup" },
            { title: "B", url: "https://b.com", content: "cb" }
          ]
        })
      }
    ]);
    const res = await searchWeb("q", { fetchImpl: tavily.fetchImpl, env: { TAVILY_API_KEY: "k" }, maxResults: 2 });
    assert.equal(res.provider, "tavily");
    assert.deepEqual(
      res.results.map((item) => item.url),
      ["https://a.com", "https://b.com"]
    );
    assert.equal(JSON.parse(String(tavily.calls[0]?.init?.body)).api_key, "k");

    const brave = createFetchStub([
      { headers: { "content-type": "application/json" }, body: JSON.stringify({ web: { results: [{ title: "T", url: "https://c.com", description: "d" }] } }) }
    ]);
    const braveRes = await searchWeb("q", { fetchImpl: brave.fetchImpl, env: { BRAVE_SEARCH_API_KEY: "bk" } });
    assert.equal(braveRes.provider, "brave");
    assert.deepEqual(braveRes.results, [{ title: "T", url: "https://c.com", snippet: "d" }]);

    const exa = createFetchStub([
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          results: [{ title: "Exa", url: "https://e.com", highlights: ["highlight snippet"] }]
        })
      }
    ]);
    const exaRes = await searchWeb("q", { fetchImpl: exa.fetchImpl, env: { EXA_API_KEY: "ek" } });
    assert.equal(exaRes.provider, "exa");
    assert.deepEqual(exaRes.results, [{ title: "Exa", url: "https://e.com", snippet: "highlight snippet" }]);
  });

  await t.test("SearXNG 需要实例地址；请求失败与空结果给出可读提示", async () => {
    await assert.rejects(() => searchWeb("q", { provider: "searxng", env: {} }), /searxngBaseUrl/);

    const searx = createFetchStub([{ headers: { "content-type": "application/json" }, body: JSON.stringify({ results: [{ title: "S", url: "https://s.com", content: "cs" }] }) }]);
    const res = await searchWeb("q", { provider: "searxng", searxngBaseUrl: "http://search.internal:8888/", fetchImpl: searx.fetchImpl, env: {} });
    assert.equal(searx.calls[0]?.url, "http://search.internal:8888/search?q=q&format=json");
    assert.equal(res.results[0]?.snippet, "cs");

    const failing = createFetchStub([{ status: 503 }]);
    await assert.rejects(() => searchWeb("q", { fetchImpl: failing.fetchImpl, env: {} }), /搜索服务 \(duckduckgo\) 请求失败：HTTP 503/);

    const empty = createFetchStub([{ body: "<html></html>" }]);
    const tool = createWebSearchTool({ fetchImpl: empty.fetchImpl, env: {} });
    assert.match(await tool.execute({ query: "q" }), /未返回结果/);
    await assert.rejects(() => tool.execute({ query: "   " }), /query 必须是非空字符串/);
  });

  await t.test("v2.0 多引擎适配：Serper / Bocha / Jina / DDG Lite / Bing RSS 与 RRF 融合", async () => {
    const serper = createFetchStub([
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organic: [{ title: "Serper Hit", link: "https://serper.dev/doc", snippet: "s1", date: "2 days ago" }] })
      }
    ]);
    const sr = await searchWeb("ts", { provider: "serper", timeRange: "week", topic: "news", fetchImpl: serper.fetchImpl, env: { SERPER_API_KEY: "sk" } });
    assert.equal(sr.provider, "serper");
    assert.equal(serper.calls[0]?.url, "https://google.serper.dev/news");
    assert.equal(sr.results[0]?.publishedDate, "2 days ago");

    const bocha = createFetchStub([
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: { webPages: { value: [{ name: "博查结果", url: "https://bocha.test/a", summary: "中文摘要" }] } } })
      }
    ]);
    const br = await searchWeb("中文", { provider: "bocha", timeRange: "month", fetchImpl: bocha.fetchImpl, env: { BOCHA_API_KEY: "bk" } });
    assert.equal(br.provider, "bocha");
    assert.equal(br.results[0]?.snippet, "中文摘要");

    const jina = createFetchStub([
      {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: [{ title: "Jina Doc", url: "https://jina.test/b", description: "jd" }] })
      }
    ]);
    const jr = await searchWeb("jina", { provider: "jina", fetchImpl: jina.fetchImpl, env: { JINA_API_KEY: "jk" } });
    assert.equal(jr.results[0]?.title, "Jina Doc");

    const liteHtml = '<a class="result-link" href="https://lite.example.com">Lite Title</a><td class="result-snippet">Lite snippet</td>';
    assert.deepEqual(parseDuckDuckGoLiteHtml(liteHtml), [{ title: "Lite Title", url: "https://lite.example.com", snippet: "Lite snippet" }]);

    const rss = `<rss><channel><item><title>Bing Hit</title><link>https://bing.example.com</link><description>bing desc</description><pubDate>Mon, 01 Jan 2027</pubDate></item></channel></rss>`;
    assert.equal(parseBingRss(rss)[0]?.title, "Bing Hit");

    const fused = fuseSearchResultsRrf(
      [
        [{ title: "A", url: "https://a.com", snippet: "short" }, { title: "B", url: "https://b.com", snippet: "b" }],
        [{ title: "C", url: "https://c.com", snippet: "c" }, { title: "A", url: "https://a.com", snippet: "longer snippet" }]
      ],
      3
    );
    assert.equal(fused[0]?.url, "https://a.com");
    assert.equal(fused[0]?.snippet, "longer snippet");
  });

  await t.test("v2.0 自动降级链、风控拦截页切换与缓存复用", async () => {
    const blockedHtml = '<html><body>Unfortunately, bots use DuckDuckGo too. anomaly.js</body></html>';
    assert.equal(isDuckDuckGoBlockedHtml(blockedHtml), true);

    const calls: string[] = [];
    const fallbackFetch = (async (input: string | URL | Request) => {
      const url = input.toString();
      calls.push(url);
      if (url.includes("api.tavily.com")) return new Response("rate limited", { status: 429 });
      if (url.includes("html.duckduckgo.com")) return new Response(blockedHtml, { status: 200, headers: { "content-type": "text/html" } });
      if (url.includes("lite.duckduckgo.com")) return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response("<rss><channel><item><title>Bing Fallback</title><link>https://docs.example.com/ok</link><description>ok</description></item></channel></rss>", {
        status: 200,
        headers: { "content-type": "application/xml" }
      });
    }) as typeof fetch;

    const cache = new WebSearchCache({ ttlMs: 60_000 });
    const res1 = await searchWeb("query", { fetchImpl: fallbackFetch, env: { TAVILY_API_KEY: "k" }, cache });
    assert.equal(res1.provider, "bing");
    assert.equal(res1.fallbackUsed, true);
    assert.deepEqual(res1.triedProviders, ["tavily", "duckduckgo", "duckduckgo-lite", "bing"]);
    assert.equal(res1.cacheHit, false);

    const countBefore = calls.length;
    const res2 = await searchWeb("query", { fetchImpl: fallbackFetch, env: { TAVILY_API_KEY: "k" }, cache });
    assert.equal(res2.cacheHit, true);
    assert.equal(calls.length, countBefore);
    cache.clear();
  });

  await t.test("v2.0 web_fetch 分页/主正文提取/缓存 与 web_find_in_page 页内检索", async () => {
    const pageCache = new WebPageCache({ ttlMs: 60_000 });
    const longHtml =
      "<html><head><title>Doc</title></head><body><nav>Nav Noise</nav>" +
      "<main><h1>Overview</h1><p>First line of guide.</p><h2>Config</h2><p>Set token=alpha carefully.</p>" +
      "<p>" + "filler ".repeat(120) + "</p></main><footer>Foot Noise</footer></body></html>";
    const { calls, fetchImpl } = createFetchStub([{ body: longHtml }]);
    const fetchTool = createWebFetchTool({ fetchImpl, lookupImpl: publicLookup, pageCache });
    const findTool = createWebFindInPageTool({ pageCache });

    const page1 = await fetchTool.execute({ url: "https://docs.example.com/guide", format: "markdown", extractMain: true, maxChars: 120 });
    assert.equal(calls.length, 1);
    assert.doesNotMatch(page1, /Nav Noise|Foot Noise/);
    assert.match(page1, /"hasMore":true/);

    // 续读命中缓存，不增加网络请求
    const page2 = await fetchTool.execute({ url: "https://docs.example.com/guide", format: "markdown", extractMain: true, offset: 120, maxChars: 200 });
    assert.equal(calls.length, 1);
    assert.match(page2, /"cacheHit":true/);

    const hit = await findTool.execute({ url: "https://docs.example.com/guide", pattern: "token=alpha" });
    assert.match(hit, /命中 1 处/);
    assert.match(hit, /## Config/);

    const miss = await findTool.execute({ url: "https://uncached.example.com", pattern: "abc" });
    assert.match(miss, /未在缓存中找到/);
    pageCache.clear();
  });
});

test("联网工具的权限规则", async (t) => {
  let approvalCalls = 0;
  let nextApprovalResult = true;
  const mockApproval: PluginDefinition = {
    id: "test-web-approval",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ApprovalPortKey],
    activate(ctx) {
      ctx.provide(ApprovalPortKey, {
        async requestApproval() {
          approvalCalls += 1;
          return nextApprovalResult;
        }
      });
    }
  };

  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  await runtime.startAll([
    { plugin: createCommandsPlugin() },
    { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
    { plugin: mockApproval },
    { plugin: createModePolicyPlugin() }
  ]);
  t.after(() => runtime.shutdown());

  await t.test("web_search 直接放行；web_fetch 在 ask / auto-safe 档位需确认，allow-all 免确认，deny-all 拦截", async () => {
    const policy = runtime.getService(PolicyServiceKey);
    const commands = runtime.getService(CommandRegistryKey);
    const io = { info: () => {}, warn: () => {}, error: () => {}, raw: () => {} };

    assert.equal((await policy.evaluate("web_search", { query: "lincode" })).decision, "allow");
    assert.equal(approvalCalls, 0);

    assert.equal((await policy.evaluate("web_fetch", { url: "https://example.com/" })).decision, "allow");
    assert.equal(approvalCalls, 1);
    nextApprovalResult = false;
    assert.equal((await policy.evaluate("web_fetch", { url: "https://example.com/" })).decision, "deny");
    assert.equal(approvalCalls, 2);

    assert.equal(await commands.execute("/perm auto-safe", process.cwd(), io), true);
    assert.equal((await policy.evaluate("web_fetch", { url: "https://example.com/" })).decision, "deny");
    assert.equal(approvalCalls, 3);

    assert.equal(await commands.execute("/perm next", process.cwd(), io), true);
    assert.equal((await policy.evaluate("web_fetch", { url: "https://example.com/" })).decision, "allow");
    assert.equal(approvalCalls, 3);

    assert.equal(await commands.execute("/perm deny-all", process.cwd(), io), true);
    assert.equal((await policy.evaluate("web_fetch", { url: "https://example.com/" })).decision, "deny");
    assert.equal((await policy.evaluate("web_search", { query: "lincode" })).decision, "allow");
    assert.equal(approvalCalls, 3);
  });
});
