import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import type { SessionEntry, SessionManagerDeps } from "../src/ant/session-types.js";
import type { SessionEvent } from "../src/ant/events.js";
import type { BoundModel, NeutralMessage } from "../src/model/types.js";
import type { ModelViewFiles } from "../src/ant/model-view.js";
import { HookEngine } from "../src/hooks.js";

const io = vi.hoisted(() => {
  const denied: unknown[] = [];
  const deny = (): never => {
    const cause = new Error("Manual compaction external IO forbidden");
    denied.push(cause);
    throw cause;
  };
  const block = (source: Record<string, unknown>): Record<string, unknown> => {
    const result = Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
    if ("realpath" in result) Object.assign(result.realpath as object, { native: deny });
    if ("promises" in source) result.promises = block(source.promises as Record<string, unknown>);
    return { ...result, default: result };
  };
  return { deny, denied, block };
});
vi.mock("node:fs", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:fs/promises", async (original) =>
  io.block(await original<Record<string, unknown>>()),
);
vi.mock("node:child_process", async (original) =>
  io.block(await original<Record<string, unknown>>()),
);
vi.mock("node:net", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));

type Job = {
  original: Promise<unknown>;
  done: boolean;
  failure?: { reason: unknown };
  expected?: true;
};
const jobs: Job[] = [];
let retained: unknown;
function own<T>(original: Promise<T>): Promise<T> {
  const job: Job = { original, done: false };
  jobs.push(job);
  const view = original.then(
    () => {
      job.done = true;
    },
    (reason: unknown) => {
      job.done = true;
      job.failure = { reason };
    },
  );
  const observer: Job = { original: view, done: false };
  jobs.push(observer);
  void view.then(
    () => {
      observer.done = true;
    },
    (reason: unknown) => {
      observer.done = true;
      observer.failure = { reason };
    },
  );
  return original;
}
function acknowledge(original: Promise<unknown>, reason: unknown): void {
  const job = jobs.find((item) => item.original === original);
  expect(job?.done).toBe(true);
  expect(job?.failure).toBeDefined();
  expect(job?.failure?.reason).toBe(reason);
  if (job) job.expected = true;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  if (io.denied.length || jobs.some((job) => !job.done || (job.failure && !job.expected))) {
    retained = { jobs: [...jobs], denied: [...io.denied] };
    throw new Error("Original manual compaction graph retained", { cause: retained });
  }
  jobs.length = 0; // Only original and observation promises already confirmed settled/acknowledged.
  vi.unstubAllGlobals();
});
const SENTINEL = "原始历史追加位置无效，未压缩或提取记忆";
function fixture() {
  const history: NeutralMessage[] = [
    Object.freeze({ role: "user" as const, content: "Keep this original question" }),
    Object.freeze({ role: "assistant" as const, content: "Keep this original answer" }),
  ];
  Object.freeze(history);
  const state = { window: 32768, current: true, executionCurrent: true };
  const executionCause = new Error("Original execution no longer current");
  const assertCurrent = vi.fn(() => {
    if (!state.executionCurrent) throw executionCause;
  });
  const entry = {
    session: {
      id: "s",
      workspaceRoot: "ram-workspace",
      historyDirectory: "ram-history",
      history,
      lastUsage: undefined,
      lastUsageMessageCount: -1,
    },
    scout: {
      readResources: { assertSettled: vi.fn() },
      imageFiles: { assertSettled: vi.fn() },
      runMessage: io.deny,
      readFileState: { recent: io.deny },
    },
    execution: { assertCurrent },
    confirmedCompactCount: 2,
    persistedMessages: -1,
    historyWriter: { append: io.deny, drain: io.deny, close: io.deny },
  } as unknown as SessionEntry;
  const entries = new Map([["s", entry]]),
    abort = new AbortController();
  const events: SessionEvent[] = [];
  const bind = vi.fn(io.deny),
    write = vi.fn(io.deny),
    audit = vi.fn(io.deny);
  const open = vi.fn<(...args: unknown[]) => Promise<never>>(io.deny),
    onCompacted = vi.fn();
  const readTarget = vi.fn(() => own(Promise.resolve({ target: { contextWindow: state.window } })));
  const confirmFailed = vi.fn(() => own(Promise.resolve()));
  const storageFailures: unknown[] = [];
  const compaction = new SessionCompaction(
    {
      modelClient: { bind, adapterFor: io.deny },
      bus: { publish: write, taskGet: io.deny },
      compactionAudit: { count: audit },
      createSink: () => ({ emit: (event: SessionEvent) => events.push(event) }),
      onCompacted,
    } as unknown as SessionManagerDeps,
    (id) => entries.get(id),
    abort.signal,
    (cause) => {
      storageFailures.push(cause);
      return undefined;
    },
    {
      confirmFailed,
      hasUnconfirmedClose: false,
      open,
      close: io.deny,
      drain: io.deny,
    } as unknown as ModelViewFiles,
    new HookEngine(undefined, { log: io.deny }),
    { readTarget, current: () => state.current },
  );
  return {
    entry,
    entries,
    state,
    abort,
    readTarget,
    confirmFailed,
    events,
    compaction,
    bind,
    write,
    audit,
    open,
    onCompacted,
    storageFailures,
    executionCause,
  };
}
function attempt(f: ReturnType<typeof fixture>, boundModel?: BoundModel) {
  const original = own(
    f.compaction.compact("s", undefined, {
      manual: true,
      ...(boundModel === undefined ? {} : { boundModel }),
    }),
  );
  const view = own(
    original.then(
      (result) => ({ status: "fulfilled" as const, result }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    ),
  );
  return { original, view };
}
function noIO(f: ReturnType<typeof fixture>) {
  expect(io.denied).toHaveLength(0);
  expect(f.bind).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
  expect(f.audit).not.toHaveBeenCalled();
  expect(f.entry.persistedMessages).toBe(-1);
  expect(f.compaction.hasActiveWork).toBe(false);
}

it("uses the current cold 32K and changed hot target window at the real manual compact started boundary", async () => {
  for (const hot of [false, true]) {
    const f = fixture();
    const usage = Object.freeze({ inputTokens: 4096, outputTokens: 512, contextWindow: 128000 });
    if (hot) {
      f.entry.session.lastUsage = usage;
      f.entry.session.lastUsageMessageCount = 2;
      f.entry.session.contextWindow = 128000;
      f.state.window = 65536;
    }
    const history = f.entry.session.history,
      before = JSON.stringify(f.entry.session);
    const run = attempt(f),
      outcome = await run.view;
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("Compact passed the pre-append boundary");
    expect(outcome.reason).toBeInstanceOf(Error);
    expect((outcome.reason as Error).message).toBe(SENTINEL);
    expect(f.events.map((event) => event.type)).toEqual(["compact/started", "compact/failed"]);
    expect(f.events[0]).toMatchObject({
      sessionId: "s",
      reason: "manual",
      beforeMessages: 2,
      contextWindow: f.state.window,
    });
    expect(f.readTarget).toHaveBeenCalledExactlyOnceWith("s");
    expect(f.storageFailures).toEqual([outcome.reason]);
    expect(f.entry.session.history).toBe(history);
    if (hot) expect(f.entry.session.lastUsage).toBe(usage);
    expect(JSON.stringify(f.entry.session)).toBe(before);
    noIO(f);
    acknowledge(run.original, outcome.reason);
  }
});

it("uses explicit and original Session fixed bindings without reading a target or binding again", async () => {
  for (const fixedSession of [false, true]) {
    const f = fixture();
    const bound = Object.freeze({ contextWindow: fixedSession ? 64000 : 96000 }) as BoundModel;
    if (fixedSession) f.entry.session = { ...f.entry.session, boundModel: bound };
    const before = JSON.stringify(f.entry.session);
    const run = attempt(f, fixedSession ? undefined : bound),
      outcome = await run.view;
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("Compact passed the pre-append boundary");
    expect(outcome.reason).toBeInstanceOf(Error);
    expect((outcome.reason as Error).message).toBe(SENTINEL);
    expect(f.events[0]).toMatchObject({
      type: "compact/started",
      contextWindow: bound.contextWindow,
    });
    expect(f.readTarget).not.toHaveBeenCalled();
    expect(JSON.stringify(f.entry.session)).toBe(before);
    noIO(f);
    acknowledge(run.original, outcome.reason);
  }
});

it("rejects the exact target failure and late entry/session/selection/exit/execution results before started or persistence", async () => {
  const failed = fixture(),
    cause = new Error("Original current target unavailable");
  let target: Promise<{ target: { contextWindow: number } }> | undefined;
  failed.readTarget.mockImplementation(() => {
    target = own(Promise.reject(cause));
    return target;
  });
  const rejected = attempt(failed),
    rejection = await rejected.view;
  expect(rejection.status).toBe("rejected");
  if (rejection.status !== "rejected") throw new Error("Target failure did not reject compact");
  expect(rejection.reason).toBe(cause);
  expect(failed.events).toHaveLength(0);
  expect(failed.storageFailures).toHaveLength(0);
  noIO(failed);
  if (!target) throw new Error("Original target rejection was not created");
  acknowledge(target, cause);
  acknowledge(rejected.original, cause);
  for (const change of ["entry", "session", "selection", "exit", "execution", "abort"]) {
    const f = fixture();
    let release: ((value: { target: { contextWindow: number } }) => void) | undefined;
    f.readTarget.mockImplementation(() =>
      own(
        new Promise((done) => {
          release = done;
        }),
      ),
    );
    const run = attempt(f),
      abortCause = new Error("Original compact shutdown");
    for (let turn = 0; turn < 64; turn++) {
      if (f.readTarget.mock.calls.length || jobs.find((job) => job.original === run.original)?.done)
        break;
      await null;
    }
    expect(f.readTarget).toHaveBeenCalledExactlyOnceWith("s");
    expect(f.events).toHaveLength(0);
    if (change === "entry") f.entries.set("s", { ...f.entry });
    else if (change === "session") f.entry.session = { ...f.entry.session };
    else if (change === "selection") f.entry.modelSelection = { requests: new Map() };
    else if (change === "exit") f.state.current = false;
    else if (change === "execution") f.state.executionCurrent = false;
    else f.abort.abort(abortCause);
    if (!release) throw new Error("Original target gate was not created");
    release({ target: { contextWindow: 32768 } }); // Same original gate, normal body only; no finally rescue.
    const outcome = await run.view;
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("Late target was accepted");
    if (change === "abort") expect(outcome.reason).toBe(abortCause);
    else if (change === "execution") expect(outcome.reason).toBe(f.executionCause);
    else expect((outcome.reason as Error).message).toBe("原会话或模型选择已变化，请刷新上下文。");
    expect(f.events).toHaveLength(0);
    expect(f.storageFailures).toHaveLength(0);
    expect(f.entry.session.lastUsage).toBeUndefined();
    noIO(f);
    acknowledge(run.original, outcome.reason);
  }
});

it("refuses nonfinite or nonpositive explicit windows before compact events or any IO", async () => {
  for (const contextWindow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const f = fixture();
    const run = attempt(f, { contextWindow } as BoundModel),
      outcome = await run.view;
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("Invalid bound window was accepted");
    expect(outcome.reason).toMatchObject({ message: "当前模型上下文窗口无效，未压缩。" });
    expect(f.readTarget).not.toHaveBeenCalled();
    expect(f.events).toHaveLength(0);
    expect(f.storageFailures).toHaveLength(0);
    noIO(f);
    acknowledge(run.original, outcome.reason);
  }
});

it.each(["snapshot-open", "append-rejected", "ack-cancelled"] as const)(
  "DDD13 append boundary retains original work for %s",
  async (mode) => {
    const f = fixture(),
      history = f.entry.session.history;
    f.entry.session.workspaceRoot = resolve("ram-workspace");
    f.entry.session.historyDirectory = resolve("ram-history");
    f.entry.persistedMessages = 1;
    f.entry.persistedContext = true;
    const first = history[0],
      tail = history[1];
    if (first === undefined || tail === undefined) throw new Error("Original history missing");
    const prefix = Buffer.from(
      [
        JSON.stringify({
          role: "system",
          name: "codant_session_context",
          version: 1,
          workspaceRoot: f.entry.session.workspaceRoot,
        }),
        JSON.stringify(first),
      ].join("\n") + "\n",
    );
    let raw: Buffer = Buffer.from(prefix);
    let payload: string | undefined;
    let enter: (() => void) | undefined;
    let control: { resolve(): void; reject(reason: unknown): void } | undefined;
    const entered = own(
      new Promise<void>((done) => {
        enter = done;
      }),
    );
    const appended = own(
      new Promise<void>((done, fail) => {
        control = { resolve: done, reject: fail };
      }),
    );
    if (enter === undefined || control === undefined)
      throw new Error("Original append gate missing");
    const enteredResolve = enter,
      appendControl = control;
    const append = vi.fn((text: string) => {
      payload = text;
      enteredResolve();
      return appended;
    });
    const drain = vi.fn(io.deny);
    const writer = {
      dir: resolve(f.entry.session.historyDirectory),
      sessionId: "s",
      append,
      drain,
    } as unknown as NonNullable<SessionEntry["historyWriter"]>;
    f.entry.historyWriter = writer;
    const cause = new Error("Original DDD13 " + mode),
      historyBefore = JSON.stringify(history);
    let snapshot: Promise<never> | undefined;
    f.open.mockImplementation(() => {
      snapshot = own(Promise.reject(cause));
      return snapshot;
    });
    const run = attempt(f);
    const reached = own(Promise.race([entered, run.view])),
      arrival = await reached;
    if (arrival !== undefined) {
      if (arrival.status === "rejected") throw arrival.reason;
      throw new Error("Compact returned before original append");
    }
    const pending = f.entry.pendingHistory;
    expect(pending).toBeDefined();
    if (pending === undefined || payload === undefined) throw new Error("Original batch missing");
    expect(pending).toEqual({ end: history.length, context: false, payload });
    expect(JSON.parse(payload)).toMatchObject(tail);
    expect(f.entry.pendingHistory).toBe(pending);
    expect(f.entry.historyWriter).toBe(writer);
    expect(f.entry.persistedMessages).toBe(1);
    expect(raw).toEqual(prefix);
    expect(jobs.find((job) => job.original === appended)?.done).toBe(false);
    expect(jobs.find((job) => job.original === run.original)?.done).toBe(false);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.bind).not.toHaveBeenCalled();
    expect(f.onCompacted).not.toHaveBeenCalled();
    if (mode === "append-rejected") appendControl.reject(cause);
    else {
      raw = Buffer.concat([raw, Buffer.from(payload)]); // The original payload, not a synthetic cursor update.
      appendControl.resolve();
      if (mode === "ack-cancelled") f.abort.abort(cause);
    }
    const outcome = await run.view;
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("Compact passed its selected boundary");
    expect(outcome.reason).toBe(cause);
    expect(append).toHaveBeenCalledExactlyOnceWith(payload);
    if (mode === "append-rejected") {
      expect(raw).toEqual(prefix);
      expect(f.entry.persistedMessages).toBe(1);
      expect(f.entry.pendingHistory).toBe(pending);
      expect(f.open).not.toHaveBeenCalled();
    } else {
      expect(raw).toEqual(Buffer.concat([prefix, Buffer.from(payload)]));
      expect(f.entry.persistedMessages).toBe(history.length);
      expect(f.entry.pendingHistory).toBeUndefined();
      if (mode === "snapshot-open") {
        expect(f.open).toHaveBeenCalledExactlyOnceWith(resolve(writer.dir, "s.jsonl"), "r", "s");
        expect(snapshot).toBeDefined();
      } else expect(f.open).not.toHaveBeenCalled();
    }
    expect(f.entry.session.history).toBe(history);
    expect(JSON.stringify(history)).toBe(historyBefore);
    expect(f.bind).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.onCompacted).not.toHaveBeenCalled();
    expect(drain).not.toHaveBeenCalled();
    expect(io.denied).toHaveLength(0);
    if (snapshot !== undefined) acknowledge(snapshot, cause);
    if (mode === "append-rejected") acknowledge(appended, cause);
    acknowledge(run.original, cause);
  },
);

it.each([Number.NaN, 3])(
  "DDD13 append boundary rejects cursor %s before append or snapshot",
  async (cursor) => {
    const f = fixture();
    f.entry.session.workspaceRoot = resolve("ram-workspace");
    f.entry.session.historyDirectory = resolve("ram-history");
    f.entry.persistedMessages = cursor;
    const append = vi.fn(io.deny);
    f.entry.historyWriter = {
      dir: resolve(f.entry.session.historyDirectory),
      sessionId: "s",
      append,
      drain: io.deny,
    } as unknown as NonNullable<SessionEntry["historyWriter"]>;
    const before = JSON.stringify(f.entry.session),
      run = attempt(f),
      outcome = await run.view;
    expect(outcome.status).toBe("rejected");
    if (outcome.status !== "rejected") throw new Error("Invalid cursor reached append");
    expect(outcome.reason).toMatchObject({ message: SENTINEL });
    expect(f.entry.persistedMessages).toBe(cursor);
    expect(f.entry.pendingHistory).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.bind).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.onCompacted).not.toHaveBeenCalled();
    expect(JSON.stringify(f.entry.session)).toBe(before);
    expect(io.denied).toHaveLength(0);
    acknowledge(run.original, outcome.reason);
  },
);
