import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { ReadFileState } from "../src/ant/scout.js";
import { executeWriteFile } from "../src/ant/edit-tools.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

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

  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated fixture files and original action facts are retained.

it("holds every actual Add/Update target until the native patch result is persisted", async () => {
  const root = mkdtempSync(join(tmpdir(), "codant-patch-action-"));
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe patch fixture" });
  const lease = bus.claim(task.id, "writer");
  const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => "auto");
  const state = new ReadFileState();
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
    readFileState: state,
    approvalHandler: undefined,
    bashPolicy: async () => {
      throw new Error("No command test");
    },
    sandbox: () => {
      throw new Error("No sandbox test");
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
    writeContext: { workspaceRoot: root, readFileState: state, backupDir: join(root, "backup") },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing fixture task");
    return row.value.execution;
  };
  const begin = bus.beginAction.bind(bus),
    resources: unknown[] = [];
  vi.spyOn(bus, "beginAction").mockImplementation((id, action, permit) => {
    begin(id, action, permit);
    resources.push(execution()?.activeAction?.resources);
  });
  const patch = (value: string) =>
    tools.execute(
      "apply_patch",
      JSON.stringify({ patch: value }),
      task.id,
      lease.generation,
      "auto",
    );
  const added = await patch(
    "*** Begin Patch\n*** Add File: one.txt\n+first\n*** Add File: two.txt\n+second\n*** End Patch",
  );
  expect(added).toContain("已新增");
  if (process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64")) {
    expect(added).not.toContain("暂存与目标为硬链接");
    expect(readdirSync(root).filter((name) => name.endsWith(".patch-staging"))).toEqual([]);
  } else {
    expect(added.split("\n").slice(0, 3).join("\n")).toContain("暂存与目标为硬链接");
    expect(added.split("\n").slice(0, 3).join("\n")).toContain("暂存名");
  }
  const created = execution()?.receipt;
  expect(created?.outcome).toBe("succeeded");
  expect(resources[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: expect.stringContaining("/one.txt"), scope: "file" }),
      expect.objectContaining({ key: expect.stringContaining("/two.txt"), scope: "file" }),
    ]),
  );
  await tools.execute("read_file", JSON.stringify({ path: "one.txt" }), task.id, 1, "auto");
  expect(
    await patch("*** Begin Patch\n*** Update File: one.txt\n@@\n-first\n+updated\n*** End Patch"),
  ).toContain("已更新");
  expect(readFileSync(join(root, "one.txt"), "utf8")).toContain("updated");
  expect(readFileSync(join(root, "two.txt"), "utf8")).toContain("second");
  expect(execution()?.receipt?.actionId).not.toBe(created?.actionId);
  expect(execution()?.activeAction).toBeUndefined();
  // The registered original store closes after runs and read owners in afterEach.
});

it("reports the retained hard link when exclusive file creation publishes a target", async () => {
  const root = mkdtempSync(join(tmpdir(), "codant-exclusive-notice-"));
  const result = await executeWriteFile(
    { path: "note.txt", content: "sample\n" },
    {
      workspaceRoot: root,
      readFileState: new ReadFileState(),
      backupDir: join(root, "backup"),
      createOnly: true,
    },
  );
  const stages = readdirSync(root).filter((name) => name.endsWith(".patch-staging"));
  expect(stages).toHaveLength(1);
  const stageName = stages[0];
  if (stageName === undefined) throw new Error("Expected retained staging link");
  const target = statSync(join(root, "note.txt"), { bigint: true });
  const stage = statSync(join(root, stageName), { bigint: true });
  expect([target.dev, target.ino, target.nlink]).toEqual([stage.dev, stage.ino, 2n]);
  expect(result.output.split("\n").slice(0, 3).join("\n")).toContain("暂存与目标为硬链接");
  expect(result.output).toContain(stageName);
});
