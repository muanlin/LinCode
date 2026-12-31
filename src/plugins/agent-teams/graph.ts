/**
 * 团队编排插件 — DAG 依赖校验、拓扑深度与写入范围冲突检测
 */

import { isAbsolute, posix, relative, resolve } from "node:path";
import type { TeamTask } from "./types.ts";

export function normalizeScopePath(raw: string, rootDir?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "*" || trimmed === ".") return "*";
  let rel = trimmed.replace(/\\/g, "/");
  if (rootDir && isAbsolute(trimmed)) {
    rel = relative(resolve(rootDir), resolve(trimmed)).replace(/\\/g, "/");
  }
  const normalized = posix.normalize(rel).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized === ".") return "*";
  if (normalized === ".." || normalized.startsWith("../") || isAbsolute(normalized)) {
    throw new Error(`非法写入范围路径（越界）: '${raw}'`);
  }
  return normalized;
}

export function normalizeScopeList(raw: readonly string[] | undefined, rootDir?: string): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const norm = normalizeScopePath(item, rootDir);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function scopesConflict(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  for (const left of a) {
    if (left === "*") return true;
    for (const right of b) {
      if (right === "*") return true;
      if (left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)) {
        return true;
      }
    }
  }
  return false;
}

export function pathWithinScope(targetPath: string, writeScope: readonly string[], rootDir?: string): boolean {
  if (writeScope.length === 0) return false;
  let norm: string;
  try {
    norm = normalizeScopePath(targetPath, rootDir);
  } catch {
    return false;
  }
  if (!norm) return false;
  for (const allowed of writeScope) {
    if (allowed === "*") return true;
    if (norm === allowed || norm.startsWith(`${allowed}/`)) return true;
  }
  return false;
}

export function validateTaskDependencies(
  tasks: readonly TeamTask[],
  taskId: string,
  dependencies: readonly string[]
): void {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set<string>();
  for (const dep of dependencies) {
    if (dep === taskId) {
      throw new Error(`任务 '${taskId}' 不能依赖自身`);
    }
    if (seen.has(dep)) {
      throw new Error(`任务 '${taskId}' 存在重复依赖 '${dep}'`);
    }
    seen.add(dep);
    if (!byId.has(dep)) {
      throw new Error(`任务 '${taskId}' 引用了不存在的依赖 '${dep}'`);
    }
  }

  // 构建邻接表并执行 DFS 检测循环依赖
  const depsOf = new Map<string, readonly string[]>();
  for (const t of tasks) {
    depsOf.set(t.id, t.dependencies);
  }
  depsOf.set(taskId, dependencies);

  const visited = new Set<string>();
  const stack = new Set<string>();
  const hasCycle = (id: string): boolean => {
    if (stack.has(id)) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    stack.add(id);
    for (const next of depsOf.get(id) ?? []) {
      if (hasCycle(next)) return true;
    }
    stack.delete(id);
    return false;
  };

  if (hasCycle(taskId)) {
    throw new Error(`任务 '${taskId}' 的依赖会导致循环依赖`);
  }
}

export function unsatisfiedDependencies(
  tasks: readonly TeamTask[],
  dependencies: readonly string[]
): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return dependencies.filter((id) => byId.get(id)?.status !== "completed");
}

export function computeTaskDepths(tasks: readonly TeamTask[]): Map<string, number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const cached = depths.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    const task = byId.get(id);
    if (!task) return 0;
    visiting.add(id);
    const deps = task.dependencies.filter((d) => byId.has(d));
    const depth = deps.length === 0 ? 0 : 1 + Math.max(...deps.map(depthOf));
    visiting.delete(id);
    depths.set(id, depth);
    return depth;
  };
  for (const t of tasks) depthOf(t.id);
  return depths;
}

export function isTaskReady(tasks: readonly TeamTask[], task: TeamTask): boolean {
  if (task.status !== "pending") return false;
  if (unsatisfiedDependencies(tasks, task.dependencies).length > 0) return false;
  for (const other of tasks) {
    if (other.id === task.id) continue;
    if (other.status === "claimed" || other.status === "in_progress") {
      if (scopesConflict(task.writeScope, other.writeScope)) {
        return false;
      }
    }
  }
  return true;
}
