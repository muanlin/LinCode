import type { ToolResult } from "../contracts/tool.ts";

// 提示仅供下一次决策，不拦截调用，也不把工具正文提升到系统指令。
export class ToolRecovery {
  private blocked = new Set<string>();
  private last = "";
  private probes = 0;
  private hint = "";

  reset() {
    this.blocked.clear();
    this.last = this.hint = "";
    this.probes = 0;
  }

  observe({ toolName, outcome, ok }: ToolResult, probe = false) {
    if (outcome?.stateChanged) this.reset();
    if (outcome?.retryAdvice === "safe" || outcome?.stopToolCalls || outcome?.category === "policy") return;
    if (this.last && probe && toolName !== this.last) {
      if ([3, 7].includes(++this.probes)) {
        this.hint = `[策略检查] ${this.last} 遇阻后已查阅文件或工具目录 ${this.probes} 次。判断新增证据能否消除阻因。若不能，复用已加载定义，改查实际状态、改走其他路径或说明缺口。仅在实现本身与任务相关时继续查源码。`;
      }
    } else if (!ok || (outcome && outcome.status !== "succeeded")) {
      if (this.blocked.has(toolName)) {
        this.hint = `[策略检查] ${toolName} 又遇阻。对比回执，修正实际前提或取得新证据后再试。落盘不明先只读核对，否则考虑其他方案或上游修改。`;
      }
      this.blocked.add(toolName);
      this.last = toolName;
      this.probes = 0;
    } else {
      this.blocked.delete(toolName);
      if (this.last === toolName) this.last = this.hint = "";
    }
  }

  takeHint() {
    const hint = this.hint;
    this.hint = "";
    return hint;
  }
}
