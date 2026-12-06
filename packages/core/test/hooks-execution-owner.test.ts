import { afterEach, expect, it, vi } from "vitest";
import { HookEngine } from "../src/hooks.js";
import type { HookCommandExecutor, HookCommandResult } from "../src/hooks.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { LifecycleHookOwner } from "../src/ant/lifecycle-hook-owner.js";
import type { LifecycleHookSource } from "../src/ant/lifecycle-hook-owner.js";
import type { ExecutionLease } from "../src/ant/execution-lease.js";

const processCalls = vi.hoisted(() => ({
  spawn: vi.fn(() => {
    throw new Error("No host commands");
  }),
}));
vi.mock("node:child_process", () => processCalls);
const payload = {
  hook_event_name: "pre_tool_use" as const,
  session_id: "fixture",
  cwd: ".",
  at: 0,
  tool_name: "read_file",
};
const success = { code: 0, stdout: "", stderr: "", timedOut: false, outcome: "succeeded" as const };
afterEach(() => {
  const count = processCalls.spawn.mock.calls.length;
  processCalls.spawn.mockClear();
  expect(count).toBe(0);
});

it("requires a bound executor for configured hooks, but not for unmatched tools", async () => {
  const log = vi.fn();
  const engine = new HookEngine(
    { pre_tool_use: [{ command: "fixture", matcher: "read_file" }], session_start: "fixture" },
    { log },
  );
  await expect(engine.preToolUse(payload)).resolves.toMatchObject({ blocked: true });
  await expect(engine.preToolUse({ ...payload, tool_name: "other" })).resolves.toMatchObject({
    blocked: false,
  });
  await engine.emit("session_start", { ...payload, hook_event_name: "session_start" });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("执行上下文"));
});

it("matches lifecycle hooks without a tool name and normalizes timeout_ms", async () => {
  const engine = new HookEngine({
    turn_end: [{ command: ["fixture", "one argument"], timeout_ms: 250 }],
  });
  const execute = vi.fn(async () => success);
  const event = { hook_event_name: "turn_end" as const, session_id: "fixture", cwd: ".", at: 0 };
  await engine.emit("turn_end", event, execute);
  expect(execute).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({ command: ["fixture", "one argument"] }),
    event,
    expect.objectContaining({ timeoutMs: 250, signal: expect.any(AbortSignal) }),
  );
});

it.each([
  { ...success, code: 2, outcome: "failed" as const },
  { ...success, code: 1, outcome: "failed" as const },
  { ...success, timedOut: true, outcome: "unknown" as const },
  { ...success, outcome: "unknown" as const },
])("pre hook cannot treat unavailable or unsuccessful execution as passing", async (result) => {
  const engine = new HookEngine({ pre_tool_use: "fixture" });
  await expect(engine.preToolUse(payload, async () => result)).resolves.toMatchObject({
    blocked: true,
  });
});

it("preserves the exact storage error and does not run the next hook", async () => {
  const engine = new HookEngine({ pre_tool_use: [{ command: "first" }, { command: "next" }] });
  const cause = new BusStorageError(new Error("fixture disk"));
  const execute = vi.fn(async () => {
    throw cause;
  });
  await expect(engine.preToolUse(payload, execute)).rejects.toBe(cause);
  expect(execute).toHaveBeenCalledOnce();
});

it("registers ownership before execution and waits after close until the actual operation settles", async () => {
  const engine = new HookEngine({ pre_tool_use: "fixture" });
  const gate = Promise.withResolvers<typeof success>();
  let drained = false;
  let signal: AbortSignal | undefined;
  let closing: Promise<void> | undefined;
  const running = engine.preToolUse(payload, (_entry, _payload, options) => {
    signal = options.signal;
    engine.close();
    closing = engine.drain().then(() => {
      drained = true;
    });
    return gate.promise;
  });
  void running.catch(() => undefined);
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  expect(drained).toBe(false);
  await expect(engine.preToolUse(payload, async () => success)).resolves.toMatchObject({
    blocked: true,
  });
  gate.resolve(success);
  await expect(running).resolves.toMatchObject({ blocked: true });
  await closing;
  expect(drained).toBe(true);
});

it("post hooks inject only known success and bound the combined output", async () => {
  const engine = new HookEngine(
    { post_tool_use: [{ command: "first" }, { command: "next" }] },
    { log: vi.fn() },
  );
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ ...success, code: 1, stdout: "failed output", outcome: "failed" })
    .mockResolvedValueOnce({ ...success, stdout: "x".repeat(3000) });
  const out = await engine.postToolUse({ ...payload, hook_event_name: "post_tool_use" }, execute);
  expect(out).toBe(`[hooks] ${"x".repeat(2048)}`);
});

it("unknown post hook results prevent any later hook and cannot become successful output", async () => {
  const engine = new HookEngine({ post_tool_use: [{ command: "first" }, { command: "next" }] });
  const execute = vi.fn(async () => ({ ...success, outcome: "unknown" as const }));
  await expect(
    engine.postToolUse({ ...payload, hook_event_name: "post_tool_use" }, execute),
  ).rejects.toThrow();
  expect(execute).toHaveBeenCalledOnce();
});

it("diagnostic failures cannot reject unowned legacy notifications or change the execution cause", async () => {
  const engine = new HookEngine(
    { pre_tool_use: "fixture", post_tool_use: "fixture", session_start: "fixture" },
    {
      log: () => {
        throw new Error("diagnostic unavailable");
      },
    },
  );
  await expect(
    engine.emit("session_start", { ...payload, hook_event_name: "session_start" }),
  ).resolves.toBeUndefined();
  await expect(engine.preToolUse(payload)).resolves.toMatchObject({ blocked: true });
  await expect(
    engine.postToolUse({ ...payload, hook_event_name: "post_tool_use" }),
  ).resolves.toBeUndefined();
  const cause = new BusStorageError(new Error("fixture storage"));
  await expect(
    engine.preToolUse(payload, async () => {
      throw cause;
    }),
  ).rejects.toBe(cause);
});

interface LifecycleBinding {
  execution: ExecutionLease;
  generation: number;
  source: LifecycleHookSource;
  released: boolean;
}
interface LifecycleFixture {
  owner: LifecycleHookOwner;
  hooks: HookEngine;
  bus: PheromoneBus;
  source: LifecycleHookSource;
  bindings: LifecycleBinding[];
  readonly binding: LifecycleBinding;
  entered(operation: Promise<void>): Promise<void>;
  execute: HookCommandExecutor;
  unknownResult: HookCommandResult;
  run(): Promise<void>;
  release(): void;
}

// Intentional unknowns and failed cleanup keep their original logical owners reachable.
const retainedLifecycleOwners: object[] = [];

async function withLifecycleOwner(
  body: (fixture: LifecycleFixture) => Promise<void>,
  unknown = false,
): Promise<void> {
  const bus = new PheromoneBus({ now: () => 100 }); // No store: only the original RAM bus.
  const hooks = new HookEngine({ turn_end: "fixture" });
  const sourceController = new AbortController();
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<HookCommandResult>();
  const bindings: LifecycleBinding[] = [];
  const operations: Promise<void>[] = [];
  const unknownResult: HookCommandResult = { ...success, code: null, outcome: "unknown" };
  let released = false;
  const execute = vi.fn<HookCommandExecutor>(() => {
    entered.resolve(undefined);
    if (!unknown) return gate.promise;
    const { execution, generation } = fixture.binding;
    const identity = {
      actionId: "fixture-hook-action",
      agentId: source.agentId,
      generation,
      fingerprint: "1".repeat(64),
    };
    bus.beginAction(
      execution.taskId,
      { ...identity, kind: "hook", resources: [{ kind: "global" }] },
      { kind: "policy" },
    );
    execution.recordEffect("hook", identity.actionId, execution.beginToolActivity());
    bus.settleAction(execution.taskId, { ...identity, outcome: "unknown" });
    execution.recordEffectOutcome(identity.actionId, "unknown");
    return Promise.resolve(unknownResult);
  });
  // Finite source/executor contracts; no Session/Runtime capability issuance is claimed here.
  const source: LifecycleHookSource = {
    agentId: "fixture-lifecycle-agent",
    workspaceRoot: "/fixture/lifecycle",
    sessionId: "fixture-lifecycle-session",
    mode: "auto",
    signal: sourceController.signal,
    assertCurrent: () => sourceController.signal.throwIfAborted(),
    executor(execution, generation, mode, approval) {
      execution.assertFor(bus, execution.taskId, source.agentId, generation);
      expect(mode).toBe(source.mode);
      expect(approval).toBe(true);
      return execute;
    },
  };
  const owner = new LifecycleHookOwner({
    bus,
    hooks,
    bindSource(execution, generation, originalSource) {
      expect(originalSource).toBe(source);
      execution.assertFor(bus, execution.taskId, source.agentId, generation);
      const binding = { execution, generation, source: originalSource, released: false };
      bindings.push(binding);
      return () => {
        expect(binding.released).toBe(false);
        binding.released = true;
      };
    },
  });
  const fixture: LifecycleFixture = {
    owner,
    hooks,
    bus,
    source,
    bindings,
    get binding() {
      const [binding] = bindings;
      if (binding === undefined) throw new Error("Original hook execution has not been bound");
      return binding;
    },
    entered(operation) {
      return Promise.race([
        entered.promise,
        operation.then(() => {
          throw new Error("Original operation returned before entering its executor");
        }),
      ]);
    },
    execute,
    unknownResult,
    run() {
      const operation = owner.run("turn_end", source);
      operations.push(operation);
      return operation;
    },
    release() {
      if (!released) {
        released = true;
        gate.resolve(success);
      }
    },
  };
  const failures: unknown[] = [];
  const intervals = vi.spyOn(globalThis, "setInterval");
  const clears = vi.spyOn(globalThis, "clearInterval");
  try {
    await body(fixture);
  } catch (error) {
    failures.push(error);
  } finally {
    for (const stop of [() => owner.stop(), () => hooks.close()]) {
      try {
        stop();
      } catch (error) {
        failures.push(error);
      }
    }
    if (!unknown) fixture.release(); // Only this fixture's already accepted executor gate.
    const returned = await Promise.allSettled(operations);
    const drained = await Promise.allSettled([owner.drain(), hooks.drain()]);
    try {
      if (unknown) {
        expect(returned).toHaveLength(1);
        const [original] = returned;
        if (original?.status !== "rejected") throw new Error("Original unknown operation resolved");
        expect(drained).toHaveLength(2);
        const [ownerDrain, engineDrain] = drained;
        if (ownerDrain?.status !== "rejected" || engineDrain?.status !== "rejected")
          throw new Error("Original unknown drain resolved");
        expect((ownerDrain.reason as Error).cause).toBe(original.reason);
        expect((engineDrain.reason as Error).cause).toBe(unknownResult);
        expect(owner.hasActiveWork).toBe(true);
        expect(hooks.snapshot()).toMatchObject({ active: 0, unknown: 1 });
        expect(bindings).toHaveLength(1);
        expect(fixture.binding.released).toBe(false);
        expect(fixture.binding.execution.signal.aborted).toBe(true);
        expect(
          bus.executionSnapshot(fixture.binding.execution.taskId).execution?.receipt?.outcome,
        ).toBe("unknown");
      } else {
        for (const result of [...returned, ...drained])
          if (result.status === "rejected") failures.push(result.reason);
        expect(owner.hasActiveWork).toBe(false);
        expect(hooks.hasActiveWork).toBe(false);
        expect(hooks.snapshot()).toMatchObject({ active: 0, unknown: 0 });
        for (const binding of bindings) {
          expect(binding.released).toBe(true);
          expect(bus.executionSnapshot(binding.execution.taskId).lease).toBeUndefined();
        }
        sourceController.abort(new Error("Fixture source closed after original jobs"));
      }
      // Observe real Lease renewal handles: no fake timers, timer firing, or manual clear.
      expect(intervals.mock.calls.every((call) => call[1] === 30_000)).toBe(true);
      for (const result of intervals.mock.results) {
        expect(result.type).toBe("return");
        expect(clears.mock.calls.filter((call) => call[0] === result.value)).toHaveLength(1);
      }
    } catch (error) {
      failures.push(error);
    }
    if (unknown || failures.length > 0)
      retainedLifecycleOwners.push({ fixture, operations, returned, drained, failures });
    intervals.mockRestore();
    clears.mockRestore();
  }
  if (failures.length > 0)
    throw new AggregateError(failures, "Original lifecycle owner controls failed");
}

it("WIKI048 lifecycle live pass: an empty pass permits a new accepted job", async () => {
  await withLifecycleOwner(async (fx) => {
    await fx.owner.settleAccepted();
    const operation = fx.run();
    await fx.entered(operation);
    const pass = fx.owner.settleAccepted();
    let settled = false;
    void pass.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(fx.owner.hasActiveWork).toBe(true);
    fx.release();
    await operation;
    await pass;
    expect(fx.execute).toHaveBeenCalledOnce();
    expect(fx.owner.hasActiveWork).toBe(false);
  });
});

it("WIKI048 lifecycle live pass: waits for the same accepted operation without aborting", async () => {
  await withLifecycleOwner(async (fx) => {
    const operation = fx.run();
    await fx.entered(operation);
    const binding = fx.binding;
    const pass = fx.owner.settleAccepted();
    let settled = false;
    void pass.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(binding.source).toBe(fx.source);
    expect(binding.execution.signal.aborted).toBe(false);
    expect(fx.source.signal?.aborted).toBe(false);
    expect(binding.released).toBe(false);
    fx.release();
    await operation;
    await pass;
    expect(binding.released).toBe(true);
    expect(fx.execute).toHaveBeenCalledOnce();
  });
});

it("WIKI048 lifecycle live pass: preserves the original unknown action lease source and cause", async () => {
  await withLifecycleOwner(async (fx) => {
    const [original] = await Promise.allSettled([fx.run()]);
    if (original?.status !== "rejected") throw new Error("Original unknown operation resolved");
    const binding = fx.binding;
    const snapshot = fx.bus.executionSnapshot(binding.execution.taskId);
    expect(snapshot.execution?.receipt?.outcome).toBe("unknown");
    expect(binding.execution.activity.unknownEffects).toBe(1);
    const first = fx.owner.settleAccepted();
    const next = fx.owner.settleAccepted();
    expect(next).not.toBe(first);
    for (const result of await Promise.allSettled([first, next])) {
      if (result.status !== "rejected") throw new Error("Unknown live pass resolved");
      expect((result.reason as Error).cause).toBe(original.reason);
    }
    expect(fx.binding).toBe(binding);
    expect(binding.source).toBe(fx.source);
    expect(binding.released).toBe(false);
    expect(binding.execution.signal.aborted).toBe(false);
    expect(fx.bus.executionSnapshot(binding.execution.taskId)).toEqual(snapshot);
    expect(fx.owner.hasActiveWork).toBe(true);
    expect(() => fx.owner.assertSettledFor({ sessionId: fx.source.sessionId })).toThrow();
    expect(fx.execute).toHaveBeenCalledOnce();
  }, true);
});

it("WIKI048 lifecycle shutdown drain: retains the stop gate and original cached promise", async () => {
  await withLifecycleOwner(async (fx) => {
    await expect(fx.owner.drain()).rejects.toThrow("Stop lifecycle hooks before drain");
    const operation = fx.run();
    await fx.entered(operation);
    fx.owner.stop();
    const first = fx.owner.drain();
    expect(fx.owner.drain()).toBe(first);
    expect(fx.binding.execution.signal.aborted).toBe(true);
    fx.release();
    await operation;
    await first;
    expect(fx.owner.drain()).toBe(first);
    expect(() => fx.run()).toThrow();
    expect(fx.execute).toHaveBeenCalledOnce();
  });
});
