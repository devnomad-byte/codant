// S5c2/S5c3: actual draft owner and mode/Skill hook logic, with finite RAM hook and pair ports.
// This does not mount React/Ink, render a terminal, execute a Skill, or open a transport.
// Only fixed source/compiler reads; no file writes/deletes, database, model, tools or cleanup.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import stringWidth from "../../cli/node_modules/string-width/index.js";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  zod = require("zod");
assert.equal(ts.version, "5.9.3");
const api = (name) => new URL(`../src/${name}.ts`, import.meta.url).href;
const tui = (name) => new URL(`../../cli/src/tui/${name}.ts`, import.meta.url).href;
const core = new URL("../../core/src/context/file-attachment-schema.ts", import.meta.url).href;
const permission = new URL("../../core/src/ant/permission.ts", import.meta.url).href;
const safeCommand = new URL("../../core/src/ant/safe-command.ts", import.meta.url).href;
const allowed = new Set([
  ...[
    "session-queue-protocol",
    "session-queue-client",
    "framing",
    "image-input-protocol",
    "daily-input-protocol",
    "permission-ceiling-protocol",
    "submission-protocol",
    "session-input-protocol",
    "client-outbox-schema",
  ].map(api),
  ...[
    "queue-submissions",
    "queue-outbox",
    "queue-mode",
    "skill-commands",
    "queue-originals",
    "queue-original-files",
    "restored-mode",
    "queue-panel",
    "composer",
    "daemon-draft",
    "file-mention-syntax",
  ].map(tui),
  core,
  permission,
  safeCommand,
]);
async function fixture() {
  // Fixed synthetic identities only; these functions never access the host filesystem.
  const ramWorkspace = path.resolve("RAM-S5c3de-workspace");
  const ramFile = path.join(ramWorkspace, "keep.txt");
  const ramFsCalls = [];
  const ramFs = {
    async realpath(value) {
      ramFsCalls.push({ operation: "realpath", value });
      assert.ok(value === ramWorkspace || value === ramFile, "Unexpected RAM path");
      return value;
    },
    async stat(value, options) {
      ramFsCalls.push({ operation: "stat", value });
      assert.equal(value, ramWorkspace);
      assert.equal(options?.bigint, true);
      return { dev: 1n, ino: 2n, isDirectory: () => true };
    },
    async lstat(value) {
      ramFsCalls.push({ operation: "lstat", value });
      assert.equal(value, ramFile);
      return { isFile: () => true };
    },
  };
  // Each explicit render has its own stable cells; this is hook logic, not React scheduling evidence.
  let active,
    cursor = 0;
  const render = (cells, operation) => {
    assert.equal(active, undefined);
    active = cells;
    cursor = 0;
    try {
      return operation();
    } finally {
      active = undefined;
    }
  };
  const react = {
    useCallback(callback) {
      return callback;
    },
    useRef(value) {
      assert.ok(active);
      const index = cursor++;
      return (active[index] ??= { current: value });
    },
    useState(initial) {
      assert.ok(active);
      const index = cursor++,
        cells = active;
      if (!(index in cells)) cells[index] = initial;
      return [
        cells[index],
        (value) => {
          cells[index] = typeof value === "function" ? value(cells[index]) : value;
        },
      ];
    },
  };
  const context = createContext(
    {
      Error,
      TypeError,
      Buffer,
      TextEncoder,
      setTimeout: (_callback, delay) => {
        assert.equal(delay, 30_000);
        return 1;
      },
      clearTimeout: () => {},
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const cache = new Map();
  let outboxSchema;
  // RAM only: this test never constructs the real SQLite outbox or opens files/network.
  class RamOutbox {
    rows = new Map();
    create(envelope) {
      assert.equal(this.rows.has(envelope.operationId), false);
      const row = { envelope, phase: "saved", attempt: undefined };
      this.rows.set(envelope.operationId, row);
      return {
        ready: Promise.resolve(),
        attempted: async (target, body) => {
          assert.equal(row.phase, "saved");
          row.attempt = outboxSchema.attemptFor(envelope, target, body);
          row.phase = "attempted";
        },
        confirmed: async (receipt) => {
          assert.equal(row.phase, "attempted");
          outboxSchema.verifyOutboxReceipt(envelope, row.attempt, receipt);
          this.rows.delete(envelope.operationId);
        },
        notSent: async () => {
          assert.equal(row.phase, "saved");
          row.phase = "refused";
          row.refusal = "not_sent";
        },
        refused: async (error) => {
          assert.equal(row.phase, "attempted");
          assert.ok(["not_sent", "rejected"].includes(error.kind));
          assert.equal(error.identity.sessionId, envelope.sessionId);
          assert.equal(error.identity.inputId, envelope.inputId);
          assert.equal(error.identity.operationId, envelope.operationId);
          row.phase = "refused";
          row.refusal = error.kind;
        },
      };
    }
    async list(sessionId) {
      return [...this.rows.values()]
        .filter((row) => sessionId === undefined || row.envelope.sessionId === sessionId)
        .map((row) => ({
          operationId: row.envelope.operationId,
          sessionId: row.envelope.sessionId,
          status: row.phase === "refused" ? "refused" : "unknown",
          recordedPhase: row.phase,
        }));
    }
    async read(operationId) {
      const row = this.rows.get(operationId);
      return row === undefined
        ? null
        : {
            status: row.phase === "refused" ? "refused" : "unknown",
            recordedPhase: row.phase,
            envelope: row.envelope,
            ...(row.attempt === undefined ? {} : { attempt: row.attempt }),
            ...(row.refusal === undefined ? {} : { refusal: row.refusal }),
          };
    }
    async confirm(operationId, receipt) {
      const row = this.rows.get(operationId);
      assert.ok(row && row.phase === "attempted" && row.attempt);
      outboxSchema.verifyOutboxReceipt(row.envelope, row.attempt, receipt);
      this.rows.delete(operationId);
    }
    async discardRefused(operationId) {
      assert.equal(this.rows.get(operationId)?.phase, "refused");
      this.rows.delete(operationId);
    }
    async close() {}
  }
  const modes = ["plan", "confirm", "auto", "full"];
  const constrainPermissionMode = (mode, ceiling) => {
    const selected = modes.indexOf(mode),
      bound = ceiling === undefined ? selected : modes.indexOf(ceiling);
    assert.ok(selected >= 0 && bound >= 0);
    return modes[Math.min(selected, bound)];
  };
  for (const [name, values] of [
    ["zod", zod],
    ["react", react],
    ["node:crypto", { randomUUID, createHash }],
    [
      "node:path",
      {
        isAbsolute: path.isAbsolute,
        relative: path.relative,
        resolve: path.resolve,
        sep: path.sep,
        win32: path.win32,
      },
    ],
    ["node:fs/promises", ramFs],
    ["string-width", { default: stringWidth }],
    ["@codant/core/ant", { constrainPermissionMode }],
    [
      "fixture:ram-outbox",
      { SqliteOutbox: RamOutbox, SqliteOutboxRuntimeError: class extends Error {} },
    ],
  ]) {
    cache.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  }
  cache.set(
    "@codant/api/sqlite-outbox",
    new SourceTextModule(
      `export { SqliteOutbox, SqliteOutboxRuntimeError } from "fixture:ram-outbox";
     export { attemptFor, verifyOutboxReceipt } from ${JSON.stringify(api("client-outbox-schema"))};`,
      { context, identifier: "@codant/api/sqlite-outbox" },
    ),
  );
  function load(url) {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unapproved TUI owner import: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024);
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      {
        context,
        identifier: url,
        importModuleDynamically() {
          assert.fail("Dynamic imports forbidden");
        },
      },
    );
    cache.set(url, module);
    return module;
  }
  const aliases = new Map([
    ["@codant/core/file-attachment", core],
    ["@codant/core/permission-mode", permission],
    ...["session-queue-protocol", "session-queue-client", "daily-input-protocol"].map((name) => [
      `@codant/api/${name}`,
      api(name),
    ]),
  ]);
  const root = new SourceTextModule(
    `
    export { TuiQueueSubmissions } from ${JSON.stringify(tui("queue-submissions"))};
    export { useQueueMode } from ${JSON.stringify(tui("queue-mode"))};
    export { useSkillCommands } from ${JSON.stringify(tui("skill-commands"))};
    export { useQueueOriginals } from ${JSON.stringify(tui("queue-originals"))};
    export { QueuePanel } from ${JSON.stringify(tui("queue-panel"))};
    export { Composer } from ${JSON.stringify(tui("composer"))};
    export { useDaemonDraft } from ${JSON.stringify(tui("daemon-draft"))};
    export { SessionQueueClientError } from ${JSON.stringify(api("session-queue-client"))};
    export * from ${JSON.stringify(api("session-queue-protocol"))};
  `,
    { context, identifier: "fixture:tui-owner" },
  );
  await root.link((name, parent) => {
    const url = name.startsWith(".")
      ? new URL(name.replace(/\.js$/u, ".ts"), parent.identifier).href
      : name;
    const target = aliases.get(url) ?? url;
    return cache.get(target) ?? load(target);
  });
  await root.evaluate({ timeout: 1000 });
  outboxSchema = cache.get(api("client-outbox-schema")).namespace;
  assert.equal(context.process, undefined);
  assert.equal(typeof context.setTimeout, "function");
  return { ...root.namespace, render, ramWorkspace, ramFsCalls, RamOutbox };
}
const plain = (value) => JSON.parse(JSON.stringify(value));
const digest = (value) => createHash("sha256").update(value).digest("hex");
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

test("S5c2/S5c3 original TUI sender freezes targets, hands off one Skill draft and preserves the next editor through late results", async () => {
  const f = await fixture(),
    queue = new f.TuiQueueSubmissions();
  const sent = [],
    feedback = [],
    messages = [],
    actions = [],
    receipts = new Map();
  const firstSent = gate(),
    firstResult = gate(),
    activityGate = gate();
  const state = {
    version: 0,
    activityGate: activityGate.promise,
    unknown: false,
    target: { sessionId: "S", taskId: "task-A", agentId: "ant-A", generation: 1 },
  };
  const pair = {
    client: {
      supported: true,
      interactive: true,
      async activity(sessionId) {
        await state.activityGate;
        return f.sessionActivityResponseSchema.parse({
          sessionId,
          queueVersion: state.version,
          guidanceOpen: true,
          activity: {
            sessionId,
            kind: "message",
            origin: "session",
            phase: "running",
            identity: state.target,
          },
        });
      },
      async claim(params) {
        return f.sessionClaimInputControlResponseSchema.parse(params);
      },
      async list() {
        return f.sessionInputListResponseSchema.parse({ queueVersion: state.version, data: [] });
      },
      async get(params) {
        return f.sessionInputGetResponseSchema.parse({
          view: "operation",
          sessionId: params.sessionId,
          operationId: params.operationId,
          result: { status: "recorded", receipt: receipts.get(params.operationId) },
        });
      },
    },
    body: {
      async send(raw, value) {
        const target = f.queueUploadTargetSchema.parse(raw),
          body = f.queuedInputBodySchema.parse(value);
        assert.equal(target.kind, "submit");
        assert.ok(sent.length < 4);
        assert.equal(target.command.expectedQueueVersion, state.version);
        sent.push({ target: plain(target), body: plain(body) });
        if (sent.length === 1) {
          firstSent.resolve();
          await firstResult.promise;
        }
        const command = target.command,
          encoded = Buffer.from(JSON.stringify(body));
        state.version++;
        const receipt = f.sessionQueueMutationResponseSchema.parse({
          queueVersion: state.version,
          operationId: command.operationId,
          input: {
            sessionId: "S",
            inputId: command.inputId,
            submissionId: command.submissionId,
            revision: 1,
            mode: command.mode,
            ...(command.mode === "queue" ? {} : { target: command.target }),
            source: "cli",
            delivery: "queued",
            taskOutcome: "none",
            physicalState: "none",
            adoption: command.mode === "steer" ? "pending" : "none",
            permissionCeiling: body.permissionCeiling,
            contentSha256: digest(encoded),
            contentBytes: encoded.length,
            textBytes: Buffer.byteLength(body.text),
            imageCount: body.images?.length ?? 0,
            fileCount: body.files?.length ?? 0,
            preview: body.text,
            createdAt: 1000,
            updatedAt: 1000,
          },
        });
        receipts.set(command.operationId, receipt);
        if (state.unknown)
          throw new f.SessionQueueClientError(
            "unknown",
            {
              sessionId: "S",
              inputId: command.inputId,
              operationId: command.operationId,
            },
            new Error("RAM commit ACK lost"),
          );
        return receipt;
      },
    },
  };
  const client = { instanceId: "ram-tui", inputQueue: pair };
  const owner = { client, pair, sessionId: "S", permissionMode: "confirm", current: () => true };
  const observer = { current: true, pair, sessionId: "S" };
  const composer = {
    text: "/queue mode steer",
    cleared: 0,
    clear() {
      this.text = "";
      this.cleared++;
    },
  };
  const composerRef = { current: composer },
    generation = { current: 0 },
    modeCells = [],
    skillCells = [];
  const daemon = {
    computer: {
      submission: () => undefined,
      handedOff(_draft, proof) {
        assert.equal(proof, undefined);
      },
    },
    inputQueue: { capture: () => observer },
    skills: { owner: {} },
    submitSkill(text, images, report, delivery) {
      const action = queue.submit(
        owner,
        { text, intent: "message", images },
        (value) => {
          feedback.push(plain(value));
          report(value);
        },
        () => {},
        delivery,
      );
      actions.push(action);
      return action;
    },
  };
  const modeRender = () =>
    f.render(modeCells, () =>
      f.useQueueMode(daemon, composerRef, (text) => messages.push({ text }), generation),
    );
  let mode = modeRender();
  assert.equal(mode.command(composer.text), true);
  composer.text = "new draft while activity is pending";
  generation.current++;
  activityGate.resolve();
  await flush();
  assert.equal(
    modeRender().delivery.mode,
    "queue",
    "Late mode lookup cannot clear or bind a newer editor",
  );
  state.activityGate = undefined;
  composer.text = "/queue mode steer";
  mode = modeRender();
  mode.command(composer.text);
  await flush();
  mode = modeRender();
  assert.equal(mode.delivery.mode, "steer");
  assert.equal(mode.delivery.target.taskId, "task-A");
  const selected = mode;
  const oldImage = { label: "original image", mime: "image/png", dataB64: "iVBORw==" };
  let images = [oldImage],
    imageClears = 0;
  composer.text = "/skill review original complete request";
  const skill = f.render(skillCells, () =>
    f.useSkillCommands({
      daemon,
      panel: {
        openPanel() {
          assert.fail("No skill panel in this submission");
        },
      },
      composerRef,
      images,
      setImages: (value) => {
        images = typeof value === "function" ? value(images) : value;
      },
      clearImages: (removed) => {
        imageClears++;
        images = images.filter((image) => !removed.includes(image));
      },
      delivery: selected.delivery,
      newDraft: selected.newDraft,
      draftGenerationRef: generation,
      addMessage: (text, kind) => messages.push({ text, kind }),
    }),
  );
  skill(composer.text);
  assert.equal(feedback[0].phase, "saving");
  assert.equal(feedback[0].queueReceipt, undefined);
  assert.equal(composer.text, "");
  assert.equal(images.length, 0);
  assert.equal(modeRender().delivery.mode, "queue");
  const first = queue.list()[0],
    retained = queue.original(first.operationId);
  assert.ok(
    Object.isFrozen(retained) &&
      Object.isFrozen(retained.images) &&
      Object.isFrozen(retained.images[0]),
  );
  assert.equal(retained.text, "$review original complete request");
  await firstSent.promise;
  await assert.rejects(
    queue.check(client, "S", first.operationId, () => true),
    /传输仍在进行/,
  );
  composer.text = "independent next draft";
  generation.current++;
  const nextImage = { label: "new image", mime: "image/png", dataB64: "AAAA" };
  images = [nextImage];
  const second = queue.submit(
    owner,
    { text: "second saved packet", intent: "message" },
    () => {},
    () => {},
    modeRender().delivery,
  );
  assert.equal(sent.length, 1, "Only transport and commit are serialized");
  state.target = { sessionId: "S", taskId: "task-B", agentId: "ant-B", generation: 2 };
  composer.text = "/queue mode interrupt-send";
  mode = modeRender();
  mode.command(composer.text);
  await flush();
  mode = modeRender();
  assert.equal(mode.delivery.mode, "interrupt-send");
  selected.newDraft();
  assert.equal(
    modeRender().delivery.mode,
    "interrupt-send",
    "Old saved callbacks cannot reset a later explicit choice",
  );
  mode.newDraft();
  assert.equal(modeRender().delivery.mode, "queue");
  composer.text = "independent next draft";
  generation.current++;
  const cleared = composer.cleared;
  firstResult.resolve();
  await actions[0];
  await second;
  assert.equal(composer.text, "independent next draft");
  assert.equal(composer.cleared, cleared);
  assert.deepEqual(images, [nextImage]);
  assert.equal(imageClears, 1);
  assert.equal(messages.filter((message) => message.kind === "user").length, 1);
  assert.equal(sent[0].target.command.target.taskId, "task-A");
  assert.deepEqual(
    sent.map((item) => item.target.command.expectedQueueVersion),
    [0, 1],
  );
  assert.equal(queue.original(first.operationId), undefined);
  assert.ok(feedback.at(-1).queueReceipt);
  for (const raw of [
    { text: "parallel", intent: "parallel" },
    { text: "init", intent: "message", operation: { kind: "init" } },
  ])
    assert.throws(
      () =>
        queue.submit(
          owner,
          raw,
          () => {},
          () => {},
          selected.delivery,
        ),
      /不能并行委派或初始化/,
    );
  assert.equal(sent.length, 2);
  state.unknown = true;
  await queue.submit(
    owner,
    { text: "original unknown packet", intent: "message" },
    () => {},
    () => {},
  );
  const unknown = queue.list().at(-1);
  assert.equal(unknown.phase, "unconfirmed");
  assert.equal(queue.original(unknown.operationId).text, "original unknown packet");
  await queue.check(client, "S", unknown.operationId, () => true);
  assert.equal(queue.original(unknown.operationId), undefined);
  assert.equal(queue.list().at(-1).phase, "accepted");
  assert.equal(sent.length, 3, "Original operation lookup never resubmits a body");
});

// New stage only: actual Panel, originals hook, Composer, Draft hook and durable sender.
// Pair methods below are finite RAM protocol ports with actual schemas; no socket/SQLite/IO.
test("S5c3de pending upload remains unknown across session switch and reopened client", async () => {
  const f = await fixture(),
    outbox = new f.RamOutbox();
  const original = new f.TuiQueueSubmissions(outbox);
  const reopened = new f.TuiQueueSubmissions(outbox);
  const state = { evidence: "opened", sessionId: "S", workspaceRoot: f.ramWorkspace },
    closed = [],
    sent = [];
  const pair = {
    client: {
      supported: true,
      interactive: true,
      async claim() {},
      async list() {
        return { queueVersion: 0 };
      },
      async uploadClose(id) {
        closed.push(id);
      },
    },
    body: {
      async send(target, body) {
        const command = target.command,
          bytes = Buffer.from(JSON.stringify(body));
        const upload = {
          state: state.evidence,
          sessionId: command.sessionId,
          inputId: command.inputId,
          operationId: command.operationId,
          submissionId: command.submissionId,
          transferId: command.operationId,
          ...(state.evidence === "opened"
            ? {
                offset: 0,
                bytes: bytes.length,
                sha256: digest(bytes),
              }
            : {}),
        };
        sent.push(command.operationId);
        throw new f.SessionQueueClientError(
          "not_sent",
          command,
          new Error("RAM open/append failure"),
          upload,
        );
      },
    },
  };
  const client = { connected: true, instanceId: "RAM-tui", inputQueue: pair };
  const owner = {
    client,
    pair,
    sessionId: "S",
    permissionMode: "confirm",
    workspaceRoot: f.ramWorkspace,
    current: () => true,
  };
  const observer = {
    pair,
    get sessionId() {
      return state.sessionId;
    },
    instanceId: "RAM-tui",
    current: true,
  };
  const composer = { current: new f.Composer() },
    generation = { current: 0 },
    cells = [],
    messages = [];
  const images = {
    images: [],
    capturing: false,
    installRecovered() {
      assert.fail("An unknown draft cannot install attachments");
    },
  };
  const daemon = {
    workspaceRoot: () => state.workspaceRoot,
    state: { permissionMode: "confirm" },
    inputQueue: { capture: () => observer },
    durableInputs: original,
  };
  const hook = () =>
    f.render(cells, () =>
      f.useQueueOriginals(
        daemon,
        composer,
        images,
        generation,
        (message) => messages.push(message),
        () => {},
        () => {},
        () => () => true,
      ),
    );
  try {
    await original.submit(
      owner,
      { text: "original @keep.txt" },
      () => {},
      () => {},
    );
    const pending = original.list().at(-1);
    assert.equal(pending.phase, "unconfirmed");
    assert.equal(pending.pendingUploadClose, true);
    assert.equal((await original.readSaved(pending.operationId)).recordedPhase, "attempted");
    hook().command("/queue drafts");
    await flush();
    assert.ok(messages.some((message) => message.includes("本次未受理，原上传待处理")));
    assert.ok(messages.some((message) => message.includes("attempted/unknown")));
    await assert.rejects(original.check(client, "S", pending.operationId, () => true));
    assert.equal(closed.length, 0);

    state.workspaceRoot = path.join(f.ramWorkspace, "other-workspace");
    hook().command(`/queue restore ${pending.operationId}`);
    await flush();
    assert.match(messages.at(-1), /原稿.*保留|原稿未明确拒绝/u);
    assert.equal(composer.current.isEmpty, true);
    assert.equal(
      closed.length,
      0,
      "An @file reference cannot be rebound while its upload is pending",
    );
    state.workspaceRoot = f.ramWorkspace;

    state.sessionId = "other-session";
    hook().command(`/queue restore ${pending.operationId}`);
    await flush();
    assert.equal(messages.at(-1), "仅可在原连接、会话和实例恢复明确拒绝或确认未上传的内存原稿。");
    assert.equal(composer.current.isEmpty, true);
    assert.equal(closed.length, 0);

    state.sessionId = "S";
    daemon.durableInputs = reopened;
    hook().command(`/queue restore ${pending.operationId}`);
    await flush();
    assert.match(messages.at(-1), /原稿.*保留|原稿未明确拒绝/u);
    assert.equal(composer.current.isEmpty, true);

    state.evidence = "unknown";
    await original.submit(
      owner,
      { text: "second original" },
      () => {},
      () => {},
    );
    const unknown = original.list().at(-1);
    assert.equal(unknown.phase, "unconfirmed");
    assert.equal((await original.readSaved(unknown.operationId)).recordedPhase, "attempted");
    hook().command(`/queue restore ${unknown.operationId}`);
    await flush();
    assert.match(messages.at(-1), /原稿.*保留|原稿未明确拒绝/u);

    // Deliberately construct the old v1 refused+attempted RAM shape, without inventing a close ACK.
    const legacy = outbox.rows.get(pending.operationId);
    legacy.phase = "refused";
    legacy.refusal = "rejected";
    hook().command(`/queue restore ${pending.operationId}`);
    await flush();
    assert.match(messages.at(-1), /原稿.*保留|上传关闭证据不可用/u);
    assert.equal(composer.current.isEmpty, true);
    assert.equal(closed.length, 0);
    assert.equal(sent.length, 2, "No recovery path automatically resends");
  } finally {
    await original.close();
    await reopened.close();
  }
});

test("S5c3de TUI recovers only a sealed original, preserves the strictest ceiling and never sends automatically", async () => {
  const f = await fixture(),
    outbox = new f.RamOutbox(),
    durable = new f.TuiQueueSubmissions(outbox);
  const previous = f.queuedInputSnapshotSchema.parse({
    sessionId: "S",
    inputId: uuid(98101),
    submissionId: uuid(98102),
    revision: 1,
    mode: "queue",
    source: "cli",
    delivery: "queued",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "plan",
    contentSha256: digest(Buffer.from("RAM previous")),
    contentBytes: 12,
    textBytes: 12,
    imageCount: 0,
    fileCount: 0,
    preview: "RAM previous",
    createdAt: 1000,
    updatedAt: 1000,
  });
  const body = {
    text: "original @keep.txt",
    intent: "message",
    permissionCeiling: "full",
    images: [{ mime: "image/png", dataB64: "iVBORw==" }],
    files: [{ path: "keep.txt" }],
  };
  const envelope = {
    version: 1,
    sessionId: "S",
    instanceId: "RAM-tui",
    operationId: uuid(98103),
    inputId: previous.inputId,
    submissionId: uuid(98104),
    revision: 2,
    body,
    mode: "queue",
    edit: { input: previous, queueVersion: 7 },
    workspaceRoot: f.ramWorkspace,
    createdAt: 1000,
  };
  const target = {
    kind: "edit",
    sessionId: "S",
    inputId: envelope.inputId,
    operationId: envelope.operationId,
    submissionId: envelope.submissionId,
    expectedRevision: previous.revision,
    expectedQueueVersion: envelope.edit.queueVersion,
  };
  const draft = outbox.create(envelope);
  await draft.ready;
  await draft.attempted(target, { ...body, permissionCeiling: "confirm" });
  const attempt = outbox.rows.get(envelope.operationId).attempt;
  const recordedEnvelope = {
    ...envelope,
    operationId: uuid(98105),
    submissionId: uuid(98106),
  };
  const recordedTarget = {
    ...target,
    operationId: recordedEnvelope.operationId,
    submissionId: recordedEnvelope.submissionId,
  };
  const recordedDraft = outbox.create(recordedEnvelope);
  await recordedDraft.ready;
  await recordedDraft.attempted(recordedTarget, { ...body, permissionCeiling: "confirm" });
  const recordedAttempt = outbox.rows.get(recordedEnvelope.operationId).attempt;
  const receipt = {
    operationId: recordedEnvelope.operationId,
    queueVersion: 8,
    input: {
      ...plain(previous),
      revision: 2,
      submissionId: recordedEnvelope.submissionId,
      permissionCeiling: "plan",
      contentSha256: recordedAttempt.contentSha256,
      contentBytes: recordedAttempt.contentBytes,
      textBytes: Buffer.byteLength(body.text),
      imageCount: 1,
      fileCount: 1,
      preview: body.text,
    },
  };
  const calls = [],
    claims = [],
    messages = [];
  const state = {
    sessionId: "S",
    instanceId: "RAM-tui",
    workspaceRoot: f.ramWorkspace,
    behavior: "unknown",
    current: true,
  };
  const delayed = gate();
  const pair = {
    client: {
      supported: true,
      interactive: true,
      async recoverUpload(input) {
        calls.push(plain(input));
        if (state.behavior === "unknown") throw new Error("RAM recovery reply unknown");
        if (state.behavior === "delayed") return delayed.promise;
        if (state.behavior === "recorded")
          return { version: 1, ...input, status: "recorded", receipt };
        return { version: 1, ...input, status: "sealed" };
      },
    },
    body: {
      async send() {
        assert.fail("Restoring an original must not send it");
      },
    },
  };
  const observer = {
    pair,
    get sessionId() {
      return state.sessionId;
    },
    get instanceId() {
      return state.instanceId;
    },
    get current() {
      return state.current;
    },
    async claim(permissionCeiling) {
      claims.push(permissionCeiling);
      return { sessionId: state.sessionId, permissionCeiling };
    },
  };
  const composer = { current: new f.Composer() },
    generation = { current: 0 },
    cells = [];
  const images = {
    images: [],
    capturing: false,
    installRecovered(value) {
      this.images = value;
    },
  };
  const daemon = {
    workspaceRoot: () => state.workspaceRoot,
    state: { permissionMode: "full" },
    inputQueue: { capture: () => observer },
    durableInputs: durable,
  };
  const hook = () =>
    f.render(cells, () =>
      f.useQueueOriginals(
        daemon,
        composer,
        images,
        generation,
        (message) => messages.push(message),
        () => {},
        () => {},
        () => () => true,
      ),
    );
  try {
    state.instanceId = "replacement-instance";
    hook().command(`/queue restore ${envelope.operationId}`);
    await flush();
    assert.equal(calls.length, 0, "A different daemon cannot restore the old attempted upload");
    assert.equal(composer.current.isEmpty, true);
    assert.equal(outbox.rows.get(envelope.operationId).phase, "attempted");
    state.instanceId = "RAM-tui";
    state.sessionId = "other";
    hook().command(`/queue restore ${envelope.operationId}`);
    await flush();
    assert.equal(calls.length, 0, "An attempted upload cannot be rebound to a new session");
    state.sessionId = "S";

    state.behavior = "recorded";
    hook().command(`/queue restore ${recordedEnvelope.operationId}`);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(outbox.rows.has(recordedEnvelope.operationId), false);
    assert.equal(
      composer.current.isEmpty,
      true,
      "An accepted original is never restored or resent",
    );
    assert.ok(messages.some((message) => message.includes("原输入已有后台受理回执")));

    state.behavior = "unknown";
    hook().command(`/queue restore ${envelope.operationId}`);
    await flush();
    assert.equal(calls.length, 2);
    assert.equal(composer.current.isEmpty, true, "An unknown response retains the original");
    assert.equal(outbox.rows.get(envelope.operationId).phase, "attempted");
    assert.equal(claims.at(-1), "plan");
    assert.deepEqual(calls.at(-1), {
      instanceId: "RAM-tui",
      target: plain(target),
      bytes: attempt.contentBytes,
      sha256: attempt.contentSha256,
    });

    state.behavior = "delayed";
    hook().command(`/queue restore ${envelope.operationId}`);
    await flush();
    assert.equal(calls.length, 3);
    composer.current.insert("user is typing a new draft");
    generation.current++;
    delayed.resolve({ version: 1, ...calls.at(-1), status: "sealed" });
    await flush();
    assert.equal(composer.current.text, "user is typing a new draft");
    assert.equal(outbox.rows.get(envelope.operationId).phase, "attempted");
    assert.equal(images.images.length, 0);

    composer.current.clear();
    generation.current++;
    state.behavior = "sealed";
    hook().command(`/queue restore ${envelope.operationId}`);
    await flush();
    const restored = hook().restored;
    assert.ok(restored);
    assert.equal(composer.current.text, body.text);
    assert.deepEqual(plain(restored.body.files), body.files);
    assert.equal(images.images[0].dataB64, body.images[0].dataB64);
    assert.equal(restored.body.permissionCeiling, "plan");
    assert.equal(restored.edit.input.inputId, previous.inputId);
    assert.equal(restored.edit.input.revision, previous.revision);
    assert.equal(restored.edit.queueVersion, 7);
    assert.equal(restored.delivery.mode, "queue");
    assert.equal(outbox.rows.get(envelope.operationId).phase, "attempted");
    assert.ok(messages.some((message) => message.includes("尚未发送")));
  } finally {
    await durable.close();
  }
});

test("S5c3de TUI preserves full edits, closes only rejected uploads explicitly and retains cross-page original move ownership", async () => {
  const f = await fixture(),
    durable = new f.TuiQueueSubmissions();
  const messages = [],
    sent = [],
    closed = [],
    moves = [],
    receipts = new Map(),
    sends = [];
  const body = {
    text: "original init body",
    intent: "message",
    operation: { kind: "init" },
    images: [{ mime: "image/png", dataB64: "iVBORw==" }],
    files: [{ path: "keep.txt" }, { path: "remove.txt" }],
    permissionCeiling: "confirm",
  };
  const encoded = Buffer.from(JSON.stringify(body));
  let input = f.queuedInputSnapshotSchema.parse({
    sessionId: "S",
    inputId: uuid(8101),
    submissionId: uuid(8102),
    revision: 2,
    mode: "queue",
    source: "cli",
    delivery: "paused",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "confirm",
    contentSha256: digest(encoded),
    contentBytes: encoded.length,
    textBytes: Buffer.byteLength(body.text),
    imageCount: 1,
    fileCount: 2,
    preview: body.text,
    createdAt: 1000,
    updatedAt: 1000,
  });
  const state = { version: 7, current: true, closeFailure: true, metadata: input, loseMove: true };
  const pair = {
    client: {
      supported: true,
      interactive: true,
      async claim(params) {
        return f.sessionClaimInputControlResponseSchema.parse(params);
      },
      async list() {
        assert.equal(sent.length, 2, "Only the explicit copied new message reads a fresh version");
        return f.sessionInputListResponseSchema.parse({ queueVersion: state.version, data: [] });
      },
      async activity() {
        return f.sessionActivityResponseSchema.parse({
          sessionId: "S",
          queueVersion: state.version,
          guidanceOpen: true,
          activity: {
            sessionId: "S",
            kind: "message",
            origin: "session",
            phase: "running",
            identity: { sessionId: "S", taskId: "old-task", agentId: "old-ant", generation: 1 },
          },
        });
      },
      async get(params) {
        if (params.view === "metadata")
          return f.sessionInputGetResponseSchema.parse({
            view: "metadata",
            input: state.metadata,
            queueVersion: state.version,
          });
        assert.equal(params.view, "operation");
        return f.sessionInputGetResponseSchema.parse({
          view: "operation",
          sessionId: "S",
          operationId: params.operationId,
          result: { status: "recorded", receipt: receipts.get(params.operationId) },
        });
      },
      async uploadClose(operationId) {
        assert.ok(closed.length < 3);
        closed.push(operationId);
        if (state.closeFailure) throw new Error("RAM original close reply unknown");
      },
      async manage(kind, raw) {
        assert.equal(kind, "move");
        const command = f.sessionInputMoveParamsSchema.parse(raw);
        assert.ok(moves.length < 2);
        moves.push(plain(command));
        const receipt = f.sessionQueueMutationResponseSchema.parse({
          operationId: command.operationId,
          queueVersion: ++state.version,
          input,
        });
        receipts.set(command.operationId, receipt);
        if (state.loseMove)
          throw new f.SessionQueueClientError("unknown", command, new Error("RAM move ACK lost"));
        return receipt;
      },
    },
    body: {
      async read(snapshot) {
        assert.equal(snapshot.inputId, input.inputId);
        return f.queuedInputBodySchema.parse(body);
      },
      async send(raw, value) {
        const target = f.queueUploadTargetSchema.parse(raw),
          packet = f.queuedInputBodySchema.parse(value);
        const packetBytes = Buffer.from(JSON.stringify(packet));
        const content = {
          contentSha256: digest(packetBytes),
          contentBytes: packetBytes.length,
          textBytes: Buffer.byteLength(packet.text),
          imageCount: packet.images?.length ?? 0,
          fileCount: packet.files?.length ?? 0,
          preview: packet.text,
        };
        if (target.kind === "submit") {
          assert.equal(sent.length, 2);
          assert.equal(target.command.mode, "queue");
          assert.equal(target.command.expectedQueueVersion, state.version);
          assert.equal(packet.operation, undefined);
          assert.equal(packet.intent, "message");
          sent.push({ target: plain(target), body: plain(packet) });
          return f.sessionQueueMutationResponseSchema.parse({
            operationId: target.command.operationId,
            queueVersion: ++state.version,
            input: {
              ...input,
              inputId: target.command.inputId,
              submissionId: target.command.submissionId,
              revision: 1,
              delivery: "paused",
              physicalState: "none",
              ...content,
            },
          });
        }
        assert.equal(target.kind, "edit");
        assert.equal(target.inputId, input.inputId);
        assert.equal(target.expectedRevision, 2);
        assert.equal(target.expectedQueueVersion, state.version);
        assert.ok(sent.length < 2);
        sent.push({ target: plain(target), body: plain(packet) });
        const opened = {
          state: "opened",
          sessionId: target.sessionId,
          inputId: target.inputId,
          operationId: target.operationId,
          submissionId: target.submissionId,
          transferId: target.operationId,
          bytes: packetBytes.length,
          sha256: digest(packetBytes),
          offset: 0,
        };
        if (sent.length === 1)
          throw new f.SessionQueueClientError(
            "rejected",
            target,
            new Error("RAM strict CAS proof"),
            opened,
          );
        input = f.queuedInputSnapshotSchema.parse({
          ...input,
          revision: 3,
          submissionId: target.submissionId,
          ...content,
        });
        state.metadata = input;
        const receipt = f.sessionQueueMutationResponseSchema.parse({
          operationId: target.operationId,
          queueVersion: ++state.version,
          input,
        });
        receipts.set(target.operationId, receipt);
        throw new f.SessionQueueClientError(
          "unknown",
          target,
          new Error("RAM committed edit ACK lost"),
          opened,
        );
      },
    },
  };
  const client = { connected: true, instanceId: "RAM-tui", inputQueue: pair },
    owner = {
      client,
      pair,
      sessionId: "S",
      permissionMode: "confirm",
      workspaceRoot: f.ramWorkspace,
      current: () => state.current,
    };
  const observer = {
    pair,
    sessionId: "S",
    instanceId: "RAM-tui",
    get current() {
      return state.current;
    },
    async claim(ceiling) {
      return pair.client.claim({ sessionId: "S", permissionCeiling: ceiling });
    },
    async refresh() {},
    async nextPage() {},
  };
  const composerRef = { current: new f.Composer() },
    generation = { current: 0 },
    imageDraft = {
      images: [],
      capturing: false,
      update(images) {
        this.images = images;
      },
      installRecovered(images) {
        assert.equal(this.capturing, false);
        this.update(images);
        assert.equal(this.images, images);
      },
      reset() {
        this.images = [];
      },
    };
  const daemon = {
    workspaceRoot: () => f.ramWorkspace,
    computer: {
      submission: () => undefined,
      handedOff(_draft, proof) {
        assert.equal(proof, undefined);
      },
    },
    state: { status: "connected", sessionId: "S", permissionMode: "confirm" },
    inputQueue: {
      supported: true,
      capture: () => observer,
      state: {
        phase: "ready",
        sessionId: "S",
        page: { queueVersion: state.version, data: [input] },
      },
      check: (queue, operationId) => queue.check(client, "S", operationId, () => state.current),
    },
    durableInputs: durable,
    submit(text, images, accepted, intent, feedback, files, operation, delivery, edit) {
      const action = durable.submit(
        owner,
        {
          text,
          intent,
          ...(images ? { images } : {}),
          ...(files ? { files } : {}),
          ...(operation ? { operation } : {}),
        },
        feedback,
        accepted,
        delivery,
        edit,
      );
      sends.push(action);
      return action;
    },
    submitParallel() {
      assert.fail("Editing an original input cannot create a parallel root");
    },
  };
  const hookCells = [],
    modeCells = [],
    draftCells = [],
    report = (message) => messages.push(message);
  const mode = () =>
    f.render(modeCells, () => f.useQueueMode(daemon, composerRef, report, generation));
  const hook = () => {
    const ordinaryMessage = mode().ordinaryMessage;
    return f.render(hookCells, () =>
      f.useQueueOriginals(
        daemon,
        composerRef,
        imageDraft,
        generation,
        report,
        ordinaryMessage,
        () => {},
        () => () => true,
      ),
    );
  };
  const panel = new f.QueuePanel(() => {}, report);
  let originals = hook();
  panel.bindEditor(originals.edit);
  panel.open(daemon);
  await panel.readBody();
  assert.equal(panel.state.content.body.text, body.text);
  assert.deepEqual(plain(panel.state.content.body.files), body.files);
  await panel.edit();
  originals = hook();
  assert.equal(panel.state.open, false);
  assert.equal(originals.restored.edit.input.revision, 2);
  assert.equal(composerRef.current.text, body.text);
  assert.equal(imageDraft.images[0].dataB64, body.images[0].dataB64);
  state.metadata = { ...input, revision: 3 };
  state.version = 8;
  originals.rebase();
  await flush();
  originals = hook();
  assert.equal(originals.restored.edit.input.revision, 2);
  assert.equal(originals.restored.edit.queueVersion, 7);
  assert.ok(messages.some((message) => message.includes("原正文修订已变化")));
  state.metadata = input;
  originals.rebase();
  await flush();
  originals = hook();
  assert.equal(originals.restored.edit.queueVersion, 8);
  originals.removeFile();
  originals = hook();
  assert.deepEqual(plain(originals.restored.body.files), [{ path: "keep.txt" }]);
  composerRef.current.clear();
  composerRef.current.insert("edited init body");
  generation.current++;
  const submitDraft = () => {
    const currentOriginals = hook(),
      delivery = mode().delivery;
    f.render(draftCells, () =>
      f.useDaemonDraft({
        daemon,
        composerRef,
        pendingImages: imageDraft.images,
        clearImages: (owned) => {
          imageDraft.images = imageDraft.images.filter((image) => !owned.includes(image));
        },
        draftGenerationRef: generation,
        capturing: false,
        addMessage: report,
        delivery,
        restored: currentOriginals.restored,
        newDraft: currentOriginals.newDraft,
      }),
    )();
  };
  submitDraft();
  await sends.at(-1);
  originals = hook();
  const refused = durable.list().at(-1);
  assert.equal(refused.phase, "unconfirmed");
  assert.equal(refused.pendingUploadClose, true);
  assert.equal((await durable.readSaved(refused.operationId)).status, "unknown");
  assert.equal(originals.restored, undefined);
  assert.equal(composerRef.current.text, "");
  assert.deepEqual(sent[0].body, {
    ...body,
    text: "edited init body",
    files: [{ path: "keep.txt" }],
  });
  assert.throws(
    () =>
      durable.restore(
        refused.operationId,
        {
          pair,
          sessionId: "S",
          instanceId: "RAM-tui",
          current: () => state.current,
        },
        () => assert.fail("Must close original upload first"),
      ),
    /原稿并未确认拒绝/,
  );
  assert.equal(closed.length, 0);
  originals.command(`/queue restore ${refused.operationId}`);
  await flush();
  originals = hook();
  assert.equal(originals.restored, undefined);
  assert.equal(durable.original(refused.operationId).text, "edited init body");
  assert.equal((await durable.readSaved(refused.operationId)).status, "unknown");
  assert.ok(
    f.ramFsCalls.some(
      ({ operation, value }) =>
        operation === "lstat" && value === path.join(f.ramWorkspace, "keep.txt"),
    ),
    "Pending file references are checked against the original workspace before close",
  );
  assert.deepEqual(closed, [refused.operationId]);
  state.closeFailure = false;
  originals.command(`/queue restore ${refused.operationId}`);
  await flush();
  originals = hook();
  assert.deepEqual(closed, [refused.operationId, refused.operationId]);
  assert.equal(durable.original(refused.operationId), undefined);
  assert.equal(durable.list().at(-1).phase, "transferred");
  assert.equal((await durable.readSaved(refused.operationId)).status, "refused");
  assert.equal(originals.restored.edit.input.revision, 2);
  assert.equal(originals.restored.body.operation.kind, "init");
  assert.equal(composerRef.current.text, "edited init body");
  assert.equal(imageDraft.images.length, 1);
  submitDraft();
  await sends.at(-1);
  const unknown = durable.list().at(-1);
  assert.equal(unknown.phase, "unconfirmed");
  assert.notEqual(unknown.operationId, refused.operationId);
  assert.notEqual(unknown.submissionId, refused.submissionId);
  assert.equal(unknown.inputId, refused.inputId);
  assert.equal(unknown.revision, 3);
  await assert.rejects(
    durable.releaseUpload(unknown.operationId, {
      pair,
      sessionId: "S",
      instanceId: "RAM-tui",
      permissionMode: "confirm",
      current: () => true,
    }),
    /仅可在原连接、会话和实例恢复/,
  );
  assert.equal(closed.length, 2);
  await durable.check(client, "S", unknown.operationId, () => true);
  assert.equal(durable.list().at(-1).phase, "accepted");
  assert.equal(durable.original(unknown.operationId), undefined);
  assert.equal(sent.length, 2);

  const target = {
    ...input,
    inputId: uuid(8201),
    submissionId: uuid(8202),
    preview: "page-two target",
  };
  const page = (data, version = state.version) => ({
    phase: "ready",
    sessionId: "S",
    page: { queueVersion: version, data },
  });
  daemon.inputQueue.state = page([input]);
  panel.open(daemon);
  panel.markMove();
  assert.equal(panel.state.moving.inputId, input.inputId);
  panel.sync(page([target], state.version + 1));
  assert.equal(
    panel.state.moving,
    undefined,
    "A changed queue version cannot silently rebase a cross-page move",
  );
  panel.sync(page([input]));
  panel.markMove();
  panel.sync(page([target]));
  await panel.manage("before");
  assert.equal(moves.length, 1);
  assert.equal(moves[0].inputId, input.inputId);
  assert.equal(moves[0].beforeInputId, target.inputId);
  assert.equal(moves[0].expectedRevision, 3);
  assert.ok(panel.pending(input.inputId));
  panel.sync(page([input]));
  await panel.check();
  assert.equal(panel.pending(input.inputId), undefined);
  assert.equal(moves.length, 1, "Original move query does not repeat the mutation");
  panel.markMove();
  state.current = false;
  panel.sync(page([target]));
  assert.equal(panel.state.moving, undefined);
  assert.equal(panel.state.value.phase, "disconnected");
  state.current = true;
  composerRef.current.clear();
  composerRef.current.insert("/queue mode steer");
  generation.current += 1;
  mode().command("/queue mode steer");
  await flush();
  assert.equal(mode().delivery.mode, "steer");
  input = f.queuedInputSnapshotSchema.parse({
    ...input,
    delivery: "withdrawn",
    physicalState: "settled",
  });
  daemon.inputQueue.state = page([input]);
  panel.open(daemon);
  panel.bindEditor(hook().edit);
  await panel.copy();
  originals = hook();
  assert.equal(originals.restored.copied, true);
  assert.equal(originals.restored.edit, undefined);
  assert.equal(originals.restored.body.operation, undefined);
  assert.equal(originals.restored.body.intent, "message");
  assert.equal(composerRef.current.text, body.text);
  assert.deepEqual(plain(originals.restored.body.files), body.files);
  assert.equal(imageDraft.images[0].dataB64, body.images[0].dataB64);
  assert.equal(
    mode().delivery.mode,
    "queue",
    "Explicit copy does not inherit a selected old task target",
  );
  submitDraft();
  await sends.at(-1);
  const copy = durable.list().at(-1);
  assert.equal(copy.phase, "accepted");
  assert.equal(copy.mode, "queue");
  assert.equal(copy.revision, 1);
  assert.notEqual(copy.inputId, input.inputId);
  assert.notEqual(copy.submissionId, input.submissionId);
  assert.equal(sent.length, 3);
  assert.ok(messages.length < 40);
  panel.close(); // Only RAM metadata is released; no product shutdown or external IO.
});
