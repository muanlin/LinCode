/** 文件操作共用一份预检清单：策略审查所有子项，执行只使用已批准的路径。 */
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isInsideRoot, isSensitivePath } from "../core/shared/path-guard.ts";

export type FileOperation = "create_directory" | "copy_file" | "move_file";
export interface FilePair { path: string; targetPath: string }
interface Entry extends FilePair { directory: boolean; identity: string; stamp: string }
export interface FilePlan {
  root: string;
  requests: FilePair[];
  entries: Entry[];
  scope: string;
}

function fileRequests(name: FileOperation, args: Record<string, unknown>): FilePair[] {
  const create = name === "create_directory";
  const field = create ? "paths" : "items";
  const batch = args[field];
  const values = batch === undefined ? [create ? args.path : args] : batch;
  if (!Array.isArray(values) || !values.length || (batch !== undefined && Object.keys(args).length !== 1)) {
    throw new Error(`参数校验失败: 单项与批量形式不能混用，${field} 必须是非空数组`);
  }
  return values.map((value: unknown) => {
    if (create && typeof value === "string" && value.trim()) return { path: value, targetPath: value };
    if (!create && value && typeof value === "object" && Object.keys(value).length === 2 &&
        "path" in value && typeof value.path === "string" && value.path.trim() &&
        "targetPath" in value && typeof value.targetPath === "string" && value.targetPath.trim()) {
      return { path: value.path, targetPath: value.targetPath };
    }
    throw new Error(create ? "path 必须是非空字符串" : "每项都须提供非空字符串 path 和 targetPath");
  });
}

function fileScope(name: FileOperation, requests: FilePair[]): string {
  return requests.map(({ path, targetPath }) => name === "create_directory" ? path : `${path} → ${targetPath}`).join("；");
}

function checkPath(root: string, path: string, state: string): void {
  const parts = path.split(/[\\/]/);
  const absolute = resolve(root, path);
  if (!path.trim() || path.includes("\0") || isAbsolute(path) || /^[\\/]|^[a-z]:/i.test(path) ||
      parts.includes("..") || !isInsideRoot(root, absolute) || !relative(root, absolute)) {
    throw new Error(`仅允许工作区内相对路径，不能包含 '..' 或指向根目录: ${path}`);
  }
  if (process.platform === "win32" && parts.some((part) => part !== "." &&
      (/[:*?"<>|]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)))) {
    throw new Error(`非法 Windows 路径: ${path}`);
  }
  const top = relative(root, absolute).split(sep)[0]!.toLowerCase();
  if (top === ".lincode" || top === state.toLowerCase() ||
      parts.some((part) => isSensitivePath(root, join(root, part)))) {
    throw new Error(`权限拒绝: 工作区状态或敏感路径 '${path}'`);
  }
}

// 假如只校验 realpath，悬空链接和指向工作区内部的链接会漏检。
export async function inspectPath(root: string, path: string) {
  let current = root;
  let info;
  const parts = relative(root, resolve(root, path)).split(sep);
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    try {
      info = await lstat(current);
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return undefined;
      throw err;
    }
    if (info.isSymbolicLink() || relative(current, await realpath(current))) {
      throw new Error(`拒绝符号链接、目录联接或路径别名: ${path}`);
    }
    if (!info.isDirectory() && i !== parts.length - 1) throw new Error(`父路径不是目录: ${path}`);
  }
  return info;
}

// ToolExecutor 按调用传递同一 args 对象；审批后或钩子运行期间变动的清单不得执行。
const checked = new WeakMap<object, FilePlan>();

export async function planFiles(
  name: FileOperation, args: Record<string, unknown>,
  { rootDir, workspaceStateDir = ".lincode" }: { rootDir: string; workspaceStateDir?: string | undefined },
  signal?: AbortSignal, forPolicy = false
): Promise<FilePlan> {
  const root = await realpath(rootDir);
  const requests = fileRequests(name, args);
  const entries: Entry[] = [];
  const create = name === "create_directory";
  const overlaps = (a: string, b: string) => isInsideRoot(resolve(root, a), resolve(root, b));

  async function visit(path: string, targetPath: string): Promise<void> {
    signal?.throwIfAborted();
    checkPath(root, path, workspaceStateDir);
    checkPath(root, targetPath, workspaceStateDir);
    const source = await inspectPath(root, path);
    if (!source || !(source.isDirectory() || source.isFile())) {
      throw new Error(`源不存在、为链接或不是普通文件/目录: ${path}`);
    }
    const directory = source.isDirectory();
    entries.push({
      path, targetPath, directory, identity: source.dev + ":" + source.ino,
      stamp: [source.size, source.mtimeMs, source.ctimeMs].join(":")
    });
    if (directory) {
      for (const child of (await readdir(join(root, path))).sort()) {
        await visit(join(path, child), join(targetPath, child));
      }
    }
  }

  for (const [i, { path, targetPath }] of requests.entries()) {
    signal?.throwIfAborted();
    checkPath(root, targetPath, workspaceStateDir);
    const existing = await inspectPath(root, targetPath);
    if (create) {
      if (existing && !existing.isDirectory()) throw new Error(`目标不是目录: ${path}`);
      entries.push({ path, targetPath, directory: true, identity: existing ? existing.dev + ":" + existing.ino : "", stamp: "" });
      continue;
    }
    if (existing) throw new Error(`目标已存在，拒绝覆盖 '${targetPath}'`);
    if (requests.some((other, j) => overlaps(other.path, targetPath) ||
        (j !== i && (overlaps(other.targetPath, targetPath) ||
          (name === "move_file" && overlaps(other.path, path)))))) {
      throw new Error(`不允许递归到源内、重复或嵌套的目标或移动源: ${path} → ${targetPath}`);
    }
    await visit(path, targetPath);
  }

  const plan = { root, requests, entries, scope: fileScope(name, requests) };
  if (forPolicy) checked.set(args, plan);
  else {
    const approved = checked.get(args);
    if (approved && JSON.stringify(approved) !== JSON.stringify(plan)) {
      throw new Error("审批期间源或目标发生变化，请重新检查后再操作");
    }
  }
  return plan;
}
