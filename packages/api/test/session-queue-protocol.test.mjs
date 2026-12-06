// Actual schemas and installed Zod only. No model, FS mutation, native IO or cleanup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  zod = require("zod");
assert.equal(ts.version, "5.9.3");
const context = createContext({ TextEncoder });
const allowed = new Set(
  [
    "session-queue-protocol",
    "daily-input-protocol",
    "permission-ceiling-protocol",
    "submission-protocol",
    "image-input-protocol",
  ].map((name) => new URL(`../src/${name}.ts`, import.meta.url).href),
);
const core = new URL("../../core/src/context/file-attachment-schema.ts", import.meta.url).href;
const permissionMode = new URL("../../core/src/ant/permission.ts", import.meta.url).href;
const safeCommand = new URL("../../core/src/ant/safe-command.ts", import.meta.url).href;
allowed.add(core);
allowed.add(permissionMode);
allowed.add(safeCommand);
const cache = new Map();
const z = new SyntheticModule(
  Object.keys(zod),
  function () {
    for (const [key, value] of Object.entries(zod)) this.setExport(key, value);
  },
  { context },
);
function load(url) {
  if (cache.has(url)) return cache.get(url);
  assert.ok(allowed.has(url), "Unreviewed schema import: " + url);
  const code = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
    fileName: url,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const module = new SourceTextModule(code, {
    context,
    identifier: url,
    importModuleDynamically() {
      assert.fail("Dynamic import forbidden");
    },
  });
  cache.set(url, module);
  return module;
}
const main = load(new URL("../src/session-queue-protocol.ts", import.meta.url).href);
await main.link((name, parent) => {
  if (name === "zod") return z;
  if (name === "@codant/core/file-attachment") return load(core);
  if (name === "@codant/core/permission-mode") return load(permissionMode);
  assert.ok(name.startsWith("./") && name.endsWith(".js"), "External schema import forbidden");
  return load(new URL(name.replace(/\.js$/u, ".ts"), parent.identifier).href);
});
await main.evaluate({ timeout: 1000 });
const schema = main.namespace;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const command = {
  sessionId: "S",
  inputId: uuid(1),
  operationId: uuid(2),
  submissionId: uuid(3),
  expectedQueueVersion: 0,
  revision: 1,
  mode: "queue",
};
const target = { sessionId: "S", taskId: "T", agentId: "A", generation: 1 };

test("S3c input control is an explicit bounded connection request, with default noninteractive initialization", () => {
  const initialize = { protocolVersion: "0.14", requestPermissionCeiling: true };
  assert.equal(schema.initializeInputQueueParamsSchema.parse(initialize).nonInteractive, true);
  assert.equal(
    schema.initializeInputQueueParamsSchema.parse({ ...initialize, nonInteractive: false })
      .nonInteractive,
    false,
  );
  for (const value of [
    { protocolVersion: "0.14" },
    { ...initialize, protocolVersion: "0.13" },
    { ...initialize, nonInteractive: "false" },
    { ...initialize, source: "cli" },
  ])
    assert.equal(schema.initializeInputQueueParamsSchema.safeParse(value).success, false);
  const claim = { sessionId: "S", permissionCeiling: "confirm" };
  assert.ok(schema.sessionClaimInputControlParamsSchema.safeParse(claim).success);
  for (const value of [
    { sessionId: "S" },
    { ...claim, sessionId: "" },
    { ...claim, sessionId: "x".repeat(257) },
    { ...claim, source: "cli" },
    { ...claim, ownerId: "another-owner" },
    { ...claim, grant: "portable-secret" },
  ])
    assert.equal(schema.sessionClaimInputControlParamsSchema.safeParse(value).success, false);
  assert.ok(schema.sessionClaimInputControlResponseSchema.safeParse(claim).success);
  assert.equal(
    schema.sessionClaimInputControlResponseSchema.safeParse({ ...claim, token: "secret" }).success,
    false,
  );
});

test("S2b queue/interrupt/steer retain explicit target, CAS identity and bounded UTF-8 text", () => {
  assert.ok(
    schema.sessionQueueInputParamsSchema.safeParse({ command, body: { text: "继续" } }).success,
  );
  for (const mode of ["interrupt-send", "steer"]) {
    assert.equal(
      schema.sessionQueueInputParamsSchema.safeParse({
        command: { ...command, mode },
        body: { text: "继续" },
      }).success,
      false,
    );
    assert.ok(
      schema.sessionQueueInputParamsSchema.safeParse({
        command: { ...command, mode, target },
        body: { text: "继续" },
      }).success,
    );
    assert.equal(
      schema.sessionQueueInputParamsSchema.safeParse({
        command: { ...command, mode, target: { ...target, sessionId: "other" } },
        body: { text: "继续" },
      }).success,
      false,
    );
  }
  assert.equal(schema.queuedInputBodySchema.safeParse({ text: "中".repeat(87382) }).success, false);
  assert.ok(
    schema.queuedInputBodySchema.safeParse({ text: "a".repeat(schema.INPUT_QUEUE_TEXT_BYTES) })
      .success,
  );
  assert.equal(
    schema.queuedInputBodySchema.safeParse({ text: "ok", permissions: "full" }).success,
    false,
  );
  assert.equal(
    schema.sessionInputMoveParamsSchema.safeParse({
      sessionId: "S",
      inputId: uuid(1),
      operationId: uuid(2),
      expectedRevision: 1,
    }).success,
    false,
  );
});

test("S2b uploaded inputs cannot masquerade as legacy transfers; content pages are bounded", () => {
  const open = { target: { kind: "submit", command }, bytes: 20, sha256: "a".repeat(64) };
  assert.ok(schema.sessionQueueUploadOpenParamsSchema.safeParse(open).success);
  assert.equal(
    schema.sessionQueueUploadOpenParamsSchema.safeParse({
      sessionId: "S",
      submissionId: uuid(3),
      bytes: 20,
      sha256: "a".repeat(64),
    }).success,
    false,
  );
  assert.equal(
    schema.sessionQueueTransferParamsSchema.safeParse({ ...command, transferId: uuid(4) }).success,
    false,
  );
  assert.ok(
    schema.sessionQueueTransferParamsSchema.safeParse({ command, transferId: uuid(4) }).success,
  );
  const page = {
    sessionId: "S",
    inputId: uuid(1),
    revision: 1,
    view: "content",
    sha256: "a".repeat(64),
    offset: 0,
  };
  assert.equal(schema.sessionInputGetParamsSchema.parse(page).limit, 16384);
  assert.equal(
    schema.sessionInputGetParamsSchema.safeParse({ ...page, limit: 16385 }).success,
    false,
  );
  assert.equal(
    schema.sessionInputListParamsSchema.safeParse({ sessionId: "S", limit: 21 }).success,
    false,
  );
  assert.equal(
    schema.sessionQueueUploadAppendParamsSchema.safeParse({
      transferId: uuid(4),
      offset: 0,
      dataB64: "A".repeat(21848),
    }).success,
    false,
  );
  assert.ok(
    schema.sessionQueueUploadAppendParamsSchema.safeParse({
      transferId: uuid(4),
      offset: 0,
      dataB64: Buffer.alloc(16384).toString("base64"),
    }).success,
  );
  const response = { ...page, encoding: "base64", totalBytes: 16386, data: "A".repeat(21848) };
  assert.equal(schema.sessionInputGetResponseSchema.safeParse(response).success, false);
});

test("S2b unknown ACK is queryable by its original operation without claiming non-execution", () => {
  const query = { sessionId: "S", operationId: uuid(2), view: "operation" };
  assert.ok(schema.sessionInputGetParamsSchema.safeParse(query).success);
  assert.ok(
    schema.sessionInputGetResponseSchema.safeParse({ ...query, result: { status: "unknown" } })
      .success,
  );
  assert.equal(
    schema.sessionInputGetResponseSchema.safeParse({ ...query, result: { status: "recorded" } })
      .success,
    false,
  );
  const legacy = cache.get(
    new URL("../src/submission-protocol.ts", import.meta.url).href,
  ).namespace;
  assert.equal(
    legacy.sessionSendV6ParamsSchema.safeParse({
      sessionId: "S",
      submissionId: uuid(3),
      text: "x",
      mode: "steer",
    }).success,
    false,
  );
});

test("S2b requeue is explicit and state events never broadcast a content preview", () => {
  const mutation = {
    sessionId: "S",
    inputId: uuid(1),
    operationId: uuid(2),
    expectedRevision: 1,
    expectedQueueVersion: 1,
  };
  assert.ok(
    schema.sessionInputResumeParamsSchema.safeParse({ ...mutation, action: "resume" }).success,
  );
  assert.equal(
    schema.sessionInputResumeParamsSchema.safeParse({ ...mutation, action: "requeue" }).success,
    false,
  );
  assert.ok(
    schema.sessionInputResumeParamsSchema.safeParse({
      ...mutation,
      action: "requeue",
      submissionId: uuid(5),
    }).success,
  );
  const input = {
    sessionId: "S",
    inputId: uuid(1),
    revision: 1,
    delivery: "accepted",
    taskOutcome: "completed",
    physicalState: "unknown",
    adoption: "none",
  };
  const event = {
    subscriptionId: uuid(6),
    sessionId: "S",
    queueVersion: 2,
    reason: "input",
    input,
  };
  assert.ok(schema.sessionInputChangedSchema.safeParse(event).success);
  assert.equal(
    schema.sessionInputChangedSchema.safeParse({
      ...event,
      input: { ...input, preview: "private user content" },
    }).success,
    false,
  );
});
