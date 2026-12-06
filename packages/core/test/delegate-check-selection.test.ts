import { expect, it, vi } from "vitest";

import { delegateToolSpecs, executeDelegateTool } from "../src/ant/delegate.js";
import type { DelegateBridge, DelegateContext } from "../src/ant/delegate.js";

// Pure tool boundary: only the bridge is replaced. No Worker, model, IO, timers or cleanup run.
function fixture() {
  const spawn = vi.fn<DelegateBridge["spawnSubtask"]>().mockResolvedValue({
    decision: "queue",
    taskId: "child",
    reason: "original host admission",
  });
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected delegation operation");
  };
  const bridge: DelegateBridge = {
    spawnSubtask: spawn,
    waitSubtasks: unexpected,
    retrySubtask: unexpected,
    abandonSubtask: unexpected,
  };
  const context: DelegateContext = {
    parentTaskId: "original-parent",
    parentSignal: new AbortController().signal,
    workspaceRoot: "original-semantic-root",
    sourceExecutionRoot: "original-execution-root",
    sourceKind: "session",
  };
  return { spawn, bridge, context };
}

it("passes selected IDs to the original host without accepting model-supplied host authority", async () => {
  const f = fixture();
  const output = await executeDelegateTool(
    "spawn_ant",
    JSON.stringify({
      task: "create report.txt",
      files: ["report.txt"],
      checkIds: ["report-exact", "report-format"],
      parentTaskId: "foreign-parent",
      sourceExecutionRoot: "foreign-execution-root",
      sourceKind: "hunt",
      huntPlan: { deliverable: "answer", checkIds: [] },
    }),
    f.bridge,
    f.context,
  );
  expect(output).toContain("已排队");
  expect(f.spawn).toHaveBeenCalledExactlyOnceWith({
    ...f.context,
    task: "create report.txt",
    caste: "worker",
    kind: "code",
    files: ["report.txt"],
    checkIds: ["report-exact", "report-format"],
    turns: 10,
  });
  const spec = delegateToolSpecs().find((tool) => tool.name === "spawn_ant");
  expect(spec?.parameters).toHaveProperty("properties.checkIds.type", "array");
});

it("rejects an empty, duplicated, oversized or command-shaped selection before host submission", async () => {
  const f = fixture();
  for (const checkIds of [
    [],
    ["same", "same"],
    Array.from({ length: 33 }, (_, i) => `c${i}`),
    [{ argv: ["untrusted"] }],
    ["../outside"],
  ]) {
    const output = await executeDelegateTool(
      "spawn_ant",
      JSON.stringify({ task: "create report.txt", files: ["report.txt"], checkIds }),
      f.bridge,
      f.context,
    );
    expect(output).toContain("错误：checkIds");
  }
  expect(f.spawn).not.toHaveBeenCalled();
});

it("leaves omitted scout checks to host admission without inventing a selection", async () => {
  const f = fixture();
  await executeDelegateTool(
    "spawn_ant",
    JSON.stringify({ task: "read project description", caste: "scout", kind: "review" }),
    f.bridge,
    f.context,
  );
  expect(f.spawn).toHaveBeenCalledOnce();
  expect(f.spawn.mock.calls[0]?.[0]).not.toHaveProperty("checkIds");
});
