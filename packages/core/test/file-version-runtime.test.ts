import type { ModelClient } from "../src/model/client.js";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as FileIO from "node:fs/promises";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadOwner, readToolText } from "../src/ant/tool-read.js";
import { escapedPathJson } from "../src/ant/tool-path-encoding.js";
import * as fileVersions from "../src/ant/file-version.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const hooks = vi.hoisted(() => ({
  afterTemp: undefined as (() => void) | undefined,
  afterRename: undefined as (() => void) | undefined,
  renameError: undefined as Error | undefined,
  statFailure: undefined as { path: string; error: Error } | undefined,
  statFailures: 0,
  temps: 0,
  renames: 0,
  exclusiveOpens: 0,
  stagingPaths: [] as string[],
  partialBackupError: undefined as Error | undefined,
  partialBackupPath: undefined as string | undefined,
  partialBackupClosed: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FileIO>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      if (hooks.statFailure !== undefined && args[0] === hooks.statFailure.path) {
        const failure = hooks.statFailure.error;
        hooks.statFailure = undefined;
        hooks.statFailures += 1;
        throw failure;
      }
      return actual.stat(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args);
      if (typeof args[0] === "string" && args[0].endsWith(".tmp")) {
        hooks.temps += 1;
        hooks.stagingPaths.push(args[0]);
        hooks.afterTemp?.();
      }
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const path = args[0];
      if (typeof path === "string" && path.endsWith(".tmp") && args[1] === "wx") {
        hooks.exclusiveOpens += 1;
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (...writeArgs: Parameters<typeof handle.writeFile>) => {
          await write(...writeArgs);
          hooks.temps += 1;
          hooks.stagingPaths.push(path);
          hooks.afterTemp?.();
        };
      } else if (
        typeof path === "string" &&
        path.endsWith(".bak") &&
        args[1] === "wx" &&
        hooks.partialBackupError !== undefined
      ) {
        const write = handle.writeFile.bind(handle);
        const close = handle.close.bind(handle);
        const failure = hooks.partialBackupError;
        handle.writeFile = async () => {
          hooks.partialBackupPath = path;
          await write("alp");
          throw failure;
        };
        handle.close = async () => {
          await close();
          hooks.partialBackupClosed += 1;
        };
      }
      return handle;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      hooks.renames += 1;
      if (hooks.renameError !== undefined) throw hooks.renameError;
      await actual.rename(...args);
      hooks.afterRename?.();
    },
  };
}); // Delegate real IO; intervene only at the publication boundary in this fixture.

const fileOwners = new FileExecutionFixtures();
const stores: TaskStore[] = [];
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
  if (stores.length || runs.size || readers.size || fileOwners.size)
    throw new Error("Original read-owner fixture retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-read-owner-data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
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
  runs.clear();
  readers.clear();
  hooks.afterTemp = undefined;
  hooks.afterRename = undefined;
  hooks.renameError = undefined;
  hooks.statFailure = undefined;
  hooks.statFailures = 0;
  hooks.temps = 0;
  hooks.renames = 0;
  hooks.exclusiveOpens = 0;
  hooks.stagingPaths.length = 0;
  hooks.partialBackupError = undefined;
  hooks.partialBackupPath = undefined;
  hooks.partialBackupClosed = 0;
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated fixture files and original action facts are retained.

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codant-file-version-"));
  const file = join(root, "source.txt"),
    backupDir = join(root, "backup");
  writeFileSync(file, "alpha\nTAIL\n");
  utimesSync(file, 946684800, 946684800);
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe file version fixture" });
  const lease = bus.claim(task.id, "writer");
  const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => "confirm");
  const readFileState = new ReadFileState();
  const changed = new Map<string, { backupPath?: string }>();
  const approvalHandler: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (execution === undefined) throw new Error("Missing file approval identity");
    const { taskId, actionId, agentId, generation, fingerprint } = execution;
    const identity = {
      approvalId: request.approvalId,
      ownerId: "fixture",
      actionId,
      agentId,
      generation,
      fingerprint,
    };
    bus.requestApproval(taskId, identity);
    bus.decideApproval(taskId, { ...identity, decision: "approved" });
    return "approved";
  };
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
    approvalHandler,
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
    void running.catch(() => undefined); // Retain the same original Promise through cleanup.
    return running;
  });
  const execute = (name: string, args: object) =>
    tools.execute(name, JSON.stringify(args), task.id, lease.generation, "confirm");
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing persisted fixture task");
    return row.value.execution;
  };
  const edit = () =>
    execute("edit_file", { path: "source.txt", old_string: "alpha", new_string: "beta" });
  return { root, file, backupDir, bus, task, readFileState, changed, execute, execution, edit };
}

it.each([946684700, 946684800])(
  "observed: refuses external content with mtime %i",
  async (mtime) => {
    const f = fixture();
    await f.execute("read_file", { path: "source.txt" });
    writeFileSync(f.file, "alpha\nUSER\n"); // Same size; only this newly created fixture is modified.
    utimesSync(f.file, mtime, mtime);
    expect(await f.edit()).toContain("自上次读取后已被修改");
    expect(readFileSync(f.file, "utf8")).toBe("alpha\nUSER\n");
    expect(f.changed.size).toBe(0);
    expect(f.execution()?.receipt?.outcome).toBe("failed");
  },
);

it("observed: verifies precise metadata even with restored mtime", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  writeFileSync(f.file, "alpha\nUSER\n");
  utimesSync(f.file, 946684800, 946684800);
  expect(await f.readFileState.verify()).toContain(f.file);
});

it("observed: legacy mtime-only records cannot authorize editing", async () => {
  const f = fixture();
  f.readFileState.record(f.file, Math.floor(statSync(f.file).mtimeMs));
  expect(await f.edit()).toContain("read_file");
  expect(readFileSync(f.file, "utf8")).toBe("alpha\nTAIL\n");
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("observed: real reads and writes carry versions through consecutive edits", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  expect(f.readFileState.getEntry(f.file)).toHaveProperty(
    "version.digest",
    createHash("sha256").update(readFileSync(f.file)).digest("hex"),
  );
  expect(await f.edit()).toContain("已编辑");
  expect(await f.execute("write_file", { path: "source.txt", content: "alpha\nNEW\n" })).toContain(
    "已写入",
  );
  expect(f.readFileState.getEntry(f.file)).toHaveProperty(
    "version.digest",
    createHash("sha256").update(readFileSync(f.file)).digest("hex"),
  );
  expect(await f.edit()).toContain("已编辑");
  expect(readFileSync(f.file, "utf8")).toBe("beta\nNEW\n");
  expect(f.execution()?.receipt?.outcome).toBe("succeeded");
});

it("observed: prefix digest covers raw scanned bytes without increasing IO budget", async () => {
  const f = fixture();
  const data = Buffer.from("中文\r\n".repeat(1000));
  writeFileSync(f.file, data);
  const budget = { remainingBytes: 13 };
  const result = await readToolText(f.file, 12, budget);
  expect(result.truncated).toBe(true);
  expect(budget.remainingBytes).toBe(0);
  expect(result).toHaveProperty("version.bytes", 13);
  expect(result).toHaveProperty(
    "version.digest",
    createHash("sha256").update(data.subarray(0, 13)).digest("hex"),
  );
});

it("commit: refreshes once and preserves external content with the matching backup", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  hooks.afterTemp = () => {
    if (hooks.temps === 1) writeFileSync(f.file, "USER\nalpha\nTAIL\n");
  };
  const output = await f.edit();
  expect(output).toContain("已编辑");
  expect(readFileSync(f.file, "utf8")).toBe("USER\nbeta\nTAIL\n");
  const backup = f.changed.get(f.file)?.backupPath;
  if (backup === undefined) throw new Error("Missing actual commit backup");
  expect(readFileSync(backup, "utf8")).toBe("USER\nalpha\nTAIL\n");
  expect(hooks.temps).toBe(2);
  expect(hooks.renames).toBe(1);
  expect(hooks.exclusiveOpens).toBe(2);
  expect(hooks.stagingPaths).toHaveLength(2);
  const [firstStage, publishedStage] = hooks.stagingPaths;
  if (firstStage === undefined || publishedStage === undefined)
    throw new Error("Missing original staging paths");
  expect(firstStage).not.toBe(publishedStage);
  expect(readFileSync(firstStage, "utf8")).toBe("beta\nTAIL\n");
  expect(existsSync(publishedStage)).toBe(false);
  expect(output).toContain(escapedPathJson(firstStage));
  const backups = readdirSync(f.backupDir).map((name) => join(f.backupDir, name));
  expect(backups).toHaveLength(2);
  expect(backups.map((path) => readFileSync(path, "utf8")).sort()).toEqual(
    ["alpha\nTAIL\n", "USER\nalpha\nTAIL\n"].sort(),
  );
  for (const path of backups) expect(output).toContain(escapedPathJson(path));
  expect(f.execution()?.receipt?.outcome).toBe("succeeded");
});

it("commit: a post-publication stat failure keeps prior staging and the first change baseline", async () => {
  const f = fixture();
  expect(await f.execute("write_file", { path: "source.txt", content: "alpha\nTAIL\n" })).toContain(
    "已写入",
  );
  const baseline = f.changed.get(f.file)?.backupPath;
  if (baseline === undefined) throw new Error("Missing first change baseline");
  expect(readFileSync(baseline, "utf8")).toBe("alpha\nTAIL\n");
  const priorTemps = hooks.temps,
    priorRenames = hooks.renames;
  await f.execute("read_file", { path: "source.txt" });
  hooks.afterTemp = () => {
    if (hooks.temps === priorTemps + 1) writeFileSync(f.file, "USER\nalpha\nTAIL\n");
  };
  hooks.afterRename = () => {
    hooks.statFailure = {
      path: f.file,
      error: Object.assign(new Error("fixture post-publication stat failure"), { code: "EIO" }),
    };
  };

  const output = await f.edit();
  expect(output).toContain("文件已写入");
  expect(output).toContain("fixture post-publication stat failure");
  expect(hooks.statFailures).toBe(1);
  expect(hooks.temps).toBe(priorTemps + 2);
  expect(hooks.renames).toBe(priorRenames + 1);
  expect(readFileSync(f.file, "utf8")).toBe("USER\nbeta\nTAIL\n");
  const [firstStage, publishedStage] = hooks.stagingPaths.slice(priorTemps);
  if (firstStage === undefined || publishedStage === undefined)
    throw new Error("Missing retry staging paths");
  expect(readFileSync(firstStage, "utf8")).toBe("beta\nTAIL\n");
  expect(existsSync(publishedStage)).toBe(false);
  expect(output).toContain(escapedPathJson(firstStage));
  const backups = readdirSync(f.backupDir)
    .map((name) => join(f.backupDir, name))
    .filter((path) => path !== baseline);
  expect(backups).toHaveLength(2);
  const firstBackup = backups.find((path) => readFileSync(path, "utf8") === "alpha\nTAIL\n");
  const publicationBackup = backups.find(
    (path) => readFileSync(path, "utf8") === "USER\nalpha\nTAIL\n",
  );
  if (firstBackup === undefined || publicationBackup === undefined)
    throw new Error("Missing original retry backups");
  expect(output).toContain(escapedPathJson(firstBackup));
  expect(output).toContain(escapedPathJson(publicationBackup));
  expect(f.changed.get(f.file)?.backupPath).toBe(baseline);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("commit: a second conflict refuses publication and deposits real doubt", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  hooks.afterTemp = () => writeFileSync(f.file, `USER${hooks.temps}\nalpha\nTAIL\n`);
  const output = await f.edit();
  expect(output).toContain("read_file");
  expect(readFileSync(f.file, "utf8")).toBe("USER2\nalpha\nTAIL\n");
  expect(hooks.temps).toBe(2);
  expect(hooks.renames).toBe(0);
  expect(hooks.exclusiveOpens).toBe(2);
  expect(hooks.stagingPaths).toHaveLength(2);
  const [firstStage, secondStage] = hooks.stagingPaths;
  if (firstStage === undefined || secondStage === undefined)
    throw new Error("Missing original staging paths");
  expect(firstStage).not.toBe(secondStage);
  expect(readFileSync(firstStage, "utf8")).toBe("beta\nTAIL\n");
  expect(readFileSync(secondStage, "utf8")).toBe("USER1\nbeta\nTAIL\n");
  expect(output).toContain(escapedPathJson(firstStage));
  expect(output).toContain(escapedPathJson(secondStage));
  const backups = readdirSync(f.backupDir).map((name) => join(f.backupDir, name));
  expect(backups).toHaveLength(2);
  expect(backups.map((path) => readFileSync(path, "utf8")).sort()).toEqual(
    ["alpha\nTAIL\n", "USER1\nalpha\nTAIL\n"].sort(),
  );
  for (const path of backups) expect(output).toContain(escapedPathJson(path));
  expect(f.changed.size).toBe(0);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.bus.depositedTotals(f.task.id).doubt).toBeGreaterThan(0);
});

it("commit: repeated unmatched text produces failed receipt and doubt", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  expect(
    await f.execute("edit_file", { path: "source.txt", old_string: "absent", new_string: "beta" }),
  ).toContain("未找到");
  expect(readFileSync(f.file, "utf8")).toBe("alpha\nTAIL\n");
  expect(hooks.temps).toBe(0);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.bus.depositedTotals(f.task.id).doubt).toBeGreaterThan(0);
});

it("commit: explicit overwrite is not retried when its basis changes", async () => {
  const f = fixture();
  hooks.afterTemp = () => writeFileSync(f.file, "USER\n");
  const output = await f.execute("write_file", { path: "source.txt", content: "REPLACEMENT\n" });
  expect(output).toContain("read_file");
  expect(readFileSync(f.file, "utf8")).toBe("USER\n");
  expect(hooks.temps).toBe(1);
  expect(hooks.renames).toBe(0);
  expect(hooks.exclusiveOpens).toBe(1);
  const stage = hooks.stagingPaths[0];
  if (stage === undefined) throw new Error("Missing original staging path");
  expect(hooks.stagingPaths).toHaveLength(1);
  expect(readFileSync(stage, "utf8")).toBe("REPLACEMENT\n");
  expect(output).toContain(escapedPathJson(stage));
  const backups = readdirSync(f.backupDir).map((name) => join(f.backupDir, name));
  expect(backups).toHaveLength(1);
  const backup = backups[0];
  if (backup === undefined) throw new Error("Missing original backup path");
  expect(readFileSync(backup, "utf8")).toBe("alpha\nTAIL\n");
  expect(output).toContain(escapedPathJson(backup));
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("commit: a partial backup is retained and identified as incomplete", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  hooks.partialBackupError = Object.assign(new Error("fixture partial backup write failure"), {
    code: "ENOSPC",
  });

  const output = await f.edit();
  const backup = hooks.partialBackupPath;
  if (backup === undefined) throw new Error("Missing partial backup path");
  expect(output).toContain("不完整");
  expect(output).toContain(escapedPathJson(backup));
  expect(output).toContain("fixture partial backup write failure");
  expect(readFileSync(backup, "utf8")).toBe("alp");
  expect(readFileSync(f.file, "utf8")).toBe("alpha\nTAIL\n");
  expect(hooks.partialBackupClosed).toBe(1);
  expect(hooks.temps).toBe(0);
  expect(hooks.renames).toBe(0);
  expect(f.changed.size).toBe(0);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("commit: an absent target created concurrently is not overwritten", async () => {
  const f = fixture();
  const target = join(f.root, "new.txt");
  hooks.afterTemp = () => writeFileSync(target, "USER CREATED\n");
  expect(await f.execute("write_file", { path: "new.txt", content: "NEW\n" })).toContain(
    "read_file",
  );
  expect(readFileSync(target, "utf8")).toBe("USER CREATED\n");
  expect(hooks.temps).toBe(1);
  expect(hooks.renames).toBe(0);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("commit: an issued rename failure is not replayed", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  hooks.renameError = Object.assign(new Error("fixture rename IO failure"), { code: "EACCES" });
  const failure: unknown = await f.edit().then(
    () => {
      throw new Error("Expected an unconfirmed rename outcome");
    },
    (error: unknown) => error,
  );
  if (!(failure instanceof Error)) throw new Error("Missing original rename failure");
  expect(failure.message).toContain("未确认");
  expect(readFileSync(f.file, "utf8")).toBe("alpha\nTAIL\n");
  expect(hooks.temps).toBe(1);
  expect(hooks.renames).toBe(1);
  expect(hooks.exclusiveOpens).toBe(1);
  expect(hooks.stagingPaths).toHaveLength(1);
  const stage = hooks.stagingPaths[0];
  if (stage === undefined) throw new Error("Missing original staging path");
  expect(readFileSync(stage, "utf8")).toBe("beta\nTAIL\n");
  expect(failure.message).toContain(escapedPathJson(stage));
  const backups = readdirSync(f.backupDir).map((name) => join(f.backupDir, name));
  expect(backups).toHaveLength(1);
  const backup = backups[0];
  if (backup === undefined) throw new Error("Missing original backup path");
  expect(readFileSync(backup, "utf8")).toBe("alpha\nTAIL\n");
  expect(failure.message).toContain(escapedPathJson(backup));
  expect(f.execution()?.receipt?.outcome).toBe("unknown");
  expect(f.execution()?.blocked?.reason).toBe("unknown");
});

it("commit: ordinary patch update uses the planned source snapshot", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  hooks.afterTemp = () => writeFileSync(f.file, "alpha\nUSER\n");
  const patch = "*** Begin Patch\n*** Update File: source.txt\n@@\n-alpha\n+beta\n*** End Patch";
  expect(await f.execute("apply_patch", { patch })).toContain("补丁未完整应用");
  expect(readFileSync(f.file, "utf8")).toBe("alpha\nUSER\n");
  expect(hooks.renames).toBe(0);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
});

it("commit: an unstable reread after a conflict also records doubt", async () => {
  const f = fixture();
  await f.execute("read_file", { path: "source.txt" });
  const readSnapshot = fileVersions.readFileSnapshot;
  let reads = 0;
  vi.spyOn(fileVersions, "readFileSnapshot").mockImplementation(async (path) => {
    const snapshot = await readSnapshot(path);
    reads += 1;
    if (reads === 2) {
      writeFileSync(f.file, "USER2\nalpha\nTAIL\n");
      throw new fileVersions.FileVersionConflict();
    }
    return snapshot;
  }); // Inject the stable-observation failure; all snapshot and mutation IO is real.
  hooks.afterTemp = () => writeFileSync(f.file, "USER1\nalpha\nTAIL\n");
  expect(await f.edit()).toContain("read_file");
  expect(readFileSync(f.file, "utf8")).toBe("USER2\nalpha\nTAIL\n");
  expect(reads).toBe(2);
  expect(hooks.temps).toBe(1);
  expect(hooks.renames).toBe(0);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.bus.depositedTotals(f.task.id).doubt).toBeGreaterThan(0);
});
