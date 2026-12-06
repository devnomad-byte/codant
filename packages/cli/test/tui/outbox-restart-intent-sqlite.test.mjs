// Real SQLite worker and real Ink recovery/sending hooks. Session and transport are RAM ports.
// A fresh private fixture is retained; no daemon, model, network or child process is started.
// SQLite may remove its own transaction journal inside the fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createElement } from "react";
import { render, Text } from "ink";
import { SqliteOutbox } from "@codant/api/sqlite-outbox";

import { Composer } from "../../dist/tui/composer.js";
import { useDaemonDraft } from "../../dist/tui/daemon-draft.js";
import { useDaemonMessages } from "../../dist/tui/daemon-messages.js";
import { useDaemonParallelSubmit } from "../../dist/tui/daemon-parallel-submit.js";
import { useDaemonSender } from "../../dist/tui/daemon-sender.js";
import { useDaemonInitSubmit } from "../../dist/tui/daemon-sessions.js";
import { ImageDraft } from "../../dist/tui/image-draft.js";
import { useQueueOriginals } from "../../dist/tui/queue-originals.js";

const configured = process.env.CODANT_OUTBOX_TEST_ROOT;
const pathKey = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(check, label) {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (check()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

class CapturedTty extends Writable {
  isTTY = true;
  columns = 200;
  rows = 40;
  chunks = [];

  _write(chunk, _encoding, done) {
    this.chunks.push(Buffer.from(chunk));
    done();
  }

  latest() {
    return stripVTControlCharacters(
      this.chunks
        .map((chunk) => chunk.toString("utf8"))
        .findLast((chunk) => stripVTControlCharacters(chunk).trim()) ?? "",
    );
  }
}

async function mount(root, sessionId, target, sent, harness = {}) {
  const outbox = new SqliteOutbox(root);
  const pair = {
    client: {
      supported: true,
      interactive: true,
      async claim(input) {
        return harness.claim?.(input);
      },
      ...(harness.recoverUpload === undefined ? {} : { recoverUpload: harness.recoverUpload }),
      async list() {
        return { queueVersion: 0 };
      },
      async activity() {
        return {
          sessionId,
          queueVersion: 0,
          activity: {
            sessionId,
            kind: "message",
            origin: "session",
            phase: "running",
            identity: target,
          },
          guidanceOpen: true,
        };
      },
    },
    body: {
      async send(command, body) {
        sent.push({ command, body });
        throw new Error("Controlled in-memory transport outcome is unknown");
      },
    },
  };
  const client = {
    connected: true,
    instanceId: harness.instanceId ?? "fixture-daemon-after-restart",
    supportsSubmissions: true,
    supportsImageInput: true,
    supportsFileInput: true,
    supportsInit: true,
    inputQueue: pair,
    scheduler: {
      status: async () => ({ enabled: true, maxParallelAnts: 2, stopped: false, failed: false }),
    },
  };
  const refs = {
    clientRef: { current: client },
    sessionIdRef: { current: sessionId },
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: false },
    activeTurnRef: { current: undefined },
    finishedTurnsRef: { current: new Set() },
    compactingRef: { current: false },
    renderedTurnRef: { current: undefined },
    onEventRef: { current: () => {} },
    workspaceBindingRef: { current: { root, current: () => true } },
  };
  const options = {
    ...refs,
    outbox,
    permissionMode: "full",
    setBusy: () => {},
    flushDelta: () => {},
    updateState: () => {},
  };
  const composerRef = { current: new Composer() };
  const generation = { current: 0 };
  const images = new ImageDraft(
    { drain: async () => [], hasActiveWork: false },
    () => {},
    () => {},
  );
  const actions = [];
  let screen;

  function Probe() {
    const messages = useDaemonMessages();
    refs.onEventRef.current = messages.onDaemonEvent;
    const sender = useDaemonSender(options);
    const initializeSession = async () => ({ client, sessionId });
    const initialized = useDaemonInitSubmit({
      ...refs,
      initializeSession,
      initialSessionOwner: () => () => true,
      sessionOwner: () => ({ owner: client, isCurrent: () => true }),
      submit: sender.submit,
    });
    const parallel = useDaemonParallelSubmit({ ...refs, initializeSession, submit: initialized });
    const track = (action) => {
      actions.push(action);
      void action.catch(() => {});
      return action;
    };
    const observer = {
      pair,
      sessionId,
      instanceId: client.instanceId,
      current: true,
      claim: (permissionCeiling) => pair.client.claim({ sessionId, permissionCeiling }),
    };
    const daemon = {
      workspaceRoot: () => root,
      state: { status: "connected", sessionId, permissionMode: "full" },
      durableInputs: sender.durableInputs,
      computer: { submission: () => undefined, handedOff: () => {} },
      inputQueue: { supported: true, capture: () => observer },
      submit: (...args) => track(initialized(...args)),
      submitParallel: (...args) => track(parallel(...args)),
    };
    const originals = useQueueOriginals(
      daemon,
      composerRef,
      images,
      generation,
      messages.addMessage,
      () => {},
      messages.onDaemonEvent,
      messages.captureScene,
    );
    const submit = useDaemonDraft({
      daemon,
      composerRef,
      pendingImages: images.images,
      clearImages: (parts) => images.consume(parts),
      draftGenerationRef: generation,
      capturing: false,
      addMessage: messages.addMessage,
      delivery: { mode: "queue" },
      restored: originals.restored,
      newDraft: originals.newDraft,
    });
    screen = { originals, submit, sender, messages };
    return createElement(
      Text,
      null,
      [
        `正文：${composerRef.current.text}`,
        originals.label ?? "",
        ...messages.messages.map((message) => message.text),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  const input = new PassThrough();
  Object.assign(input, { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const output = new CapturedTty();
  const errors = new CapturedTty();
  const closed = [input, output, errors].map(
    (stream) => new Promise((done) => stream.once("close", done)),
  );
  let app;
  let exited;
  const close = async () => {
    const failures = [];
    const settle = async (operation) => {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
      }
    };
    refs.clientRef.current = undefined;
    await settle(() => Promise.all(actions));
    await settle(() => (screen === undefined ? outbox.close() : screen.sender.closeInputs()));
    await settle(() => app?.unmount());
    if (exited !== undefined) await settle(() => exited);
    await settle(() => images.drain());
    input.destroy();
    output.destroy();
    errors.destroy();
    await settle(() => Promise.all(closed));
    if (failures.length > 0) throw new AggregateError(failures, "Fixture resources did not close");
  };
  try {
    app = render(createElement(Probe), {
      stdin: input,
      stdout: output,
      stderr: errors,
      debug: true,
      interactive: false,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    exited = app.waitUntilExit();
    void exited.catch(() => {});
    await waitFor(() => screen !== undefined, "Ink mount");
    return {
      get screen() {
        return screen;
      },
      composerRef,
      generation,
      output,
      actions,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (failure) {
      throw new AggregateError([error, failure], "Ink mount and fixture closure failed");
    }
    throw error;
  }
}

test(
  "SQLite restart restores parallel target and init through the actual Ink submission hooks",
  {
    skip: configured === undefined ? "CODANT_OUTBOX_TEST_ROOT is required" : false,
    timeout: 40_000,
  },
  async (t) => {
    assert.ok(configured);
    const parent = realpathSync(resolve(configured));
    const parentFacts = lstatSync(parent);
    assert.ok(parentFacts.isDirectory() && !parentFacts.isSymbolicLink());
    for (const variable of ["TEMP", "TMP", "TMPDIR"]) {
      assert.ok(process.env[variable], `${variable} must point to the private fixture parent`);
      assert.equal(pathKey(realpathSync(resolve(process.env[variable]))), pathKey(parent));
    }
    const root = mkdtempSync(join(parent, "codant-ddd33-intent-"));
    assert.equal(pathKey(realpathSync(root)), pathKey(root));
    assert.equal(pathKey(dirname(root)), pathKey(parent));
    assert.ok(basename(root).startsWith("codant-ddd33-intent-"));
    writeFileSync(join(root, "reference.txt"), "fictional fixture reference\n", { flag: "wx" });
    t.diagnostic(`Retained SQLite fixture: ${root}`);

    const sessionId = "fixture-session";
    const target = { sessionId, taskId: "fixture-task", agentId: "fixture-worker", generation: 7 };
    const files = [{ path: "reference.txt" }];
    const images = [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }];
    const cases = [
      {
        body: { text: "并行原稿", intent: "parallel", permissionCeiling: "plan", files, images },
        mode: "interrupt-send",
        target,
        expectedLabel:
          "草稿上限 plan · 恢复稿·interrupt-send · parallel Task fixture-task · 蚁 fixture-worker · 世代7（原目标状态待确认） · 文件1 · Ctrl+T切换发送方式 · Ctrl+F移除文件",
      },
      {
        body: {
          text: "初始化原稿",
          intent: "message",
          operation: { kind: "init" },
          permissionCeiling: "plan",
          files,
          images,
        },
        mode: "queue",
        expectedLabel:
          "草稿上限 plan · 恢复稿·queue · message/init · 文件1 · Ctrl+T切换发送方式 · Ctrl+F移除文件",
      },
    ];
    const originals = cases.map((item) => ({
      version: 1,
      sessionId,
      instanceId: "fixture-daemon-before-restart",
      operationId: randomUUID(),
      inputId: randomUUID(),
      submissionId: randomUUID(),
      revision: 1,
      body: item.body,
      workspaceRoot: root,
      mode: item.mode,
      ...(item.target === undefined ? {} : { target: item.target }),
      createdAt: 1,
    }));
    const seed = new SqliteOutbox(root);
    try {
      for (const original of originals) {
        const draft = seed.create(original);
        await draft.ready;
        await draft.notSent();
      }
    } finally {
      await seed.close();
    }

    const sent = [];
    for (let index = 0; index < cases.length; index++) {
      const item = cases[index];
      const original = originals[index];
      const app = await mount(root, sessionId, target, sent);
      try {
        const saved = await app.screen.sender.durableInputs.readSaved(original.operationId);
        assert.equal(saved.status, "refused");
        assert.equal(saved.refusal, "not_sent");
        assert.equal(saved.attempt, undefined);
        assert.deepEqual(saved.envelope.body, item.body);

        const before = sent.length;
        const command = `/queue restore ${original.operationId}`;
        app.composerRef.current.insert(command);
        app.generation.current++;
        assert.equal(app.screen.originals.command(command), true);
        await waitFor(
          () => app.screen.originals.restored?.operationId === original.operationId,
          "draft restore",
        );
        assert.equal(sent.length, before, "Restoring a draft must not transmit it");
        assert.equal(app.composerRef.current.text, item.body.text);
        assert.deepEqual(app.screen.originals.restored.body, item.body);
        assert.equal(app.screen.originals.restored.delivery.mode, item.mode);
        if (item.target !== undefined)
          assert.deepEqual(app.screen.originals.restored.delivery.target, item.target);
        await waitFor(
          () => app.output.latest().includes(item.expectedLabel),
          "rendered recovery label",
        );
        assert.ok(app.output.latest().includes(item.expectedLabel));

        app.screen.submit();
        await waitFor(() => sent.length === before + 1, "explicit submission");
        await Promise.all(app.actions);
        const actual = sent.at(-1);
        assert.equal(actual.command.kind, "submit");
        assert.equal(actual.command.command.sessionId, sessionId);
        assert.equal(actual.command.command.mode, item.mode);
        assert.notEqual(actual.command.command.operationId, original.operationId);
        assert.notEqual(actual.command.command.inputId, original.inputId);
        assert.notEqual(actual.command.command.submissionId, original.submissionId);
        if (item.target !== undefined) assert.deepEqual(actual.command.command.target, item.target);
        assert.deepEqual(actual.body, item.body);
        assert.equal(actual.body.permissionCeiling, "plan");
        assert.equal(sent.length, before + 1);
      } finally {
        await app.close();
      }
    }
  },
);

test(
  "SQLite attempted draft recovers through an explicit same-daemon barrier in actual Ink",
  {
    skip: configured === undefined ? "CODANT_OUTBOX_TEST_ROOT is required" : false,
    timeout: 40_000,
  },
  async (t) => {
    assert.ok(configured);
    const parent = realpathSync(resolve(configured));
    const parentFacts = lstatSync(parent);
    assert.ok(parentFacts.isDirectory() && !parentFacts.isSymbolicLink());
    for (const variable of ["TEMP", "TMP", "TMPDIR"]) {
      assert.ok(process.env[variable]);
      assert.equal(pathKey(realpathSync(resolve(process.env[variable]))), pathKey(parent));
    }
    const root = mkdtempSync(join(parent, "codant-ddd33-attempt-"));
    assert.equal(pathKey(realpathSync(root)), pathKey(root));
    assert.equal(pathKey(dirname(root)), pathKey(parent));
    writeFileSync(join(root, "reference.txt"), "fictional fixture reference\n", { flag: "wx" });
    t.diagnostic(`Retained SQLite fixture: ${root}`);

    const sessionId = "fixture-session";
    const instanceId = "fixture-same-daemon";
    const target = { sessionId, taskId: "fixture-task", agentId: "fixture-worker", generation: 7 };
    const body = {
      text: "等待恢复的并行原稿",
      intent: "parallel",
      permissionCeiling: "auto",
      files: [{ path: "reference.txt" }],
      images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
    };
    const original = {
      version: 1,
      sessionId,
      instanceId,
      operationId: randomUUID(),
      inputId: randomUUID(),
      submissionId: randomUUID(),
      revision: 1,
      body,
      workspaceRoot: root,
      mode: "queue",
      createdAt: 1,
    };
    const originalTarget = {
      kind: "submit",
      command: {
        sessionId,
        inputId: original.inputId,
        operationId: original.operationId,
        submissionId: original.submissionId,
        expectedQueueVersion: 0,
        revision: 1,
        mode: "queue",
      },
    };
    const seed = new SqliteOutbox(root);
    try {
      const draft = seed.create(original);
      await draft.ready;
      await draft.attempted(originalTarget, { ...body, permissionCeiling: "plan" });
    } finally {
      await seed.close();
    }

    const sent = [];
    const recoveryRequests = [];
    const app = await mount(root, sessionId, target, sent, {
      instanceId,
      claim(input) {
        assert.equal(input.sessionId, sessionId);
        return { sessionId, permissionCeiling: "plan" };
      },
      async recoverUpload(input) {
        recoveryRequests.push(input);
        assert.equal(input.instanceId, instanceId);
        assert.deepEqual(input.target, originalTarget);
        return { version: 1, ...input, status: "sealed" };
      },
    });
    try {
      const saved = await app.screen.sender.durableInputs.readSaved(original.operationId);
      assert.equal(saved.status, "unknown");
      assert.equal(saved.recordedPhase, "attempted");
      assert.equal(saved.attempt.permissionCeiling, "plan");
      const command = `/queue restore ${original.operationId}`;
      app.composerRef.current.insert(command);
      app.generation.current++;
      assert.equal(app.screen.originals.command(command), true);
      await waitFor(
        () => app.screen.originals.restored?.operationId === original.operationId,
        "explicit attempted draft recovery",
      );
      assert.equal(recoveryRequests.length, 1);
      assert.equal(sent.length, 0, "Recovering an attempted draft must never transmit it");
      assert.equal(app.composerRef.current.text, body.text);
      assert.deepEqual(app.screen.originals.restored.body, { ...body, permissionCeiling: "plan" });
      assert.equal(app.screen.originals.restored.delivery.mode, "queue");
      await waitFor(
        () => app.output.latest().includes("恢复稿·queue · parallel"),
        "Ink recovery frame",
      );
      const frame = app.output.latest();
      assert.ok(frame.includes(body.text));
      assert.ok(frame.includes("恢复稿·queue · parallel"));
      writeFileSync(join(root, "recovery-frame.txt"), frame + "\n", { flag: "wx" });
      const stillSaved = await app.screen.sender.durableInputs.readSaved(original.operationId);
      assert.equal(stillSaved.status, "unknown", "The original V1 evidence must not be rewritten");
      assert.equal(stillSaved.recordedPhase, "attempted");
    } finally {
      await app.close();
    }
  },
);
