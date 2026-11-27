/**
 * LinCode - P1 练习：带文件持久化的任务管理器 (Task Manager)
 * 
 * 核心目标：
 * 1. 掌握 JavaScript 中的 Map 集合（对比 C 语言中的哈希表结构体）
 * 2. 掌握异步 I/O (Promise, async/await, node:fs/promises)
 * 3. 严格处理异常路径（文件不存在、JSON 格式损坏、重复 ID）
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 获得当前脚本所在目录与默认存储文件路径
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STORAGE_PATH = resolve(__dirname, "tasks.json");

/**
 * @typedef {Object} Task
 * @property {string} id - 任务唯一标识
 * @property {string} title - 任务描述
 * @property {boolean} completed - 是否完成
 * @property {string} createdAt - 创建时间 ISO 字符串
 */

export class TaskManager {
  /**
   * @param {string} storagePath - 数据持久化路径
   */
  constructor(storagePath = DEFAULT_STORAGE_PATH) {
    /** @type {Map<string, Task>} */
    this.tasks = new Map();
    this.storagePath = storagePath;
  }

  /**
   * 添加任务
   * 状态变化：若 ID 不存在，在 Map 中新增一条记入，返回新任务；若存在则抛出异常
   * @param {string} id 
   * @param {string} title 
   * @returns {Task}
   */
  addTask(id, title) {
    if (!id || typeof id !== "string") {
      throw new Error("任务 ID 必须是非空字符串");
    }
    if (!title || typeof title !== "string") {
      throw new Error("任务标题必须是非空字符串");
    }
    if (this.tasks.has(id)) {
      throw new Error(`任务添加失败: ID '${id}' 已存在，禁止重复添加`);
    }

    const newTask = {
      id,
      title: title.trim(),
      completed: false,
      createdAt: new Date().toISOString()
    };

    this.tasks.set(id, newTask);
    return newTask;
  }

  /**
   * 标记任务完成
   * @param {string} id 
   * @returns {Task}
   */
  completeTask(id) {
    const task = this.tasks.get(id);
    if (!task) {
      throw new Error(`任务操作失败: 找不到 ID 为 '${id}' 的任务`);
    }
    task.completed = true;
    return task;
  }

  /**
   * 获取所有任务列表
   * @returns {Task[]}
   */
  listTasks() {
    return Array.from(this.tasks.values());
  }

  /**
   * 异步加载任务数据
   * 失败分支考量：
   * 1. 文件不存在 (ENOENT) -> 正常视为空状态，不抛出崩溃异常
   * 2. 文件内容损坏或不是合法 JSON -> 抛出解析异常，避免静默覆盖
   */
  async load() {
    try {
      const rawData = await readFile(this.storagePath, "utf-8");
      const list = JSON.parse(rawData);
      
      if (!Array.isArray(list)) {
        throw new Error("存储格式非法: 根节点必须是任务数组");
      }

      this.tasks.clear();
      for (const item of list) {
        if (!item.id || typeof item.title !== "string") {
          throw new Error(`检测到损坏的任务项: ${JSON.stringify(item)}`);
        }
        this.tasks.set(item.id, item);
      }
    } catch (err) {
      // 在 C 语言中对应检查 errno == ENOENT
      if (err.code === "ENOENT") {
        this.tasks.clear();
        return;
      }
      throw new Error(`读取任务文件失败 [${this.storagePath}]: ${err.message}`);
    }
  }

  /**
   * 异步保存任务数据到磁盘
   */
  async save() {
    const list = this.listTasks();
    const data = JSON.stringify(list, null, 2);
    await writeFile(this.storagePath, data, "utf-8");
  }
}

/**
 * 打印用法
 */
function printUsage() {
  console.log("用法: node examples/02-task-list/task-manager.mjs <action> [...args]");
  console.log("支持的指令:");
  console.log("  add <id> <title>    - 添加新任务 (例如: add 1 '编写最小 Agent')");
  console.log("  list                - 列出当前所有任务");
  console.log("  complete <id>       - 标记指定 ID 任务为已完成");
}

/**
 * CLI 命令调度与执行
 * 演示异步函数入口处理
 */
async function main() {
  const args = process.argv.slice(2);
  const action = args[0];

  if (!action) {
    printUsage();
    return 1;
  }

  const manager = new TaskManager();

  try {
    // 1. 先异步恢复状态
    await manager.load();

    // 2. 根据用户指令分发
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
  } catch (err) {
    console.error(`[执行异常] ${err.message}`);
    return 1;
  }
}

// 仅当直接运行此文件时执行 CLI 交互（防止被 import 时触发副作用）
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main()
    .then((code) => {
      if (code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((fatalErr) => {
      console.error("未捕获的致命错误:", fatalErr);
      process.exitCode = 1;
    });
}
