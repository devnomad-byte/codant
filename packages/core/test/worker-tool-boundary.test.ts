import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { WorkerAnt, checkBashCommandPolicy, workerToolSpecs } from "../src/ant/worker.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { WriteScopeRegistry } from "../src/ant/write-scope.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import type * as ModelConfig from "../src/model/config.js";
import type * as Hooks from "../src/hooks.js";
import type { NeutralMessage, WireAdapter } from "../src/model/types.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";

const execution = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("../src/ant/edit-tools.js", () => ({
  executeWriteFile: execution.write,
  executeEditFile: execution.write,
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("../src/hooks.js", async (original) => {
  const actual = await original<typeof Hooks>();
  return { ...actual, hookEngine: () => new actual.HookEngine(undefined) };
});
beforeEach(() => {
  execution.write.mockReset();
  execution.write.mockResolvedValue({ output: "mock write result" });
});

async function toolTurn(
  options: { mode?: PermissionMode; abort?: boolean; stale?: boolean; conflict?: boolean } = {},
): Promise<string> {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "codant-worker-tool-boundary-"));
  const bus = new PheromoneBus(new FakeClock());
  const controller = new AbortController();
  const task = bus.submit({ title: "worker boundary" });
  const scope = new WriteScopeRegistry();
  if (options.conflict) scope.acquireWildcard("other", 1);
  let step = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete() {
      throw new Error("unexpected nonstream model");
    },
    async *stream() {
      if (step++ > 0) {
        yield { kind: "text-delta", text: "fixture completed" };
        yield { kind: "finish", reason: "stop" };
        return;
      }
      if (options.abort) controller.abort();
      if (options.stale) bus.release(task.id, "worker", 1);
      yield {
        kind: "tool-call",
        call: {
          callId: "call",
          name: "write_file",
          arguments: JSON.stringify({ path: "mock.txt", content: "only mocked" }),
        },
      };
      yield { kind: "finish", reason: "tool_use" };
    },
  };
  const model = {
    bind: async () => ({
      alias: "mock",
      provider: "mock",
      wire: "openai-chat-completions",
      baseUrl: "unused",
      model: "mock",
      apiKey: "",
      contextWindow: 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    }),
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "test" }),
  } as unknown as ModelClient;
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot,
    id: "worker",
    signal: controller.signal,
    writeScope: scope,
    getMode: () => options.mode ?? "auto",
    limits: { maxTurns: 1, maxToolRounds: 1, trailAmount: 1, idleTimeoutS: 1 },
  });
  bus.claim(task.id, worker.id);
  const history: NeutralMessage[] = [];
  const turn = await worker.runMessage({
    sessionId: "session",
    taskId: task.id,
    generation: 1,
    text: "test",
    projectDoc: { content: "", files: [], truncated: false },
    history,
  });
  return (
    (history.find((message) => message.role === "tool")?.content as string | undefined) ??
    turn.reply
  );
}

describe("Worker tool boundary extraction baseline", () => {
  it("keeps tool descriptors and read/write/plan tool names", () => {
    expect(workerToolSpecs().map((tool) => tool.name)).toEqual([
      "read_file",
      "glob",
      "grep",
      "list_dir",
      "update_plan",
      "edit_file",
      "apply_patch",
      "bash",
      "web_fetch",
      "write_file",
    ]);
  });

  it.each(["plan", "abort", "conflict"] as const)(
    "rejects %s before the mocked writer",
    async (kind) => {
      const output = await toolTurn(kind === "plan" ? { mode: "plan" } : { [kind]: true });
      expect(output).toContain(
        { plan: "计划模式", abort: "本轮已中断", conflict: "所有权冲突" }[kind],
      );
      expect(execution.write).not.toHaveBeenCalled();
    },
  );

  it("rejects the stale execution before starting any tool", async () => {
    await expect(toolTurn({ stale: true })).rejects.toMatchObject({ code: "invalidTaskState" });
    expect(execution.write).not.toHaveBeenCalled();
  });

  it("passes authorized writes and returns the existing tool output", async () => {
    expect(await toolTurn()).toBe("mock write result");
    expect(execution.write).toHaveBeenCalledOnce();
  });

  it("preserves pure policy denial and per-command approval caching without executing commands", async () => {
    const policy = new ExecPolicyManager();
    policy.mergeOverlay(parseRulesDsl('prefix_rule(["fixture-denied"], decision="forbidden")'));
    const approvalHandler = vi.fn(async () => "approved_for_session" as const);
    const sessionApproved = new Set<string>();
    expect(
      await checkBashCommandPolicy("fixture-denied", {
        mode: "full",
        policy,
        sessionApproved,
        approvalHandler,
      }),
    ).toContain("安全策略拒绝");
    expect(approvalHandler).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++)
      expect(
        await checkBashCommandPolicy("fixture-approval", {
          mode: "confirm",
          policy,
          sessionApproved,
          approvalHandler,
        }),
      ).toBeUndefined();
    expect(approvalHandler).toHaveBeenCalledOnce();
    expect([...sessionApproved]).toEqual(["bash:fixture-approval"]);
  });
});
