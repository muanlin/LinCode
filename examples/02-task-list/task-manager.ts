/**
 * LinCode - P1-3 练习：TypeScript 严格模式下的任务管理器
 *
 * 重点对照：
 * 1. interface 定义编译期契约（运行后会完全擦除，不占运行时开销）
 * 2. unknown 与类型收窄（Type Narrowing）：JSON.parse 的结果在运行时不可信，不能只用 `as` 断言
 * 3. catch (err: unknown)：异常捕获默认是 unknown，必须经过判断才能访问 .code / .message
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STORAGE_PATH = resolve(__dirname, "tasks.json");

export interface Task {
  id: string;
  title: string;
  completed: boolean;
  createdAt: string;
}

/**
 * 运行时类型守卫：校验从磁盘 JSON.parse 出来的数据是否真的符合 Task 结构
 */
function isValidTask(value: unknown): value is Task {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["id"] === "string" &&
    record["id"].length > 0 &&
    typeof record["title"] === "string" &&
    typeof record["completed"] === "boolean" &&
    typeof record["createdAt"] === "string"
  );
}

/**
 * 运行时类型守卫：判断异常是否带有 Node.js 系统错误码 (如 ENOENT)
 */
function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class TaskManager {
  private readonly tasks = new Map<string, Task>();
  private readonly storagePath: string;

  constructor(storagePath: string = DEFAULT_STORAGE_PATH) {
    this.storagePath = storagePath;
  }

  addTask(id: string, title: string): Task {
    if (!id || id.trim() === "") {
      throw new Error("任务 ID 必须是非空字符串");
    }
    if (!title || title.trim() === "") {
      throw new Error("任务标题必须是非空字符串");
    }
    if (this.tasks.has(id)) {
      throw new Error(`任务添加失败: ID '${id}' 已存在，禁止重复添加`);
    }

    const newTask: Task = {
      id,
      title: title.trim(),
      completed: false,
      createdAt: new Date().toISOString()
    };

    this.tasks.set(id, newTask);
    return newTask;
  }

  completeTask(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) {
      throw new Error(`任务操作失败: 找不到 ID 为 '${id}' 的任务`);
    }
    task.completed = true;
    return task;
  }

  listTasks(): Task[] {
    return Array.from(this.tasks.values());
  }

  async load(): Promise<void> {
    try {
      const rawData = await readFile(this.storagePath, "utf-8");
      const parsed: unknown = JSON.parse(rawData);

      if (!Array.isArray(parsed)) {
        throw new Error("存储格式非法: 根节点必须是任务数组");
      }

      this.tasks.clear();
      for (const item of parsed) {
        if (!isValidTask(item)) {
          throw new Error(`检测到损坏的任务项: ${JSON.stringify(item)}`);
        }
        this.tasks.set(item.id, item);
      }
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") {
        this.tasks.clear();
        return;
      }
      throw new Error(`读取任务文件失败 [${this.storagePath}]: ${getErrorMessage(err)}`);
    }
  }

  async save(): Promise<void> {
    const data = JSON.stringify(this.listTasks(), null, 2);
    await writeFile(this.storagePath, data, "utf-8");
  }
}

function printUsage(): void {
  console.log("用法: node examples/02-task-list/task-manager.ts <action> [...args]");
  console.log("支持的指令:");
  console.log("  add <id> <title>    - 添加新任务");
  console.log("  list                - 列出当前所有任务");
  console.log("  complete <id>       - 标记指定 ID 任务为已完成");
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const action = args[0];

  if (!action) {
    printUsage();
    return 1;
  }

  const manager = new TaskManager();

  try {
    await manager.load();

    switch (action) {
      case "add": {
        const id = args[1];
        const title = args[2];
        if (!id || !title) {
          console.error("错误: add 指令需要提供 <id> 和 <title>");
          printUsage();
          return 1;
        }
        const created = manager.addTask(id, title);
        await manager.save();
        console.log(`[成功] 已添加任务 [${created.id}]: ${created.title}`);
        break;
      }

      case "list": {
        const tasks = manager.listTasks();
        if (tasks.length === 0) {
          console.log("(当前任务清单为空)");
        } else {
          console.log("当前任务列表:");
          for (const t of tasks) {
            const status = t.completed ? "[已完成 √]" : "[待办   ]";
            console.log(`  ${status} #${t.id} - ${t.title} (${t.createdAt})`);
          }
        }
        break;
      }

      case "complete": {
        const id = args[1];
        if (!id) {
          console.error("错误: complete 指令需要提供 <id>");
          return 1;
        }
        const updated = manager.completeTask(id);
        await manager.save();
        console.log(`[成功] 任务 #${updated.id} 已标记为完成！`);
        break;
      }

      default:
        console.error(`错误: 未知指令 '${action}'`);
        printUsage();
        return 1;
    }
    return 0;
  } catch (err: unknown) {
    console.error(`[执行异常] ${getErrorMessage(err)}`);
    return 1;
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main()
    .then((code) => {
      if (code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((fatalErr: unknown) => {
      console.error("未捕获的致命错误:", fatalErr);
      process.exitCode = 1;
    });
}
