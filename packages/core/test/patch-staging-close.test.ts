import type { ModelClient } from "../src/model/client.js";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type * as FileIO from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";

import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";
import { escapedPathJson } from "../src/ant/tool-path-encoding.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const ram = vi.hoisted(() => ({
  root: "",
  closeFailure: new Error("simulated patch staging close failure"),
  stages: [] as {
    path: string;
    attempts: number;
    physicallyClosed: boolean;
    closeOriginal: () => Promise<void>;
  }[],
  links: 0,
  unlinks: 0,
  denied: vi.fn((): never => {
    throw new Error("Unexpected external or model access in patch close fixture");
  }),
}));

// Exercise only the legacy path whose filesystem calls this fixture controls.
vi.mock("../src/ant/windows-exclusive-publication.js", async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPublication>()),
  createWindowsExclusivePublication: () => undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FileIO>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const path = args[0];
      const staging =
        typeof path === "string" && path.endsWith(".patch-staging") && args[1] === "wx";
      if (staging && typeof path === "string") {
        const local = relative(ram.root, path);
        if (local === "" || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local))
          throw new Error("Patch staging escaped its dedicated fixture");
      }
      const handle = await actual.open(...args);
      if (staging && typeof path === "string") {
        const record = {
          path,
          attempts: 0,
          physicallyClosed: false,
          closeOriginal: handle.close.bind(handle),
        };
        ram.stages.push(record);
        handle.close = async () => {
          record.attempts += 1;
          if (record.attempts !== 1) throw new Error("Original staging close was called twice");
          await record.closeOriginal();
          record.physicallyClosed = true;
          throw ram.closeFailure; // Only the observation fails; the dedicated real FD is already closed.
        };
      }
      return handle;
    },
    link: async () => {
      ram.links += 1;
      throw new Error("Patch fixture forbids publishing a target");
    },
    unlink: async () => {
      ram.unlinks += 1;
      throw new Error("Patch fixture forbids removing any source");
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: ram.denied,
  spawnSync: ram.denied,
  exec: ram.denied,
  execSync: ram.denied,
  execFile: ram.denied,
  execFileSync: ram.denied,
  fork: ram.denied,
}));

const fileOwners = new FileExecutionFixtures();
const stores: TaskStore[] = [];
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
// The original logically unconfirmed owner remains strongly held until the test process exits.
const retainedReaders: { reader: ToolReadOwner; scope: object }[] = [];
const retainedStages: { closeOriginal: () => Promise<void> }[] = [];
let root = "";

beforeEach(() => {
  if (stores.length || runs.size || readers.size || fileOwners.size || ram.stages.length)
    throw new Error("A previous patch fixture did not finish its own cleanup");
  const base = resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir());
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Patch close fixtures must be placed on D: on this Windows host");
  root = mkdtempSync(join(base, "codant-ddd25-patch-close-"));
  ram.root = root;
  ram.closeFailure = new Error("simulated patch staging close failure");
  ram.links = 0;
  ram.unlinks = 0;
  ram.denied.mockClear();
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubGlobal("fetch", ram.denied);
});

afterEach(async () => {
  const failures: unknown[] = [];
  await Promise.allSettled(runs);
  for (const stage of ram.stages) {
    if (!stage.physicallyClosed && stage.attempts === 0) {
      // An early test/product failure must not leak a real handle that was never asked to close.
      try {
        stage.attempts += 1;
        await stage.closeOriginal();
        stage.physicallyClosed = true;
        failures.push(new Error("Product did not close its staging handle"));
      } catch (error) {
        failures.push(error);
      }
    }
    if (!stage.physicallyClosed) {
      retainedStages.push(stage);
      failures.push(new Error("Physical staging close is unconfirmed"));
    }
  }
  for (const [reader, scope] of readers) {
    if (reader.hasActiveWork) {
      retainedReaders.push({ reader, scope });
      try {
        const errors = await reader.drain();
        if (errors.length !== 1 || !reader.hasActiveWork)
          failures.push(new Error("Original unknown read owner was falsely drained"));
      } catch (error) {
        failures.push(error);
      }
    } else {
      try {
        reader.assertSettled(scope);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  for (const stage of ram.stages)
    if (stage.physicallyClosed && stage.attempts !== 1)
      failures.push(new Error("An original staging handle was asked to close more than once"));
  try {
    fileOwners.close();
  } catch (error) {
    failures.push(error);
  }
  for (const store of stores) {
    try {
      store.close();
      expect(store.isOpen).toBe(false);
    } catch (error) {
      failures.push(error);
    }
  }
  if (ram.links || ram.unlinks)
    failures.push(new Error("A forbidden patch publication/removal was attempted"));
  if (ram.denied.mock.calls.length) failures.push(new Error("Unexpected external or model access"));
  stores.length = 0;
  runs.clear();
  readers.clear();
  ram.stages.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (failures.length) throw new AggregateError(failures, "Patch close fixture cleanup failed");
}); // Dedicated fixture files remain on D:; no filesystem cleanup is executed.

function fixture() {
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "dedicated patch close fixture" });
  const lease = bus.claim(task.id, "writer");
  const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => "auto");
  const readFileState = new ReadFileState();
  const readResources = new ToolReadOwner(),
    scope = {};
  const backupDir = join(root, "backup");
  const changed = new Map<string, { backupPath?: string }>();
  readers.set(readResources, scope);
  const tools = new WorkerToolExecution({
    modelClient: new Proxy({} as ModelClient, { get: ram.denied }),
    readResources,
    readScope: scope,
    bus,
    id: "writer",
    ...original,
    workspaceRoot: root,
    readFileState,
    approvalHandler: undefined,
    bashPolicy: async () => {
      throw new Error("Commands forbidden");
    },
    sandbox: () => {
      throw new Error("Sandbox forbidden");
    },
    sessionApproved: new Set(),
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
    writeContext: { workspaceRoot: root, readFileState, backupDir, changed },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const execute = (name: string, args: object) =>
    tools.execute(name, JSON.stringify(args), task.id, lease.generation, "auto");
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing original fixture task");
    return row.value.execution;
  };
  return { execute, execution, backupDir, changed, readResources, scope };
}

it.each(["add", "move"] as const)(
  "%s: a staging close failure retains its owner without publishing a target",
  async (kind) => {
    const f = fixture();
    const source = join(root, "old.txt"),
      target = join(root, "new.txt");
    const original = "alpha\nTAIL\n";
    if (kind === "move") {
      writeFileSync(source, original);
      await f.execute("read_file", { path: "old.txt" });
    }
    const patch =
      kind === "add"
        ? "*** Begin Patch\n*** Add File: new.txt\n+first\n*** End Patch"
        : "*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n@@\n-alpha\n+beta\n*** End Patch";
    const outcome: unknown = await f.execute("apply_patch", { patch }).then(
      () => {
        throw new Error("Expected original staging close failure");
      },
      (error: unknown) => error,
    );
    if (!(outcome instanceof ToolReadFailure))
      throw new Error("Original read owner was not retained");
    const [stage] = ram.stages;
    if (stage === undefined || ram.stages.length !== 1)
      throw new Error("Missing original stage handle");
    expect(stage.physicallyClosed).toBe(true);
    expect(stage.attempts).toBe(1);
    expect(readFileSync(stage.path, "utf8")).toBe(kind === "add" ? "first\n" : "beta\nTAIL\n");
    expect(outcome.output).toContain(escapedPathJson(stage.path));
    expect(outcome.output).toContain("未确认");
    expect(outcome.output).toContain("原暂存名（位置未知）");
    expect(outcome.cause).toMatchObject({ cause: ram.closeFailure });
    expect(existsSync(target)).toBe(false);
    expect(ram.links).toBe(0);
    expect(ram.unlinks).toBe(0);
    expect(f.changed.size).toBe(0);
    expect(f.execution()?.receipt?.outcome).toBe("failed");
    expect(f.readResources.hasActiveWork).toBe(true);
    expect(() => f.readResources.assertSettled(f.scope)).toThrow(ToolReadFailure);
    if (outcome.confirmClose === undefined) throw new Error("Missing original close owner");
    await expect(outcome.confirmClose()).rejects.toBe(ram.closeFailure);
    expect(stage.attempts).toBe(1);
    if (kind === "move") {
      expect(readFileSync(source, "utf8")).toBe(original);
      const backups = readdirSync(f.backupDir).map((name) => join(f.backupDir, name));
      expect(backups).toHaveLength(1);
      const backup = backups[0];
      if (backup === undefined) throw new Error("Missing original source backup");
      expect(readFileSync(backup, "utf8")).toBe(original);
      expect(outcome.output).toContain(escapedPathJson(backup));
    }
  },
);
