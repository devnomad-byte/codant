// Actual SqliteRuntime and TaskStore source, loaded through the fixed source VM.
// The loader reads only source/compiler dependencies. All SQLite, TaskStore FS,
// timers and external ports below are RAM substitutes; no files, sockets, native
// databases, commands or cleanup are created by these tests.
import assert from "node:assert/strict";
import test from "node:test";

import { createSourceLoader, sourceUrl } from "../../api/test/fixtures/source-vm.mjs";

function capture(operation) {
  try {
    operation();
  } catch (error) {
    return error;
  }
  assert.fail("expected the original runtime guard to reject");
}

async function fixture(version, failure = {}) {
  const calls = { construct: [], open: 0, prepare: 0, read: 0, close: 0, fs: [], require: [] };
  class MemoryDatabase {
    isOpen = false;
    constructor(path, options) {
      calls.construct.push(path);
      assert.equal(path, ":memory:", "no disk database is allowed in this fixture");
      assert.equal(options.open, false, "the probe must be owned before native open");
      assert.equal(options.allowExtension, false);
    }
    open() {
      calls.open++;
      this.isOpen = true;
      if (failure.open) throw failure.open;
    }
    prepare(sql) {
      calls.prepare++;
      assert.equal(sql, "SELECT sqlite_version() AS version");
      return {
        get() {
          calls.read++;
          if (failure.read) throw failure.read;
          return { version };
        },
      };
    }
    close() {
      calls.close++;
      if (failure.close) throw failure.close;
      if (failure.missingState) delete this.isOpen;
      else if (failure.undefinedState) this.isOpen = undefined;
      else if (!failure.remainsOpen) this.isOpen = false;
    }
  }
  const outside = (name) => () => {
    calls.fs.push(name);
    assert.fail(`TaskStore reached forbidden ${name}`);
  };
  const denied = () => assert.fail("unsupported TaskStore operation in guard fixture");
  const ports = new Map([
    [
      "node:module",
      {
        createRequire: (source) => {
          calls.require.push(source);
          assert.equal(source, sourceUrl("core/sqlite-runtime"));
          return (name) => {
            assert.equal(name, "node:sqlite");
            return { DatabaseSync: MemoryDatabase };
          };
        },
      },
    ],
    [
      "node:fs",
      {
        closeSync: outside("closeSync"),
        constants: Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 0 }),
        fstatSync: outside("fstatSync"),
        lstatSync: outside("lstatSync"),
        openSync: outside("openSync"),
        readSync: outside("readSync"),
        statSync: outside("statSync"),
      },
    ],
    [
      sourceUrl("core/bus/task-store-path-win32"),
      { inspectWindowsTaskStorePath: outside("inspectWindowsTaskStorePath") },
    ],
    [
      sourceUrl("core/bus/task-store-schema"),
      {
        inspectTaskStore: denied,
        inspectTaskStoreLayout: denied,
        readWatermarks: denied,
        TASK_STORE_DDL: "RAM-ONLY",
      },
    ],
    [sourceUrl("core/bus/audit-event"), { parseAuditEnvelope: denied }],
    [
      sourceUrl("core/bus/journal"),
      { encodeFacts: denied, parseFactBatch: denied, projectFacts: denied },
    ],
    [sourceUrl("core/bus/delegation-facts"), { validateDelegationCommandFacts: denied }],
    [sourceUrl("core/bus/session-submission"), { validateSessionSubmissionBatch: denied }],
    [
      sourceUrl("core/bus/task-store-read"),
      {
        getProjection: denied,
        projectionTables: {},
        readEvents: denied,
        readJournal: denied,
        scanProjections: denied,
      },
    ],
  ]);
  const loader = createSourceLoader();
  const entry = await loader.sourceGraph(
    [
      ["SqliteRuntime", "core/sqlite-runtime"],
      ["SqliteRuntimeError", "core/sqlite-runtime"],
      ["TaskStore", "core/bus/task-store"],
      ["TaskStoreRuntimeError", "core/bus/task-store"],
    ],
    ports,
  );
  return { ...entry, calls };
}

test("SQLite runtime rejects old and unknown versions before any TaskStore path access", async () => {
  for (const [version, reason] of [
    ["3.53.1", "outdated"],
    ["3.53.3", "outdated"],
    ["3.53", "unverified"],
    [undefined, "unverified"],
  ]) {
    const f = await fixture(version);
    const error = capture(() => new f.TaskStore("/RAM-only/task-state.sqlite"));
    assert.ok(error instanceof f.TaskStoreRuntimeError);
    assert.ok(error.cause instanceof f.SqliteRuntimeError);
    assert.equal(error.cause.reason, reason, String(version));
    assert.equal(
      capture(() => error.cause.owner.assertAvailable()),
      error.cause,
    );
    error.cause.owner.assertClosed();
    error.owner.close();
    assert.deepEqual(f.calls.construct, [":memory:"]);
    assert.equal(f.calls.open, 1);
    assert.equal(f.calls.read, 1);
    assert.equal(f.calls.close, 1);
    assert.deepEqual(f.calls.fs, []);
    assert.deepEqual(f.calls.require, [sourceUrl("core/sqlite-runtime")]);
  }
});

test("SQLite runtime accepts supported versions after exactly one confirmed memory close", async () => {
  for (const version of ["3.53.4", "3.54.1"]) {
    const f = await fixture(version),
      runtime = new f.SqliteRuntime();
    runtime.assertAvailable();
    runtime.assertAvailable();
    runtime.assertClosed();
    assert.deepEqual(f.calls.construct, [":memory:"]);
    assert.equal(f.calls.close, 1);
    assert.deepEqual(f.calls.fs, []);
  }
});

test("probe errors keep the original failure and never inspect the task store", async () => {
  const readError = new Error("RAM SQLite version read failed"),
    f = await fixture("3.53.4", { read: readError });
  const error = capture(() => new f.TaskStore("/RAM-only/task-state.sqlite"));
  assert.ok(error instanceof f.TaskStoreRuntimeError);
  assert.ok(error.cause instanceof f.SqliteRuntimeError);
  assert.equal(error.cause.reason, "unverified");
  assert.equal(error.cause.cause, readError);
  assert.equal(
    capture(() => error.cause.owner.assertAvailable()),
    error.cause,
  );
  error.owner.close();
  assert.deepEqual(f.calls.construct, [":memory:"]);
  assert.equal(f.calls.close, 1);
  assert.deepEqual(f.calls.fs, []);
});

test("unconfirmed probe close retains the TaskStore owner and never retries the native close", async () => {
  for (const failure of [
    { close: new Error("RAM SQLite close failed") },
    { remainsOpen: true },
    { missingState: true },
    { undefinedState: true },
  ]) {
    const f = await fixture("3.53.4", failure);
    const error = capture(() => new f.TaskStore("/RAM-only/task-state.sqlite"));
    assert.ok(error instanceof f.TaskStoreRuntimeError);
    assert.ok(error.cause instanceof f.SqliteRuntimeError);
    assert.equal(error.cause.reason, "unverified");
    if (failure.close) assert.equal(error.cause.cause, failure.close);
    const closeFailure = capture(() => error.owner.close());
    assert.ok(closeFailure instanceof f.SqliteRuntimeError);
    assert.equal(closeFailure.owner, error.cause.owner);
    assert.equal(closeFailure.cause, error.cause);
    const repeated = capture(() => error.owner.close());
    assert.equal(repeated.owner, error.cause.owner);
    assert.equal(repeated.cause, error.cause);
    assert.equal(
      capture(() => error.cause.owner.assertAvailable()),
      error.cause,
    );
    assert.deepEqual(f.calls.construct, [":memory:"]);
    assert.equal(f.calls.close, 1);
    assert.deepEqual(f.calls.fs, []);
    assert.deepEqual(f.calls.require, [sourceUrl("core/sqlite-runtime")]);
  }
});

test("stopped runtime cannot reopen a probe and retains any unconfirmed original close", async () => {
  const f = await fixture("3.53.4"),
    unopened = new f.SqliteRuntime();
  unopened.stop();
  const rejected = capture(() => unopened.assertAvailable());
  assert.ok(rejected instanceof f.SqliteRuntimeError);
  assert.equal(rejected.owner, unopened);
  assert.equal(rejected.reason, "unverified");
  assert.deepEqual(f.calls.construct, []);
  assert.equal(f.calls.close, 0);

  const available = new f.SqliteRuntime();
  available.assertAvailable();
  available.stop();
  const rejectedAfterCheck = capture(() => available.assertAvailable());
  assert.ok(rejectedAfterCheck instanceof f.SqliteRuntimeError);
  assert.equal(rejectedAfterCheck.owner, available);
  assert.equal(f.calls.construct.length, 1);
  assert.equal(f.calls.close, 1);

  const closeError = new Error("RAM SQLite original close failed"),
    g = await fixture("3.53.4", { close: closeError }),
    retained = new g.SqliteRuntime();
  const first = capture(() => retained.assertAvailable());
  assert.ok(first instanceof g.SqliteRuntimeError);
  assert.equal(first.cause, closeError);
  for (let i = 0; i < 2; i++) {
    const stopFailure = capture(() => retained.stop());
    assert.ok(stopFailure instanceof g.SqliteRuntimeError);
    assert.equal(stopFailure.owner, retained);
    assert.equal(stopFailure.cause, first);
  }
  assert.equal(
    capture(() => retained.assertAvailable()),
    first,
  );
  assert.equal(g.calls.construct.length, 1);
  assert.equal(g.calls.close, 1);
  assert.deepEqual(f.calls.fs, []);
  assert.deepEqual(g.calls.fs, []);
});
