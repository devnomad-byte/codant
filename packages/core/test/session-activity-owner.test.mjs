// DDD33 S1a: actual Supervisor code, RAM-only execution/history/bus boundaries.
// Reads source + installed compiler only. No filesystem cleanup, child process, model or native IO.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { afterEach, beforeEach } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
assert.equal(ts.version, "5.9.3");
const source = readFileSync(
  new URL("../src/ant/session-turn-supervisor.ts", import.meta.url),
  "utf8",
);
const code = ts.transpileModule(source, {
  fileName: "session-turn-supervisor.ts",
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
}).outputText;
const deny = () => {
  throw new Error("Unexpected external operation in S1a fixture");
};
class ConfigError extends Error {}
class BusStorageError extends Error {}
class MemoryAntibodyBindingError extends Error {}
class SessionTaskAlreadyAccepted extends Error {}
const fixtures = new Set(),
  retained = new Set(),
  byBus = new WeakMap();
beforeEach(() => assert.equal(retained.size, 0, "An unexpected original RAM graph is retained"));
afterEach(() => {
  for (const graph of fixtures) if (!graph.verified) retained.add(graph);
  for (const graph of fixtures) if (graph.verified) fixtures.delete(graph);
});
class ExecutionLease {
  constructor(deps) {
    this.deps = deps;
    this.signal = deps.signal;
    this.closed = false;
    byBus.get(deps.bus).leases.push(this);
  }
  get taskId() {
    return this.deps.taskId;
  }
  get generation() {
    return this.deps.generation;
  }
  assertCurrent() {
    this.signal.throwIfAborted();
    if (this.closed) throw new Error("closed lease");
  }
  assertFor(bus, taskId, agentId, generation) {
    assert.equal(bus, this.deps.bus);
    assert.equal(taskId, this.deps.taskId);
    assert.equal(agentId, this.deps.agentId);
    assert.equal(generation, this.deps.generation);
    this.assertCurrent();
  }
  close() {
    this.closed = true;
  }
}
const imports = new Map([
  ["../bus/command-draft.js", { BusStorageError }],
  [
    "../bus/task-permission-ceiling.js",
    { taskPermissionCeilingSchema: { parse: (value) => value } },
  ],
  ["../memory/antibody-source.js", { MemoryAntibodyBindingError }],
  ["../model/types.js", { ConfigError }],
  ["./execution-lease.js", { ExecutionLease }],
  [
    "./session-guidance-history.js",
    {
      SessionGuidanceHistory: function () {
        return { prepare: deny, apply: deny, reconcile: deny };
      },
      hasPendingSessionGuidance: (entry) => {
        assert.notEqual(entry.scout.supportsGuidance, true);
        return false;
      },
    },
  ],
  ["./session-user-file-input.js", { recordSessionUserFiles: deny }],
  ["./write-domain.js", { captureWriteRoot: () => ({ path: "RAM", key: "RAM", entity: "RAM" }) }],
  ["./history-manager.js", { appendSessionHistory: deny, envelope: deny }],
  [
    "./image-files.js",
    {
      ImageFiles: function () {
        deny();
      },
    },
  ],
  ["node:crypto", { randomUUID: deny }],
  ["../context/file-attachment-schema.js", { fileAttachmentFactSchema: { parse: deny } }],
  [
    "./session-file-history.js",
    {
      appendSessionFileAttachments: deny,
      captureSessionFileInput: deny,
      failSessionFileInput: deny,
      hasPendingSessionFileInput: () => false,
    },
  ],
  ["./session-file-reader.js", { readSessionFileReferences: deny }],
  [
    "./session-submissions.js",
    {
      SessionTaskAlreadyAccepted,
      sessionTaskReceipt: (submission, task) => ({
        status: "accepted",
        sessionId: submission.sessionId,
        submissionId: submission.submissionId,
        taskId: task.id,
        rootTaskId: task.id,
        createdAt: 0,
      }),
    },
  ],
  ["./session-message.js", { runSessionMessage: deny }],
]);
const context = createContext(
  { AbortController, AbortSignal, Error, TypeError, AggregateError },
  {
    codeGeneration: { strings: false, wasm: false },
  },
);
const module = new SourceTextModule(code, {
  context,
  identifier: "actual-session-turn-supervisor",
  importModuleDynamically: deny,
});
const modules = new Map();
for (const name of ["session-history-identity", "session-guidance"]) {
  const text = readFileSync(new URL(`../src/ant/${name}.ts`, import.meta.url), "utf8");
  modules.set(
    "./" + name + ".js",
    new SourceTextModule(
      ts.transpileModule(text, {
        fileName: name + ".ts",
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      { context, identifier: name, importModuleDynamically: deny },
    ),
  );
}
await module.link((specifier) => {
  if (modules.has(specifier)) return modules.get(specifier);
  const exports = imports.get(specifier);
  assert.ok(exports, "Unexpected production dependency: " + specifier);
  return new SyntheticModule(
    Object.keys(exports),
    function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    },
    { context },
  );
});
await module.evaluate({ timeout: 1000 });
const { SessionTurnSupervisor } = module.namespace;
const gate = (own) => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise: own(promise, "original RAM gate"), resolve };
};
const flush = async () => {
  for (let n = 0; n < 8; n++) await Promise.resolve();
};
function fixture(options = {}) {
  const graph = { jobs: new Map(), capturedTurns: new Map(), leases: [], verified: false };
  fixtures.add(graph);
  const expectedCauses = new Set();
  const own = (original, label) => {
    if (graph.jobs.has(original)) return original;
    const job = { original, label, status: "pending", reason: undefined };
    graph.jobs.set(original, job);
    job.observer = original.then(
      () => {
        job.status = "fulfilled";
      },
      (reason) => {
        job.status = "rejected";
        job.reason = reason;
      },
    );
    return original;
  };
  const acknowledge = (original) => {
    const job = graph.jobs.get(original);
    assert.equal(job.status, "rejected");
    expectedCauses.add(job.reason);
  };
  const rejects = async (original, expected) => {
    own(original, "expected rejection");
    await own(assert.rejects(original, expected), "rejection assertion");
    acknowledge(original);
  };
  let counter = 0,
    current;
  const state = {
    cancelled: [],
    notified: [],
    settled: [],
    notifications: [],
    resourcesPending: false,
    cancelError: undefined,
  };
  const bus = {
    submit() {
      current = { id: "task-" + ++counter, status: "pending" };
      return current;
    },
    acceptSessionSubmission() {
      return { task: this.submit(), created: true };
    },
    claim() {
      current.status = "running";
      return { generation: counter };
    },
    requestCancel(taskId) {
      if (state.cancelError) throw state.cancelError;
      state.cancelled.push(taskId);
    },
    complete() {
      current.status = "completed";
    },
    appendEvidence() {},
    state() {
      return { tasks: [current] };
    },
    executionSnapshot() {
      return { status: current.status, lease: { agentId: "ant", generation: counter } };
    },
    cancel() {
      current.status = "cancelled";
    },
    fail() {
      current.status = "failed";
    },
  };
  const entry = {
    session: { id: "session", history: [], workspaceRoot: "RAM" },
    scout: { id: "ant" },
    rootTaskIds: new Set(),
  };
  byBus.set(bus, graph);
  const supervisor = new SessionTurnSupervisor(
    {
      bus,
      onTaskCancel: (id) => state.notified.push(id),
      ...(options.beforeTaskComplete ? { beforeTaskComplete: options.beforeTaskComplete } : {}),
    },
    new AbortController().signal,
    (error) => {
      throw error;
    },
    () => own(Promise.resolve(), "RAM settleHistory"),
    () => {
      if (state.resourcesPending) throw new ConfigError("physical resource pending");
    },
    (currentEntry) => {
      const activity = supervisor.activity(currentEntry);
      state.notifications.push({ entry: currentEntry, activity });
      const taskId = currentEntry.session.taskId;
      if (taskId === undefined || graph.capturedTurns.has(taskId)) return;
      const captured = supervisor.captureTask(taskId);
      assert.ok(captured);
      graph.capturedTurns.set(taskId, captured);
      own(captured.done, "original turn done");
      own(
        captured.done.then(() => state.settled.push("settled")),
        "physical settled observer",
      );
    },
    {},
    () => undefined,
    {},
  );
  const actualRun = supervisor.run;
  supervisor.run = (...args) => own(actualRun.apply(supervisor, args), "original run");
  Object.assign(graph, { supervisor, entry, state, bus });
  return {
    supervisor,
    entry,
    state,
    bus,
    own,
    acknowledge,
    rejects,
    observeQueue: (ops) => {
      graph.ops = ops;
      const admit = ops.admit;
      ops.admit = function (...args) {
        const node = admit.apply(this, args);
        own(node.result, "original queued result");
        own(node.done, "original queued done");
        return node;
      };
    },
    verify: async () => {
      await own(flush(), "finite original microtask observation");
      for (const job of graph.jobs.values()) {
        assert.notEqual(job.status, "pending", job.label);
        if (job.status === "rejected") assert.ok(expectedCauses.has(job.reason), job.label);
      }
      await Promise.all([...graph.jobs.values()].map((job) => job.observer));
      assert.equal(supervisor.hasActiveWork, false);
      assert.equal(state.resourcesPending, false);
      assert.ok(graph.leases.every((lease) => lease.closed));
      assert.ok(state.notifications.every((value) => value.entry === entry));
      if (graph.ops) {
        assert.equal(graph.ops.active, 0);
        assert.equal(graph.ops.hasQueued("session"), false);
      }
      graph.verified = true;
    },
  };
}

test("S1a targets the captured turn; stale identities cannot cancel the next turn", async () => {
  const f = fixture(),
    first = gate(f.own);
  const a = f.supervisor.run(f.entry, () => first.promise);
  await flush();
  const original = f.supervisor.activity(f.entry);
  assert.equal(original.phase, "running");
  assert.equal(original.kind, "message");
  assert.equal(original.origin, "session");
  assert.ok(Object.isFrozen(original.identity));
  const identity = { ...original.identity };
  for (const patch of [
    { sessionId: "other" },
    { taskId: "other" },
    { agentId: "other" },
    { generation: 99 },
  ])
    assert.throws(
      () => f.supervisor.interruptExpected(f.entry, { ...identity, ...patch }),
      /目标轮次/,
    );
  assert.equal(f.state.cancelled.length, 0);
  const heldController = f.entry.turnController;
  f.entry.turnController = new AbortController();
  assert.equal(f.supervisor.activity(f.entry).phase, "unavailable");
  assert.throws(() => f.supervisor.interruptExpected(f.entry, identity), /目标轮次/);
  f.entry.turnController = heldController;
  first.resolve("A");
  assert.equal(await a, "A");
  assert.equal(f.supervisor.activity(f.entry), undefined);

  const second = gate(f.own),
    b = f.supervisor.run(f.entry, () => second.promise);
  await flush();
  assert.throws(() => f.supervisor.interruptExpected(f.entry, identity), /目标轮次/);
  assert.equal(f.entry.turnController.signal.aborted, false);
  assert.equal(f.state.cancelled.length, 0);
  second.resolve("B");
  assert.equal(await b, "B");
  await f.verify();
});

test("S1a cancellation ACK retains original done until pending physical resources settle", async () => {
  const f = fixture(),
    work = gate(f.own);
  const originalWork = f.supervisor.run(f.entry, () => work.promise);
  const outcome = f.own(
    originalWork.then(
      (value) => ({ value }),
      (error) => ({ error }),
    ),
    "cancellation outcome",
  );
  await flush();
  const identity = f.supervisor.activity(f.entry).identity;
  const original = f.supervisor.captureTask(identity.taskId);
  f.state.resourcesPending = true;
  const interrupted = f.supervisor.interruptExpected(f.entry, identity);
  assert.equal(interrupted.done, original.done);
  assert.deepEqual(f.state.cancelled, [identity.taskId]);
  assert.deepEqual(f.state.notified, [identity.taskId]);
  assert.equal(f.supervisor.activity(f.entry).phase, "stopping");
  let physicallyDone = false;
  f.own(
    interrupted.done.then(() => {
      physicallyDone = true;
    }),
    "physical done observer",
  );
  await flush();
  assert.equal(physicallyDone, false);
  work.resolve("partial result");
  assert.match(String((await outcome).error), /physical resource pending/);
  assert.equal(f.supervisor.activity(f.entry).phase, "settling");
  assert.equal(physicallyDone, false);
  assert.throws(() => f.supervisor.assertReady(f.entry), /尚未收束/);
  assert.throws(() => f.supervisor.interruptExpected(f.entry, identity), /目标轮次/);
  assert.equal(f.supervisor.settleReturned(f.entry).length, 1);
  f.state.resourcesPending = false;
  assert.equal(f.supervisor.settleReturned(f.entry).length, 0);
  const done = await interrupted.done;
  assert.equal(done.agentId, "ant");
  assert.equal(done.generation, 1);
  assert.equal(physicallyDone, true);
  assert.equal(f.supervisor.activity(f.entry), undefined);
  assert.deepEqual(f.state.settled, ["settled"]);
  assert.deepEqual(
    f.state.notifications.map((value) => value.activity?.phase),
    ["preparing", "running", "stopping", "settling", undefined],
  );
  f.acknowledge(originalWork);
  await f.verify();
});

test("S1a preparing identity is unavailable, compact kind is preserved, failed cancel has no false ACK", async () => {
  const f = fixture(),
    work = gate(f.own);
  let preparing;
  const submission = { sessionId: "session", submissionId: "submission", kind: "message" };
  const pending = f.supervisor.run(
    f.entry,
    () => work.promise,
    "compact",
    submission,
    () => {
      preparing = f.supervisor.activity(f.entry);
    },
  );
  await flush();
  assert.equal(preparing.phase, "preparing");
  assert.equal(preparing.identity, undefined);
  assert.equal(f.supervisor.activity(f.entry).kind, "compact");
  const identity = f.supervisor.activity(f.entry).identity;
  f.state.cancelError = new ConfigError("cancel rejected");
  assert.throws(() => f.supervisor.interruptExpected(f.entry, identity), /cancel rejected/);
  assert.equal(f.entry.turnController.signal.aborted, false);
  assert.equal(f.state.cancelled.length, 0);
  assert.equal(f.state.notified.length, 0);
  work.resolve("compact kept");
  assert.equal(await pending, "compact kept");
  await f.verify();
});

async function loadQueue() {
  const raw = readFileSync(new URL("../src/ant/session-operations.ts", import.meta.url), "utf8");
  const output = ts.transpileModule(raw, {
    fileName: "session-operations.ts",
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const queueContext = createContext(
    { queueMicrotask },
    {
      codeGeneration: { strings: false, wasm: false },
    },
  );
  const queueModule = new SourceTextModule(output, {
    context: queueContext,
    importModuleDynamically: deny,
  });
  await queueModule.link(deny);
  await queueModule.evaluate({ timeout: 1000 });
  return queueModule.namespace;
}

test("S1b original Supervisor physical gate protects the next ordinary queued operation", async () => {
  const { SessionOperations } = await loadQueue();
  const f = fixture(),
    work = gate(f.own),
    order = [];
  const ops = new SessionOperations(
    new AbortController().signal,
    () => {},
    (id) => f.supervisor.completionFor(id),
  );
  f.state.resourcesPending = true;
  f.observeQueue(ops);
  const a = ops.enqueue("session", () => f.supervisor.run(f.entry, () => work.promise));
  const rejected = f.own(
    a.catch((error) => error),
    "queued rejection view",
  );
  const b = ops.enqueue("session", () => {
    order.push("B");
    return f.supervisor.run(f.entry, async () => "B");
  });
  await flush();
  work.resolve("A");
  assert.match(String(await rejected), /physical resource pending/);
  await flush();
  assert.deepEqual(order, []);
  assert.equal(f.supervisor.activity(f.entry).phase, "settling");
  assert.equal(ops.hasQueued("session"), true);
  f.state.resourcesPending = false;
  assert.equal(f.supervisor.settleReturned(f.entry).length, 0);
  assert.equal(await b, "B");
  await ops.drain();
  assert.deepEqual(order, ["B"]);
  f.acknowledge(a);
  assert.equal(f.supervisor.activity(f.entry), undefined);
  await f.verify();
});

test("S1b shutdown business drain permits resource recovery before original physical drain", async () => {
  const { SessionOperations } = await loadQueue();
  const f = fixture(),
    shutdown = new AbortController();
  const ops = new SessionOperations(
    shutdown.signal,
    () => {},
    (id) => f.supervisor.completionFor(id),
  );
  f.state.resourcesPending = true;
  f.observeQueue(ops);
  await f.rejects(
    ops.enqueue("session", () => f.supervisor.run(f.entry, async () => "A")),
    /physical resource pending/,
  );
  shutdown.abort(new Error("shutdown"));
  ops.stopPending();
  await ops.drainBusiness();
  assert.equal(f.supervisor.activity(f.entry).phase, "settling");
  assert.equal(ops.hasQueued("session"), true);
  f.state.resourcesPending = false;
  assert.equal(f.supervisor.settleReturned(f.entry).length, 0);
  await ops.drain();
  assert.equal(ops.hasQueued("session"), false);
  await f.verify();
});
