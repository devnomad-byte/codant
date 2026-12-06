import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionManager } from "../src/ant/session.js";
import { AntRegistry } from "../src/ant/registry.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import type { ProjectDoc } from "../src/ant/context.js";
import type * as History from "../src/ant/history-manager.js";
import type * as Compact from "../src/ant/compact-session.js";
import type * as SessionHistory from "../src/ant/session-history.js";
import type * as HistoryCatalog from "../src/ant/history-catalog.js";

const mocks = vi.hoisted(() => ({
  doc: vi.fn(),
  run: vi.fn(),
  append: vi.fn(),
  hook: vi.fn(),
  list: vi.fn(),
  compact: vi.fn(),
  snapshot: vi.fn(),
  runCompact: vi.fn(),
  saved: vi.fn(),
  sweep: vi.fn(),
  load: vi.fn(),
  workerSignal: undefined as AbortSignal | undefined,
  workerFatal: undefined as ((error: Error) => void) | undefined,
}));
vi.mock("../src/ant/context.js", () => ({ discoverProjectDoc: mocks.doc }));
vi.mock("../src/ant/worker.js", () => ({
  WorkerAnt: class {
    id = "session-worker";
    readFileState = new Map();
    runMessage = mocks.run;
    constructor(deps: { signal?: AbortSignal; onFatal?: (error: Error) => void }) {
      mocks.workerSignal = deps.signal;
      mocks.workerFatal = deps.onFatal;
    }
  },
}));
vi.mock("../src/ant/history-manager.js", async (original) => ({
  ...(await original<typeof History>()),
  appendMessage: mocks.append,
  loadFromFile: mocks.load,
}));
vi.mock("../src/hooks.js", () => ({ hookEngine: () => ({ emit: mocks.hook }) }));
vi.mock("../src/ant/compact-enhanced.js", () => ({ executeCompact: mocks.compact }));
vi.mock("../src/ant/compact-session.js", async (original) => ({
  ...(await original<typeof Compact>()),
  snapshotSession: mocks.snapshot,
  runCompact: mocks.runCompact,
}));
vi.mock("node:fs/promises", () => ({
  readdir: mocks.list,
  lstat: async () => ({ mtimeMs: 1, size: 0, isFile: () => true }),
  realpath: async (path: string) => path,
  stat: async () => ({ isDirectory: () => true }),
}));
vi.mock("../src/ant/session-history.js", async (original) => ({
  ...(await original<typeof SessionHistory>()),
  listSavedSessions: mocks.saved,
  sweepExpiredSessions: mocks.sweep,
}));
vi.mock("../src/ant/history-catalog.js", async (original) => {
  const selected = async (id?: string) => {
    const names = (await mocks.list()) as string[];
    const name = id === undefined ? names[0] : names.find((item) => item === `${id}.jsonl`);
    return name === undefined
      ? undefined
      : { id: name.slice(0, -6), size: 0, mtimeMs: 1, dev: 1n, ino: 1n };
  };
  return {
    ...(await original<typeof HistoryCatalog>()),
    findSavedSessionFile: async (_dir: string, id: string) => selected(id),
    latestSavedSessionFile: async () => selected(),
  };
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const doc: ProjectDoc = { content: "", files: [], truncated: false };
function setup(onFatal?: (error: Error) => void): {
  manager: SessionManager;
  bus: PheromoneBus;
  registry: AntRegistry;
} {
  const bus = new PheromoneBus(new FakeClock());
  const registry = new AntRegistry();
  return {
    bus,
    registry,
    manager: new SessionManager({
      bus,
      registry,
      modelClient: {} as ModelClient,
      ...(onFatal ? { onFatal } : {}),
    }),
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.workerSignal = undefined;
  mocks.workerFatal = undefined;
  mocks.doc.mockResolvedValue(doc);
  mocks.append.mockResolvedValue(undefined);
  mocks.run.mockResolvedValue({ reply: "done" });
  mocks.list.mockResolvedValue([]);
  mocks.snapshot.mockResolvedValue(undefined);
  mocks.saved.mockResolvedValue([]);
  mocks.sweep.mockResolvedValue(0);
  mocks.load.mockResolvedValue([
    {
      id: "saved-message",
      createdAt: 0,
      source: "user",
      message: { role: "user", content: "history" },
    },
  ]);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SessionManager stop boundary", () => {
  it("does not let a rejected preparation skip a physically pending peer", async () => {
    const gate = deferred<unknown>();
    mocks.saved.mockRejectedValueOnce(new Error("saved list failed"));
    mocks.sweep.mockReturnValueOnce(gate.promise);
    const { manager } = setup();
    const outcomes = Promise.allSettled([manager.listSaved(), manager.sweepExpired()]);
    let settled = false;
    const draining = manager.drain().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    gate.resolve(0);
    await draining;
    expect((await outcomes)[0]?.status).toBe("rejected");
    expect(manager.activeTurns).toBe(0);
  });

  it.each(["saved", "sweep"])(
    "drains the real pending %s preparation after closing admission",
    async (kind) => {
      const gate = deferred<unknown>();
      const { manager, registry } = setup();
      if (kind === "start") mocks.doc.mockReturnValueOnce(gate.promise);
      if (kind === "resume") mocks.list.mockReturnValueOnce(gate.promise);
      if (kind === "saved") mocks.saved.mockReturnValueOnce(gate.promise);
      if (kind === "sweep") mocks.sweep.mockReturnValueOnce(gate.promise);
      const operation =
        kind === "start"
          ? manager.start("unused")
          : kind === "resume"
            ? manager.resume(undefined, process.cwd())
            : kind === "saved"
              ? manager.listSaved()
              : manager.sweepExpired();
      const outcome = operation.catch((error: unknown) => error);
      if (kind === "start") expect(registry.list()).toHaveLength(1);
      expect(manager.activeTurns).toBeGreaterThan(0);
      let settled = false;
      const drained = manager.drain();
      expect(manager.drain()).toBe(drained);
      const waiting = drained.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(registry.list()).toEqual([]);
      await expect(manager.listSaved()).rejects.toThrow("stopped");
      await expect(manager.sweepExpired()).rejects.toThrow("stopped");
      gate.resolve(kind === "start" ? doc : kind === "sweep" ? 0 : []);
      await outcome;
      await waiting;
      expect(manager.activeTurns).toBe(0);
    },
  );

  it("rejects new start/resume/send before bus, disk or worker work", async () => {
    const { manager, bus } = setup();
    const submit = vi.spyOn(bus, "submit");
    manager.stop();
    manager.stop();
    await expect(manager.start("unused")).rejects.toThrow("stopped");
    await expect(manager.resume(undefined, process.cwd())).rejects.toThrow("stopped");
    await expect(manager.send("missing", "late")).rejects.toThrow("stopped");
    expect(submit).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
