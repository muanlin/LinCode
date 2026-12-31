/**
 * LinCode - agent-skills (SKILL.md) 单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentInstructionRegistryPlugin } from "../../src/plugins/agent-instructions.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createAgentSkillsPlugin, parseSkillFrontmatter } from "../../src/plugins/agent-skills.ts";
import {
  AgentInstructionRegistryKey,
  SkillRegistryServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";

test("agent-skills SKILL.md 发现、渐进式索引与安全边界", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-skills-"));
  const userDir = await mkdtemp(join(tmpdir(), "lincode-skills-user-"));
  try {
    const wsSkillDir = join(dir, ".lincode", "skills", "code-review");
    const refDir = join(wsSkillDir, "references");
    await mkdir(refDir, { recursive: true });
    await writeFile(
      join(wsSkillDir, "SKILL.md"),
      "---\nname: code-review\ndescription: 代码审查清单\nversion: 1.2.0\ntags: [review, qa]\n---\n\n# Review Guide\nCheck types and tests.\n",
      "utf-8"
    );
    await writeFile(join(refDir, "checklist.md"), "1. Check edge cases\n", "utf-8");

    // 同名技能在用户目录应被工作区优先级覆盖
    const dupUserDir = join(userDir, "code-review");
    await mkdir(dupUserDir, { recursive: true });
    await writeFile(join(dupUserDir, "SKILL.md"), "---\nname: code-review\ndescription: USER_DUP\n---\nold\n", "utf-8");

    const parsed = parseSkillFrontmatter("---\nname: demo\ntags: [a, b]\n---\nhello");
    assert.deepEqual(parsed.tags, ["a", "b"]);
    assert.equal(parsed.body, "hello");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createAgentInstructionRegistryPlugin() },
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["skill_list", "skill_load"] } },
        { plugin: createToolsPlugin() },
        { plugin: createAgentSkillsPlugin(dir), config: { rootDir: dir, userSkillsDir: userDir } }
      ]);

      const svc = runtime.getService(SkillRegistryServiceKey);
      const list = svc.listSkills();
      assert.equal(list.length, 1);
      assert.equal(list[0]?.description, "代码审查清单");
      assert.equal(list[0]?.source, "workspace");

      const inst = await runtime.getService(AgentInstructionRegistryKey).collect(
        { sessionId: "s1", mode: "build", input: "hi", placement: "static" },
        2000
      );
      assert.ok(inst.some((t) => t.includes("code-review") && t.includes("代码审查清单")));

      const toolReg = runtime.getService(ToolRegistryKey);
      const loaded = await toolReg.get("skill_load")!.execute({ name: "code-review" });
      assert.match(loaded, /Review Guide/);

      const ref = await toolReg.get("skill_load")!.execute({ name: "code-review", referencePath: "references/checklist.md" });
      assert.match(ref, /Check edge cases/);

      await assert.rejects(
        () => toolReg.get("skill_load")!.execute({ name: "code-review", referencePath: "../outside.md" }),
        /权限拒绝|超出/
      );
    } finally {
      await runtime.shutdown();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(userDir, { recursive: true, force: true });
  }
});
