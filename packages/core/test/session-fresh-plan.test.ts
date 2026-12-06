import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { SessionManager } from "../src/ant/session.js";
import { SessionHistoryAccess } from "../src/ant/session-history-access.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import type { SessionEntry } from "../src/ant/session-types.js";
import { SessionOperations } from "../src/ant/session-operations.js";
import { ModelViewFiles } from "../src/ant/model-view.js";
import { HistorySource } from "../src/ant/history-source.js";
import { readPlanHistory } from "../src/ant/plan-history.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { preparePlanConfirmation } from "../src/context/plan-confirmation.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { HookEngine } from "../src/hooks.js";
import type { ModelClient } from "../src/model/client.js";
import type { BoundModel } from "../src/model/types.js";
import type * as SessionContext from "../src/ant/context.js";

const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External work forbidden");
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
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof SessionContext>()),
  discoverProjectDoc: vi.fn(async () => ({
    content: "RAM project instructions",
    files: [],
    truncated: false,
  })),
}));

const managers = new Set<SessionManager>();
const retire = new Set<() => Promise<void>>();
const pending = new Set<Promise<unknown>>(),
  releases = new Set<() => void>();
const restore: (() => void)[] = [];
const readFaults = new Map<string, () => Promise<FileHandle>>();
const originalViewOpen = ModelViewFiles.prototype.open;
let root: string, blocked: AggregateError | undefined;
const missing = (path?: string) =>
  Object.assign(new Error("RAM original read missing"), {
    code: "ENOENT",
    ...(path === undefined ? {} : { path }),
  });
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  releases.add(release);
  return { promise, release };
}
function own<T>(promise: Promise<T>): Promise<T> {
  pending.add(promise);
  void promise.then(
    () => pending.delete(promise),
    () => pending.delete(promise),
  );
  return promise;
}
function ownedViews(): ModelViewFiles {
  const files = new ModelViewFiles();
  retire.add(async () => {
    const failures = await files.drain();
    if (failures.length) throw new AggregateError(failures, "Original read files retained");
  });
  return files;
}

beforeEach(async () => {
  if (blocked !== undefined) throw blocked;
  root = await mkdtemp(join(tmpdir(), "codant-session-fresh-plan-"));
  await mkdir(join(root, "sessions"));
  await mkdir(join(root, "workspace"));
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubGlobal("fetch", io.denied);
  io.denied.mockClear();
  vi.spyOn(ModelViewFiles.prototype, "open").mockImplementation(function (
    this: ModelViewFiles,
    ...args
  ) {
    const [path, mode] = args;
    const fault = mode === "r" ? readFaults.get(resolve(path)) : undefined;
    return fault === undefined ? originalViewOpen.call(this, ...args) : fault();
  });
});
afterEach(async () => {
  const failures: unknown[] = [],
    running = [...pending];
  const collect = async (operation: () => unknown): Promise<void> => {
    try {
      await operation();
    } catch (cause) {
      failures.push(cause);
    }
  };
  for (const manager of managers) await collect(() => manager.stop());
  for (const release of releases) release();
  for (const reset of restore.splice(0).reverse()) await collect(reset);
  readFaults.clear();
  for (const result of await Promise.allSettled(running))
    if (result.status === "rejected") failures.push(result.reason);
  for (const close of [...retire].reverse()) {
    await collect(async () => {
      await close();
      retire.delete(close);
    });
  }
  releases.clear();
  if (failures.length) {
    blocked = new AggregateError(failures, "Original fixture owners retained");
    throw blocked;
  }
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Keep this test's D fixture and any audit bytes. No unlink/rm or manually cleared owner timers.
});

function setup() {
  const bound = {
    alias: "ram",
    provider: "ram",
    wire: "openai-chat-completions",
    baseUrl: "https://fixture.invalid",
    model: "ram",
    apiKey: "ram",
    contextWindow: 128_000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  } as BoundModel;
  const model = {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    scopeBound: (value: BoundModel) => value,
    resolveWebSearch: async () => ({ mode: "none", reason: "RAM" }),
    bind: io.denied,
    adapterFor: io.denied,
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
  const bus = new PheromoneBus(new FakeClock());
  const manager = new SessionManager({
    bus,
    modelClient: model,
    hooks: new HookEngine(undefined),
    beforeHeadlessComplete: io.denied,
  });
  managers.add(manager);
  retire.add(async () => {
    await manager.drain();
    if (manager.hasActiveWork || manager.activeTurns !== 0)
      throw new Error("Session owner retained");
    managers.delete(manager);
  });
  return { manager, bound, workspace: join(root, "workspace") };
}

it("new interactive Manager plan queries establish an empty source without appending history", async () => {
  const { manager, workspace } = setup();
  const session = await own(manager.start(workspace));
  const path = join(root, "sessions", session.id + ".jsonl");
  expect(await own(manager.readPlan(session.id, undefined))).toEqual({
    bytes: 0,
    sessionAttached: false,
  });
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("original restore/exec, missing-source and first-turn races cannot acquire fresh-empty provenance", async () => {
  const { manager, bound, workspace } = setup(),
    directory = join(root, "sessions");
  const oldId = "saved-original",
    oldPath = join(directory, oldId + ".jsonl");
  const original = JSON.stringify({ ts: 1, role: "user", content: "old audit" }) + "\n";
  await writeFile(oldPath, original, { flag: "wx" });
  const restored = await own(manager.resume(oldId, workspace));
  const execDir = join(root, "exec");
  await mkdir(execDir);
  const exec = await own(
    manager.startHeadless(workspace, {
      boundModel: bound,
      mode: "confirm",
      ephemeral: false,
      historyDirectory: execDir,
      executionOrigin: "exec",
    }),
  );
  // get's public type is narrow; these are the same actual registered entries, not fixture entries.
  expect((manager.get(restored.id) as SessionEntry).createdAsNewChat).toBeUndefined();
  expect((manager.get(exec.id) as SessionEntry).createdAsNewChat).toBeUndefined();
  for (const [id, historyDirectory] of [
    [restored.id, directory],
    [exec.id, execDir],
  ] as const) {
    const path = resolve(historyDirectory, id + ".jsonl");
    readFaults.set(path, async () => {
      throw missing(path);
    });
    expect((await own(manager.readPlan(id, undefined))).unavailable).toBeTypeOf("string");
    readFaults.delete(path);
  }
  expect(await readFile(oldPath, "utf8")).toBe(original);

  const fresh = await own(manager.start(workspace)),
    entry = manager.get(fresh.id) as SessionEntry | undefined;
  if (entry?.historyWriter === undefined) throw new Error("Original entry/writer missing");
  const path = resolve(directory, fresh.id + ".jsonl"),
    writer = entry.historyWriter;
  const files = ownedViews();
  const queue = new SessionOperations(new AbortController().signal, io.denied);
  retire.add(() => queue.drain());
  // Only the source registry is RAM; entry, writer and read owner are original objects.
  const entries = new Map([[fresh.id, entry]]);
  const access = new SessionHistoryAccess(queue, new AbortController().signal, {
    views: files,
    entries,
    exits: new Map(),
  });
  for (const failedPath of [
    undefined,
    join(root, "sessions", ".segments", fresh.id, "index.jsonl"),
  ]) {
    readFaults.set(path, async () => {
      throw missing(failedPath);
    });
    const result = await own(access.readPlan(fresh.id, undefined));
    expect(result.unavailable).toBeTypeOf("string");
    expect(result.originalMissing).toBeUndefined();
  }
  readFaults.set(path, async () => {
    entries.set(fresh.id, { ...entry });
    throw missing(path);
  });
  try {
    await expect(own(access.readPlan(fresh.id, undefined))).rejects.toThrow("owner changed");
  } finally {
    entries.set(fresh.id, entry);
  }
  const replacement = new SessionHistoryWriter(writer.dir, writer.sessionId);
  readFaults.set(path, async () => {
    entry.historyWriter = replacement;
    throw missing(path);
  });
  try {
    expect((await own(access.readPlan(fresh.id, undefined))).unavailable).toBeTypeOf("string");
  } finally {
    entry.historyWriter = writer;
    await replacement.drain();
  }

  const readEntered = gate(),
    readRelease = gate(),
    workerEntered = gate(),
    workerRelease = gate();
  readFaults.set(path, async () => {
    readFaults.delete(path);
    readEntered.release();
    await readRelease.promise;
    throw missing(path);
  });
  const query = own(manager.readPlan(fresh.id, undefined));
  await readEntered.promise;
  vi.spyOn(WorkerAnt.prototype, "runMessage").mockImplementation(async (input) => {
    input.history.push({ role: "user", content: input.content ?? input.text });
    if (input.persistMailbox === undefined) throw new Error("Original persist callback absent");
    await input.persistMailbox();
    workerEntered.release();
    await workerRelease.promise;
    return { reply: "RAM answer" };
  });
  const sending = own(manager.send(fresh.id, "in-memory first turn"));
  await workerEntered.promise;
  expect(entry.rootTaskIds.size).toBe(1);
  expect(entry.turnController).toBeInstanceOf(AbortController);
  const [taskId] = entry.rootTaskIds;
  const generation = fresh.generation;
  if (taskId === undefined || generation === undefined)
    throw new Error("Original live turn identity absent");
  readRelease.release();
  expect((await query).unavailable).toBeTypeOf("string");
  workerRelease.release();
  await sending;
  readFaults.set(path, async () => {
    throw missing(path);
  });
  expect((await own(manager.readPlan(fresh.id, undefined))).unavailable).toBeTypeOf("string");
  // Prepared, never host-confirmed: absence cannot fabricate the matching raw tool record.
  const confirmation = preparePlanConfirmation(
    { kind: "session", id: fresh.id },
    {
      schemaVersion: 1,
      revision: 1,
      taskId,
      rootTaskId: taskId,
      attempt: 0,
      agentId: entry.scout.id,
      generation,
      sourceRecord: { recordId: randomUUID(), toolCallId: "prepared-only" },
      plan: [{ step: "prepared only", status: "pending" }],
    },
    { turnId: taskId, seq: 1, at: 1 },
  );
  await expect(own(manager.readPlan(fresh.id, confirmation))).rejects.toMatchObject({
    cause: { code: "ENOENT", path },
  });
  readFaults.delete(path);

  const closeOwner = { kind: "session" as const, id: "close-original" };
  const closePath = join(directory, closeOwner.id + ".jsonl");
  await writeFile(closePath, "", { flag: "wx" });
  const closeFiles = ownedViews();
  const closeFailure = new Error("RAM close unconfirmed");
  readFaults.set(resolve(closePath), async () => {
    readFaults.delete(resolve(closePath));
    const file = await originalViewOpen.call(closeFiles, closePath, "r", closeOwner.id);
    const failure = vi.spyOn(file, "close").mockRejectedValue(closeFailure);
    restore.push(() => failure.mockRestore());
    return file;
  });
  let error: unknown;
  try {
    await readPlanHistory(directory, closeOwner, undefined, closeFiles);
  } catch (cause) {
    error = cause;
    const retained = (cause as Error).cause as { historySource?: HistorySource };
    const source = retained.historySource;
    if (source !== undefined) retire.add(() => source.close());
  }
  expect(error).toMatchObject({ cause: { historySource: expect.any(HistorySource) } });
  expect(closeFiles.hasUnconfirmedClose).toBe(true);
});
