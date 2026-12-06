/** Original Session stop/exit scenarios with real resource owners; only model work is a RAM gate. */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { AntRegistry } from "../src/ant/registry.js";
import { WorkerAnt } from "../src/ant/worker.js";
import type { WorkerMessageInput, WorkerMessageResult } from "../src/ant/worker-types.js";
import { HistorySource, readHistoryExact } from "../src/ant/history-source.js";
import * as GitInfo from "../src/ant/git-info.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient } from "../src/model/client.js";
import type { WireAdapter } from "../src/model/types.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve(value: T): void;
  reject(cause: unknown): void;
}
const owners = new Set<{ manager: SessionManager; registry: AntRegistry }>();
const operations = new Set<Promise<unknown>>();
const ramGates = new Set<{
  entered: Deferred<WorkerMessageInput>;
  turn: Deferred<WorkerMessageResult>;
}>();
const readerCloses = new Set<() => Promise<void>>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in Session stop owner fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (owners.size || operations.size || ramGates.size || readerCloses.size)
    throw new Error("Original Session stop owners retained");
  io.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const { manager } of owners) {
    try {
      manager.stop();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const { entered, turn } of ramGates) {
    if (!entered.settled) entered.reject(new Error("Fixture closed before Worker entry"));
    turn.resolve({ reply: "fixture cleanup" });
  }
  await Promise.allSettled([...operations]);
  for (const { manager, registry } of owners) {
    try {
      await own(manager.drain());
      if (manager.hasActiveWork || manager.activeTurns !== 0 || registry.list().length !== 0)
        throw new Error("Original Session manager or registry remains active");
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const close of readerCloses) {
    try {
      await own(close());
      readerCloses.delete(close);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original Session stop owners retained");
    throw blockedCleanup;
  }
  owners.clear();
  operations.clear();
  ramGates.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // New directories and original audit bytes remain. Timers close only through their real owners.
});

function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void,
    reject!: (cause: unknown) => void,
    settled = false;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  void promise.catch(() => undefined);
  return {
    promise,
    get settled() {
      return settled;
    },
    resolve(value) {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    },
    reject(cause) {
      if (!settled) {
        settled = true;
        reject(cause);
      }
    },
  };
}
function setup() {
  const data = mkdtempSync(join(tmpdir(), "codant-stop-owner-data-"));
  const ws = mkdtempSync(join(tmpdir(), "codant-stop-owner-ws-"));
  mkdirSync(join(ws, ".git"));
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", io.denied);
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
  const entered = deferred<WorkerMessageInput>(),
    turn = deferred<WorkerMessageResult>();
  ramGates.add({ entered, turn });
  let call = 0;
  const run = vi.spyOn(WorkerAnt.prototype, "runMessage").mockImplementation(async (input) => {
    if (input.persistMailbox === undefined)
      throw new Error("Original Session persistence callback missing");
    // RAM Worker input preparation only: this is the host's actual user input, not model adoption.
    input.history.push({ role: "user", content: input.content ?? input.text });
    await input.persistMailbox();
    call += 1;
    if (call === 1) {
      entered.resolve(input);
      return turn.promise;
    }
    return { reply: "done" };
  });
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    complete: io.denied,
    stream: io.denied,
  };
  const model = {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    async bind() {
      return {
        alias: "m",
        provider: "fixture",
        wire: "openai-chat-completions",
        baseUrl: "http://fixture.invalid",
        model: "fixture",
        apiKey: "fixture",
        contextWindow: 128_000,
        retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
      };
    },
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }) as const,
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
  const bus = new PheromoneBus(systemClock()),
    registry = new AntRegistry();
  const manager = new SessionManager({
    bus,
    registry,
    modelClient: model,
    hooks: new HookEngine(undefined),
  });
  owners.add({ manager, registry });
  return { manager, bus, registry, ws, data, run, entered, turn };
}
async function historyBytes(data: string, sessionId: string): Promise<Buffer> {
  const reader = await own(
    HistorySource.open(
      join(data, "sessions", sessionId + ".jsonl"),
      undefined,
      undefined,
      (close) => readerCloses.add(close),
    ),
  );
  const close = () => reader.close();
  readerCloses.add(close);
  try {
    const size = Number((await own(reader.stat({ bigint: true }))).size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > 256 * 1024)
      throw new Error("Original Session history outside fixture bound");
    return await own(readHistoryExact(reader, 0, size));
  } finally {
    await own(close());
    readerCloses.delete(close);
  }
}

describe("SessionManager stop boundary", () => {
  it("rejects pending work on stop immediately but counts a running operation until settlement", async () => {
    const { manager, registry, bus, ws, data, run, entered, turn } = setup();
    const session = await own(manager.start(ws));
    const first = own(manager.send(session.id, "first"));
    const input = await own(
      Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("Original send returned before entry");
        }),
      ]),
    );
    if (input.signal === undefined) throw new Error("Original turn signal missing");
    const before = await historyBytes(data, session.id);
    let runningSettled = false;
    void first.then(
      () => {
        runningSettled = true;
      },
      () => {
        runningSettled = true;
      },
    );
    const second = own(manager.send(session.id, "second"));
    manager.stop();
    await expect(second).rejects.toBe(input.signal.reason);
    expect(runningSettled).toBe(false);
    expect(manager.activeTurns).toBe(1);
    expect(registry.list()).toHaveLength(1);
    expect(manager.get(session.id)?.session).toBe(session);
    turn.resolve({ reply: "late" });
    await expect(first).rejects.toBe(input.signal.reason);
    expect(run).toHaveBeenCalledOnce();
    expect(bus.taskGet(input.taskId).task.status).not.toBe("completed");
    await own(manager.drain());
    expect(manager.activeTurns).toBe(0);
    expect(registry.list()).toEqual([]);
    expect(manager.get(session.id)).toBeUndefined();
    const after = await historyBytes(data, session.id);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(
      session.history.some((message) => message.role === "assistant" && message.content === "late"),
    ).toBe(false);
  });

  it("aborts an active turn but counts it until settlement and rejects its late success", async () => {
    const { manager, registry, bus, ws, data, run, entered, turn } = setup();
    const session = await own(manager.start(ws));
    const sending = own(manager.send(session.id, "hello"));
    const input = await own(
      Promise.race([
        entered.promise,
        sending.then(() => {
          throw new Error("Original send returned before entry");
        }),
      ]),
    );
    if (input.signal === undefined) throw new Error("Original turn signal missing");
    const before = await historyBytes(data, session.id);
    expect(manager.activeTurns).toBe(1);
    manager.stop();
    expect(input.signal.aborted).toBe(true);
    expect(manager.activeTurns).toBe(1);
    expect(registry.list()).toHaveLength(1);
    expect(manager.get(session.id)?.session).toBe(session);
    turn.resolve({ reply: "too late" });
    await expect(sending).rejects.toBe(input.signal.reason);
    expect(run).toHaveBeenCalledOnce();
    expect(bus.taskGet(input.taskId).task.status).not.toBe("completed");
    await own(manager.drain());
    expect(manager.activeTurns).toBe(0);
    expect(registry.list()).toEqual([]);
    expect(manager.get(session.id)).toBeUndefined();
    const after = await historyBytes(data, session.id);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(
      session.history.some(
        (message) => message.role === "assistant" && message.content === "too late",
      ),
    ).toBe(false);
  });

  it("closes admission on exit and waits for all accepted work before unregistering", async () => {
    const { manager, registry, bus, ws, data, run, entered, turn } = setup();
    const session = await own(manager.start(ws));
    const release = vi.spyOn(bus, "release");
    const first = own(manager.send(session.id, "first"));
    await own(
      Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("Original send returned before entry");
        }),
      ]),
    );
    const before = await historyBytes(data, session.id);
    const second = own(manager.send(session.id, "second"));
    const exiting = own(manager.exit(session.id));
    const late = own(
      Promise.allSettled([
        own(manager.send(session.id, "late")),
        own(manager.compact(session.id)),
        own(manager.refresh(session.id)),
      ]),
    );
    expect(registry.list()).toHaveLength(1);
    expect(release).not.toHaveBeenCalled();
    turn.resolve({ reply: "first" });
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("done");
    await exiting;
    expect((await late).every((result) => result.status === "rejected")).toBe(true);
    expect(run.mock.calls.map(([input]) => input.text)).toEqual(["first", "second"]);
    expect(registry.list()).toEqual([]);
    expect(manager.get(session.id)).toBeUndefined();
    expect(manager.activeTurns).toBe(0);
    const after = await historyBytes(data, session.id);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    manager.stop();
    await own(manager.drain());
  });

  it("counts accepted sends before preparation and runs each session in FIFO order", async () => {
    const { manager, ws, run, entered, turn } = setup();
    const session = await own(manager.start(ws));
    const first = own(manager.send(session.id, "first"));
    const second = own(manager.send(session.id, "second"));
    expect(manager.activeTurns).toBe(2);
    expect(run).not.toHaveBeenCalled();
    const input = await own(
      Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("Original first send returned before entry");
        }),
      ]),
    );
    expect(input.text).toBe("first");
    expect(run).toHaveBeenCalledOnce();
    expect(manager.activeTurns).toBe(2);
    turn.resolve({ reply: "done" });
    await expect(first).resolves.toBe("done");
    await expect(second).resolves.toBe("done");
    expect(run.mock.calls.map(([original]) => original.text)).toEqual(["first", "second"]);
    expect(manager.activeTurns).toBe(0);
    manager.stop();
    await own(manager.drain());
  });

  it("continues after a failed operation and preserves each caller's asynchronous owner", async () => {
    const callerContext = new AsyncLocalStorage<string>();
    const observed: (string | undefined)[] = [];
    const failure = new Error("ordinary turn failure");
    const { manager, ws, run, entered, turn } = setup();
    const originalRun = run.getMockImplementation();
    if (originalRun === undefined) throw new Error("Original RAM Worker implementation missing");
    run.mockImplementation(async (input) => {
      observed.push(callerContext.getStore());
      const result = await originalRun(input);
      return input.text === "second" ? { ...result, reply: "second" } : result;
    });
    const session = await own(manager.start(ws));
    const first = own(callerContext.run("owner-one", () => manager.send(session.id, "first")));
    const second = own(callerContext.run("owner-two", () => manager.send(session.id, "second")));
    const finished = own(
      Promise.allSettled([first, second]).then(async () => {
        await own(manager.drain());
        callerContext.disable();
      }),
    );
    await own(
      Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("Original first send returned before entry");
        }),
      ]),
    );
    turn.reject(failure);
    await expect(first).rejects.toBe(failure);
    await expect(second).resolves.toBe("second");
    await finished;
    expect(observed).toEqual(["owner-one", "owner-two"]);
    expect(run.mock.calls.map(([input]) => input.text)).toEqual(["first", "second"]);
    expect(manager.activeTurns).toBe(0);
  });
});
