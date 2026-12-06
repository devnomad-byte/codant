import { mkdtempSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import type * as ModelConfig from "../src/model/config.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, WireAdapter } from "../src/model/types.js";
import type { SessionEvent } from "../src/ant/events.js";
import { WorkerAnt, type ApprovalHandler } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";

// Actual Worker/model loop, approval, file-action fence and original error propagation.
// Model output is RAM playback; the writer and all child processes are blocked.
// Only a new empty D: workspace is created and removed, never a real tool target.
const ports = vi.hoisted(() => ({
  write: vi.fn(),
  deny: vi.fn((): never => {
    throw new Error("Unexpected external I/O in abort wording case");
  }),
}));
vi.mock("../src/ant/edit-tools.js", () => ({
  executeWriteFile: ports.write,
  executeEditFile: ports.write,
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  return {
    ...actual,
    spawn: ports.deny,
    spawnSync: ports.deny,
    exec: ports.deny,
    execSync: ports.deny,
    execFile: ports.deny,
    execFileSync: ports.deny,
    fork: ports.deny,
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("DDD04 approval abort wording preserves the Worker error and never dispatches a write", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  vi.stubGlobal("fetch", ports.deny);
  const root = process.env["CODANT_ABORT_WORDING_ROOT"];
  if (root === undefined || !isAbsolute(root) || !/^D:[\\/]/iu.test(root))
    throw new Error("Dedicated D: fixture root is required");
  const originalRoot = realpathSync(root);
  const workspaceRoot = mkdtempSync(join(originalRoot, "workspace-"));
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "approval abort wording" });
  const events: SessionEvent[] = [];
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    complete: ports.deny,
    async *stream() {
      yield {
        kind: "tool-call",
        call: {
          callId: "write-abort",
          name: "write_file",
          arguments: JSON.stringify({ path: "abort-target.txt", content: "RAM only" }),
        },
      };
      yield { kind: "finish", reason: "tool_use" };
    },
  };
  const model = {
    bind: async () => ({
      alias: "fixture",
      provider: "fixture",
      wire: "openai-chat-completions",
      baseUrl: "unused",
      model: "fixture",
      apiKey: "",
      contextWindow: 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    }),
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "RAM case" }),
  } as unknown as ModelClient;
  const approval = vi.fn<ApprovalHandler>(async () => "abort");
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot,
    imageDirectory: workspaceRoot,
    id: "abort-worker",
    getMode: () => "confirm",
    approvalHandler: approval,
    hooks: new HookEngine(undefined),
    limits: { maxTurns: 1, maxToolRounds: 1, trailAmount: 1, idleTimeoutS: 1 },
  });
  bus.claim(task.id, worker.id);
  let settled = false;
  const original = worker.runMessage({
    sessionId: "abort-session",
    taskId: task.id,
    generation: 1,
    text: "RAM approval abort",
    projectDoc: { content: "", files: [], truncated: false },
    history: [] as NeutralMessage[],
    sink: { emit: (event) => events.push(event) },
  });
  const failure: unknown = await original.then(
    () => {
      settled = true;
      throw new Error("Approval abort unexpectedly completed");
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  expect(settled).toBe(true);
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) throw new Error("Worker did not throw its original Error");
  expect(failure.message).toBe("审批已中止（Abort，来源未确认）");
  expect(failure.stack).toContain("file-action.ts");
  expect(failure.cause).toBeUndefined();
  expect(approval).toHaveBeenCalledOnce();
  expect(approval.mock.calls[0]?.[0]).toMatchObject({ tool: "write_file", taskId: task.id });
  expect(events.find((event) => event.type === "turn/failed")?.error).toBe(failure.message);
  expect(
    events.some((event) => event.type === "turn/completed" || event.type === "turn/interrupted"),
  ).toBe(false);
  expect(ports.write).not.toHaveBeenCalled();
  expect(ports.deny).not.toHaveBeenCalled();
  worker.readResources.assertSettled(worker);
  worker.imageFiles.assertSettled(worker);
  worker.assertSandboxSettled();
  expect(vi.getTimerCount()).toBe(0);
  expect(readdirSync(workspaceRoot)).toEqual([]);
  const originalWorkspace = realpathSync(workspaceRoot);
  const child = relative(originalRoot, originalWorkspace);
  if (child === "" || child.startsWith("..") || isAbsolute(child))
    throw new Error("Fixture cleanup escaped the original D: root");
  rmdirSync(originalWorkspace);
});
