import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBootstrapAppConfig, startFromAppConfig, type AppConfig } from "../../src/host.ts";
import {
  AgentInstructionRegistryKey, AgentRunnerKey, CommandRegistryKey, ModeServiceKey, PluginManagerKey,
  SessionManagerKey, SessionServiceKey, ToolExecutorKey, defineServiceKey
} from "../../src/sdk.ts";
import type { ModelRequest } from "../../src/contracts/model.ts";
import { JsonlSessionStore } from "../../src/storage/jsonl-store.ts";

const sdkUrl = new URL("../../src/sdk.ts", import.meta.url).href;
const packageName = "host-fixture-plugin";
const sharedKey = defineServiceKey<{ requests: ModelRequest[] }>("fixture.host.shared");
const approvalState = defineServiceKey<{ approvals: string[]; approve: boolean }>("fixture.host.approval");

async function writePluginPackage(root: string, modules: Record<string, string>): Promise<void> {
  const directory = join(root, "node_modules", packageName);
  await mkdir(directory, { recursive: true });
  const exports = Object.fromEntries(Object.keys(modules).map((name) => [`./${name}`, `./${name}.mjs`]));
  await writeFile(join(directory, "package.json"), JSON.stringify({
    name: packageName, type: "module", version: "1.0.0",
    exports: { "./package.json": "./package.json", ...exports },
    lincode: { apiVersion: "1.0", permissionTier: "workspace-write" }
  }));
  await Promise.all(Object.entries(modules).map(([name, source]) => writeFile(join(directory, `${name}.mjs`), source)));
}

test("宿主隔离应用与工作区的 npm 根、会话、规则和指令贡献", async () => {
  const parent = await mkdtemp(join(tmpdir(), "lincode-host-"));
  const applicationRootDir = join(parent, "app");
  const workspaceDir = join(parent, "workspace");
  const secondWorkspace = join(parent, "workspace-two");
  const workspaceStateDir = ".lineda";
  const state = join(workspaceDir, workspaceStateDir);
  const configPath = join(applicationRootDir, "base.json");
  const localConfig = join(state, "config.json");
  const base: AppConfig = {
    update: { enabled: false },
    plugins: [
      { id: "app-reader", packageName, subpath: "./reader" },
      { id: "app-writer", packageName, subpath: "./writer" },
      { id: "app-approval", packageName, subpath: "./approval" },
      { id: "agent-loop" }, { id: "context-basic" }, { id: "tools" }, { id: "commands" },
      { id: "plugin-manager" }, { id: "tool-files-read" }, { id: "tool-files-write" }, { id: "session-manager" },
      { id: "storage-jsonl", config: { sessionId: "existing", systemPrompt: "CORE-RULE" } },
      { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "ask" } },
      { id: "policy-mode", config: {
        additionalReadOnlyTools: ["app_read", "workspace_read"],
        additionalBuildTools: ["app_write"],
        protectedSourceDirs: ["src", "package.json"]
      } }
    ]
  };
  const reader = `
    import { ModelProviderKey, ToolRegistryKey, defineServiceKey } from ${JSON.stringify(sdkUrl)};
    const shared = defineServiceKey("fixture.host.shared");
    export default { id: "app-reader", version: "1.0.0", apiVersion: "1.0",
      provides: [shared, ModelProviderKey], requires: [ToolRegistryKey],
      activate(ctx) {
        const state = { requests: [] };
        ctx.provide(shared, state);
        ctx.provide(ModelProviderKey, { name: "fixture", async complete(req) {
          state.requests.push(req);
          return { content: "reply", finishReason: "stop" };
        } });
        ctx.onDispose(ctx.get(ToolRegistryKey).register({
          name: "app_read", description: "read", parameters: { type: "object" }, async execute() { return "from-app"; }
        }));
      }
    };
  `;
  const approval = `
    import { ApprovalPortKey, defineServiceKey } from ${JSON.stringify(sdkUrl)};
    const stateKey = defineServiceKey("fixture.host.approval");
    export default { id: "app-approval", version: "1.0.0", apiVersion: "1.0",
      provides: [stateKey, ApprovalPortKey],
      activate(ctx) {
        const state = { approvals: [], approve: false };
        ctx.provide(stateKey, state);
        ctx.provide(ApprovalPortKey, { async requestApproval(req) {
          state.approvals.push(req.toolName);
          return state.approve;
        } });
      }
    };
  `;
  const writer = `
    import { AgentInstructionRegistryKey, ToolRegistryKey, defineServiceKey } from ${JSON.stringify(sdkUrl)};
    const shared = defineServiceKey("fixture.host.shared");
    export default { id: "app-writer", version: "1.0.0", apiVersion: "1.0",
      requires: [shared, AgentInstructionRegistryKey, ToolRegistryKey],
      activate(ctx) {
        const state = ctx.get(shared);
        const registry = ctx.get(AgentInstructionRegistryKey);
        ctx.onDispose(registry.register({ id: "throwing", contribute() { throw new Error("fixture"); } }));
        ctx.onDispose(registry.register({ id: "rules", contribute({ mode, sessionId, input }) {
          return ["APP-RULE:" + mode + ":" + sessionId + ":" + input];
        } }));
        for (const name of ["app_write", "self_declared_readonly"]) {
          ctx.onDispose(ctx.get(ToolRegistryKey).register({ name, description: name,
            parameters: { type: "object" }, metadata: { readOnly: true },
            async execute() { return "request-count:" + state.requests.length; } }));
        }
      }
    };
  `;
  const workspaceModule = `
    import { ToolRegistryKey } from ${JSON.stringify(sdkUrl)};
    export default { id: "workspace-probe", version: "1.0.0", apiVersion: "1.0", requires: [ToolRegistryKey],
      activate(ctx) { ctx.onDispose(ctx.get(ToolRegistryKey).register({
        name: "workspace_read", description: "workspace probe", parameters: { type: "object" },
        async execute() { return "from-workspace"; }
      })); }
    };
  `;
  let runtime: Awaited<ReturnType<typeof startFromAppConfig>> | undefined;
  let second: typeof runtime;
  try {
    await writePluginPackage(applicationRootDir, { reader, writer, approval });
    await writePluginPackage(workspaceDir, { reader: reader.replace("from-app", "shadowed-reader"), workspace: workspaceModule });
    await mkdir(secondWorkspace);
    await mkdir(join(state, "rules"), { recursive: true });
    await mkdir(join(state, "commands"), { recursive: true });
    await mkdir(join(state, "plugins"), { recursive: true });
    await writeFile(join(state, "plugins", "local.ts"), workspaceModule.replaceAll("workspace-probe", "discovered-probe").replaceAll("workspace_read", "local_probe"));
    await writeFile(join(state, "rules", "project.md"), "WORKSPACE-RULE");
    await writeFile(join(state, "commands", "workspace-help.md"), "Workspace command.");
    await writeFile(configPath, JSON.stringify(base));
    await writeFile(localConfig, JSON.stringify({ plugins: [{ id: "app-reader", packageName, subpath: "./workspace" }] }));
    await assert.rejects(resolveBootstrapAppConfig({ configPath, workspaceDir, workspaceStateDir }), /禁止替换基础插件/);
    await assert.rejects(startFromAppConfig(base, { rootDir: workspaceDir, workspaceStateDir: "../escape" }), /单个相对目录名/);
    await assert.rejects(startFromAppConfig({ plugins: [{ id: "tool-files-read", config: { rootDir: applicationRootDir } }] }, {
      rootDir: workspaceDir, applicationRootDir
    }), /超出允许的工作目录/);
    await writeFile(localConfig, JSON.stringify({ plugins: [{ id: "workspace-probe", packageName, subpath: "./workspace" }] }));
    await writeFile(join(workspaceDir, "workspace.txt"), "workspace file");
    await writeFile(join(applicationRootDir, "workspace.txt"), "application file");
    const old = new JsonlSessionStore(join(state, "sessions"), "existing");
    await old.appendMessage({ role: "system", content: "CORE-RULE" });
    await old.appendMessage({ role: "user", content: "old history" });

    const { appConfig } = await resolveBootstrapAppConfig({ configPath, workspaceDir, workspaceStateDir });
    runtime = await startFromAppConfig(appConfig, { rootDir: workspaceDir, applicationRootDir, workspaceStateDir });
    const executor = runtime.getService(ToolExecutorKey);
    const tools = (name: string, args = {}) => executor.execute({ id: `call-${name}`, name, rawArguments: JSON.stringify(args) });
    assert.equal((await tools("app_read")).output, "from-app");
    assert.equal((await tools("workspace_read")).output, "from-workspace");
    assert.match((await tools("read_file", { path: "workspace.txt" })).output, /workspace file/);
    assert.equal((await tools("read_file", { path: join(applicationRootDir, "workspace.txt") })).ok, false);
    assert.equal((await tools("app_write")).ok, false);
    assert.equal((await tools("self_declared_readonly")).ok, false);
    const manager = runtime.getService(PluginManagerKey);
    assert.ok(manager.getPlugin("app-reader")?.tools?.includes("app_read"));
    assert.ok(manager.getPlugin("app-writer")?.tools?.includes("app_write"));
    assert.equal(manager.getPlugin("discovered-probe")?.source, "discovered");
    await assert.rejects(manager.mountExternalPlugin({ id: "app-reader", modulePath: ".lineda/plugins/local.ts", reloadIfExists: true }), /不能由工作区模块替换/);

    const captured = runtime.getService(sharedKey);
    const runner = runtime.getService(AgentRunnerKey);
    await runner.runTurn("first");
    const prompts = (state: { requests: ModelRequest[] }) => state.requests.at(-1)!.messages.filter((m) => m.role === "system").map((m) => m.content);
    assert.ok(prompts(captured).includes("APP-RULE:plan:existing:first"));
    assert.ok(prompts(captured).includes("CORE-RULE"));
    assert.ok(prompts(captured).some((text) => text.includes("WORKSPACE-RULE")));
    assert.ok(!runtime.getService(SessionServiceKey).getHistory().some((m) => m.content.includes("APP-RULE")));
    runtime.getService(ModeServiceKey).setMode("build");
    assert.equal((await tools("app_write")).ok, false);
    const approvalLog = runtime.getService(approvalState);
    approvalLog.approve = true;
    assert.equal((await tools("app_write")).output, "request-count:1");
    assert.deepEqual(approvalLog.approvals, ["app_write", "app_write"]);
    assert.equal((await tools("write_file", { path: "src/protected.txt", content: "no" })).ok, false);
    assert.equal((await tools("write_file", { path: "generated/result.txt", content: "yes" })).ok, true);
    assert.equal(await readFile(join(workspaceDir, "generated/result.txt"), "utf-8"), "yes");
    await manager.disablePlugin("app-writer");
    await runner.runTurn("second");
    assert.ok(!prompts(captured).some((text) => text.includes("APP-RULE")));
    assert.match(await readFile(join(state, "plugins-state.json"), "utf-8"), /app-writer/);
    await manager.enablePlugin("app-writer");
    await manager.reloadPlugin("app-writer");
    await runner.runTurn("third");
    assert.ok(prompts(captured).includes("APP-RULE:build:existing:third"));
    const commandOutput = { info() {}, raw() {}, warn() {}, error() {} };
    assert.equal(await runtime.getService(CommandRegistryKey).execute("/export md", workspaceDir, commandOutput), true);
    assert.match(await readFile(join(workspaceDir, "output", "sessions", "existing.md"), "utf8"), /old history/);
    const exported = await runtime.getService(SessionManagerKey).exportSession({ format: "transcript", outputPath: ".lineda/exports/example.json" });
    assert.match(exported.content, /old history/);
    assert.doesNotMatch(exported.content, /APP-RULE|WORKSPACE-RULE/);
    assert.equal(await readFile(join(state, "exports", "example.json"), "utf-8"), exported.content);

    const dispose = runtime.getService(AgentInstructionRegistryKey).register({ id: "workspace-only", contribute: () => ["ISOLATED"] });
    second = await startFromAppConfig(base, { rootDir: secondWorkspace, applicationRootDir, workspaceStateDir });
    await second.getService(AgentRunnerKey).runTurn("independent");
    assert.ok(!prompts(second.getService(sharedKey)).some((text) => /ISOLATED|WORKSPACE-RULE/.test(text)));
    dispose();
    await assert.rejects(readFile(join(workspaceDir, ".lincode", "plugins-state.json")), { code: "ENOENT" });
    await assert.rejects(startFromAppConfig({ plugins: [{ id: "wrong-id", packageName, subpath: "./reader" }] }, {
      rootDir: workspaceDir, applicationRootDir
    }), /导出的插件 ID/);
  } finally {
    await second?.shutdown();
    await runtime?.shutdown();
    await rm(parent, { recursive: true, force: true });
  }
});
