/**
 * LinCode - 从结构化提交信息自动提取面向用户的 Release 更新日志
 *
 * 兼容三层无符号提交格式（顶格版本号 / 顶格分类 / 2 格缩进编号正文）：
 * - 用户可见分类：新增 / 优化 / 修复 / 变更（输出至 Release Notes 与更新弹窗）
 * - 工程分类：工程与维护（仅留作 git log 留档，自动过滤）
 * - 旧式无分类纯编号提交：兜底归入「变更」，避免历史 tag 生成空白 Release
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const USER_SECTIONS = ["新增", "优化", "修复", "变更"];
export const ENGINEERING_SECTION = "工程与维护";
export const RELEASE_FOOTER_MARKER = "<!-- lincode-release-footer -->";

const ALL_SECTIONS = new Set([...USER_SECTIONS, ENGINEERING_SECTION]);
const SECTION_HEADER_RE = /^\s{0,2}(?:#{1,4}\s+)?(新增|优化|修复|变更|工程与维护)[:：]?\s*$/;
const NUMBERED_ITEM_RE = /^\s+\d+[.、]\s*(.+)$/;
const BULLET_ITEM_RE = /^\s+[-*]\s+(.+)$/;
const INDENTED_TEXT_RE = /^(\s{2,})(.+)$/;
const LEGACY_ITEM_RE = /^\s*\d+[.、]\s+(.+)$/;

const CODE_SIGNING_FOOTER = [
  "---",
  RELEASE_FOOTER_MARKER,
  "### Code signing policy",
  "Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/). See [Code signing policy](https://github.com/muanlin/LinCode#code-signing-policy) for details."
].join("\n");

export function parseStructuredCommitMessage(message) {
  const sections = Object.fromEntries(USER_SECTIONS.map((name) => [name, []]));
  const engineering = [];
  const legacyItems = [];
  let hasStructuredSection = false;
  let currentSection = null;
  let currentList = null;

  const lines = String(message ?? "").replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const headerMatch = SECTION_HEADER_RE.exec(rawLine);
    if (headerMatch) {
      hasStructuredSection = true;
      currentSection = headerMatch[1];
      currentList = currentSection === ENGINEERING_SECTION ? engineering : sections[currentSection];
      continue;
    }

    if (currentList) {
      const numberedMatch = NUMBERED_ITEM_RE.exec(rawLine);
      if (numberedMatch) {
        currentList.push(numberedMatch[1].trim());
        continue;
      }
      const bulletMatch = BULLET_ITEM_RE.exec(rawLine);
      if (bulletMatch) {
        currentList.push(bulletMatch[1].trim());
        continue;
      }
      const indentedMatch = INDENTED_TEXT_RE.exec(rawLine);
      if (indentedMatch) {
        const indentLen = indentedMatch[1].length;
        const text = indentedMatch[2].trim();
        if (indentLen >= 4 && currentList.length > 0) {
          currentList[currentList.length - 1] = `${currentList[currentList.length - 1]} ${text}`;
        } else {
          currentList.push(text);
        }
        continue;
      }
      // 遇到未缩进的非分类行，结束当前分类
      currentSection = null;
      currentList = null;
    }

    const legacyMatch = LEGACY_ITEM_RE.exec(rawLine);
    if (legacyMatch) {
      legacyItems.push(legacyMatch[1].trim());
    }
  }

  return {
    sections,
    engineering,
    legacyItems: hasStructuredSection ? [] : legacyItems
  };
}

export function extractReleaseNotesFromCommits(commits, options = {}) {
  const rawVersion = String(options.version ?? "").trim();
  const cleanVersion = rawVersion.replace(/^v/i, "");
  const date = typeof options.date === "string" && options.date.trim() ? options.date.trim() : "";
  const includeCodeSigningFooter = Boolean(options.includeCodeSigningFooter);
  const signingStatus = options.signingStatus;

  const aggregated = Object.fromEntries(USER_SECTIONS.map((name) => [name, []]));
  const seen = Object.fromEntries(USER_SECTIONS.map((name) => [name, new Set()]));
  const legacyItems = [];
  const seenLegacy = new Set();

  for (const commit of commits) {
    const parsed = parseStructuredCommitMessage(commit);
    for (const sec of USER_SECTIONS) {
      for (const item of parsed.sections[sec]) {
        if (!item || seen[sec].has(item)) continue;
        seen[sec].add(item);
        aggregated[sec].push(item);
      }
    }
    for (const item of parsed.legacyItems) {
      if (!item || seenLegacy.has(item)) continue;
      seenLegacy.add(item);
      legacyItems.push(item);
    }
  }

  const hasUserItems = USER_SECTIONS.some((sec) => aggregated[sec].length > 0);
  if (!hasUserItems && legacyItems.length > 0) {
    aggregated["变更"].push(...legacyItems);
  }

  const blocks = [];
  if (cleanVersion) {
    blocks.push(date ? `[${cleanVersion}] - ${date}` : `[${cleanVersion}]`);
  }

  for (const sec of USER_SECTIONS) {
    if (!ALL_SECTIONS.has(sec) || aggregated[sec].length === 0) continue;
    blocks.push([`### ${sec}`, ...aggregated[sec].map((item) => `- ${item}`)].join("\n"));
  }

  if (blocks.length === (cleanVersion ? 1 : 0)) {
    blocks.push("本版本主要包含内部工程维护与稳定性改进。");
  }

  let output = blocks.join("\n\n");
  if (signingStatus === "signed" || signingStatus === "unsigned") {
    output += "\n\n---\n" + RELEASE_FOOTER_MARKER + "\n### Windows installer signing\n" +
      (signingStatus === "signed" ? "Authenticode signatures verified as valid." : "Installers are not Authenticode-signed.") +
      "\nSee [code signing policy](https://github.com/muanlin/LinCode#code-signing-policy).";
  } else if (includeCodeSigningFooter) {
    output += `\n\n${CODE_SIGNING_FOOTER}`;
  }
  return `${output}\n`;
}

function parseCliArgs(argv) {
  const args = {
    tag: "",
    from: "",
    date: "",
    out: "",
    withSigningFooter: false,
    signingStatus: ""
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--tag" && argv[i + 1]) {
      args.tag = argv[++i];
    } else if (flag === "--from" && argv[i + 1]) {
      args.from = argv[++i];
    } else if (flag === "--date" && argv[i + 1]) {
      args.date = argv[++i];
    } else if (flag === "--out" && argv[i + 1]) {
      args.out = argv[++i];
    } else if (flag === "--signing-status" && argv[i + 1]) {
      args.signingStatus = argv[++i];
      if (!["signed", "unsigned"].includes(args.signingStatus)) throw new Error("Invalid signing status");
    } else if (flag === "--with-signing-footer") {
      args.withSigningFooter = true;
    }
  }
  return args;
}

function gitRun(gitArgs) {
  return execFileSync("git", gitArgs, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function resolveTargetRef(tag) {
  if (!tag) return "HEAD";
  return gitRun(["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
}
function resolveTagVersion(tag) {
  if (tag) return tag;
  if (process.env.GITHUB_REF_NAME) return process.env.GITHUB_REF_NAME;
  try {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf-8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // 忽略读取失败
  }
  return "";
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const tag = resolveTagVersion(opts.tag);
  const targetRef = resolveTargetRef(opts.tag || (process.env.GITHUB_REF_TYPE === "tag" ? tag : ""));

  // A formal master release is one squash commit; never collect internal WIP commits.
  const rawLog = opts.from
    ? gitRun(["log", `${opts.from}..${targetRef}`, "--format=%B%x1e"])
    : gitRun(["log", "-1", "--format=%B%x1e", targetRef]);
  const commits = rawLog
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean);

  let date = opts.date;
  if (!date) {
    try {
      date = gitRun(["show", "-s", "--format=%cs", targetRef]);
    } catch {
      date = new Date().toISOString().slice(0, 10);
    }
  }

  const markdown = extractReleaseNotesFromCommits(commits, {
    version: tag,
    date,
    includeCodeSigningFooter: opts.withSigningFooter,
    signingStatus: opts.signingStatus
  });

  if (opts.out) {
    const outPath = resolve(process.cwd(), opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, markdown, "utf-8");
  } else {
    process.stdout.write(markdown);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
