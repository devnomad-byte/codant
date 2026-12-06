// DDD33 S3a: real submissions, operations and supervisor; external IO and worker are RAM substitutes.
// Host IO only reads these fixed sources and the installed compiler/Zod. No writes or cleanup.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { afterEach, beforeEach } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript"),
  z = require("zod").z;
assert.equal(ts.version, "5.9.3");
const deny = () => {
  throw new Error("Unapproved external operation in S3a fixture");
};
const code = new Map();
for (const name of [
  "./session-submissions.js",
  "./session-operations.js",
  "./session-operation-admission.js",
  "./session-turn-supervisor.js",
  "./session-history-identity.js",
  "./session-guidance.js",
  "../bus/session-submission.js",
  "../bus/task-permission-ceiling.js",
  "../context/file-attachment-schema.js",
]) {
  const path = name.startsWith("./") ? "../src/ant/" + name.slice(2) : "../src/" + name.slice(3);
  code.set(
    name,
    ts.transpileModule(
      readFileSync(new URL(path.replace(/\.js$/, ".ts"), import.meta.url), "utf8"),
      {
        fileName: path.replace(/\.js$/, ".ts"),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      },
    ).outputText,
  );
}
const gate = (own) => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise: own(promise, "original RAM gate"), resolve, reject };
};
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
class ConfigError extends Error {}
class BusStorageError extends Error {}
class MemoryAntibodyBindingError extends Error {}
class ExecutionLease {
  constructor(deps) {
    this.deps = deps;
    this.signal = deps.signal;
    this.closed = false;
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

const fixtures = new Set(),
  retained = new Set(),
  expectedRetained = new Set();
beforeEach(() => assert.equal(retained.size, 0, "An unexpected original RAM graph is retained"));
afterEach(() => {
  for (const graph of fixtures) if (!graph.verified) retained.add(graph);
  for (const graph of fixtures) if (graph.verified) fixtures.delete(graph);
});

async function fixture(options = {}) {
  const graph = {
    jobs: new Map(),
    nodes: new Set(),
    leases: [],
    capturedTurns: new Map(),
    failures: [],
    verified: false,
  };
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
  const watch = (object, names) => {
    for (const name of names) {
      const actual = object[name];
      object[name] = function (...args) {
        return own(actual.apply(this, args), name);
      };
    }
    return object;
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
  const approval = new AsyncLocalStorage(),
    noninteractive = new AsyncLocalStorage();
  const tasks = new Map(),
    submissions = new Map(),
    seen = [];
  const state = { nodes: 0, memory: 0, worker: 0, resourcesPending: false };
  const mark = (event) => seen.push([event, approval.getStore(), noninteractive.getStore()]);
  const bus = {
    findSessionSubmission(input) {
      const task = submissions.get(input.submissionId);
      if (task && JSON.stringify(task.submission) !== JSON.stringify(input))
        throw new ConfigError("Original UUID fingerprint conflict");
      return task;
    },
    acceptSessionSubmission({ sessionSubmission: input }) {
      const found = this.findSessionSubmission(input);
      if (found) return { task: found, created: false };
      const id = `task-${tasks.size + 1}`;
      const task = { id, rootTaskId: id, createdAt: 1000, status: "pending", submission: input };
      tasks.set(id, task);
      submissions.set(input.submissionId, task);
      mark("accepted");
      return { task, created: true };
    },
    claim(id) {
      tasks.get(id).status = "running";
      return { generation: 1 };
    },
    complete(id) {
      tasks.get(id).status = "completed";
    },
    appendEvidence() {},
    state(id) {
      return { tasks: [tasks.get(id)] };
    },
    executionSnapshot(id) {
      return { status: tasks.get(id).status, lease: { agentId: "ant", generation: 1 } };
    },
    cancel(id) {
      tasks.get(id).status = "cancelled";
    },
    fail(id) {
      tasks.get(id).status = "failed";
    },
  };
  const entry = {
    session: { id: "S", history: [], workspaceRoot: "RAM" },
    scout: { id: "ant" },
    rootTaskIds: new Set(),
  };
  const context = createContext(
    { AbortController, AbortSignal, TextEncoder, queueMicrotask, Error, TypeError, AggregateError },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const values = new Map([
    ["zod", { z }],
    ["node:crypto", { createHash, randomUUID }],
    ["../bus/command-draft.js", { BusStorageError }],
    ["../memory/antibody-source.js", { MemoryAntibodyBindingError }],
    ["../model/types.js", { ConfigError }],
    [
      "./execution-lease.js",
      {
        ExecutionLease: class extends ExecutionLease {
          constructor(deps) {
            super(deps);
            graph.leases.push(this);
          }
        },
      },
    ],
    [
      "./session-guidance-history.js",
      {
        SessionGuidanceHistory: function () {
          assert.notEqual(entry.scout.supportsGuidance, true);
          assert.equal(deps.createGuidanceConsumer, undefined);
          return { prepare: deny, apply: deny, reconcile: deny };
        },
        hasPendingSessionGuidance: (original) => {
          assert.equal(original, entry);
          assert.notEqual(entry.scout.supportsGuidance, true);
          return false;
        },
      },
    ],
    ["./session-user-file-input.js", { recordSessionUserFiles: deny }],
    [
      "./write-domain.js",
      {
        captureWriteRoot: () => ({ path: "RAM", key: "RAM", entity: "RAM" }),
        captureWritableTargets: deny,
      },
    ],
    ["./history-manager.js", { appendSessionHistory: async () => mark("history"), envelope: deny }],
    ["./session-history.js", { sessionsDir: () => "RAM" }],
    [
      "./image-files.js",
      {
        ImageFiles: function () {
          deny();
        },
      },
    ],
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
      "./session-message.js",
      {
        runSessionMessage: async (_host, _session, _text, options) => {
          assert.equal(options.files, undefined);
          assert.equal(options.operation, undefined);
          state.workerImages = options.images;
          state.worker++;
          mark("worker");
          return "answer";
        },
      },
    ],
  ]);
  watch(values.get("./history-manager.js"), ["appendSessionHistory"]);
  watch(values.get("./session-message.js"), ["runSessionMessage"]);
  const modules = new Map();
  for (const [name, exports] of values)
    modules.set(
      name,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
        },
        { context },
      ),
    );
  for (const [name, source] of code)
    modules.set(
      name,
      new SourceTextModule(source, { context, identifier: name, importModuleDynamically: deny }),
    );
  for (const name of [
    "./session-submissions.js",
    "./session-operations.js",
    "./session-operation-admission.js",
    "./session-turn-supervisor.js",
  ]) {
    const module = modules.get(name);
    if (module.status === "unlinked")
      await module.link((specifier) => {
        assert.ok(modules.has(specifier), `Unapproved import ${specifier}`);
        return modules.get(specifier);
      });
    await module.evaluate({ timeout: 1000 });
  }
  assert.equal(context.process, undefined);
  assert.equal(context.fetch, undefined);
  assert.equal(context.setTimeout, undefined);
  assert.equal(context.setInterval, undefined);
  const signal = new AbortController();
  const deps = {
    bus,
    onMemoryTaskStarted: async () => {
      state.memory++;
      mark("memory");
    },
  };
  watch(deps, ["onMemoryTaskStarted"]);
  let captureOriginal;
  const turns = watch(
    new (modules.get("./session-turn-supervisor.js").namespace.SessionTurnSupervisor)(
      deps,
      signal.signal,
      deny,
      () => own(Promise.resolve(), "settleHistory"),
      () => {
        if (state.resourcesPending) throw new ConfigError("physical resource pending");
      },
      (current) => {
        const taskId = current.session.taskId;
        if (taskId === undefined) return;
        const captured = captureOriginal(taskId);
        if (captured === undefined) return;
        graph.capturedTurns.set(taskId, captured);
        own(captured.done, "original supervisor done");
      },
      {},
      () => undefined,
      {},
    ),
    ["run", "message"],
  );
  captureOriginal = turns.captureTask.bind(turns);
  const ops = new (modules.get("./session-operations.js").namespace.SessionOperations)(
    signal.signal,
    (cause) => graph.failures.push(cause),
    (id) => turns.completionFor(id),
  );
  const actualAdmit = ops.admit;
  ops.admit = function (...args) {
    const node = actualAdmit.apply(this, args);
    graph.nodes.add(node);
    own(node.result, "original node result");
    own(node.done, "original node done");
    return node;
  };
  watch(ops, ["drain", "own", "recoverBefore"]);
  const admission = watch(
    new (modules.get("./session-operation-admission.js").namespace.SessionOperationAdmission)(
      ops,
      {
        signal: signal.signal,
        entries: new Map([["S", entry]]),
        exits: new Map(),
        closed: () => state.receiverClosed === true,
        assertReady: () => {
          if (state.lifecycleBlocked) throw new ConfigError("RAM lifecycle is unavailable");
        },
        recover: (original, assertCurrent) =>
          own(
            (async () => {
              assert.equal(original, entry);
              assertCurrent();
              assert.equal(state.resourcesPending, false);
              assert.equal(entry.pendingHistory, undefined);
              assert.equal(entry.historyWriter, undefined);
              assertCurrent();
            })(),
            "RAM lifecycle recovery",
          ),
      },
      () => {
        mark("legacyGuard");
        if (state.legacyBlocked) throw new ConfigError("RAM durable queue is paused or unknown");
      },
    ),
    ["restore", "enqueue"],
  );
  const manager = watch(
    new (modules.get("./session-submissions.js").namespace.SessionSubmissions)(
      deps,
      signal.signal,
      (id) => (id === "S" ? entry : undefined),
      () => false,
      options.guarded ? admission.enqueue.bind(admission) : ops.enqueue.bind(ops),
      turns,
      { assertSettled() {} },
      () => own(Promise.resolve(), "confirmHistory"),
      (...args) => {
        state.nodes++;
        return options.guarded ? admission.admit(...args) : ops.admit(...args);
      },
    ),
    ["submit", "send", "refresh"],
  );
  Object.assign(graph, { state, entry, tasks, submissions, bus, turns, ops, admission, manager });
  return {
    own,
    rejects,
    acknowledge,
    retainMissingDone: (node, observer) => {
      assert.ok(graph.nodes.has(node));
      assert.equal(node.state, "blocked");
      assert.equal(graph.jobs.get(node.done).status, "pending");
      assert.equal(graph.jobs.get(observer).status, "pending");
      const rejected = graph.jobs.get(node.result);
      assert.equal(rejected.status, "rejected");
      assert.match(String(rejected.reason), /owner/);
      const task = submissions.get(uuid(6)),
        captured = graph.capturedTurns.get(task.id);
      assert.ok(captured);
      assert.equal(captured.identity.agentId, "ant");
      assert.equal(captured.identity.generation, 1);
      const failure = graph.failures.find((cause) => /后续输入保持阻塞/u.test(String(cause)));
      assert.ok(failure);
      expectedCauses.add(failure);
      graph.expected = { node, observer, task, captured, cause: rejected.reason, failure };
    },
    verify: async () => {
      await own(flush(), "finite original microtask observation");
      const expected = graph.expected;
      for (const job of graph.jobs.values()) {
        const held = job.original === expected?.node.done || job.original === expected?.observer;
        assert.equal(job.status === "pending", held, job.label);
        if (job.status === "rejected") assert.ok(expectedCauses.has(job.reason), job.label);
      }
      await Promise.all(
        [...graph.jobs.values()]
          .filter((job) => job.status !== "pending")
          .map((job) => job.observer),
      );
      for (const failure of graph.failures) assert.ok(expectedCauses.has(failure));
      assert.equal(turns.hasActiveWork, false);
      assert.ok(graph.leases.every((lease) => lease.closed));
      assert.equal(state.resourcesPending, false);
      if (expected) {
        assert.equal(expected.node.state, "blocked");
        assert.equal(submissions.get(uuid(6)), expected.task);
        assert.equal(ops.hasQueued("S"), true);
        expectedRetained.add(graph);
      } else {
        assert.equal(ops.active, 0);
        assert.equal(ops.hasQueued("S"), false);
        assert.ok([...graph.nodes].every((node) => ["settled", "withdrawn"].includes(node.state)));
      }
      graph.verified = true;
    },
    manager,
    ops,
    admission,
    turns,
    state,
    tasks,
    submissions,
    seen,
    mark,
    bus,
    run(owner, interactive, action) {
      return approval.run(owner, () => noninteractive.run(interactive, action));
    },
    input(n, text = "original") {
      return { text, options: { submissionId: uuid(n) } };
    },
  };
}

test("S3a paused lazy admission reserves its UUID; withdrawn and stopped nodes never prepare", async () => {
  const f = await fixture();
  let prepared = 0;
  const prepare = async () => {
    prepared++;
    return f.input(1);
  };
  const first = f.manager.admit("S", uuid(1), prepare, { paused: true });
  assert.throws(() => f.manager.admit("S", uuid(1), prepare), /UUID/);
  await f.rejects(f.manager.submit("S", "original", { submissionId: uuid(1) }), /UUID/);
  await flush();
  assert.equal(prepared, 0);
  assert.equal(f.state.nodes, 1);
  assert.equal(first.withdraw(), true);
  await f.rejects(first.result);
  await first.done;
  const second = f.manager.admit("S", uuid(1), prepare, { paused: true });
  f.ops.stopPending();
  await f.rejects(second.result);
  await second.done;
  assert.equal(prepared, 0);
  assert.equal(f.tasks.size, 0);
  const third = f.manager.admit("S", uuid(1), prepare);
  assert.equal((await third.result).status, "completed");
  await third.done;
  assert.equal(prepared, 1);
  assert.equal(f.tasks.size, 1);
  await f.verify();
});

test("S3a legacy pending and accepted identities share the actual single-node execution path", async () => {
  const f = await fixture();
  const hold = f.ops.admit("S", async () => {}, { paused: true });
  const original = f.manager.submit("S", "original", { submissionId: uuid(2) });
  assert.equal(
    (await f.manager.submit("S", "original", { submissionId: uuid(2) })).status,
    "pending",
  );
  await f.rejects(f.manager.submit("S", "different", { submissionId: uuid(2) }), /UUID/);
  assert.throws(() => f.manager.admit("S", uuid(2), async () => f.input(2)), /UUID/);
  assert.equal(f.state.nodes, 1);
  hold.resume();
  await hold.done;
  const completed = await original;
  assert.equal(completed.status, "completed");
  await f.ops.drain();
  assert.equal(
    (await f.manager.submit("S", "original", { submissionId: uuid(2) })).status,
    "alreadyAccepted",
  );
  const duplicate = f.manager.admit("S", uuid(2), async () => f.input(2));
  assert.equal((await duplicate.result).status, "alreadyAccepted");
  await duplicate.done;
  assert.equal(f.tasks.size, 1);
  assert.equal(f.state.worker, 1);
  await f.verify();
});

test("S3a original provenance and accepted barriers precede worker and preserve both caller contexts", async () => {
  const f = await fixture(),
    dispatch = gate(f.own),
    accepted = gate(f.own);
  let observed;
  const images = [{ mime: "image/png", dataB64: "b3JpZ2luYWw=" }];
  const node = f.run("original", true, () =>
    f.manager.admit(
      "S",
      uuid(3),
      async () => {
        f.mark("prepare");
        const input = f.input(3);
        input.options.images = images;
        input.options.onTaskAccepted = (receipt) => {
          observed = receipt;
          throw new Error("observer only");
        };
        return input;
      },
      {
        paused: true,
        beforeDispatch: async (submission, root) => {
          assert.equal(Object.isFrozen(submission), true);
          assert.throws(() => {
            submission.kind = "parallel";
          }, TypeError);
          f.mark("dispatch");
          assert.equal(root, "RAM");
          assert.equal(submission.submissionId, uuid(3));
          assert.match(submission.requestFingerprint, /^[0-9a-f]{64}$/);
          await dispatch.promise;
        },
        beforeTaskStart: async (receipt) => {
          f.mark("barrier");
          assert.equal(receipt.submissionId, uuid(3));
          await accepted.promise;
        },
        afterSettled: async () => f.mark("clear"),
      },
    ),
  );
  f.run("different", false, () => node.resume());
  await flush();
  assert.equal(f.tasks.size, 0);
  images[0].dataB64 = "Y2hhbmdlZA==";
  images.push({ mime: "image/png", dataB64: "ZXh0cmE=" });
  dispatch.resolve();
  await flush();
  assert.equal(f.tasks.size, 1);
  assert.equal(observed.taskId, "task-1");
  assert.equal(f.state.memory, 0);
  assert.equal(f.state.worker, 0);
  accepted.resolve();
  assert.equal((await node.result).status, "completed");
  await node.done;
  assert.equal(f.state.worker, 1);
  assert.equal(f.state.workerImages.length, 1);
  assert.equal(f.state.workerImages[0].dataB64, "b3JpZ2luYWw=");
  assert.equal(Object.isFrozen(f.state.workerImages), true);
  assert.equal(Object.isFrozen(f.state.workerImages[0]), true);
  assert.equal(f.state.memory, 1);
  assert.ok(f.seen.length > 6);
  assert.ok(f.seen.every(([, owner, mode]) => owner === "original" && mode === true));
  assert.ok(
    f.seen.findIndex(([name]) => name === "barrier") <
      f.seen.findIndex(([name]) => name === "memory"),
  );
  await f.verify();
});

test("S3a missing original done fails before memory or worker and retains the blocked owner", async () => {
  const f = await fixture();
  // RAM fault only at the capture boundary; the real Supervisor still owns the original turn.
  f.turns.captureTask = () => undefined;
  const node = f.manager.admit("S", uuid(6), async () => f.input(6));
  await f.rejects(node.result, /owner/);
  await flush();
  assert.equal(f.state.worker, 0);
  assert.equal(f.state.memory, 0);
  assert.equal(f.submissions.get(uuid(6)).id, "task-1");
  assert.equal(node.state, "blocked");
  let done = false;
  const doneObserver = f.own(
    node.done.then(() => {
      done = true;
    }),
    "missing done observer",
  );
  await flush();
  assert.equal(done, false);
  f.retainMissingDone(node, doneObserver);
  await f.verify();
});

test("S3a rejected acceptance leaves original task queryable and holds the next node until physical settlement", async () => {
  for (const asynchronous of [false, true]) {
    const f = await fixture(),
      receiptGate = asynchronous ? gate(f.own) : undefined;
    let cleared = 0,
      nextPrepared = 0;
    f.state.resourcesPending = true;
    const first = f.manager.admit("S", uuid(4), async () => f.input(4), {
      beforeTaskStart: asynchronous
        ? () => receiptGate.promise
        : () => {
            throw new Error("acceptance unknown");
          },
      afterSettled: async () => {
        cleared++;
      },
    });
    const rejected = f.own(
      first.result.catch((error) => error),
      "rejected acceptance view",
    );
    const next = f.manager.admit("S", uuid(5), async () => {
      nextPrepared++;
      return f.input(5);
    });
    await flush();
    if (asynchronous) receiptGate.reject(new Error("acceptance unknown"));
    assert.match(String(await rejected), /physical resource pending|acceptance unknown/);
    let completed = false;
    f.own(
      first.done.then(() => {
        completed = true;
      }),
      "physical completion observer",
    );
    await flush();
    assert.equal(f.submissions.get(uuid(4)).id, "task-1");
    assert.equal(f.state.memory, 0);
    assert.equal(f.state.worker, 0);
    assert.equal(completed, false);
    assert.equal(cleared, 0);
    assert.equal(nextPrepared, 0);
    f.state.resourcesPending = false;
    assert.equal(f.turns.settleReturned().length, 0);
    await first.done;
    assert.equal(cleared, 1);
    assert.equal((await next.result).status, "completed");
    await next.done;
    assert.equal(f.tasks.size, 2);
    assert.equal(f.state.worker, 1);
    f.acknowledge(first.result);
    if (asynchronous) f.acknowledge(receiptGate.promise);
    await f.verify();
  }
});

test("S3b source captures the original entry witness without admitting work", async () => {
  const f = await fixture();
  const source = f.manager.source("S");
  assert.equal(Object.isFrozen(source), true);
  assert.equal(source.sessionId, "S");
  assert.equal(source.path, "RAM");
  assert.equal(source.key, "RAM");
  assert.equal(source.entity, "RAM");
  assert.throws(() => f.manager.source("other"), /会话不存在/);
  assert.equal(f.state.nodes, 0);
  assert.equal(f.tasks.size, 0);
  assert.equal(f.state.worker, 0);
  await f.verify();
});

test("S3d cold legacy gate rejects admission and same-tick start without consuming its original submission UUID", async () => {
  const f = await fixture({ guarded: true });
  f.state.legacyBlocked = true;
  await f.rejects(f.manager.send("S", "old send", {}), /durable queue/);
  await f.rejects(f.manager.refresh("S"), /durable queue/);
  await f.rejects(f.manager.submit("S", "old submit", { submissionId: uuid(61) }), /durable queue/);
  assert.equal(f.tasks.size, 0);
  assert.equal(f.ops.hasQueued("S"), false);
  assert.equal(f.manager.source("S").sessionId, "S");
  f.state.legacyBlocked = false;
  const original = f.run("owner-A", true, () =>
    f.manager.submit("S", "old submit", { submissionId: uuid(61) }),
  );
  f.state.legacyBlocked = true;
  await f.rejects(original, /durable queue/);
  await flush();
  assert.equal(f.tasks.size, 0);
  assert.equal(f.state.worker, 0);
  assert.ok(
    f.seen
      .filter((row) => row[0] === "legacyGuard")
      .some((row) => row[1] === "owner-A" && row[2] === true),
  );
  const managed = f.manager.admit("S", uuid(61), async () => f.input(61));
  assert.equal((await managed.result).status, "completed");
  await managed.done;
  assert.equal(f.state.worker, 1);
  await f.verify();
});

test("S3d beforeStart failure clears the UUID before its host installs a paused replacement", async () => {
  const f = await fixture({ guarded: true });
  let prepared = 0,
    replacement;
  const first = f.manager.admit(
    "S",
    uuid(62),
    async () => {
      prepared++;
      return f.input(62);
    },
    {
      afterSettled: async () => {
        f.state.lifecycleBlocked = false;
        replacement = f.manager.admit(
          "S",
          uuid(62),
          async () => {
            prepared++;
            return f.input(62);
          },
          { paused: true },
        );
        assert.equal(replacement.prioritize(), true);
      },
    },
  );
  f.state.lifecycleBlocked = true;
  await f.rejects(first.result, /lifecycle/);
  await first.done;
  assert.equal(first.state, "settled");
  assert.equal(replacement.state, "paused");
  assert.equal(prepared, 0);
  assert.equal(f.tasks.size, 0);
  const after = f.manager.admit("S", uuid(63), async () => {
    prepared++;
    return f.input(63);
  });
  await flush();
  assert.equal(prepared, 0);
  assert.equal(replacement.withdraw(), true);
  await f.rejects(replacement.result);
  assert.equal((await after.result).status, "completed");
  await after.done;
  await f.verify();
});

test("S3d restore passes paused business only after the original physical completion", async () => {
  const f = await fixture({ guarded: true });
  const physical = gate(f.own);
  const running = f.ops.admit("S", async () => "business returned", {
    afterSettled: () => physical.promise,
  });
  assert.equal(await running.result, "business returned");
  const paused = f.manager.admit("S", uuid(64), async () => f.input(64), { paused: true });
  f.state.legacyBlocked = true;
  let restored = false;
  const restore = f.run("restore-owner", false, () =>
    f.admission.restore("S", () => {
      restored = true;
      f.mark("restore");
      return "same original session";
    }),
  );
  await flush();
  assert.equal(restored, false);
  assert.equal(f.tasks.size, 0);
  physical.resolve();
  assert.equal(await restore, "same original session");
  assert.equal(paused.state, "paused");
  assert.deepEqual(
    f.seen.find((row) => row[0] === "restore"),
    ["restore", "restore-owner", false],
  );
  assert.equal(f.state.worker, 0);
  assert.equal(paused.withdraw(), true);
  await f.rejects(paused.result);
  await f.verify();
});
