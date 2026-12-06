import type { commitPatch, PatchCommitOutcome } from "../src/ant/patch-commit.js";
import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { WriteScopeRegistry } from "../src/ant/write-scope.js";
import { ReadFileState } from "../src/ant/scout.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const fileOwners = new FileExecutionFixtures();
const patch = vi.hoisted(() => vi.fn<typeof commitPatch>());
vi.mock("../src/ant/patch-commit.js", () => ({ commitPatch: patch }));
const publications = new Map<string, Buffer>();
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
  if (runs.size || readers.size || fileOwners.size)
    throw new Error("Original read-owner fixture retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-read-owner-data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
  publications.clear();
  patch.mockReset().mockImplementation(async (plan, context) => {
    if (
      !Object.isFrozen(plan) ||
      !Object.isFrozen(plan.operations) ||
      plan.root.path !== context.workspaceRoot
    )
      throw new Error("RAM commit requires the original frozen plan and root");
    if (context.beforeWrite === undefined) throw new Error("Missing original file action guard");
    const outcomes: PatchCommitOutcome[] = [];
    for (const operation of plan.operations) {
      if (operation.kind !== "add" && operation.kind !== "move")
        throw new Error("Unexpected operation at the limited RAM commit boundary");
      // The real planner supplied these bytes. Only this commit IO is replaced.
      if (operation.kind === "move")
        publications.set(operation.source.path, Buffer.from(operation.snapshot.content));
      context.beforeWrite();
      publications.set(operation.target.path, Buffer.from(operation.content));
      if (operation.kind === "move") publications.delete(operation.source.path);
      outcomes.push({
        hunkIndex: operation.hunkIndex,
        kind: operation.kind,
        file: operation.hunk.path,
        target: operation.kind === "move" ? operation.hunk.movePath : operation.hunk.path,
        status: "completed",
        targetPublished: true,
        sourceRemoved: operation.kind === "move",
      });
    }
    return { ok: true, summary: ["fixture RAM commit"], failures: [], outcomes };
  });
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
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original read-owner fixture retained");
    throw blockedCleanup;
  }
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
  const bus = new PheromoneBus(new FakeClock()),
    task = bus.submit({ title: "scope fixture" });
  const lease = bus.claim(task.id, "worker");
  const original = fileOwners.create(bus, task.id, "worker", lease.generation, () => "confirm");
  const root = mkdtempSync(join(tmpdir(), "codant-patch-scope-")),
    scope = new WriteScopeRegistry(),
    readFileState = new ReadFileState();
  const approvalHandler = vi.fn();
  const approve: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (execution === undefined) approvalHandler(request);
    else {
      const { taskId, actionId, agentId, generation, fingerprint, grantId } = execution;
      const identity = {
        approvalId: request.approvalId,
        ownerId: "owner",
        actionId,
        agentId,
        generation,
        fingerprint,
      };
      if (grantId) bus.recordSessionGrant(taskId, { ...identity, grantId });
      else {
        approvalHandler(request);
        bus.requestApproval(taskId, identity);
        bus.decideApproval(taskId, { ...identity, decision: "approved_for_session" });
      }
    }
    return "approved_for_session";
  };
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const worker = new WorkerToolExecution({
    modelClient,
    readResources,
    readScope,
    bus,
    id: "worker",
    ...original,
    workspaceRoot: root,
    readFileState,
    approvalHandler: approve,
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
      "worker",
      undefined,
      scope,
      undefined,
      original.getExecution,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup") },
  });
  const executeTool = worker.execute.bind(worker);
  vi.spyOn(worker, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  const run = (text: string) =>
    worker.execute(
      "apply_patch",
      JSON.stringify({ patch: text }),
      task.id,
      lease.generation,
      "confirm",
    );
  return { run, scope, root, approvalHandler, bus, task, worker };
}
const add = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+fixture\n*** End Patch`;
const move = (file: string) =>
  `*** Begin Patch\n*** Update File: source.txt\n*** Move to: ${file}\n@@\n-before\n+after\n*** End Patch`;

describe("patch approval follows the actual parsed target set", () => {
  it("records a partial settled failure without claiming rollback", async () => {
    const f = fixture();
    const settled = vi.spyOn(f.bus, "settleAction");
    patch.mockImplementationOnce(async (plan, context) => {
      const operation = plan.operations[0];
      if (plan.operations.length !== 1 || operation?.kind !== "add" || !Object.isFrozen(plan))
        throw new Error("Expected the original one-target Add plan");
      if (context.beforeWrite === undefined) throw new Error("Missing original file action guard");
      context.beforeWrite();
      publications.set(operation.target.path, Buffer.from(operation.content));
      return {
        ok: false,
        summary: ["fixture first file committed"],
        failures: [
          {
            file: operation.hunk.path,
            hunkIndex: operation.hunkIndex,
            reason: "fixture post-publication failure",
          },
        ],
        outcomes: [
          {
            hunkIndex: operation.hunkIndex,
            kind: operation.kind,
            file: operation.hunk.path,
            target: operation.hunk.path,
            status: "failed",
            targetPublished: true,
            sourceRemoved: false,
          },
        ],
      };
    });
    expect(await f.run(add("first.txt"))).toContain("已发布/移除的成果保留");
    expect(settled).toHaveBeenCalledWith(
      f.task.id,
      expect.objectContaining({
        outcome: "failed",
        message: "Partial file operation; completed changes retained",
      }),
    );
    await f.run(add("next.txt"));
    expect(settled).toHaveBeenCalledTimes(2);
  });
  it("rejects excessive resources before approval and before the codec boundary", async () => {
    const f = fixture();
    const text = `*** Begin Patch\n${Array.from({ length: 257 }, (_, i) => `*** Add File: file-${i}.txt\n+fixture`).join("\n")}\n*** End Patch`;
    expect(await f.run(text)).toContain("256");
    expect(f.approvalHandler).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
    expect(f.bus.submit({ title: "still usable" }).id).toBeDefined();
  });
  it("does not reuse one-file approval for an unrelated file", async () => {
    const f = fixture();
    await f.run(add("first.txt"));
    await f.run(add("second.txt"));
    expect(f.approvalHandler).toHaveBeenCalledTimes(2);
  });
  it("requires a new approval when only the Move destination changes", async () => {
    const f = fixture();
    writeFileSync(join(f.root, "source.txt"), "before\n");
    await f.worker.execute("read_file", '{"path":"source.txt"}', f.task.id, 1, "confirm");
    await f.run(move("first.txt"));
    await f.run(move("second.txt"));
    expect(f.approvalHandler).toHaveBeenCalledTimes(2);
  });
  it("blocks before any patch mutation if another task owns the Move destination", async () => {
    const f = fixture();
    f.scope.acquire("other", 1, f.root, ["destination.txt"]);
    expect(await f.run(move("destination.txt"))).toContain("所有权冲突");
    expect(patch).not.toHaveBeenCalled();
  });
  it("shows both Move paths to the approver", async () => {
    const f = fixture();
    writeFileSync(join(f.root, "source.txt"), "before\n");
    await f.worker.execute("read_file", '{"path":"source.txt"}', f.task.id, 1, "confirm");
    await f.run(move("destination.txt"));
    expect(f.approvalHandler).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining("destination.txt") }),
    );
    expect(f.approvalHandler).toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining("source.txt") }),
    );
  });
  it("rejects invalid syntax before asking or issuing a patch", async () => {
    const f = fixture();
    await f.run("invalid fixture");
    expect(f.approvalHandler).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });
  it("reuses the same resolved target while keeping case-distinct paths separate", async () => {
    const f = fixture();
    await f.run(add("A.txt"));
    await f.run(add("./A.txt"));
    await f.run(add("a.txt"));
    expect(f.approvalHandler).toHaveBeenCalledTimes(2);
  });
  it("reuses a target set regardless of order and duplicate mentions", async () => {
    const f = fixture();
    for (const files of [
      ["first.txt", "second.txt"],
      ["./second.txt", "first.txt", "./first.txt"],
    ]) {
      await f.run(
        `*** Begin Patch\n${files.map((file) => `*** Add File: ${file}\n+fixture`).join("\n")}\n*** End Patch`,
      );
    }
    expect(f.approvalHandler).toHaveBeenCalledOnce();
  });
});
