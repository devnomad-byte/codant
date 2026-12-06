import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus, TaskStore } from "@codant/core/bus";
import { ExecutionLease, ReadFileState, ToolReadOwner } from "@codant/core/ant";
import type { ApprovalDecision, ApprovalRequest } from "@codant/core/ant";
import { initHooks } from "@codant/core/hooks";
import { WorkerToolExecution } from "../../core/dist/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../../core/dist/ant/worker-write-authority.js";
import { commitPatch } from "../../core/dist/ant/patch-commit.js";
import type { ModelClient } from "@codant/core/model";
import { ScoutApprovals } from "../src/scout-approvals.js";

// Delete text is approval data only; even an erroneous allow cannot reach the filesystem.
vi.mock("../../core/dist/ant/patch-commit.js", () => ({
  commitPatch: vi.fn(() => {
    throw new Error("Patch execution forbidden in this fixture");
  }),
}));
const leases: ExecutionLease[] = [],
  stores: TaskStore[] = [],
  owners: ScoutApprovals[] = [];
const runs = new Set<Promise<unknown>>(),
  readers = new Map<ToolReadOwner, object>();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected model or external IO in API file preview fixture");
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
  if (stores.length || owners.length || runs.size || readers.size || leases.length)
    throw new Error("Original API preview owners retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-file-preview-data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const owner of owners) {
    try {
      owner.stop();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled(runs);
  for (const [reader, scope] of readers) {
    try {
      expect(await reader.drain()).toEqual([]);
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length === 0) {
    for (const execution of leases) execution.close();
    leases.length = 0;
  }
  if (failures.length === 0)
    for (const store of stores) {
      try {
        store.close();
        expect(store.isOpen).toBe(false);
      } catch (cause) {
        failures.push(cause);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original API preview owners retained");
    throw blockedCleanup;
  }
  stores.length = 0;
  owners.length = 0;
  runs.clear();
  readers.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated files and durable action history remain; no fixture deletion.

function fixture(decision: ApprovalDecision = "approved", handler = true) {
  initHooks(undefined);
  const root = mkdtempSync(join(tmpdir(), "codant-file-preview-"));
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe approval preview" });
  const lease = bus.claim(task.id, "writer");
  const original = new ExecutionLease({
    bus,
    taskId: task.id,
    agentId: "writer",
    generation: lease.generation,
  });
  leases.push(original);
  const approvals = new ScoutApprovals(bus);
  owners.push(approvals);
  const notices: ApprovalRequest[] = [],
    before: boolean[] = [];
  approvals.connect("owner", (request) => {
    notices.push(request);
    before.push(existsSync(join(root, "new.txt")));
    approvals.resolveApproval(request.approvalId, decision, "owner");
  });
  const readFileState = new ReadFileState();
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
    getExecution: () => original,
    getExecutionPermissionMode: (owner) => {
      if (owner !== original) throw new Error("Original API preview owner changed");
      owner.assertFor(bus, task.id, "writer", lease.generation);
      return "confirm";
    },
    workspaceRoot: root,
    readFileState,
    approvalHandler: handler ? approvals.requestApproval : undefined,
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
      () => original,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup") },
  });
  const execute = (name: string, input: object) => {
    const running = approvals.run("owner", () =>
      tools.execute(name, JSON.stringify(input), task.id, lease.generation, "confirm"),
    );
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  };
  return { root, notices, before, execute };
}

it("notifies proposed write content and exact session scope before a real safe write", async () => {
  const f = fixture();
  await f.execute("write_file", { path: "new.txt", content: "const count = 42;" });
  const request = f.notices[0];
  expect(request?.preview).toContain("拟写入/覆盖");
  expect(request?.preview).toContain("const count = 42;");
  expect(request?.preview).toContain("同一工具与目标路径");
  expect(request?.preview).toContain("后续内容可变化");
  expect(f.before).toEqual([false]);
  expect(request).not.toHaveProperty("execution");
  expect(readFileSync(join(f.root, "new.txt"), "utf8")).toBe("const count = 42;");
});

it.each([false, true])("shows both edit texts and actual replace_all=%s intent", async (all) => {
  const f = fixture();
  const file = join(f.root, "source.txt");
  writeFileSync(file, all ? "alpha alpha" : "alpha");
  await f.execute("read_file", { path: "source.txt" });
  await f.execute("edit_file", {
    path: "source.txt",
    old_string: "alpha",
    new_string: "beta",
    replace_all: all,
  });
  expect(f.notices[0]?.preview).toContain(all ? "全部精确替换" : "单处替换");
  expect(f.notices[0]?.preview).toContain("查找文本");
  expect(f.notices[0]?.preview).toContain('"alpha"');
  expect(f.notices[0]?.preview).toContain("替换文本");
  expect(f.notices[0]?.preview).toContain('"beta"');
  expect(readFileSync(file, "utf8")).toBe(all ? "beta beta" : "beta");
});

it("bounds and visibly escapes a large write without changing its committed content", async () => {
  const f = fixture();
  const content = "HEAD" + "\u202e\u0000".repeat(3000) + "TAIL";
  await f.execute("write_file", { path: "new.txt", content });
  const preview = f.notices[0]?.preview ?? "";
  expect(preview.length).toBeGreaterThan(0);
  expect(preview.length).toBeLessThanOrEqual(4096);
  expect(preview).toContain("HEAD");
  expect(preview).toContain("TAIL");
  expect(preview).toContain("省略");
  expect(preview).toContain("\\u{202e}");
  expect(preview).not.toMatch(/[\u0000\u202e]/u);
  expect(readFileSync(join(f.root, "new.txt"), "utf8")).toBe(content);
});

it("reserves independently bounded old and new fields after escape expansion", async () => {
  const f = fixture("denied");
  const oldText = "OLD_HEAD" + "\u0000".repeat(5000) + "OLD_TAIL";
  const newText = "NEW_HEAD" + "\u202e".repeat(5000) + "NEW_TAIL";
  await f.execute("edit_file", { path: "source.txt", old_string: oldText, new_string: newText });
  const preview = f.notices[0]?.preview ?? "";
  expect(preview.length).toBeLessThanOrEqual(4096);
  for (const marker of ["OLD_HEAD", "OLD_TAIL", "NEW_HEAD", "NEW_TAIL"])
    expect(preview).toContain(marker);
  expect(preview.match(/省略/g)).toHaveLength(2);
  expect(existsSync(join(f.root, "source.txt"))).toBe(false);
});

it("shows a delete patch only as a denied request, never entering patch execution", async () => {
  const f = fixture("denied");
  const file = join(f.root, "source.txt");
  writeFileSync(file, "retained");
  await f.execute("read_file", { path: "source.txt" });
  const result = await f.execute("apply_patch", {
    patch: "*** Begin Patch\n*** Delete File: source.txt\n*** End Patch",
  });
  expect(result).toContain("Denied");
  expect(f.notices[0]?.preview).toContain("拟应用补丁");
  expect(f.notices[0]?.preview).toContain("Delete File: source.txt");
  expect(commitPatch).not.toHaveBeenCalled();
  expect(readFileSync(file, "utf8")).toBe("retained");
});

it.each(["denied", "abort"] as const)(
  "%s does not write the previewed content",
  async (decision) => {
    const f = fixture(decision);
    const pending = f.execute("write_file", { path: "new.txt", content: "not committed" });
    if (decision === "abort") await expect(pending).rejects.toThrow("Abort");
    else await expect(pending).resolves.toContain("Denied");
    expect(f.notices[0]?.preview).toContain("not committed");
    expect(existsSync(join(f.root, "new.txt"))).toBe(false);
  },
);

it("still fails closed without an approval handler", async () => {
  const f = fixture("approved", false);
  await expect(
    f.execute("write_file", { path: "new.txt", content: "not committed" }),
  ).resolves.toContain("没有可用的审批");
  expect(f.notices).toEqual([]);
  expect(existsSync(join(f.root, "new.txt"))).toBe(false);
});
