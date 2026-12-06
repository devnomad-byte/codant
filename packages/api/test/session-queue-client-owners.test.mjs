// S5c1/S5d1/S5d2: actual observers, panel scene/drafts and shared protocol clients.
// Transport, activity and subscriptions are bounded RAM ports. The explicitly selected SQLite
// recovery case uses a new caller-provided fixture root; other cases do not open a database.
import assert from "node:assert/strict";
import { createHash, randomUUID, webcrypto } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { Worker } from "node:worker_threads";

const require = createRequire(import.meta.url);
const ts = require("typescript"),
  zod = require("zod");
assert.equal(ts.version, "5.9.3");
const api = (name) => new URL(`../src/${name}.ts`, import.meta.url).href;
const tui = (name) => new URL(`../../cli/src/tui/${name}.ts`, import.meta.url).href;
const ide = (name) => new URL(`../../vscode/src/${name}.ts`, import.meta.url).href;
const core = new URL("../../core/src/context/file-attachment-schema.ts", import.meta.url).href;
const permission = new URL("../../core/src/ant/permission.ts", import.meta.url).href;
const safeCommand = new URL("../../core/src/ant/safe-command.ts", import.meta.url).href;
const allowed = new Set([
  ...[
    "session-queue-client",
    "session-queue-body-client",
    "session-queue-protocol",
    "framing",
    "image-input-protocol",
    "daily-input-protocol",
    "permission-ceiling-protocol",
    "submission-protocol",
    "session-input-protocol",
    "session-event-protocol",
    "client-outbox-schema",
  ].map(api),
  tui("connection-input-queue"),
  tui("input-queue-observer"),
  ...[
    "panel-queue-controller",
    "panel-scene",
    "panel-queued-drafts",
    "panel-draft-handoff",
    "panel-draft-controller",
    "panel-originals-controller",
    "panel-queue-actions",
  ].map(ide),
  core,
  permission,
  safeCommand,
]);
async function fixture({
  expireSaveImmediately = false,
  expireCloseImmediately = false,
  realOutbox = false,
} = {}) {
  let timersStarted = 0;
  const context = createContext(
    {
      Error,
      TypeError,
      Buffer,
      Uint8Array,
      TextEncoder,
      TextDecoder,
      crypto: webcrypto,
      atob,
      btoa,
      setTimeout: (fn, ms) => {
        timersStarted++;
        const expire =
          (expireSaveImmediately && timersStarted === 1) ||
          (expireCloseImmediately && timersStarted === 2);
        return setTimeout(fn, expire ? 0 : ms);
      },
      clearTimeout,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const cache = new Map();
  function synthetic(name, values) {
    const module = new SyntheticModule(
      Object.keys(values),
      function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
      },
      { context, identifier: name },
    );
    cache.set(name, module);
    return module;
  }
  const deny = () =>
    assert.fail("Legacy send, task inspection and external IO are forbidden in this fixture");
  class LegacyError extends Error {}
  synthetic("zod", zod);
  synthetic("node:crypto", { randomUUID, createHash });
  const outbox = { plan: [], records: [], events: [] };
  class SqliteOutboxError extends Error {
    constructor(kind, message) {
      super(message);
      this.kind = kind;
    }
  }
  class SqliteOutboxRuntimeError extends SqliteOutboxError {
    constructor(reason) {
      super("storage", "RAM runtime gate");
      this.reason = reason;
    }
  }
  const schema = () => cache.get(api("client-outbox-schema")).namespace;
  class SqliteOutbox {
    constructor(root) {
      this.root = root;
    }
    async list() {
      if (outbox.listGate) await outbox.listGate;
      return outbox.records
        .filter(
          (record) =>
            record.root === this.root && ["saved", "attempted", "refused"].includes(record.phase),
        )
        .map((record) => ({
          operationId: record.envelope.operationId,
          sessionId: record.envelope.sessionId,
          instanceId: record.envelope.instanceId,
          inputId: record.envelope.inputId,
          submissionId: record.envelope.submissionId,
          revision: record.envelope.revision,
          mode: record.envelope.mode,
          preview: record.envelope.body.text.slice(0, 200),
          imageCount: record.envelope.body.images?.length ?? 0,
          fileCount: record.envelope.body.files?.length ?? 0,
          recordedPhase: record.phase,
          status: record.phase === "refused" ? "refused" : "unknown",
        }));
    }
    async read(operationId) {
      outbox.readCount = (outbox.readCount ?? 0) + 1;
      if (outbox.readGate) await outbox.readGate;
      const record = outbox.records.find(
        (item) => item.root === this.root && item.envelope.operationId === operationId,
      );
      if (!record) return null;
      return plain({
        status: record.phase === "refused" ? "refused" : "unknown",
        recordedPhase: record.phase,
        envelope: record.envelope,
        ...(record.attempt === undefined ? {} : { attempt: record.attempt }),
        ...(record.refusal === undefined ? {} : { refusal: record.refusal }),
      });
    }
    async confirmExact(operationId, receipt, fingerprint) {
      outbox.events.push("confirm-exact-start");
      if (outbox.confirmGate) await outbox.confirmGate;
      const record = outbox.records.find(
        (item) => item.root === this.root && item.envelope.operationId === operationId,
      );
      if (!record || record.phase !== "attempted" || !record.attempt)
        throw new SqliteOutboxError("conflict", "RAM original attempt missing");
      const current = plain({
        status: "unknown",
        recordedPhase: record.phase,
        envelope: record.envelope,
        attempt: record.attempt,
      });
      if (schema().outboxOriginalFingerprint(current) !== fingerprint)
        throw new SqliteOutboxError("conflict", "RAM original row changed");
      schema().verifyOutboxReceipt(record.envelope, record.attempt, receipt);
      if (outbox.confirmError) throw new SqliteOutboxError("unknown", "RAM confirmation unknown");
      record.phase = "confirmed";
      outbox.events.push("confirm-exact-complete");
    }
    create(envelope) {
      const options = outbox.plan.shift() ?? {};
      if (options.runtime) throw new SqliteOutboxRuntimeError(options.runtime);
      const record = { root: this.root, envelope: plain(envelope), phase: "saving" };
      outbox.records.push(record);
      outbox.events.push("save-start");
      const ready = Promise.resolve(options.ready).then(() => {
        if (options.fail) throw new SqliteOutboxError("storage", "RAM save failed");
        record.phase = "saved";
        outbox.events.push("saved");
      });
      return {
        ready,
        async attempted(target, body) {
          record.attempt = plain(schema().attemptFor(envelope, target, body));
          record.phase = "attempted";
          outbox.events.push("attempted");
        },
        async confirmed(receipt) {
          schema().verifyOutboxReceipt(envelope, record.attempt, receipt);
          options.confirmEntered?.();
          if (options.confirmGate) await options.confirmGate;
          if (options.confirmFail)
            throw new SqliteOutboxError("storage", "RAM confirmation failed");
          record.phase = "confirmed";
          outbox.events.push("confirmed");
        },
        async notSent() {
          record.phase = "refused";
          outbox.events.push("not-sent");
        },
        async refused() {
          record.phase = "refused";
          outbox.events.push("refused");
        },
      };
    }
    async close() {}
  }
  if (realOutbox) {
    const real = await import("../dist/sqlite-outbox.js");
    synthetic("fixture:outbox", {
      SqliteOutbox: real.SqliteOutbox,
      SqliteOutboxError: real.SqliteOutboxError,
      SqliteOutboxRuntimeError: real.SqliteOutboxRuntimeError,
      attemptFor: real.attemptFor,
      checkOutboxOriginal: real.checkOutboxOriginal,
      outboxOriginalFingerprint: real.outboxOriginalFingerprint,
      verifyOutboxReceipt: real.verifyOutboxReceipt,
      outbox,
    });
  } else {
    synthetic("fixture:outbox", {
      SqliteOutbox,
      SqliteOutboxError,
      SqliteOutboxRuntimeError,
      attemptFor: (...args) => schema().attemptFor(...args),
      checkOutboxOriginal: (...args) => schema().checkOutboxOriginal(...args),
      outboxOriginalFingerprint: (...args) => schema().outboxOriginalFingerprint(...args),
      verifyOutboxReceipt: (...args) => schema().verifyOutboxReceipt(...args),
      outbox,
    });
  }
  synthetic("legacy:image", {
    createSessionImageClient: deny,
    SessionImageClientError: LegacyError,
  });
  synthetic("legacy:bridge", { BridgeCallError: LegacyError });
  synthetic("legacy:task", {
    taskInspectResponseSchema: { parse: deny },
    taskCancelResponseSchema: { parse: deny },
  });
  const protocol = new SourceTextModule(
    `export { GIT_CONTEXT_UNAVAILABLE_SUMMARY, sessionEventV13NotificationSchema } from ${JSON.stringify(api("session-event-protocol"))}; export { taskInspectResponseSchema, taskCancelResponseSchema } from "legacy:task";`,
    { context, identifier: "fixture:protocol" },
  );
  cache.set("fixture:protocol", protocol);
  function load(url) {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unapproved owner import: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      { context, identifier: url, importModuleDynamically: deny },
    );
    cache.set(url, module);
    return module;
  }
  const aliases = new Map([
    ["@codant/core/file-attachment", core],
    ["@codant/core/permission-mode", permission],
    ["@codant/api/protocol", "fixture:protocol"],
    ["@codant/api/session-image-client", "legacy:image"],
    ["@codant/api/sqlite-outbox", "fixture:outbox"],
    [ide("bridge-rpc-owner"), "legacy:bridge"],
    ...[
      "session-queue-client",
      "session-queue-body-client",
      "session-queue-protocol",
      "image-input-protocol",
      "daily-input-protocol",
      "session-input-protocol",
    ].map((name) => [`@codant/api/${name}`, api(name)]),
  ]);
  const root = new SourceTextModule(
    `
    export { createTuiInputQueue } from ${JSON.stringify(tui("connection-input-queue"))};
    export { InputQueueObserver } from ${JSON.stringify(tui("input-queue-observer"))};
    export { PanelQueueController } from ${JSON.stringify(ide("panel-queue-controller"))};
    export { PanelDraftController } from ${JSON.stringify(ide("panel-draft-controller"))};
    export { PanelOriginalsController } from ${JSON.stringify(ide("panel-originals-controller"))};
    export { PanelQueueActions } from ${JSON.stringify(ide("panel-queue-actions"))};
    export { PanelScene, newDraft } from ${JSON.stringify(ide("panel-scene"))};
    export { outbox } from "fixture:outbox";
    export { attemptFor, verifyOutboxReceipt } from ${JSON.stringify(api("client-outbox-schema"))};
  `,
    { context, identifier: "fixture:root" },
  );
  await root.link((name, parent) => {
    let url = name.startsWith(".")
      ? new URL(name.replace(/\.js$/u, ".ts"), parent.identifier).href
      : name;
    url = aliases.get(url) ?? url;
    return cache.get(url) ?? load(url);
  });
  await root.evaluate({ timeout: 1000 });
  assert.equal(context.process, undefined);
  assert.equal(typeof context.setTimeout, "function");
  return root.namespace;
}

const plain = (value) => JSON.parse(JSON.stringify(value));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

// A finite protocol endpoint, not a socket or a claim that daemon persistence was exercised here.
function transport(ns) {
  const calls = [],
    subscriptions = new Map(),
    listeners = new Set(),
    uploads = new Map(),
    receipts = new Map();
  const state = {
    current: true,
    version: 0,
    phase: "running",
    before: undefined,
    after: undefined,
  };
  let count = 900,
    pair;
  const notify = (sessionId) => {
    const subscriptionId = subscriptions.get(sessionId);
    assert.ok(subscriptionId);
    const value = { subscriptionId, sessionId, queueVersion: state.version, reason: "activity" };
    pair.receive(value);
    for (const listener of [...listeners]) listener(value);
  };
  pair = ns.createTuiInputQueue(
    {
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => state.current,
      async call(method, raw, timeout) {
        assert.equal(timeout, 30_000);
        assert.ok(calls.length < 80);
        const params = plain(raw);
        assert.ok(Buffer.byteLength(JSON.stringify(params)) < 64 * 1024);
        calls.push({ method, params });
        await state.before?.(method, params);
        let result;
        if (method === "session/inputObserve") {
          const id = subscriptions.get(params.sessionId) ?? uuid(++count);
          subscriptions.set(params.sessionId, id);
          result = { subscriptionId: id, queueVersion: state.version, data: [] };
        } else if (method === "session/inputUnobserve") {
          assert.equal(subscriptions.get(params.sessionId), params.subscriptionId);
          subscriptions.delete(params.sessionId);
          result = { ok: true };
        } else if (method === "session/inputList") {
          result = { queueVersion: state.version, data: [] };
        } else if (method === "session/activity") {
          result = {
            sessionId: params.sessionId,
            queueVersion: state.version,
            guidanceOpen: false,
            activity: {
              sessionId: params.sessionId,
              kind: "message",
              origin: "session",
              phase: state.phase,
            },
          };
        } else if (method === "session/claimInputControl") result = params;
        else if (method === "session/inputUpload/open") {
          const id = params.target.command.operationId;
          assert.equal(uploads.has(id), false);
          uploads.set(id, { ...params, chunks: [], offset: 0 });
          result = { transferId: id, offset: 0 };
        } else if (method === "session/inputUpload/append") {
          const item = uploads.get(params.transferId),
            bytes = Buffer.from(params.dataB64, "base64");
          assert.ok(item);
          assert.equal(item.offset, params.offset);
          assert.ok(bytes.length <= 16 * 1024);
          item.chunks.push(bytes);
          item.offset += bytes.length;
          result = { transferId: params.transferId, offset: item.offset };
        } else if (method === "session/input") {
          const item = uploads.get(params.transferId),
            command = params.command;
          assert.ok(item);
          assert.equal(command.expectedQueueVersion, state.version);
          assert.deepEqual(command, item.target.command);
          const bytes = Buffer.concat(item.chunks),
            body = JSON.parse(bytes.toString("utf8"));
          assert.equal(bytes.length, item.bytes);
          assert.equal(hash(bytes), item.sha256);
          state.version++;
          result = {
            operationId: command.operationId,
            queueVersion: state.version,
            input: {
              sessionId: command.sessionId,
              inputId: command.inputId,
              revision: 1,
              submissionId: command.submissionId,
              mode: command.mode,
              source: "ide",
              delivery: "queued",
              taskOutcome: "none",
              physicalState: "none",
              adoption: "none",
              permissionCeiling: body.permissionCeiling ?? "confirm",
              contentSha256: item.sha256,
              contentBytes: item.bytes,
              textBytes: Buffer.byteLength(body.text),
              imageCount: body.images?.length ?? 0,
              fileCount: body.files?.length ?? 0,
              preview: body.text.slice(0, 200),
              createdAt: 1000,
              updatedAt: 1000,
            },
          };
          receipts.set(command.operationId, result);
        } else if (method === "session/inputGet" && params.view === "operation") {
          const receipt = receipts.get(params.operationId);
          result = {
            view: "operation",
            sessionId: params.sessionId,
            operationId: params.operationId,
            result: receipt ? { status: "recorded", receipt } : { status: "unknown" },
          };
        } else if (method === "session/inputGet" && params.view === "content") {
          const receipt = [...receipts.values()].find(
            (value) => value.input.inputId === params.inputId,
          );
          assert.ok(receipt);
          const item = uploads.get(receipt.operationId),
            bytes = Buffer.concat(item.chunks);
          assert.equal(params.sha256, hash(bytes));
          assert.equal(params.offset, 0);
          assert.ok(bytes.length < 16 * 1024);
          result = {
            view: "content",
            sessionId: params.sessionId,
            inputId: params.inputId,
            revision: 1,
            sha256: params.sha256,
            encoding: "base64",
            offset: 0,
            totalBytes: bytes.length,
            data: bytes.toString("base64"),
          };
        } else assert.fail(`Unapproved RAM request: ${method}`);
        await state.after?.(method, params, result);
        return plain(result);
      },
    },
    (event) => state.changed?.(event),
    (error) => assert.fail(error),
  );
  return { pair, calls, state, subscriptions, listeners, uploads, receipts, notify };
}

test("S5c1 selected TUI observer closes its original subscription before replacement and coalesces early changes", async () => {
  const ns = await fixture(),
    wire = transport(ns),
    values = [];
  let selected = "A",
    observer;
  wire.state.changed = (event) => observer?.changed(event);
  wire.state.after = (method, params) => {
    if (method === "session/inputObserve") wire.notify(params.sessionId);
  };
  observer = new ns.InputQueueObserver(
    wire.pair,
    "A",
    () => selected === "A",
    (value) => values.push(plain(value)),
    Promise.resolve(),
  );
  await observer.start();
  assert.equal(values.at(-1).phase, "ready");
  assert.ok(
    wire.calls.some(({ method }) => method === "session/inputList"),
    "A pre-registration change requires authoritative refresh",
  );
  assert.equal(
    wire.calls.some(({ method }) => method === "session/claimInputControl"),
    false,
  );
  await observer.claim("confirm");
  assert.equal(values.at(-1).control.permissionCeiling, "confirm");
  const reading = gate(),
    entered = gate();
  wire.state.before = async (method) => {
    if (method === "session/inputList") {
      entered.resolve();
      await reading.promise;
    }
  };
  const refresh = observer.refresh();
  await entered.promise;
  wire.notify("A");
  wire.notify("A");
  wire.state.before = undefined;
  reading.resolve();
  await refresh;
  assert.equal(values.at(-1).phase, "ready");
  const retiring = gate(),
    unobserveStarted = gate();
  wire.state.before = async (method) => {
    if (method === "session/inputUnobserve") {
      unobserveStarted.resolve();
      await retiring.promise;
    }
  };
  selected = "B";
  const old = observer,
    closed = old.close();
  assert.equal(old.close(), closed);
  await unobserveStarted.promise;
  const count = values.length;
  observer = new ns.InputQueueObserver(
    wire.pair,
    "B",
    () => selected === "B",
    (value) => values.push(plain(value)),
    closed,
  );
  const replacement = observer.start();
  await flush();
  assert.equal(
    wire.calls.some(
      ({ method, params }) => method === "session/inputObserve" && params.sessionId === "B",
    ),
    false,
  );
  assert.equal(values.length, count);
  retiring.resolve();
  await closed;
  await replacement;
  assert.equal(values.at(-1).sessionId, "B");
  assert.equal(
    values.at(-1).control,
    undefined,
    "New selected owner does not inherit the old claim",
  );
  wire.state.before = undefined;
  await observer.close();
  assert.equal(wire.subscriptions.size, 0);
  assert.equal(wire.calls.filter(({ method }) => method === "session/claimInputControl").length, 1);
});

test("S5d1/S5d2 IDE owner keeps new drafts independent, confirms original operations monotonically and transfers only unsent bodies", async () => {
  const ns = await fixture(),
    wire = transport(ns),
    snapshots = [],
    waiters = [];
  const scene = new ns.PanelScene((value) => {
    snapshots.push(value);
    for (const waiter of [...waiters])
      if (waiter.test(value)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(value);
      }
  });
  const until = (predicate) =>
    predicate(scene.snapshot)
      ? Promise.resolve(scene.snapshot)
      : new Promise((resolve) => waiters.push({ test: predicate, resolve }));
  const bridge = {
    dataDirectory: "RAM/original-root",
    connected: true,
    generation: 1,
    inputQueue: wire.pair,
    negotiated: {
      instanceId: "ram-ide",
      supportsInputQueue: true,
      supportsSubmission: true,
      capabilities: [],
    },
    observe(method, listener) {
      assert.equal(method, "session/inputChanged");
      wire.listeners.add(listener);
      return () => wire.listeners.delete(listener);
    },
  };
  scene.workspace("RAM/workspace", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", true, "confirm");
  const queue = new ns.PanelQueueController(scene);
  wire.state.after = (method, params) => {
    if (method === "session/inputObserve") wire.notify(params.sessionId);
  };
  await queue.open();
  assert.equal(scene.snapshot.inputQueue.phase, "available");
  assert.equal(scene.snapshot.inputQueue.value.controlled, false);
  await queue.claim("confirm");
  const stale = gate(),
    readStarted = gate();
  wire.state.before = async (method) => {
    if (method === "session/inputList") {
      readStarted.resolve();
      await stale.promise;
    }
  };
  const reading = queue.refresh();
  await readStarted.promise;
  scene.selected("B", false, "confirm");
  wire.state.before = undefined;
  await queue.open();
  const newPage = scene.snapshot.inputQueue;
  stale.resolve();
  await reading;
  assert.equal(
    scene.snapshot.inputQueue,
    newPage,
    "Old selection cannot publish into the replacement scene",
  );
  assert.equal(scene.snapshot.inputQueue.value.controlled, false);
  assert.equal(wire.subscriptions.has("A"), false);
  wire.state.after = undefined;
  const drafts = new ns.PanelDraftController(scene);
  drafts.selected();
  let draft = scene.snapshot.draft;
  drafts.replace(draft.submissionId, draft.revision, "first original draft");
  draft = scene.snapshot.draft;
  drafts.files(draft.submissionId, draft.revision, "original.txt");
  draft = scene.snapshot.draft;
  // Transport syntax only: the real image decoder/owner is intentionally outside this pure closure.
  drafts.images({
    command: "image.paste",
    submissionId: draft.submissionId,
    revision: draft.revision,
    image: { mime: "image/png", dataB64: "iVBORw==" },
  });
  draft = scene.snapshot.draft;
  const first = draft.submissionId,
    commitReturned = gate(),
    loseAck = gate();
  const lost = new Error("RAM original response lost after commit");
  wire.state.after = async (method, params) => {
    if (method === "session/input" && params.command.submissionId === first) {
      commitReturned.resolve();
      await loseAck.promise;
      throw lost;
    }
  };
  drafts.submit(first, draft.revision, "message", { mode: "steer" });
  assert.equal(
    scene.snapshot.messages.length,
    0,
    "A rejected local submission is not echoed as sent",
  );
  assert.equal(scene.snapshot.draft.text, "first original draft");
  drafts.submit(first, draft.revision, "message");
  await flush();
  assert.deepEqual(plain(scene.snapshot.messages), [
    {
      key: "queued-user:" + first,
      role: "user",
      text: "first original draft",
      at: null,
      origin: null,
      streaming: false,
    },
  ]);
  assert.throws(
    () => drafts.queued.submit(first, { text: "first original draft" }),
    /已有独立提交/,
  );
  assert.equal(
    scene.snapshot.messages.length,
    1,
    "A duplicate original UUID creates no second echo",
  );
  assert.notEqual(scene.snapshot.draft.submissionId, first);
  assert.equal(scene.snapshot.draft.files.length, 0);
  assert.equal(scene.snapshot.draft.images.length, 0);
  draft = scene.snapshot.draft;
  drafts.replace(draft.submissionId, draft.revision, "second independent draft");
  draft = scene.snapshot.draft;
  const second = draft.submissionId;
  drafts.submit(second, draft.revision, "message");
  await flush();
  assert.deepEqual(plain(scene.snapshot.messages.map(({ key, text }) => ({ key, text }))), [
    { key: "queued-user:" + first, text: "first original draft" },
    { key: "queued-user:" + second, text: "second independent draft" },
  ]);
  const untouched = scene.snapshot.draft;
  await commitReturned.promise;
  assert.equal(wire.calls.filter(({ method }) => method === "session/inputUpload/open").length, 1);
  await drafts.status(first);
  assert.equal(
    scene.snapshot.queuedSubmissions.find((value) => value.submissionId === first).phase,
    "stored",
  );
  loseAck.resolve();
  await until(
    (value) =>
      value.queuedSubmissions.find((item) => item.submissionId === second)?.phase === "stored",
  );
  assert.equal(
    scene.snapshot.queuedSubmissions.find((value) => value.submissionId === first).phase,
    "stored",
    "A late send failure cannot undo confirmed original operation facts",
  );
  assert.equal(scene.snapshot.draft, untouched);
  const commands = wire.calls
    .filter(({ method }) => method === "session/input")
    .map(({ params }) => params.command);
  assert.deepEqual(
    commands.map((command) => command.expectedQueueVersion),
    [0, 1],
  );
  assert.equal(
    commands.length,
    2,
    "The body lane ends at commit, not Task completion, and does not replay",
  );
  await drafts.copyQueued(first);
  assert.equal(scene.snapshot.draft.text, "first original draft");
  assert.deepEqual(plain(scene.snapshot.draft.files), [{ path: "original.txt" }]);
  assert.equal(scene.snapshot.draft.images[0].preview, "data:image/png;base64,iVBORw==");
  assert.notEqual(scene.snapshot.draft.submissionId, first);
  await assert.rejects(drafts.copyQueued(second), /已有新稿/);
  scene.patch({ draft: ns.newDraft() });
  draft = scene.snapshot.draft;
  drafts.replace(draft.submissionId, draft.revision, "keep full unsent draft");
  draft = scene.snapshot.draft;
  drafts.files(draft.submissionId, draft.revision, "keep.txt");
  draft = scene.snapshot.draft;
  drafts.images({
    command: "image.paste",
    submissionId: draft.submissionId,
    revision: draft.revision,
    image: { mime: "image/png", dataB64: "iVBORw==" },
  });
  draft = scene.snapshot.draft;
  const unsent = draft.submissionId;
  wire.state.before = (method) => {
    if (method === "session/claimInputControl") throw new Error("RAM claim denied before upload");
  };
  drafts.submit(unsent, draft.revision, "message");
  await until(
    (value) =>
      value.queuedSubmissions.find((item) => item.submissionId === unsent)?.phase === "not_sent",
  );
  wire.state.before = undefined;
  await drafts.copyQueued(unsent);
  assert.equal(scene.snapshot.draft.text, "keep full unsent draft");
  assert.deepEqual(plain(scene.snapshot.draft.files), [{ path: "keep.txt" }]);
  assert.equal(scene.snapshot.draft.images[0].preview, "data:image/png;base64,iVBORw==");
  assert.equal(
    scene.snapshot.queuedSubmissions.find((value) => value.submissionId === unsent).phase,
    "transferred",
  );
  assert.equal(
    scene.snapshot.messages.filter((value) => value.key === "queued-user:" + unsent).length,
    1,
  );
  await assert.rejects(drafts.queued.copy(unsent), /尚不可读取/);
  assert.equal(wire.calls.filter(({ method }) => method === "session/input").length, 2);
  scene.selected("C", false, "confirm");
  drafts.selected();
  assert.equal(scene.snapshot.messages.length, 0, "A different session must not display B's input");
  assert.equal(scene.snapshot.queuedSubmissions.length, 0);
  draft = scene.snapshot.draft;
  drafts.replace(draft.submissionId, draft.revision, "init instructions");
  draft = scene.snapshot.draft;
  const initialization = draft.submissionId;
  drafts.submit(initialization, draft.revision, "init");
  await flush();
  assert.equal(scene.snapshot.messages[0]?.text, "/init\ninit instructions");
  await until(
    (value) =>
      value.queuedSubmissions.find((item) => item.submissionId === initialization)?.phase ===
      "stored",
  );
  await queue.close();
  assert.equal(wire.subscriptions.size + wire.listeners.size, 0);
  assert.equal(waiters.length, 0);
  drafts.stop(); // Pure local flags/retained draft only; no transport or product cleanup.
  assert.ok(snapshots.length < 100);
});

test("IDE queued input keeps a late result out of the newly selected session", async () => {
  const ns = await fixture(),
    wire = transport(ns),
    inputRecorded = gate(),
    allowReceipt = gate(),
    latePublished = gate();
  let switched = false;
  const scene = new ns.PanelScene((snapshot) => {
    if (switched && snapshot.sessionId === "C") latePublished.resolve();
  });
  const bridge = {
    dataDirectory: "RAM/original-root",
    connected: true,
    generation: 1,
    inputQueue: wire.pair,
    negotiated: {
      instanceId: "ram-ide",
      supportsInputQueue: true,
      supportsSubmission: true,
      capabilities: [],
    },
  };
  scene.workspace("RAM/workspace", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("B", false, "confirm");
  const drafts = new ns.PanelDraftController(scene);
  drafts.selected();
  let draft = scene.snapshot.draft;
  drafts.replace(draft.submissionId, draft.revision, "original B input");
  draft = scene.snapshot.draft;
  wire.state.after = async (method) => {
    if (method === "session/input") {
      inputRecorded.resolve();
      await allowReceipt.promise;
    }
  };
  drafts.submit(draft.submissionId, draft.revision, "message");
  await inputRecorded.promise;
  assert.equal(scene.snapshot.messages[0]?.text, "original B input");
  scene.selected("C", false, "confirm");
  drafts.selected();
  switched = true;
  allowReceipt.resolve();
  await latePublished.promise;
  assert.equal(scene.snapshot.messages.length, 0);
  assert.equal(scene.snapshot.queuedSubmissions.length, 0);
  assert.equal(wire.calls.filter(({ method }) => method === "session/input").length, 1);
  drafts.stop();
});

// Real IDE owners and receipt verifier; only the outbox worker and transport are bounded RAM ports.
function ideOutboxScene(ns) {
  const wire = transport(ns),
    waiters = [];
  const scene = new ns.PanelScene((value) => {
    for (const waiter of [...waiters])
      if (waiter.test(value)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(value);
      }
  });
  const bridge = {
    dataDirectory: "RAM/original-root",
    connected: true,
    generation: 1,
    inputQueue: wire.pair,
    negotiated: {
      instanceId: "original-instance",
      supportsInputQueue: true,
      supportsSubmission: true,
      capabilities: [],
    },
  };
  scene.workspace("RAM/workspace", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", false, "confirm");
  const drafts = new ns.PanelDraftController(scene);
  drafts.selected();
  const until = (predicate) =>
    predicate(scene.snapshot)
      ? Promise.resolve(scene.snapshot)
      : new Promise((resolve) => waiters.push({ test: predicate, resolve }));
  const compose = () => {
    let draft = scene.snapshot.draft;
    drafts.replace(draft.submissionId, draft.revision, "完整待保存正文");
    draft = scene.snapshot.draft;
    drafts.files(draft.submissionId, draft.revision, "original.txt");
    draft = scene.snapshot.draft;
    drafts.images({
      command: "image.paste",
      submissionId: draft.submissionId,
      revision: draft.revision,
      image: { mime: "image/png", dataB64: "iVBORw==" },
    });
    return scene.snapshot.draft;
  };
  return { wire, scene, bridge, drafts, until, compose };
}

function recoveredOriginal(ns, sessionId = "A") {
  const envelope = {
    version: 1,
    sessionId,
    instanceId: "previous-instance",
    inputId: uuid(9301),
    operationId: uuid(9302),
    submissionId: uuid(9303),
    revision: 1,
    body: {
      text: "恢复文本，包含旧路径",
      images: [{ mime: "image/png", dataB64: "iVBORw==" }],
      files: [{ path: "old-a.txt" }, { path: "old-b.txt" }],
      permissionCeiling: "confirm",
    },
    mode: "queue",
    createdAt: 1000,
  };
  const command = {
    sessionId,
    inputId: envelope.inputId,
    operationId: envelope.operationId,
    submissionId: envelope.submissionId,
    revision: 1,
    expectedQueueVersion: 0,
    mode: "queue",
  };
  return {
    root: "RAM/original-root",
    phase: "attempted",
    envelope,
    attempt: plain(
      ns.attemptFor(
        envelope,
        { kind: "submit", command },
        { ...envelope.body, permissionCeiling: "plan" },
      ),
    ),
  };
}

function recoveredReceipt(record) {
  const { envelope, attempt } = record;
  return {
    operationId: envelope.operationId,
    queueVersion: 1,
    input: {
      sessionId: envelope.sessionId,
      inputId: envelope.inputId,
      revision: envelope.revision,
      submissionId: envelope.submissionId,
      mode: envelope.mode,
      source: "ide",
      delivery: "queued",
      taskOutcome: "none",
      physicalState: "none",
      adoption: "none",
      permissionCeiling: attempt.permissionCeiling,
      contentSha256: attempt.contentSha256,
      contentBytes: attempt.contentBytes,
      textBytes: Buffer.byteLength(envelope.body.text),
      imageCount: envelope.body.images?.length ?? 0,
      fileCount: envelope.body.files?.length ?? 0,
      preview: envelope.body.text.slice(0, 200),
      createdAt: 1000,
      updatedAt: 1000,
    },
  };
}

test("DDD33 IDE original check requires a matching recorded receipt and never resends", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns);
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    await originals.check(record.envelope.operationId);
    assert.equal(record.phase, "attempted");
    assert.match(x.scene.snapshot.notice, /未取得匹配/);
    const receipt = recoveredReceipt(record);
    x.wire.receipts.set(record.envelope.operationId, {
      ...receipt,
      input: { ...receipt.input, permissionCeiling: "full" },
    });
    await originals.check(record.envelope.operationId);
    assert.equal(record.phase, "attempted");
    assert.equal(ns.outbox.events.includes("confirm-exact-start"), false);
    x.wire.receipts.set(record.envelope.operationId, receipt);
    await originals.check(record.envelope.operationId);
    assert.equal(record.phase, "confirmed");
    assert.equal(x.scene.snapshot.localOriginals.value.length, 0);
    assert.match(x.scene.snapshot.notice, /后台已记录原操作/);
    assert.match(x.scene.snapshot.notice, /任务是否完成/);
    assert.deepEqual(
      x.wire.calls.map((call) => call.method),
      ["session/inputGet", "session/inputGet", "session/inputGet"],
    );
    assert.equal(ns.outbox.events.filter((event) => event === "confirm-exact-start").length, 1);
  } finally {
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE original check uses the previewed session without switching the current scene", async () => {
  for (const selected of [null, "B"]) {
    const ns = await fixture(),
      x = ideOutboxScene(ns),
      record = recoveredOriginal(ns, "A");
    if (selected === null) x.scene.workspace("RAM/other-workspace", "other");
    else x.scene.selected(selected, false, "confirm");
    ns.outbox.records.push(record);
    x.wire.receipts.set(record.envelope.operationId, recoveredReceipt(record));
    const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
    try {
      await originals.list();
      await originals.show(record.envelope.operationId);
      await originals.check(record.envelope.operationId);
      assert.equal(record.phase, "confirmed");
      assert.equal(x.scene.snapshot.sessionId, selected);
      assert.deepEqual(
        x.wire.calls.map(({ method, params }) => [method, params.sessionId]),
        [["session/inputGet", "A"]],
      );
    } finally {
      originals.stop();
      await x.drafts.stop();
    }
  }
});

test("DDD33 IDE original check keeps the draft if the original session is unavailable", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns, "A");
  x.scene.selected("B", false, "confirm");
  ns.outbox.records.push(record);
  x.wire.state.before = async (method) => {
    if (method === "session/inputGet") throw new Error("original session unavailable");
  };
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    await originals.check(record.envelope.operationId);
    assert.equal(record.phase, "attempted");
    assert.equal(ns.outbox.events.includes("confirm-exact-start"), false);
    assert.equal(x.scene.snapshot.sessionId, "B");
    assert.match(x.scene.snapshot.notice, /未取得匹配/);
  } finally {
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE original check fences scene, trust, preview and pending cleanup", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns);
  let trusted = true;
  ns.outbox.records.push(record);
  x.wire.receipts.set(record.envelope.operationId, recoveredReceipt(record));
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => trusted);
  const heldQuery = gate(),
    heldConfirm = gate();
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    record.envelope.workspaceRoot = "RAM/changed-after-preview";
    await originals.check(record.envelope.operationId);
    assert.equal(x.wire.calls.length, 0);
    assert.equal(record.phase, "attempted");
    await originals.show(record.envelope.operationId);
    x.wire.state.before = async (method) => {
      if (method === "session/inputGet") await heldQuery.promise;
    };
    const interrupted = originals.check(record.envelope.operationId);
    await flush();
    trusted = false;
    heldQuery.resolve();
    await interrupted;
    assert.equal(ns.outbox.events.includes("confirm-exact-start"), false);
    trusted = true;
    x.wire.state.before = undefined;
    await originals.show(record.envelope.operationId);
    ns.outbox.confirmGate = heldConfirm.promise;
    const pending = originals.check(record.envelope.operationId);
    await flush();
    assert.equal(ns.outbox.events.filter((event) => event === "confirm-exact-start").length, 1);
    const draft = x.scene.snapshot.draft;
    assert.equal(
      await originals.copy(record.envelope.operationId, draft.submissionId, draft.revision),
      false,
    );
    await originals.check(record.envelope.operationId);
    assert.equal(ns.outbox.events.filter((event) => event === "confirm-exact-start").length, 1);
    x.scene.selected("B", false, "confirm");
    const notice = x.scene.snapshot.notice;
    heldConfirm.resolve();
    await pending;
    assert.equal(record.phase, "confirmed");
    assert.equal(x.scene.snapshot.sessionId, "B");
    assert.equal(x.scene.snapshot.notice, notice);
  } finally {
    heldQuery.resolve();
    heldConfirm.resolve();
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE original check does not take over a stored job still settling", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    hold = gate(),
    entered = gate();
  ns.outbox.plan.push({ confirmGate: hold.promise, confirmEntered: entered.resolve });
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  try {
    const draft = x.compose();
    x.drafts.submit(draft.submissionId, draft.revision, "message");
    await entered.promise;
    const record = ns.outbox.records[0];
    await originals.list();
    await originals.show(record.envelope.operationId);
    const calls = x.wire.calls.length;
    await originals.check(record.envelope.operationId);
    assert.equal(x.wire.calls.length, calls);
    assert.equal(ns.outbox.events.includes("confirm-exact-start"), false);
    assert.match(x.scene.snapshot.notice, /本窗口仍持有原操作/);
    hold.resolve();
    await flush();
  } finally {
    hold.resolve();
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE original check timeout retains the original pending cleanup", async () => {
  const ns = await fixture({ expireSaveImmediately: true }),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns),
    hold = gate();
  ns.outbox.records.push(record);
  x.wire.receipts.set(record.envelope.operationId, recoveredReceipt(record));
  ns.outbox.confirmGate = hold.promise;
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    await originals.check(record.envelope.operationId);
    assert.match(x.scene.snapshot.notice, /仍在等待/);
    assert.equal(ns.outbox.events.filter((event) => event === "confirm-exact-start").length, 1);
    await originals.check(record.envelope.operationId);
    assert.equal(ns.outbox.events.filter((event) => event === "confirm-exact-start").length, 1);
    hold.resolve();
    await flush();
    assert.equal(record.phase, "confirmed");
    assert.match(x.scene.snapshot.notice, /本地临时副本已清理/);
  } finally {
    hold.resolve();
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE original check old worker rejects exact cleanup before touching the row", async (t) => {
  const root = process.env.CODANT_DDD33_FIXTURE_ROOT;
  const oldPath = process.env.CODANT_DDD33_OLD_WORKER;
  if (root === undefined || oldPath === undefined)
    return t.skip("Set the new fixture root and original worker path");
  assert.ok(isAbsolute(root) && !existsSync(root) && isAbsolute(oldPath));
  const ns = await fixture({ realOutbox: true });
  const real = await import("../dist/sqlite-outbox.js");
  const record = recoveredOriginal(ns),
    receipt = recoveredReceipt(record);
  const writer = new real.SqliteOutbox(root);
  try {
    const saved = writer.create(record.envelope);
    await saved.ready;
    await saved.attempted(record.attempt.target, {
      ...record.envelope.body,
      permissionCeiling: record.attempt.permissionCeiling,
    });
  } finally {
    await writer.close();
  }
  const originalSource = readFileSync(oldPath, "utf8");
  assert.equal(originalSource.includes('"confirm-exact"'), false);
  const workerSource = originalSource
    .replace(
      '"./sqlite-outbox-contract.js"',
      JSON.stringify(new URL("../dist/sqlite-outbox-contract.js", import.meta.url).href),
    )
    .replace(
      '"./sqlite-outbox-store.js"',
      JSON.stringify(new URL("../dist/sqlite-outbox-store.js", import.meta.url).href),
    );
  assert.notEqual(workerSource, originalSource);
  const worker = new Worker(
    new URL(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`),
    {
      workerData: { root },
      env: {},
      execArgv: [],
    },
  );
  const outcome = new Promise((resolve) => {
    let message;
    worker.once("error", (error) => {
      message = error.message;
    });
    worker.once("exit", (code) => resolve({ code, message }));
  });
  worker.postMessage({
    id: 1,
    command: {
      kind: "confirm-exact",
      operationId: record.envelope.operationId,
      receipt,
      fingerprint: "0".repeat(64),
    },
  });
  const result = await outcome;
  assert.notEqual(result.code, 0);
  assert.match(result.message, /Invalid outbox worker request/);
  const reopened = new real.SqliteOutbox(root);
  try {
    const retained = await reopened.read(record.envelope.operationId);
    assert.deepEqual(plain(retained.envelope), record.envelope);
    assert.deepEqual(plain(retained.attempt), record.attempt);
  } finally {
    await reopened.close();
  }
});

test("DDD33 IDE original check confirms an exact row in a real isolated SQLite worker", async (t) => {
  const root = process.env.CODANT_DDD33_FIXTURE_ROOT;
  if (root === undefined)
    return t.skip("Set CODANT_DDD33_FIXTURE_ROOT to a new absolute fixture directory");
  assert.ok(isAbsolute(root) && !existsSync(root));
  const ns = await fixture({ realOutbox: true });
  const real = await import("../dist/sqlite-outbox.js");
  const record = recoveredOriginal(ns),
    receipt = recoveredReceipt(record);
  const writer = new real.SqliteOutbox(root);
  try {
    const saved = writer.create(record.envelope);
    await saved.ready;
    await saved.attempted(record.attempt.target, {
      ...record.envelope.body,
      permissionCeiling: record.attempt.permissionCeiling,
    });
    const original = await writer.read(record.envelope.operationId);
    await assert.rejects(writer.confirmExact(record.envelope.operationId, receipt, "0".repeat(64)));
    assert.deepEqual(plain(await writer.read(record.envelope.operationId)), plain(original));
  } finally {
    await writer.close();
  }
  const x = ideOutboxScene(ns);
  x.bridge.dataDirectory = root;
  x.wire.receipts.set(record.envelope.operationId, receipt);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    await originals.check(record.envelope.operationId);
    assert.equal(await x.drafts.queued.readOriginal(root, record.envelope.operationId), null);
    assert.match(x.scene.snapshot.notice, /后台已记录原操作/);
    assert.deepEqual(
      x.wire.calls.map((call) => call.method),
      ["session/inputGet"],
    );
  } finally {
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE copies an unknown original into a different session without sending", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns, "old-empty-session");
  record.envelope.workspaceRoot = "RAM/old-workspace";
  record.envelope.body.text = "旧路径 @old-a.txt 保持原文";
  record.attempt = plain(
    ns.attemptFor(record.envelope, record.attempt.target, {
      ...record.envelope.body,
      permissionCeiling: "plan",
    }),
  );
  const original = plain(record);
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    const empty = x.scene.snapshot.draft;
    assert.equal(
      await originals.copy(record.envelope.operationId, empty.submissionId, empty.revision),
      true,
    );
    const draft = x.scene.snapshot.draft;
    assert.notEqual(draft.submissionId, empty.submissionId);
    assert.notEqual(draft.submissionId, record.envelope.submissionId);
    assert.equal(draft.text, original.envelope.body.text);
    assert.equal(draft.permissionCeiling, "plan");
    assert.deepEqual(plain(draft.files), original.envelope.body.files);
    assert.deepEqual(plain(draft.unconfirmedFileIndexes), [0, 1]);
    assert.equal(draft.images[0].preview, "data:image/png;base64,iVBORw==");
    assert.equal(draft.recoveredFrom.mayHaveRun, true);
    assert.deepEqual(plain(record), original);
    assert.equal(x.wire.calls.length, 0);
    x.drafts.submit(draft.submissionId, draft.revision, "message");
    assert.match(x.scene.snapshot.draft.error, /未确认文件/);
    assert.equal(x.wire.calls.length, 0);
  } finally {
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE refuses a late original copy when workspace trust changes", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns),
    reading = gate();
  let trusted = true;
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => trusted);
  try {
    await originals.list();
    await originals.show(record.envelope.operationId);
    ns.outbox.readGate = reading.promise;
    const empty = x.scene.snapshot.draft;
    const pending = originals.copy(record.envelope.operationId, empty.submissionId, empty.revision);
    await flush();
    trusted = false;
    reading.resolve();
    assert.equal(await pending, false);
    assert.equal(x.scene.snapshot.draft, empty);
    assert.equal(x.wire.calls.length, 0);
  } finally {
    reading.resolve();
    originals.stop();
    await x.drafts.stop();
  }
});

test("DDD33 IDE originals recover without sending and require session-bound file selection", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns);
  x.scene.selected("A", false, "full");
  const record = recoveredOriginal(ns),
    original = plain(record);
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  await originals.list();
  assert.equal(x.scene.snapshot.localOriginals.value[0].operationId, record.envelope.operationId);
  await originals.show(record.envelope.operationId);
  assert.equal(x.scene.snapshot.localOriginal.value.status, "unknown");
  const empty = x.scene.snapshot.draft;
  await originals.copy(record.envelope.operationId, empty.submissionId, empty.revision);
  let draft = x.scene.snapshot.draft;
  assert.equal(draft.text, original.envelope.body.text);
  assert.equal(draft.permissionCeiling, "plan");
  assert.equal(draft.recoveredFrom.mayHaveRun, true);
  assert.deepEqual(plain(draft.unconfirmedFileIndexes), [0, 1]);
  assert.deepEqual(plain(draft.files), original.envelope.body.files);
  assert.equal(draft.images[0].preview, "data:image/png;base64,iVBORw==");
  assert.deepEqual(plain(record), original);
  assert.equal(x.wire.calls.length, 0, "Copy alone must not send anything");

  x.drafts.submit(draft.submissionId, draft.revision, "message");
  assert.match(x.scene.snapshot.draft.error, /未确认文件/);
  assert.equal(x.wire.calls.length, 0);
  draft = x.scene.snapshot.draft;
  x.drafts.files(draft.submissionId, draft.revision, 0);
  draft = x.scene.snapshot.draft;
  assert.deepEqual(plain(draft.unconfirmedFileIndexes), [0]);
  x.drafts.files(draft.submissionId, draft.revision, 0);
  draft = x.scene.snapshot.draft;
  x.drafts.files(draft.submissionId, draft.revision, "verified.txt");
  draft = x.scene.snapshot.draft;
  assert.deepEqual(plain(draft.unconfirmedFileIndexes), []);
  x.drafts.remember();
  x.scene.selected("B", false, "full");
  x.drafts.selected();
  x.scene.selected("A", false, "full");
  x.drafts.selected();
  draft = x.scene.snapshot.draft;
  x.drafts.submit(draft.submissionId, draft.revision, "message");
  assert.deepEqual(plain(x.scene.snapshot.draft.unconfirmedFileIndexes), [0]);
  assert.equal(
    x.wire.calls.length,
    0,
    "A changed session scene cannot reuse the prior file selection",
  );
  draft = x.scene.snapshot.draft;
  x.drafts.files(draft.submissionId, draft.revision, 0);
  draft = x.scene.snapshot.draft;
  x.drafts.files(draft.submissionId, draft.revision, "verified.txt");
  draft = x.scene.snapshot.draft;
  x.drafts.submit(draft.submissionId, draft.revision, "message");
  await x.until((snapshot) =>
    snapshot.queuedSubmissions.some(
      (item) => item.submissionId === draft.submissionId && item.phase === "stored",
    ),
  );
  assert.equal(ns.outbox.records.at(-1).envelope.body.permissionCeiling, "plan");
  assert.deepEqual(plain(ns.outbox.records.at(-1).envelope.body.files), [{ path: "verified.txt" }]);
  assert.deepEqual(
    plain(record),
    original,
    "Explicit later send never changes the original record",
  );
  originals.stop();
  await x.drafts.stop();
});

test("DDD33 IDE original preview rejects late drafts, changed rows and missing target sessions", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns);
  const record = recoveredOriginal(ns),
    gateRead = gate();
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  await originals.list();
  ns.outbox.readGate = gateRead.promise;
  const late = originals.show(record.envelope.operationId);
  await flush();
  let draft = x.scene.snapshot.draft;
  x.drafts.replace(draft.submissionId, draft.revision, "新的未发送内容");
  gateRead.resolve();
  await late;
  assert.equal(x.scene.snapshot.draft.text, "新的未发送内容");
  assert.equal(x.scene.snapshot.localOriginal.phase, "idle");
  ns.outbox.readGate = undefined;
  x.scene.patch({ draft: ns.newDraft() });
  await originals.show(record.envelope.operationId);
  draft = x.scene.snapshot.draft;
  record.envelope.body.text = "原记录发生了变化";
  await originals.copy(record.envelope.operationId, draft.submissionId, draft.revision);
  assert.equal(x.scene.snapshot.draft.text, "");
  assert.match(x.scene.snapshot.notice, /状态已变化/);
  assert.equal(x.wire.calls.length, 0);
  x.scene.workspace("RAM/another-workspace", "another");
  await originals.list();
  await originals.show(record.envelope.operationId);
  draft = x.scene.snapshot.draft;
  await originals.copy(record.envelope.operationId, draft.submissionId, draft.revision);
  assert.equal(x.scene.snapshot.draft.text, "");
  assert.match(x.scene.snapshot.notice, /先新建或选择目标会话/);
  originals.stop();
  await x.drafts.stop();
});

test("DDD33 IDE file newly added to a text-only recovered original is bound to its scene", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns);
  record.phase = "saved";
  delete record.attempt;
  delete record.envelope.body.files;
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  await originals.list();
  await originals.show(record.envelope.operationId);
  let draft = x.scene.snapshot.draft;
  await originals.copy(record.envelope.operationId, draft.submissionId, draft.revision);
  draft = x.scene.snapshot.draft;
  x.drafts.files(draft.submissionId, draft.revision, "newly-selected.txt");
  assert.ok(x.scene.snapshot.draft.fileBinding);
  x.drafts.remember();
  x.scene.selected("B", false, "confirm");
  x.drafts.selected();
  x.scene.selected("A", false, "confirm");
  x.drafts.selected();
  draft = x.scene.snapshot.draft;
  x.drafts.submit(draft.submissionId, draft.revision, "message");
  assert.deepEqual(plain(x.scene.snapshot.draft.unconfirmedFileIndexes), [0]);
  assert.equal(x.wire.calls.length, 0);
  originals.stop();
  await x.drafts.stop();
});

test("DDD33 IDE originals do not take over a still-transmitting local job", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    hold = gate();
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  x.wire.state.before = async (method) => {
    if (method === "session/claimInputControl") await hold.promise;
  };
  const sent = x.compose();
  x.drafts.submit(sent.submissionId, sent.revision, "message");
  await x.until((snapshot) =>
    snapshot.queuedSubmissions.some(
      (item) => item.submissionId === sent.submissionId && item.phase === "sending",
    ),
  );
  const operationId = x.scene.snapshot.queuedSubmissions[0].operationId;
  await originals.list();
  await originals.show(operationId);
  const empty = x.scene.snapshot.draft;
  await originals.copy(operationId, empty.submissionId, empty.revision);
  assert.equal(x.scene.snapshot.draft, empty);
  assert.match(x.scene.snapshot.notice, /仍在保存、传输或状态未知/);
  assert.equal(x.drafts.queued.originalBusy(operationId), true);
  hold.resolve();
  await x.until((snapshot) =>
    snapshot.queuedSubmissions.some(
      (item) => item.submissionId === sent.submissionId && item.phase === "stored",
    ),
  );
  originals.stop();
  await x.drafts.stop();
});

test("DDD33 IDE cancelling a pending original read never installs its late result", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns),
    hold = gate();
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  await originals.list();
  await originals.show(record.envelope.operationId);
  ns.outbox.readGate = hold.promise;
  const empty = x.scene.snapshot.draft;
  const pending = originals.copy(record.envelope.operationId, empty.submissionId, empty.revision);
  await flush();
  originals.close();
  x.drafts.replace(empty.submissionId, empty.revision, "取消后继续输入");
  hold.resolve();
  assert.equal(await pending, false);
  assert.equal(x.scene.snapshot.draft.text, "取消后继续输入");
  assert.equal(x.wire.calls.length, 0);
  originals.stop();
  await x.drafts.stop();
});

test("DDD33 IDE timed out original copy retains the editor and ignores a late read", async () => {
  const ns = await fixture({ expireSaveImmediately: true }),
    x = ideOutboxScene(ns),
    record = recoveredOriginal(ns),
    hold = gate();
  ns.outbox.records.push(record);
  const originals = new ns.PanelOriginalsController(x.scene, x.drafts, () => true);
  await originals.list();
  await originals.show(record.envelope.operationId);
  ns.outbox.readGate = hold.promise;
  const empty = x.scene.snapshot.draft;
  assert.equal(
    await originals.copy(record.envelope.operationId, empty.submissionId, empty.revision),
    false,
  );
  assert.equal(x.scene.snapshot.draft, empty);
  const reads = ns.outbox.readCount;
  assert.equal(
    await originals.copy(record.envelope.operationId, empty.submissionId, empty.revision),
    false,
  );
  assert.equal(
    ns.outbox.readCount,
    reads,
    "A timed-out original read is not queued again while still pending",
  );
  assert.match(x.scene.snapshot.notice, /上一次本机保稿读取仍未结束/);
  x.drafts.replace(empty.submissionId, empty.revision, "超时后继续输入");
  hold.resolve();
  await flush();
  assert.equal(x.scene.snapshot.draft.text, "超时后继续输入");
  assert.equal(x.wire.calls.length, 0);
  originals.stop();
  await x.drafts.stop();
});

test("DDD33 IDE originals reopen a real isolated SQLite outbox without sending", async (t) => {
  const root = process.env.CODANT_DDD33_FIXTURE_ROOT;
  if (root === undefined) {
    t.skip("Set CODANT_DDD33_FIXTURE_ROOT to a new absolute fixture directory");
    return;
  }
  assert.ok(
    isAbsolute(root) && !existsSync(root),
    "The real SQLite fixture must be a new absolute path",
  );
  const ns = await fixture({ realOutbox: true });
  const real = await import("../dist/sqlite-outbox.js");
  const record = recoveredOriginal(ns);
  const writer = new real.SqliteOutbox(root);
  try {
    const saved = writer.create(record.envelope);
    await saved.ready;
    await saved.attempted(record.attempt.target, {
      ...record.envelope.body,
      permissionCeiling: record.attempt.permissionCeiling,
    });
  } finally {
    await writer.close();
  }

  const scene = new ns.PanelScene(() => undefined);
  const bridge = {
    dataDirectory: root,
    connected: true,
    generation: 1,
    negotiated: { instanceId: "new-instance", supportsSubmission: true, capabilities: [] },
  };
  scene.workspace("RAM/current-workspace", "fixture");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", false, "full");
  const drafts = new ns.PanelDraftController(scene);
  drafts.selected();
  const originals = new ns.PanelOriginalsController(scene, drafts, () => true);
  try {
    await originals.list();
    assert.equal(scene.snapshot.localOriginals.phase, "available");
    assert.equal(scene.snapshot.localOriginals.value[0].operationId, record.envelope.operationId);
    await originals.show(record.envelope.operationId);
    assert.equal(scene.snapshot.localOriginal.value.status, "unknown");
    const empty = scene.snapshot.draft;
    assert.equal(
      await originals.copy(record.envelope.operationId, empty.submissionId, empty.revision),
      true,
    );
    assert.equal(scene.snapshot.draft.text, record.envelope.body.text);
    assert.equal(scene.snapshot.draft.permissionCeiling, "plan");
    assert.deepEqual(plain(scene.snapshot.draft.files), record.envelope.body.files);
    assert.deepEqual(plain(scene.snapshot.draft.unconfirmedFileIndexes), [0, 1]);
    assert.equal(scene.snapshot.draft.images[0].preview, "data:image/png;base64,iVBORw==");
    const retained = await drafts.queued.readOriginal(root, record.envelope.operationId);
    assert.deepEqual(plain(retained.envelope), record.envelope);
    assert.deepEqual(plain(retained.attempt), record.attempt);
  } finally {
    originals.stop();
    await drafts.stop();
  }
  const reopened = new real.SqliteOutbox(root);
  try {
    const retained = await reopened.read(record.envelope.operationId);
    assert.deepEqual(plain(retained.envelope), record.envelope);
    assert.deepEqual(plain(retained.attempt), record.attempt);
  } finally {
    await reopened.close();
  }
});

test("IDE outbox preserves the original editor until saved, gates uploads and retains it on failures", async () => {
  const ns = await fixture(),
    saved = gate();
  ns.outbox.plan.push({ ready: saved.promise });
  const { wire, scene, drafts, until, compose } = ideOutboxScene(ns);
  const original = compose();
  wire.state.before = (method) => {
    if (method === "session/inputUpload/open") assert.ok(ns.outbox.events.includes("attempted"));
  };
  drafts.submit(original.submissionId, original.revision, "message");
  assert.equal(scene.snapshot.draft.submissionId, original.submissionId);
  assert.equal(scene.snapshot.draft.saving, true);
  assert.equal(scene.snapshot.draft.text, original.text);
  assert.equal(wire.calls.length, 0);
  assert.throws(() => drafts.assertEditable(original.submissionId, original.revision));
  const record = ns.outbox.records[0];
  assert.equal(record.root, "RAM/original-root");
  assert.equal(record.envelope.submissionId, original.submissionId);
  assert.equal(record.envelope.body.text, original.text);
  assert.equal(record.envelope.body.images.length, 1);
  assert.deepEqual(record.envelope.body.files, [{ path: "original.txt" }]);
  assert.equal(record.envelope.workspaceRoot, undefined);
  saved.resolve();
  await until((snapshot) => snapshot.queuedSubmissions[0]?.phase === "stored");
  assert.deepEqual(ns.outbox.events, ["save-start", "saved", "attempted", "confirmed"]);
  assert.notEqual(scene.snapshot.draft.submissionId, original.submissionId);
  await drafts.stop();

  const failure = await fixture(),
    failedGate = gate();
  failure.outbox.plan.push({ ready: failedGate.promise, fail: true });
  const next = ideOutboxScene(failure),
    failed = next.compose();
  next.drafts.submit(failed.submissionId, failed.revision, "message");
  next.scene.selected("B", false, "confirm");
  next.drafts.selected();
  failedGate.resolve();
  await flush();
  assert.equal(next.wire.calls.length, 0);
  next.scene.selected("A", false, "confirm");
  next.drafts.selected();
  assert.equal(next.scene.snapshot.draft.text, failed.text);
  assert.equal(next.scene.snapshot.draft.images.length, 1);
  assert.deepEqual(plain(next.scene.snapshot.draft.files), [{ path: "original.txt" }]);
  assert.match(next.scene.snapshot.draft.error, /仅保留在当前窗口内存/);
  await assert.rejects(next.drafts.stop(), /关闭未确认/);

  const runtime = await fixture();
  runtime.outbox.plan.push({ runtime: "outdated" });
  const old = ideOutboxScene(runtime),
    before = old.compose();
  old.drafts.submit(before.submissionId, before.revision, "message");
  assert.equal(old.scene.snapshot.draft.text, before.text);
  assert.equal(old.scene.snapshot.draft.images.length, 1);
  assert.match(old.scene.snapshot.draft.error, /更新 VS Code/);
  assert.match(old.scene.snapshot.draft.error, /仅在当前窗口内存/);
  assert.equal(old.wire.calls.length, 0);
  await old.drafts.stop();
});

test("IDE outbox does not classify an opened upload as unsent and verifies the original receipt", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns);
  x.wire.state.before = (method) => {
    if (method === "session/inputUpload/append") throw new Error("RAM opened upload failed");
  };
  const first = x.compose();
  x.drafts.submit(first.submissionId, first.revision, "message");
  await x.until((snapshot) => snapshot.queuedSubmissions[0]?.phase === "unknown");
  assert.equal(ns.outbox.records[0].phase, "attempted");
  assert.ok(!ns.outbox.events.includes("refused"));
  await assert.rejects(x.drafts.queued.copy(first.submissionId), /结果未知/);

  x.wire.state.before = undefined;
  const committed = gate(),
    release = gate();
  x.wire.state.after = async (method) => {
    if (method === "session/input") {
      committed.resolve();
      await release.promise;
    }
  };
  const next = x.scene.snapshot.draft;
  x.drafts.replace(next.submissionId, next.revision, "verify second");
  const second = x.scene.snapshot.draft;
  x.drafts.submit(second.submissionId, second.revision, "message");
  await committed.promise;
  const record = ns.outbox.records[1],
    receipt = x.wire.receipts.get(record.envelope.operationId);
  x.wire.receipts.set(record.envelope.operationId, {
    ...receipt,
    input: { ...receipt.input, contentSha256: "0".repeat(64) },
  });
  await assert.rejects(x.drafts.status(second.submissionId), /不一致/);
  assert.equal(record.phase, "attempted");
  x.wire.receipts.set(record.envelope.operationId, receipt);
  await x.drafts.status(second.submissionId);
  assert.equal(record.phase, "confirmed");
  release.resolve();
  await flush();
  assert.equal(x.scene.snapshot.queuedSubmissions[1].phase, "stored");
  await x.drafts.stop();
});

test("IDE pending save can time out without uploading and close waits for its original save", async () => {
  const ns = await fixture({ expireSaveImmediately: true }),
    saved = gate();
  ns.outbox.plan.push({ ready: saved.promise });
  const x = ideOutboxScene(ns),
    original = x.compose();
  x.drafts.submit(original.submissionId, original.revision, "message");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await flush();
  assert.equal(x.scene.snapshot.draft.text, original.text);
  assert.equal(x.scene.snapshot.draft.saving, false);
  assert.equal(x.scene.snapshot.draft.images.length, 1);
  assert.match(x.scene.snapshot.draft.error, /仅保留在当前窗口内存/);
  const closing = x.drafts.stop();
  let settled = false;
  void closing.finally(() => {
    settled = true;
  });
  await flush();
  assert.equal(settled, false);
  saved.resolve();
  await closing;
  assert.equal(x.wire.calls.length, 0);
  assert.equal(ns.outbox.records[0].phase, "saved");

  const hung = await fixture({ expireSaveImmediately: true, expireCloseImmediately: true });
  const stillPending = gate();
  hung.outbox.plan.push({ ready: stillPending.promise });
  const other = ideOutboxScene(hung),
    draft = other.compose();
  other.drafts.submit(draft.submissionId, draft.revision, "message");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(other.drafts.stop(), /关闭等待超时/);
  stillPending.resolve();
  await flush();
  assert.equal(other.wire.calls.length, 0);
});

test("IDE explicitly restores an unsent original on a reselected matching bridge", async () => {
  const ns = await fixture(),
    x = ideOutboxScene(ns);
  x.wire.state.before = (method) => {
    if (method === "session/claimInputControl") throw new Error("RAM claim refused");
  };
  const original = x.compose();
  x.drafts.submit(original.submissionId, original.revision, "message");
  await x.until((snapshot) => snapshot.queuedSubmissions[0]?.phase === "not_sent");
  const reselected = { ...x.bridge, negotiated: { ...x.bridge.negotiated } };
  x.scene.bind(reselected);
  x.scene.status(reselected, "connected");
  x.drafts.selected();
  assert.equal(x.scene.snapshot.queuedSubmissions[0].submissionId, original.submissionId);
  reselected.negotiated.instanceId = "different-instance";
  x.drafts.queued.publish();
  assert.equal(x.scene.snapshot.queuedSubmissions.length, 0);
  await assert.rejects(x.drafts.copyQueued(original.submissionId), /不属于当前会话/);
  reselected.negotiated.instanceId = "original-instance";
  x.drafts.queued.publish();
  await x.drafts.copyQueued(original.submissionId);
  assert.equal(x.scene.snapshot.draft.text, original.text);
  assert.equal(x.scene.snapshot.draft.images.length, 1);
  assert.deepEqual(plain(x.scene.snapshot.draft.files), [{ path: "original.txt" }]);
  assert.match(x.scene.snapshot.queuedSubmissions[0].error, /discard-refused/);
  assert.equal(
    x.wire.calls.filter(({ method }) => method === "session/inputUpload/open").length,
    0,
  );
  await x.drafts.stop();
});

// S5d3c uses real shared clients over this finite RAM protocol port. It deliberately
// does not claim native daemon transactions, actual sockets or DOM rendering coverage.
function editTransport(ns) {
  const calls = [],
    rows = new Map(),
    uploads = new Map(),
    receipts = new Map();
  class RamRpcError extends Error {
    constructor(params) {
      super("RAM confirmed CAS rejection");
      this.code = -32070;
      this.data = {
        version: 1,
        outcome: "not_recorded",
        method: "session/inputEdit",
        sessionId: params.sessionId,
        inputId: params.inputId,
        operationId: params.operationId,
        reason: "conflict",
      };
    }
  }
  const state = { version: 4, before: undefined, after: undefined };
  function put(inputId, body, revision = 1, submissionId = uuid(7002)) {
    const bytes = Buffer.from(JSON.stringify(body));
    assert.ok(bytes.length < 1024);
    const input = {
      sessionId: "A",
      inputId,
      revision,
      submissionId,
      mode: "queue",
      source: "ide",
      delivery: "paused",
      taskOutcome: "none",
      physicalState: "none",
      adoption: "none",
      permissionCeiling: body.permissionCeiling ?? "confirm",
      contentSha256: hash(bytes),
      contentBytes: bytes.length,
      textBytes: Buffer.byteLength(body.text),
      imageCount: body.images?.length ?? 0,
      fileCount: body.files?.length ?? 0,
      preview: body.text,
      createdAt: 1000,
      updatedAt: 1000,
    };
    rows.set(inputId, { input, body: plain(body), bytes });
    return input;
  }
  const pair = ns.createTuiInputQueue(
    {
      supportsInputQueue: true,
      interactive: true,
      isCurrent: () => true,
      getRpcError: (error) =>
        error instanceof RamRpcError ? { code: error.code, data: error.data } : undefined,
      async call(method, raw, timeout) {
        assert.equal(timeout, 30_000);
        assert.ok(calls.length < 90);
        const params = plain(raw);
        assert.ok(Buffer.byteLength(JSON.stringify(params)) < 2048);
        calls.push({ method, params });
        await state.before?.(method, params);
        let result;
        const page = () => ({
          queueVersion: state.version,
          data: [...rows.values()]
            .filter(({ input }) => input.sessionId === params.sessionId)
            .map(({ input }) => input),
        });
        if (method === "session/inputObserve") result = { ...page(), subscriptionId: uuid(7000) };
        else if (method === "session/inputUnobserve") result = { ok: true };
        else if (method === "session/inputList") result = page();
        else if (method === "session/activity")
          result = {
            sessionId: params.sessionId,
            queueVersion: state.version,
            guidanceOpen: false,
          };
        else if (method === "session/claimInputControl") result = params;
        else if (method === "session/inputGet") {
          if (params.view === "operation") {
            const receipt = receipts.get(params.operationId);
            result = {
              view: "operation",
              sessionId: params.sessionId,
              operationId: params.operationId,
              result: receipt ? { status: "recorded", receipt } : { status: "unknown" },
            };
          } else {
            const row = rows.get(params.inputId);
            assert.ok(row);
            assert.equal(params.sessionId, row.input.sessionId);
            if (params.view === "metadata")
              result = {
                view: "metadata",
                queueVersion: state.version,
                input: row.input,
              };
            else {
              assert.equal(params.view, "content");
              assert.equal(params.revision, row.input.revision);
              assert.equal(params.sha256, hash(row.bytes));
              assert.equal(params.offset, 0);
              result = {
                view: "content",
                sessionId: params.sessionId,
                inputId: params.inputId,
                revision: row.input.revision,
                sha256: params.sha256,
                encoding: "base64",
                offset: 0,
                totalBytes: row.bytes.length,
                data: row.bytes.toString("base64"),
              };
            }
          }
        } else if (method === "session/inputUpload/open") {
          const target = params.target,
            command = target.kind === "submit" ? target.command : target;
          assert.equal(uploads.has(command.operationId), false);
          uploads.set(command.operationId, { ...params, chunks: [], offset: 0 });
          result = { transferId: command.operationId, offset: 0 };
        } else if (method === "session/inputUpload/append") {
          const upload = uploads.get(params.transferId),
            bytes = Buffer.from(params.dataB64, "base64");
          assert.ok(upload);
          assert.equal(upload.offset, params.offset);
          assert.ok(bytes.length < 1024);
          upload.chunks.push(bytes);
          upload.offset += bytes.length;
          result = { transferId: params.transferId, offset: upload.offset };
        } else if (method === "session/inputUpload/close") {
          const upload = uploads.get(params.transferId);
          assert.ok(upload);
          upload.closed = true; // RAM state only; original bytes remain in the fixture.
          result = { ok: true };
        } else if (method === "session/inputEdit" || method === "session/input") {
          const command = method === "session/input" ? params.command : params,
            upload = uploads.get(params.transferId);
          assert.ok(upload);
          assert.equal(command.expectedQueueVersion, state.version);
          assert.equal(upload.target.kind, method === "session/input" ? "submit" : "edit");
          if (method === "session/inputEdit") {
            assert.equal(command.expectedRevision, rows.get(command.inputId)?.input.revision);
            assert.equal(command.operationId, upload.target.operationId);
          }
          const bytes = Buffer.concat(upload.chunks);
          assert.equal(bytes.length, upload.bytes);
          assert.equal(hash(bytes), upload.sha256);
          const body = JSON.parse(bytes.toString("utf8"));
          const input = put(
            command.inputId,
            body,
            method === "session/input" ? 1 : command.expectedRevision + 1,
            command.submissionId,
          );
          result = { operationId: command.operationId, queueVersion: ++state.version, input };
          receipts.set(command.operationId, result);
        } else if (method === "session/inputResume") {
          const row = rows.get(params.inputId);
          assert.ok(row);
          assert.equal(params.action, "requeue");
          assert.equal(row.input.mode, "interrupt-send");
          assert.equal(params.expectedRevision, row.input.revision);
          assert.equal(params.expectedQueueVersion, state.version);
          assert.notEqual(params.submissionId, row.input.submissionId);
          row.input = {
            ...row.input,
            mode: "queue",
            delivery: "paused",
            revision: row.input.revision + 1,
            submissionId: params.submissionId,
          };
          delete row.input.target; // RAM projection only; prior input object stays unchanged.
          result = {
            operationId: params.operationId,
            queueVersion: ++state.version,
            input: row.input,
          };
          receipts.set(params.operationId, result);
        } else assert.fail(`Unapproved edit RAM request: ${method}`);
        await state.after?.(method, params, result);
        return plain(result);
      },
    },
    () => assert.fail("This fixture does not emit notifications"),
    (error) => assert.fail(error),
  );
  return {
    pair,
    calls,
    state,
    rows,
    receipts,
    uploads,
    put,
    rejection: (params) => new RamRpcError(params),
  };
}

test("DDD33 IDE recovered edit retains the strictest original ceiling through cancel and send", async () => {
  const ns = await fixture(),
    wire = editTransport(ns),
    waiters = [];
  const scene = new ns.PanelScene((snapshot) => {
    for (const waiter of [...waiters])
      if (waiter.test(snapshot)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
  });
  const until = (predicate) =>
    predicate(scene.snapshot)
      ? Promise.resolve()
      : new Promise((resolve) => waiters.push({ test: predicate, resolve }));
  const bridge = {
    dataDirectory: "RAM/original-root",
    connected: true,
    generation: 1,
    inputQueue: wire.pair,
    negotiated: { instanceId: "ram-edit", supportsInputQueue: true, capabilities: [] },
  };
  scene.workspace("RAM/edit", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", false, "full");
  const drafts = new ns.PanelDraftController(scene);
  drafts.selected();
  const original = wire.put(uuid(8101), {
    text: "original restored text",
    permissionCeiling: "confirm",
    files: [{ path: "original.txt" }],
    images: [{ mime: "image/png", dataB64: "iVBORw==" }],
  });
  original.permissionCeiling = "plan"; // The confirmed snapshot is stricter than its body.
  await drafts.composeQueue(
    original,
    wire.state.version,
    true,
    scene.snapshot.draft.submissionId,
    scene.snapshot.draft.revision,
  );
  assert.equal(scene.snapshot.draft.permissionCeiling, "plan");
  let draft = scene.snapshot.draft;
  drafts.replace(draft.submissionId, draft.revision, "edited text");
  draft = scene.snapshot.draft;
  await drafts.editQueue({
    command: "queue.editCancel",
    submissionId: draft.submissionId,
    revision: draft.revision,
  });
  assert.equal(scene.snapshot.draft.permissionCeiling, "plan");
  drafts.remember();
  scene.selected("B", false, "full");
  drafts.selected();
  scene.selected("A", false, "full");
  drafts.selected();
  draft = scene.snapshot.draft;
  assert.equal(draft.text, "edited text");
  assert.equal(draft.permissionCeiling, "plan");
  assert.equal(draft.images.length, 1);
  assert.deepEqual(plain(draft.files), [{ path: "original.txt" }]);

  bridge.inputQueue = undefined;
  drafts.submit(draft.submissionId, draft.revision, "message");
  assert.match(scene.snapshot.draft.error, /不能安全保留恢复稿权限上限/);
  assert.equal(scene.snapshot.draft.text, "edited text");
  assert.equal(scene.snapshot.draft.images.length, 1);
  assert.deepEqual(plain(scene.snapshot.draft.files), [{ path: "original.txt" }]);
  assert.equal(wire.calls.filter(({ method }) => method === "session/input").length, 0);
  bridge.inputQueue = wire.pair;
  draft = scene.snapshot.draft;
  drafts.submit(draft.submissionId, draft.revision, "message");
  await until((snapshot) =>
    snapshot.queuedSubmissions.some(
      (item) => item.submissionId === draft.submissionId && item.phase === "stored",
    ),
  );
  assert.equal(ns.outbox.records.at(-1).envelope.body.permissionCeiling, "plan");
  assert.equal(
    wire.calls.filter(({ method }) => method === "session/claimInputControl").at(-1).params
      .permissionCeiling,
    "plan",
  );
  await drafts.copyQueued(draft.submissionId);
  assert.equal(scene.snapshot.draft.permissionCeiling, "plan");
  assert.equal(scene.snapshot.draft.text, "edited text");
  await drafts.stop();
});

test("DDD33 IDE edit applies a stricter current mode to both claim and body", async () => {
  const ns = await fixture(),
    wire = editTransport(ns);
  const scene = new ns.PanelScene(() => undefined);
  const bridge = {
    dataDirectory: "RAM/original-root",
    connected: true,
    generation: 1,
    inputQueue: wire.pair,
    negotiated: { instanceId: "ram-edit", supportsInputQueue: true, capabilities: [] },
  };
  scene.workspace("RAM/edit", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", false, "plan");
  const drafts = new ns.PanelDraftController(scene);
  drafts.selected();
  const input = wire.put(uuid(8201), { text: "original", permissionCeiling: "confirm" });
  await drafts.composeQueue(
    input,
    wire.state.version,
    true,
    scene.snapshot.draft.submissionId,
    scene.snapshot.draft.revision,
  );
  const draft = scene.snapshot.draft;
  await drafts.editQueue({
    command: "queue.editSave",
    submissionId: draft.submissionId,
    revision: draft.revision,
  });
  assert.equal(
    wire.calls.filter(({ method }) => method === "session/claimInputControl").at(-1).params
      .permissionCeiling,
    "plan",
  );
  assert.equal(wire.rows.get(input.inputId).body.permissionCeiling, "plan");
  await drafts.stop();
});

test("DDD33 IDE retained memory body includes a stricter verified receipt ceiling", async () => {
  const ns = await fixture();
  ns.outbox.plan.push({ confirmFail: true });
  const x = ideOutboxScene(ns);
  x.scene.selected("A", false, "full");
  const original = x.compose();
  x.wire.state.after = (method, _params, result) => {
    if (method === "session/input") result.input.permissionCeiling = "plan";
  };
  x.drafts.submit(original.submissionId, original.revision, "message");
  await x.until((snapshot) =>
    snapshot.queuedSubmissions.some(
      (item) => item.submissionId === original.submissionId && item.phase === "stored",
    ),
  );
  assert.equal(ns.outbox.records[0].envelope.body.permissionCeiling, "full");
  assert.equal(x.scene.snapshot.queuedSubmissions[0].receipt.input.permissionCeiling, "plan");
  await x.drafts.copyQueued(original.submissionId);
  assert.equal(x.scene.snapshot.draft.permissionCeiling, "plan");
  assert.equal(x.scene.snapshot.draft.text, "完整待保存正文");
  assert.equal(x.scene.snapshot.draft.images.length, 1);
  assert.deepEqual(plain(x.scene.snapshot.draft.files), [{ path: "original.txt" }]);
  x.wire.state.after = undefined;
  const copied = x.scene.snapshot.draft;
  x.drafts.submit(copied.submissionId, copied.revision, "message");
  await x.until((snapshot) =>
    snapshot.queuedSubmissions.some(
      (item) => item.submissionId === copied.submissionId && item.phase === "stored",
    ),
  );
  assert.equal(ns.outbox.records.at(-1).envelope.body.permissionCeiling, "plan");
  assert.equal(
    x.wire.calls.filter(({ method }) => method === "session/claimInputControl").at(-1).params
      .permissionCeiling,
    "plan",
  );
  await x.drafts.stop();
});

test("S5d3c IDE edits preserve original semantics, settle only their draft and query unknown management by original operation", async () => {
  const ns = await fixture(),
    wire = editTransport(ns),
    waiters = [];
  const scene = new ns.PanelScene((snapshot) => {
    for (const waiter of [...waiters])
      if (waiter.test(snapshot)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
  });
  const until = (predicate) =>
    predicate(scene.snapshot)
      ? Promise.resolve()
      : new Promise((resolve) => waiters.push({ test: predicate, resolve }));
  const bridge = {
    dataDirectory: "RAM/original-root",
    connected: true,
    generation: 1,
    inputQueue: wire.pair,
    negotiated: {
      instanceId: "ram-edit",
      supportsInputQueue: true,
      supportsSubmission: true,
      capabilities: [],
    },
    observe(method) {
      assert.equal(method, "session/inputChanged");
      return () => undefined;
    },
  };
  scene.workspace("RAM/edit", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", false, "auto");
  const drafts = new ns.PanelDraftController(scene),
    queue = new ns.PanelQueueController(scene);
  const actions = new ns.PanelQueueActions(scene, queue);
  drafts.selected();
  const originalBody = {
    text: "original init text",
    intent: "message",
    operation: { kind: "init" },
    permissionCeiling: "confirm",
    files: [{ path: "original.txt" }],
    images: [{ mime: "image/png", dataB64: "iVBORw==" }],
  };
  const inputId = uuid(7001),
    original = wire.put(inputId, originalBody);
  await queue.open();
  const compose = async (input, edit) => {
    const draft = scene.snapshot.draft;
    await drafts.composeQueue(input, wire.state.version, edit, draft.submissionId, draft.revision);
  };
  const command = (name) => ({
    command: name,
    submissionId: scene.snapshot.draft.submissionId,
    revision: scene.snapshot.draft.revision,
  });
  const select = (sid) => {
    drafts.remember();
    scene.selected(sid, false, "auto");
    drafts.selected();
  };
  await compose(original, true);
  const editId = scene.snapshot.draft.submissionId;
  assert.notEqual(editId, original.submissionId);
  assert.equal(scene.snapshot.draft.editing.revision, 1);
  drafts.replace(editId, scene.snapshot.draft.revision, "changed init text");
  select("B");
  select("A");
  assert.equal(scene.snapshot.draft.submissionId, editId);
  assert.equal(scene.snapshot.draft.text, "changed init text");
  assert.equal(scene.snapshot.draft.editing.inputId, inputId);
  wire.rows.get(inputId).input = { ...original, revision: 2 };
  await assert.rejects(drafts.editQueue(command("queue.editRefresh")), /原输入已被修改/);
  assert.equal(scene.snapshot.draft.editing.queueVersion, 4);
  wire.rows.get(inputId).input = original;
  wire.state.version = 6;
  await drafts.editQueue(command("queue.editRefresh"));
  assert.equal(scene.snapshot.draft.editing.queueVersion, 6);

  const committed = gate(),
    lost = gate();
  wire.state.after = async (method) => {
    if (method === "session/inputEdit") {
      committed.resolve();
      await lost.promise;
      throw new Error("RAM committed edit lost its reply");
    }
  };
  const saving = drafts.editQueue(command("queue.editSave"));
  assert.equal(scene.snapshot.draft.editing.phase, "saving");
  await assert.rejects(drafts.editQueue(command("queue.editCancel")), /原输入稿已变化/);
  await committed.promise;
  const updated = wire.rows.get(inputId);
  assert.deepEqual(updated.body, { ...originalBody, text: "changed init text" });
  assert.equal(updated.input.revision, 2);
  assert.equal(updated.input.submissionId, editId);
  select("B");
  drafts.replace(scene.snapshot.draft.submissionId, scene.snapshot.draft.revision, "B new draft");
  const bDraft = scene.snapshot.draft;
  lost.resolve();
  await saving;
  assert.equal(scene.snapshot.draft, bDraft);
  select("A");
  assert.equal(scene.snapshot.draft.editing.phase, "unknown");
  const operationId = scene.snapshot.draft.editing.operationId;
  await assert.rejects(drafts.editQueue(command("queue.editSave")), /原输入稿已变化/);
  await assert.rejects(drafts.editQueue(command("queue.editCancel")), /原输入稿已变化/);
  bridge.negotiated.instanceId = "another-daemon";
  await assert.rejects(drafts.editQueue(command("queue.editStatus")), /编辑稿不属于/);
  bridge.negotiated.instanceId = "ram-edit";
  const queryStarted = gate(),
    queryRelease = gate();
  wire.state.after = undefined;
  wire.state.before = async (method, params) => {
    if (method === "session/inputGet" && params.view === "operation") {
      assert.equal(params.operationId, operationId);
      queryStarted.resolve();
      await queryRelease.promise;
    }
  };
  const status = drafts.editQueue(command("queue.editStatus"));
  await queryStarted.promise;
  select("B");
  assert.equal(scene.snapshot.draft, bDraft);
  queryRelease.resolve();
  await status;
  assert.equal(scene.snapshot.draft, bDraft, "Original edit settlement cannot clear B's draft");
  wire.state.before = undefined;
  select("A");
  assert.equal(scene.snapshot.draft.text, "");
  assert.equal(scene.snapshot.draft.editing, undefined);
  assert.equal(wire.calls.filter(({ method }) => method === "session/inputEdit").length, 1);

  await compose(updated.input, true);
  const cancelledId = scene.snapshot.draft.submissionId;
  wire.state.before = (method, params) => {
    if (method === "session/inputEdit") throw wire.rejection(params);
  };
  await drafts.editQueue(command("queue.editSave"));
  assert.equal(scene.snapshot.draft.editing.phase, "editing");
  const rejectedId = scene.snapshot.draft.editing.operationId;
  assert.equal(wire.receipts.has(rejectedId), false);
  assert.equal(
    wire.calls.filter(({ method }) => method === "session/inputUpload/close").length,
    0,
    "Neither an unknown commit nor a rejection automatically cleans an upload",
  );
  wire.state.before = (method) => {
    if (method === "session/inputUpload/close") throw new Error("RAM close reply not confirmed");
  };
  await drafts.editQueue(command("queue.editCancel"));
  assert.equal(scene.snapshot.draft.editing.phase, "close_unknown");
  assert.equal(scene.snapshot.draft.submissionId, cancelledId);
  assert.equal(scene.snapshot.draft.text, "changed init text");
  await assert.rejects(drafts.editQueue(command("queue.editSave")), /原输入稿已变化/);
  await assert.rejects(drafts.editQueue(command("queue.editCancel")), /原输入稿已变化/);
  wire.state.before = undefined;
  await drafts.editQueue(command("queue.editRelease"));
  assert.equal(scene.snapshot.draft.editing.phase, "editing");
  assert.equal(wire.uploads.get(rejectedId).closed, true);
  assert.deepEqual(
    wire.calls
      .filter(({ method }) => method === "session/inputUpload/close")
      .map(({ params }) => params.transferId),
    [rejectedId, rejectedId],
  );
  await drafts.editQueue(command("queue.editCancel"));
  assert.notEqual(scene.snapshot.draft.submissionId, cancelledId);
  assert.equal(scene.snapshot.draft.editing, undefined);
  assert.equal(scene.snapshot.draft.text, "changed init text");
  assert.deepEqual(plain(scene.snapshot.draft.files), originalBody.files);
  assert.equal(scene.snapshot.draft.images[0].preview, "data:image/png;base64,iVBORw==");
  const newMessage = scene.snapshot.draft.submissionId;
  drafts.submit(newMessage, scene.snapshot.draft.revision, "message");
  await until(
    (snapshot) =>
      snapshot.queuedSubmissions.find((item) => item.submissionId === newMessage)?.phase ===
      "stored",
  );
  const copied = [...wire.rows.values()].find(({ input }) => input.submissionId === newMessage);
  assert.ok(copied);
  assert.deepEqual(
    copied.body,
    {
      text: "changed init text",
      files: originalBody.files,
      images: originalBody.images,
      permissionCeiling: "confirm",
    },
    "Cancel creates an explicit ordinary new message; init is not silently replayed",
  );
  await compose(updated.input, false);
  assert.equal(scene.snapshot.draft.editing, undefined);
  assert.equal(scene.snapshot.draft.text, "changed init text");
  assert.equal(scene.snapshot.draft.permissionCeiling, "confirm");
  assert.notEqual(scene.snapshot.draft.submissionId, editId);

  const interrupted = wire.put(
    uuid(7003),
    { text: "original interrupt", permissionCeiling: "confirm" },
    1,
    uuid(7004),
  );
  interrupted.mode = "interrupt-send";
  interrupted.target = { sessionId: "A", taskId: "ram-task", agentId: "ram-agent", generation: 1 };
  wire.state.version++;
  await queue.open();
  const selection = { inputId: interrupted.inputId, revision: 1, queueVersion: wire.state.version };
  assert.throws(() => actions.selected({ ...selection, queueVersion: 0 }), /所选队列版本已变化/);
  wire.state.after = (method) => {
    if (method === "session/inputResume") throw new Error("RAM requeue committed but reply lost");
  };
  await actions.manage(selection, "requeue", null);
  const pending = scene.snapshot.queueActions[0];
  assert.equal(pending.phase, "unknown");
  const requeueCalls = () => wire.calls.filter(({ method }) => method === "session/inputResume");
  assert.equal(requeueCalls().length, 1);
  assert.equal(requeueCalls()[0].params.action, "requeue");
  assert.notEqual(requeueCalls()[0].params.submissionId, interrupted.submissionId);
  assert.equal(interrupted.revision, 1);
  assert.equal(interrupted.mode, "interrupt-send", "Original revision is not changed in place");
  await assert.rejects(
    actions.manage({ ...selection, revision: 2, queueVersion: wire.state.version }, "pause", null),
    /请先查回原队列操作/,
  );
  wire.state.after = undefined;
  await actions.status(pending.operationId);
  assert.equal(scene.snapshot.queueActions[0].phase, "recorded");
  assert.equal(requeueCalls().length, 1);
  assert.equal(wire.calls.filter(({ method }) => method === "session/inputEdit").length, 2);
  assert.equal(waiters.length, 0);
  await queue.close();
  drafts.stop(); // RAM flags/maps only; no daemon shutdown or external cleanup is exercised.
});

test("S5d3e IDE cross-page move preserves observed source and rejects stale scenes", async () => {
  const ns = await fixture(),
    wire = editTransport(ns),
    calls = [];
  const pair = {
    client: {
      async manage(kind, params) {
        calls.push({ kind, ...plain(params) });
      },
    },
  };
  const bridge = {
    connected: true,
    generation: 1,
    inputQueue: pair,
    negotiated: { instanceId: "move-ram", supportsInputQueue: true, capabilities: [] },
  };
  const scene = new ns.PanelScene(() => undefined);
  scene.workspace("RAM/move", "RAM");
  scene.bind(bridge);
  scene.status(bridge, "connected");
  scene.selected("A", false, "confirm");
  const source = wire.put(uuid(8101), { text: "source", permissionCeiling: "confirm" });
  const target = wire.put(uuid(8102), { text: "target", permissionCeiling: "confirm" });
  let duringClaim;
  const actions = new ns.PanelQueueActions(scene, {
    async claim() {
      await duringClaim?.();
      return pair;
    },
    async refresh() {},
  });
  const page = (item, version = 4) =>
    scene.patch({
      inputQueue: {
        phase: "available",
        more: false,
        error: null,
        value: { items: [item], queueVersion: version, controlled: true, activity: null },
      },
    });
  const selection = (item, version = 4) => ({
    inputId: item.inputId,
    revision: item.revision,
    queueVersion: version,
  });
  page(source);
  actions.markMove(selection(source));
  page(target);
  await actions.moveBefore(selection(target));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "move");
  assert.equal(calls[0].inputId, source.inputId);
  assert.equal(calls[0].beforeInputId, target.inputId);
  assert.equal(calls[0].expectedRevision, 1);
  assert.equal(calls[0].expectedQueueVersion, 4);
  assert.equal(scene.snapshot.queueMove, null);
  page(source);
  actions.markMove(selection(source));
  page(target, 5);
  await assert.rejects(actions.moveBefore(selection(target, 5)), /队列版本已变化/);
  assert.equal(calls.length, 1);
  actions.markMove(null);
  assert.equal(scene.snapshot.queueMove, null);
  page(source);
  actions.markMove(selection(source));
  scene.selected("B", false, "confirm");
  scene.selected("A", false, "confirm");
  page(target);
  assert.equal(scene.snapshot.queueMove, null);
  await assert.rejects(actions.moveBefore(selection(target)), /现场或队列版本已变化/);
  assert.equal(calls.length, 1);
  page(source);
  actions.markMove(selection(source));
  page(target);
  duringClaim = () => {
    scene.selected("B", false, "confirm");
  };
  await actions.moveBefore(selection(target));
  assert.equal(calls.length, 1);
  assert.ok(scene.snapshot.queueActions.every((x) => x.phase !== "recorded"));
  scene.selected("A", false, "confirm");
  page({ ...source, mode: "interrupt-send" });
  assert.throws(() => actions.markMove(selection(source)), /普通排队/);
});
