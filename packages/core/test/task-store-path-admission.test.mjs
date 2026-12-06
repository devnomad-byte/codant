// Real TaskStore source through the reviewed source VM. Only the loader reads source;
// all TaskStore filesystem, SQLite, native, network and process operations are RAM ports.
import assert from "node:assert/strict";
import { win32 as path } from "node:path";
import test from "node:test";

import { createSourceLoader, sourceUrl } from "../../api/test/fixtures/source-vm.mjs";

const taskPath = "D:\\fixture\\tasks.sqlite";
const flags = Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 0 });

function regularFile(ino, size = 4096n) {
  return {
    dev: 1n,
    ino,
    nlink: 1n,
    mode: 0o100600n,
    size,
    isFile: () => true,
  };
}

function capture(operation) {
  try {
    operation();
  } catch (error) {
    return error;
  }
  assert.fail("expected the original TaskStore path admission to reject");
}

async function fixture(views, openedFiles = [], closeFailure) {
  const calls = {
    checks: [],
    sidecars: [],
    opens: [],
    fstats: [],
    reads: [],
    closes: [],
    require: [],
    sqlite: [],
    sqliteCloses: 0,
    layouts: 0,
    runtime: 0,
  };
  const denied = (name) => () => {
    throw new Error("Unexpected external or unsupported operation: " + name);
  };
  class Runtime {
    assertAvailable() {
      calls.runtime += 1;
    }
    assertClosed() {}
  }
  class MemoryDatabase {
    isOpen = true;
    isTransaction = false;
    constructor(openedPath, options) {
      const readOnly = options?.readOnly === true;
      calls.sqlite.push({ path: openedPath, readOnly });
      assert.equal(openedPath, taskPath);
      assert.equal(readOnly, true, "a writable SQLite open must never occur in these cases");
    }
    close() {
      assert.equal(this.isOpen, true);
      this.isOpen = false;
      calls.sqliteCloses += 1;
    }
  }
  const header = Buffer.alloc(100);
  header.write("SQLite format 3\0", 0, "binary");
  header[18] = 1;
  header[19] = 1;
  const ports = new Map([
    ["node:path", path],
    [
      "node:module",
      {
        createRequire: (source) => {
          calls.require.push(source);
          assert.equal(source, sourceUrl("core/bus/task-store"));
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
        constants: flags,
        statSync: denied("statSync"),
        lstatSync: (name, options) => {
          assert.equal(options?.throwIfNoEntry, false);
          assert.ok(["-wal", "-shm", "-journal"].some((suffix) => name === taskPath + suffix));
          calls.sidecars.push(name);
          return undefined;
        },
        openSync: (name, mode) => {
          assert.equal(name, taskPath);
          assert.equal(mode, flags.O_RDONLY | flags.O_NOFOLLOW);
          const fd = 41 + calls.opens.length;
          calls.opens.push({ path: name, mode, fd });
          return fd;
        },
        fstatSync: (fd, options) => {
          assert.equal(options?.bigint, true);
          calls.fstats.push(fd);
          assert.ok(openedFiles.length >= calls.fstats.length, "original RAM FD must be known");
          return openedFiles[calls.fstats.length - 1];
        },
        readSync: (fd, target, offset, length, position) => {
          assert.equal(offset, 0);
          assert.equal(length, 100);
          assert.equal(position, 0);
          calls.reads.push(fd);
          header.copy(target);
          return 100;
        },
        closeSync: (fd) => {
          calls.closes.push(fd);
          if (closeFailure !== undefined) throw closeFailure;
        },
      },
    ],
    [sourceUrl("core/sqlite-runtime"), { SqliteRuntime: Runtime }],
    [
      sourceUrl("core/bus/task-store-path-win32"),
      {
        inspectWindowsTaskStorePath: (name) => {
          assert.equal(name, taskPath);
          calls.checks.push(name);
          assert.ok(calls.checks.length <= views.length, "unexpected path inspection");
          return views[calls.checks.length - 1];
        },
      },
    ],
    [
      sourceUrl("core/bus/task-store-schema"),
      {
        inspectTaskStore: (db) => {
          assert.ok(db instanceof MemoryDatabase);
          assert.equal(db.isOpen, true);
          calls.layouts += 1;
        },
        inspectTaskStoreLayout: denied("inspectTaskStoreLayout"),
        readWatermarks: denied("readWatermarks"),
        TASK_STORE_DDL: "RAM-ONLY",
      },
    ],
    [sourceUrl("core/bus/audit-event"), { parseAuditEnvelope: denied("parseAuditEnvelope") }],
    [
      sourceUrl("core/bus/journal"),
      {
        encodeFacts: denied("encodeFacts"),
        parseFactBatch: denied("parseFactBatch"),
        projectFacts: denied("projectFacts"),
      },
    ],
    [
      sourceUrl("core/bus/delegation-facts"),
      { validateDelegationCommandFacts: denied("validateDelegationCommandFacts") },
    ],
    [
      sourceUrl("core/bus/session-submission"),
      { validateSessionSubmissionBatch: denied("validateSessionSubmissionBatch") },
    ],
    [
      sourceUrl("core/bus/task-store-read"),
      {
        getProjection: denied("getProjection"),
        projectionTables: {},
        readEvents: denied("readEvents"),
        readJournal: denied("readJournal"),
        scanProjections: denied("scanProjections"),
      },
    ],
  ]);
  const loader = createSourceLoader();
  const entry = await loader.sourceGraph([["TaskStore", "core/bus/task-store"]], ports, {
    process: { env: {}, cwd: () => "D:\\fixture", platform: "win32" },
  });
  return { TaskStore: entry.TaskStore, calls };
}

test("Windows missing-to-empty identity change is rejected before any SQLite connection", async () => {
  const f = await fixture([undefined, regularFile(1n, 0n)]);
  const error = capture(() => new f.TaskStore(taskPath));
  assert.equal(error.name, "AggregateError");
  assert.equal(error.message, "Task store opening failed");
  assert.equal(error.cause?.message, "Task store changed during opening");
  assert.equal(error.errors[0], error.cause);
  assert.equal(error.errors.length, 1);
  assert.deepEqual(f.calls.checks, [taskPath, taskPath]);
  assert.deepEqual(
    f.calls.sidecars,
    ["-wal", "-shm", "-journal", "-wal", "-shm", "-journal"].map((suffix) => taskPath + suffix),
  );
  assert.deepEqual(f.calls.require, [sourceUrl("core/bus/task-store")]);
  assert.deepEqual(f.calls.sqlite, []);
  assert.deepEqual(f.calls.opens, []);
  assert.deepEqual(f.calls.fstats, []);
  assert.deepEqual(f.calls.reads, []);
  assert.deepEqual(f.calls.closes, []);
  assert.equal(f.calls.runtime, 1);
});

test("Windows inode change after read-only identification is rejected before writable SQLite", async () => {
  const first = regularFile(1n);
  const replacement = regularFile(2n);
  const f = await fixture([first, replacement], [first, replacement]);
  const error = capture(() => new f.TaskStore(taskPath));
  assert.equal(error.name, "AggregateError");
  assert.equal(error.message, "Task store opening failed");
  assert.equal(error.cause?.message, "Task store changed during opening");
  assert.equal(error.errors[0], error.cause);
  assert.equal(error.errors.length, 1);
  assert.deepEqual(f.calls.checks, [taskPath, taskPath]);
  assert.deepEqual(
    f.calls.sidecars,
    ["-wal", "-shm", "-wal", "-shm"].map((suffix) => taskPath + suffix),
  );
  assert.deepEqual(f.calls.require, [sourceUrl("core/bus/task-store")]);
  assert.deepEqual(f.calls.sqlite, [{ path: taskPath, readOnly: true }]);
  assert.equal(f.calls.sqliteCloses, 1);
  assert.equal(f.calls.layouts, 1);
  assert.deepEqual(f.calls.opens, [
    { path: taskPath, mode: 0, fd: 41 },
    { path: taskPath, mode: 0, fd: 42 },
  ]);
  assert.deepEqual(f.calls.fstats, [41, 42]);
  assert.deepEqual(f.calls.reads, [41, 42]);
  assert.deepEqual(f.calls.closes, [41, 42]);
});

test("Windows header identity mismatch preserves the original close failure without reading", async () => {
  const first = regularFile(1n);
  const otherFd = regularFile(2n);
  const closeFailure = new Error("RAM original FD close failed");
  const f = await fixture([first], [otherFd], closeFailure);
  const error = capture(() => new f.TaskStore(taskPath));
  assert.equal(error.name, "AggregateError");
  assert.equal(error.message, "Task store header inspection and close failed");
  assert.equal(error.cause?.message, "Task store file changed during header inspection");
  assert.equal(error.errors[0], error.cause);
  assert.equal(error.errors[1], closeFailure);
  assert.equal(error.errors.length, 2);
  assert.deepEqual(f.calls.checks, [taskPath]);
  assert.deepEqual(
    f.calls.sidecars,
    ["-wal", "-shm"].map((suffix) => taskPath + suffix),
  );
  assert.deepEqual(f.calls.opens, [{ path: taskPath, mode: 0, fd: 41 }]);
  assert.deepEqual(f.calls.fstats, [41]);
  assert.deepEqual(f.calls.reads, []);
  assert.deepEqual(f.calls.closes, [41]);
  assert.deepEqual(f.calls.require, []);
  assert.deepEqual(f.calls.sqlite, []);
});
