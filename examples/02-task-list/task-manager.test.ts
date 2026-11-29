/**
 * LinCode - P1-3 练习：TypeScript 版 TaskManager 自动化测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { TaskManager } from "./task-manager.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_STORAGE = resolve(__dirname, "test-tasks.json");

async function cleanup(): Promise<void> {
  await rm(TEST_STORAGE, { force: true });
}

test("TaskManager (TS) 基础功能与运行时边界校验测试", async (t) => {
  await cleanup();
  t.after(async () => {
    await cleanup();
  });

  await t.test("初始加载：文件不存在时应正常解析为空 Map", async () => {
    const manager = new TaskManager(TEST_STORAGE);
    await manager.load();
    assert.equal(manager.listTasks().length, 0);
  });

  await t.test("添加任务与查重：重复 ID 应抛出受控异常", () => {
    const manager = new TaskManager(TEST_STORAGE);
    const task = manager.addTask("ts-1", "配置严格类型检查");
    assert.equal(task.id, "ts-1");
    assert.equal(task.completed, false);

    assert.throws(() => manager.addTask("ts-1", "重复添加"), /已存在/);
  });

  await t.test("状态流转：完成任务与不存在 ID 防御", () => {
    const manager = new TaskManager(TEST_STORAGE);
    manager.addTask("ts-2", "理解 unknown 类型收窄");
    const updated = manager.completeTask("ts-2");
    assert.equal(updated.completed, true);

    assert.throws(() => manager.completeTask("missing"), /找不到/);
  });

  await t.test("持久化与恢复：save 后重新 load 能完整还原", async () => {
    const m1 = new TaskManager(TEST_STORAGE);
    m1.addTask("ts-persist", "验证 TS 持久化");
    await m1.save();

    const m2 = new TaskManager(TEST_STORAGE);
    await m2.load();
    const tasks = m2.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.id, "ts-persist");
  });

  await t.test("边界防御：JSON 格式合法但字段缺失时，isValidTask 应拒绝加载", async () => {
    await writeFile(TEST_STORAGE, JSON.stringify([{ id: "bad", completed: "not-boolean" }]), "utf-8");
    const manager = new TaskManager(TEST_STORAGE);
    await assert.rejects(() => manager.load(), /损坏的任务项/);
  });
});
