/**
 * LinCode - P1 练习：Task Manager 自动化测试
 * 
 * 使用 Node.js 24 原生测试运行器 (node:test) 和断言库 (node:assert/strict)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { TaskManager } from "./task-manager.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_STORAGE = resolve(__dirname, "test-tasks.json");

// 辅助清理测试产生的临时文件
async function cleanup() {
  try {
    await rm(TEST_STORAGE, { force: true });
  } catch {
    // 忽略
  }
}

test("TaskManager 基础功能与异常边界测试", async (t) => {
  await cleanup();
  t.after(async () => {
    await cleanup();
  });

  await t.test("初始加载：文件不存在时应正常解析为空 Map，不抛出异常", async () => {
    const manager = new TaskManager(TEST_STORAGE);
    await manager.load();
    assert.equal(manager.listTasks().length, 0);
  });

  await t.test("添加任务与查重：成功添加后再次添加相同 ID 应抛出受控异常", async () => {
    const manager = new TaskManager(TEST_STORAGE);
    const task = manager.addTask("task-1", "编写 Agent 微内核");
    assert.equal(task.id, "task-1");
    assert.equal(task.completed, false);

    // 重复添加
    assert.throws(
      () => manager.addTask("task-1", "重复添加"),
      /已存在/
    );
  });

  await t.test("状态流转：完成任务与标记不存在的任务", async () => {
    const manager = new TaskManager(TEST_STORAGE);
    manager.addTask("task-2", "学习 Promise 异常处理");
    const updated = manager.completeTask("task-2");
    assert.equal(updated.completed, true);

    // 针对不存在的任务
    assert.throws(
      () => manager.completeTask("non-existent"),
      /找不到/
    );
  });

  await t.test("持久化与恢复：save() 写入文件后，重新实例化的 manager.load() 能完整还原", async () => {
    const m1 = new TaskManager(TEST_STORAGE);
    m1.addTask("t-persist", "验证持久化");
    await m1.save();

    const m2 = new TaskManager(TEST_STORAGE);
    await m2.load();
    const tasks = m2.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, "t-persist");
    assert.equal(tasks[0].title, "验证持久化");
  });
});
