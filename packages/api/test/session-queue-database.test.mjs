// Actual owner + schema; all file/connection lifecycle is RAM. SQL uses :memory: only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isAsyncFunction, isPromise } from "node:util/types";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
const z = createRequire(import.meta.url)("zod").z;
assert.equal(ts.version, "5.9.3");
const sources = new Map(
  [
    "session-queue-database",
    "session-queue-store-schema",
    "session-queue-journal",
    "session-queue-facts",
    "session-queue-content",
    "session-queue-protocol",
    "daily-input-protocol",
    "permission-ceiling-protocol",
    "submission-protocol",
    "image-input-protocol",
  ].map((name) => [
    name,
    ts.transpileModule(readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8"), {
      fileName: `${name}.ts`,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
  ]),
);
sources.set(
  "session-submission",
  ts.transpileModule(
    readFileSync(new URL("../../core/src/bus/session-submission.ts", import.meta.url), "utf8"),
    {
      fileName: "session-submission.ts",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    },
  ).outputText,
);
sources.set(
  "file-attachment-schema",
  ts.transpileModule(
    readFileSync(
      new URL("../../core/src/context/file-attachment-schema.ts", import.meta.url),
      "utf8",
    ),
    {
      fileName: "file-attachment-schema.ts",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    },
  ).outputText,
);
sources.set(
  "session-guidance-schema",
  ts.transpileModule(
    readFileSync(
      new URL("../../core/src/context/session-guidance-schema.ts", import.meta.url),
      "utf8",
    ),
    {
      fileName: "session-guidance-schema.ts",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    },
  ).outputText,
);
for (const name of ["permission", "safe-command"]) {
  sources.set(
    name,
    ts.transpileModule(
      readFileSync(new URL(`../../core/src/ant/${name}.ts`, import.meta.url), "utf8"),
      {
        fileName: `${name}.ts`,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      },
    ).outputText,
  );
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}
async function fixture(options = {}) {
  const sql = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    sql.exec("PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF");
    if (options.setup) sql.exec(options.setup);
    const events = [],
      connections = [];
    const files = [];
    class RamFile {
      path = "/RAM-ONLY/input-queue.sqlite";
      physicallyClosed = true;
      verifyCount = 0;
      constructor() {
        files.push(this);
      }
      async open() {
        events.push("file.open");
        this.physicallyClosed = false;
      }
      async verify() {
        events.push("file.verify");
        if (++this.verifyCount === 1 && options.verifyGate) await options.verifyGate.promise;
      }
      async close() {
        events.push("file.close");
        this.physicallyClosed = true;
      }
    }
    class RamConnection {
      isOpen = false;
      constructor(path, configuration) {
        assert.equal(path, "/RAM-ONLY/input-queue.sqlite");
        assert.equal(configuration.open, false);
        assert.equal(configuration.allowExtension, false);
        this.reader = configuration.readOnly;
        connections.push(this);
        events.push(this.reader ? "reader.construct" : "writer.construct");
      }
      get isTransaction() {
        return sql.isTransaction;
      }
      open() {
        events.push(this.reader ? "reader.open" : "writer.open");
        if (options.openFailure) throw options.openFailure;
        this.isOpen = true;
      }
      close() {
        events.push(this.reader ? "reader.close" : "writer.close");
        this.isOpen = false;
        if (options.closeFailure) throw options.closeFailure;
      }
      prepare(statement) {
        assert.equal(this.isOpen, true);
        if (statement === "PRAGMA journal_mode") {
          // Native :memory: cannot report DELETE. Only this mode readback is substituted.
          return { get: () => ({ journal_mode: options.badJournal ? "memory" : "delete" }) };
        }
        if (statement === "PRAGMA synchronous" && options.badSynchronous) {
          return { get: () => ({ synchronous: 2 }) };
        }
        return sql.prepare(statement);
      }
      exec(statement) {
        assert.equal(this.isOpen, true);
        assert.equal(this.reader, false, "The initial reader must never issue writes");
        if (statement === "ROLLBACK" && options.rollbackFailure) throw options.rollbackFailure;
        // Keep SQLite memory-only; other production PRAGMA/DDL/transaction statements are real.
        sql.exec(statement.replace("PRAGMA journal_mode=DELETE;", ""));
        if (statement === "COMMIT" && options.commitFailure) throw options.commitFailure;
      }
    }
    const context = createContext(
      { Error, TypeError, AggregateError, TextEncoder, Buffer, Uint8Array },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const modules = new Map();
    function synthetic(name, values) {
      const module = new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context },
      );
      modules.set(name, module);
    }
    synthetic("node:sqlite", { DatabaseSync: RamConnection });
    synthetic("node:crypto", { createHash });
    synthetic("node:util/types", { isAsyncFunction, isPromise });
    synthetic("zod", { z });
    synthetic("./session-queue-file.js", { SessionQueueFile: RamFile });
    for (const [name, code] of sources) {
      modules.set(
        `./${name}.js`,
        new SourceTextModule(code, {
          context,
          importModuleDynamically() {
            assert.fail("Dynamic imports forbidden");
          },
        }),
      );
    }
    modules.set("@codant/core/file-attachment", modules.get("./file-attachment-schema.js"));
    modules.set("@codant/core/ant", modules.get("./permission.js"));
    modules.set("@codant/core/permission-mode", modules.get("./permission.js"));
    modules.set("@codant/core/bus", modules.get("./session-submission.js"));
    modules.set("@codant/core/session-guidance", modules.get("./session-guidance-schema.js"));
    const module = modules.get("./session-queue-database.js");
    await module.link((name) => {
      assert.ok(modules.has(name), `Unapproved import: ${name}`);
      return modules.get(name);
    });
    await module.evaluate({ timeout: 1000 });
    const owner = new module.namespace.SessionQueueDatabase();
    const journalModule = modules.get("./session-queue-journal.js");
    await journalModule.link((name) => {
      assert.ok(modules.has(name), `Unapproved import: ${name}`);
      return modules.get(name);
    });
    await journalModule.evaluate({ timeout: 1000 });
    const journal = new journalModule.namespace.SessionQueueJournal(owner);
    const contentModule = modules.get("./session-queue-content.js");
    await contentModule.link((name) => {
      assert.ok(modules.has(name), `Unapproved import: ${name}`);
      return modules.get(name);
    });
    await contentModule.evaluate({ timeout: 1000 });
    return {
      owner,
      journal,
      content: contentModule.namespace,
      file: files[0],
      events,
      connections,
      sql,
    };
  } catch (error) {
    try {
      sql.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "Fixture SQLite initialization cleanup failed",
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}

test("S2c owner closes the initial reader before writes and retains one native close per owner", async () => {
  const f = await fixture();
  try {
    assert.equal(f.owner.status, "new");
    assert.deepEqual(f.events, []);
    const opening = f.owner.open();
    assert.equal(f.owner.open(), opening);
    await opening;
    assert.equal(f.owner.status, "ready");
    assert.equal(f.owner.database, f.connections[1]);
    assert.ok(f.events.indexOf("reader.close") < f.events.indexOf("writer.construct"));
    assert.equal(f.sql.prepare("SELECT last_seq FROM queue_meta").get().last_seq, 0);
    assert.equal(f.sql.prepare("PRAGMA synchronous").get().synchronous, 3);
    assert.equal(f.sql.prepare("PRAGMA recursive_triggers").get().recursive_triggers, 1);
    const closing = f.owner.close();
    assert.equal(f.owner.drain(), closing);
    await closing;
    assert.equal(f.owner.status, "closed");
    assert.equal(f.owner.physicallyClosed, true);
    assert.ok(f.events.indexOf("writer.close") < f.events.indexOf("file.close"));
    assert.equal(f.events.filter((e) => e === "writer.close").length, 1);
    await assert.rejects(f.owner.open(), /closed/);
  } finally {
    f.sql.close();
  }
});

test("S2c foreign schema and unsupported durability reject admission without implicit repair", async () => {
  for (const options of [
    { setup: "CREATE TABLE foreign_data(value TEXT)" },
    { badJournal: true },
    { badSynchronous: true },
  ]) {
    const f = await fixture(options);
    try {
      await assert.rejects(f.owner.open(), /unsupported|unavailable/);
      assert.equal(f.owner.status, "failed");
      assert.throws(() => f.owner.database);
      const failure = f.owner.failure;
      await assert.rejects(f.owner.close(), (error) => error === failure);
      assert.equal(f.owner.physicallyClosed, true);
      assert.equal(
        f.sql.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name='queue_meta'").get()
          .count,
        0,
      );
      if (options.setup) assert.equal(f.connections.length, 1);
    } finally {
      f.sql.close();
    }
  }
});

test("S2c stop waits on original file admission and prevents any later connection creation", async () => {
  const gate = deferred();
  const f = await fixture({ verifyGate: gate });
  try {
    const opening = f.owner.open();
    const rejected = assert.rejects(opening, /stopped/);
    for (let turn = 0; turn < 20 && f.file.verifyCount === 0; turn++) await Promise.resolve();
    assert.equal(f.file.verifyCount, 1);
    const closing = f.owner.close();
    const closed = assert.rejects(closing, /stopped/);
    assert.equal(f.owner.status, "closing");
    assert.equal(f.owner.physicallyClosed, false);
    assert.equal(f.events.includes("file.close"), false);
    gate.resolve();
    await rejected;
    await closed;
    assert.equal(f.connections.length, 0);
    assert.equal(f.owner.physicallyClosed, true);
  } finally {
    f.sql.close();
  }
});

test("S2c unknown open, first close or committed outcome retains original connection and file", async () => {
  for (const key of ["openFailure", "closeFailure", "commitFailure"]) {
    const failure = new Error(`${key} original outcome`);
    const f = await fixture({ [key]: failure });
    try {
      await assert.rejects(f.owner.open(), (error) => error === failure);
      assert.equal(f.owner.status, "unknown");
      assert.equal(f.owner.physicallyClosed, false);
      await assert.rejects(f.owner.close(), (error) => error === failure);
      await assert.rejects(f.owner.drain(), (error) => error === failure);
      assert.equal(f.events.includes("file.close"), false);
      assert.equal(
        f.events.filter((e) => e === "reader.close").length,
        key === "openFailure" ? 0 : 1,
      );
      assert.equal(f.events.includes("writer.close"), false);
      if (key === "closeFailure") assert.equal(f.connections[0].isOpen, false);
      if (key === "commitFailure")
        assert.equal(f.sql.prepare("SELECT last_seq FROM queue_meta").get().last_seq, 0);
    } finally {
      f.sql.close();
    }
  }
});

test("S2d synchronous transactions roll back business failures and reject nested or deferred work", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    const failure = new Error("business conflict");
    assert.throws(
      () =>
        f.owner.transaction((db) => {
          db.exec("INSERT INTO queue_sessions VALUES ('rolled-back',1)");
          throw failure;
        }),
      (error) => error === failure,
    );
    assert.equal(f.owner.status, "ready");
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM queue_sessions").get().count, 0);
    let asynchronousCalled = false;
    assert.throws(
      () =>
        f.owner.transaction(async () => {
          asynchronousCalled = true;
        }),
      /synchronous/,
    );
    assert.equal(asynchronousCalled, false);
    assert.throws(
      () => f.owner.transaction(() => f.owner.transaction(() => 1)),
      /active transaction/,
    );
    assert.equal(
      f.owner.transaction((db) => {
        db.exec("INSERT INTO queue_sessions VALUES ('confirmed',1)");
        return 42;
      }),
      42,
    );
    assert.equal(f.owner.status, "ready");
    assert.equal(
      f.sql.prepare("SELECT queue_version FROM queue_sessions WHERE session_id='confirmed'").get()
        .queue_version,
      1,
    );
    await f.owner.close();
  } finally {
    f.sql.close();
  }
});

test("S2d unknown commit, rollback or asynchronous tail closes admission and preserves original owners", async () => {
  for (const key of ["commitFailure", "rollbackFailure", "promise", "thenable"]) {
    const options = {},
      f = await fixture(options);
    try {
      await f.owner.open();
      const failure = new Error(key);
      if (key.endsWith("Failure")) options[key] = failure;
      assert.throws(
        () =>
          f.owner.transaction((db) => {
            db.exec("INSERT INTO queue_sessions VALUES ('uncertain',1)");
            if (key === "rollbackFailure") throw new Error("original business failure");
            if (key === "promise") return Promise.reject(new Error("observed"));
            if (key === "thenable")
              return {
                then() {
                  assert.fail("Not invoked");
                },
              };
            return 1;
          }),
        /commitFailure|outcome is unknown|Promise|thenable/,
      );
      assert.equal(f.owner.status, "unknown");
      assert.throws(() => f.owner.database);
      assert.throws(() => f.owner.transaction(() => 2));
      await assert.rejects(f.owner.close());
      assert.equal(f.events.includes("writer.close"), false);
      assert.equal(f.events.includes("file.close"), false);
      assert.equal(f.owner.physicallyClosed, false);
    } finally {
      f.sql.close();
    }
  }
});

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function snapshot(n, sessionId = "S", bytes = 3) {
  return {
    sessionId,
    inputId: uuid(n * 100 + 1),
    revision: 1,
    submissionId: uuid(n * 100 + 2),
    mode: "queue",
    source: "cli",
    delivery: "queued",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "confirm",
    contentSha256: "a".repeat(64),
    contentBytes: bytes,
    textBytes: 3,
    imageCount: 0,
    fileCount: 0,
    preview: "old",
    createdAt: 1,
    updatedAt: 1,
  };
}
function operation(f, n, input) {
  return {
    sessionId: input.sessionId,
    inputId: input.inputId,
    operationId: uuid(n * 100 + 3),
    fingerprint: n.toString(16).padStart(64, "0"),
    expectedQueueVersion: f.journal.version(input.sessionId),
    recordedAt: 1,
    kind: "input",
  };
}
function revision(db, input) {
  const contentId = `${input.inputId}:${input.revision}`;
  // Metadata reservations only: body validation/chunk integrity is the next content stage.
  db.prepare("INSERT INTO input_content VALUES (?,?,?,?)").run(
    contentId,
    input.sessionId,
    input.contentBytes,
    input.contentSha256,
  );
  db.prepare("INSERT INTO input_revisions VALUES (?,?,?,?,?,?,?)").run(
    input.inputId,
    input.revision,
    input.sessionId,
    input.submissionId,
    `user-${contentId}`,
    contentId,
    JSON.stringify(input),
  );
}
function projection(input, position) {
  return { snapshot: input, position, reservedBytes: input.contentBytes, reservedSlots: 1 };
}
function submit(f, n, sessionId = "S", bytes = 3) {
  const input = snapshot(n, sessionId, bytes),
    op = operation(f, n, input);
  return f.journal.write(op, (db) => {
    revision(db, input);
    return [projection(input, n)];
  });
}

test("S2d journal atomically appends, deduplicates lost ACK and preserves older revisions", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    const input = snapshot(1),
      op = operation(f, 1, input);
    const accepted = f.journal.write(op, (db) => {
      revision(db, input);
      return [projection(input, 1)];
    });
    assert.equal(accepted.queueVersion, 1);
    const replay = f.journal.write(op, () => {
      assert.fail("Replay must not execute content callback");
    });
    assert.deepEqual(replay, accepted);
    assert.equal(f.journal.operation("S", op.operationId).input.inputId, input.inputId);
    assert.equal(f.journal.operation("other", op.operationId), undefined);
    assert.throws(
      () => f.journal.write({ ...op, fingerprint: "b".repeat(64) }, () => []),
      /different input/,
    );
    assert.throws(
      () => f.journal.write({ ...op, sessionId: "other" }, () => []),
      /different input/,
    );
    assert.throws(
      () => f.journal.write({ ...op, inputId: uuid(990) }, () => []),
      /different input/,
    );
    assert.throws(
      () => f.journal.write({ ...op, operationId: uuid(901) }, () => []),
      /version changed/,
    );
    const edited = { ...input, revision: 2, submissionId: uuid(902), preview: "new", updatedAt: 2 };
    f.journal.write({ ...operation(f, 2, edited), kind: "edit", expectedRevision: 1 }, (db) => {
      revision(db, edited);
      return [projection(edited, 1)];
    });
    assert.equal(f.journal.current("S", input.inputId).snapshot.preview, "new");
    assert.equal(f.journal.metadata("S", input.inputId, 1).preview, "old");
    assert.equal(f.journal.operation("S", op.operationId).input.preview, "old");
    assert.throws(
      () =>
        f.journal.write({ ...operation(f, 90, edited), kind: "pause", expectedRevision: 1 }, () => {
          assert.fail("Stale revision cannot run callback");
        }),
      /revision changed/,
    );
    const foreign = snapshot(91, "other");
    f.owner.transaction((db) => revision(db, foreign));
    const hijacked = { ...foreign, sessionId: "S" };
    assert.throws(
      () => f.journal.write(operation(f, 91, hijacked), () => [projection(hijacked, 3)]),
      /different input/,
    );
    assert.equal(f.journal.current("S", foreign.inputId), undefined);
    const bad = snapshot(3);
    assert.throws(
      () =>
        f.journal.write(operation(f, 3, bad), (db) => {
          revision(db, bad);
          throw new Error("projection failed");
        }),
      /projection failed/,
    );
    assert.equal(
      f.sql
        .prepare("SELECT COUNT(*) AS count FROM input_revisions WHERE input_id=?")
        .get(bad.inputId).count,
      0,
    );
    assert.equal(f.journal.version("S"), 2);
    assert.equal(f.sql.prepare("SELECT last_seq FROM queue_meta").get().last_seq, 2);
    await f.owner.close();
  } finally {
    f.sql.close();
  }
});

test("S2d queue pages bind their session/version and quotas roll back all attempted writes", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    for (let n = 1; n <= 32; n++) submit(f, n);
    const first = f.journal.list("S", 20),
      second = f.journal.list("S", 20, first.nextCursor);
    assert.equal(first.data.length, 20);
    assert.equal(second.data.length, 12);
    assert.equal(second.nextCursor, undefined);
    assert.throws(() => f.journal.list("other", 20, first.nextCursor), /refresh/);
    assert.throws(() => submit(f, 33), /capacity is full/);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_revisions").get().count, 32);
    assert.equal(f.journal.version("S"), 32);
    const original = f.journal.current("S", first.data[0].inputId);
    f.journal.write(
      {
        ...operation(f, 40, original.snapshot),
        kind: "pause",
        expectedRevision: original.snapshot.revision,
      },
      () => [{ ...original, snapshot: { ...original.snapshot, delivery: "paused" } }],
    );
    assert.throws(() => f.journal.list("S", 20, first.nextCursor), /refresh/);
    await f.owner.close();
  } finally {
    f.sql.close();
  }
});

test("S2d byte quotas include durable uploads and the complete daemon reservation", async () => {
  const max = 32 * 1024 * 1024;
  for (const mode of ["session", "daemon", "upload"]) {
    const f = await fixture();
    try {
      await f.owner.open();
      if (mode === "session") {
        submit(f, 1, "S", max);
        submit(f, 2, "S", max);
        assert.throws(() => submit(f, 3, "S", 1), /capacity is full/);
        assert.equal(f.journal.version("S"), 2);
      } else if (mode === "daemon") {
        for (let n = 1; n <= 8; n++) submit(f, n, `S${n}`, max);
        assert.throws(() => submit(f, 9, "S9", 1), /capacity is full/);
        assert.equal(f.journal.version("S9"), 0);
      } else {
        submit(f, 1, "S", max);
        f.owner.transaction((db) => {
          db.prepare("INSERT INTO input_content VALUES (?,?,?,?)").run(
            "upload",
            "S",
            max,
            "b".repeat(64),
          );
          db.prepare("INSERT INTO input_uploads VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(
            uuid(500),
            "S",
            uuid(501),
            "upload",
            "{}",
            "uploading",
            0,
            max,
            1,
            1,
            1,
          );
        });
        assert.throws(() => submit(f, 2, "S", 1), /capacity is full/);
        assert.equal(f.journal.version("S"), 1);
      }
      await f.owner.close();
    } finally {
      f.sql.close();
    }
  }
});

function contentDescriptor(contentId, data, sessionId = "S") {
  return {
    contentId,
    sessionId,
    bytes: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}
function contentRevision(f, descriptor, inputId = uuid(700), revision = 1) {
  f.owner.transaction((db) =>
    db
      .prepare("INSERT INTO input_revisions VALUES (?,?,?,?,?,?,?)")
      .run(
        inputId,
        revision,
        descriptor.sessionId,
        uuid(700 + revision),
        `record-${revision}`,
        descriptor.contentId,
        "{}",
      ),
  );
  return inputId;
}

test("S2e immutable content supports identical retransmission and bounded pages across chunk edges", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    const bytes = Buffer.from("你好-old-content"),
      descriptor = contentDescriptor("body", bytes);
    f.owner.transaction((db) => f.content.insertQueueContent(db, descriptor));
    assert.equal(
      f.owner.transaction((db) =>
        f.content.appendQueueContent(db, "S", "body", 0, bytes.subarray(0, 5)),
      ),
      5,
    );
    assert.equal(
      f.owner.transaction((db) =>
        f.content.appendQueueContent(db, "S", "body", 5, bytes.subarray(5)),
      ),
      bytes.length,
    );
    assert.equal(
      f.owner.transaction((db) =>
        f.content.appendQueueContent(db, "S", "body", 0, bytes.subarray(0, 5)),
      ),
      bytes.length,
    );
    assert.equal(
      f.content.verifyQueueContent(f.owner.database, "S", "body").sha256,
      descriptor.sha256,
    );
    const inputId = contentRevision(f, descriptor);
    const page = f.content.pageQueueContent(
      f.owner.database,
      "S",
      inputId,
      1,
      descriptor.sha256,
      2,
      9,
    );
    assert.deepEqual(page.data, bytes.subarray(2, 11));
    assert.equal(page.totalBytes, bytes.length);
    assert.equal(page.nextOffset, 11);
    const last = f.content.pageQueueContent(
      f.owner.database,
      "S",
      inputId,
      1,
      descriptor.sha256,
      11,
      16384,
    );
    assert.deepEqual(last.data, bytes.subarray(11));
    assert.equal(last.nextOffset, undefined);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_chunks").get().count, 2);
    await f.owner.close();
  } finally {
    f.sql.close();
  }
});

test("S2e content rejects conflicting chunks, wrong scope and incomplete bodies without changing originals", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    const bytes = Buffer.from("original"),
      descriptor = contentDescriptor("body", bytes);
    assert.throws(() => f.content.insertQueueContent(f.owner.database, descriptor));
    f.owner.transaction((db) => f.content.insertQueueContent(db, descriptor));
    f.owner.transaction((db) =>
      f.content.appendQueueContent(db, "S", "body", 0, bytes.subarray(0, 4)),
    );
    for (const [sessionId, offset, data] of [
      ["other", 4, bytes.subarray(4)],
      ["S", 5, Buffer.from("x")],
      ["S", 0, Buffer.from("xxxx")],
      ["S", 4, Buffer.alloc(16385)],
      ["S", 4, Buffer.from("too much data")],
    ])
      assert.throws(() =>
        f.owner.transaction((db) =>
          f.content.appendQueueContent(db, sessionId, "body", offset, data),
        ),
      );
    assert.throws(() => f.content.verifyQueueContent(f.owner.database, "S", "body"));
    assert.equal(
      f.sql.prepare("SELECT SUM(length(data)) AS bytes FROM input_chunks").get().bytes,
      4,
    );
    f.owner.transaction((db) =>
      f.content.appendQueueContent(db, "S", "body", 4, bytes.subarray(4)),
    );
    f.content.verifyQueueContent(f.owner.database, "S", "body");
    const inputId = contentRevision(f, descriptor);
    for (const [sessionId, revision, hash, offset, limit] of [
      ["other", 1, descriptor.sha256, 0, 8],
      ["S", 2, descriptor.sha256, 0, 8],
      ["S", 1, "b".repeat(64), 0, 8],
      ["S", 1, descriptor.sha256, bytes.length, 8],
      ["S", 1, descriptor.sha256, 0, 16385],
    ])
      assert.throws(() =>
        f.content.pageQueueContent(
          f.owner.database,
          sessionId,
          inputId,
          revision,
          hash,
          offset,
          limit,
        ),
      );
    const original = f.content.pageQueueContent(
      f.owner.database,
      "S",
      inputId,
      1,
      descriptor.sha256,
      0,
      16,
    );
    assert.deepEqual(original.data, bytes);
    await f.owner.close();
  } finally {
    f.sql.close();
  }
});

test("S2e verification rejects hash mismatch and noncontiguous chunks without repair", async () => {
  for (const mode of ["hash", "gap"]) {
    const f = await fixture();
    try {
      await f.owner.open();
      const descriptor = contentDescriptor("body", Buffer.from("abc"));
      f.owner.transaction((db) => {
        f.content.insertQueueContent(db, descriptor);
        if (mode === "hash") f.content.appendQueueContent(db, "S", "body", 0, Buffer.from("xyz"));
        else
          db.prepare("INSERT INTO input_chunks VALUES (?,?,?)").run("body", 1, Buffer.from("bc"));
      });
      assert.throws(() => f.content.verifyQueueContent(f.owner.database, "S", "body"));
      assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_chunks").get().count, 1);
      await f.owner.close();
    } finally {
      f.sql.close();
    }
  }
});

test("S2e tiny-chunk admission stops at a bounded count while preserving existing bytes", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    const bytes = Buffer.alloc(4097, 97),
      descriptor = contentDescriptor("body", bytes);
    f.owner.transaction((db) => {
      f.content.insertQueueContent(db, descriptor);
      // Bounded 4096 one-byte RAM rows prepare the count boundary; there is no disk payload.
      const insert = db.prepare("INSERT INTO input_chunks VALUES (?,?,?)");
      for (let offset = 0; offset < 4096; offset++) insert.run("body", offset, Buffer.from("a"));
    });
    assert.throws(() =>
      f.owner.transaction((db) =>
        f.content.appendQueueContent(db, "S", "body", 4096, Buffer.from("a")),
      ),
    );
    assert.equal(
      f.sql.prepare("SELECT SUM(length(data)) AS bytes FROM input_chunks").get().bytes,
      4096,
    );
    await f.owner.close();
  } finally {
    f.sql.close();
  }
});

test("S3j confirmed journal notifications preserve receipts, exclude rollback/replay/unknown and retire with the original owner", async () => {
  const f = await fixture();
  try {
    await f.owner.open();
    const notices = [],
      removable = [];
    const observerFailure = new Error("RAM observer failure");
    f.owner.observeQueueChanges(() => {
      throw observerFailure;
    });
    f.owner.observeQueueChanges(() => Promise.reject(observerFailure));
    f.owner.observeQueueChanges((change) => {
      notices.push({ change, transaction: f.sql.isTransaction, frozen: Object.isFrozen(change) });
    });
    const unsubscribe = f.owner.observeQueueChanges((change) => removable.push(change));
    const input = snapshot(301),
      op = operation(f, 301, input);
    const receipt = f.journal.write(op, (db) => {
      revision(db, input);
      return [projection(input, 0)];
    });
    assert.equal(receipt.queueVersion, 1);
    assert.equal(notices.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(notices[0])), {
      change: { sessionId: "S", queueVersion: 1, reason: "input" },
      transaction: false,
      frozen: true,
    });
    assert.equal(removable.length, 1);
    assert.deepEqual(
      f.journal.write(op, () => assert.fail("Replay cannot mutate")),
      receipt,
    );
    assert.equal(notices.length, 1);
    unsubscribe();
    unsubscribe();
    const rollback = new Error("RAM mutation rollback");
    const second = snapshot(302);
    assert.throws(
      () =>
        f.journal.write(operation(f, 302, second), (db) => {
          revision(db, second);
          throw rollback;
        }),
      (error) => error === rollback,
    );
    assert.equal(f.owner.status, "ready");
    assert.equal(notices.length, 1);
    for (const [index, kind] of ["move", "recover"].entries()) {
      const previous = f.journal.current("S", input.inputId);
      f.journal.write({ ...operation(f, 310 + index, input), kind, expectedRevision: 1 }, () => [
        { ...previous, position: index + 1 },
      ]);
    }
    assert.deepEqual(
      notices.map(({ change }) => change.reason),
      ["input", "order", "activity"],
    );
    assert.deepEqual(
      notices.map(({ change }) => change.queueVersion),
      [1, 2, 3],
    );
    assert.equal(
      notices.every((item) => !item.transaction && item.frozen),
      true,
    );
    assert.equal(removable.length, 1);
    await Promise.resolve(); // The intentional rejected observer is observed, never an owned mutation.
    assert.equal(f.owner.failure, undefined);
    await f.owner.close();
    assert.equal(f.owner.physicallyClosed, true);
    f.owner.publishQueueChange({ sessionId: "S", queueVersion: 4, reason: "input" });
    assert.equal(notices.length, 3, "Confirmed original owner close removes its observers");
  } finally {
    f.sql.close();
  }
  const options = {},
    uncertain = await fixture(options);
  try {
    await uncertain.owner.open();
    const notices = [];
    uncertain.owner.observeQueueChanges((change) => notices.push(change));
    const failure = new Error("RAM COMMIT ACK lost");
    options.commitFailure = failure;
    assert.throws(
      () => submit(uncertain, 303),
      (error) => error === failure,
    );
    assert.equal(uncertain.owner.status, "unknown");
    assert.equal(uncertain.sql.prepare("SELECT COUNT(*) AS n FROM input_events").get().n, 1);
    assert.equal(notices.length, 0);
    await assert.rejects(uncertain.owner.close(), (error) => error === failure);
    assert.equal(uncertain.owner.physicallyClosed, false);
  } finally {
    // Disposes this memory-only test connection, never an uncertain production SQLite/file owner.
    uncertain.sql.close();
  }
});

test("S3l original owner invalidation is synchronous once for unknown or close and never invents a queue change", async () => {
  for (const unknown of [false, true]) {
    const options = {},
      f = await fixture(options);
    try {
      await f.owner.open();
      const calls = [],
        changes = [];
      const observerFailure = new Error("RAM unavailable observer failure");
      f.owner.observeUnavailable(() => {
        throw observerFailure;
      });
      f.owner.observeUnavailable(() => Promise.reject(observerFailure));
      f.owner.observeUnavailable(() =>
        calls.push({ status: f.owner.status, transaction: f.sql.isTransaction }),
      );
      f.owner.observeQueueChanges((value) => changes.push(value));
      const unsubscribe = f.owner.observeUnavailable(() => calls.push("removed"));
      unsubscribe();
      unsubscribe();
      if (unknown) {
        const failure = new Error("RAM COMMIT acknowledgement lost");
        options.commitFailure = failure;
        assert.throws(
          () => f.owner.transaction(() => undefined),
          (error) => error === failure,
        );
        assert.deepEqual(calls, [{ status: "unknown", transaction: false }]);
        assert.equal(f.owner.failure, failure);
        await assert.rejects(f.owner.close(), (error) => error === failure);
        assert.equal(f.owner.physicallyClosed, false);
      } else {
        const closing = f.owner.close();
        assert.equal(calls.length, 1, "Read admission closes before awaiting native/file close");
        assert.equal(calls[0].transaction, false);
        await closing;
        await f.owner.close();
        assert.equal(f.owner.physicallyClosed, true);
      }
      await Promise.resolve();
      assert.equal(calls.length, 1);
      assert.deepEqual(changes, []);
      assert.equal(f.sql.prepare("SELECT last_seq FROM queue_meta").get().last_seq, 0);
      assert.throws(() => f.owner.observeUnavailable(() => {}));
    } finally {
      f.sql.close(); // Only the fixture's native :memory: connection, never the retained product owner.
    }
  }
});
