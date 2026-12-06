// Actual runtime, outbox and store source loaded into a finite VM. The only host
// reads are fixed source/compiler dependencies in source-vm. SQLite, workers,
// paths, persistence and timers below are RAM ports: no filesystem writes,
// network, subprocess, native SQLite database, or cleanup operations are used.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { createSourceLoader, sourceUrl } from "./fixtures/source-vm.mjs";

const z = createRequire(import.meta.url)("zod").z;

function fixture(version, failure = {}) {
  const calls = { construct: [], open: 0, prepare: [], get: 0, close: 0, workers: 0 };
  class MemoryDatabase {
    isOpen = false;
    constructor(path, options) {
      calls.construct.push({ path, options });
      assert.equal(path, ":memory:", "the runtime check must never open a disk path");
      assert.equal(options.open, false, "the probe must be owned before opening");
      assert.equal(options.allowExtension, false);
      if (failure.construct) throw failure.construct;
    }
    open() {
      calls.open++;
      this.isOpen = true;
      if (failure.open) throw failure.open;
    }
    prepare(sql) {
      calls.prepare.push(sql);
      assert.equal(sql, "SELECT sqlite_version() AS version");
      if (failure.prepare) throw failure.prepare;
      return {
        get: () => {
          calls.get++;
          if (failure.get) throw failure.get;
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
  class Worker {
    constructor() {
      calls.workers++;
      assert.fail("a rejected runtime must not start a worker");
    }
  }
  const ports = new Map([
    [
      "node:module",
      {
        createRequire: () => (name) => {
          assert.equal(name, "node:sqlite");
          return { DatabaseSync: MemoryDatabase };
        },
      },
    ],
    ["node:worker_threads", { Worker }],
  ]);
  return { calls, ports };
}

function capture(operation) {
  try {
    operation();
  } catch (error) {
    return error;
  }
  assert.fail("the runtime guard should have rejected the operation");
}

async function runtimeFixture(version, failure) {
  const loader = createSourceLoader(),
    state = fixture(version, failure);
  const entry = await loader.sourceGraph(
    [
      ["SqliteOutboxRuntime", "api/sqlite-outbox-runtime"],
      ["SqliteOutboxRuntimeError", "api/sqlite-outbox-contract"],
    ],
    state.ports,
  );
  return { ...state, ...entry, runtime: new entry.SqliteOutboxRuntime() };
}

test("runtime accepts fixed and newer SQLite only after its original memory probe closes", async () => {
  for (const version of ["3.53.4", "3.54.1", "4.0.0"]) {
    const { runtime, calls } = await runtimeFixture(version);
    runtime.assertAvailable();
    runtime.assertAvailable();
    runtime.assertClosed();
    assert.equal(calls.construct.length, 1, version);
    assert.equal(calls.open, 1, version);
    assert.equal(calls.get, 1, version);
    assert.equal(calls.close, 1, version);
    assert.equal(calls.workers, 0, version);
  }
});

test("runtime rejects older and unknown SQLite versions without reopening its probe", async () => {
  for (const [version, reason] of [
    ["3.53.3", "outdated"],
    ["3.53.1", "outdated"],
    ["3.52.99", "outdated"],
    ["3.53", "unverified"],
    ["3.53.4-preview", "unverified"],
    ["3.9007199254740992.4", "unverified"],
    [undefined, "unverified"],
  ]) {
    const { runtime, calls, SqliteOutboxRuntimeError } = await runtimeFixture(version);
    const first = capture(() => runtime.assertAvailable());
    assert.ok(first instanceof SqliteOutboxRuntimeError);
    assert.equal(first.reason, reason, String(version));
    assert.equal(
      capture(() => runtime.assertAvailable()),
      first,
      "preserve original failure",
    );
    runtime.assertClosed();
    assert.equal(calls.construct.length, 1);
    assert.equal(calls.open, 1);
    assert.equal(calls.close, 1);
  }
});

test("runtime retains probe and original failure on read or close errors", async () => {
  for (const phase of ["construct", "open", "prepare"]) {
    const cause = new Error(`RAM SQLite ${phase} failed`),
      f = await runtimeFixture("3.53.4", { [phase]: cause });
    const first = capture(() => f.runtime.assertAvailable());
    assert.ok(first instanceof f.SqliteOutboxRuntimeError);
    assert.equal(first.reason, "unverified");
    assert.equal(first.cause, cause);
    assert.equal(
      capture(() => f.runtime.assertAvailable()),
      first,
    );
    f.runtime.assertClosed();
    assert.equal(f.calls.construct.length, 1);
    assert.equal(f.calls.close, phase === "construct" ? 0 : 1);
  }
  const readError = new Error("RAM SQLite version read failed");
  const read = await runtimeFixture("3.53.4", { get: readError });
  const firstRead = capture(() => read.runtime.assertAvailable());
  assert.ok(firstRead instanceof read.SqliteOutboxRuntimeError);
  assert.equal(firstRead.reason, "unverified");
  assert.equal(firstRead.cause, readError);
  assert.equal(
    capture(() => read.runtime.assertAvailable()),
    firstRead,
  );
  read.runtime.assertClosed();
  assert.equal(read.calls.construct.length, 1);
  assert.equal(read.calls.close, 1);

  for (const failure of [
    { close: new Error("RAM SQLite first close failed") },
    { remainsOpen: true },
    { missingState: true },
    { undefinedState: true },
  ]) {
    const f = await runtimeFixture("3.53.4", failure);
    const first = capture(() => f.runtime.assertAvailable());
    assert.ok(first instanceof f.SqliteOutboxRuntimeError);
    assert.equal(first.reason, "unverified");
    if (failure.close) assert.equal(first.cause, failure.close);
    assert.equal(
      capture(() => f.runtime.assertAvailable()),
      first,
    );
    const closeState = capture(() => f.runtime.assertClosed());
    assert.ok(closeState instanceof f.SqliteOutboxRuntimeError);
    assert.equal(closeState.cause, first, "the unconfirmed original probe remains owned");
    assert.equal(f.calls.construct.length, 1);
    assert.equal(f.calls.close, 1, "never retry an unconfirmed native close");
  }
});

async function outboxFixture(version, failure) {
  const state = fixture(version, failure),
    calls = { parse: 0, ensure: 0, inspect: 0, schema: 0 };
  const denied = (kind) => () => {
    calls[kind]++;
    assert.fail(`${kind} must not be reached after the runtime guard rejects`);
  };
  const value = z.unknown(),
    clientSchema = {
      parse: denied("parse"),
    };
  state.ports.set("@codant/core/runtime-paths", { dataRoot: (path) => path });
  state.ports.set(sourceUrl("api/client-outbox-schema"), {
    attemptFor: denied("parse"),
    checkOutboxOriginal: denied("parse"),
    clientOutboxAttemptSchema: value,
    clientOutboxEnvelopeSchema: clientSchema,
    clientOutboxOperationIdSchema: z.string(),
    outboxOriginalFingerprint: denied("parse"),
    verifyOutboxReceipt: denied("parse"),
  });
  state.ports.set(sourceUrl("api/session-queue-client"), {
    SessionQueueClientError: class extends Error {},
  });
  state.ports.set(sourceUrl("api/session-queue-protocol"), {
    INPUT_QUEUE_WORKING_BYTES: 1024,
    sessionActivityIdentitySchema: value,
  });
  state.ports.set(sourceUrl("api/sqlite-outbox-privacy"), {
    sqliteOutboxPaths: (root) => ({
      root,
      directory: `${root}/outbox-sqlite-v1`,
      database: `${root}/outbox-sqlite-v1/outbox.sqlite`,
    }),
    ensureSqliteOutboxDirectory: denied("ensure"),
    inspectSqliteOutbox: denied("inspect"),
    sameSqliteOutbox: denied("inspect"),
  });
  state.ports.set(sourceUrl("api/sqlite-outbox-schema"), {
    inspectSqliteOutboxSchema: denied("schema"),
  });
  const loader = createSourceLoader(),
    entry = await loader.sourceGraph(
      [
        ["SqliteOutbox", "api/sqlite-outbox"],
        ["SqliteOutboxStore", "api/sqlite-outbox-store"],
        ["SqliteOutboxRuntimeError", "api/sqlite-outbox-contract"],
      ],
      state.ports,
      {
        setTimeout: () => ({ unref() {} }),
        clearTimeout: () => {},
      },
    );
  return { ...state, ...entry, calls, probeCalls: state.calls };
}

test("real outbox create rejects the runtime before draft parsing or worker start", async () => {
  const f = await outboxFixture("3.53.1"),
    owner = new f.SqliteOutbox("/RAM-only");
  const first = capture(() => owner.create({}));
  assert.ok(first instanceof f.SqliteOutboxRuntimeError);
  assert.equal(first.reason, "outdated");
  assert.equal(
    capture(() => owner.create({})),
    first,
  );
  assert.equal(f.probeCalls.construct.length, 1);
  assert.equal(f.probeCalls.close, 1);
  assert.equal(f.probeCalls.workers, 0);
  assert.deepEqual(f.calls, { parse: 0, ensure: 0, inspect: 0, schema: 0 });
  await owner.close();
});

test("real store rejects the runtime before inspecting or opening a disk path", async () => {
  const f = await outboxFixture("3.53.1"),
    store = new f.SqliteOutboxStore("/RAM-only");
  let original;
  await assert.rejects(store.open(), (error) => {
    original = error;
    return error instanceof f.SqliteOutboxRuntimeError && error.reason === "outdated";
  });
  await assert.rejects(store.open(), (error) => error === original);
  assert.equal(f.probeCalls.construct.length, 1);
  assert.equal(f.probeCalls.close, 1);
  assert.equal(f.probeCalls.workers, 0);
  assert.deepEqual(f.calls, { parse: 0, ensure: 0, inspect: 0, schema: 0 });
  store.close();
});

test("outbox and store retain an unconfirmed original probe close without retry", async () => {
  const closeError = new Error("RAM SQLite close failed");
  const f = await outboxFixture("3.53.4", { close: closeError }),
    owner = new f.SqliteOutbox("/RAM-only");
  const first = capture(() => owner.create({}));
  assert.ok(first instanceof f.SqliteOutboxRuntimeError);
  assert.equal(first.cause, closeError);
  await assert.rejects(owner.close(), (error) =>
    error.errors?.some(
      (item) => item instanceof f.SqliteOutboxRuntimeError && item.cause === first,
    ),
  );
  assert.equal(f.probeCalls.construct.length, 1);
  assert.equal(f.probeCalls.close, 1);
  assert.equal(f.probeCalls.workers, 0);
  assert.deepEqual(f.calls, { parse: 0, ensure: 0, inspect: 0, schema: 0 });

  const g = await outboxFixture("3.53.4", { close: closeError }),
    store = new g.SqliteOutboxStore("/RAM-only");
  let original;
  await assert.rejects(store.open(), (error) => {
    original = error;
    return error instanceof g.SqliteOutboxRuntimeError && error.cause === closeError;
  });
  const closeState = capture(() => store.close());
  assert.ok(closeState instanceof g.SqliteOutboxRuntimeError);
  assert.equal(closeState.cause, original);
  assert.equal(g.probeCalls.construct.length, 1);
  assert.equal(g.probeCalls.close, 1);
  assert.deepEqual(g.calls, { parse: 0, ensure: 0, inspect: 0, schema: 0 });
});
