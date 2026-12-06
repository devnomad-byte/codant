import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkerAnt } from "../src/ant/worker.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WriteScopeRegistry } from "../src/ant/write-scope.js";
import type * as Context from "../src/ant/context.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import type { ModelClient } from "../src/model/client.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type * as ModelConfig from "../src/model/config.js";
import type * as Hooks from "../src/hooks.js";
import type {
  HostedSearchCall,
  NeutralMessage,
  NeutralResult,
  WireAdapter,
} from "../src/model/types.js";
import type { SearchPlan } from "../src/search/plan.js";

vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadProjectConfig: async () => ({}),
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof Context>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));
vi.mock("../src/hooks.js", async (original) => {
  const actual = await original<typeof Hooks>();
  return { ...actual, hookEngine: () => new actual.HookEngine(undefined) };
});
const owners: ExecutionLease[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(WorkerToolExecution.prototype, "executeWithHooks").mockResolvedValue(
    "isolated tool result",
  );
});
afterEach(() => {
  owners.splice(0).forEach((owner) => owner.close());
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const answer: NeutralResult = {
  text: "fixture answer",
  toolCalls: [],
  usage: {},
  finishReason: "stop",
  model: "fixture",
};
const search: HostedSearchCall = {
  callId: "actual-search",
  wire: "openai-responses",
  status: "completed",
  action: { type: "search", query: "fixture" },
  results: [],
};
function fixture(maxTurns = 2) {
  const clock = new FakeClock(100),
    bus = new PheromoneBus(clock),
    scope = new WriteScopeRegistry();
  const task = bus.submit({ title: "isolated task result" }),
    controller = new AbortController(),
    onFatal = vi.fn();
  const complete = vi.fn<WireAdapter["complete"]>(async () => answer);
  const bind = vi.fn(async () => ({ contextWindow: 32_000 }));
  const resolveWebSearch = vi.fn<() => Promise<SearchPlan>>(async () => ({
    mode: "none",
    reason: "fixture",
  }));
  const model = {
    bind,
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    adapterFor: () => ({ complete }),
    resolveWebSearch,
  } as unknown as ModelClient;
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot: "unused",
    id: "worker",
    signal: controller.signal,
    onFatal,
    writeScope: scope,
    limits: { maxTurns, maxToolRounds: 2, trailAmount: 1, idleTimeoutS: 600 },
  });
  return { clock, bus, scope, task, controller, onFatal, complete, bind, resolveWebSearch, worker };
}
function ownerFor(f: ReturnType<typeof fixture>) {
  const lease = f.bus.claim(f.task.id, f.worker.id);
  const owner = new ExecutionLease({
    bus: f.bus,
    taskId: f.task.id,
    agentId: f.worker.id,
    generation: lease.generation,
    onFatal: f.onFatal,
  });
  owners.push(owner);
  return owner;
}
function options(execution: ExecutionLease, initialHistory?: readonly NeutralMessage[]) {
  return { execution, ...(initialHistory === undefined ? {} : { initialHistory }) };
}

it("returns answer evidence without accepting, releasing, or completing its own task", async () => {
  const f = fixture(),
    events: string[] = [];
  f.bus.subscribe(undefined, (event) => events.push(event.kind));
  expect(await f.worker.runTask(f.task.id)).toMatchObject({
    kind: "answer",
    reply: "fixture answer",
    hadToolActivity: false,
  });
  expect(f.bus.executionSnapshot(f.task.id)).toMatchObject({
    status: "claimed",
    lease: { agentId: "worker", generation: 1 },
  });
  expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
  expect(events).not.toContain("acceptance/set");
  expect(events).not.toContain("lease/released");
  expect(events).not.toContain("task/statusChanged");
  expect(vi.getTimerCount()).toBe(0);
});

it("returns exhaustion and paired history without failing its task", async () => {
  const f = fixture(1);
  f.complete.mockResolvedValue({
    ...answer,
    toolCalls: [{ callId: "isolated", name: "fixture_tool", arguments: "{}" }],
    searchCalls: [search],
    finishReason: "tool_use",
  });
  const result = await f.worker.runTask(f.task.id);
  expect(result).toMatchObject({ kind: "exhausted", hadToolActivity: true });
  expect(result.history).toContainEqual({
    role: "assistant",
    content: answer.text,
    toolCalls: [{ callId: "isolated", name: "fixture_tool", arguments: "{}" }],
    searchCalls: [search],
  });
  expect(result.history.at(-1)).toMatchObject({
    role: "tool",
    toolCallId: "isolated",
    name: "fixture_tool",
  });
  expect(f.bus.executionSnapshot(f.task.id).status).toBe("claimed");
  expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
});

it("leaves the borrowed owner's renewal and write scope alive until its supervisor releases them", async () => {
  const f = fixture(),
    owner = ownerFor(f),
    claim = vi.spyOn(f.bus, "claim");
  f.scope.acquireWildcard(f.task.id, 1);
  await f.worker.runTask(f.task.id, true, options(owner));
  expect(claim).not.toHaveBeenCalled();
  expect(f.scope.snapshot()).toEqual([{ taskId: f.task.id, wildcard: true, paths: [] }]);
  owner.assertCurrent();
  const renew = vi.spyOn(f.bus, "renew");
  for (let i = 0; i < 5; i++) {
    f.clock.advance(30);
    await vi.advanceTimersByTimeAsync(30_000);
  }
  expect(renew).toHaveBeenCalledTimes(5);
  expect(f.bus.executionSnapshot(f.task.id).lease).toMatchObject({ expiresAt: 370 });
  owner.close();
  f.scope.release(f.task.id);
  expect(vi.getTimerCount()).toBe(0);
  expect(f.scope.snapshot()).toEqual([]);
});

it("does not reclaim a task when a borrowed owner is supplied without the legacy claim flag", async () => {
  const f = fixture(),
    owner = ownerFor(f),
    claim = vi.spyOn(f.bus, "claim");
  expect(await f.worker.runTask(f.task.id, false, options(owner))).toMatchObject({
    kind: "answer",
  });
  expect(claim).not.toHaveBeenCalled();
  owner.assertCurrent();
});

it.each(["task", "agent", "generation", "bus"])(
  "rejects a borrowed owner with the wrong %s before preparation",
  async (kind) => {
    const f = fixture();
    f.bus.claim(f.task.id, "worker");
    const bus = kind === "bus" ? new PheromoneBus(new FakeClock(100)) : f.bus;
    const task =
      kind === "task" || kind === "bus" || kind === "agent"
        ? bus.submit({ title: "other owner" }).id
        : f.task.id;
    const agent = kind === "agent" ? "other" : "worker";
    const generation = task === f.task.id ? 1 : bus.claim(task, agent).generation;
    const owner = new ExecutionLease({ bus, taskId: task, agentId: agent, generation });
    owners.push(owner);
    if (kind === "generation") {
      f.bus.release(f.task.id, "worker", 1);
      f.bus.claim(f.task.id, "worker");
    }
    await expect(f.worker.runTask(f.task.id, true, options(owner))).rejects.toBeInstanceOf(Error);
    expect(f.bind).not.toHaveBeenCalled();
    expect(f.complete).not.toHaveBeenCalled();
  },
);

it.each(["early", "late"])(
  "honors the Worker signal with an otherwise live borrowed owner during %s cancellation",
  async (at) => {
    const f = fixture(),
      owner = ownerFor(f),
      response = Promise.withResolvers<NeutralResult>(),
      entered = Promise.withResolvers<undefined>();
    const reason = new Error("worker-only cancellation");
    if (at === "early") f.controller.abort(reason);
    f.complete.mockImplementation(() => {
      entered.resolve(undefined);
      return response.promise;
    });
    let settled = false;
    const running = f.worker
      .runTask(f.task.id, true, options(owner))
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    if (at === "late") {
      await entered.promise;
      f.controller.abort(reason);
      await Promise.resolve();
      expect(f.complete.mock.calls[0]?.[1].signal?.aborted).toBe(true);
      expect(settled).toBe(false);
    }
    response.resolve(answer);
    expect(await running).toBe(reason);
    owner.assertCurrent();
    expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
    expect(f.complete).toHaveBeenCalledTimes(at === "early" ? 0 : 1);
  },
);

it("keeps the first borrowed renewal storage cause when the model settles late", async () => {
  const f = fixture(),
    owner = ownerFor(f),
    response = Promise.withResolvers<NeutralResult>(),
    entered = Promise.withResolvers<undefined>();
  f.complete.mockImplementation(() => {
    entered.resolve(undefined);
    return response.promise;
  });
  const running = f.worker
    .runTask(f.task.id, true, options(owner))
    .catch((error: unknown) => error);
  await entered.promise;
  const failure = new BusStorageError(new Error("renewal storage fixture"));
  vi.spyOn(f.bus, "renew").mockImplementation(() => {
    throw failure;
  });
  await vi.advanceTimersByTimeAsync(30_000);
  f.controller.abort(new Error("later abort"));
  response.resolve(answer);
  expect(await running).toBe(failure);
  expect(f.onFatal).toHaveBeenCalledExactlyOnceWith(failure);
  expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
});

it.each(["oldHistory", "hostedUnknown", "actualSearch"])(
  "records only this run's tool evidence for %s",
  async (kind) => {
    const f = fixture();
    const oldHistory: NeutralMessage[] = [
      {
        role: "assistant",
        content: "old",
        toolCalls: [{ callId: "old", name: "old_tool", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "old", name: "old_tool", content: "old result" },
    ];
    if (kind === "hostedUnknown")
      f.resolveWebSearch.mockResolvedValue({
        mode: "hosted",
        tool: { type: "web_search", vendor: "zhipu", settings: {} },
      });
    if (kind === "actualSearch") f.complete.mockResolvedValue({ ...answer, searchCalls: [search] });
    const result = await f.worker.runTask(f.task.id, false, { initialHistory: oldHistory });
    expect(result).toMatchObject({ kind: "answer", hadToolActivity: kind !== "oldHistory" });
    expect(result.history.slice(0, 2)).toEqual(oldHistory);
    if (kind === "actualSearch")
      expect(result.history.at(-1)).toMatchObject({ searchCalls: [search] });
  },
);
