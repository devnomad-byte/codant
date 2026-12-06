import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { executeEditFile } from "../src/ant/edit-tools.js";
import { ReadFileState } from "../src/ant/scout.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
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

it.each(["..notes.txt", "..cache.txt"])(
  "writes and edits the legal workspace file %s",
  async (path) => {
    const root = mkdtempSync(join(tmpdir(), "codant-write-path-"));
    const backupDir = join(root, "backup"),
      file = join(root, path);
    const store = new TaskStore(join(root, "tasks.sqlite"));
    stores.push(store);
    const bus = new PheromoneBus(new FakeClock(100), { store });
    const task = bus.submit({ title: "legal dot-prefixed file" });
    const lease = bus.claim(task.id, "writer");
    const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => "confirm");
    const readFileState = new ReadFileState();
    let approvals = 0;
    const approvalHandler: ApprovalHandler = async (request) => {
      const execution = request.execution;
      if (execution === undefined) throw new Error("Missing actual file approval identity");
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
      approvals += 1;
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
        throw new Error("Commands forbidden in this fixture");
      },
      sandbox: () => {
        throw new Error("Sandbox calls forbidden in this fixture");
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
      writeContext: { workspaceRoot: root, readFileState, backupDir },
    });
    const executeTool = tools.execute.bind(tools);
    vi.spyOn(tools, "execute").mockImplementation((...args) => {
      const running = executeTool(...args);
      runs.add(running);
      void running.catch(() => undefined);
      return running;
    });
    const execute = (name: string, args: object) =>
      tools.execute(name, JSON.stringify(args), task.id, lease.generation, "confirm");
    expect(await execute("write_file", { path, content: "original" })).toContain("已写入");
    expect(readFileSync(file)).toEqual(Buffer.from("original"));
    expect(await execute("read_file", { path })).toContain("1\toriginal");
    expect(
      await execute("edit_file", { path, old_string: "original", new_string: "edited" }),
    ).toContain("已编辑");
    expect(readFileSync(file)).toEqual(Buffer.from("edited"));
    const backups = readdirSync(backupDir);
    expect(backups).toHaveLength(1);
    const backup = backups[0];
    if (backup === undefined) throw new Error("Missing real edit backup");
    expect(readFileSync(join(backupDir, backup))).toEqual(Buffer.from("original"));
    expect(approvals).toBe(2);
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing persisted task");
    expect(row.value.execution?.receipt?.outcome).toBe("succeeded");
    expect(row.value.execution?.activeAction).toBeUndefined();
  },
);

it("rejects root, parent and native cross-drive paths before looking for an edit snapshot", async () => {
  const root = resolve(tmpdir(), "codant-write-path-no-io");
  const targets = [root, resolve(root, "..", "outside.txt")];
  if (process.platform === "win32") {
    const drive = parse(root).root;
    targets.push(`${drive.toUpperCase().startsWith("D:") ? "C:" : "D:"}\\outside.txt`);
  }
  for (const path of targets) {
    // Empty read state prevents filesystem access even if lexical rejection regresses.
    const result = await executeEditFile(
      { path, old_string: "old", new_string: "new" },
      {
        workspaceRoot: root,
        readFileState: new ReadFileState(),
        backupDir: join(root, "backup"),
        beforeWrite: () => {
          throw new Error("No filesystem mutations permitted");
        },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("路径越出工作区");
  }
});
