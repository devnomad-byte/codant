// S2g/S2h/S2i/S2j: actual queue modules with native SQLite restricted to :memory:.
// The tiny transaction facade is not the native database/file owner's lifecycle or unknown test.
// Host IO only reads this fixed source/compiler/schema closure; no writes, cleanup, network or child process.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isAsyncFunction, isPromise } from "node:util/types";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const z = require("zod").z;
assert.equal(ts.version, "5.9.3");
const sources = new Map();
for (const name of [
  "session-queue-uploads",
  "session-queue-journal",
  "session-queue-content",
  "session-queue-store-schema",
  "session-queue-protocol",
  "session-input-protocol",
  "daily-input-protocol",
  "permission-ceiling-protocol",
  "submission-protocol",
  "image-input-protocol",
  "file-attachment-schema",
  "session-queue-admission",
  "session-queue-management",
  "session-queue-recovery",
  "session-queue-facts",
  "session-guidance-schema",
  "session-queue-guidance-fact",
  "session-queue-guidance-input",
  "session-queue-guidance-registry",
  "session-queue-guidance-recovery",
  "session-guidance",
  "scout-approvals",
  "approval-notice-protocol",
  "command-rule-protocol",
  "command-rule-schema",
  "daily-protocol",
  "session-queue-execution",
  "session-queue-coordinator",
  "session-queue-runtime",
  "session-queue-frame-budget",
  "session-queue-rpc",
  "session-queue-query",
  "session-queue-observation",
  "session-queue-client",
  "session-queue-body-client",
  "session-queue-rejection",
  "framing",
  "session-input-control",
  "session-submissions",
  "session-operations",
  "session-permission-modes",
  "session-submission",
  "session-submission-commands",
  "task-permission-ceiling",
  "views",
  "signals",
  "session-queue-body-budget",
  "session-queue-body-decoder",
  "permission",
  "safe-command",
]) {
  const path = ["file-attachment-schema", "session-guidance-schema"].includes(name)
    ? `../../core/src/context/${name}.ts`
    : [
          "session-submission",
          "session-submission-commands",
          "task-permission-ceiling",
          "views",
          "signals",
        ].includes(name)
      ? `../../core/src/bus/${name}.ts`
      : [
            "permission",
            "safe-command",
            "session-submissions",
            "session-operations",
            "session-permission-modes",
            "session-guidance",
          ].includes(name)
        ? `../../core/src/ant/${name}.ts`
        : name === "command-rule-schema"
          ? "../../core/src/sandbox/command-rule-schema.ts"
          : `../src/${name}.ts`;
  sources.set(
    `./${name}.js`,
    ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
      fileName: `${name}.ts`,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
  );
}
sources.set(
  "../model/types.js",
  ts.transpileModule(
    readFileSync(new URL("../../core/src/model/types.ts", import.meta.url), "utf8"),
    {
      fileName: "model-types.ts",
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    },
  ).outputText,
);

// Same installed pure closure reviewed for S2f. No filters, Assembler, native streams or IO.
const parserModules = new Map();
const installed = "../../../node_modules/.pnpm/";
const parserSources = [
  [
    "ram:///stream-json/parser.js",
    `${installed}stream-json@3.7.0/node_modules/stream-json/src/core/parser.js`,
    "f3bf28d1cdc4a21390194b9a9867cf6ce8b42d3ea0df7e16e9ceedff9f3d15a8",
  ],
  ...Object.entries({
    "core/index": "068e058e563538eb1e67a4a0b794da552c0185684d0940139126c136d3ba0d4c",
    defs: "947b6225da82b9aa4033ee61183ebfc0cdb6c627a84c7eed0471d783fb1d63e1",
    gen: "5e483a8dd8645d39cd41041dad20fd43d7f2fbb3472c82338f69af7cfa32938a",
    fun: "5bdeeca5fe2b03fee2bf0b6c101e30fe9ea8d220d2fce188c344c3e4841093e1",
    dataSource: "05abdd004ff77a56553fd2a90d3b0aa35f6ab57d36b8eab73437486370a2bb99",
    exec: "e370ee36662532208eacd242ebb796a0b8dbe3fb572878a0b538eb1b1c0ab566",
    "utils/fixUtf8Stream": "6956dffca4192004b57903aa158564a35d31ebecc608e1950bd2c76a8ee5fd19",
  }).map(([name, hash]) => [
    `ram:///stream-chain/${name}.js`,
    `${installed}stream-chain@4.2.5/node_modules/stream-chain/src/${name}.js`,
    hash,
  ]),
];
for (const [name, path, hash] of parserSources) {
  const bytes = readFileSync(new URL(path, import.meta.url));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), hash);
  parserModules.set(name, bytes.toString("utf8"));
}

async function fixture(options = {}) {
  let time = 1_000_000;
  let originalMemoryOwner;
  const runtimeState = { yields: 0 };
  const executionState = options.execution ? { source: originFor().source } : undefined;
  const dynamicImports = [];
  const context = createContext(
    {
      Error,
      TypeError,
      AggregateError,
      TextEncoder,
      TextDecoder,
      Buffer,
      Uint8Array,
      AbortController,
      AbortSignal,
      queueMicrotask,
      Date: { now: () => time },
      ...(options.client ? { crypto: webcrypto, atob, btoa } : {}),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  for (const [name, values] of [
    ["node:crypto", { createHash, randomUUID }],
    ["zod", { z }],
    ["node:util/types", { isAsyncFunction, isPromise }],
  ]) {
    modules.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context },
      ),
    );
  }
  for (const [name, source] of [
    ...sources,
    ...(options.admission || options.runtime ? parserModules : []),
  ]) {
    modules.set(
      name,
      new SourceTextModule(source, {
        context,
        identifier: name,
        importModuleDynamically(specifier) {
          dynamicImports.push(specifier);
          assert.fail("Dynamic imports are forbidden in the upload fixture");
        },
      }),
    );
  }
  modules.set("@codant/core/file-attachment", modules.get("./file-attachment-schema.js"));
  modules.set("@codant/core/permission-mode", modules.get("./permission.js"));
  modules.set(
    "@codant/core/ant",
    new SourceTextModule(
      'export * from "./permission.js"; export { SessionUnavailableError } from "./session-permission-modes.js";',
      { context, identifier: "fixture:core-ant" },
    ),
  );
  modules.set("@codant/core/bus", modules.get("./session-submission.js"));
  modules.set("@codant/core/session-guidance", modules.get("./session-guidance-schema.js"));
  modules.set("@codant/core/command-rules/schema", modules.get("./command-rule-schema.js"));
  if (options.guidance) {
    // ScoutApprovals uses its real two ALS stores. No actual bus storage is loaded.
    class BusStorageError extends Error {}
    modules.set(
      "node:async_hooks",
      new SyntheticModule(
        ["AsyncLocalStorage"],
        function () {
          this.setExport("AsyncLocalStorage", AsyncLocalStorage);
        },
        { context },
      ),
    );
    modules.set(
      "fixture:bus-failure",
      new SyntheticModule(
        ["BusStorageError"],
        function () {
          this.setExport("BusStorageError", BusStorageError);
        },
        { context },
      ),
    );
    modules.set(
      "@codant/core/bus",
      new SourceTextModule(
        'export { sessionSubmissionSchema } from "./session-submission.js"; export { BusStorageError } from "fixture:bus-failure";',
        { context, identifier: "fixture:bus-schema" },
      ),
    );
  }
  if (options.runtime) {
    function SessionQueueDatabase() {
      assert.ok(originalMemoryOwner, "Only the already-open RAM owner may be constructed");
      return originalMemoryOwner;
    }
    modules.set(
      "./session-queue-database.js",
      new SyntheticModule(
        ["SessionQueueDatabase"],
        function () {
          this.setExport("SessionQueueDatabase", SessionQueueDatabase);
        },
        { context },
      ),
    );
    modules.set(
      "node:timers/promises",
      new SyntheticModule(
        ["setImmediate"],
        function () {
          this.setExport("setImmediate", async () => {
            runtimeState.yields++;
          });
        },
        { context },
      ),
    ); // RAM yield only; this does not measure real event-loop responsiveness.
  }
  if (options.execution) {
    const deny = () => assert.fail("External execution and IO are forbidden in S3e");
    for (const [name, values] of [
      ["./history-manager.js", { appendSessionHistory: async () => {} }],
      ["./session-history.js", { sessionsDir: () => "RAM" }],
      [
        "./write-domain.js",
        {
          captureWriteRoot: () => ({ ...executionState.source }),
          captureWritableTargets: deny,
        },
      ],
    ]) {
      modules.set(
        name,
        new SyntheticModule(
          Object.keys(values),
          function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
          },
          { context },
        ),
      );
    }
    modules.set("../bus/session-submission.js", modules.get("./session-submission.js"));
    modules.set("../bus/task-permission-ceiling.js", modules.get("./task-permission-ceiling.js"));
    modules.set("../context/file-attachment-schema.js", modules.get("./file-attachment-schema.js"));
  }
  const aliases = new Map([
    ["../bus/signals.js", "./signals.js"],
    ["stream-json/core/parser.js", "ram:///stream-json/parser.js"],
    ["stream-chain/core", "ram:///stream-chain/core/index.js"],
    ["stream-chain/defs.js", "ram:///stream-chain/defs.js"],
    ["stream-chain/utils/fixUtf8Stream.js", "ram:///stream-chain/utils/fixUtf8Stream.js"],
  ]);
  for (const name of [
    "./session-queue-uploads.js",
    "./session-queue-store-schema.js",
    ...(options.admission
      ? ["./session-queue-admission.js", "./session-queue-body-budget.js"]
      : []),
    ...(options.management ? ["./session-queue-management.js"] : []),
    ...(options.recovery ? ["./session-queue-recovery.js"] : []),
    ...(options.facts ? ["./session-submission-commands.js"] : []),
    ...(options.execution
      ? [
          "./session-queue-execution.js",
          "./session-input-control.js",
          "./session-submissions.js",
          "./session-operations.js",
        ]
      : []),
    ...(options.runtime ? ["./session-queue-runtime.js"] : []),
    ...(options.coordinator ? ["./session-queue-coordinator.js"] : []),
    ...(options.rpc ? ["./session-queue-rpc.js"] : []),
    ...(options.client ? ["./session-queue-body-client.js"] : []),
    ...(options.guidance
      ? ["./session-queue-guidance-registry.js", "./session-guidance.js", "./scout-approvals.js"]
      : []),
  ]) {
    const module = modules.get(name);
    await module.link((specifier, parent) => {
      const key =
        parent.identifier.startsWith("ram:") && specifier.startsWith(".")
          ? new URL(specifier, parent.identifier).href
          : (aliases.get(specifier) ?? specifier);
      assert.ok(modules.has(key), `Unapproved import: ${specifier}`);
      return modules.get(key);
    });
    await module.evaluate({ timeout: 1000 });
  }
  assert.equal(context.process, undefined);
  // fixUtf8Stream's optional native import is unreachable without process.
  assert.deepEqual(dynamicImports, []);
  // This is the only native connection constructor. No SQLite constructor is exposed to the VM.
  const sql = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    sql.exec(
      "PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON",
    );
    let status = "ready",
      commitFailure,
      originalFailure;
    const queueChanges = [];
    const queueObservers = new Set(),
      unavailableObservers = new Set(),
      observationTrace = [];
    const owner = {
      // Explicit RAM notification boundary; native observer delivery is a separate S3j test.
      publishQueueChange(change) {
        assert.equal(sql.isTransaction, false);
        const value = Object.freeze({ ...change });
        queueChanges.push(value);
        for (const observer of [...queueObservers]) observer(value);
      },
      observeQueueChanges(observer) {
        observationTrace.push("database.observe");
        queueObservers.add(observer);
        return () => queueObservers.delete(observer);
      },
      observeUnavailable(observer) {
        observationTrace.push("database.unavailable");
        unavailableObservers.add(observer);
        return () => unavailableObservers.delete(observer);
      },
      get status() {
        return status;
      },
      get database() {
        if (status !== "ready") throw originalFailure;
        return sql;
      },
      transaction(operation) {
        if (status !== "ready") throw originalFailure;
        assert.equal(sql.isTransaction, false);
        sql.exec("BEGIN IMMEDIATE");
        try {
          const result = operation(sql);
          assert.equal(typeof result?.then, "undefined", "Fixture transactions are synchronous");
          sql.exec("COMMIT");
          assert.equal(sql.isTransaction, false);
          if (commitFailure !== undefined) {
            // Explicit RAM fault: SQL committed, but its caller did not receive confirmation.
            status = "unknown";
            originalFailure = commitFailure;
            throw originalFailure;
          }
          return result;
        } catch (error) {
          if (sql.isTransaction) sql.exec("ROLLBACK");
          throw error;
        }
      },
    };
    owner.transaction(
      modules.get("./session-queue-store-schema.js").namespace.initializeQueueStore,
    );
    originalMemoryOwner = owner;
    const budget = options.admission
      ? new (modules.get("./session-queue-body-budget.js").namespace.QueueBodyBudget)()
      : undefined;
    return {
      sql,
      owner,
      queueChanges,
      queueObservers,
      unavailableObservers,
      observationTrace,
      invalidateQueue(error) {
        // Explicit RAM owner failure signal; actual producer is tested separately in S3l.
        status = "unknown";
        originalFailure = error;
        for (const observer of [...unavailableObservers]) observer();
      },
      uploads: new (modules.get("./session-queue-uploads.js").namespace.SessionQueueUploads)(owner),
      journal: new (modules.get("./session-queue-journal.js").namespace.SessionQueueJournal)(owner),
      SubmissionCommands: options.facts
        ? modules.get("./session-submission-commands.js").namespace.SessionSubmissionCommands
        : undefined,
      content: modules.get("./session-queue-content.js").namespace,
      execution: options.execution
        ? {
            state: executionState,
            Execution: modules.get("./session-queue-execution.js").namespace.SessionQueueExecution,
            Controls: modules.get("./session-input-control.js").namespace.SessionInputControls,
            Submissions: modules.get("./session-submissions.js").namespace.SessionSubmissions,
            Operations: modules.get("./session-operations.js").namespace.SessionOperations,
          }
        : undefined,
      Runtime: options.runtime
        ? modules.get("./session-queue-runtime.js").namespace.SessionQueueRuntime
        : undefined,
      Coordinator: options.coordinator
        ? modules.get("./session-queue-coordinator.js").namespace.SessionQueueCoordinator
        : undefined,
      Requests: options.rpc
        ? modules.get("./session-queue-rpc.js").namespace.SessionQueueRequests
        : undefined,
      runtimeState,
      Client: options.client ? modules.get("./session-queue-client.js").namespace : undefined,
      BodyClient: options.client
        ? modules.get("./session-queue-body-client.js").namespace
        : undefined,
      guidance: options.guidance
        ? {
            Registry: modules.get("./session-queue-guidance-registry.js").namespace
              .SessionQueueGuidanceRegistry,
            Input: modules.get("./session-queue-guidance-input.js").namespace
              .SessionQueueGuidanceInput,
            Channel: modules.get("./session-guidance.js").namespace.SessionGuidanceChannel,
            Approvals: modules.get("./scout-approvals.js").namespace.ScoutApprovals,
            facts: modules.get("./session-queue-facts.js").namespace,
            readFact: modules.get("./session-queue-guidance-fact.js").namespace
              .readQueueGuidanceFact,
          }
        : undefined,
      budget,
      admission: options.admission
        ? new (modules.get("./session-queue-admission.js").namespace.SessionQueueAdmission)(
            owner,
            budget,
          )
        : undefined,
      management: options.management
        ? new (modules.get("./session-queue-management.js").namespace.SessionQueueManagement)(owner)
        : undefined,
      Recovery: options.recovery
        ? modules.get("./session-queue-recovery.js").namespace.SessionQueueRecovery
        : undefined,
      failNextCommit: (error) => {
        commitFailure = error;
      },
      advance: (milliseconds) => (time += milliseconds),
      timeout: modules.get("./session-input-protocol.js").namespace.SESSION_INPUT_TIMEOUT_MS,
    };
  } catch (error) {
    sql.close();
    throw error;
  }
}

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (data) => createHash("sha256").update(data).digest("hex");
const plain = (value) => JSON.parse(JSON.stringify(value));
function draft(f, n, sessionId = "S", text = "draft") {
  const data = Buffer.from(JSON.stringify({ text }));
  const snapshot = {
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
    contentSha256: digest(data),
    contentBytes: data.byteLength,
    textBytes: Buffer.byteLength(text),
    imageCount: 0,
    fileCount: 0,
    preview: text,
    createdAt: 1000,
    updatedAt: 1000,
  };
  const op = {
    sessionId,
    inputId: snapshot.inputId,
    operationId: uuid(n * 100 + 3),
    fingerprint: digest(`operation-${n}`),
    expectedQueueVersion: f.journal.version(sessionId),
    recordedAt: 1000,
    kind: "input",
  };
  const target = {
    kind: "submit",
    command: {
      sessionId,
      inputId: snapshot.inputId,
      operationId: op.operationId,
      submissionId: snapshot.submissionId,
      expectedQueueVersion: op.expectedQueueVersion,
      revision: 1,
      mode: "queue",
    },
  };
  return { data, snapshot, op, target, position: n };
}
const params = (item) => ({
  target: item.target,
  bytes: item.data.byteLength,
  sha256: digest(item.data),
});
const append = (f, item, offset, data) =>
  f.uploads.append(item.op.sessionId, {
    transferId: item.op.operationId,
    offset,
    dataB64: data.toString("base64"),
  });
function complete(f, item) {
  f.uploads.open(item.op.sessionId, params(item));
  append(f, item, 0, item.data);
}
function commit(f, item) {
  return f.journal.write(item.op, (db) => {
    const upload = f.uploads.consume(db, item.op.sessionId, item.op.operationId, item.target);
    assert.equal(upload.state, "complete");
    db.prepare("INSERT INTO input_revisions VALUES (?,?,?,?,?,?,?)").run(
      item.snapshot.inputId,
      item.snapshot.revision,
      item.snapshot.sessionId,
      item.snapshot.submissionId,
      `user-${item.op.operationId}`,
      upload.contentId,
      JSON.stringify(item.snapshot),
    );
    return [
      {
        snapshot: item.snapshot,
        position: item.position,
        reservedBytes: item.data.byteLength,
        reservedSlots: 1,
      },
    ];
  });
}
// Bounded fixtures contain at most 67 uploads with tiny bodies; these are RAM record snapshots.
function records(f) {
  return JSON.stringify(
    [
      "queue_meta",
      "queue_sessions",
      "input_content",
      "input_chunks",
      "input_revisions",
      "input_events",
      "queue_items",
      "input_uploads",
    ].map((table) => f.sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
  );
}

test("S2g lost ACK retains the original upload, exact chunks and journal receipt", async () => {
  const f = await fixture();
  try {
    const item = draft(f, 1, "S", "original 文本"),
      input = params(item);
    const first = f.uploads.open("S", input),
      before = records(f);
    assert.equal(first.transferId, item.op.operationId);
    assert.deepEqual(plain(first), { transferId: item.op.operationId, offset: 0 });
    assert.deepEqual(f.uploads.open("S", input), first);
    assert.equal(records(f), before);
    const firstChunk = item.data.subarray(0, 7);
    assert.equal(append(f, item, 0, firstChunk).offset, 7);
    assert.equal(append(f, item, 7, item.data.subarray(7)).offset, item.data.byteLength);
    const completed = records(f);
    assert.equal(append(f, item, 0, firstChunk).offset, item.data.byteLength);
    assert.equal(records(f), completed);
    assert.equal(f.uploads.inspect("S", first.transferId).state, "complete");
    assert.equal(f.journal.current("S", item.op.inputId), undefined);
    assert.throws(
      () => f.uploads.consume(f.sql, "S", first.transferId, item.target),
      /original transaction/,
    );
    const receipt = commit(f, item);
    assert.equal(receipt.queueVersion, 1);
    assert.deepEqual(plain(receipt.input), item.snapshot);
    assert.equal(f.uploads.inspect("S", first.transferId).state, "consumed");
    assert.equal(f.sql.prepare("SELECT reserved_bytes FROM input_uploads").get().reserved_bytes, 0);
    const committed = records(f);
    assert.equal(f.uploads.open("S", input).offset, item.data.byteLength);
    assert.deepEqual(
      f.journal.write(item.op, () => assert.fail("Receipt replay must not consume twice")),
      receipt,
    );
    assert.deepEqual(f.journal.operation("S", item.op.operationId), receipt);
    f.uploads.close("S", first.transferId);
    assert.equal(records(f), committed);
    const page = f.content.pageQueueContent(
      f.sql,
      "S",
      item.op.inputId,
      1,
      digest(item.data),
      0,
      16 * 1024,
    );
    assert.deepEqual(page.data, item.data);
  } finally {
    f.sql.close();
  }
});

test("S2g scope, immutable parameters, invalid chunks and CAS preserve original records", async () => {
  const f = await fixture();
  try {
    const item = draft(f, 1);
    complete(f, item);
    const original = records(f),
      input = params(item);
    const foreign = draft(f, 2, "other");
    foreign.target.command.inputId = item.op.inputId;
    const changedTarget = {
      ...input,
      target: {
        ...item.target,
        command: {
          ...item.target.command,
          submissionId: uuid(990),
        },
      },
    };
    const checks = [
      () => f.uploads.open("other", input),
      () => f.uploads.inspect("other", item.op.operationId),
      () => f.uploads.close("other", item.op.operationId),
      () =>
        f.uploads.append("other", {
          transferId: item.op.operationId,
          offset: 0,
          dataB64: item.data.toString("base64"),
        }),
      // Same global inputId cannot be occupied by another session before original admission.
      () => f.uploads.open("other", params(foreign)),
      () => f.uploads.open("S", { ...input, bytes: input.bytes + 1 }),
      () => f.uploads.open("S", { ...input, sha256: "0".repeat(64) }),
      () => f.uploads.open("S", changedTarget),
      () => append(f, item, 0, Buffer.from("changed")),
      () => append(f, item, item.data.byteLength + 1, Buffer.from("x")),
      () => f.uploads.append("S", { transferId: item.op.operationId, offset: 0, dataB64: "Zh==" }),
      () => append(f, item, 0, Buffer.alloc(16 * 1024 + 1)),
      () =>
        f.owner.transaction((db) =>
          f.uploads.consume(db, "S", item.op.operationId, changedTarget.target),
        ),
    ];
    for (const check of checks) {
      assert.throws(check);
      assert.equal(records(f), original);
    }
    assert.throws(
      () =>
        f.journal.write(item.op, (db) => {
          f.uploads.consume(db, "S", item.op.operationId, item.target);
          throw new Error("projection failed after consumption");
        }),
      /projection failed/,
    );
    assert.equal(records(f), original);
    const broken = draft(f, 3);
    f.uploads.open("S", { ...params(broken), sha256: "0".repeat(64) });
    append(f, broken, 0, broken.data.subarray(0, 3));
    const partial = records(f);
    assert.throws(() => append(f, broken, 3, broken.data.subarray(3)), /SHA-256/);
    assert.equal(records(f), partial);
    assert.equal(f.uploads.inspect("S", broken.op.operationId).offset, 3);
    const advancing = draft(f, 4);
    complete(f, advancing);
    commit(f, advancing);
    const advanced = records(f);
    assert.throws(() => commit(f, item), /version changed/);
    const staleOpen = draft(f, 5);
    staleOpen.target.command.expectedQueueVersion = 0;
    assert.throws(() => f.uploads.open("S", params(staleOpen)), /version changed/);
    assert.equal(records(f), advanced);
    assert.equal(f.uploads.inspect("S", item.op.operationId).state, "complete");
    assert.equal(f.journal.operation("S", item.op.operationId), undefined);
  } finally {
    f.sql.close();
  }
});

test("S2g a full 32-item queue admits one same-input edit and atomically converts its bytes", async () => {
  const f = await fixture();
  try {
    let old;
    for (let n = 1; n <= 32; n++) {
      const item = draft(f, n, "S", "old");
      complete(f, item);
      commit(f, item);
      old ??= item;
    }
    const full = records(f);
    assert.throws(() => f.uploads.open("S", params(draft(f, 33))), /capacity is full/);
    assert.equal(records(f), full);
    const total = () =>
      f.sql
        .prepare(
          "SELECT SUM(reserved_bytes) AS bytes FROM (SELECT reserved_bytes FROM queue_items UNION ALL SELECT reserved_bytes FROM input_uploads)",
        )
        .get().bytes;
    const originalBytes = total(),
      edited = draft(f, 40, "S", "new, longer body");
    edited.snapshot = { ...edited.snapshot, inputId: old.op.inputId, revision: 2 };
    edited.op = { ...edited.op, inputId: old.op.inputId, kind: "edit", expectedRevision: 1 };
    edited.position = old.position;
    edited.target = {
      kind: "edit",
      sessionId: "S",
      inputId: old.op.inputId,
      operationId: edited.op.operationId,
      submissionId: edited.snapshot.submissionId,
      expectedRevision: 1,
      expectedQueueVersion: 32,
    };
    complete(f, edited);
    assert.equal(total(), originalBytes + edited.data.byteLength);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM queue_items").get().count, 32);
    const receipt = commit(f, edited);
    assert.equal(receipt.queueVersion, 33);
    assert.equal(total(), originalBytes + edited.data.byteLength - old.data.byteLength);
    assert.equal(
      f.sql.prepare("SELECT SUM(reserved_bytes) AS bytes FROM input_uploads").get().bytes,
      0,
    );
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM queue_items").get().count, 32);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_revisions").get().count, 33);
    assert.deepEqual(plain(f.journal.metadata("S", old.op.inputId, 1)), old.snapshot);
    assert.equal(f.journal.current("S", old.op.inputId).snapshot.revision, 2);
    assert.deepEqual(
      f.content.pageQueueContent(f.sql, "S", old.op.inputId, 1, digest(old.data), 0, 16 * 1024)
        .data,
      old.data,
    );
    assert.deepEqual(
      f.journal.operation("S", old.op.operationId).input,
      f.journal.metadata("S", old.op.inputId, 1),
    );
  } finally {
    f.sql.close();
  }
});

test("S2g expiry batches 64 entries, close retains bytes and unknown retains its reservation", async () => {
  const f = await fixture();
  try {
    const items = [];
    for (let n = 1; n <= 65; n++) {
      const item = draft(f, n, `S${Math.floor((n - 1) / 30)}`);
      f.uploads.open(item.op.sessionId, params(item));
      append(f, item, 0, n % 2 ? item.data.subarray(0, 1) : item.data);
      items.push(item);
    }
    const closed = draft(f, 70, "closed"),
      unknown = draft(f, 71, "unknown");
    complete(f, closed);
    complete(f, unknown);
    const chunks = () =>
      JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all());
    const originalChunks = chunks();
    f.uploads.close("closed", closed.op.operationId);
    f.uploads.close("closed", closed.op.operationId);
    // Fixture state injection only; the original database owner's unknown policy is outside S2g.
    f.owner.transaction((db) =>
      db
        .prepare("UPDATE input_uploads SET state='unknown' WHERE transfer_id=?")
        .run(unknown.op.operationId),
    );
    const beforeRefusal = records(f);
    assert.throws(() => f.uploads.close("unknown", unknown.op.operationId), /unknown/);
    assert.throws(() => f.uploads.open("unknown", params(unknown)), /unconfirmed/);
    assert.equal(records(f), beforeRefusal);
    assert.equal(f.uploads.expire(), 0);
    f.advance(f.timeout - 1);
    assert.equal(f.uploads.expire(), 0);
    f.advance(1);
    assert.equal(f.uploads.expire(), 64);
    assert.equal(f.uploads.expire(), 1);
    assert.equal(f.uploads.expire(), 0);
    for (const item of items)
      assert.equal(f.uploads.inspect(item.op.sessionId, item.op.operationId).state, "expired");
    assert.equal(f.uploads.inspect("closed", closed.op.operationId).state, "expired");
    assert.equal(f.uploads.inspect("unknown", unknown.op.operationId).state, "unknown");
    const reservations = f.sql
      .prepare(
        "SELECT SUM(reserved_bytes) AS bytes,SUM(reserved_slots) AS slots FROM input_uploads",
      )
      .get();
    assert.deepEqual({ ...reservations }, { bytes: unknown.data.byteLength, slots: 1 });
    assert.equal(chunks(), originalChunks);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_content").get().count, 67);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_events").get().count, 0);
    const expired = records(f);
    assert.throws(() => f.uploads.open(items[0].op.sessionId, params(items[0])), /expired/);
    assert.throws(() => append(f, items[0], 1, items[0].data.subarray(1)), /expired/);
    assert.equal(records(f), expired);
  } finally {
    // Memory connection only: no file owner, unlink, recursive cleanup or product shutdown path.
    f.sql.close();
  }
});

function stageBody(f, item, body) {
  item.data = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  f.uploads.open(item.op.sessionId, params(item));
  for (let offset = 0; offset < item.data.byteLength; offset += 16 * 1024)
    append(f, item, offset, item.data.subarray(offset, offset + 16 * 1024));
}

test("S2h admission decodes original chunks, commits one receipt and replays without a builder", async () => {
  const f = await fixture({ admission: true });
  try {
    const item = draft(f, 1);
    const body = {
      text: "输入\n".repeat(3200),
      permissionCeiling: "confirm",
      images: [{ mime: "image/png", dataB64: "AA==" }],
      files: [{ path: "unopened/reference.txt" }],
    };
    stageBody(f, item, body); // Syntax/reference bytes only; no image decode or filesystem read.
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_chunks").get().count, 2);
    const admitting = f.admission.commitUpload("S", item.target, "sdk", "auto", originFor("S"));
    assert.equal(f.budget.owners, 1, "The original release promise has not completed yet");
    const receipt = await admitting;
    assert.equal(receipt.queueVersion, 1);
    assert.equal(receipt.input.contentBytes, item.data.byteLength);
    assert.equal(receipt.input.contentSha256, digest(item.data));
    assert.equal(receipt.input.textBytes, Buffer.byteLength(body.text));
    assert.equal(receipt.input.preview, body.text.slice(0, 200).replace(/\s/gu, " "));
    assert.equal(receipt.input.imageCount, 1);
    assert.equal(receipt.input.fileCount, 1);
    assert.equal(receipt.input.source, "sdk");
    assert.equal(receipt.input.permissionCeiling, "confirm");
    assert.equal(f.uploads.inspect("S", item.op.operationId).state, "consumed");
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_revisions").get().count, 1);
    assert.equal(
      f.sql.prepare("SELECT length(user_record_id) AS size FROM input_revisions").get().size,
      36,
    );
    assert.deepEqual(f.journal.operation("S", item.op.operationId), receipt);
    assert.deepEqual(plain(f.journal.current("S", item.op.inputId).snapshot), plain(receipt.input));
    assert.equal(f.budget.reservedBytes, 0);
    assert.equal(f.budget.owners, 0);
    assert.equal(f.budget.assembling, false);
    const beforeReplay = records(f);
    const occupied = f.budget.acquire(1);
    assert.deepEqual(
      await f.admission.commitUpload("S", item.target, "sdk", "auto", originFor("S")),
      receipt,
    );
    assert.equal(f.budget.reservedBytes, occupied.bytes);
    assert.equal(f.budget.owners, 1);
    assert.equal(records(f), beforeReplay);
    await occupied.releaseAfter(Promise.resolve(), () => {});
    assert.equal(f.budget.reservedBytes, 0);
  } finally {
    f.sql.close();
  }
});

test("S2h edits only tighten permission and preserve origin, position and immutable revisions", async () => {
  const f = await fixture({ admission: true });
  try {
    const preceding = draft(f, 1);
    stageBody(f, preceding, { text: "preceding" });
    await f.admission.commitUpload("S", preceding.target, "sdk", "confirm", originFor("S"));
    const original = draft(f, 2);
    stageBody(f, original, { text: "old", permissionCeiling: "confirm" });
    const first = await f.admission.commitUpload(
      "S",
      original.target,
      "cli",
      "auto",
      originFor("S"),
    );
    const position = f.journal.current("S", original.op.inputId).position;
    assert.equal(position, 1);
    let previous = first;
    for (const [n, bodyCeiling, expected] of [
      [3, "full", "confirm"],
      [4, "plan", "plan"],
    ]) {
      f.advance(1000);
      const edit = draft(f, n);
      edit.target = {
        kind: "edit",
        sessionId: "S",
        inputId: original.op.inputId,
        operationId: edit.op.operationId,
        submissionId: edit.snapshot.submissionId,
        expectedRevision: previous.input.revision,
        expectedQueueVersion: previous.queueVersion,
      };
      stageBody(f, edit, { text: `edited-${n}`, permissionCeiling: bodyCeiling });
      previous = await f.admission.commitUpload("S", edit.target, "ui", "full", originFor("S"));
      assert.equal(previous.input.permissionCeiling, expected);
      assert.equal(previous.input.source, "cli");
      assert.equal(previous.input.mode, first.input.mode);
      assert.equal(previous.input.inputId, first.input.inputId);
      assert.equal(previous.input.createdAt, first.input.createdAt);
      assert.equal(previous.input.updatedAt, 1000 + n - 2);
      assert.equal(previous.input.submissionId, edit.snapshot.submissionId);
      assert.equal(f.journal.current("S", original.op.inputId).position, position);
      assert.equal(f.budget.reservedBytes, 0);
    }
    assert.equal(previous.input.revision, 3);
    assert.deepEqual(f.journal.metadata("S", original.op.inputId, 1), first.input);
    assert.deepEqual(f.journal.operation("S", original.op.operationId), first);
    assert.deepEqual(
      f.content.pageQueueContent(
        f.sql,
        "S",
        original.op.inputId,
        1,
        digest(original.data),
        0,
        16 * 1024,
      ).data,
      original.data,
    );
    assert.equal(
      f.sql
        .prepare(
          "SELECT COUNT(DISTINCT user_record_id) AS count FROM input_revisions WHERE input_id=?",
        )
        .get(original.op.inputId).count,
      3,
    );
  } finally {
    f.sql.close();
  }
});

test("S2h interrupt input precedes B/C and unresolved interrupt or unknown preserves its upload", async () => {
  const f = await fixture({ admission: true });
  try {
    const normal = [];
    for (const n of [1, 2]) {
      const item = draft(f, n);
      stageBody(f, item, { text: n === 1 ? "B" : "C" });
      normal.push(
        await f.admission.commitUpload("S", item.target, "cli", "confirm", originFor("S")),
      );
    }
    const activity = {
      sessionId: "S",
      taskId: "original-task",
      agentId: "original-agent",
      generation: 1,
    };
    const priority = draft(f, 3);
    priority.target.command = {
      ...priority.target.command,
      mode: "interrupt-send",
      target: activity,
    };
    stageBody(f, priority, { text: "E" });
    const receipt = await f.admission.commitUpload(
      "S",
      priority.target,
      "ui",
      "confirm",
      originFor("S"),
    );
    assert.equal(receipt.input.delivery, "waitingForStop");
    assert.deepEqual(plain(receipt.input.target), activity);
    assert.deepEqual(plain(f.journal.list("S").data.map((input) => input.preview)), [
      "E",
      "B",
      "C",
    ]);
    assert.equal(f.journal.current("S", normal[0].input.inputId).position, 1);
    assert.equal(f.journal.current("S", normal[1].input.inputId).position, 2);
    const second = draft(f, 4);
    second.target.command = { ...second.target.command, mode: "interrupt-send", target: activity };
    stageBody(f, second, { text: "later interrupt" });
    const beforeSecond = records(f);
    await assert.rejects(
      f.admission.commitUpload("S", second.target, "ui", "confirm", originFor("S")),
      /earlier interrupt/,
    );
    assert.equal(records(f), beforeSecond);
    assert.equal(f.uploads.inspect("S", second.op.operationId).state, "complete");
    const unresolved = draft(f, 5, "U");
    stageBody(f, unresolved, { text: "unresolved" });
    const original = await f.admission.commitUpload(
      "U",
      unresolved.target,
      "cli",
      "confirm",
      originFor("U"),
    );
    const projection = f.journal.current("U", original.input.inputId);
    // A real journal projection represents an already-unconfirmed predecessor; no execution runs.
    f.journal.write(
      {
        ...unresolved.op,
        operationId: uuid(991),
        expectedQueueVersion: 1,
        expectedRevision: 1,
        kind: "recover",
      },
      () => [
        {
          ...projection,
          snapshot: { ...projection.snapshot, delivery: "unknown", physicalState: "unknown" },
        },
      ],
    );
    const afterUnknown = draft(f, 6, "U");
    afterUnknown.target.command = {
      ...afterUnknown.target.command,
      mode: "interrupt-send",
      target: { ...activity, sessionId: "U" },
    };
    stageBody(f, afterUnknown, { text: "cannot pass unknown" });
    const beforeUnknown = records(f);
    await assert.rejects(
      f.admission.commitUpload("U", afterUnknown.target, "sdk", "confirm", originFor("U")),
      /unconfirmed execution/,
    );
    assert.equal(records(f), beforeUnknown);
    assert.equal(f.uploads.inspect("U", afterUnknown.op.operationId).state, "complete");
    assert.equal(f.budget.owners, 0);
    assert.equal(f.budget.reservedBytes, 0);
  } finally {
    f.sql.close();
  }
});

test("S2h confirmed rollback releases parsing capacity while a RAM COMMIT fault retains it", async () => {
  const f = await fixture({ admission: true });
  try {
    for (const [index, raw] of ['{"text":', '{"text":"ok","intent":"other"}'].entries()) {
      const item = draft(f, index + 1);
      stageBody(f, item, raw);
      const before = records(f);
      await assert.rejects(
        f.admission.commitUpload("S", item.target, "cli", "confirm", originFor("S")),
      );
      assert.equal(f.owner.status, "ready");
      assert.equal(f.sql.isTransaction, false);
      assert.equal(records(f), before);
      assert.equal(f.uploads.inspect("S", item.op.operationId).state, "complete");
      assert.equal(f.budget.reservedBytes, 0);
      assert.equal(f.budget.owners, 0);
    }
    const item = draft(f, 3);
    stageBody(f, item, { text: "unconfirmed outcome" });
    const failure = new Error("RAM COMMIT acknowledgement lost");
    f.failNextCommit(failure);
    await assert.rejects(
      f.admission.commitUpload("S", item.target, "cli", "confirm", originFor("S")),
      (error) => error === failure,
    );
    const reserved = f.budget.reservedBytes;
    assert.equal(f.owner.status, "unknown");
    assert.equal(reserved, item.data.byteLength * 4 + 1024 * 1024);
    assert.equal(f.budget.owners, 1);
    assert.equal(f.budget.assembling, true);
    // Raw fixture evidence: the in-memory SQL commit occurred, but the owner has no confirmed ACK.
    assert.equal(
      f.sql.prepare("SELECT state FROM input_uploads WHERE transfer_id=?").get(item.op.operationId)
        .state,
      "consumed",
    );
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM input_events").get().count, 1);
    await assert.rejects(
      f.admission.commitUpload("S", item.target, "cli", "confirm", originFor("S")),
      (error) => error === failure,
    );
    assert.equal(f.budget.reservedBytes, reserved);
    assert.throws(() => f.budget.acquire(1), /capacity is busy/);
  } finally {
    // Close only this RAM connection. This does not assert or release the unknown body lease.
    f.sql.close();
  }
});

function managementInput(f, input, n, extra = {}) {
  return {
    sessionId: input.sessionId,
    inputId: input.inputId,
    operationId: uuid(9000 + n),
    expectedRevision: input.revision,
    expectedQueueVersion: f.journal.version(input.sessionId),
    ...extra,
  };
}

test("S2i pause/resume narrows the original ceiling and withdrawal retains content and receipts", async () => {
  const f = await fixture({ admission: true, management: true });
  try {
    const item = draft(f, 1);
    stageBody(f, item, { text: "original body", permissionCeiling: "auto" });
    const accepted = await f.admission.commitUpload(
      "S",
      item.target,
      "cli",
      "full",
      originFor("S"),
    );
    const original = f.journal.current("S", accepted.input.inputId);
    const paused = f.management.manage("S", "pause", managementInput(f, accepted.input, 1), "full");
    assert.equal(paused.input.delivery, "paused");
    assert.equal(paused.input.revision, 1);
    assert.equal(paused.input.submissionId, accepted.input.submissionId);
    assert.equal(paused.input.permissionCeiling, "auto");
    const request = managementInput(f, paused.input, 2, { action: "resume" });
    const resumed = f.management.manage("S", "resume", request, "confirm");
    assert.equal(resumed.input.delivery, "queued");
    assert.equal(resumed.input.revision, 2);
    assert.notEqual(resumed.input.submissionId, accepted.input.submissionId);
    assert.equal(resumed.input.permissionCeiling, "confirm");
    assert.equal(resumed.input.source, "cli");
    assert.equal(resumed.input.mode, accepted.input.mode);
    assert.equal(resumed.input.reason, undefined);
    assert.equal(f.journal.current("S", accepted.input.inputId).position, original.position);
    const beforeReplay = records(f);
    assert.deepEqual(f.management.manage("S", "resume", request, "full"), resumed);
    assert.equal(records(f), beforeReplay);
    assert.deepEqual(f.journal.operation("S", request.operationId), resumed);
    const revisionRows = f.sql
      .prepare(
        "SELECT content_id,submission_id,user_record_id FROM input_revisions WHERE input_id=? ORDER BY revision",
      )
      .all(accepted.input.inputId);
    assert.equal(revisionRows.length, 2);
    assert.equal(revisionRows[0].content_id, revisionRows[1].content_id);
    assert.notEqual(revisionRows[0].user_record_id, revisionRows[1].user_record_id);
    const withdrawing = managementInput(f, resumed.input, 3);
    const withdrawn = f.management.manage("S", "withdraw", withdrawing, "full");
    assert.equal(withdrawn.input.delivery, "withdrawn");
    assert.equal(withdrawn.input.revision, 2);
    const projection = f.journal.current("S", accepted.input.inputId);
    assert.equal(projection.reservedBytes, 0);
    assert.equal(projection.reservedSlots, 0);
    assert.deepEqual(f.journal.metadata("S", accepted.input.inputId, 1), accepted.input);
    for (const revision of [1, 2])
      assert.deepEqual(
        f.content.pageQueueContent(
          f.sql,
          "S",
          accepted.input.inputId,
          revision,
          digest(item.data),
          0,
          16 * 1024,
        ).data,
        item.data,
      );
    const afterWithdraw = records(f);
    assert.deepEqual(f.management.manage("S", "withdraw", withdrawing, "full"), withdrawn);
    assert.deepEqual(f.management.manage("S", "resume", request, "full"), resumed);
    assert.equal(records(f), afterWithdraw);
  } finally {
    f.sql.close();
  }
});

test("S2i explicit moves include ordinary paused inputs but preserve the interrupt barrier until requeue", async () => {
  const f = await fixture({ admission: true, management: true });
  try {
    const accepted = [];
    for (const [n, text, mode] of [
      [1, "B", "queue"],
      [2, "C", "queue"],
      [3, "E", "interrupt-send"],
    ]) {
      const item = draft(f, n);
      if (mode === "interrupt-send")
        item.target.command = {
          ...item.target.command,
          mode,
          target: {
            sessionId: "S",
            taskId: "original-task",
            agentId: "original-agent",
            generation: 1,
          },
        };
      stageBody(f, item, { text, permissionCeiling: "confirm" });
      accepted.push(await f.admission.commitUpload("S", item.target, "ui", "full", originFor("S")));
    }
    const [b, c, e] = accepted;
    const paused = f.management.manage("S", "pause", managementInput(f, c.input, 10), "full");
    f.management.manage(
      "S",
      "move",
      managementInput(f, paused.input, 11, { beforeInputId: b.input.inputId }),
      "full",
    );
    const order = () => plain(f.journal.list("S").data.map((input) => input.preview));
    assert.deepEqual(order(), ["E", "C", "B"]);
    assert.equal(f.journal.current("S", c.input.inputId).snapshot.delivery, "paused");
    const protectedRecords = records(f);
    assert.throws(
      () => f.management.manage("S", "move", managementInput(f, e.input, 12), "full"),
      /ordinary queue mode/,
    );
    assert.throws(
      () =>
        f.management.manage(
          "S",
          "move",
          managementInput(f, b.input, 13, { beforeInputId: e.input.inputId }),
          "full",
        ),
      /priority barrier/,
    );
    assert.equal(records(f), protectedRecords);
    const previousBytes = f.sql
      .prepare("SELECT SUM(reserved_bytes) AS bytes FROM queue_items")
      .get().bytes;
    const requeue = managementInput(f, e.input, 14, {
      action: "requeue",
      submissionId: uuid(9950),
    });
    const queued = f.management.manage("S", "resume", requeue, "full");
    assert.deepEqual(order(), ["C", "B", "E"]);
    assert.equal(queued.input.inputId, e.input.inputId);
    assert.equal(queued.input.revision, 2);
    assert.equal(queued.input.submissionId, requeue.submissionId);
    assert.equal(queued.input.permissionCeiling, "confirm");
    assert.equal(queued.input.mode, "queue");
    assert.equal(queued.input.delivery, "queued");
    assert.equal(queued.input.adoption, "none");
    assert.equal(queued.input.target, undefined);
    assert.equal(
      f.sql.prepare("SELECT SUM(reserved_bytes) AS bytes FROM queue_items").get().bytes,
      previousBytes,
    );
    assert.deepEqual(f.journal.metadata("S", e.input.inputId, 1), e.input);
    const afterRequeue = records(f);
    assert.deepEqual(f.management.manage("S", "resume", requeue, "full"), queued);
    assert.equal(records(f), afterRequeue);
  } finally {
    f.sql.close();
  }
});

test("S2i started, unknown, adopted, stale and foreign requests leave original records unchanged", async () => {
  const f = await fixture({ admission: true, management: true });
  try {
    const item = draft(f, 1);
    stageBody(f, item, { text: "unchanged" });
    const original = await f.admission.commitUpload(
      "S",
      item.target,
      "sdk",
      "confirm",
      originFor("S"),
    );
    const request = managementInput(f, original.input, 20);
    const before = records(f);
    const invalid = [
      () => f.management.manage("S", "pause", { ...request, expectedQueueVersion: 0 }, "full"),
      () => f.management.manage("S", "pause", { ...request, expectedRevision: 2 }, "full"),
      () => f.management.manage("other", "withdraw", request, "full"),
      () =>
        f.management.manage(
          "other",
          "withdraw",
          { ...request, sessionId: "other", expectedQueueVersion: 0 },
          "full",
        ),
      () => f.management.manage("S", "resume", { ...request, action: "resume" }, "full"),
      () =>
        f.management.manage(
          "S",
          "resume",
          { ...request, action: "requeue", submissionId: uuid(9951) },
          "full",
        ),
      () => f.management.manage("S", "move", { ...request, beforeInputId: uuid(9952) }, "full"),
    ];
    for (const action of invalid) {
      assert.throws(action);
      assert.equal(records(f), before);
    }
    const editing = draft(f, 8);
    editing.target = {
      kind: "edit",
      sessionId: "S",
      inputId: original.input.inputId,
      operationId: editing.op.operationId,
      submissionId: editing.snapshot.submissionId,
      expectedRevision: 1,
      expectedQueueVersion: 1,
    };
    stageBody(f, editing, { text: "reserved edit operation" });
    for (const closed of [false, true]) {
      if (closed) f.uploads.close("S", editing.op.operationId);
      const reservedOperation = records(f);
      assert.throws(
        () =>
          f.management.manage(
            "S",
            "pause",
            { ...request, operationId: editing.op.operationId },
            "full",
          ),
        /upload|operation/,
      );
      assert.equal(records(f), reservedOperation);
      assert.equal(f.journal.operation("S", editing.op.operationId), undefined);
    }
    const variants = [
      { delivery: "dispatching", taskOutcome: "running", physicalState: "pending" },
      { physicalState: "unknown" },
      { adoption: "prepared" },
    ];
    for (const [index, changes] of variants.entries()) {
      const sessionId = `guard-${index}`;
      const subject = draft(f, 2 + index, sessionId);
      if (changes.adoption)
        subject.target.command = {
          ...subject.target.command,
          mode: "steer",
          target: { sessionId, taskId: "original-task", agentId: "original-agent", generation: 1 },
        };
      stageBody(f, subject, { text: "guarded" });
      const accepted = await f.admission.commitUpload(
        sessionId,
        subject.target,
        "cli",
        "confirm",
        originFor(sessionId),
      );
      const previous = f.journal.current(sessionId, subject.op.inputId);
      // Real journal state setup only; this fixture has no Task or execution producer.
      f.journal.write(
        {
          ...subject.op,
          operationId: uuid(9960 + index),
          expectedQueueVersion: 1,
          expectedRevision: 1,
          kind: "recover",
        },
        () => [{ ...previous, snapshot: { ...previous.snapshot, ...changes } }],
      );
      const protectedRecords = records(f);
      assert.throws(
        () =>
          f.management.manage(
            sessionId,
            index === 1 ? "withdraw" : "pause",
            managementInput(f, accepted.input, 30 + index),
            "full",
          ),
        /started|unconfirmed/,
      );
      assert.equal(records(f), protectedRecords);
    }
  } finally {
    f.sql.close();
  }
});

test("A cold unknown predecessor leaves the original paused revision and operation untouched", async () => {
  const f = await coordinatorFixture({ rpc: true, client: true });
  try {
    const a = f.staged(4, "earlier input");
    await f.admission.commitUpload("S", a.target, "cli", "confirm", originFor());
    const b = f.staged(2, "paused draft");
    await f.admission.commitUpload("S", b.target, "cli", "confirm", originFor());
    const patch = (item, n, changes) => {
      const original = f.journal.current("S", item.op.inputId);
      return f.journal.write(
        {
          ...item.op,
          operationId: uuid(994000 + n),
          expectedQueueVersion: f.journal.version("S"),
          expectedRevision: original.snapshot.revision,
          kind: "recover",
        },
        () => [{ ...original, snapshot: { ...original.snapshot, ...changes } }],
      );
    };
    patch(a, 1, { delivery: "accepted", taskOutcome: "unknown", physicalState: "unknown" });
    const { input } = patch(b, 2, { delivery: "paused" });
    const port = queuePort(f);
    class RamQueueRpcError extends Error {
      constructor(rpc) {
        super(rpc.message);
        this.rpc = rpc;
      }
    }
    const client = f.Client.createSessionQueueClient({
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => true,
      getRpcError: (error) => (error instanceof RamQueueRpcError ? error.rpc : undefined),
      async call(method, params) {
        const frame = await port.request(method, plain(params));
        if (frame.error) throw new RamQueueRpcError(frame.error);
        return frame.result;
      },
    });
    await client.claim({ sessionId: "S", permissionCeiling: "confirm" });
    const next = managementInput(f, input, 60, { action: "resume" });
    const before = records(f);
    await assert.rejects(
      client.manage("resume", next),
      (error) =>
        error.kind === "rejected" &&
        error.unconfirmedOrder === true &&
        error.cause.rpc?.data?.outcome === "not_recorded" &&
        error.cause.rpc.data.reason === "conflict" &&
        /unconfirmed execution/.test(error.message),
    );
    assert.equal(records(f), before);
    assert.equal(f.journal.operation("S", next.operationId), undefined);
    assert.equal(f.coordinator.orderedNodes("S").length, 0);
    assert.equal(f.cards.length, 0);

    // A healthy live predecessor still permits explicit queuing. Keep the dispatch stub unused.
    patch(a, 3, { taskOutcome: "running", physicalState: "pending" });
    const allowed = managementInput(f, input, 61, { action: "resume" });
    const resumed = f.management.manage("S", "resume", allowed, "confirm");
    assert.equal(resumed.input.revision, 2);
    assert.equal(resumed.input.delivery, "queued");
    patch(a, 4, { taskOutcome: "unknown", physicalState: "unknown" });
    const after = records(f);
    assert.deepEqual(f.management.manage("S", "resume", allowed, "confirm"), resumed);
    assert.equal(records(f), after);
    assert.equal(f.cards.length, 0);
  } finally {
    f.sql.close();
  }
});

test("Unknown unreserved inputs keep their order across move, resume ties and requeue", async () => {
  const f = await fixture({ admission: true, management: true });
  try {
    const inputs = [];
    for (const [n, mode] of [
      [1, "interrupt-send"],
      [4, "queue"],
      [9, "queue"],
      [10, "queue"],
    ]) {
      const item = draft(f, n);
      if (mode === "interrupt-send")
        item.target.command = {
          ...item.target.command,
          mode,
          target: { sessionId: "S", taskId: "old-task", agentId: "old-agent", generation: 1 },
        };
      stageBody(f, item, { text: `original ${n}` });
      const { input } = await f.admission.commitUpload(
        "S",
        item.target,
        "cli",
        "confirm",
        originFor(),
      );
      inputs.push({ item, input });
    }
    const [interrupt, unknown, left, right] = inputs;
    const unreserved = f.journal.current("S", unknown.input.inputId);
    const earlierPosition = f.journal.current("S", left.input.inputId).position;
    f.journal.write(
      {
        ...unknown.item.op,
        operationId: uuid(994020),
        expectedQueueVersion: f.journal.version("S"),
        expectedRevision: 1,
        kind: "recover",
      },
      () => [
        {
          ...unreserved,
          position: earlierPosition,
          reservedSlots: 0,
          reservedBytes: 0,
          snapshot: {
            ...unreserved.snapshot,
            delivery: "accepted",
            taskOutcome: "cancelled",
            physicalState: "unknown",
          },
        },
      ],
    );
    const paused = f.management.manage("S", "pause", managementInput(f, left.input, 62), "confirm");
    const actions = [
      ["move", managementInput(f, right.input, 63, { beforeInputId: left.input.inputId })],
      ["resume", managementInput(f, paused.input, 64, { action: "resume" })],
      [
        "resume",
        managementInput(f, interrupt.input, 65, { action: "requeue", submissionId: uuid(994021) }),
      ],
    ];
    const before = records(f);
    for (const [kind, request] of actions) {
      assert.throws(
        () => f.management.manage("S", kind, request, "confirm"),
        /unconfirmed execution/,
      );
      assert.equal(records(f), before);
      assert.equal(f.journal.operation("S", request.operationId), undefined);
    }
  } finally {
    f.sql.close();
  }
});

test("S2j cold pages pause saved inputs while retaining priority, reservations and immutable history", async () => {
  const f = await fixture({ admission: true, management: true, recovery: true });
  try {
    const accepted = [];
    for (const [n, text, mode] of [
      [1, "B", "queue"],
      [2, "C", "queue"],
      [3, "E", "interrupt-send"],
    ]) {
      const item = draft(f, n);
      if (mode === "interrupt-send")
        item.target.command = {
          ...item.target.command,
          mode,
          target: { sessionId: "S", taskId: "old-task", agentId: "old-agent", generation: 1 },
        };
      stageBody(f, item, { text, permissionCeiling: "confirm" });
      accepted.push(await f.admission.commitUpload("S", item.target, "ui", "full", originFor("S")));
    }
    f.management.manage("S", "pause", managementInput(f, accepted[1].input, 50), "full");
    const before = accepted.map(({ input }) => f.journal.current("S", input.inputId));
    assert.equal(before[2].snapshot.delivery, "waitingForStop");
    const lastSeq = f.sql.prepare("SELECT last_seq FROM queue_meta").get().last_seq;
    const oldEvents = JSON.stringify(
      f.sql.prepare("SELECT * FROM input_events ORDER BY seq").all(),
    );
    const history = () =>
      JSON.stringify([
        f.sql.prepare("SELECT * FROM input_revisions ORDER BY rowid").all(),
        f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all(),
      ]);
    const oldHistory = history();
    const recovery = new f.Recovery(f.owner);
    const untouched = records(f);
    for (const limit of [0, 21, 1.5]) assert.throws(() => recovery.advance(limit), /page size/);
    assert.equal(records(f), untouched);
    f.advance(1000);
    assert.deepEqual(plain(recovery.advance(1)), { scanned: 1, changed: 1, done: false });
    assert.equal(
      f.journal.current("S", accepted[1].input.inputId).snapshot.reason,
      before[1].snapshot.reason,
    );
    assert.deepEqual(plain(recovery.advance(2)), { scanned: 2, changed: 2, done: true });
    assert.deepEqual(plain(f.journal.list("S").data.map((input) => input.preview)), [
      "E",
      "B",
      "C",
    ]);
    for (const original of before) {
      const after = f.journal.current("S", original.snapshot.inputId);
      assert.deepEqual(
        plain(after),
        plain({
          ...original,
          snapshot: {
            ...original.snapshot,
            delivery: "paused",
            updatedAt: 1001,
            reason:
              "Paused after daemon restart; explicit current session authorization is required",
          },
        }),
      );
    }
    assert.equal(history(), oldHistory);
    assert.equal(
      JSON.stringify(
        f.sql.prepare("SELECT * FROM input_events WHERE seq<=? ORDER BY seq").all(lastSeq),
      ),
      oldEvents,
    );
    for (const receipt of accepted)
      assert.deepEqual(f.journal.operation("S", receipt.operationId), receipt);
    const recovered = records(f);
    assert.deepEqual(plain(recovery.advance()), { scanned: 0, changed: 0, done: true });
    assert.deepEqual(plain(new f.Recovery(f.owner).advance()), {
      scanned: 3,
      changed: 0,
      done: true,
    });
    assert.equal(records(f), recovered);
  } finally {
    f.sql.close();
  }
});

test("S2j cold execution and steer facts remain unknown without inventing a Task or physical settlement", async () => {
  const f = await fixture({ recovery: true });
  try {
    const states = [
      { delivery: "dispatching", taskOutcome: "pending", physicalState: "pending" },
      { delivery: "accepted", taskOutcome: "running", physicalState: "pending" },
      { delivery: "accepted", taskOutcome: "completed", physicalState: "pending" },
      { delivery: "accepted", taskOutcome: "failed", physicalState: "settled" },
      { mode: "steer", adoption: "historySaved", physicalState: "pending" },
      { mode: "steer", adoption: "prepared" },
      { mode: "steer", delivery: "withdrawn", adoption: "unconsumed" },
    ];
    const originals = [];
    for (const [index, state] of states.entries()) {
      const item = draft(f, index + 1, `cold-${index}`);
      complete(f, item);
      commit(f, item);
      const current = f.journal.current(item.op.sessionId, item.op.inputId);
      const snapshot = { ...current.snapshot, ...state };
      if (state.mode === "steer")
        snapshot.target = {
          sessionId: item.op.sessionId,
          taskId: "old-task",
          agentId: "old-agent",
          generation: 2,
        };
      if (state.delivery === "accepted")
        snapshot.receipt = {
          version: 1,
          status: "accepted",
          sessionId: item.op.sessionId,
          submissionId: snapshot.submissionId,
          taskId: `persisted-${index}`,
          rootTaskId: `persisted-${index}`,
          createdAt: 900,
        };
      // Only real journal fixture setup: these persisted receipts are not live Task evidence.
      f.journal.write(
        {
          ...item.op,
          operationId: uuid(10000 + index),
          expectedQueueVersion: 1,
          expectedRevision: 1,
          kind: "recover",
        },
        () => [
          {
            ...current,
            snapshot,
            ...(state.delivery === "withdrawn" ? { reservedBytes: 0, reservedSlots: 0 } : {}),
          },
        ],
      );
      originals.push(f.journal.current(item.op.sessionId, item.op.inputId));
    }
    const historicalReceipts = states.map((_, index) =>
      f.journal.operation(`cold-${index}`, uuid(10000 + index)),
    );
    const recovery = new f.Recovery(f.owner);
    assert.deepEqual(plain(recovery.advance(4)), { scanned: 4, changed: 3, done: false });
    assert.deepEqual(plain(recovery.advance(4)), { scanned: 3, changed: 2, done: true });
    for (const [index, original] of originals.entries()) {
      const current = f.journal.current(original.snapshot.sessionId, original.snapshot.inputId);
      for (const key of ["position", "reservedBytes", "reservedSlots"])
        assert.equal(current[key], original[key]);
      for (const key of ["inputId", "revision", "submissionId", "contentSha256", "adoption"])
        assert.equal(current.snapshot[key], original.snapshot[key]);
      assert.deepEqual(current.snapshot.receipt, original.snapshot.receipt);
      assert.deepEqual(
        f.journal.operation(`cold-${index}`, uuid(10000 + index)),
        historicalReceipts[index],
      );
      if (index === 3 || index === 6) {
        assert.deepEqual(current, original);
        continue;
      }
      assert.equal(current.snapshot.physicalState, "unknown");
      assert.equal(
        current.snapshot.taskOutcome,
        index === 2 ? "completed" : original.snapshot.mode === "steer" ? "none" : "unknown",
      );
      assert.equal(current.snapshot.delivery, index === 1 || index === 2 ? "accepted" : "unknown");
      assert.ok(current.snapshot.reason.length > 0);
    }
    const unchanged = records(f);
    assert.deepEqual(plain(new f.Recovery(f.owner).advance()), {
      scanned: 7,
      changed: 0,
      done: true,
    });
    assert.equal(records(f), unchanged);
  } finally {
    f.sql.close();
  }
});

test("S2j a failed recovery write keeps its cursor and an unconfirmed commit retains the original unavailable owner", async () => {
  const f = await fixture({ recovery: true });
  try {
    const items = [];
    for (let n = 1; n <= 3; n++) {
      const item = draft(f, n);
      complete(f, item);
      commit(f, item);
      items.push(item);
    }
    const failure = new Error("second cold write rolled back");
    const transaction = f.owner.transaction.bind(f.owner);
    let writes = 0;
    f.owner.transaction = (operation) =>
      transaction((db) => {
        const result = operation(db);
        if (++writes === 2) throw failure;
        return result;
      });
    const recovery = new f.Recovery(f.owner);
    assert.throws(
      () => recovery.advance(3),
      (error) => error === failure,
    );
    assert.deepEqual(
      items.map((item) => f.journal.current("S", item.op.inputId).snapshot.delivery),
      ["paused", "queued", "queued"],
    );
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS count FROM input_events WHERE event_kind='recover'").get()
        .count,
      1,
    );
    assert.deepEqual(plain(recovery.advance(3)), { scanned: 2, changed: 2, done: true });
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS count FROM input_events WHERE event_kind='recover'").get()
        .count,
      3,
    );
  } finally {
    f.sql.close();
  }
  const unknown = await fixture({ recovery: true });
  try {
    const item = draft(unknown, 1);
    complete(unknown, item);
    commit(unknown, item);
    const recovery = new unknown.Recovery(unknown.owner);
    const failure = new Error("RAM commit confirmation missing");
    unknown.failNextCommit(failure);
    assert.throws(
      () => recovery.advance(),
      (error) => error === failure,
    );
    assert.equal(unknown.owner.status, "unknown");
    const saved = records(unknown);
    assert.throws(
      () => recovery.advance(),
      (error) => error === failure,
    );
    assert.equal(records(unknown), saved);
    assert.equal(
      unknown.sql
        .prepare("SELECT COUNT(*) AS count FROM input_events WHERE event_kind='recover'")
        .get().count,
      1,
    );
  } finally {
    // Only the RAM fixture connection closes; no claim about native unknown-owner cleanup.
    unknown.sql.close();
  }
});

function originFor(sessionId = "S") {
  return {
    version: 1,
    source: {
      sessionId,
      path: "/ram/project",
      physical: "/ram/project",
      key: "/ram/project",
      entity: "inode:1:2",
    },
  };
}
function dispatchFact(f, input, origin, n = 1) {
  const previous = f.journal.current(input.sessionId, input.inputId);
  const dispatch = {
    version: 1,
    submission: {
      version: 1,
      sessionId: input.sessionId,
      submissionId: input.submissionId,
      kind: "message",
      requestFingerprint: digest(`original-core-fingerprint-${n}`),
    },
    origin,
  };
  const op = {
    sessionId: input.sessionId,
    inputId: input.inputId,
    operationId: uuid(20000 + n),
    fingerprint: digest(`dispatch-${n}`),
    expectedRevision: input.revision,
    expectedQueueVersion: f.journal.version(input.sessionId),
    recordedAt: 1000,
    kind: "dispatching",
  };
  const projection = {
    ...previous,
    snapshot: {
      ...previous.snapshot,
      delivery: "dispatching",
      taskOutcome: "pending",
      physicalState: "pending",
    },
    dispatch,
  };
  return { op, projection, dispatch };
}

test("S3b original source survives edits and missing root identity pauses durable admission", async () => {
  const f = await fixture({ admission: true, management: true, facts: true });
  try {
    const item = draft(f, 1),
      origin = originFor();
    stageBody(f, item, { text: "original" });
    const accepted = await f.admission.commitUpload("S", item.target, "cli", "confirm", origin);
    assert.deepEqual(plain(f.journal.origin("S", item.snapshot.inputId)), origin);
    assert.equal(Object.hasOwn(accepted.input, "origin"), false);
    const edit = draft(f, 2);
    edit.target = {
      kind: "edit",
      sessionId: "S",
      inputId: item.snapshot.inputId,
      operationId: edit.op.operationId,
      submissionId: edit.snapshot.submissionId,
      expectedRevision: 1,
      expectedQueueVersion: 1,
    };
    stageBody(f, edit, { text: "edited" });
    const unchanged = records(f);
    await assert.rejects(
      f.admission.commitUpload("S", edit.target, "ui", "confirm", {
        ...origin,
        source: { ...origin.source, entity: "inode:1:3" },
      }),
    );
    assert.equal(records(f), unchanged);
    const edited = await f.admission.commitUpload("S", edit.target, "ui", "confirm", origin);
    assert.equal(edited.input.revision, 2);
    assert.deepEqual(plain(f.journal.origin("S", item.snapshot.inputId)), origin);
    assert.deepEqual(f.journal.metadata("S", item.snapshot.inputId, 1), accepted.input);
    const unknownRoot = draft(f, 3, "unknown-root"),
      unknownOrigin = originFor("unknown-root");
    delete unknownOrigin.source.entity;
    stageBody(f, unknownRoot, { text: "keep this draft" });
    const paused = await f.admission.commitUpload(
      "unknown-root",
      unknownRoot.target,
      "cli",
      "confirm",
      unknownOrigin,
    );
    assert.equal(paused.input.delivery, "paused");
    assert.ok(paused.input.reason.length > 0);
    assert.equal(f.journal.origin("unknown-root", paused.input.inputId).source.entity, undefined);
    const noSource = draft(f, 5, "missing-source");
    stageBody(f, noSource, { text: "keep input without source" });
    const missing = await f.admission.commitUpload(
      "missing-source",
      noSource.target,
      "unknown",
      "confirm",
    );
    assert.equal(missing.input.delivery, "paused");
    assert.ok(missing.input.reason.length > 0);
    assert.equal(f.journal.origin("missing-source", missing.input.inputId), undefined);
    const legacy = draft(f, 4, "legacy");
    complete(f, legacy);
    commit(f, legacy);
    assert.equal(f.journal.origin("legacy", legacy.snapshot.inputId), undefined);
    assert.equal(f.journal.metadata("legacy", legacy.snapshot.inputId).preview, "draft");
  } finally {
    f.sql.close();
  }
});

test("S3b event facts bind only their primary input and original revision without overwriting dispatch", async () => {
  const f = await fixture({ admission: true, facts: true });
  try {
    const item = draft(f, 1),
      origin = originFor();
    stageBody(f, item, { text: "input" });
    const accepted = await f.admission.commitUpload("S", item.target, "cli", "confirm", origin);
    const { op, projection, dispatch } = dispatchFact(f, accepted.input, origin);
    const before = records(f);
    const variants = [
      {
        ...projection,
        dispatch: {
          ...dispatch,
          submission: { ...dispatch.submission, submissionId: uuid(22000) },
        },
      },
      {
        ...projection,
        dispatch: { ...dispatch, submission: { ...dispatch.submission, sessionId: "foreign" } },
      },
      {
        ...projection,
        dispatch: {
          ...dispatch,
          origin: { ...origin, source: { ...origin.source, entity: "changed" } },
        },
      },
      { ...projection, origin },
    ];
    for (const value of variants) {
      assert.throws(() => f.journal.write(op, () => [value]));
      assert.equal(records(f), before);
    }
    assert.throws(() => f.journal.write({ ...op, kind: "pause" }, () => [projection]));
    assert.equal(records(f), before);
    const result = f.journal.write(op, () => [projection]);
    assert.deepEqual(plain(f.journal.dispatch("S", accepted.input.inputId, 1)), dispatch);
    assert.equal(f.journal.dispatch("other", accepted.input.inputId, 1), undefined);
    assert.equal(f.journal.dispatch("S", accepted.input.inputId, 2), undefined);
    const saved = records(f);
    assert.deepEqual(
      f.journal.write(op, () => {
        assert.fail("Original operation replay must not rerun dispatch");
      }),
      result,
    );
    assert.throws(() =>
      f.journal.write(
        { ...op, operationId: uuid(22001), expectedQueueVersion: result.queueVersion },
        () => [projection],
      ),
    );
    assert.equal(records(f), saved);
  } finally {
    f.sql.close();
  }
});

test("S3b task lookup calls the actual core fingerprint matcher and never invents missing or conflicting tasks", async () => {
  const f = await fixture({ admission: true, management: true, facts: true });
  try {
    const item = draft(f, 1),
      origin = originFor();
    stageBody(f, item, { text: "original" });
    const accepted = await f.admission.commitUpload("S", item.target, "sdk", "confirm", origin);
    const { op, projection, dispatch } = dispatchFact(f, accepted.input, origin);
    f.journal.write(op, () => [projection]);
    const task = {
      id: "original-task",
      rootTaskId: "original-task",
      title: "original",
      acceptance: "answer",
      status: "completed",
      dependencies: [],
      acceptanceMet: true,
      createdAt: 1000,
      updatedAt: 1001,
      nextGeneration: 1,
      sessionSubmission: dispatch.submission,
    };
    let cards = [];
    const commands = new f.SubmissionCommands({ taskCards: () => cards }, { now: () => 1000 });
    const bus = { findSessionSubmission: commands.find.bind(commands) };
    const before = records(f);
    assert.equal(f.journal.findTask("S", accepted.input.inputId, 1, bus), undefined);
    assert.throws(() => f.journal.findTask("S", accepted.input.inputId, 2, bus));
    cards = [task];
    const found = f.journal.findTask("S", accepted.input.inputId, 1, bus);
    assert.equal(found.id, "original-task");
    assert.equal(found.status, "completed");
    assert.equal(f.journal.current("S", accepted.input.inputId).snapshot.physicalState, "pending");
    cards = [
      {
        ...task,
        sessionSubmission: {
          ...task.sessionSubmission,
          requestFingerprint: digest("different original"),
        },
      },
    ];
    assert.throws(() => f.journal.findTask("S", accepted.input.inputId, 1, bus), /UUID/);
    assert.equal(records(f), before);
  } finally {
    f.sql.close();
  }
});

const executionGate = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const executionFlush = async () => {
  for (let index = 0; index < 80; index++) await Promise.resolve();
};

// S3e keeps the real core UUID/fingerprint/queue implementation. Only the Supervisor's
// Task acceptance, worker result and captured physical promise are explicit RAM boundaries.
// This is not a real model/resource-cleanup or SessionManager filesystem integration test.
async function executionFixture(options = {}) {
  const f = await fixture({
    admission: true,
    management: true,
    facts: true,
    execution: true,
    ...(options.coordinator ? { runtime: true, coordinator: true } : {}),
    ...(options.rpc ? { rpc: true } : {}),
    ...(options.client ? { client: true } : {}),
  });
  const { Submissions, Operations, Controls, Execution, state } = f.execution;
  const approval = new AsyncLocalStorage(),
    noninteractive = new AsyncLocalStorage();
  const cards = [],
    captured = new Map(),
    seen = [],
    nodes = [];
  Object.assign(state, { mode: "confirm", eligible: true, worker: 0, prepare: 0 });
  const run = (action) => approval.run("original-owner", () => noninteractive.run(false, action));
  const mark = (name) => seen.push([name, approval.getStore(), noninteractive.getStore()]);
  const commands = new f.SubmissionCommands({ taskCards: () => cards }, { now: () => 1000 });
  const bus = { findSessionSubmission: commands.find.bind(commands) };
  const entry = { session: { id: "S", workspaceRoot: "/ram/project", history: [] }, scout: {} };
  const otherEntry = options.coordinator
    ? { session: { id: "other", workspaceRoot: "/ram/other", history: [] }, scout: {} }
    : undefined;
  const turns = {
    assertReady() {},
    captureTask: (id) => captured.get(id),
    async run(_entry, operation, _kind, submission, onAccepted, _ceiling, beforeTaskStart) {
      const id = `ram-task-${cards.length + 1}`;
      const task = {
        id,
        rootTaskId: id,
        title: "RAM task",
        acceptance: "RAM answer",
        status: "pending",
        dependencies: [],
        acceptanceMet: false,
        createdAt: 1000,
        updatedAt: 1000,
        nextGeneration: 1,
        sessionSubmission: submission,
      };
      cards.push(task);
      const physical = executionGate();
      captured.set(id, {
        done: physical.promise,
        physical,
        controller: new AbortController(),
        identity: { sessionId: "S", taskId: id, agentId: "ram-ant", generation: 1 },
        returned: false,
        workspaceRoot: "/ram/project",
        sourceExecutionRoot: "/ram/project",
        sourceKind: "session",
        assertSourceCurrent() {},
      });
      const receipt = {
        version: 1,
        status: "accepted",
        sessionId: "S",
        submissionId: submission.submissionId,
        taskId: id,
        rootTaskId: id,
        createdAt: 1000,
      };
      onAccepted(receipt);
      mark("task-accepted");
      try {
        await beforeTaskStart(receipt);
        const answer = await operation({});
        task.status = "completed";
        task.acceptanceMet = true;
        return answer;
      } catch (error) {
        task.status = "failed";
        throw error;
      } finally {
        captured.get(id).returned = true;
      }
    },
    async message() {
      state.worker++;
      mark("worker");
      if (state.worker === 1 && state.firstWorkerGate) await state.firstWorkerGate.promise;
      return "RAM answer";
    },
  };
  const failures = [];
  const coreNodes = [];
  const ops = new Operations(new AbortController().signal, (error) => failures.push(error));
  const core = new Submissions(
    { bus, getMode: () => state.mode },
    new AbortController().signal,
    (id) => (id === "S" ? entry : id === "other" ? otherEntry : undefined),
    () => false,
    ops.enqueue.bind(ops),
    turns,
    { assertSettled() {} },
    async () => {},
    (...args) => {
      const node = ops.admit(...args);
      coreNodes.push(node);
      return node;
    },
  );
  const sessions = {
    inputSource: core.source.bind(core),
    status: (sessionId) => ({ sessionId, permissionMode: state.mode }),
    captureTask: turns.captureTask,
    admitSubmission(sessionId, submissionId, prepare, controls) {
      const node = core.admit(
        sessionId,
        submissionId,
        async () => {
          state.prepare++;
          return prepare();
        },
        {
          ...controls,
          beforeDispatch: async (...args) => {
            mark("before-dispatch");
            state.beforeDispatch?.(...args);
            await controls.beforeDispatch(...args);
            mark("dispatch-confirmed");
          },
          beforeTaskStart: async (...args) => {
            mark("before-receipt");
            state.beforeReceipt?.(...args);
            await controls.beforeTaskStart(...args);
            mark("receipt-confirmed");
          },
        },
      );
      nodes.push(node);
      return node;
    },
  };
  const controls = new Controls({
    sessions,
    ownerId: "original-owner",
    instanceId: "ram-instance",
    eligible: () => state.eligible,
    approvals: {
      assertInteractiveOwner(owner) {
        assert.equal(approval.getStore(), owner, "Original approval ALS must be retained");
        assert.equal(
          noninteractive.getStore(),
          false,
          "Original noninteractive ALS must be retained",
        );
      },
    },
  });
  const grant = run(() => controls.claim({ sessionId: "S", permissionCeiling: "confirm" }));
  return Object.assign(f, {
    state,
    cards,
    captured,
    nodes,
    seen,
    failures,
    ops,
    core,
    controls,
    grant,
    run,
    bus,
    sessions,
    coreNodes,
    async input(n, text = `bounded input ${n}`, mode = "queue", target) {
      const item = draft(f, n);
      item.target.command.mode = mode;
      if (target !== undefined) item.target.command.target = target;
      stageBody(f, item, { text, permissionCeiling: "confirm" });
      const receipt = await f.admission.commitUpload(
        "S",
        item.target,
        "cli",
        "confirm",
        originFor(),
      );
      return receipt.input;
    },
    consumer(input, interruption) {
      return new Execution(
        {
          owner: f.owner,
          budget: f.budget,
          sessions,
          bus,
          controls,
          grant,
          isStopping: () => state.stopping === true,
        },
        {
          sessionId: input.sessionId,
          inputId: input.inputId,
          revision: input.revision,
        },
        interruption,
      );
    },
    current(input) {
      return f.journal.current("S", input.inputId).snapshot;
    },
    finish(taskId) {
      captured.get(taskId).physical.resolve({ agentId: "ram-ant", generation: 1 });
    },
  });
}

// Runtime constructor receives the same explicit RAM owner facade. Real file/database
// opening and default-daemon factories are not loaded; close below only records ordering.
function runtimeOwner(f, opened = Promise.resolve()) {
  const calls = [];
  let closed = false;
  f.owner.open = async () => {
    calls.push("open");
    await opened;
  };
  f.owner.close = async () => {
    calls.push("close");
    closed = true;
  };
  Object.defineProperty(f.owner, "physicallyClosed", { get: () => closed });
  return { runtime: new f.Runtime(), calls };
}

test("S3e both durable barriers precede worker and terminal Task still waits for original physical completion before FIFO release", async () => {
  const f = await executionFixture();
  try {
    const first = await f.input(91, "first body 文本"),
      second = await f.input(92, "second body");
    const a = f.consumer(first),
      b = f.consumer(second);
    const firstNode = f.run(() => a.admit()),
      secondNode = f.run(() => b.admit());
    const firstResult = await firstNode.result;
    assert.equal(firstResult.status, "completed");
    assert.equal(f.cards[0].status, "completed");
    assert.equal(f.cards.length, 1);
    assert.equal(f.state.prepare, 1);
    assert.equal(f.state.worker, 1);
    assert.equal(f.current(first).delivery, "accepted");
    assert.equal(f.current(first).physicalState, "pending");
    assert.equal(f.current(second).delivery, "queued");
    assert.equal(f.budget.owners, 1);
    assert.ok(a.bodyReservedBytes > 0);
    assert.equal(b.bodyReservedBytes, 0);
    assert.deepEqual(
      plain(f.journal.dispatch("S", first.inputId, 1).submission),
      plain(f.cards[0].sessionSubmission),
    );
    assert.equal(f.journal.findTask("S", first.inputId, 1, f.bus).id, firstResult.receipt.taskId);
    assert.deepEqual(
      f.seen.map((row) => row[0]),
      [
        "before-dispatch",
        "dispatch-confirmed",
        "task-accepted",
        "before-receipt",
        "receipt-confirmed",
        "worker",
      ],
    );
    for (const row of f.seen) assert.deepEqual(row.slice(1), ["original-owner", false]);
    f.finish(firstResult.receipt.taskId);
    await firstNode.done;
    const secondResult = await secondNode.result;
    assert.equal(f.current(first).physicalState, "settled");
    assert.equal(f.current(first).taskOutcome, "completed");
    assert.equal(a.bodyReservedBytes, 0);
    assert.equal(f.cards.length, 2);
    assert.equal(f.budget.owners, 1);
    f.finish(secondResult.receipt.taskId);
    await secondNode.done;
    assert.equal(f.budget.owners, 0);
    assert.equal(f.budget.reservedBytes, 0);
    assert.equal(f.ops.hasQueued("S"), false);
  } finally {
    f.sql.close();
  }
});

test("S3e changed root, revoked authority and tightened prepared ceiling pause before Task and install the same UUID barrier", async () => {
  for (const change of ["root", "authority", "ceiling"]) {
    const f = await executionFixture();
    try {
      const input = await f.input(93),
        consumer = f.consumer(input);
      f.state.beforeDispatch = () => {
        if (change === "root") f.state.source = { ...f.state.source, entity: "inode:replaced" };
        if (change === "authority") f.controls.close();
        if (change === "ceiling") f.state.mode = "plan";
      };
      const original = f.run(() => consumer.admit());
      await assert.rejects(original.result);
      await original.done;
      assert.equal(original.state, "settled", change);
      assert.notEqual(consumer.node, original);
      assert.equal(consumer.node.state, "paused", change);
      assert.equal(f.nodes.length, 2);
      assert.equal(f.current(input).delivery, "paused");
      assert.equal(f.current(input).submissionId, input.submissionId);
      assert.equal(f.journal.dispatch("S", input.inputId, 1), undefined);
      assert.equal(f.cards.length, 0);
      assert.equal(f.state.worker, 0);
      assert.equal(f.budget.owners, 0);
      assert.equal(consumer.bodyReservedBytes, 0);
      assert.ok(consumer.failure instanceof Error);
      assert.equal(consumer.node.withdraw(), true);
      await assert.rejects(consumer.node.result);
      await consumer.node.done;
    } finally {
      f.sql.close();
    }
  }
});

test("S3e lost dispatch or receipt COMMIT confirmation retains the original node and body without retry or worker", async () => {
  for (const barrier of ["dispatch", "receipt"]) {
    const f = await executionFixture();
    try {
      const input = await f.input(94),
        after = await f.input(95);
      const consumer = f.consumer(input),
        follower = f.consumer(after);
      const failure = new Error(`RAM ${barrier} COMMIT acknowledgement lost`);
      f.state[barrier === "dispatch" ? "beforeDispatch" : "beforeReceipt"] = () =>
        f.failNextCommit(failure);
      const node = f.run(() => consumer.admit()),
        next = f.run(() => follower.admit());
      await assert.rejects(node.result, (error) => error === failure);
      if (barrier === "receipt") f.finish(f.cards[0].id);
      await executionFlush();
      assert.equal(f.owner.status, "unknown");
      assert.equal(node.state, "blocked");
      assert.equal(consumer.node, node);
      assert.equal(
        f.run(() => consumer.admit()),
        node,
      );
      assert.equal(next.state, "queued");
      assert.equal(f.state.prepare, 1);
      assert.equal(f.cards.length, barrier === "receipt" ? 1 : 0);
      assert.equal(f.state.worker, 0);
      assert.equal(f.budget.owners, 1);
      assert.ok(consumer.bodyReservedBytes > 0);
      assert.equal(follower.bodyReservedBytes, 0);
      assert.equal(f.nodes.length, 2);
      assert.equal(
        f.sql.prepare("SELECT COUNT(*) AS n FROM input_events WHERE event_kind='dispatching'").get()
          .n,
        1,
      );
      assert.equal(
        f.sql.prepare("SELECT COUNT(*) AS n FROM input_events WHERE event_kind='accepted'").get().n,
        barrier === "receipt" ? 1 : 0,
      );
      assert.equal(next.withdraw(), true);
      await assert.rejects(next.result);
    } finally {
      // Only the RAM connection is disposed. Unknown production ownership is intentionally retained.
      f.sql.close();
    }
  }
});

test("S3e paused withdrawal never prepares a body and interrupt-send waits for the exact original done", async () => {
  const f = await executionFixture();
  try {
    const saved = await f.input(96),
      paused = f.consumer(saved);
    const pausedNode = f.run(() => paused.admit({ paused: true }));
    await executionFlush();
    assert.equal(f.state.prepare, 0);
    assert.equal(f.budget.owners, 0);
    f.management.manage(
      "S",
      "withdraw",
      {
        sessionId: "S",
        inputId: saved.inputId,
        operationId: uuid(96001),
        expectedQueueVersion: f.journal.version("S"),
        expectedRevision: 1,
      },
      "confirm",
    );
    assert.equal(pausedNode.withdraw(), true);
    await assert.rejects(pausedNode.result);
    await pausedNode.done;
    assert.equal(f.current(saved).delivery, "withdrawn");
    const identity = {
      sessionId: "S",
      taskId: "original-running",
      agentId: "ram-ant",
      generation: 7,
    };
    const input = await f.input(97, "after exact stop", "interrupt-send", identity);
    const physical = executionGate();
    const consumer = f.consumer(input, { identity, done: physical.promise });
    const node = f.run(() => consumer.admit());
    await executionFlush();
    assert.equal(f.current(input).delivery, "waitingForStop");
    assert.equal(f.cards.length, 0);
    assert.equal(f.budget.owners, 0);
    physical.resolve({ agentId: "ram-ant", generation: 7 });
    const result = await node.result;
    assert.equal(f.cards.length, 1);
    assert.equal(f.state.worker, 1);
    assert.equal(f.current(input).physicalState, "pending");
    f.finish(result.receipt.taskId);
    await node.done;
    assert.equal(f.current(input).physicalState, "settled");
    assert.equal(f.budget.owners, 0);
  } finally {
    f.sql.close();
  }
});

test("S3e exact full fingerprint conflict after physical completion keeps an unknown barrier and its original body", async () => {
  const f = await executionFixture();
  try {
    const input = await f.input(98),
      consumer = f.consumer(input);
    const node = f.run(() => consumer.admit());
    const result = await node.result;
    const original = f.journal.dispatch("S", input.inputId, 1).submission;
    assert.equal(original.requestFingerprint, f.cards[0].sessionSubmission.requestFingerprint);
    f.cards[0].sessionSubmission = {
      ...f.cards[0].sessionSubmission,
      requestFingerprint: digest("different request with the same UUID"),
    };
    f.finish(result.receipt.taskId);
    await executionFlush();
    assert.equal(node.state, "blocked");
    assert.equal(f.current(input).physicalState, "unknown");
    assert.equal(f.current(input).taskOutcome, "unknown");
    assert.equal(f.cards.length, 1);
    assert.equal(f.budget.owners, 1);
    assert.ok(consumer.bodyReservedBytes > 0);
    assert.ok(consumer.failure instanceof Error);
    assert.equal(
      f.run(() => consumer.admit()),
      node,
    );
  } finally {
    f.sql.close();
  }
});

test("S3f runtime confirms cold recovery before legacy admission and retains original history", async () => {
  const f = await fixture({ runtime: true });
  try {
    const item = draft(f, 81);
    complete(f, item);
    commit(f, item);
    const chunks = JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks").all());
    const opened = executionGate();
    const { runtime, calls } = runtimeOwner(f, opened.promise);
    assert.throws(() => runtime.assertLegacySessionInput("S"), /unavailable/);
    const opening = runtime.open();
    assert.equal(runtime.open(), opening);
    assert.equal(runtime.ready, false);
    opened.resolve();
    await opening;
    assert.equal(runtime.ready, true);
    assert.deepEqual(calls, ["open"]);
    assert.equal(f.journal.current("S", item.snapshot.inputId).snapshot.delivery, "paused");
    assert.throws(() => runtime.assertLegacySessionInput("S"), /已保存/);
    assert.doesNotThrow(() => runtime.assertLegacySessionInput("empty"));
    assert.equal(runtime.hasActiveWork, false);
    assert.equal(JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks").all()), chunks);
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS n FROM input_events WHERE event_kind='input'").get().n,
      1,
    );
    const previous = f.journal.current("S", item.snapshot.inputId);
    f.journal.write(
      {
        ...item.op,
        operationId: uuid(8199),
        expectedRevision: 1,
        expectedQueueVersion: f.journal.version("S"),
        kind: "recover",
      },
      () => [
        {
          ...previous,
          reservedBytes: 0,
          reservedSlots: 0,
          snapshot: {
            ...previous.snapshot,
            delivery: "accepted",
            taskOutcome: "completed",
            physicalState: "unknown",
          },
        },
      ],
    );
    assert.throws(() => runtime.assertLegacySessionInput("S"), /已保存/);
    await runtime.close();
    assert.equal(runtime.physicallyClosed, true);
    assert.deepEqual(calls, ["open", "close"]);
    assert.throws(() => runtime.assertAccepting(), /unavailable/);
  } finally {
    f.sql.close();
  }
});

test("S3f stop pauses across the 20-row page before close and refuses a body with unknown physical completion", async () => {
  const f = await fixture({ runtime: true });
  try {
    const { runtime, calls } = runtimeOwner(f);
    await runtime.open();
    for (let n = 1; n <= 21; n++) {
      const item = draft(f, n);
      complete(f, item);
      commit(f, item);
    }
    const chunks = JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all());
    const transaction = f.owner.transaction.bind(f.owner);
    const rollback = new Error("RAM shutdown pause confirmed rollback");
    let writes = 0;
    f.owner.transaction = (operation) =>
      transaction((db) => {
        const result = operation(db);
        if (++writes === 2) throw rollback;
        return result;
      });
    f.owner.close = async () => {
      assert.equal(
        f.sql
          .prepare(
            "SELECT COUNT(*) AS n FROM queue_items WHERE json_extract(snapshot_json,'$.delivery')='paused'",
          )
          .get().n,
        21,
      );
      assert.equal(runtime.budget.owners, 0);
      calls.push("close-after-pauses");
    };
    runtime.stop();
    assert.throws(() => runtime.assertAccepting(), /unavailable/);
    await assert.rejects(runtime.close(), (error) => error === rollback);
    assert.equal(f.owner.status, "ready");
    assert.deepEqual(calls, ["open"]);
    await runtime.close();
    assert.deepEqual(calls, ["open", "close-after-pauses"]);
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS n FROM input_events WHERE event_kind='pause'").get().n,
      21,
    );
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all()),
      chunks,
    );
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM input_revisions").get().n, 21);
    assert.ok(f.runtimeState.yields >= 2);
  } finally {
    f.sql.close();
  }
  const unknown = await fixture({ runtime: true });
  try {
    const { runtime, calls } = runtimeOwner(unknown);
    await runtime.open();
    const lease = runtime.budget.acquire(20),
      failure = new Error("RAM physical completion unknown");
    let cleared = false;
    await assert.rejects(
      lease.releaseAfter(Promise.reject(failure), () => {
        cleared = true;
      }),
      (error) => error === failure,
    );
    assert.equal(lease.state, "unknown");
    await assert.rejects(runtime.close(), /resources remain owned/);
    assert.equal(cleared, false);
    assert.equal(runtime.budget.owners, 1);
    assert.equal(runtime.hasActiveWork, true);
    assert.equal(runtime.physicallyClosed, false);
    assert.deepEqual(calls, ["open"]);
  } finally {
    // Disposes only this test's in-memory SQLite object; no native unknown-owner cleanup.
    unknown.sql.close();
  }
});

// S3g uses the actual coordinator/runtime on the same RAM database. InterruptActivity
// is the explicit Supervisor boundary: no model or cancellation/cleanup outside these promises.
async function coordinatorFixture(options = {}) {
  const f = await executionFixture({ coordinator: true, ...options });
  if (options.observation) {
    // Original core activity/notification source is a RAM boundary here, not Supervisor execution.
    const observation = {
      activity: { sessionId: "S", kind: "message", origin: "session", phase: "preparing" },
      observers: new Set(),
      registrationFailure: false,
    };
    f.sessions.activity = (sessionId) => {
      assert.equal(sessionId, "S");
      return observation.activity;
    };
    f.sessions.observe = (sessionId, observer) => {
      assert.equal(sessionId, "S");
      f.observationTrace.push("core.observe");
      if (observation.registrationFailure) throw new Error("RAM core observer registration failed");
      observation.observers.add(observer);
      return () => observation.observers.delete(observer);
    };
    f.observation = observation;
    f.notifyActivity = (phase) => {
      observation.activity = { ...observation.activity, phase };
      for (const observer of [...observation.observers]) observer();
    };
  }
  const { runtime } = runtimeOwner(f);
  await runtime.open();
  f.admission = runtime.admission;
  f.management = runtime.management;
  f.budget = runtime.budget;
  f.state.cancellations = [];
  f.bus.permissionCeilingForTask = () => f.state.taskCeiling ?? "confirm";
  f.sessions.interruptActivity = (identity) => {
    const saved = f.journal.current("S", f.state.interruptInputId);
    assert.equal(
      saved.snapshot.delivery,
      "waitingForStop",
      "Persist E before requesting cancellation",
    );
    assert.deepEqual(plain(saved.snapshot.target), plain(identity));
    assert.deepEqual(plain(identity), plain(f.state.interruption.identity));
    f.state.cancellations.push(plain(identity));
    return f.state.interruption;
  };
  const coordinator = new f.Coordinator({ runtime, sessions: f.sessions, bus: f.bus });
  f.run(() => coordinator.claim(f.controls, { sessionId: "S", permissionCeiling: "confirm" }));
  return Object.assign(f, {
    runtime,
    coordinator,
    staged(n, text = `small coordinator input ${n}`, mode = "queue", target) {
      const item = draft(f, n);
      item.target.command.mode = mode;
      if (target !== undefined) item.target.command.target = target;
      stageBody(f, item, { text });
      return item;
    },
    commit(item) {
      return f.run(() => coordinator.commitUpload(f.controls, item.target, "cli"));
    },
    managed(item) {
      return coordinator
        .orderedNodes("S")
        .find((value) => value.inputId === (item.inputId ?? item.snapshot.inputId));
    },
  });
}

test("S3g original decisions freeze pending nodes, retain FIFO and replay without another node", async () => {
  const f = await coordinatorFixture();
  try {
    const physical = executionGate();
    const running = f.ops.admit("S", () => "original business", {
      afterSettled: () => physical.promise,
    });
    await running.result;
    const a = f.staged(101),
      acceptedA = await f.commit(a);
    const aNode = f.managed(a).node;
    const b = f.staged(102),
      persistence = executionGate();
    const originalAdmission = f.runtime.admission.commitUpload.bind(f.runtime.admission);
    f.runtime.admission.commitUpload = async (...args) => {
      const receipt = await originalAdmission(...args);
      if (args[1].command.inputId === b.snapshot.inputId) await persistence.promise;
      return receipt;
    };
    const pendingB = f.commit(b);
    await executionFlush();
    assert.equal(aNode.state, "paused");
    assert.equal(f.coordinator.hasActiveWork, true);
    assert.throws(() => f.runtime.assertLegacySessionInput("S"), /decision/);
    assert.equal(f.state.prepare, 0);
    let drained = false;
    const draining = f.coordinator.drain().then(() => {
      drained = true;
    });
    await executionFlush();
    assert.equal(drained, false);
    persistence.resolve();
    const acceptedB = await pendingB;
    await draining;
    assert.equal(f.coordinator.hasActiveWork, false);
    assert.deepEqual(
      Array.from(f.coordinator.orderedNodes("S"), (value) => value.inputId),
      [acceptedA.input.inputId, acceptedB.input.inputId],
    );
    const bNode = f.managed(b).node,
      nodeCount = f.nodes.length;
    assert.deepEqual(plain(await f.commit(b)), plain(acceptedB));
    assert.equal(f.nodes.length, nodeCount);
    assert.equal(f.cards.length, 0);
    physical.resolve();
    await running.done;
    const resultA = await aNode.result;
    assert.equal(f.cards[0].sessionSubmission.submissionId, acceptedA.input.submissionId);
    f.finish(resultA.receipt.taskId);
    await aNode.done;
    const resultB = await bNode.result;
    assert.equal(f.cards[1].sessionSubmission.submissionId, acceptedB.input.submissionId);
    f.finish(resultB.receipt.taskId);
    await bNode.done;
    assert.equal(f.runtime.budget.owners, 0);
  } finally {
    f.sql.close();
  }
});

test("S3g interrupt input is durable before its exact cancellation, precedes ordinary input and waits for original done", async () => {
  const f = await coordinatorFixture();
  try {
    const physical = executionGate();
    const identity = {
      sessionId: "S",
      taskId: "original-running",
      agentId: "ram-ant",
      generation: 9,
    };
    const running = f.ops.admit("S", () => "business returned", {
      afterSettled: () => physical.promise,
    });
    await running.result;
    const b = f.staged(103),
      acceptedB = await f.commit(b);
    const e = f.staged(104, "priority E", "interrupt-send", identity);
    f.state.interruptInputId = e.snapshot.inputId;
    f.state.interruption = { identity, done: physical.promise };
    f.state.taskCeiling = "auto"; // A narrower confirm caller may stop this original frozen Task.
    const acceptedE = await f.commit(e);
    const eNode = f.managed(e).node,
      bNode = f.managed(b).node;
    assert.equal(f.state.cancellations.length, 1);
    assert.deepEqual(
      Array.from(f.coordinator.orderedNodes("S"), (value) => value.inputId),
      [acceptedE.input.inputId, acceptedB.input.inputId],
    );
    assert.deepEqual(plain(await f.commit(e)), plain(acceptedE));
    assert.equal(f.state.cancellations.length, 1);
    assert.equal(f.state.prepare, 0);
    assert.equal(f.cards.length, 0);
    physical.resolve({ agentId: "ram-ant", generation: 9 });
    await running.done;
    const resultE = await eNode.result;
    assert.equal(f.cards[0].sessionSubmission.submissionId, acceptedE.input.submissionId);
    assert.equal(f.current(acceptedB.input).delivery, "queued");
    f.finish(resultE.receipt.taskId);
    await eNode.done;
    const resultB = await bNode.result;
    f.finish(resultB.receipt.taskId);
    await bNode.done;
    assert.equal(f.runtime.budget.owners, 0);
  } finally {
    f.sql.close();
  }
});

for (const priorMode of ["queue", "interrupt-send"]) {
  test(`S3g running queue target ${priorMode} remains before interrupt and FIFO input`, async () => {
    const f = await coordinatorFixture({ observation: true });
    const worker = executionGate();
    const legacy = executionGate();
    f.state.firstWorkerGate = worker;
    try {
      let a;
      if (priorMode === "interrupt-send") {
        const identity = {
          sessionId: "S",
          taskId: "legacy-task",
          agentId: "legacy-ant",
          generation: 9,
        };
        const running = f.ops.admit("S", () => "legacy returned", {
          afterSettled: () => legacy.promise,
        });
        await running.result;
        a = f.staged(901, "original A", "interrupt-send", identity);
        f.state.interruptInputId = a.snapshot.inputId;
        f.state.interruption = { identity, done: legacy.promise };
        await f.commit(a);
        legacy.resolve({ agentId: identity.agentId, generation: identity.generation });
        await running.done;
      } else {
        a = f.staged(901, "original A");
        await f.commit(a);
      }
      await executionFlush();
      const aNode = f.managed(a).node;
      const aSnapshot = f.current(a.snapshot);
      assert.equal(aNode.state, "running");
      assert.equal(aSnapshot.delivery, "accepted");
      assert.equal(aSnapshot.physicalState, "pending");
      assert.equal(f.state.worker, 1);
      const original = f.captured.get(aSnapshot.receipt.taskId);
      assert.ok(original);
      assert.equal(original.returned, false);
      const identity = original.identity;
      f.observation.activity = {
        sessionId: "S",
        kind: "message",
        origin: "session",
        phase: "running",
        identity,
      };
      const b = f.staged(902, "queued B");
      await f.commit(b);
      const bNode = f.managed(b).node;
      const c = f.staged(903, "interrupt C", "interrupt-send", identity);
      f.state.interruptInputId = c.snapshot.inputId;
      f.state.interruption = { identity, done: original.done };
      const receipt = await f.commit(c);
      const cNode = f.managed(c).node;
      assert.equal(receipt.input.delivery, "waitingForStop");
      assert.deepEqual(
        Array.from(f.coordinator.orderedNodes("S"), (entry) => entry.inputId),
        [a.snapshot.inputId, c.snapshot.inputId, b.snapshot.inputId],
      );
      assert.equal(f.state.cancellations.at(-1).taskId, identity.taskId);
      assert.equal(f.cards.length, 1);
      worker.resolve();
      await aNode.result;
      await executionFlush();
      assert.equal(f.current(a.snapshot).physicalState, "pending");
      assert.equal(f.cards.length, 1, "A's business return cannot release its physical barrier");
      f.finish(identity.taskId);
      await aNode.done;
      assert.equal(f.current(a.snapshot).physicalState, "settled");
      const cResult = await cNode.result;
      assert.equal(f.cards[1].sessionSubmission.submissionId, receipt.input.submissionId);
      assert.equal(f.current(b.snapshot).delivery, "queued");
      f.finish(cResult.receipt.taskId);
      await cNode.done;
      const bResult = await bNode.result;
      f.finish(bResult.receipt.taskId);
      await bNode.done;
      assert.equal(f.runtime.budget.owners, 0);
    } finally {
      // Only RAM gates and queue nodes exist; no process, network, filesystem cleanup or OS FD.
      worker.resolve();
      legacy.resolve({ agentId: "legacy-ant", generation: 9 });
      for (const node of f.nodes) {
        if (node.state === "paused" || node.state === "queued") {
          void node.result.catch(() => {});
          node.withdraw();
        }
      }
      for (const turn of f.captured.values())
        turn.physical.resolve({
          agentId: turn.identity.agentId,
          generation: turn.identity.generation,
        });
      await executionFlush();
      f.sql.close();
    }
  });
}

for (const mismatch of ["identity", "physical-owner", "missing-owner", "receipt", "unknown"]) {
  test(`S3g running queue target rejects ${mismatch} without cancelling`, async () => {
    const f = await coordinatorFixture({ observation: true });
    const worker = executionGate();
    f.state.firstWorkerGate = worker;
    const capture = f.sessions.captureTask;
    let aNode;
    try {
      const a = f.staged(911, "running A");
      await f.commit(a);
      await executionFlush();
      aNode = f.managed(a).node;
      const aSnapshot = f.current(a.snapshot);
      const original = f.captured.get(aSnapshot.receipt.taskId);
      const identity = original.identity;
      f.observation.activity = {
        sessionId: "S",
        kind: "message",
        origin: "session",
        phase: "running",
        identity,
      };
      const b = f.staged(912, "queued B");
      await f.commit(b);
      if (mismatch === "physical-owner" || mismatch === "missing-owner") {
        const other = executionGate();
        f.sessions.captureTask = (id) =>
          id !== identity.taskId
            ? capture(id)
            : mismatch === "missing-owner"
              ? undefined
              : { ...capture(id), done: other.promise };
      }
      if (mismatch === "receipt" || mismatch === "unknown") {
        const item = mismatch === "receipt" ? a : b;
        const previous = f.journal.current("S", item.snapshot.inputId);
        const snapshot =
          mismatch === "receipt"
            ? {
                ...previous.snapshot,
                receipt: { ...previous.snapshot.receipt, rootTaskId: "different-root" },
              }
            : { ...previous.snapshot, delivery: "unknown", physicalState: "unknown" };
        f.journal.write(
          {
            ...item.op,
            operationId: uuid(989100),
            expectedQueueVersion: f.journal.version("S"),
            expectedRevision: item.snapshot.revision,
            kind: "recover",
          },
          () => [{ ...previous, snapshot }],
        );
      }
      const target = mismatch === "identity" ? { ...identity, generation: 2 } : identity;
      const c = f.staged(913, "interrupt C", "interrupt-send", target);
      f.state.interruptInputId = c.snapshot.inputId;
      f.state.interruption = { identity: target, done: original.done };
      await assert.rejects(f.commit(c), (error) => error.data?.outcome === "not_recorded");
      assert.equal(f.journal.operation("S", c.op.operationId), undefined);
      assert.equal(f.state.cancellations.length, 0);
      assert.equal(f.state.worker, 1);
      assert.equal(aNode.state, "running");
    } finally {
      f.sessions.captureTask = capture;
      for (const node of f.nodes) {
        if (node.state === "paused" || node.state === "queued") {
          void node.result.catch(() => {});
          node.withdraw();
        }
      }
      worker.resolve();
      for (const turn of f.captured.values())
        turn.physical.resolve({
          agentId: turn.identity.agentId,
          generation: turn.identity.generation,
        });
      if (aNode !== undefined) await aNode.done;
      await executionFlush();
      f.sql.close();
    }
  });
}

test("S3g running queue target rechecks a changed activity after durable admission", async () => {
  const f = await coordinatorFixture({ observation: true });
  const worker = executionGate();
  f.state.firstWorkerGate = worker;
  const transaction = f.owner.transaction.bind(f.owner);
  let aNode;
  try {
    const a = f.staged(921, "running A");
    await f.commit(a);
    await executionFlush();
    aNode = f.managed(a).node;
    const original = f.captured.get(f.current(a.snapshot).receipt.taskId);
    const identity = original.identity;
    f.observation.activity = {
      sessionId: "S",
      kind: "message",
      origin: "session",
      phase: "running",
      identity,
    };
    const b = f.staged(922, "queued B");
    await f.commit(b);
    const c = f.staged(923, "interrupt C", "interrupt-send", identity);
    let inside = false,
      changed = false,
      rechecks = 0;
    f.owner.transaction = (operation) => {
      const result = transaction((db) => {
        inside = true;
        try {
          return operation(db);
        } finally {
          inside = false;
        }
      });
      if (!changed && f.journal.operation("S", c.op.operationId) !== undefined) {
        changed = true;
        f.observation.activity = { ...f.observation.activity, phase: "settling" };
      }
      return result;
    };
    f.sessions.activity = () => {
      assert.equal(inside, true, "Live owner proof must run inside the SQLite transaction");
      return f.observation.activity;
    };
    f.sessions.interruptActivity = () => {
      rechecks++;
      assert.equal(f.current(c.snapshot).delivery, "waitingForStop");
      assert.equal(f.observation.activity.phase, "settling");
      throw new Error("Original activity changed before cancellation");
    };
    await f.commit(c);
    assert.equal(changed, true);
    assert.equal(rechecks, 1);
    assert.equal(f.current(c.snapshot).delivery, "paused");
    assert.equal(f.managed(c).node.state, "paused");
    assert.equal(f.current(b.snapshot).delivery, "queued");
    assert.equal(f.state.worker, 1);
    assert.equal(aNode.state, "running");
  } finally {
    f.owner.transaction = transaction;
    for (const node of f.nodes) {
      if (node.state === "paused" || node.state === "queued") {
        void node.result.catch(() => {});
        node.withdraw();
      }
    }
    worker.resolve();
    for (const turn of f.captured.values())
      turn.physical.resolve({
        agentId: turn.identity.agentId,
        generation: turn.identity.generation,
      });
    if (aNode !== undefined) await aNode.done;
    await executionFlush();
    f.sql.close();
  }
});

test("S3g replacing a grant and disconnecting pause pending input without cancelling the original running owner", async () => {
  const f = await coordinatorFixture();
  try {
    const a = f.staged(105),
      acceptedA = await f.commit(a);
    const aNode = f.managed(a).node,
      resultA = await aNode.result;
    const b = f.staged(106),
      acceptedB = await f.commit(b),
      bNode = f.managed(b).node;
    const oldGrant = f.grant;
    const nextGrant = f.run(() =>
      f.coordinator.claim(f.controls, { sessionId: "S", permissionCeiling: "plan" }),
    );
    assert.notEqual(nextGrant, oldGrant);
    assert.equal(f.current(acceptedB.input).delivery, "paused");
    assert.equal(bNode.state, "paused");
    assert.equal(aNode.state, "running");
    assert.equal(f.current(acceptedA.input).physicalState, "pending");
    assert.equal(f.state.cancellations.length, 0);
    const disconnected = f.coordinator.disconnect(f.controls);
    assert.equal(f.coordinator.disconnect(f.controls), disconnected);
    await disconnected;
    await f.coordinator.drain();
    assert.equal(f.coordinator.hasActiveWork, false);
    assert.equal(f.cards.length, 1);
    assert.equal(f.cards[0].status, "completed");
    assert.equal(f.state.cancellations.length, 0);
    f.finish(resultA.receipt.taskId);
    await aNode.done;
    assert.equal(f.current(acceptedA.input).physicalState, "settled");
    assert.equal(f.state.prepare, 1);
    assert.equal(bNode.withdraw(), true);
    await assert.rejects(bNode.result);
  } finally {
    f.sql.close();
  }
});

test("S3g committed requeue installation failure preserves the draft, and revoke drain retries only a confirmed rollback", async () => {
  const f = await coordinatorFixture();
  try {
    const identity = { sessionId: "S", taskId: "cold-original", agentId: "ram-ant", generation: 2 };
    const input = await f.input(107, "saved original body", "interrupt-send", identity);
    const chunks = JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all());
    const blocker = f.ops.admit(
      "other",
      () => assert.fail("Other session blocker must stay paused"),
      { paused: true },
    );
    const duplicate = uuid(107999);
    const otherPending = f.core.submit("other", "original legacy input", {
      submissionId: duplicate,
      permissionCeiling: "confirm",
    });
    void otherPending.catch(() => undefined);
    const legacyNode = f.coreNodes.at(-1);
    const request = managementInput(f, input, 107, { action: "requeue", submissionId: duplicate });
    await assert.rejects(
      f.run(() => f.coordinator.manage(f.controls, "resume", request)),
      /UUID/,
    );
    const current = f.current(input);
    assert.equal(current.revision, 2);
    assert.equal(current.submissionId, duplicate);
    assert.equal(current.delivery, "paused");
    assert.equal(current.taskOutcome, "none");
    assert.equal(f.cards.length, 0);
    const committed = f.journal.operation("S", request.operationId);
    assert.equal(committed.input.revision, 2);
    assert.deepEqual(
      plain(await f.run(() => f.coordinator.manage(f.controls, "resume", request))),
      plain(committed),
    );
    assert.equal(f.current(input).delivery, "paused");
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all()),
      chunks,
    );
    assert.equal(legacyNode.withdraw(), true);
    await assert.rejects(otherPending);
    assert.equal(blocker.withdraw(), true);
    await assert.rejects(blocker.result);
  } finally {
    f.sql.close();
  }
  for (const outcome of ["rollback", "unknown"]) {
    const g = await coordinatorFixture();
    try {
      const physical = executionGate();
      const running = g.ops.admit("S", () => "original business", {
        afterSettled: () => physical.promise,
      });
      await running.result;
      const item = g.staged(108),
        accepted = await g.commit(item),
        node = g.managed(item).node;
      const failure = new Error(`RAM revoke ${outcome}`);
      if (outcome === "unknown") g.failNextCommit(failure);
      else {
        const transaction = g.owner.transaction.bind(g.owner);
        let fail = true;
        g.owner.transaction = (operation) =>
          transaction((db) => {
            const result = operation(db);
            if (fail) {
              fail = false;
              throw failure;
            }
            return result;
          });
      }
      const original = g.coordinator.disconnect(g.controls);
      assert.equal(g.coordinator.hasActiveWork, true);
      await assert.rejects(original, (error) => error === failure);
      assert.equal(g.coordinator.hasActiveWork, true);
      if (outcome === "rollback") {
        // This explicit drain may retry one confirmed rollback on the original live owner.
        await g.coordinator.drain();
        const retry = g.coordinator.revoke(g.controls);
        assert.notEqual(retry, original);
        await retry;
        assert.equal(g.current(accepted.input).delivery, "paused");
        assert.equal(g.coordinator.hasActiveWork, false);
      } else {
        await assert.rejects(g.coordinator.drain(), (error) => error === failure);
        const retry = g.coordinator.revoke(g.controls);
        assert.equal(retry, original);
        await assert.rejects(retry, (error) => error === failure);
        assert.equal(g.owner.status, "unknown");
        assert.equal(g.coordinator.hasActiveWork, true);
      }
      assert.equal(g.cards.length, 0);
      assert.equal(node.withdraw(), true);
      await assert.rejects(node.result);
      physical.resolve();
      await running.done;
    } finally {
      // In-memory SQLite only; unknown production database/resource ownership is not disposed.
      g.sql.close();
    }
  }
});

// Actual RPC/query/control modules; this small host is RAM transport only. Completion is
// deliberately held when requested, so admission must retain its original frame reservation.
function queuePort(f, options = {}) {
  const replies = [],
    writes = [],
    pending = [];
  const state = { accepting: true, closed: 0 };
  const host = {
    runtime: {
      sessions: {
        ...f.sessions,
        status(sessionId) {
          if (sessionId !== "S") throw new Error("RAM original session is unavailable");
          return f.sessions.status(sessionId);
        },
      },
      approvals: {
        assertInteractiveOwner(owner) {
          assert.equal(owner, "original-owner");
          if (options.nonInteractive) throw new Error("RAM noninteractive owner cannot manage");
        },
      },
    },
    queue: f.runtime,
    coordinator: f.coordinator,
    ownerId: "original-owner",
    instanceId: options.instanceId ?? "ram-instance",
    protocolVersion: "0.14",
    nonInteractive: options.nonInteractive ?? false,
    get accepting() {
      return state.accepting;
    },
    stopping: false,
    run(operation, onFailure) {
      pending.push(
        f.run(async () => {
          try {
            await operation();
          } catch (error) {
            onFailure(error);
          }
        }),
      );
    },
    send(value, complete) {
      const encoded = JSON.stringify(value) + "\n";
      assert.ok(Buffer.byteLength(encoded) < 64 * 1024);
      const reply = JSON.parse(encoded);
      replies.push(reply);
      writes.push(complete);
      if (!options.holdWrites) complete?.();
      return true;
    },
    close() {
      state.accepting = false;
      state.closed++;
    },
    fail(id, code, message, complete) {
      host.send({ jsonrpc: "2.0", id, error: { code, message } }, complete);
    },
    failOperation(id, error, complete) {
      host.fail(id, -32603, error instanceof Error ? error.message : String(error), complete);
    },
  };
  const requests = new f.Requests(host);
  return {
    requests,
    replies,
    writes,
    state,
    async request(method, params, id = `ram-request-${replies.length}`) {
      const before = replies.length,
        start = pending.length;
      assert.equal(requests.handle(id, method, params), true);
      await Promise.all(pending.slice(start));
      return replies.length === before ? undefined : replies.at(-1);
    },
  };
}

// Exercise the original upload RPCs, so the fixture has the same connection/instance ownership
// evidence as a production upload; all bytes and transport replies stay in RAM.
async function recoveryStaged(port, f, n, partial = false) {
  const item = draft(f, n);
  item.data = Buffer.from(JSON.stringify({ text: `recovery original ${n}` }));
  assert.ok((await port.request("session/inputUpload/open", params(item))).result);
  const bytes = partial ? item.data.subarray(0, 3) : item.data;
  assert.ok(
    (
      await port.request("session/inputUpload/append", {
        transferId: item.op.operationId,
        offset: 0,
        dataB64: bytes.toString("base64"),
      })
    ).result,
  );
  return item;
}
const recoveryRequest = (item, instanceId = "ram-instance") => ({
  instanceId,
  ...params(item),
});

test("S3m recovery negotiates and seals only the exact original upload; old bodies cannot commit", async () => {
  const f = await coordinatorFixture({ rpc: true });
  const port = queuePort(f);
  try {
    const claim = { sessionId: "S", permissionCeiling: "confirm" };
    assert.deepEqual((await port.request("session/claimInputControl", claim)).result, claim);
    const item = await recoveryStaged(port, f, 971);
    const request = recoveryRequest(item);
    const before = records(f);
    assert.ok((await port.request("session/inputUpload/recover", request)).error);
    assert.equal(records(f), before, "Recovery without negotiation cannot change the upload");
    assert.deepEqual((await port.request("session/inputRecovery/capabilities", {})).result, {
      version: 1,
      instanceId: "ram-instance",
      method: "session/inputUpload/recover",
    });
    const badRequests = [
      { ...request, instanceId: "other-instance" },
      { ...request, bytes: request.bytes + 1 },
      { ...request, sha256: "0".repeat(64) },
      {
        ...request,
        target: {
          ...item.target,
          command: { ...item.target.command, submissionId: uuid(97199) },
        },
      },
      recoveryRequest(draft(f, 972)),
    ];
    for (const bad of badRequests) {
      assert.ok((await port.request("session/inputUpload/recover", bad)).error);
      assert.equal(
        records(f),
        before,
        "Unconfirmed identity must leave every original record intact",
      );
    }
    const held = f.runtime.budget.acquire(20);
    try {
      assert.ok((await port.request("session/inputUpload/recover", request)).error);
      assert.equal(records(f), before, "Unsettled original body ownership must not be sealed");
    } finally {
      await held.releaseAfter(Promise.resolve(), () => {});
    }
    const chunks = JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all());
    assert.deepEqual((await port.request("session/inputUpload/recover", request)).result, {
      version: 1,
      ...request,
      status: "sealed",
    });
    assert.equal(f.uploads.inspect("S", item.op.operationId).state, "expired");
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all()),
      chunks,
    );
    assert.equal(f.journal.operation("S", item.op.operationId), undefined);
    const sealed = records(f);
    assert.equal(
      (await port.request("session/inputUpload/recover", request)).result.status,
      "sealed",
    );
    assert.ok(
      (
        await port.request("session/input", {
          command: item.target.command,
          body: JSON.parse(item.data.toString("utf8")),
        })
      ).error,
      "A late old direct-body request cannot reopen a sealed identity",
    );
    assert.ok(
      (
        await port.request("session/input", {
          command: item.target.command,
          transferId: item.op.operationId,
        })
      ).error,
      "A late old transfer commit cannot consume a sealed identity",
    );
    assert.equal(records(f), sealed);

    const partial = await recoveryStaged(port, f, 973, true);
    const partialRequest = recoveryRequest(partial);
    const partialChunks = JSON.stringify(
      f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all(),
    );
    assert.equal(
      (await port.request("session/inputUpload/recover", partialRequest)).result.status,
      "sealed",
    );
    assert.equal(f.uploads.inspect("S", partial.op.operationId).state, "expired");
    assert.equal(
      JSON.stringify(f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all()),
      partialChunks,
    );
    const unknown = await recoveryStaged(port, f, 978);
    f.sql
      .prepare("UPDATE input_uploads SET state='unknown' WHERE transfer_id=?")
      .run(unknown.op.operationId);
    const unknownBefore = records(f);
    assert.ok((await port.request("session/inputUpload/recover", recoveryRequest(unknown))).error);
    assert.equal(records(f), unknownBefore, "An upload with unknown outcome remains unknown");
  } finally {
    await port.requests.dispose();
    f.sql.close();
  }
});

test("S3m recovery returns the exact existing receipt and rejects another operation kind", async () => {
  const f = await coordinatorFixture({ rpc: true });
  const port = queuePort(f);
  try {
    await port.request("session/claimInputControl", {
      sessionId: "S",
      permissionCeiling: "confirm",
    });
    await port.request("session/inputRecovery/capabilities", {});
    const item = await recoveryStaged(port, f, 974);
    const receipt = await f.admission.commitUpload("S", item.target, "cli", "confirm", originFor());
    const before = records(f);
    assert.deepEqual(
      (await port.request("session/inputUpload/recover", recoveryRequest(item))).result,
      {
        version: 1,
        ...recoveryRequest(item),
        status: "recorded",
        receipt: plain(receipt),
      },
    );
    assert.equal(records(f), before, "Receipt lookup must not seal or repeat the input");
    // A real management event owns this ID first; it must never be mistaken for an input receipt.
    const collision = draft(f, 975);
    f.management.manage(
      "S",
      "pause",
      { ...managementInput(f, receipt.input, 975), operationId: collision.op.operationId },
      "confirm",
    );
    const collisionBefore = records(f);
    assert.ok(
      (await port.request("session/inputUpload/recover", recoveryRequest(collision))).error,
    );
    assert.equal(records(f), collisionBefore, "A management receipt is not an input receipt");
  } finally {
    await port.requests.dispose();
    f.sql.close();
  }
});

test("S3m a replacement daemon cannot claim an old upload by reporting its own instance", async () => {
  const f = await coordinatorFixture({ rpc: true });
  const originalPort = queuePort(f);
  let replacementPort;
  try {
    await originalPort.request("session/claimInputControl", {
      sessionId: "S",
      permissionCeiling: "confirm",
    });
    const item = await recoveryStaged(originalPort, f, 976);
    // A new real runtime and uploads owner share only the old in-memory database, as after restart.
    const replacementRuntime = new f.Runtime();
    await replacementRuntime.open();
    const replacementCoordinator = new f.Coordinator({
      runtime: replacementRuntime,
      sessions: f.sessions,
      bus: f.bus,
    });
    replacementPort = queuePort(
      { ...f, runtime: replacementRuntime, coordinator: replacementCoordinator },
      { instanceId: "replacement-instance" },
    );
    await replacementPort.request("session/claimInputControl", {
      sessionId: "S",
      permissionCeiling: "confirm",
    });
    assert.equal(
      (await replacementPort.request("session/inputRecovery/capabilities", {})).result.instanceId,
      "replacement-instance",
    );
    const before = records(f);
    assert.ok((await replacementPort.request("session/inputUpload/open", params(item))).result);
    assert.equal(records(f), before, "Reopening a known row cannot manufacture its old owner");
    assert.ok(
      (
        await replacementPort.request(
          "session/inputUpload/recover",
          recoveryRequest(item, "replacement-instance"),
        )
      ).error,
    );
    assert.equal(records(f), before);
    assert.equal(f.uploads.inspect("S", item.op.operationId).state, "complete");
  } finally {
    await replacementPort?.requests.dispose();
    await originalPort.requests.dispose();
    f.sql.close();
  }
});

test("S3m client probes recovery separately and rejects stale or mismatched replies", async () => {
  const f = await coordinatorFixture({ rpc: true, client: true });
  const port = queuePort(f);
  try {
    await port.request("session/claimInputControl", {
      sessionId: "S",
      permissionCeiling: "confirm",
    });
    const item = await recoveryStaged(port, f, 979);
    const request = recoveryRequest(item),
      calls = [],
      legacyError = new Error("RAM old daemon lacks this method");
    let mode = "legacy",
      current = true;
    const client = f.Client.createSessionQueueClient({
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => current,
      getRpcError(error) {
        return error === legacyError ? { code: -32601 } : undefined;
      },
      async call(method, value) {
        calls.push(method);
        if (mode === "legacy") throw legacyError;
        if (mode === "wrong-instance")
          return { version: 1, instanceId: "different", method: "session/inputUpload/recover" };
        if (mode === "stale") {
          current = false;
          return { version: 1, instanceId: "ram-instance", method: "session/inputUpload/recover" };
        }
        const reply = await port.request(method, value);
        if (reply.error) throw new Error(reply.error.message);
        if (mode === "wrong-receipt" && method === "session/inputUpload/recover")
          return { ...reply.result, bytes: reply.result.bytes + 1 };
        return reply.result;
      },
    });
    for (const behavior of ["legacy", "wrong-instance", "stale"]) {
      calls.length = 0;
      mode = behavior;
      current = true;
      await assert.rejects(client.recoverUpload(request));
      assert.deepEqual(calls, ["session/inputRecovery/capabilities"]);
      assert.equal(f.uploads.inspect("S", item.op.operationId).state, "complete");
    }
    mode = "valid";
    current = true;
    calls.length = 0;
    assert.equal((await client.recoverUpload(request)).status, "sealed");
    assert.deepEqual(calls, ["session/inputRecovery/capabilities", "session/inputUpload/recover"]);
    mode = "wrong-receipt";
    calls.length = 0;
    await assert.rejects(client.recoverUpload(request));
    assert.deepEqual(calls, ["session/inputRecovery/capabilities", "session/inputUpload/recover"]);
    assert.equal(f.uploads.inspect("S", item.op.operationId).state, "expired");
    assert.equal(f.journal.operation("S", item.op.operationId), undefined);
  } finally {
    await port.requests.dispose();
    f.sql.close();
  }
});

test("S3m concurrent old input and recovery cannot both seal and admit one original operation", async () => {
  const f = await coordinatorFixture({ rpc: true });
  const recoveryPort = queuePort(f),
    oldPort = queuePort(f),
    physical = executionGate();
  let running;
  try {
    // Keep any accepted legacy input queued, so this never starts an actual task or tool.
    running = f.ops.admit("S", () => "RAM blocker", { afterSettled: () => physical.promise });
    await running.result;
    const claim = { sessionId: "S", permissionCeiling: "confirm" };
    await recoveryPort.request("session/claimInputControl", claim);
    await oldPort.request("session/claimInputControl", claim);
    await recoveryPort.request("session/inputRecovery/capabilities", {});
    const item = await recoveryStaged(recoveryPort, f, 977);
    const request = recoveryRequest(item);
    const [recovered, legacy] = await Promise.all([
      recoveryPort.request("session/inputUpload/recover", request),
      oldPort.request("session/input", {
        command: item.target.command,
        body: JSON.parse(item.data.toString("utf8")),
      }),
    ]);
    if (recovered.result?.status === "sealed") {
      assert.ok(legacy.error);
      assert.equal(f.journal.operation("S", item.op.operationId), undefined);
    } else {
      assert.ok(recovered.error || recovered.result?.status === "recorded");
      if (legacy.result) {
        assert.equal(legacy.result.operationId, item.op.operationId);
        assert.ok(f.journal.operation("S", item.op.operationId));
        if (recovered.result) assert.deepEqual(recovered.result.receipt, legacy.result);
      }
    }
    assert.ok(!(recovered.result?.status === "sealed" && legacy.result));
  } finally {
    for (const item of f.coordinator.orderedNodes("S")) {
      if (item.node.state === "queued" || item.node.state === "paused") {
        void item.node.result.catch(() => undefined);
        item.node.withdraw();
      }
    }
    physical.resolve();
    if (running) await running.done;
    await recoveryPort.requests.dispose();
    await oldPort.requests.dispose();
    f.sql.close();
  }
});

test("S3k RPC requires original control for mutations and upload scope while read-only operation replay remains available", async () => {
  const f = await coordinatorFixture({ rpc: true });
  try {
    const physical = executionGate();
    const running = f.ops.admit("S", () => "original business", {
      afterSettled: () => physical.promise,
    });
    await running.result;
    const port = queuePort(f),
      readOnly = queuePort(f, { nonInteractive: true });
    const item = draft(f, 401);
    const request = { command: item.target.command, body: { text: "original RPC input" } };
    assert.ok((await port.request("session/input", request)).error);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM input_uploads").get().n, 0);
    const claim = await port.request("session/claimInputControl", {
      sessionId: "S",
      permissionCeiling: "confirm",
    });
    assert.deepEqual(claim.result, { sessionId: "S", permissionCeiling: "confirm" });
    const accepted = (await port.request("session/input", request)).result;
    assert.equal(accepted.input.source, "unknown");
    const node = f.coordinator.orderedNodes("S")[0].node;
    const saved = records(f),
      nodeCount = f.nodes.length;
    assert.deepEqual((await port.request("session/input", request)).result, accepted);
    assert.equal(records(f), saved);
    assert.equal(f.nodes.length, nodeCount);
    const operation = await readOnly.request("session/inputGet", {
      sessionId: "S",
      view: "operation",
      operationId: accepted.operationId,
    });
    assert.deepEqual(operation.result.result, { status: "recorded", receipt: accepted });
    assert.ok(
      (
        await readOnly.request("session/claimInputControl", {
          sessionId: "S",
          permissionCeiling: "confirm",
        })
      ).error,
    );
    assert.ok(
      (await readOnly.request("session/inputPause", managementInput(f, accepted.input, 401))).error,
    );
    assert.equal(records(f), saved);
    const foreign = draft(f, 402, "foreign");
    f.uploads.open("foreign", params(foreign));
    assert.ok(
      (
        await port.request("session/inputUpload/append", {
          transferId: foreign.op.operationId,
          offset: 0,
          dataB64: foreign.data.toString("base64"),
        })
      ).error,
    );
    assert.ok(
      (await port.request("session/inputUpload/close", { transferId: foreign.op.operationId }))
        .error,
    );
    assert.equal(f.uploads.inspect("foreign", foreign.op.operationId).offset, 0);
    assert.equal(f.uploads.inspect("foreign", foreign.op.operationId).state, "uploading");
    const withdrawn = await port.request(
      "session/inputWithdraw",
      managementInput(f, accepted.input, 403),
    );
    assert.equal(withdrawn.result.input.delivery, "withdrawn");
    await assert.rejects(node.result);
    physical.resolve();
    await running.done;
    assert.equal(f.cards.length, 0);
    assert.equal(f.runtime.frames.reservedBytes, 0);
    await port.requests.dispose();
    await readOnly.requests.dispose();
  } finally {
    f.sql.close();
  }
});

test("S3k actual query shrinks serialized metadata pages and preserves content hash and version cursor boundaries", async () => {
  const f = await coordinatorFixture({ rpc: true });
  try {
    // Schema-valid worst-case JSON escaping, bounded to 20 small original bodies.
    for (let n = 410; n < 430; n++) {
      const item = draft(f, n, "S", "\u0001".repeat(200));
      const target = {
        sessionId: "S",
        taskId: "\u0001".repeat(256),
        agentId: "\u0002".repeat(256),
        generation: 1,
      };
      Object.assign(item.snapshot, {
        mode: "interrupt-send",
        delivery: "waitingForStop",
        target,
        reason: "\u0003".repeat(240),
      });
      Object.assign(item.target.command, { mode: "interrupt-send", target });
      complete(f, item);
      commit(f, item);
    }
    const port = queuePort(f, { nonInteractive: true });
    const first = await port.request("session/inputList", { sessionId: "S", limit: 20 });
    assert.ok(first.result.data.length > 0 && first.result.data.length < 20);
    assert.ok(first.result.nextCursor);
    const ids = [...first.result.data.map((item) => item.inputId)];
    let cursor = first.result.nextCursor;
    for (let page = 0; cursor !== undefined && page < 20; page++) {
      const next = await port.request("session/inputList", { sessionId: "S", limit: 20, cursor });
      ids.push(...next.result.data.map((item) => item.inputId));
      cursor = next.result.nextCursor;
    }
    assert.equal(cursor, undefined);
    assert.equal(ids.length, 20);
    assert.equal(new Set(ids).size, 20);
    const large = await f.input(450, "a".repeat(40000));
    assert.ok(
      (await port.request("session/inputList", { sessionId: "S", cursor: first.result.nextCursor }))
        .error,
    );
    const selected = {
      sessionId: "S",
      inputId: large.inputId,
      revision: large.revision,
      sha256: large.contentSha256,
      view: "content",
      offset: 0,
      limit: 16384,
    };
    const content = (await port.request("session/inputGet", selected)).result;
    assert.equal(Buffer.from(content.data, "base64").byteLength, 16384);
    assert.equal(content.nextOffset, 16384);
    assert.equal(content.totalBytes, large.contentBytes);
    assert.ok(
      (await port.request("session/inputGet", { ...selected, sha256: "f".repeat(64) })).error,
    );
    assert.ok(
      (await port.request("session/inputGet", { ...selected, sessionId: "foreign" })).error,
    );
    assert.equal(f.runtime.frames.reservedBytes, 0);
    await port.requests.dispose();
  } finally {
    f.sql.close();
  }
});

test("S3k all connections share 32 frame reservations until success or error write callback and exhaustion sends no unreserved frame", async () => {
  const f = await coordinatorFixture({ rpc: true });
  try {
    const ports = [queuePort(f, { holdWrites: true }), queuePort(f, { holdWrites: true })];
    const error = await ports[0].request("session/inputGet", {});
    assert.equal(error.error.code, -32602);
    assert.equal(f.runtime.frames.reservedBytes, 1024 * 1024);
    for (let n = 1; n < 32; n++)
      await ports[n % 2].request("session/inputList", { sessionId: "S" });
    assert.equal(f.runtime.frames.reservedBytes, 32 * 1024 * 1024);
    assert.equal(f.runtime.hasActiveWork, true);
    const before = ports[1].replies.length;
    assert.equal(await ports[1].request("session/inputList", { sessionId: "S" }), undefined);
    assert.equal(ports[1].state.closed, 1);
    assert.equal(ports[1].replies.length, before);
    assert.equal(f.runtime.frames.reservedBytes, 32 * 1024 * 1024);
    ports[0].writes[0]();
    ports[0].writes[0]();
    assert.equal(f.runtime.frames.reservedBytes, 31 * 1024 * 1024);
    const next = queuePort(f, { holdWrites: true });
    await next.request("session/inputList", { sessionId: "S" });
    assert.equal(f.runtime.frames.reservedBytes, 32 * 1024 * 1024);
    for (const port of [...ports, next]) {
      for (const complete of port.writes) complete?.();
      await port.requests.dispose();
    }
    assert.equal(f.runtime.frames.reservedBytes, 0);
    assert.equal(f.runtime.hasActiveWork, false);
    assert.equal(f.cards.length, 0);
  } finally {
    f.sql.close();
  }
});

test("S3l observes before snapshots, merges activity behind write barriers and invalidates old callbacks on cancel or owner failure", async () => {
  const f = await coordinatorFixture({ rpc: true, observation: true });
  try {
    const journal = f.runtime.admission.journal;
    const originalList = journal.list.bind(journal);
    let snapshots = 0;
    journal.list = (...args) => {
      f.observationTrace.push("snapshot");
      assert.equal(f.queueObservers.size, 1);
      assert.equal(f.observation.observers.size, 1);
      assert.equal(f.unavailableObservers.size, 1);
      if (++snapshots === 1) f.notifyActivity("preparing");
      return originalList(...args);
    };
    const port = queuePort(f, { holdWrites: true, nonInteractive: true });
    const first = await port.request("session/inputObserve", { sessionId: "S" });
    assert.deepEqual(f.observationTrace, [
      "database.observe",
      "core.observe",
      "database.unavailable",
      "snapshot",
    ]);
    const again = await port.request("session/inputObserve", { sessionId: "S" });
    assert.equal(again.result.subscriptionId, first.result.subscriptionId);
    assert.equal(port.replies.length, 2);
    await f.input(501, "private body must not enter a notification");
    f.notifyActivity("running");
    f.notifyActivity("running");
    assert.equal(port.replies.length, 2);
    assert.equal(f.runtime.frames.reservedBytes, 2 * 1024 * 1024);
    port.writes[0]();
    assert.equal(port.replies.length, 2, "Repeated snapshot still owns a response barrier");
    port.writes[1]();
    assert.equal(port.replies.length, 3);
    assert.deepEqual(port.replies[2], {
      jsonrpc: "2.0",
      method: "session/inputChanged",
      params: {
        subscriptionId: first.result.subscriptionId,
        sessionId: "S",
        queueVersion: 1,
        reason: "resync",
        activity: { sessionId: "S", kind: "message", origin: "session", phase: "running" },
      },
    });
    assert.equal(f.runtime.frames.reservedBytes, 1024 * 1024);
    f.notifyActivity("stopping");
    f.notifyActivity("settling");
    assert.equal(port.replies.length, 3, "Only one notification may be in flight");
    port.writes[2]();
    assert.equal(port.replies.length, 4);
    assert.equal(port.replies[3].params.queueVersion, 1, "Activity changes need no queue write");
    assert.equal(port.replies[3].params.reason, "resync");
    assert.equal(port.replies[3].params.activity.phase, "settling");
    f.notifyActivity("unavailable");
    const canceled = await port.request("session/inputUnobserve", {
      sessionId: "S",
      subscriptionId: first.result.subscriptionId,
    });
    assert.deepEqual(canceled.result, { ok: true });
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
    assert.equal(f.runtime.frames.reservedBytes, 2 * 1024 * 1024);
    port.writes[3]();
    port.writes[3]();
    port.writes[4]();
    assert.equal(port.replies.length, 5, "An old callback cannot restart the canceled observer");
    assert.equal(f.runtime.frames.reservedBytes, 0);
    f.notifyActivity("running");
    assert.equal(port.replies.length, 5);
    await port.requests.dispose();

    const writeFailed = queuePort(f, { holdWrites: true, nonInteractive: true });
    await writeFailed.request("session/inputObserve", { sessionId: "S" });
    writeFailed.writes[0]();
    f.notifyActivity("stopping");
    assert.equal(writeFailed.replies.length, 2);
    writeFailed.writes[1](new Error("RAM notification write failed"));
    assert.equal(writeFailed.state.closed, 1);
    assert.equal(f.runtime.frames.reservedBytes, 0);
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
    await writeFailed.requests.dispose();

    const late = queuePort(f, { holdWrites: true, nonInteractive: true });
    await late.request("session/inputObserve", { sessionId: "S" });
    assert.equal(f.runtime.frames.reservedBytes, 1024 * 1024);
    const durableVersion = f.journal.version("S"),
      changes = f.queueChanges.length;
    f.invalidateQueue(new Error("RAM COMMIT acknowledgement unknown"));
    assert.equal(
      late.state.closed,
      1,
      "Idle readers close without waiting for another queue event",
    );
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
    assert.equal(f.queueChanges.length, changes);
    assert.equal(
      f.sql.prepare("SELECT queue_version FROM queue_sessions WHERE session_id='S'").get()
        .queue_version,
      durableVersion,
    );
    late.writes[0]();
    late.writes[0]();
    assert.equal(late.replies.length, 1);
    assert.equal(f.runtime.frames.reservedBytes, 0);
    assert.equal(f.state.prepare, 0);
    assert.equal(f.cards.length, 0);
    await late.requests.dispose();
  } finally {
    f.sql.close(); // Native :memory: only, including after the explicit RAM unknown signal.
  }
});

test("S3l subscriptions stay connection-local and authorized upload paths expire at most 64 entries without deleting bytes", async () => {
  const f = await coordinatorFixture({ rpc: true, observation: true });
  try {
    const a = queuePort(f, { nonInteractive: true }),
      b = queuePort(f, { nonInteractive: true });
    const aId = (await a.request("session/inputObserve", { sessionId: "S" })).result.subscriptionId;
    const bId = (await b.request("session/inputObserve", { sessionId: "S" })).result.subscriptionId;
    assert.notEqual(aId, bId);
    const activity = (await a.request("session/activity", { sessionId: "S" })).result;
    assert.equal(activity.guidanceOpen, false);
    assert.equal(activity.activity.phase, "preparing");
    assert.ok(
      (await a.request("session/inputUnobserve", { sessionId: "S", subscriptionId: bId })).error,
    );
    assert.ok(
      (await a.request("session/inputUnobserve", { sessionId: "foreign", subscriptionId: aId }))
        .error,
    );
    assert.equal(f.queueObservers.size, 2);
    await b.request("session/inputUnobserve", { sessionId: "S", subscriptionId: bId });
    const aBefore = a.replies.length,
      bBefore = b.replies.length;
    f.notifyActivity("running");
    assert.equal(a.replies.length, aBefore + 1);
    assert.equal(b.replies.length, bBefore);
    await a.requests.dispose();
    await b.requests.dispose();
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
    const failed = queuePort(f, { nonInteractive: true });
    f.observation.registrationFailure = true;
    assert.ok((await failed.request("session/inputObserve", { sessionId: "S" })).error);
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
    f.observation.registrationFailure = false;
    assert.ok((await failed.request("session/inputObserve", { sessionId: "S" })).result);
    await failed.requests.dispose();

    for (let n = 0; n < 65; n++) complete(f, draft(f, 600 + n, `expired-${n}`));
    const unknown = draft(f, 670, "unknown");
    complete(f, unknown);
    f.owner.transaction((db) =>
      db
        .prepare("UPDATE input_uploads SET state='unknown' WHERE transfer_id=?")
        .run(unknown.op.operationId),
    );
    const originalContent = new Set(
      f.sql
        .prepare("SELECT content_id FROM input_content")
        .all()
        .map((row) => row.content_id),
    );
    const originalChunks = JSON.stringify(
      f.sql.prepare("SELECT * FROM input_chunks ORDER BY rowid").all(),
    );
    f.advance(f.timeout);
    const port = queuePort(f),
      opened = draft(f, 680);
    assert.ok((await port.request("session/inputUpload/open", params(opened))).error);
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS n FROM input_uploads WHERE state='expired'").get().n,
      0,
    );
    assert.ok(
      (
        await port.request("session/claimInputControl", {
          sessionId: "S",
          permissionCeiling: "confirm",
        })
      ).result,
    );
    assert.ok((await port.request("session/inputUpload/open", params(opened))).result);
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS n FROM input_uploads WHERE state='expired'").get().n,
      64,
    );
    const physical = executionGate();
    const running = f.ops.admit("S", () => "RAM existing work", {
      afterSettled: () => physical.promise,
    });
    await running.result;
    const direct = draft(f, 681);
    const accepted = (
      await port.request("session/input", {
        command: direct.target.command,
        body: { text: "bounded direct body" },
      })
    ).result;
    assert.ok(accepted);
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) AS n FROM input_uploads WHERE state='expired'").get().n,
      65,
    );
    assert.equal(f.uploads.inspect("unknown", unknown.op.operationId).state, "unknown");
    assert.equal(
      f.sql
        .prepare("SELECT reserved_bytes FROM input_uploads WHERE transfer_id=?")
        .get(unknown.op.operationId).reserved_bytes,
      unknown.data.byteLength,
    );
    assert.equal(
      JSON.stringify(
        f.sql
          .prepare("SELECT * FROM input_chunks ORDER BY rowid")
          .all()
          .filter((row) => originalContent.has(row.content_id)),
      ),
      originalChunks,
    );
    const node = f.coordinator.orderedNodes("S")[0].node;
    const withdrawn = await port.request(
      "session/inputWithdraw",
      managementInput(f, accepted.input, 682),
    );
    assert.equal(withdrawn.result.input.delivery, "withdrawn");
    await assert.rejects(node.result);
    physical.resolve();
    await running.done;
    await port.requests.dispose();
    assert.equal(f.cards.length, 0);
    assert.equal(f.runtime.frames.reservedBytes, 0);
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
  } finally {
    f.sql.close();
  }
});

// S4c: actual API admission/facts/registry, original Channel and Operations, with real approval ALS.
// Core history/Task/physical completion are explicit RAM ports; S4b3 separately tested their IO owner.
// No Supervisor, model, tools, files, native daemon factory, timers or approval request is invoked here.
async function guidanceFixture({ cold = false } = {}) {
  const f = await fixture({
    admission: true,
    execution: true,
    runtime: true,
    coordinator: true,
    guidance: true,
  });
  const { runtime } = runtimeOwner(f);
  await runtime.open();
  f.runtime = runtime;
  f.admission = runtime.admission;
  f.budget = runtime.budget;
  const identity = Object.freeze({
    sessionId: "S",
    taskId: "original-task",
    agentId: "original-ant",
    generation: 7,
  });
  const state = {
    prepare: 0,
    apply: 0,
    reconcile: 0,
    taskCeiling: "confirm",
    permissionMode: "confirm",
    active: !cold,
  };
  const trace = [],
    prepared = new Map(),
    adoptions = new Map();
  const approvals = new f.guidance.Approvals();
  const deny = () =>
    assert.fail("No Task creation, real approvals, tools or IO in guidance fixture");
  approvals.connect("task-owner", deny);
  approvals.connect("sender", deny);
  const run = (operation) => approvals.run("sender", operation);
  const task = (operation) =>
    state.nonInteractive
      ? approvals.runNonInteractive("task-owner", operation)
      : approvals.run("task-owner", operation);
  const assertTask = () => {
    approvals.assertOwner();
    assert.throws(() => approvals.assertInteractiveOwner("sender"));
    if (state.nonInteractive) assert.throws(() => approvals.assertInteractiveOwner("task-owner"));
    else approvals.assertInteractiveOwner("task-owner");
  };
  let channel;
  const sessions = {
    inputSource: () => {
      assert.notEqual(
        state.stopping,
        true,
        "Normal session admission source is closed during stop",
      );
      return { ...f.execution.state.source, sessionId: "S" };
    },
    guidanceRecoverySource: () => {
      trace.push(["retained-source", state.stopping === true]);
      return { ...f.execution.state.source, sessionId: "S" };
    },
    status: () => ({ sessionId: "S", permissionMode: state.permissionMode }),
    activity: () => (state.active ? { identity } : undefined),
    guidanceStatus: () => channel.status(),
    admitSubmission: deny,
    captureTask: deny,
    interruptActivity: deny,
    async prepareGuidance(source) {
      assertTask();
      channel.assertConsuming();
      state.prepare++;
      trace.push(["prepare", source.inputId]);
      const value = {
        source: plain(source),
        base: { sessionId: "S", bytes: 0, sha256: digest("") },
      };
      assert.equal(
        prepared.has(source.inputId),
        false,
        "Original user preparation must not repeat",
      );
      prepared.set(source.inputId, value);
      await state.afterPrepare?.(value);
      return value;
    },
    async applyGuidance(value, body, assertAuthorized) {
      assertTask();
      channel.assertConsuming();
      assert.equal(value, prepared.get(value.source.inputId));
      assertAuthorized();
      state.apply++;
      trace.push(["apply", value.source.inputId, body.text]);
      assert.equal(
        adoptions.has(value.source.inputId),
        false,
        "Original guidance user cannot be duplicated",
      );
      const adoption = {
        ts: 1000,
        role: "system",
        name: "codant_guidance_adoption",
        version: 1,
        ...plain(value),
        result: { algorithm: "append-guidance-v1", userRecordSha256: digest(body.text) },
      };
      adoptions.set(value.source.inputId, adoption);
      if (state.applyError) throw state.applyError;
      return adoption;
    },
    async reconcileGuidance(value) {
      // Metadata only: this port has no body, attachment, sampling or file operations.
      state.reconcile++;
      trace.push(["reconcile", value.source.inputId]);
      assert.deepEqual(plain(value), plain(prepared.get(value.source.inputId)));
      if (
        state.reconcileError &&
        (state.failReconcileFor === undefined || state.failReconcileFor === value.source.inputId)
      )
        throw state.reconcileError;
      const adoption = adoptions.get(value.source.inputId);
      return adoption === undefined ? { state: "absent" } : { state: "viewAdopted", adoption };
    },
  };
  const controls = new f.execution.Controls({
    sessions,
    approvals,
    ownerId: "sender",
    instanceId: "fixture-instance",
    eligible: () => true,
  });
  const bus = { permissionCeilingForTask: () => state.taskCeiling, findSessionSubmission: deny };
  const registry = new f.guidance.Registry({ runtime, sessions, bus });
  channel = new f.guidance.Channel(
    cold ? { hasPending: deny, consume: deny, settle: deny } : registry.create(identity),
    () => {
      assert.equal(state.active, true, "Only the original RAM Task may consume");
    },
    () => {},
  );
  if (!cold) task(() => channel.open());
  const coordinator = new f.Coordinator({ runtime, sessions, bus, guidance: registry });
  const grant = run(() =>
    coordinator.claim(controls, { sessionId: "S", permissionCeiling: "confirm" }),
  );
  const operations = new f.execution.Operations(new AbortController().signal, (error) =>
    trace.push(["operation-failure", error]),
  );
  return Object.assign(f, {
    identity,
    state,
    trace,
    prepared,
    adoptions,
    approvals,
    run,
    task,
    sessions,
    controls,
    registry,
    coordinator,
    channel,
    grant,
    operations,
    stage(n, body = { text: `guidance-${n}` }, mode = "steer") {
      const item = draft(f, n);
      item.target.command.mode = mode;
      if (mode !== "queue") item.target.command.target = { ...identity };
      stageBody(f, item, body);
      return item;
    },
    submit(item) {
      return run(() => coordinator.commitUpload(controls, item.target, "cli"));
    },
    current(item) {
      return f.journal.current("S", item.target.command.inputId).snapshot;
    },
    source(item) {
      return f.guidance.facts.readQueueGuidanceSource(f.sql, "S", item.target.command.inputId, 1);
    },
  });
}

test("S4c live guidance uses immutable facts and current decision holds while original Task physical completion retains FIFO", async () => {
  const f = await guidanceFixture();
  try {
    const first = f.stage(701),
      firstReceipt = await f.submit(first);
    const second = f.stage(702),
      secondReceipt = await f.submit(second);
    assert.equal(firstReceipt.input.adoption, "pending");
    assert.equal(
      f.coordinator.orderedNodes("S").length,
      0,
      "Guidance never creates another submission node",
    );
    const source = f.source(first),
      version = f.journal.version("S");
    const row = f.sql
      .prepare("SELECT user_record_id FROM input_revisions WHERE input_id=?")
      .get(source.inputId);
    assert.equal(source.userRecordId, row.user_record_id);
    const current = f.journal.current("S", source.inputId);
    const forged = {
      source: { ...source, userRecordId: uuid(999991) },
      base: { sessionId: "S", bytes: 0, sha256: digest("") },
    };
    assert.throws(
      () =>
        f.journal.write(
          {
            sessionId: "S",
            inputId: source.inputId,
            operationId: uuid(999992),
            fingerprint: digest("forged-guidance"),
            expectedRevision: 1,
            expectedQueueVersion: version,
            recordedAt: 1000,
            kind: "adoption",
          },
          () => [
            {
              ...current,
              snapshot: { ...current.snapshot, adoption: "prepared", physicalState: "pending" },
              guidance: forged,
            },
          ],
        ),
      (error) =>
        !(error instanceof f.guidance.facts.QueueFactReadError) &&
        /original revision/.test(error.message),
    );
    assert.equal(f.owner.status, "ready");
    assert.equal(
      f.journal.version("S"),
      version,
      "Candidate conflict rolls back without sealing the journal",
    );
    const invalid = f.stage(703, { text: "parallel guidance", intent: "parallel" });
    await assert.rejects(f.submit(invalid), (error) => {
      assert.deepEqual(plain(error.data), {
        version: 1,
        outcome: "not_recorded",
        method: "session/input",
        sessionId: "S",
        inputId: invalid.target.command.inputId,
        operationId: invalid.target.command.operationId,
        reason: "conflict",
      });
      assert.match(error.cause?.message ?? "", /supplements the original Task/);
      return true;
    });
    assert.equal(f.journal.version("S"), version);
    assert.deepEqual(
      plain(await f.submit(first)),
      plain(firstReceipt),
      "ACK replay does not install another owner",
    );
    const releaseFirst = f.registry.hold("S");
    const consuming = f.task(() => f.channel.consume());
    await executionFlush();
    assert.equal(f.state.prepare, 0);
    releaseFirst();
    const releaseReplacement = f.registry.hold("S");
    await executionFlush();
    assert.equal(f.state.prepare, 0, "An awaited old hold cannot bypass its replacement");
    releaseReplacement();
    await consuming;
    assert.deepEqual(
      f.trace.filter(([kind]) => kind === "apply").map(([, id]) => id),
      [source.inputId, secondReceipt.input.inputId],
    );
    const fact = f.guidance.readFact(f.sql, source);
    assert.deepEqual(plain(fact.source), plain(source));
    assert.equal(fact.adoption.source.userRecordId, source.userRecordId);
    assert.equal(f.current(first).adoption, "adopted");
    assert.equal(f.current(first).receipt, undefined);
    assert.equal(f.current(first).physicalState, "settled");
    assert.equal(f.budget.owners, 0);
    const physical = executionGate();
    const original = f.task(() =>
      f.operations.admit(
        "S",
        async () => {
          await f.channel.close("completed");
          return "business-returned";
        },
        { afterSettled: () => physical.promise },
      ),
    );
    let nextStarted = false;
    const next = f.operations.admit("S", () => {
      nextStarted = true;
    });
    await original.result;
    await executionFlush();
    assert.equal(
      nextStarted,
      false,
      "Adopted input resource settlement is not original Task physical done",
    );
    physical.resolve();
    await original.done;
    await next.done;
    assert.equal(nextStarted, true);
    assert.equal(f.state.prepare, 2);
    assert.equal(f.state.apply, 2);
  } finally {
    f.sql.close();
  } // Only the fixture's native :memory: connection is closed.
});

test("S4c original sender checks do not switch Task ALS and revoked guidance keeps its confirmed prepared draft unconsumed", async () => {
  const f = await guidanceFixture();
  try {
    f.state.nonInteractive = true;
    f.state.taskCeiling = "full";
    const insufficient = f.stage(711);
    await f.submit(insufficient);
    await f.task(() => f.channel.consume());
    assert.equal(f.current(insufficient).adoption, "unconsumed");
    assert.equal(f.state.prepare, 0, "Insufficient sender authority never loads the core body");
    assert.equal(f.budget.owners, 0);
    f.state.taskCeiling = "confirm";
    const original = f.stage(712);
    await f.submit(original);
    f.state.afterPrepare = () => f.approvals.disconnect("sender");
    await assert.rejects(
      f.task(() => f.channel.consume()),
      /指导审批连接已失效/,
    );
    assert.equal(f.state.prepare, 1);
    assert.equal(f.state.apply, 0);
    assert.equal(f.state.reconcile, 1);
    assert.equal(f.current(original).adoption, "unconsumed");
    assert.equal(f.current(original).physicalState, "settled");
    const source = f.source(original),
      fact = f.guidance.readFact(f.sql, source);
    assert.deepEqual(plain(fact), plain(f.prepared.get(source.inputId)));
    assert.equal(fact.adoption, undefined, "A confirmed prefix cannot be invented as adopted");
    assert.equal(f.budget.owners, 0);
    await f.task(() => f.channel.close("failed"));
    f.channel.assertSettled();
    f.runtime.assertLegacySessionInput("S");
    assert.throws(() => f.run(() => f.controls.get("S")), /任务发起审批连接不可用/);
    f.approvals.connect("sender", () => assert.fail("No approval requests"));
    f.controls.close();
    assert.throws(() => f.run(() => f.controls.get("S")), /没有交互输入控制资格/);
    assert.equal(f.state.apply, 0, "Reconnecting an owner does not adopt the old draft");
  } finally {
    f.sql.close();
  }
});

test("S4c explicit same-owner close recovery is metadata only and unknown commit retains the body and physical gate", async () => {
  const f = await guidanceFixture();
  try {
    const item = f.stage(721);
    await f.submit(item);
    f.state.applyError = new Error("RAM apply acknowledgement lost");
    f.state.reconcileError = new Error("RAM original history close unconfirmed");
    const physical = executionGate();
    const original = f.task(() =>
      f.operations.admit(
        "S",
        async () => {
          try {
            await f.channel.consume();
          } finally {
            await f.channel.close("failed");
          }
        },
        { afterSettled: () => physical.promise },
      ),
    );
    let nextStarted = false,
      originalDone = false;
    void original.done.then(() => {
      originalDone = true;
    });
    const next = f.operations.admit("S", () => {
      nextStarted = true;
    });
    await assert.rejects(original.result, /history close unconfirmed/);
    const closing = f.channel.close("failed");
    assert.equal(closing, f.channel.close("failed"));
    await assert.rejects(closing, /history close unconfirmed/);
    assert.equal(f.current(item).adoption, "unknown");
    assert.ok(f.budget.reservedBytes > 0);
    assert.equal(f.registry.hasActiveWork, true);
    assert.throws(() => f.channel.assertSettled());
    await executionFlush();
    assert.equal(originalDone || nextStarted, false);
    f.state.reconcileError = undefined;
    await f.task(() => f.registry.drain());
    assert.equal(f.state.prepare, 1);
    assert.equal(f.state.apply, 1);
    assert.equal(f.current(item).adoption, "adopted");
    assert.equal(f.budget.owners, 0);
    assert.throws(
      () => f.channel.assertSettled(),
      "Registry settlement cannot replace the original Channel close result",
    );
    await f.task(() => f.channel.retryClose());
    f.channel.assertSettled();
    assert.equal(f.registry.hasActiveWork, false);
    assert.equal(originalDone || nextStarted, false);
    physical.resolve();
    await original.done;
    await next.done;
    assert.equal(nextStarted, true);
    assert.equal(f.adoptions.size, 1);
  } finally {
    f.sql.close();
  }

  const unknown = await guidanceFixture();
  try {
    const item = unknown.stage(722);
    await unknown.submit(item);
    const commitError = new Error("RAM COMMIT outcome unknown");
    unknown.state.afterPrepare = () => unknown.failNextCommit(commitError);
    await assert.rejects(
      unknown.task(() => unknown.channel.consume()),
      /adoption remains unconfirmed/,
    );
    await assert.rejects(
      unknown.task(() => unknown.channel.close("failed")),
      (error) => error === commitError,
    );
    const prepared = unknown.state.prepare;
    await assert.rejects(
      unknown.task(() => unknown.registry.drain()),
      (error) => error === commitError,
    );
    await assert.rejects(
      unknown.task(() => unknown.channel.retryClose()),
      (error) => error === commitError,
    );
    assert.equal(unknown.owner.status, "unknown");
    assert.equal(unknown.state.prepare, prepared);
    assert.equal(unknown.state.apply, 0);
    assert.equal(unknown.state.reconcile, 0);
    assert.equal(unknown.registry.hasActiveWork, true);
    assert.ok(unknown.budget.reservedBytes > 0);
    assert.throws(() => unknown.channel.assertSettled());
  } finally {
    unknown.sql.close();
  } // Test RAM is discarded; production owners are never force-released.

  const cold = await guidanceFixture({ cold: true });
  try {
    // Persisted original host preparations are RAM facts here; original core readers were tested in S4b.
    const items = [];
    for (const [n, adopted] of [
      [723, true],
      [724, false],
    ]) {
      const item = cold.stage(n);
      await cold.admission.commitUpload("S", item.target, "cli", "confirm", cold.grant.origin);
      const source = cold.source(item);
      const prepared = { source, base: { sessionId: "S", bytes: 0, sha256: digest("") } };
      cold.prepared.set(source.inputId, prepared);
      const current = cold.journal.current("S", source.inputId);
      cold.journal.write(
        {
          sessionId: "S",
          inputId: source.inputId,
          operationId: uuid(n * 100 + 8),
          fingerprint: digest(`cold-${n}`),
          expectedRevision: 1,
          expectedQueueVersion: cold.journal.version("S"),
          recordedAt: 1000,
          kind: "adoption",
        },
        () => [
          {
            ...current,
            snapshot: {
              ...current.snapshot,
              delivery: "unknown",
              adoption: "prepared",
              physicalState: "unknown",
            },
            guidance: prepared,
          },
        ],
      );
      if (adopted)
        cold.adoptions.set(source.inputId, {
          ts: 1000,
          role: "system",
          name: "codant_guidance_adoption",
          version: 1,
          ...plain(prepared),
          result: { algorithm: "append-guidance-v1", userRecordSha256: digest(`saved-${n}`) },
        });
      items.push(item);
    }
    const beforeEvents = records(cold);
    cold.budget.acquire = () => assert.fail("Cold reconciliation cannot acquire or decode a body");
    cold.sessions.prepareGuidance = cold.sessions.applyGuidance = () =>
      assert.fail("Cold recovery cannot create user history or perform attachment IO");
    cold.state.failReconcileFor = cold.source(items[1]).inputId;
    cold.state.reconcileError = new Error("RAM cold metadata FD still owned");
    await assert.rejects(
      cold.run(() => cold.coordinator.reconcileGuidance(cold.controls, "S")),
      /metadata FD still owned/,
    );
    assert.equal(cold.current(items[0]).adoption, "adopted");
    assert.equal(cold.current(items[1]).adoption, "prepared");
    assert.equal(cold.state.reconcile, 2);
    cold.controls.close();
    cold.approvals.disconnect("sender");
    cold.state.stopping = true;
    cold.runtime.stop();
    cold.state.reconcileError = undefined;
    await cold.registry.drain();
    assert.equal(cold.current(items[1]).adoption, "unconsumed");
    assert.equal(cold.state.reconcile, 3);
    assert.ok(cold.trace.some(([kind, stopping]) => kind === "retained-source" && stopping));
    assert.equal(cold.state.prepare + cold.state.apply, 0);
    assert.equal(cold.budget.owners, 0);
    assert.notEqual(records(cold), beforeEvents);
    const confirmedEvents = records(cold);
    await cold.registry.drain();
    assert.equal(cold.state.reconcile, 3, "Terminal saved guidance is not readopted");
    assert.equal(records(cold), confirmedEvents);
    assert.equal(cold.registry.hasActiveWork, false);
  } finally {
    cold.sql.close();
  }
});

test("S5b shared body client uses original upload ACKs and real RPC facts without resending an uncertain commit", async () => {
  const f = await coordinatorFixture({ rpc: true, client: true });
  try {
    // Original core queue is real; its pre-existing Task physical boundary remains an explicit RAM promise.
    const physical = executionGate();
    const original = f.ops.admit("S", () => "original task returned", {
      afterSettled: () => physical.promise,
    });
    await original.result;
    const port = queuePort(f),
      calls = [];
    const state = { current: true, loseCommit: false, corruptPage: false };
    const lost = new Error("RAM original mutation response lost");
    const client = f.Client.createSessionQueueClient({
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => state.current,
      async call(method, params, timeoutMs) {
        assert.equal(timeoutMs, 30_000);
        assert.ok(calls.length < 64, "The entire bounded scenario has fewer than 64 wire calls");
        const request = plain(params);
        assert.ok(Buffer.byteLength(JSON.stringify(request)) < 64 * 1024);
        calls.push({ method, params: request });
        const response = await port.request(method, request, `s5b-${calls.length}`);
        assert.ok(response);
        if (response.error)
          throw Object.assign(new Error(response.error.message), { code: response.error.code });
        if (state.loseCommit && method === "session/input") throw lost;
        const result = plain(response.result);
        if (state.corruptPage && result.view === "content" && result.offset === 0) {
          const bytes = Buffer.from(result.data, "base64");
          bytes[1] ^= 1;
          result.data = bytes.toString("base64");
        }
        return result;
      },
    });
    const bodyClient = f.BodyClient.createSessionQueueBodyClient(client);
    await client.claim({ sessionId: "S", permissionCeiling: "confirm" });
    const item = draft(f, 801),
      body = { text: "原输入🙂".repeat(5000) };
    const bytes = Buffer.from(JSON.stringify(body));
    assert.ok(bytes.length > 3 * 16 * 1024 && bytes.length < 64 * 1024);
    const upload = await client.uploadOpen({
      target: item.target,
      bytes: bytes.length,
      sha256: digest(bytes),
    });
    for (const offset of [0, 16 * 1024])
      await client.uploadAppend({
        transferId: upload.transferId,
        offset,
        dataB64: bytes.subarray(offset, offset + 16 * 1024).toString("base64"),
      });
    const replay = await client.uploadAppend({
      transferId: upload.transferId,
      offset: 0,
      dataB64: bytes.subarray(0, 16 * 1024).toString("base64"),
    });
    assert.equal(
      replay.offset,
      32 * 1024,
      "A duplicate block ACK reports the original cumulative position",
    );
    const accepted = await bodyClient.send(item.target, body);
    assert.equal(accepted.operationId, item.target.command.operationId);
    assert.equal(
      accepted.input.contentSha256,
      digest(bytes),
      "Actual WebCrypto matches the immutable database body hash",
    );
    assert.equal(f.cards.length, 0);
    assert.equal(f.budget.owners, 0);
    assert.deepEqual(plain(await bodyClient.read(accepted.input)), body);
    state.corruptPage = true;
    await assert.rejects(bodyClient.read(accepted.input), /SHA-256/);
    state.corruptPage = false;
    const second = draft(f, 802);
    state.loseCommit = true;
    const sending = bodyClient.send(second.target, { text: "保存但回执丢失" });
    await assert.rejects(bodyClient.read(accepted.input), /另一份输入正文正在传输/);
    await assert.rejects(sending, (error) => {
      assert.ok(error instanceof f.Client.SessionQueueClientError);
      assert.equal(error.kind, "unknown");
      assert.equal(error.cause, lost);
      assert.deepEqual(plain(error.identity), {
        sessionId: "S",
        inputId: second.target.command.inputId,
        operationId: second.target.command.operationId,
      });
      return true;
    });
    state.loseCommit = false;
    const recovered = await client.get({
      view: "operation",
      sessionId: "S",
      operationId: second.target.command.operationId,
    });
    assert.equal(recovered.result.status, "recorded");
    assert.equal(recovered.result.receipt.input.inputId, second.target.command.inputId);
    assert.equal(
      calls.filter(
        ({ method, params }) =>
          method === "session/input" &&
          params.command.operationId === second.target.command.operationId,
      ).length,
      1,
    );
    assert.equal(
      calls.some(({ method }) => method === "session/inputUpload/close"),
      false,
      "Unknown outcomes keep original transfer identity without cleanup",
    );
    const nodes = f.coordinator.orderedNodes("S").map(({ node }) => node);
    for (const [index, snapshot] of [accepted.input, recovered.result.receipt.input].entries()) {
      await client.manage("withdraw", {
        sessionId: "S",
        inputId: snapshot.inputId,
        operationId: uuid(80900 + index),
        expectedRevision: snapshot.revision,
        expectedQueueVersion: f.journal.version("S"),
      });
    }
    for (const node of nodes) await assert.rejects(node.result);
    physical.resolve();
    await original.done;
    assert.equal(f.cards.length, 0);
    assert.equal(f.runtime.frames.reservedBytes, 0);
    await port.requests.dispose();

    // Only this admission-race boundary uses a metadata-only RAM transport; no server writes occur.
    const opening = executionGate(),
      notSent = new Error("RAM transport explicitly did not send");
    const openCalls = [];
    const limited = f.Client.createSessionQueueClient({
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => true,
      isNotSent: (error) => error === notSent,
      async call(method, params) {
        assert.equal(method, "session/inputUpload/open");
        const index = openCalls.length;
        openCalls.push(plain(params));
        await opening.promise;
        if (index === 0) throw lost;
        if (index === 1) throw notSent;
        if (index === 2) return { transferId: uuid(89999), offset: 0 };
        return { transferId: params.target.command.operationId, offset: 0 };
      },
    });
    const uploads = Array.from({ length: 34 }, (_, index) => ({
      target: draft(f, 830 + index).target,
      bytes: 1,
      sha256: digest("x"),
    }));
    const pending = uploads.slice(0, 32).map((input) => limited.uploadOpen(input));
    const all = Promise.allSettled(pending);
    await assert.rejects(limited.uploadOpen(uploads[0]), /原上传仍在建立/);
    await assert.rejects(limited.uploadOpen(uploads[32]), /32份上传/);
    assert.equal(openCalls.length, 32, "Pending open calls occupy the same bounded metadata pool");
    opening.resolve();
    const outcomes = await all;
    assert.equal(outcomes[0].reason, lost);
    assert.equal(outcomes[1].reason, notSent);
    assert.equal(outcomes[2].status, "rejected");
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 29);
    await assert.rejects(limited.uploadOpen({ ...uploads[0], bytes: 2 }), /完整长度不可改变/);
    await limited.uploadOpen(uploads[32]); // The one explicitly not-sent open released its new slot.
    await assert.rejects(limited.uploadOpen(uploads[33]), /32份上传/);
    assert.equal(
      openCalls.length,
      33,
      "Unknown and malformed ACKs keep their original reservations",
    );
  } finally {
    f.sql.close();
  } // The sole native database is still :memory:; no product cleanup is called.
});

test("S5b upload failure evidence distinguishes open and commit facts without cleanup", async () => {
  const f = await fixture({ client: true });
  try {
    const body = { text: "safe ordinary input", intent: "message", permissionCeiling: "plan" };
    const failure = new Error("RAM transport outcome");
    async function run(stage, n) {
      const item = draft(f, n),
        calls = [];
      const client = f.Client.createSessionQueueClient({
        supportsInputQueue: true,
        interactive: true,
        isCurrent: () => stage !== "before",
        isNotSent: (error) =>
          error === failure && (stage === "open-not-sent" || stage === "commit-not-sent"),
        getRpcError: (error) =>
          error === failure && stage === "commit-rejected"
            ? {
                code: -32070,
                data: {
                  version: 1,
                  outcome: "not_recorded",
                  method: "session/input",
                  sessionId: item.op.sessionId,
                  inputId: item.op.inputId,
                  operationId: item.op.operationId,
                  reason: "conflict",
                },
              }
            : undefined,
        async call(method, params) {
          calls.push({ method, params: plain(params) });
          if (method === "session/inputUpload/open") {
            if (stage === "open-not-sent") throw failure;
            return {
              transferId: stage === "bad-open" ? uuid(99001) : item.op.operationId,
              offset: 0,
            };
          }
          if (method === "session/inputUpload/append") {
            if (stage === "append") throw failure;
            return {
              transferId: item.op.operationId,
              offset: params.offset + Buffer.from(params.dataB64, "base64").byteLength,
            };
          }
          if (method === "session/input") throw failure;
          assert.fail(`Unexpected operation ${method}`);
        },
      });
      const sender = f.BodyClient.createSessionQueueBodyClient(client);
      let result;
      try {
        await sender.send(item.target, body);
        assert.fail("The fixture must fail at the selected stage");
      } catch (error) {
        assert.ok(error instanceof f.Client.SessionQueueClientError);
        result = error;
      }
      assert.deepEqual(plain(result.identity), {
        sessionId: item.op.sessionId,
        inputId: item.op.inputId,
        operationId: item.op.operationId,
      });
      assert.deepEqual(
        plain({
          sessionId: result.upload.sessionId,
          inputId: result.upload.inputId,
          operationId: result.upload.operationId,
          submissionId: result.upload.submissionId,
          transferId: result.upload.transferId,
        }),
        {
          sessionId: item.op.sessionId,
          inputId: item.op.inputId,
          operationId: item.op.operationId,
          submissionId: item.snapshot.submissionId,
          transferId: item.op.operationId,
        },
      );
      assert.ok(Object.isFrozen(result.upload));
      assert.equal(calls.filter(({ method }) => method === "session/input").length <= 1, true);
      assert.equal(
        calls.some(({ method }) => method === "session/inputUpload/close"),
        false,
      );
      return { result, calls };
    }
    const before = await run("before", 970);
    assert.equal(before.result.kind, "not_sent");
    assert.equal(before.result.upload.state, "not_opened");
    assert.equal(before.calls.length, 0);
    for (const [index, stage] of ["open-not-sent", "bad-open"].entries()) {
      const attempt = await run(stage, 971 + index);
      assert.equal(attempt.result.kind, "not_sent");
      assert.equal(attempt.result.upload.state, "unknown");
      assert.equal(attempt.calls.length, 1);
    }
    for (const [index, stage] of [
      "append",
      "commit-not-sent",
      "commit-rejected",
      "commit-unknown",
    ].entries()) {
      const attempt = await run(stage, 973 + index);
      const open = attempt.calls.find(({ method }) => method === "session/inputUpload/open");
      assert.equal(attempt.result.upload.state, "opened");
      assert.equal(attempt.result.upload.offset, 0);
      assert.equal(attempt.result.upload.bytes, open.params.bytes);
      assert.equal(attempt.result.upload.sha256, open.params.sha256);
      assert.equal(
        attempt.result.kind,
        stage === "commit-unknown"
          ? "unknown"
          : stage === "commit-rejected"
            ? "rejected"
            : "not_sent",
      );
      assert.equal(attempt.result.cause, failure);
      assert.equal(
        attempt.calls.filter(({ method }) => method === "session/input").length,
        stage === "append" ? 0 : 1,
      );
    }
  } finally {
    f.sql.close();
  }
});

test("S5b observation preserves the same-batch first change and isolates original connection subscriptions", async () => {
  const f = await coordinatorFixture({ rpc: true, observation: true, client: true });
  try {
    const connect = () => {
      const port = queuePort(f, { holdWrites: true, nonInteractive: true });
      const delivered = [],
        calls = [];
      let cursor = 0,
        client;
      const flush = () => {
        while (cursor < port.replies.length) {
          assert.ok(cursor < 32, "Finite RAM notification and completion sequence");
          const index = cursor++,
            frame = port.replies[index];
          if (frame.method === "session/inputChanged") delivered.push(client.changed(frame.params));
          // Actual observation only emits queued notifications after this original response callback.
          port.writes[index]?.();
        }
      };
      client = f.Client.createSessionQueueClient({
        supportsInputQueue: true,
        interactive: false,
        isCurrent: () => true,
        async call(method, params, timeoutMs) {
          assert.equal(timeoutMs, 30_000);
          const id = `s5b-observe-${calls.length}`;
          calls.push({ method, params: plain(params) });
          await port.request(method, plain(params), id);
          const reply = port.replies.find((value) => value.id === id);
          assert.ok(reply);
          if (reply.error) throw new Error(reply.error.message);
          if (method === "session/inputObserve") f.notifyActivity("running");
          flush(); // Deliver first notification before the awaiting client can register its response.
          return reply.result;
        },
      });
      return { client, port, flush, delivered, calls };
    };
    const a = connect(),
      b = connect();
    const observing = a.client.observe("S");
    await assert.rejects(a.client.observe("S"), /原会话观察仍在建立/);
    const snapshotA = await observing;
    assert.deepEqual(
      a.delivered,
      [undefined],
      "Unregistered payload is held only as a bounded dirty flag",
    );
    const installed = plain(snapshotA); // UI installs its authoritative snapshot before taking this resync.
    const firstChange = a.client.takePendingChange(snapshotA.subscriptionId);
    assert.deepEqual(plain(firstChange), {
      subscriptionId: installed.subscriptionId,
      sessionId: "S",
      queueVersion: installed.queueVersion,
      reason: "resync",
    });
    assert.equal(a.client.takePendingChange(snapshotA.subscriptionId), undefined);
    const beforeRepeat = a.delivered.length;
    const repeated = await a.client.observe("S");
    assert.equal(repeated.subscriptionId, snapshotA.subscriptionId);
    assert.equal(a.delivered.length, beforeRepeat + 1);
    assert.equal(
      a.delivered.at(-1).reason,
      "activity",
      "Known notifications still reach the old view during snapshot refresh",
    );
    assert.equal(
      a.client.takePendingChange(repeated.subscriptionId).reason,
      "resync",
      "After installing the replacement snapshot the same-batch activity requires one resync",
    );
    assert.equal(a.client.takePendingChange(repeated.subscriptionId), undefined);
    const snapshotB = await b.client.observe("S");
    assert.notEqual(snapshotB.subscriptionId, snapshotA.subscriptionId);
    assert.equal(b.client.takePendingChange(snapshotB.subscriptionId).reason, "resync");
    a.flush();
    const activeChange = a.delivered.at(-1);
    assert.equal(activeChange.reason, "activity");
    assert.equal(
      activeChange.queueVersion,
      snapshotA.queueVersion,
      "Same-version activity still reaches the view",
    );
    assert.equal(
      a.client.changed({ ...plain(activeChange), subscriptionId: snapshotB.subscriptionId }),
      undefined,
    );
    assert.throws(
      () =>
        a.client.changed({
          ...plain(activeChange),
          activity: { ...plain(activeChange.activity), sessionId: "other" },
        }),
      /其它会话来源/,
    );
    const requestCount = a.calls.length,
      input = draft(f, 811);
    await assert.rejects(
      a.client.input({ command: input.target.command, body: { text: "readonly draft" } }),
      (error) => {
        assert.ok(error instanceof f.Client.SessionQueueClientError);
        assert.equal(error.kind, "not_sent");
        return true;
      },
    );
    assert.equal(a.calls.length, requestCount);
    await b.client.unobserve({ sessionId: "S", subscriptionId: snapshotB.subscriptionId });
    assert.equal(b.client.takePendingChange(snapshotB.subscriptionId), undefined);
    const bCount = b.delivered.length;
    f.notifyActivity("settling");
    a.flush();
    b.flush();
    assert.equal(a.delivered.at(-1).activity.phase, "settling");
    assert.equal(b.delivered.length, bCount);
    await a.client.unobserve({ sessionId: "S", subscriptionId: snapshotA.subscriptionId });
    await a.port.requests.dispose();
    await b.port.requests.dispose();
    assert.equal(f.runtime.frames.reservedBytes, 0);
    assert.equal(
      f.queueObservers.size + f.observation.observers.size + f.unavailableObservers.size,
      0,
    );
    assert.equal(f.cards.length, 0);

    // The cross-session capacity boundary needs only strict empty snapshot metadata, not more databases.
    const replies = executionGate(),
      metadataCalls = [];
    let replaceId = false;
    const limited = f.Client.createSessionQueueClient({
      supportsInputQueue: true,
      interactive: false,
      isCurrent: () => true,
      async call(method, params) {
        assert.equal(method, "session/inputObserve");
        metadataCalls.push(params.sessionId);
        await replies.promise;
        const index = Number(params.sessionId.slice(5));
        return {
          data: [],
          queueVersion: 0,
          subscriptionId: uuid(replaceId ? 89999 : 88000 + index),
        };
      },
    });
    const observations = Array.from({ length: 32 }, (_, index) => limited.observe(`meta-${index}`));
    await assert.rejects(limited.observe("meta-32"), /32个会话/);
    assert.equal(metadataCalls.length, 32);
    replies.resolve();
    await Promise.all(observations);
    const originalSubscription = await limited.observe("meta-0");
    assert.equal(
      originalSubscription.subscriptionId,
      uuid(88000),
      "Repeating one of 32 distinct sessions needs no extra slot",
    );
    replaceId = true;
    await assert.rejects(limited.observe("meta-0"), /订阅身份/);
    assert.equal(
      limited.changed({
        subscriptionId: uuid(88000),
        sessionId: "meta-0",
        queueVersion: 0,
        reason: "resync",
      }).subscriptionId,
      uuid(88000),
      "A mismatched repeat ACK cannot replace the original subscription",
    );
  } finally {
    f.sql.close();
  }
});

test("S5 rejection proof distinguishes a fully rolled back CAS from recorded, body, decision and journal uncertainty", async () => {
  const f = await coordinatorFixture({ rpc: true, client: true });
  try {
    // Real original Operations stays behind this RAM physical gate; no model or host cleanup can run.
    const physical = executionGate();
    const running = f.ops.admit("S", () => "RAM original task returned", {
      afterSettled: () => physical.promise,
    });
    await running.result;
    const port = queuePort(f),
      replies = [];
    class RamRpcError extends Error {
      constructor(rpc) {
        super(rpc.message);
        this.rpc = rpc;
      }
    }
    const client = f.Client.createSessionQueueClient({
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => true,
      // This is an explicit RAM typed-transport adapter, not a claim about actual socket classes.
      getRpcError: (error) => (error instanceof RamRpcError ? error.rpc : undefined),
      async call(method, params) {
        assert.ok(replies.length < 20);
        const response = await port.request(method, plain(params));
        replies.push(response);
        if (response.error) throw new RamRpcError(response.error);
        return response.result;
      },
    });
    await client.claim({ sessionId: "S", permissionCeiling: "confirm" });
    const stale = f.staged(930),
      first = f.staged(931);
    const accepted = await f.commit(first); // Original stale transfer stays intact at V0.
    await assert.rejects(
      client.input({ command: stale.target.command, transferId: stale.op.operationId }),
      (error) => {
        assert.equal(error.kind, "rejected");
        assert.deepEqual(plain(error.cause.rpc.data), {
          version: 1,
          outcome: "not_recorded",
          method: "session/input",
          sessionId: "S",
          inputId: stale.snapshot.inputId,
          operationId: stale.op.operationId,
          reason: "conflict",
        });
        assert.equal(error.cause.rpc.code, -32070);
        return true;
      },
    );
    assert.equal(f.journal.operation("S", stale.op.operationId), undefined);
    assert.equal(
      f.uploads.inspect("S", stale.op.operationId).state,
      "complete",
      "Rejection does not close the original upload",
    );
    assert.equal(f.budget.owners, 0);
    const explicitProof = replies.at(-1).error;
    // Arbitrary errors or a wrong exact method cannot turn into an authoritative negative ACK.
    for (const trusted of [false, true]) {
      const malformed = trusted
        ? new RamRpcError({
            ...explicitProof,
            data: { ...explicitProof.data, method: "session/inputEdit" },
          })
        : Object.assign(new Error("not a typed RPC error"), explicitProof);
      const edge = f.Client.createSessionQueueClient({
        supportsInputQueue: true,
        interactive: true,
        isCurrent: () => true,
        getRpcError: (error) => (error instanceof RamRpcError ? error.rpc : undefined),
        async call() {
          throw malformed;
        },
      });
      await assert.rejects(
        edge.input({ command: stale.target.command, transferId: stale.op.operationId }),
        (error) => error.kind === "unknown",
      );
    }

    const foreign = draft(f, 932, "other");
    stageBody(f, foreign, { text: "RAM other-session original operation" });
    await f.admission.commitUpload("other", foreign.target, "cli", "confirm", originFor("other"));
    await assert.rejects(
      client.manage("pause", {
        sessionId: "S",
        inputId: accepted.input.inputId,
        operationId: foreign.op.operationId,
        expectedRevision: 1,
        expectedQueueVersion: f.journal.version("S"),
      }),
      (error) => error.kind === "unknown",
    );
    assert.ok(
      f.journal.operation("other", foreign.op.operationId),
      "Global ID collision never proves an absent operation",
    );

    const postcommit = f.staged(933),
      originalAdmit = f.sessions.admitSubmission;
    f.sessions.admitSubmission = () => {
      throw new Error("RAM node installation failed after durable commit");
    };
    await assert.rejects(
      client.input({ command: postcommit.target.command, transferId: postcommit.op.operationId }),
      (error) => error.kind === "unknown",
    );
    f.sessions.admitSubmission = originalAdmit;
    assert.ok(f.journal.operation("S", postcommit.op.operationId));
    assert.equal(f.journal.current("S", postcommit.snapshot.inputId).snapshot.delivery, "paused");

    const begin = f.runtime.beginDecision.bind(f.runtime),
      endFailure = new Error("RAM original end failed");
    f.runtime.beginDecision = (...args) => {
      const release = begin(...args);
      return () => {
        release();
        throw endFailure;
      };
    };
    await assert.rejects(
      client.input({ command: stale.target.command, transferId: stale.op.operationId }),
      (error) => error.kind === "unknown",
    );
    f.runtime.beginDecision = begin;
    assert.equal(replies.at(-1).error.data, undefined);

    const body = f.staged(934),
      acquire = f.budget.acquire.bind(f.budget);
    const releaseFailure = new Error("RAM original body reference release remains unknown");
    f.budget.acquire = (bytes) => {
      const lease = acquire(bytes);
      return {
        get state() {
          return lease.state;
        },
        get bytes() {
          return lease.bytes;
        },
        retain: lease.retain,
        async releaseAfter() {
          throw releaseFailure;
        },
      };
    };
    f.admission.uploads.consume = () => {
      throw new Error("RAM original mutation rolls back after decoding");
    };
    await assert.rejects(
      client.input({ command: body.target.command, transferId: body.op.operationId }),
      (error) => error.kind === "unknown",
    );
    assert.equal(f.owner.status, "ready");
    assert.ok(f.budget.owners > 0 && f.budget.reservedBytes > 0);
    assert.equal(f.journal.operation("S", body.op.operationId), undefined);
    assert.equal(f.cards.length, 0);
    assert.equal(f.runtime.frames.reservedBytes, 0);
    // Retained RAM failure owners are discarded by the harness, never recovered by product cleanup.
  } finally {
    f.sql.close();
  }

  const cold = await coordinatorFixture({ rpc: true, client: true });
  try {
    const item = cold.staged(935);
    await cold.admission.commitUpload("S", item.target, "cli", "confirm", cold.grant.origin);
    assert.equal(
      cold.nodes.length,
      0,
      "Cold durable metadata has no RAM node to mask this read seam",
    );
    const port = queuePort(cold);
    await port.request("session/claimInputControl", {
      sessionId: "S",
      permissionCeiling: "confirm",
    });
    // Finite in-memory corruption only: the actual original journal must seal itself while reading it.
    cold.sql
      .prepare("UPDATE queue_items SET snapshot_json='{}' WHERE input_id=?")
      .run(item.snapshot.inputId);
    const operationId = uuid(93599);
    const response = await port.request("session/inputPause", {
      sessionId: "S",
      inputId: item.snapshot.inputId,
      operationId,
      expectedRevision: 1,
      expectedQueueVersion: cold.journal.version("S"),
    });
    assert.notEqual(
      response.error.code,
      -32070,
      "Management cannot bypass another original journal sealed during this invocation",
    );
    assert.equal(response.error.data, undefined);
    assert.equal(
      cold.owner.status,
      "ready",
      "A journal-local failure is independent of native DB ready",
    );
    assert.equal(
      cold.sql.prepare("SELECT 1 FROM input_events WHERE operation_id=?").get(operationId),
      undefined,
    );
    assert.equal(cold.runtime.frames.reservedBytes, 0);
  } finally {
    cold.sql.close();
  }
});
