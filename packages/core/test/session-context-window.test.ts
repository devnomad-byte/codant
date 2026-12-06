import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import type { SessionEntry, SessionManagerDeps } from "../src/ant/session-types.js";
import type { BoundModel, NeutralMessage } from "../src/model/types.js";
import type { ModelViewFiles } from "../src/ant/model-view.js";
import { HookEngine } from "../src/hooks.js";

const io = vi.hoisted(() => {
  const denied: unknown[] = [];
  const deny = (): never => {
    const error = new Error("Context query external IO forbidden");
    denied.push(error);
    throw error;
  };
  const block = (source: Record<string, unknown>): Record<string, unknown> => {
    const blocked = Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
    if ("realpath" in blocked) Object.assign(blocked.realpath as object, { native: deny });
    if ("promises" in source) blocked.promises = block(source.promises as Record<string, unknown>);
    return { ...blocked, default: blocked };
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

const jobs: {
  original: Promise<unknown>;
  done: boolean;
  failure?: { reason: unknown };
  expected?: true;
}[] = [];
let retained: unknown;
function own<T>(original: Promise<T>): Promise<T> {
  const job: (typeof jobs)[number] = { original, done: false };
  jobs.push(job);
  void original.then(
    () => {
      job.done = true;
    },
    (reason: unknown) => {
      job.done = true;
      job.failure = { reason };
    },
  );
  return original;
}
function accepted(original: Promise<unknown>): void {
  const job = jobs.find((row) => row.original === original);
  expect(job?.failure).toBeDefined();
  if (job) job.expected = true;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  if (
    jobs.some((job) => !job.done || (job.failure !== undefined && !job.expected)) ||
    io.denied.length
  ) {
    retained = { jobs: [...jobs], denied: [...io.denied] };
    throw new Error("Original context query graph retained", { cause: retained });
  }
  jobs.length = 0;
  vi.unstubAllGlobals();
});
function fixture() {
  const history: NeutralMessage[] = [
    { role: "user", content: "hello" },
    { role: "assistant", content: "ready" },
  ];
  history.forEach(Object.freeze);
  Object.freeze(history);
  const entry = {
    session: { id: "s", history, lastUsage: undefined, lastUsageMessageCount: -1 },
    confirmedCompactCount: 2,
  } as unknown as SessionEntry;
  const entries = new Map([["s", entry]]),
    abort = new AbortController();
  const bind = vi.fn(io.deny),
    write = vi.fn(io.deny),
    audit = vi.fn(io.deny);
  const state = { window: 32768, current: true };
  const readTarget = vi.fn(() => own(Promise.resolve({ target: { contextWindow: state.window } })));
  const compaction = new SessionCompaction(
    {
      modelClient: { bind },
      bus: { publish: write },
      compactionAudit: { count: audit },
    } as unknown as SessionManagerDeps,
    (id) => entries.get(id),
    abort.signal,
    io.deny,
    { open: io.deny, close: io.deny, drain: io.deny } as unknown as ModelViewFiles,
    new HookEngine(undefined, { log: io.deny }),
    { readTarget, current: () => state.current },
  );
  return { entry, entries, abort, bind, write, audit, state, readTarget, compaction };
}

it("uses the cold effective 32K or large window, leaves history intact and reports a missing session without a target read", async () => {
  const f = fixture(),
    original = JSON.stringify(f.entry);
  for (const window of [32768, 262144]) {
    f.state.window = window;
    const result = await own(f.compaction.readContextBreakdown("s"));
    expect(result).toMatchObject({ contextWindow: window, source: "estimate", compactCount: 2 });
    expect(result?.usedTokens).toBeGreaterThan(2000);
    expect(result?.ratio).toBe(window === 32768 ? 0.06 : 0.01);
  }
  expect(await own(f.compaction.readContextBreakdown("missing"))).toBeUndefined();
  expect(f.compaction.contextBreakdown("missing")).toBeUndefined();
  expect(f.readTarget).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.entry)).toBe(original);
  expect(f.bind).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
  expect(f.audit).not.toHaveBeenCalled();
});

it("changes only the async window after target selection while preserving the hot usage object and synchronous window", async () => {
  const f = fixture(),
    usage = Object.freeze({ inputTokens: 4096, outputTokens: 512, contextWindow: 128000 });
  f.entry.session.lastUsage = usage;
  f.entry.session.lastUsageMessageCount = 2;
  f.entry.session.contextWindow = 128000;
  const before = JSON.stringify(f.entry),
    history = f.entry.session.history;
  for (const window of [32768, 262144]) {
    f.state.window = window;
    expect(await own(f.compaction.readContextBreakdown("s"))).toMatchObject({
      contextWindow: window,
      source: "usage",
      usedTokens: 4608,
    });
    expect(f.compaction.contextBreakdown("s")).toMatchObject({
      contextWindow: 128000,
      source: "usage",
      usedTokens: 4608,
    });
  }
  expect(f.entry.session.lastUsage).toBe(usage);
  expect(f.entry.session.history).toBe(history);
  expect(JSON.stringify(f.entry)).toBe(before);
  expect(f.bind).not.toHaveBeenCalled();
});

it("uses the original fixed exec binding without consulting the current target or binding again", async () => {
  const f = fixture();
  f.entry.session = {
    ...f.entry.session,
    boundModel: Object.freeze({ contextWindow: 64000 }) as BoundModel,
  };
  const before = JSON.stringify(f.entry);
  expect(await own(f.compaction.readContextBreakdown("s"))).toMatchObject({
    contextWindow: 64000,
    source: "estimate",
  });
  expect(f.readTarget).not.toHaveBeenCalled();
  expect(f.bind).not.toHaveBeenCalled();
  expect(JSON.stringify(f.entry)).toBe(before);
});

it("rejects late target results after entry, session, selection, exit or shutdown changes and settles every original gate", async () => {
  for (const change of ["entry", "session", "selection", "exit", "abort"]) {
    const f = fixture();
    let release: ((value: { target: { contextWindow: number } }) => void) | undefined;
    const gate = own(
      new Promise<{ target: { contextWindow: number } }>((done) => {
        release = done;
      }),
    );
    f.readTarget.mockReturnValue(gate);
    const original = own(f.compaction.readContextBreakdown("s")),
      reason = new Error("Original shutdown");
    expect(f.readTarget).toHaveBeenCalledWith("s");
    if (change === "entry") f.entries.set("s", { ...f.entry });
    else if (change === "session") f.entry.session = { ...f.entry.session };
    else if (change === "selection") f.entry.modelSelection = { requests: new Map() };
    else if (change === "exit") f.state.current = false;
    else f.abort.abort(reason);
    if (!release) throw new Error("Original target gate missing");
    release({ target: { contextWindow: 32768 } });
    if (change === "abort") await expect(original).rejects.toBe(reason);
    else await expect(original).rejects.toThrow("原会话或模型选择已变化，请刷新上下文。");
    expect(f.entry.session.lastUsage).toBeUndefined();
    expect(f.bind).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    accepted(original);
  }
});

it("preserves the exact target rejection instead of falling back to the synchronous 128K estimate", async () => {
  const f = fixture(),
    reason = new Error("Original target unavailable"),
    before = JSON.stringify(f.entry);
  const target = own(Promise.reject(reason));
  f.readTarget.mockReturnValue(target);
  const original = own(f.compaction.readContextBreakdown("s"));
  await expect(original).rejects.toBe(reason);
  expect(f.compaction.contextBreakdown("s")?.contextWindow).toBe(128000);
  expect(f.readTarget).toHaveBeenCalledOnce();
  expect(f.bind).not.toHaveBeenCalled();
  expect(JSON.stringify(f.entry)).toBe(before);
  accepted(target);
  accepted(original);
});
