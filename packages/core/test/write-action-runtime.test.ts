import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { TaskStore } from "../src/bus/task-store.js";
import { ReadFileState } from "../src/ant/scout.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { buildChangeDiff } from "../src/ant/review-diff.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return {
    ...original,
    mkdir: vi.fn(original.mkdir),
    rename: vi.fn(original.rename),
    stat: vi.fn(original.stat),
  };
});
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof syncFs>();
  return { ...original, realpathSync: vi.fn(original.realpathSync) };
});
const nativeFs = await vi.importActual<typeof fs>("node:fs/promises");
const nativeSync = await vi.importActual<typeof syncFs>("node:fs");
const fileOwners = new FileExecutionFixtures();
const stores: TaskStore[] = [];
const gates = new Set<() => void>();
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external or model access in read-owner fixture");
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
  if (stores.length || gates.size || runs.size || readers.size || fileOwners.size)
    throw new Error("Original read-owner fixture retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-read-owner-data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
  vi.mocked(fs.mkdir).mockReset().mockImplementation(nativeFs.mkdir);
  vi.mocked(fs.rename).mockReset().mockImplementation(nativeFs.rename);
  vi.mocked(fs.stat).mockReset().mockImplementation(nativeFs.stat);
  vi.mocked(syncFs.realpathSync).mockReset().mockImplementation(nativeSync.realpathSync);
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const release of gates) release();
  await Promise.allSettled(runs);
  for (const [reader, scope] of readers) {
    try {
      const errors = await reader.drain();
      if (errors.length) throw new AggregateError(errors, "Original read close failed");
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) fileOwners.close();
  if (failures.length === 0)
    for (const store of stores) {
      try {
        store.close();
        expect(store.isOpen).toBe(false);
      } catch (error) {
        failures.push(error);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original read-owner fixture retained");
    throw blockedCleanup;
  }
  stores.length = 0;
  gates.clear();
  runs.clear();
  readers.clear();

  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated fixture files and original action facts are retained.

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codant-file-action-"));
  const store = new TaskStore(join(root, "state.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe fixture write" });
  const lease = bus.claim(task.id, "writer");
  let currentMode: "auto" | "confirm" = "auto";
  const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => currentMode);
  const readFileState = new ReadFileState();
  const changed = new Map<string, { backupPath?: string }>();
  const approvalHandler = vi.fn(async () => "approved" as const);
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const tools = new WorkerToolExecution({
    modelClient,
    readResources,
    readScope,
    bus,
    id: "writer",
    ...original,
    workspaceRoot: root,
    readFileState,
    bashPolicy: async () => {
      throw new Error("No commands in this fixture");
    },
    sandbox: () => {
      throw new Error("No sandbox execution in this fixture");
    },
    sessionApproved: new Set(),
    approvalHandler,
    signal: undefined,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "writer",
      undefined,
      undefined,
      undefined,
      original.getExecution,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup"), changed },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const write = (content = "fixture", mode: "auto" | "confirm" = "auto") => {
    currentMode = mode;
    return tools.execute(
      "write_file",
      JSON.stringify({ path: "result.txt", content }),
      task.id,
      lease.generation,
      mode,
    );
  };
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing task fixture");
    return row.value.execution;
  };
  return { root, bus, task, write, tools, changed, approvalHandler, store, execution };
}

it("persists an action before real IO and a result after writing, without storing file content", async () => {
  const f = fixture();
  const mkdir = nativeFs.mkdir;
  const spy = vi
    .spyOn(fs, "mkdir")
    .mockImplementation(async (...args: Parameters<typeof mkdir>) => {
      expect(f.store.getProjection("task", f.task.id)).toHaveProperty(
        "value.execution.activeAction.kind",
        "file",
      );
      return mkdir(...args);
    });
  expect(await f.write("first safe content")).toContain("已写入");
  expect(spy).toHaveBeenCalled();
  const first = f.execution()?.receipt;
  expect(first?.outcome).toBe("succeeded");
  expect(first?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(await f.write("second safe content")).toContain("已写入");
  const next = f.execution();
  expect(next?.activeAction).toBeUndefined();
  expect(next?.receipt?.actionId).not.toBe(first?.actionId);
  expect(next?.receipt?.fingerprint).not.toBe(first?.fingerprint);
  expect(JSON.stringify(next)).not.toContain("safe content");
  expect(readFileSync(join(f.root, "result.txt"), "utf8")).toBe("second safe content");
  expect(f.changed.get(join(f.root, "result.txt"))).toEqual({});
  expect(await buildChangeDiff(f.changed, f.root)).toBe(
    "--- result.txt (created) ---\n+ second safe content",
  );
  const [backup] = await nativeFs.readdir(join(f.root, "backup"));
  if (backup === undefined) throw new Error("Missing retained backup for fixture overwrite");
  expect(readFileSync(join(f.root, "backup", backup), "utf8")).toBe("first safe content");
});

it("retains the issued rename until it really settles even if cancellation arrives", async () => {
  const f = fixture(),
    rename = nativeFs.rename;
  let resume!: () => void, entered!: () => void;
  const gate = new Promise<void>((done) => {
    resume = done;
  });
  gates.add(resume);
  const issued = new Promise<void>((done) => {
    entered = done;
  });
  vi.spyOn(fs, "rename").mockImplementation(async (...args) => {
    entered();
    await gate;
    return rename(...args);
  });
  const writing = f.write();
  await Promise.race([
    issued,
    writing.then((value) => {
      throw new Error("Original write settled before its rename entered", { cause: value });
    }),
  ]);
  try {
    expect(f.execution()?.activeAction).toBeDefined();
    f.bus.cancel(f.task.id, "fixture cancellation while IO is in flight");
  } finally {
    resume();
    await writing;
  }
  expect(f.execution()).toMatchObject({ receipt: { outcome: "succeeded" } });
  expect(f.execution()?.activeAction).toBeUndefined();
});

it("records a settled failure and starts no later file mutation after cancellation", async () => {
  const f = fixture(),
    mkdir = nativeFs.mkdir;
  vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    f.bus.cancel(f.task.id, "fixture cancellation after directory preparation");
    return result;
  });
  await expect(f.write()).resolves.toContain("未完成");
  expect(existsSync(join(f.root, "result.txt"))).toBe(false);
  expect(f.execution()).toMatchObject({ receipt: { outcome: "failed" } });
  expect(f.execution()?.activeAction).toBeUndefined();
});

it("reports committed content when only post-write verification fails", async () => {
  const f = fixture();
  vi.mocked(fs.rename).mockImplementationOnce(async (...args) => {
    await nativeFs.rename(...args);
    vi.mocked(fs.stat).mockRejectedValueOnce(new Error("fixture stat failure"));
  });
  await expect(f.write()).resolves.toContain("已写入，但后续验证未完成");
  expect(readFileSync(join(f.root, "result.txt"), "utf8")).toBe("fixture");
  expect(f.execution()?.receipt).toMatchObject({
    outcome: "failed",
    message: "File committed; post-write verification failed",
  });
});

it("does not dispatch when action persistence fails and preserves the typed cause", async () => {
  const f = fixture(),
    failure = new BusStorageError(new Error("fixture commit failure"));
  vi.spyOn(f.bus, "beginAction").mockImplementation(() => {
    throw failure;
  });
  await expect(f.write()).rejects.toBe(failure);
  expect(existsSync(join(f.root, "result.txt"))).toBe(false);
});

it("refuses an approval handler result without its matching durable decision", async () => {
  const f = fixture();
  await expect(f.write("fixture", "confirm")).rejects.toThrow("no matching approval");
  expect(f.approvalHandler).toHaveBeenCalledOnce();
  expect(existsSync(join(f.root, "result.txt"))).toBe(false);
});

it("rejects lexical escape without filesystem mutation or action creation", async () => {
  const f = fixture(),
    mkdir = vi.mocked(fs.mkdir);
  const result = await f.tools.execute(
    "write_file",
    JSON.stringify({ path: "../outside.txt", content: "fixture" }),
    f.task.id,
    1,
    "auto",
  );
  expect(result).toContain("越出工作区");
  expect(mkdir).not.toHaveBeenCalled();
  expect(f.execution()).toBeUndefined();
});

it("detects a changed physical target at the next mutation checkpoint", async () => {
  const f = fixture(),
    mkdir = nativeFs.mkdir;
  let drifted = false;
  vi.mocked(fs.mkdir).mockImplementation(async (...args: Parameters<typeof mkdir>) => {
    const result = await mkdir(...args);
    drifted = true;
    return result;
  });
  vi.mocked(syncFs.realpathSync).mockImplementation((path) => {
    if (drifted && String(path) === join(f.root, "result.txt"))
      return join(f.root, "different.txt");
    return nativeSync.realpathSync(path);
  });
  await expect(f.write()).resolves.toContain("文件路径在执行期间发生变化");
  expect(existsSync(join(f.root, "result.txt"))).toBe(false);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});
