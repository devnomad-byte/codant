import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { ReadFileState } from "../src/ant/scout.js";
import type { ActionReceipt } from "../src/bus/action-commands.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { BusError } from "../src/bus/signals.js";
import { TaskStore } from "../src/bus/task-store.js";
import { ExecPolicyManager } from "../src/sandbox/policy-manager.js";
import type { SandboxManager, SandboxExecuteOptions } from "../src/sandbox/manager.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import type { ModelClient } from "../src/model/client.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const stores: TaskStore[] = [];
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
const controllers = new Set<AbortController>();
const fileOwners = new FileExecutionFixtures();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external or model access in process receipt fixture");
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
  if (stores.length || runs.size || readers.size || controllers.size || fileOwners.size)
    throw new Error("Original process receipt owners retained");
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const data = realpathSync(mkdtempSync(join(parent, "codant-process-receipt-data-")));
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const controller of controllers) controller.abort(new Error("Process fixture cleanup"));
  // Each case observes its original business result, including the expected SQLite fault.
  await Promise.allSettled(runs);
  fileOwners.close();
  for (const [reader, scope] of readers) {
    try {
      const errors = await reader.drain();
      if (errors.length) throw new AggregateError(errors, "Original process read close failed");
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0)
    for (const store of stores) {
      try {
        store.close();
        expect(store.isOpen).toBe(false); // Valid only after the original close returned successfully.
      } catch (error) {
        failures.push(error);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original process receipt owners retained");
    throw blockedCleanup;
  }
  stores.length = 0;
  runs.clear();
  readers.clear();
  controllers.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Original action unknown/cancel facts and journal bytes are retained; no fixture deletion.
});
const nativeResult = (fields: Partial<SandboxedExecResult> = {}): SandboxedExecResult => ({
  output: "fixture result",
  stdout: "fixture result",
  stderr: "",
  isError: false,
  outcome: "succeeded",
  exitCode: 0,
  timedOut: false,
  denied: false,
  assemblyFailure: false,
  ...fields,
});
const processInfo = (result: SandboxedExecResult) => ({
  exitCode: result.exitCode,
  timedOut: result.timedOut,
  denied: result.denied,
  assemblyFailure: result.assemblyFailure,
});
function rawJournal(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT seq, facts FROM journal ORDER BY seq").all();
  } finally {
    db.close();
  }
}
function fixture() {
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const root = realpathSync(mkdtempSync(join(parent, "codant-process-receipt-"))),
    path = join(root, "task.sqlite"),
    store = new TaskStore(path),
    clock = new FakeClock(100);
  stores.push(store);
  const bus = new PheromoneBus(clock, { store }),
    task = bus.submit({ title: "safe receipt" });
  const claimed = bus.claim(task.id, "worker");
  const controller = new AbortController(),
    policy = new ExecPolicyManager();
  controllers.add(controller);
  const original = fileOwners.create(
    bus,
    task.id,
    "worker",
    claimed.generation,
    () => "full",
    controller.signal,
  );
  const execute = vi.fn(
    async (
      _command: string | readonly string[],
      options: SandboxExecuteOptions,
    ): Promise<SandboxedExecResult> => {
      options.beforeSpawn?.();
      return nativeResult();
    },
  ); // Complete execution replacement: no native subprocess or sandbox is invoked.
  const sandbox = { workspaceRoot: root, execute } as unknown as SandboxManager;
  const readFileState = new ReadFileState();
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const tools = new WorkerToolExecution({
    modelClient,
    bus,
    id: "worker",
    ...original,
    workspaceRoot: root,
    readFileState,
    readResources,
    readScope,
    bashPolicy: async () => policy,
    sandbox: () => sandbox,
    approvalHandler: undefined,
    sessionApproved: new Set(),
    signal: controller.signal,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      controller.signal,
      undefined,
      undefined,
      original.getExecution,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "backup") },
  });
  const run = (kind: "bash" | "hook" = "bash") => {
    const running =
      kind === "bash"
        ? tools.execute("bash", '{"command":"echo fixture"}', task.id, 1, "full")
        : tools.executeHook(
            { command: ["echo", "fixture"] },
            {
              hook_event_name: "pre_tool_use",
              session_id: "fixture",
              cwd: root,
              at: 100,
            },
            task.id,
            1,
            "full",
            { signal: controller.signal, timeoutMs: 1000 },
          );
    runs.add(running);
    void running.catch(() => undefined); // Same original Promise is retained until cleanup confirms.
    return running;
  };
  const control = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("missing fixture task");
    return row.value.execution;
  };
  const receipt = (): ActionReceipt => {
    const r = control()?.receipt;
    if (!r) throw new Error("missing fixture receipt");
    return {
      actionId: r.actionId,
      agentId: r.agentId,
      generation: r.generation,
      fingerprint: r.fingerprint,
      outcome: r.outcome,
      ...(r.message === undefined ? {} : { message: r.message }),
      ...(r.process === undefined ? {} : { process: r.process }),
    };
  };
  return { root, path, store, bus, task, clock, execute, sandbox, run, control, receipt, original };
}

const results = [
  nativeResult(),
  nativeResult({ exitCode: 2, isError: true, outcome: "failed" }),
  nativeResult({ exitCode: null, timedOut: true, isError: true, outcome: "unknown" }),
  nativeResult({ exitCode: 1, denied: true, isError: true, outcome: "failed" }),
  nativeResult({ exitCode: 127, assemblyFailure: true, isError: true, outcome: "failed" }),
  nativeResult({
    exitCode: null,
    unavailableReason: "bwrap-missing",
    isError: true,
    outcome: "failed",
  }),
];
it.each(["bash", "hook"] as const)(
  "actual %s consumer persists every native result without accepting the task",
  async (kind) => {
    for (const result of results) {
      const f = fixture();
      f.execute.mockImplementation(async (_command, options) => {
        options.beforeSpawn?.();
        return result;
      });
      await f.run(kind);
      expect(f.control()?.receipt).toMatchObject({
        outcome: result.outcome,
        process: processInfo(result),
      });
      expect(f.store.readJournal(1, 1024).at(-1)).toMatchObject({
        command: "action.settle",
        facts: [
          {
            kind: "task.patch",
            id: f.task.id,
            set: {
              execution: {
                receipt: { ...f.receipt(), settledAt: 100, process: processInfo(result) },
              },
            },
          },
        ],
      });
      expect(f.bus.taskGet(f.task.id).task).toMatchObject({
        status: "claimed",
        acceptanceMet: false,
      });
      if (result.outcome === "unknown") {
        expect(f.control()?.activeAction?.kind).toBe(kind);
        expect(f.control()?.blocked?.reason).toBe("unknown");
      } else expect(f.control()?.activeAction).toBeUndefined();
    }
  },
);

it.each(["bash", "hook"] as const)(
  "%s omits process when there is no native result",
  async (kind) => {
    for (const failure of ["opaque", "beforeDispatch"] as const) {
      const f = fixture();
      if (failure === "opaque") f.execute.mockRejectedValue(new Error("lost external result"));
      else Object.defineProperty(f.sandbox, "workspaceRoot", { value: join(f.root, "other") });
      await f.run(kind);
      expect(f.control()?.receipt).not.toHaveProperty("process");
      expect(f.control()?.receipt?.outcome).toBe(failure === "opaque" ? "unknown" : "failed");
      expect(f.execute.mock.calls.length).toBe(failure === "opaque" ? 1 : 0);
    }
  },
);

it.each(["succeeded", "unknown"] as const)(
  "%s receipts are idempotent but reject conflicting process evidence",
  async (outcome) => {
    const f = fixture(),
      result = nativeResult({ outcome });
    f.execute.mockResolvedValue(result);
    await f.run();
    const receipt = f.receipt(),
      before = { control: f.control(), watermark: f.store.watermarks, raw: rawJournal(f.path) };
    f.bus.settleAction(f.task.id, receipt);
    expect({
      control: f.control(),
      watermark: f.store.watermarks,
      raw: rawJournal(f.path),
    }).toEqual(before);
    for (const process of [
      undefined,
      { ...processInfo(result), exitCode: 3 },
      { ...processInfo(result), timedOut: true },
      { ...processInfo(result), denied: true },
      { ...processInfo(result), assemblyFailure: true },
    ]) {
      const identity = { ...receipt };
      delete identity.process;
      expect(() =>
        f.bus.settleAction(f.task.id, {
          ...identity,
          ...(process === undefined ? {} : { process }),
        }),
      ).toThrow(BusError);
      expect({
        control: f.control(),
        watermark: f.store.watermarks,
        raw: rawJournal(f.path),
      }).toEqual(before);
    }
  },
);

it.each(["succeeded", "unknown"] as const)(
  "%s duplicates cannot bypass strict input validation",
  async (outcome) => {
    const f = fixture();
    f.execute.mockResolvedValue(nativeResult({ outcome }));
    await f.run();
    const receipt = f.receipt(),
      process = processInfo(nativeResult()),
      before = {
        control: f.control(),
        watermark: f.store.watermarks,
        raw: rawJournal(f.path),
      };
    for (const invalid of [
      { ...receipt, extra: true },
      { ...receipt, settledAt: 100 },
      { ...receipt, process: undefined },
      { ...receipt, process: {} },
      { ...receipt, process: { ...process, extra: true } },
      { ...receipt, process: { ...process, exitCode: 1.5 } },
      { ...receipt, process: { ...process, timedOut: "true" } },
    ]) {
      // Deliberately invalid runtime inputs must reject even on the duplicate fast path.
      expect(() => f.bus.settleAction(f.task.id, invalid as unknown as ActionReceipt)).toThrow();
      expect({
        control: f.control(),
        watermark: f.store.watermarks,
        raw: rawJournal(f.path),
      }).toEqual(before);
    }
  },
);

it("a definitive late native result clears only action occupancy, not cancellation or acceptance", async () => {
  const f = fixture();
  f.execute.mockResolvedValue(nativeResult({ outcome: "unknown", exitCode: null, timedOut: true }));
  await f.run();
  f.bus.requestCancel(f.task.id, "fixture cancel");
  const definitive = {
    ...f.receipt(),
    outcome: "succeeded" as const,
    process: processInfo(nativeResult()),
  };
  f.bus.settleAction(f.task.id, definitive);
  expect(f.control()).toMatchObject({
    cancel: { reason: "fixture cancel" },
    blocked: { reason: "unknown" },
    receipt: definitive,
  });
  expect(f.control()?.activeAction).toBeUndefined();
  expect(() => f.bus.assertExecution(f.task.id, "worker", 1)).toThrow(BusError);
  expect(f.bus.taskGet(f.task.id).task.acceptanceMet).toBe(false);
});

it("journal keeps each actual command's metadata when the task's latest receipt changes", async () => {
  const f = fixture();
  await f.run();
  const first = f.control()?.receipt;
  f.execute.mockResolvedValue(nativeResult({ exitCode: 2, outcome: "failed", isError: true }));
  await f.run("hook");
  const rows = f.store.readJournal(1, 1024).filter((row) => row.command === "action.settle");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.facts[0]).toMatchObject({
    set: { execution: { receipt: { ...first, process: processInfo(nativeResult()) } } },
  });
  expect(rows[1]?.facts[0]).toMatchObject({
    set: { execution: { receipt: { process: processInfo(nativeResult({ exitCode: 2 })) } } },
  });
});

it.each([false, true])(
  "restart keeps original journal bytes and optional metadata native=%s",
  async (native) => {
    const f = fixture();
    if (native) await f.run();
    else {
      const identity = {
        actionId: "legacy",
        agentId: "worker",
        generation: 1,
        fingerprint: "a".repeat(64),
      };
      f.bus.beginAction(
        f.task.id,
        { ...identity, kind: "bash", resources: [{ kind: "global" }] },
        { kind: "policy" },
      );
      f.bus.settleAction(f.task.id, { ...identity, outcome: "succeeded" });
    }
    const original = rawJournal(f.path),
      receipt = f.control()?.receipt;
    f.original.getExecution().close();
    f.store.close();
    const reopened = new TaskStore(f.path);
    stores.push(reopened);
    const restored = new PheromoneBus(f.clock, { store: reopened });
    expect(restored.executionControl(f.task.id)?.receipt).toEqual(receipt);
    expect(rawJournal(f.path).slice(0, original.length)).toEqual(original);
    if (!native)
      expect(restored.executionControl(f.task.id)?.receipt).not.toHaveProperty("process");
  },
);

it.each(["bash", "hook"] as const)(
  "a late native SQLite fault rolls back the %s receipt and keeps the original storage cause",
  async (kind) => {
    const f = fixture();
    let before: ReturnType<typeof f.control>, watermark: TaskStore["watermarks"] | undefined;
    f.execute.mockImplementation(async (_command, options) => {
      options.beforeSpawn?.();
      before = f.control();
      watermark = f.store.watermarks;
      const db = new DatabaseSync(f.path);
      try {
        db.exec(
          "CREATE TRIGGER fail_receipt BEFORE UPDATE ON meta WHEN EXISTS (SELECT 1 FROM journal WHERE command='action.settle') BEGIN SELECT RAISE(ABORT, 'receipt fault'); END;",
        );
      } finally {
        db.close();
      }
      return nativeResult();
    });
    const listener = vi.fn();
    f.bus.subscribe(undefined, listener);
    let failure: unknown;
    try {
      await f.run(kind);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(BusStorageError);
    expect((failure as BusStorageError).cause).toMatchObject({
      cause: { message: "receipt fault" },
    });
    expect(f.control()).toEqual(before);
    expect(f.control()?.activeAction?.kind).toBe(kind);
    expect(f.store.watermarks).toEqual(watermark);
    expect(f.store.readJournal(1, 1024).some((row) => row.command === "action.settle")).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(() => f.bus.assertExecution(f.task.id, "worker", 1)).toThrow(failure as BusStorageError);
  },
);
