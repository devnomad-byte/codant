import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerAnt } from "../src/ant/worker.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import type { ModelClient } from "../src/model/client.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type * as ModelConfig from "../src/model/config.js";
import type * as Hooks from "../src/hooks.js";
import type { ModelRequest, NeutralStreamEvent } from "../src/model/types.js";

const config = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: config.load,
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/hooks.js", async (original) => {
  const actual = await original<typeof Hooks>();
  return { ...actual, hookEngine: () => new actual.HookEngine(undefined) };
});
beforeEach(() => {
  vi.useFakeTimers();
  config.load.mockReset().mockResolvedValue({});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function deferred() {
  let resolve!: (value: object) => void;
  const promise = new Promise<object>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture() {
  const clock = new FakeClock(100),
    bus = new PheromoneBus(clock);
  const onFatal = vi.fn(),
    summaryFor = vi.fn(async () => undefined),
    spawnSubtask = vi.fn(async () => ({
      taskId: "child",
      decision: "dispatch" as const,
      reason: "fixture",
    }));
  const signalsAtDispatch: (boolean | undefined)[] = [];
  const stream = vi.fn(async function* (
    _bound: unknown,
    request: ModelRequest,
  ): AsyncIterable<NeutralStreamEvent> {
    void _bound;
    signalsAtDispatch.push(request.signal?.aborted);
    yield { kind: "text-delta", text: "fixture answer" };
    yield { kind: "finish", reason: "stop" };
  });
  const bind = vi.fn(async () => ({ model: "fixture", contextWindow: 128_000 }));
  const model = {
    bind,
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    adapterFor: () => ({ stream }),
    resolveWebSearch: async () => ({ mode: "none" }),
  } as unknown as ModelClient;
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot: "unused",
    id: "worker",
    onFatal,
    memory: { summaryFor },
    delegateTaskId: "obsolete-session-card",
    delegate: {
      spawnSubtask,
      waitSubtasks: async () => [],
      retrySubtask: async () => {
        throw new Error("Retry is outside this fixture");
      },
      abandonSubtask: async () => {
        throw new Error("Abandon is outside this fixture");
      },
    },
  });
  function input(): Parameters<WorkerAnt["runMessage"]>[0] & { execution?: ExecutionLease } {
    const task = bus.submit({ title: "safe message fixture" });
    const lease = bus.claim(task.id, worker.id);
    return {
      sessionId: "session",
      taskId: task.id,
      generation: lease.generation,
      text: "hello",
      projectDoc: { content: "", files: [], truncated: false },
      history: [],
    };
  }
  return {
    clock,
    bus,
    worker,
    input,
    bind,
    stream,
    onFatal,
    summaryFor,
    spawnSubtask,
    signalsAtDispatch,
  };
}

describe("actual Worker message execution ownership", () => {
  it.each(["message", "task"])(
    "preserves a late storage failure after %s loses its lease",
    async (kind) => {
      const f = fixture(),
        input = f.input();
      let rejectBind: (error: Error) => void = () => undefined;
      f.bind.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectBind = reject;
        }),
      );
      const outcome = (
        kind === "message" ? f.worker.runMessage(input) : f.worker.runTask(input.taskId, true)
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.bind).toHaveBeenCalledOnce();
      vi.spyOn(f.bus, "renew").mockImplementation(() => {
        throw new Error("earlier lost lease");
      });
      await vi.advanceTimersByTimeAsync(30_000);
      const failure = new BusStorageError(new Error("late model storage failure"));
      rejectBind(failure);
      expect(await outcome).toBe(failure);
      if (kind === "message") expect(f.onFatal).toHaveBeenCalledWith(failure);
      expect(f.stream).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not dispatch or prepare more memory after a model-start subscriber aborts", async () => {
    const f = fixture(),
      input = f.input(),
      controller = new AbortController();
    input.signal = controller.signal;
    let memoryCallsAtStart: number | undefined;
    input.sink = {
      emit: (event) => {
        if (event.type === "model/started") {
          memoryCallsAtStart = f.summaryFor.mock.calls.length;
          controller.abort();
        }
      },
    };
    await f.worker.runMessage(input);
    if (memoryCallsAtStart === undefined) throw new Error("Model-start boundary was not reached");
    expect(memoryCallsAtStart).toBe(1);
    expect(f.summaryFor).toHaveBeenCalledTimes(memoryCallsAtStart);
    expect(f.stream).not.toHaveBeenCalled();
  });

  it("reports storage failure while validating a borrowed owner with no fatal observer", async () => {
    const f = fixture(),
      input = f.input();
    const owner = new ExecutionLease({
      bus: f.bus,
      taskId: input.taskId,
      agentId: "worker",
      generation: 1,
    });
    input.execution = owner;
    const failure = new BusStorageError(new Error("borrow validation fixture"));
    vi.spyOn(f.bus, "assertExecution").mockImplementation(() => {
      throw failure;
    });
    try {
      await expect(f.worker.runMessage(input)).rejects.toBe(failure);
      expect(f.onFatal).toHaveBeenCalledWith(failure);
    } finally {
      owner.close();
    }
  });

  it("renews throughout slow preparation before any model starts", async () => {
    const f = fixture(),
      gate = deferred();
    config.load.mockReturnValueOnce(gate.promise);
    const input = f.input();
    const outcome = f.worker.runMessage(input).catch((e: unknown) => e);
    const renew = vi.spyOn(f.bus, "renew");
    for (let i = 0; i < 5; i++) {
      f.clock.advance(30);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    gate.resolve({});
    const result = await outcome;
    expect(renew).toHaveBeenCalledTimes(5);
    expect(result).toMatchObject({ reply: "fixture answer" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["task", "agent", "generation", "bus"])(
    "rejects a borrowed owner with the wrong %s before preparation",
    async (kind) => {
      const f = fixture(),
        input = f.input();
      const bus = kind === "bus" ? new PheromoneBus(new FakeClock(100)) : f.bus;
      const task =
        kind === "task" || kind === "bus" ? bus.submit({ title: "other owner" }).id : input.taskId;
      const agent = kind === "agent" ? "other" : "worker";
      if (task === input.taskId && kind === "agent") bus.release(task, "worker", 1);
      if (task !== input.taskId || kind === "agent") bus.claim(task, agent);
      const generation = bus.taskGet(task).lease?.generation ?? 0;
      const owner = new ExecutionLease({ bus, taskId: task, agentId: agent, generation });
      if (kind === "generation") input.generation++;
      input.execution = owner;
      try {
        await expect(f.worker.runMessage(input)).rejects.toBeInstanceOf(Error);
        expect(config.load).not.toHaveBeenCalled();
      } finally {
        owner.close();
      }
    },
  );

  it("leaves a matching borrowed owner alive for its caller's history append", async () => {
    const f = fixture(),
      input = f.input();
    const owner = new ExecutionLease({
      bus: f.bus,
      taskId: input.taskId,
      agentId: "worker",
      generation: 1,
    });
    input.execution = owner;
    try {
      expect(await f.worker.runMessage(input)).toMatchObject({ reply: "fixture answer" });
      owner.assertCurrent();
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      owner.close();
    }
  });

  it("rejects overlapping messages on the same Worker before a second preparation", async () => {
    const f = fixture(),
      gate = deferred();
    config.load.mockReturnValue(gate.promise);
    const first = f.worker.runMessage(f.input());
    const second = f.worker.runMessage(f.input()).catch((e: unknown) => e);
    gate.resolve({});
    await first;
    expect(await second).toBeInstanceOf(Error);
    expect(config.load).toHaveBeenCalledTimes(1);
  });

  it("stops after a preparation abort and allows the same Worker on a fresh turn", async () => {
    const f = fixture(),
      gate = deferred(),
      controller = new AbortController();
    config.load.mockReturnValueOnce(gate.promise);
    const input = f.input();
    input.signal = controller.signal;
    const first = f.worker.runMessage(input);
    controller.abort();
    gate.resolve({});
    await first;
    expect(f.bind).not.toHaveBeenCalled();
    expect(await f.worker.runMessage(f.input())).toMatchObject({ reply: "fixture answer" });
    expect(f.signalsAtDispatch).toEqual([false]);
  });

  it("uses each turn's current task and signal when delegating", async () => {
    const f = fixture();
    const parents: string[] = [];
    for (let i = 0; i < 2; i++) {
      f.stream.mockImplementationOnce(async function* () {
        yield {
          kind: "tool-call",
          call: {
            callId: "delegate",
            name: "spawn_ant",
            arguments: JSON.stringify({ task: "fixture only", kind: "other" }),
          },
        };
        yield { kind: "finish", reason: "tool_use" };
      });
      const input = f.input();
      parents.push(input.taskId);
      await f.worker.runMessage(input);
    }
    expect(
      f.spawnSubtask.mock.calls.map(
        (call) => (call as unknown as [{ parentTaskId: string }])[0].parentTaskId,
      ),
    ).toEqual(parents);
  });

  it("preserves the first renewal storage failure when preparation resolves late", async () => {
    const f = fixture(),
      gate = deferred();
    config.load.mockReturnValueOnce(gate.promise);
    const failure = new BusStorageError(new Error("fixture storage fatal"));
    const outcome = f.worker.runMessage(f.input()).catch((e: unknown) => e);
    vi.spyOn(f.bus, "renew").mockImplementation(() => {
      throw failure;
    });
    await vi.advanceTimersByTimeAsync(30_000);
    gate.resolve({});
    expect(await outcome).toBe(failure);
    expect(f.onFatal).toHaveBeenCalledWith(failure);
    expect(f.bind).not.toHaveBeenCalled();
  });

  it("does not downgrade a storage error to interruption when the caller also aborts", async () => {
    const f = fixture(),
      controller = new AbortController(),
      input = f.input();
    input.signal = controller.signal;
    const failure = new BusStorageError(new Error("fixture model boundary"));
    f.stream.mockImplementationOnce(async function* () {
      controller.abort();
      throw failure;
      yield { kind: "finish", reason: "stop" };
    });
    await expect(f.worker.runMessage(input)).rejects.toBe(failure);
    expect(f.onFatal).toHaveBeenCalledWith(failure);
  });
});
