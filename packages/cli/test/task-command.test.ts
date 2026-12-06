import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { taskInspectResponseSchema } from "@codant/api/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  ensure: vi.fn<() => Promise<string>>(),
  request: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  query: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  denied: [] as Error[],
  deny: (): never => {
    const error = new Error("Unexpected external IO in task command fixture");
    calls.denied.push(error);
    throw error;
  },
}));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: () => own(calls.ensure()) }));
vi.mock("@codant/api/client", () => ({
  requestTask: (...args: unknown[]) => own(calls.request(...args)),
  requestTaskQuery: (...args: unknown[]) => own(calls.query(...args)),
  requestHuntQuery: calls.deny,
  requestTaskHistoryQuery: calls.deny,
  requestTaskChangeQuery: calls.deny,
}));
vi.mock("node:fs/promises", () => ({ readFile: calls.deny }));
vi.mock("node:child_process", () => ({
  spawn: calls.deny,
  spawnSync: calls.deny,
  exec: calls.deny,
  execSync: calls.deny,
  execFile: calls.deny,
  execFileSync: calls.deny,
  fork: calls.deny,
}));
const originalArgv = process.argv;
const originalExitCode = process.exitCode;
let stdout: string;
let stderr: string;
let heldWrite: ((error?: Error) => void) | undefined;
let hold: boolean;
let closingFixture: boolean;
let outputEvents: EventEmitter;
let diagnosticEvents: EventEmitter;
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
const writes: {
  stream: "stdout" | "stderr";
  complete(error?: Error): void;
  acknowledged: Promise<void>;
  done: boolean;
  calls: number;
  error?: Error;
}[] = [];
let retained: AggregateError | undefined;

function own<T>(original: Promise<T>): Promise<T> {
  const operation: (typeof operations)[number] = { original };
  operations.push(operation);
  void original.then(
    (value) => {
      operation.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      operation.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function acceptedWrite(
  stream: "stdout" | "stderr",
  callback: (error?: Error | null) => void,
): (error?: Error) => void {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const acknowledged = own(
    new Promise<void>((done, failed) => {
      resolve = done;
      reject = failed;
    }),
  );
  const write: (typeof writes)[number] = {
    stream,
    acknowledged,
    done: false,
    calls: 0,
    complete: (error) => {
      if (write.done) throw new Error("Original write callback was completed twice");
      write.done = true;
      write.calls += 1;
      if (error !== undefined) write.error = error;
      try {
        callback(error);
        resolve();
      } catch (failure) {
        reject(failure);
        throw failure;
      }
    },
  };
  writes.push(write);
  return write.complete;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(operations.length + writes.length + calls.denied.length).toBe(0);
  vi.resetModules();
  calls.ensure.mockReset().mockResolvedValue("ready");
  calls.request.mockReset().mockImplementation(calls.deny);
  calls.query.mockReset().mockImplementation(calls.deny);
  const root = resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "task-command-ram");
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", resolve(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", resolve(root, "auth.toml"));
  vi.stubGlobal("fetch", calls.deny);
  stdout = "";
  stderr = "";
  hold = false;
  closingFixture = false;
  heldWrite = undefined;
  process.exitCode = undefined;
  outputEvents = new EventEmitter();
  diagnosticEvents = new EventEmitter();
  vi.spyOn(process.stdout, "once").mockImplementation((name, listener) => {
    outputEvents.once(name, listener);
    return process.stdout;
  });
  vi.spyOn(process.stdout, "off").mockImplementation((name, listener) => {
    outputEvents.off(name, listener);
    return process.stdout;
  });
  vi.spyOn(process.stderr, "on").mockImplementation((name, listener) => {
    diagnosticEvents.on(name, listener);
    return process.stderr;
  });
  vi.spyOn(process.stderr, "once").mockImplementation((name, listener) => {
    diagnosticEvents.once(name, listener);
    return process.stderr;
  });
  vi.spyOn(process.stderr, "removeListener").mockImplementation((name, listener) => {
    diagnosticEvents.removeListener(name, listener);
    return process.stderr;
  });
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("Unexpected process exit");
  });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    stdout += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    if (complete !== undefined) {
      const original = acceptedWrite("stdout", complete);
      if (hold && !closingFixture) heldWrite = original;
      else original();
    }
    return !hold;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encoding, callback) => {
    stderr += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    if (complete !== undefined) acceptedWrite("stderr", complete)();
    return true;
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  closingFixture = true;
  const failures: unknown[] = [];
  for (const write of writes) {
    if (write.done) continue;
    try {
      write.complete();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const result of await Promise.allSettled(operations.map(({ original }) => original)))
    if (result.status === "rejected") failures.push(result.reason);
  if (writes.some((write) => !write.done || write.calls !== 1))
    failures.push(new Error("Original stdio callback is not acknowledged exactly once"));
  if (operations.some((operation) => operation.outcome === undefined))
    failures.push(new Error("Original import/API/output promise is not settled"));
  if (outputEvents.eventNames().length + diagnosticEvents.eventNames().length !== 0)
    failures.push(new Error("Original output listener is not released"));
  failures.push(...calls.denied);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Task command fixture retains original owners");
    throw retained;
  }
  operations.length = 0;
  writes.length = 0;
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function run(args: string[]): Promise<void> {
  process.argv = [process.execPath, "codant", "task", ...args];
  await own(import("../src/index.js"));
}

it("lists exactly one requested page and preserves its cursor in complete output", async () => {
  calls.request.mockResolvedValue({ data: [], nextCursor: "next-page" });
  await run(["list", "--limit", "2", "--cursor", "previous-page"]);
  expect(calls.request).toHaveBeenCalledExactlyOnceWith("task/list", {
    limit: 2,
    cursor: "previous-page",
  });
  expect(stdout).toMatchInlineSnapshot(`
    "{
      \"data\": [],
      \"nextCursor\": \"next-page\"
    }
    "
  `);
  expect(stderr).toBe("");
});

it("shows the full persisted task identity and failure without resubmitting", async () => {
  const task = {
    id: "full-task-identity",
    rootTaskId: "root",
    logicalTaskId: "full-task-identity",
    titlePreview: "task",
    acceptancePreview: "",
    status: "failed" as const,
    failurePreview: "original failure",
    createdAt: 0,
    updatedAt: 1,
    attempt: 0,
    effective: true,
  };
  const response = taskInspectResponseSchema.parse({
    status: "found",
    source: "task-store-journal",
    version: 1,
    throughSeq: 1,
    fingerprint: "a".repeat(64),
    task,
    children: [],
    childrenComplete: true,
    fullTaskCursor: "opaque-full-task-projection-cursor",
    effectiveDependencies: [],
    dependenciesComplete: true,
    dependencyCount: 0,
    budget: { state: "uninitialized", rootId: "root", source: "root-token-budget", version: 1 },
    live: { source: "cold-unknown", observedAt: 1, owned: false },
    latestDecisions: ["queue", "file", "threshold", "budget"].map((category) => ({
      category,
      state: "unknown",
      reason: "No original decision recorded",
    })),
  });
  calls.query.mockResolvedValue(response);
  await run(["show", task.id]);
  expect(calls.query).toHaveBeenCalledExactlyOnceWith("task/inspect", { taskId: task.id });
  expect(calls.request).not.toHaveBeenCalled();
  expect(JSON.parse(stdout)).toEqual(response);
  expect(stderr).toBe("");
});

it("reports cancellation acceptance and waits for its output callback", async () => {
  calls.request.mockResolvedValue({ ok: true });
  hold = true;
  let done = false;
  const completed = run(["cancel", "full-task-identity"]).then(() => {
    done = true;
  });
  await vi.waitFor(() => expect(calls.request).toHaveBeenCalled());
  expect(done).toBe(false);
  heldWrite?.();
  await completed;
  expect(stdout).toMatchInlineSnapshot(`
    "Cancellation requested: full-task-identity
    Check task state: codant task show full-task-identity
    "
  `);
  expect(process.exit).not.toHaveBeenCalled();
});

it.each([
  ["show"],
  ["show", "--unknown"],
  ["cancel", "--limit"],
  ["cancel", "id", "extra"],
  ["list", "--limit", "101"],
  ["list", "--unknown"],
])("rejects invalid arguments before starting the daemon: %j", async (...args) => {
  await run(args);
  expect(process.exitCode).toBe(1);
  expect(calls.ensure).not.toHaveBeenCalled();
  expect(calls.request).not.toHaveBeenCalled();
  expect(calls.query).not.toHaveBeenCalled();
});

it("does not send a cancellation when daemon startup fails", async () => {
  calls.ensure.mockResolvedValue("failed");
  await run(["cancel", "task"]);
  expect(calls.ensure).toHaveBeenCalledOnce();
  expect(calls.request).not.toHaveBeenCalled();
  expect(calls.query).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it("advertises the actual task entry without starting a daemon", async () => {
  process.argv = [process.execPath, "codant", "--help"];
  await own(import("../src/index.js"));
  expect(stdout).toContain(
    "task list|show|evidence|cancel  Inspect full task pages, evidence or request cancellation",
  );
  expect(calls.ensure).not.toHaveBeenCalled();
});

it.each(["error", "close"])(
  "settles output %s and releases only its owned listeners",
  async (kind) => {
    calls.request.mockResolvedValue({ ok: true });
    hold = true;
    const completed = run(["cancel", "task"]);
    await vi.waitFor(() => expect(heldWrite).toBeTypeOf("function"));
    const sentinel = new Error("output unavailable");
    if (kind === "error") {
      heldWrite?.(sentinel);
      await completed;
      expect(() => outputEvents.emit("error", sentinel)).not.toThrow();
    } else {
      outputEvents.emit("close");
      await completed;
    }
    expect(process.exitCode).toBe(1);
    expect(outputEvents.listenerCount("error")).toBe(0);
    expect(outputEvents.listenerCount("close")).toBe(0);
  },
);
