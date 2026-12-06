import { afterEach, expect, it, vi } from "vitest";
import { WorkerAnt } from "../src/ant/worker.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { HookEngine, initHooks } from "../src/hooks.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, NeutralStreamEvent } from "../src/model/types.js";
import type * as ScoutTools from "../src/ant/tools.js";

const calls = vi.hoisted(() => ({ tool: vi.fn(async () => ({ output: "fixture contents" })) }));
vi.mock("../src/ant/tools.js", async (original) => ({
  ...(await original<typeof ScoutTools>()),
  executeScoutTool: calls.tool,
}));
vi.mock("../src/model/config.js", () => ({ loadProjectConfig: async () => ({}) }));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("node:child_process", () => ({
  spawn: () => {
    throw new Error("No fixture processes");
  },
  execFile: () => {
    throw new Error("No fixture processes");
  },
}));
afterEach(() => {
  initHooks(undefined);
  vi.restoreAllMocks();
  calls.tool.mockClear();
});

function lifecycleFixture() {
  const hooks = new HookEngine({ turn_start: "start", turn_end: "end" });
  const hook = vi.spyOn(WorkerToolExecution.prototype, "executeHook");
  const known = { code: 0, stdout: "", stderr: "", timedOut: false, outcome: "succeeded" as const };
  hook.mockResolvedValue(known);
  const bus = new PheromoneBus(new FakeClock(100)),
    controller = new AbortController();
  const stream = vi.fn(async function* (): AsyncIterable<NeutralStreamEvent> {
    yield { kind: "text-delta", text: "done" };
    yield { kind: "finish", reason: "stop" };
  });
  const model = {
    bind: async () => ({ model: "fixture", contextWindow: 10000 }),
    resolveWebSearch: async () => ({ mode: "none" }),
    adapterFor: () => ({ stream }),
  } as unknown as ModelClient;
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot: "fixture",
    id: "worker",
    hooks,
  });
  initHooks({ hooks: { turn_start: "wrong engine" } });
  const task = bus.submit({ title: "fixture" });
  bus.claim(task.id, worker.id);
  const events: string[] = [];
  const run = () =>
    worker.runMessage({
      sessionId: "session",
      taskId: task.id,
      generation: 1,
      text: "fixture",
      projectDoc: { content: "", files: [], truncated: false },
      history: [],
      signal: controller.signal,
      sink: {
        emit: (event) => {
          events.push(event.type);
        },
      },
    });
  return { hook, known, hooks, stream, controller, events, run };
}

it.each(["start", "end"])(
  "awaits the owned %s hook before advancing or reporting completion",
  async (stage) => {
    const f = lifecycleFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.hook.mockImplementation(async (entry) => {
      if (entry.command === stage) await gate;
      return f.known;
    });
    const running = f.run();
    try {
      await vi.waitFor(() =>
        expect(f.hook.mock.calls.some(([entry]) => entry.command === stage)).toBe(true),
      );
      expect(f.events).not.toContain("turn/completed");
      if (stage === "start") expect(f.stream).not.toHaveBeenCalled();
    } finally {
      release();
      await running;
    }
    expect(f.hook.mock.calls.map(([entry]) => entry.command)).toEqual(["start", "end"]);
    expect(f.events.at(-1)).toBe("turn/completed");
  },
);

it.each(["unknown", "cancel"])("does not start an end hook after %s during start", async (kind) => {
  const f = lifecycleFixture();
  f.hook.mockImplementation(async () => {
    if (kind === "cancel") {
      f.controller.abort();
      return f.known;
    }
    return { ...f.known, outcome: "unknown" };
  });
  const running = f.run();
  if (kind === "unknown") await expect(running).rejects.toThrow("待核查");
  else await running;
  expect(f.hook).toHaveBeenCalledOnce();
  expect(f.stream).not.toHaveBeenCalled();
  expect(f.events).not.toContain("turn/completed");
});

it("the actual Worker retains its engine and delegates both hooks with current execution context", async () => {
  initHooks({ hooks: { pre_tool_use: "original-before", post_tool_use: "original-after" } });
  const hook = vi.spyOn(WorkerToolExecution.prototype, "executeHook").mockResolvedValue({
    code: 0,
    stdout: "hook evidence",
    stderr: "",
    timedOut: false,
    outcome: "succeeded",
  });
  const bus = new PheromoneBus(new FakeClock(100));
  let round = 0;
  const model = {
    bind: async () => ({ model: "fixture", contextWindow: 10000 }),
    resolveWebSearch: async () => ({ mode: "none" }),
    adapterFor: () => ({
      async *stream(): AsyncIterable<NeutralStreamEvent> {
        if (round++ === 0) {
          yield {
            kind: "tool-call",
            call: { callId: "call", name: "read_file", arguments: '{"path":"fixture.txt"}' },
          };
          yield { kind: "finish", reason: "tool_use" };
        } else {
          yield { kind: "text-delta", text: "done" };
          yield { kind: "finish", reason: "stop" };
        }
      },
    }),
  } as unknown as ModelClient;
  const worker = new WorkerAnt({ bus, modelClient: model, workspaceRoot: "fixture", id: "worker" });
  initHooks({ hooks: { pre_tool_use: "wrong-engine" } });
  const task = bus.submit({ title: "fixture" });
  bus.claim(task.id, worker.id);
  const history: NeutralMessage[] = [];
  await worker.runMessage({
    sessionId: "session",
    taskId: task.id,
    generation: 1,
    text: "fixture",
    projectDoc: { content: "", files: [], truncated: false },
    history,
  });
  expect(calls.tool).toHaveBeenCalledOnce();
  expect(hook.mock.calls.map(([entry]) => entry.command)).toEqual([
    "original-before",
    "original-after",
  ]);
  for (const call of hook.mock.calls) {
    expect(call[1]).toMatchObject({
      session_id: "session",
      cwd: "fixture",
      tool_name: "read_file",
    });
    expect(call[2]).toBe(task.id);
    expect(call[3]).toBe(1);
    expect(call[5].signal.aborted).toBe(false);
  }
  expect(history.find((message) => message.role === "tool")?.content).toContain(
    "[hooks] hook evidence",
  );
});
