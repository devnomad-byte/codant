// Actual useDaemonSessions + TuiView with a legacy fixture peer; not Root/E2E.
// No real daemon, model, tools, session/history mutation, package scripts or deletion.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Fixture wait exceeded 3 seconds")), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function memoryStream(chunks) {
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  return Object.assign(stream, { columns: 120, rows: 40, isTTY: false });
}

test("legacy resume refusal preserves current state and renders actual upgrade feedback", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-ddd11-resume-feedback-"));
  t.diagnostic("Preserved fixture: " + root);
  const envKeys = ["DEV", "NO_COLOR", "FORCE_COLOR", "CODANT_DATA_DIR"];
  const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  const failures = [],
    sockets = new Map(),
    requests = [],
    peerErrors = [];
  let instance, client, server, fixtureState, previousState;
  const writeNew = async (name, data) => {
    const path = join(root, name),
      rel = relative(root, path);
    assert.ok(
      rel && !rel.startsWith("..") && !rel.includes(":"),
      "Write must stay in the new fixture",
    );
    await fs.writeFile(path, data, { flag: "wx" });
  };
  try {
    Object.assign(process.env, {
      DEV: "false",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      CODANT_DATA_DIR: root,
    });
    const loader = await import("./fixtures/session-feedback-render-loader.mjs");
    fixtureState = loader.fixtureState;
    previousState = { ...fixtureState };
    const endpoint =
      process.platform === "win32"
        ? "\\\\.\\pipe\\codant-ddd11-feedback-" + randomUUID()
        : join(root, "wire.sock");
    Object.assign(fixtureState, { root, endpoint });
    const { TuiDaemonClient } = await import("../../packages/cli/src/tui/connection.ts");
    const { JsonLineDecoder } = await import("../../packages/api/src/framing.ts");
    const protocol = await import("../../packages/api/src/protocol.ts");
    const { createElement } = await import("react");
    const { render } = await import("ink");
    const { useDaemonSessions } = await import("../../packages/cli/src/tui/daemon-sessions.ts");
    const { TuiView, fitScreenModel, draftTextWidth } =
      await import("../../packages/cli/src/tui/view.tsx");
    const { computeLayout } = await import("../../packages/cli/src/tui/layout.ts");
    const { Composer } = await import("../../packages/cli/src/tui/composer.ts");
    const { appendMessage } = await import("../../packages/cli/src/tui/messages.ts");
    server = createServer((socket) => {
      sockets.set(socket, new Promise((resolve) => socket.once("close", resolve)));
      socket.on("error", (error) => peerErrors.push(error));
      const decoder = new JsonLineDecoder();
      socket.on("data", (chunk) => {
        try {
          for (const frame of decoder.push(chunk)) {
            const request = protocol.requestSchema.parse(JSON.parse(frame));
            assert.equal(typeof request.id, "string");
            requests.push(request);
            let result, error;
            if (request.method === "daemon/initialize") {
              const { protocolVersion } = protocol.initializeParamsSchema.parse(request.params);
              assert.ok(
                ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2", "0.1"].includes(
                  protocolVersion,
                ),
              );
              if (protocolVersion !== "0.1")
                error = { code: -32001, message: "Unsupported protocol version" };
              else
                result = protocol.initializeResponseSchema.parse({
                  protocolVersion: "0.1",
                  serverVersion: "legacy-fixture",
                  instanceId: "legacy-fixture",
                  capabilities: [...protocol.CAPABILITIES],
                });
            } else if (request.method === "bus/subscribe") {
              protocol.busSubscribeParamsSchema.parse(request.params);
              result = protocol.busSubscribeResponseSchema.parse({ lastSeq: 0 });
            } else error = { code: -32601, message: "RPC outside this legacy fixture" };
            socket.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                ...(error ? { error } : { result }),
              }) + "\n",
            );
          }
        } catch (error) {
          peerErrors.push(error);
          socket.destroy();
        }
      });
    });
    server.on("error", (error) => peerErrors.push(error));
    const listening = once(server, "listening");
    server.listen(endpoint);
    await bounded(listening);
    client = new TuiDaemonClient(endpoint);
    await bounded(client.connect());
    await bounded(client.initialize());
    await bounded(client.busSubscribe());
    assert.equal(client.connected, true);
    assert.equal(client.supportsSessionResumeCwd, false);

    const composer = new Composer("待发送草稿保留");
    const state = {
      status: "connected",
      sessionId: "kept-session",
      model: "fixture-model",
      permissionMode: "plan",
      busy: false,
      phase: undefined,
      contextRatio: 0.4,
      reconnectAttempt: 0,
      elapsedMs: 0,
      usageTotals: { input: 17, output: 23, turns: 2 },
      messages: [
        { id: 1, kind: "user", text: "原始用户消息保留", at: new Date("2026-10-01T00:00:00Z") },
        {
          id: 2,
          kind: "assistant",
          text: "原始助手回复保留",
          at: new Date("2026-10-01T00:00:01Z"),
        },
      ],
      draft: { text: composer.text, cursor: composer.cursor },
      attachments: [{ name: "kept.png", mime: "image/png", dataB64: "Zml4dHVyZQ==" }],
      messageScroll: 2,
      messageAnchor: { messageId: 1, offset: 0 },
    };
    const before = structuredClone(state),
      initialBytes = JSON.stringify(before, null, 2);
    await writeNew("initial-state.json", initialBytes);
    const effects = { update: 0, discard: 0, reset: 0, drain: 0 },
      events = [];
    const refs = {
      clientRef: { current: client },
      sessionIdRef: { current: state.sessionId },
      sessionChangeRef: { current: undefined },
      busyRef: { current: false },
      requestInFlightRef: { current: false },
      onEventRef: {
        current(event) {
          assert.equal(event.kind, "system");
          events.push(event);
          state.messages = appendMessage(state.messages, event.text);
        },
      },
    };
    const options = {
      ...refs,
      updateState(partial) {
        effects.update++;
        Object.assign(state, partial);
        refs.sessionIdRef.current = state.sessionId;
      },
      setBusy(phase) {
        refs.busyRef.current = phase !== undefined;
        state.busy = phase !== undefined;
        state.phase = phase;
      },
      discardDelta() {
        effects.discard++;
      },
      resetSender() {
        effects.reset++;
      },
      drainQueue() {
        effects.drain++;
      },
    };
    let controller;
    function Harness() {
      controller = useDaemonSessions(options);
      const layout = computeLayout({ columns: 120, rows: 40, hasMessages: true });
      const width = draftTextWidth(layout.usableColumns);
      const model = fitScreenModel({
        layout,
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: root,
        version: "fixture",
        probe: { status: "ok", instanceId: "legacy-fixture" },
        daemon: state,
        messages: state.messages,
        messageScroll: state.messageScroll,
        messageAnchor: state.messageAnchor,
        draftLines: composer.visualLines(width).map((line) => ({ text: line.clusters.join("") })),
        cursorVisual: composer.cursorVisual(width),
        pasteMode: false,
        mentionPanel: undefined,
        approval: undefined,
        helpOpen: false,
        helpScroll: 0,
        statusOpen: false,
        contextOpen: false,
        compactCount: undefined,
        contextData: undefined,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: false,
      });
      return createElement(TuiView, { model, accent: undefined });
    }
    const chunks = [],
      errors = [],
      stdout = memoryStream(chunks),
      stderr = memoryStream(errors);
    const stdin = Object.assign(new PassThrough(), { isTTY: false });
    stdin.setRawMode = () => {
      throw new Error("Real/raw terminal input is forbidden");
    };
    instance = render(createElement(Harness), {
      stdout,
      stdin,
      stderr,
      debug: true,
      interactive: false,
      patchConsole: false,
      exitOnCtrlC: false,
      alternateScreen: false,
      kittyKeyboard: { mode: "disabled" },
      isScreenReaderEnabled: false,
      concurrent: false,
    });
    await bounded(instance.waitUntilRenderFlush());
    assert.ok(controller, "Actual controller must mount");
    chunks.length = 0;
    assert.equal(await bounded(controller.resumeSession("older-saved-session")), false);
    instance.rerender(createElement(Harness));
    await bounded(instance.waitUntilRenderFlush());
    const frame = chunks.join(""),
      visible = frame.replace(/\s+/g, "");
    await writeNew("resume-upgrade-frame.txt", frame);
    assert.ok(frame.trim().length > 0, "Actual Ink frame must be non-empty");
    for (const text of [
      "原始用户消息保留",
      "原始助手回复保留",
      "待发送草稿保留",
      "plan",
      "kept-session",
      "当前会话未变更",
      "尚未恢复会话",
      "请升级daemon并重新连接",
      "/new",
    ])
      assert.ok(visible.includes(text), "Actual frame missing: " + text);
    assert.equal(errors.join(""), "");
    assert.equal(events.length, 1);
    assert.match(events[0].text, /当前会话未变更.*升级daemon/);
    assert.deepEqual(
      { ...state, messages: state.messages.slice(0, before.messages.length) },
      before,
    );
    assert.equal(state.messages.length, before.messages.length + 1);
    assert.deepEqual({ text: composer.text, cursor: composer.cursor }, before.draft);
    assert.equal(refs.sessionIdRef.current, before.sessionId);
    assert.equal(refs.sessionChangeRef.current, undefined);
    assert.equal(refs.busyRef.current, false);
    assert.equal(refs.requestInFlightRef.current, false);
    assert.deepEqual(effects, { update: 0, discard: 0, reset: 0, drain: 1 });
    await bounded(client.busSubscribe());
    assert.equal(client.connected, true, "Legacy ordinary bus remains usable after refusal");
    assert.deepEqual(
      requests.filter((r) => r.method === "daemon/initialize").map((r) => r.params.protocolVersion),
      ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4", "0.2", "0.1"],
    );
    assert.equal(requests.filter((r) => r.method === "bus/subscribe").length, 2);
    assert.deepEqual(
      requests.filter((r) => r.method.startsWith("session/")),
      [],
    );
    assert.deepEqual(peerErrors, []);
    assert.equal(loader.renderAudit.terminalFallbacks, 0);
    assert.equal(await fs.readFile(join(root, "initial-state.json"), "utf8"), initialBytes);
    await writeNew(
      "feedback-evidence.json",
      JSON.stringify(
        {
          scope:
            "actual TuiDaemonClient + useDaemonSessions + TuiView; seeded harness state, legacy fixture peer; not Root/E2E",
          requests,
          events,
          effects,
          terminalFallbacks: loader.renderAudit.terminalFallbacks,
          loadedUi: loader.renderAudit.loadedUi,
          retainedState: before,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    failures.push(error);
  } finally {
    try {
      if (instance) {
        const exited = instance.waitUntilExit();
        instance.unmount(); // React/Yoga/stream teardown; no signals or file cleanup.
        await bounded(exited);
      }
    } catch (error) {
      failures.push(error);
    }
    try {
      client?.disconnect();
    } catch (error) {
      // Clears timers; no daemon/session RPC.
      failures.push(error);
    }
    for (const socket of sockets.keys()) {
      try {
        socket.destroy();
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      const closed = server?.listening
        ? new Promise((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          })
        : Promise.resolve();
      await bounded(Promise.all([...sockets.values(), closed]));
    } catch (error) {
      failures.push(error);
    } finally {
      if (fixtureState && previousState) Object.assign(fixtureState, previousState);
      for (const [key, value] of previousEnv) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  }
  if (peerErrors.length)
    failures.push(new AggregateError(peerErrors, "Legacy fixture peer errors"));
  if (failures.length)
    throw new AggregateError(failures, "Feedback fixture or resource settlement failed");
});
