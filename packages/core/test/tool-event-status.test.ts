import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkerAnt } from "../src/ant/worker.js";
import { ScoutAnt } from "../src/ant/scout.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import type { SessionEvent } from "../src/ant/events.js";
import { HookEngine } from "../src/hooks.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import type { BoundModel, NeutralMessage, NeutralStreamEvent } from "../src/model/types.js";
import type { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { fixtureCapacity } from "./model-capacity-fixture.js";
import type * as Tools from "../src/ant/tools.js";
import type * as Exec from "../src/ant/exec-tools.js";
import { webFetchTarget } from "../src/ant/web-fetch.js";
import type * as WebFetch from "../src/ant/web-fetch.js";
import { NetworkAccess } from "../src/sandbox/network-access.js";
import type * as Kimi from "../src/search/kimi.js";

const calls = vi.hoisted(() => {
  const unexpected: Error[] = [];
  return {
    read: vi.fn(),
    fetch: vi.fn(),
    search: vi.fn(),
    unexpected,
    denied: vi.fn((): never => {
      const cause = new Error("Unexpected external IO in event fixture");
      unexpected.push(cause);
      throw cause;
    }),
  };
});
vi.mock("../src/ant/tools.js", async (original) => ({
  ...(await original<typeof Tools>()),
  executeScoutTool: calls.read,
}));
vi.mock("../src/ant/exec-tools.js", async (original) => ({
  ...(await original<typeof Exec>()),
  executeBash: () => {
    throw new Error("No fixture command execution");
  },
}));
// This isolates event classification, not the GET implementation or policy/OS transport.
vi.mock("../src/ant/web-fetch.js", async (original) => ({
  ...(await original<typeof WebFetch>()),
  executeWebFetch: calls.fetch,
}));
vi.mock("../src/search/kimi.js", async (original) => ({
  ...(await original<typeof Kimi>()),
  executeKimiWebSearch: calls.search,
}));
vi.mock("../src/model/config.js", () => ({ loadProjectConfig: async () => ({}) }));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
vi.mock("node:child_process", () => ({
  spawn: calls.denied,
  spawnSync: calls.denied,
  exec: calls.denied,
  execSync: calls.denied,
  execFile: calls.denied,
  execFileSync: calls.denied,
  fork: calls.denied,
}));
const networks: NetworkAccess[] = [];
const ants: (WorkerAnt | ScoutAnt)[] = [],
  engines = new Set<HookEngine>();
const capacities = new Set<ModelCapacityOwner>(),
  controllers: AbortController[] = [];
const runs = new Set<Promise<unknown>>();
let workspaceRoot: string, blockedCleanup: AggregateError | undefined;
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (ants.length || engines.size || networks.length || capacities.size || runs.size)
    throw new Error("Original event fixture owners retained");
  const root = mkdtempSync(join(tmpdir(), "codant-tool-event-status-"));
  workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot);
  mkdirSync(join(root, "data"));
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "missing-auth.toml"));
  vi.stubGlobal("fetch", calls.denied);
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const stop of [
    ...controllers.map((controller) => () => controller.abort(new Error("Event fixture closing"))),
    ...ants.filter((ant) => ant instanceof WorkerAnt).map((ant) => () => ant.stopSandbox()),
  ]) {
    try {
      stop();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const result of await Promise.allSettled(runs))
    if (result.status === "rejected") failures.push(result.reason);
  for (const stop of [
    ...[...engines].map((engine) => () => engine.close()),
    ...networks.map((network) => () => network.close()),
    ...[...capacities].map((owner) => () => owner.close()),
  ]) {
    try {
      stop();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const ant of ants) {
    try {
      const errors = await ant.readResources.drain();
      if (errors.length) throw new AggregateError(errors, "Original event reads unconfirmed");
      ant.readResources.assertSettled(ant);
      expect(ant.readResources.hasActiveWork).toBe(false);
    } catch (cause) {
      failures.push(cause);
    }
    if (ant instanceof WorkerAnt) {
      try {
        const errors = await ant.imageFiles.drain();
        if (errors.length) throw new AggregateError(errors, "Original event images unconfirmed");
        ant.imageFiles.assertSettled(ant);
        expect(ant.imageFiles.hasActiveWork).toBe(false);
      } catch (cause) {
        failures.push(cause);
      }
      try {
        await ant.drainSandbox();
        ant.assertSandboxSettled();
      } catch (cause) {
        failures.push(cause);
      }
    }
  }
  for (const engine of engines) {
    try {
      await engine.drain();
      expect(engine.hasActiveWork).toBe(false);
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const network of networks) {
    try {
      await network.drain();
      expect(network.snapshot).toMatchObject({
        state: "closed",
        clients: 0,
        upstreams: 0,
        pendingDns: 0,
        unconfirmedResources: false,
      });
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const owner of capacities) {
    try {
      await owner.drain();
      expect(owner.hasActiveWork).toBe(false);
      expect(owner.snapshot().status).toBe("closed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...calls.unexpected);
  if (failures.length > 0) {
    blockedCleanup = new AggregateError(failures, "Original event fixture owners retained", {
      cause: failures[0],
    });
    throw blockedCleanup;
  }
  ants.length = networks.length = controllers.length = 0;
  engines.clear();
  capacities.clear();
  runs.clear();
  calls.unexpected.length = 0;
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}); // Dedicated workspace/data directories are retained, never recursively deleted.

function fixture(kind: "worker" | "scout", name = "read_file", hooks = new HookEngine(undefined)) {
  engines.add(hooks);
  const bus = new PheromoneBus(new FakeClock(100));
  const controller = new AbortController();
  controllers.push(controller);
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire: "openai-chat-completions",
    baseUrl: "https://model.fixture.invalid",
    model: "fixture",
    apiKey: "fixture-not-a-secret",
    contextWindow: 128000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  };
  const capacityFor = fixtureCapacity(),
    capacity = capacityFor(bound);
  capacities.add(capacity.owner);
  let round = 0;
  const model = {
    bind: async () => bound,
    capacityFor: (original: BoundModel) => {
      expect(original).toBe(bound);
      return capacityFor(original);
    },
    resolveWebSearch: async () =>
      name === "web_search"
        ? {
            mode: "client-kimi",
            tier: "basic",
            limit: 1,
            tool: {
              name,
              description: "fixture search",
              parameters: {
                type: "object",
                required: ["query"],
                properties: { query: { type: "string" } },
              },
            },
          }
        : { mode: "none" },
    adapterFor: () => ({
      wire: bound.wire,
      complete: calls.denied,
      async *stream(): AsyncIterable<NeutralStreamEvent> {
        if (round++ === 0) {
          yield {
            kind: "tool-call",
            call: {
              callId: "call",
              name,
              arguments: JSON.stringify(
                name === "web_fetch"
                  ? { url: "https://example.test/" }
                  : name === "web_search"
                    ? { query: "fixture" }
                    : { path: "fixture.txt" },
              ),
            },
          };
          yield { kind: "finish", reason: "tool_use" };
        } else {
          yield { kind: "text-delta", text: "done" };
          yield { kind: "finish", reason: "stop" };
        }
      },
    }),
  } as unknown as ModelClient;
  const network =
    name === "web_fetch"
      ? new NetworkAccess({ mode: "full" }, "tool-event-status-host-fixture", () => undefined)
      : undefined;
  if (network !== undefined) networks.push(network);
  const deps = {
    bus,
    modelClient: model,
    workspaceRoot,
    id: kind,
    ...(network === undefined ? {} : { network }),
  };
  const ant =
    kind === "worker"
      ? new WorkerAnt({ ...deps, hooks, signal: controller.signal, getMode: () => "auto" })
      : new ScoutAnt(deps);
  ants.push(ant);
  const task = bus.submit({ title: "safe event status fixture" });
  bus.claim(task.id, ant.id);
  const events: SessionEvent[] = [],
    history: NeutralMessage[] = [];
  const run = () => {
    controller.signal.throwIfAborted();
    const original = (async () => {
      if (network !== undefined) await network.ready;
      return ant.runMessage({
        sessionId: "session",
        taskId: task.id,
        generation: 1,
        text: "inspect",
        projectDoc: { content: "", files: [], truncated: false },
        history,
        sink: { emit: (event) => events.push(event) },
      });
    })();
    runs.add(original);
    void original.catch(() => undefined);
    return original;
  };
  return { run, events, history, network, bound, capacity };
}

it.each(["worker", "scout"] as const)(
  "%s preserves read success even for error-looking file text",
  async (kind) => {
    calls.read.mockResolvedValue({ output: "错误 is ordinary file content" });
    const f = fixture(kind);
    await f.run();
    expect(f.events.find((event) => event.type === "tool/completed")).toMatchObject({
      isError: false,
      result: "错误 is ordinary file content",
    });
    expect(f.history.find((message) => message.role === "tool")?.content).toBe(
      "错误 is ordinary file content",
    );
  },
);

it.each(["worker", "scout"] as const)(
  "%s retains explicit read failure with ordinary output",
  async (kind) => {
    calls.read.mockResolvedValue({ output: "read unavailable", isError: true });
    const f = fixture(kind);
    await f.run();
    expect(f.events.find((event) => event.type === "tool/completed")?.isError).toBe(true);
  },
);

it("preserves web_fetch failure through the actual Worker loop", async () => {
  const f = fixture("worker", "web_fetch");
  calls.fetch.mockImplementation(
    (
      args: unknown,
      signal: AbortSignal | undefined,
      options: WebFetch.WebFetchOptions | undefined,
    ) => {
      if (
        options === undefined ||
        f.network === undefined ||
        webFetchTarget(args) !== "https://example.test/" ||
        options.network !== f.network
      ) {
        const failure = new Error("Unknown event fixture GET");
        calls.unexpected.push(failure);
        throw failure;
      }
      signal?.throwIfAborted();
      options.assertCurrent();
      return { output: "unsupported media type", isError: true };
    },
  );
  await f.run();
  expect(calls.fetch).toHaveBeenCalledOnce();
  expect(f.events.find((event) => event.type === "tool/completed")?.isError).toBe(true);
});

it("preserves Kimi search failure through the actual Worker loop", async () => {
  const f = fixture("worker", "web_search");
  calls.search.mockImplementation(
    (
      ...[args, original, tier, limit, fetchImpl, options]: Parameters<
        typeof Kimi.executeKimiWebSearch
      >
    ) => {
      expect(args).toEqual({ query: "fixture", count: 1 });
      expect(original).toBe(f.bound);
      expect(tier).toBe("basic");
      expect(limit).toBe(1);
      expect(fetchImpl).toBe(globalThis.fetch);
      expect(options?.capacity).toBe(f.capacity);
      options?.assertCurrent?.();
      return Promise.resolve({ output: "search unavailable", isError: true });
    },
  );
  await f.run();
  expect(calls.search).toHaveBeenCalledOnce();
  expect(f.events.find((event) => event.type === "tool/completed")?.isError).toBe(true);
});

it("marks hook blocking without dispatching the requested read", async () => {
  vi.spyOn(WorkerToolExecution.prototype, "executeHook").mockResolvedValue({
    code: 2,
    stdout: "",
    stderr: "fixture blocked",
    timedOut: false,
    outcome: "failed",
  });
  const f = fixture("worker", "read_file", new HookEngine({ pre_tool_use: "fixture" }));
  await f.run();
  expect(calls.read).not.toHaveBeenCalled();
  expect(f.events.find((event) => event.type === "tool/completed")).toMatchObject({
    isError: true,
  });
  expect(f.history.find((message) => message.role === "tool")?.content).toContain("hook 阻断");
});

it("keeps a failed result failed after a successful post-hook injection", async () => {
  calls.read.mockResolvedValue({ output: "unavailable", isError: true });
  vi.spyOn(WorkerToolExecution.prototype, "executeHook").mockResolvedValue({
    code: 0,
    stdout: "context only",
    stderr: "",
    timedOut: false,
    outcome: "succeeded",
  });
  const f = fixture("worker", "read_file", new HookEngine({ post_tool_use: "fixture" }));
  await f.run();
  expect(f.events.find((event) => event.type === "tool/completed")).toMatchObject({
    isError: true,
    result: "unavailable\n[hooks] context only",
  });
});
