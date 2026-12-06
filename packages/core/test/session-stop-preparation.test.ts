/** Original five preparation failures, with actual document/history/Worker and close owners. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { AntRegistry } from "../src/ant/registry.js";
import type { AntHandle } from "../src/ant/registry.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import { recordOf } from "../src/ant/history-record.js";
import { HistorySource, readHistoryExact } from "../src/ant/history-source.js";
import * as Context from "../src/ant/context.js";
import * as Catalog from "../src/ant/history-catalog.js";
import * as GitInfo from "../src/ant/git-info.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient } from "../src/model/client.js";
import type { WireAdapter } from "../src/model/types.js";

const owners = new Set<{
  manager: SessionManager;
  registry: AntRegistry;
  assertNoModel: () => void;
}>();
const operations = new Set<Promise<unknown>>();
const writers = new Set<SessionHistoryWriter>();
const readers = new Set<() => Promise<void>>();
const gates = new Set<() => void>();
const intervals = new Set<NodeJS.Timeout>();
const subscriptions = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
const policy = "Acceptance fixture: ordinary text only; no tool or network work.";
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in preparation fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (
    owners.size ||
    operations.size ||
    writers.size ||
    readers.size ||
    gates.size ||
    intervals.size ||
    subscriptions.size
  )
    throw new Error("Original preparation owners retained");
  external.denied.mockClear();
  const set = globalThis.setInterval,
    clear = globalThis.clearInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation((callback, delay, ...args) => {
    if (args.length) throw new Error("Unexpected interval arguments in bounded fixture");
    const handle = set(callback, delay);
    intervals.add(handle);
    return handle;
  });
  vi.spyOn(globalThis, "clearInterval").mockImplementation((handle) => {
    clear(handle);
    if (typeof handle === "object" && handle !== null) intervals.delete(handle);
  });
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
  for (const release of gates) release();
  await Promise.allSettled([...operations]);
  for (const writer of writers) {
    try {
      await own(writer.drain());
      if (writer.hasUnconfirmedWork) throw new Error("Original seed writer unconfirmed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const { manager, registry } of owners) {
    try {
      await own(manager.drain());
      if (manager.hasActiveWork || manager.activeTurns || registry.list().length)
        throw new Error("Original preparation manager or registry unconfirmed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const close of readers) {
    try {
      await own(close());
      readers.delete(close);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (intervals.size) failures.push(new Error("Original interval was not cleared by its owner"));
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original preparation resources retained");
    throw blockedCleanup;
  }
  for (const unsubscribe of subscriptions) unsubscribe();
  try {
    expect(external.denied).not.toHaveBeenCalled();
    for (const owner of owners) owner.assertNoModel();
  } finally {
    owners.clear();
    operations.clear();
    writers.clear();
    readers.clear();
    gates.clear();
    subscriptions.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Preserve all new directories and original audit bytes. Unknown closes keep their original owner.
});
function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}
function setup() {
  const data = mkdtempSync(join(tmpdir(), "codant-preparation-data-"));
  const ws = mkdtempSync(join(tmpdir(), "codant-preparation-ws-"));
  mkdirSync(join(ws, ".git"));
  writeFileSync(join(ws, "AGENTS.md"), policy, { flag: "wx" });
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    complete: external.denied,
    stream: external.denied,
  };
  const bind = vi.fn(async () => ({
    alias: "m",
    provider: "fixture",
    wire: "openai-chat-completions",
    baseUrl: "http://fixture.invalid",
    model: "fixture",
    apiKey: "fixture",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  }));
  const adapterFor = vi.fn(() => adapter),
    resolveWebSearch = vi.fn(async () => ({ mode: "none", reason: "fixture" }) as const);
  const model = {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    bind,
    adapterFor,
    resolveWebSearch,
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
  owners.add({
    manager,
    registry,
    assertNoModel: () => {
      expect(bind).not.toHaveBeenCalled();
      expect(adapterFor).not.toHaveBeenCalled();
      expect(resolveWebSearch).not.toHaveBeenCalled();
    },
  });
  return { manager, registry, data, ws };
}
async function historyBytes(data: string, id: string): Promise<Buffer> {
  const reader = await own(
    HistorySource.open(join(data, "sessions", id + ".jsonl"), undefined, undefined, (close) =>
      readers.add(close),
    ),
  );
  const close = () => reader.close();
  readers.add(close);
  try {
    const size = Number((await own(reader.stat({ bigint: true }))).size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > 64 * 1024)
      throw new Error("Original history outside preparation fixture bound");
    return await own(readHistoryExact(reader, 0, size));
  } finally {
    await own(close());
    readers.delete(close);
  }
}

describe("SessionManager stop boundary", () => {
  it("tracks nested resume/start without waiting on its own preparation", async () => {
    const { manager, registry, data, ws } = setup();
    const writer = new SessionHistoryWriter(join(data, "sessions"), "saved", { segmented: true });
    writers.add(writer);
    const message = { role: "user" as const, content: "history" };
    const record = recordOf(message, "user", { id: randomUUID(), createdAt: Date.now() });
    await own(writer.append(JSON.stringify(record) + "\n"));
    await own(writer.drain());
    expect(writer.hasUnconfirmedWork).toBe(false);
    const before = await historyBytes(data, "saved");
    const session = await own(manager.resume("saved", ws));
    expect(session.id).toBe("saved");
    expect(session.history).toEqual([message]);
    expect(session.projectDoc).toEqual({
      content: policy,
      files: [join(ws, "AGENTS.md")],
      truncated: false,
    });
    expect(registry.list()).toHaveLength(1);
    expect(manager.activeTurns).toBe(0);
    expect((await historyBytes(data, "saved")).equals(before)).toBe(true);
    await own(manager.drain());
    expect(registry.list()).toEqual([]);
    expect(manager.hasActiveWork).toBe(false);
    const after = await historyBytes(data, "saved");
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
  });
  it.each(["start", "resume"])(
    "drains the real pending %s preparation after closing admission",
    async (kind) => {
      const { manager, registry, data, ws } = setup();
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.add(release);
      if (kind === "start") {
        const discover = Context.discoverProjectDoc;
        vi.spyOn(Context, "discoverProjectDoc").mockImplementation(async (...args) => {
          enter();
          await waiting;
          return discover(...args);
        });
      } else {
        const writer = new SessionHistoryWriter(join(data, "sessions"), "saved", {
          segmented: true,
        });
        writers.add(writer);
        const record = recordOf({ role: "user", content: "history" }, "user", {
          id: randomUUID(),
          createdAt: Date.now(),
        });
        await own(writer.append(JSON.stringify(record) + "\n"));
        await own(writer.drain());
        expect(writer.hasUnconfirmedWork).toBe(false);
        const latest = Catalog.latestSavedSessionFile;
        vi.spyOn(Catalog, "latestSavedSessionFile").mockImplementation(async (...args) => {
          const original = await latest(...args);
          if (original?.id !== "saved")
            throw new Error("Real catalog did not select original fixture history");
          enter();
          await waiting;
          return original;
        });
      }
      const registration = vi.spyOn(registry, "register");
      const operation = own(kind === "start" ? manager.start(ws) : manager.resume(undefined, ws));
      await own(
        Promise.race([
          entered,
          operation.then(() => {
            throw new Error("Original preparation returned before selected gate");
          }),
        ]),
      );
      expect(manager.activeTurns).toBeGreaterThan(0);
      expect(registry.list()).toEqual([]);
      let settled = false;
      const drained = own(manager.drain());
      expect(manager.drain()).toBe(drained);
      const observing = own(
        drained.then(() => {
          settled = true;
        }),
      );
      const rejected = own(manager.listSaved());
      await expect(rejected).rejects.toThrow("stopped");
      const reason: unknown = await rejected.catch((cause: unknown) => cause);
      await expect(own(manager.sweepExpired())).rejects.toBe(reason);
      expect(settled).toBe(false);
      expect(manager.activeTurns).toBeGreaterThan(0);
      release();
      await expect(operation).rejects.toBe(reason);
      await observing;
      expect(manager.activeTurns).toBe(0);
      expect(manager.hasActiveWork).toBe(false);
      expect(registration).not.toHaveBeenCalled();
      expect(registry.list()).toEqual([]);
      expect(manager.list()).toEqual([]);
      expect(intervals.size).toBe(0);
    },
  );
  it("owns pending document discovery and prevents a late worker or session after stop", async () => {
    const { manager, registry, ws } = setup();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.add(release);
    const discover = Context.discoverProjectDoc,
      completedDocs: Context.ProjectDoc[] = [];
    const discovery = vi
      .spyOn(Context, "discoverProjectDoc")
      .mockImplementation(async (...args) => {
        enter();
        await waiting;
        const result = await discover(...args);
        completedDocs.push(result);
        return result;
      });
    const registration = vi.spyOn(registry, "register");
    const start = own(manager.start(ws));
    await own(
      Promise.race([
        entered,
        start.then(() => {
          throw new Error("Original start returned before document gate");
        }),
      ]),
    );
    expect(registry.list()).toEqual([]);
    expect(manager.activeTurns).toBe(1);
    manager.stop();
    const refused = own(manager.start(ws));
    await expect(refused).rejects.toThrow("stopped");
    const reason: unknown = await refused.catch((cause: unknown) => cause);
    release();
    await expect(start).rejects.toBe(reason);
    expect(discovery).toHaveBeenCalledOnce();
    expect(completedDocs).toEqual([
      { content: policy, files: [join(ws, "AGENTS.md")], truncated: false },
    ]);
    expect(registration).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);
    expect(intervals.size).toBe(0);
    await own(manager.drain());
    expect(manager.hasActiveWork).toBe(false);
  });
  it("cleans a registry handle even when its registration callback stops the manager", async () => {
    const { manager, registry, ws } = setup();
    const registered: AntHandle[] = [],
      discovery = vi.spyOn(Context, "discoverProjectDoc");
    const unregister = vi.spyOn(registry, "unregister");
    const unsubscribe = registry.setOnChange((change) => {
      if (change.kind === "registered") {
        registered.push(change.ant);
        manager.stop();
      }
    });
    subscriptions.add(unsubscribe);
    const start = own(manager.start(ws));
    await expect(start).rejects.toThrow("stopped");
    expect(discovery).toHaveBeenCalledOnce();
    expect(registered).toHaveLength(1);
    const handle = registered[0];
    if (handle === undefined) throw new Error("Original registered handle missing");
    expect(registry.get(handle.id)).toBe(handle);
    expect(manager.hasActiveWork).toBe(true);
    expect(manager.list()).toEqual([]);
    expect(unregister).not.toHaveBeenCalled();
    await own(manager.drain());
    expect(unregister).toHaveBeenCalledExactlyOnceWith(handle.id, "shutdown");
    expect(registry.list()).toEqual([]);
    expect(manager.hasActiveWork).toBe(false);
    expect(intervals.size).toBe(0);
  });
});
