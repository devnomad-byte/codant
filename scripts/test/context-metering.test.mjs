// Exact S5 replay. Product IO is virtual; only new text snapshots are written and retained.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { install } from "./fixtures/context-metering-loader.mjs";

test("DDD13 S5: qualified usage and a shared canonical pressure", async (t) => {
  const previousDev = process.env.DEV,
    previousColor = process.env.NO_COLOR;
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  const window = 32768,
    directory = join(tmpdir(), "codant-ddd13-metering-virtual");
  const state = {
    directory,
    denied: 0,
    loaded: new Set(),
    raw: [],
    requests: [],
    events: [],
    usage: undefined,
    owner: undefined,
    async append(dir, id, entry, signal) {
      assert.equal(dir, directory);
      assert.equal(id, entry.session.id);
      signal?.throwIfAborted();
      state.raw.push(...structuredClone(entry.session.history.slice(entry.persistedMessages)));
      entry.persistedMessages = entry.session.history.length;
    },
  };
  let fixture;
  const core = new URL("../../packages/core/src/", import.meta.url),
    api = new URL("../../packages/api/src/", import.meta.url),
    tui = new URL("../../packages/cli/src/tui/", import.meta.url);
  const model = {
    async readProjectDocConfig() {
      return {};
    },
    async readTarget() {
      if (state.targetFailure !== undefined) throw state.targetFailure;
      return { alias: "fixture", contextWindow: window };
    },
    async bind() {
      return { model: "fixture", contextWindow: window, maxOutputTokens: 1024 };
    },
    async resolveWebSearch() {
      return { mode: "off" };
    },
    adapterFor() {
      return {
        async *stream(_bound, request) {
          // Capture original references before collectStream appends the answer to the owner.
          state.requests.push({ messages: request.messages, raw: [...state.owner.history] });
          yield { kind: "text-delta", text: "固定答复 English" };
          if (state.usage !== undefined) yield { kind: "usage", usage: state.usage };
          yield { kind: "finish", reason: "stop" };
        },
      };
    },
  };
  function imageMessage() {
    return {
      role: "user",
      content: [
        { type: "text", text: "中文 image English" },
        { type: "image", mime: "image/png", dataB64: "AA==" },
      ],
    };
  }
  function seed(projected = false) {
    return projected
      ? [
          { role: "system", content: "中文".repeat(4500) },
          { role: "user", content: "以前" },
          { role: "assistant", content: "回答" },
        ]
      : [
          { role: "user", content: "previous English 中文" },
          { role: "assistant", content: "简短回答" },
        ];
  }
  const busFor = () => fixture.busFor();
  // Actual request handlers and strict DTOs; no Connection/bootstrap replay.
  class HandlerPeer {
    pending = new Map();
    jobs = [];
    sequence = 0;
    expected = new Map();
    constructor(manager, Send, Control, schemas) {
      this.schemas = schemas;
      const host = {
        runtime: { sessions: manager },
        protocolVersion: "0.14",
        ownerId: "metering",
        run: (operation, onFailure) => {
          const original = operation(),
            record = { original, settled: false };
          this.jobs.push(record);
          record.observer = original.then(
            () => {
              record.settled = true;
            },
            (cause) => {
              record.settled = true;
              record.rejected = true;
              record.cause = cause;
              onFailure(cause);
            },
          );
        },
        send: (frame) => {
          const item = this.pending.get(frame.id);
          assert.ok(item);
          this.pending.delete(frame.id);
          item.resolve(frame.result);
          return true;
        },
        fail: (id, code, message) => {
          const item = this.pending.get(id);
          assert.ok(item);
          this.pending.delete(id);
          item.reject(Object.assign(new Error(message), { code }));
        },
        failOperation: (id, cause) => {
          const item = this.pending.get(id);
          assert.ok(item);
          this.pending.delete(id);
          item.reject(cause);
        },
      };
      this.send = new Send(host);
      this.control = new Control(host);
    }
    async call(method, params) {
      assert.ok(["session/send", "session/context"].includes(method));
      const id = String(++this.sequence);
      this.schemas.requestSchema.parse({ jsonrpc: "2.0", id, method, params });
      let resolve, reject;
      const original = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const record = { original, resolve, reject, settled: false };
      this.pending.set(id, record);
      record.observer = original.then(
        () => {
          record.settled = true;
        },
        (cause) => {
          record.settled = true;
          record.rejected = true;
          record.cause = cause;
        },
      );
      let timer, cancel;
      const deadline = new Promise((yes, no) => {
        timer = setTimeout(() => no(new Error("Metering RPC observation deadline")), 3000);
        cancel = () => {
          clearTimeout(timer);
          yes();
        };
      });
      record.deadline = deadline;
      record.deadlineObserver = deadline.then(
        () => undefined,
        (cause) => {
          record.deadlineCause = cause;
        },
      );
      assert.equal(
        this.send.handle(id, method, params) || this.control.handle(id, method, params),
        true,
      );
      try {
        const result = await Promise.race([original, deadline]);
        return (
          method === "session/send"
            ? this.schemas.sessionSendResponseSchema
            : this.schemas.sessionContextResponseSchema
        ).parse(result);
      } finally {
        cancel();
        await record.deadlineObserver;
      }
    }
    acknowledge(cause) {
      const failures = this.jobs.filter((job) => job.rejected && job.cause === cause);
      assert.equal(failures.length, 1);
      this.expected.set(failures[0].original, cause);
    }
    async close() {
      assert.equal(this.pending.size, 0);
      for (const job of this.jobs) {
        await job.observer;
        assert.equal(job.settled, true);
        if (job.rejected) {
          assert.equal(this.expected.has(job.original), true);
          assert.equal(this.expected.get(job.original), job.cause);
        }
      }
    }
  }

  try {
    fixture = install(state);
    const { SessionManager } = await import(new URL("ant/session.ts", core));
    const { ScoutAnt } = await import(new URL("ant/scout.ts", core));
    const { estimateMessage } = await import(new URL("context/estimate.ts", core));
    const { contextPressure } = await import(new URL("ant/context-budget.ts", core));
    const { buildRequestView } = await import(new URL("context/request-view.ts", core));
    const canonical = (messages) => 2000 + messages.reduce((sum, m) => sum + estimateMessage(m), 0);
    const makeManager = () =>
      new SessionManager({
        bus: busFor(),
        modelClient: model,
        hooks: fixture.hooks,
        createSink: () => ({ emit: (event) => state.events.push(event) }),
        limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 3600 },
      });
    const reset = (usage) => {
      state.usage = usage;
      state.requests.length = 0;
      state.events.length = 0;
      state.raw.length = 0;
    };
    let estimateData, usageData;

    await t.test(
      "real Worker/Scout qualify complete requests before the answer mutates history",
      async () => {
        try {
          const valid = { inputTokens: 500, outputTokens: 0 }; // An actually supplied zero remains valid.
          const cases = [
            ["complete", seed(), valid, true],
            ["projected", seed(true), valid, false],
            ["missing output", seed(), { inputTokens: 500 }, false],
            ["no usage", seed(), undefined, false],
          ];
          // Same object occurs repeatedly: includes alone cannot prove that all occurrences survived.
          const repeated = { role: "assistant", content: "同".repeat(4500) },
            duplicate = [repeated, repeated, repeated];
          const anchor = { role: "user", content: "当前" },
            duplicateRaw = [...duplicate, anchor];
          const projected = buildRequestView({
            bound: await model.bind(),
            castePrompt: "fixture",
            history: duplicateRaw,
            tools: [],
          });
          assert.ok(projected.dropped > 0);
          assert.ok(duplicateRaw.every((message) => projected.request.messages.includes(message)));
          cases.push(["duplicate reference dropped", duplicate, valid, false]);
          for (const [name, history, usage, qualified] of cases) {
            reset(usage);
            const manager = makeManager();
            try {
              const session = await manager.start(directory),
                entry = manager.get(session.id);
              state.owner = session;
              session.history = history;
              session.lastUsage = { inputTokens: 1, outputTokens: 1, contextWindow: 128000 };
              session.lastUsageMessageCount = history.length;
              let returned;
              const realRun = entry.scout.runMessage.bind(entry.scout);
              entry.scout.runMessage = async (input) => (returned = await realRun(input));
              assert.equal(await manager.send(session.id, "当前输入"), "固定答复 English", name);
              assert.equal(state.requests.length, 1, name);
              const captured = state.requests[0];
              assert.equal(
                captured.raw.length,
                session.history.length - 1,
                "proof predates assistant append",
              );
              if (name === "projected") {
                assert.ok(captured.raw.some((message) => !captured.messages.includes(message)));
                assert.ok(
                  captured.messages.some(
                    (message) =>
                      typeof message.content === "string" &&
                      message.content.includes("模型视图内容已裁剪"),
                  ),
                );
              }
              assert.equal(
                returned.usageHistoryComplete,
                usage?.outputTokens === undefined ? undefined : qualified,
                name,
              );
              assert.equal(
                session.lastUsageMessageCount,
                qualified ? session.history.length : -1,
                name,
              );
              const data = manager.contextBreakdown(session.id);
              assert.equal(data.source, qualified ? "usage" : "estimate", name);
              assert.equal(data.usedTokens, qualified ? 500 : canonical(session.history), name);
              assert.equal(data.contextWindow, window);
              if (qualified) usageData = data;
              else if (name === "no usage") estimateData = data;
              await manager.drain();
              assert.equal(manager.hasActiveWork, false);
            } catch (cause) {
              state.failed = { cause, manager, session: state.owner };
              throw cause;
            }
          }
          for (const projected of [false, true]) {
            reset(valid);
            const bus = busFor();
            bus.claim("fixture-task", "fixture-scout");
            const scout = new ScoutAnt({
              id: "fixture-scout",
              bus,
              modelClient: model,
              workspaceRoot: directory,
              limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 3600 },
            });
            const input = {
              sessionId: "scout",
              taskId: "fixture-task",
              generation: 1,
              text: "当前输入",
              history: seed(projected),
              projectDoc: { content: "", files: [], truncated: false },
            };
            state.owner = input;
            const result = await scout.runMessage(input);
            assert.equal(result.usageHistoryComplete, !projected);
            assert.equal(state.requests.length, 1);
            assert.equal(state.requests[0].raw.length, input.history.length - 1);
          }
          assert.equal(state.denied, 0);
        } catch (cause) {
          state.failed ??= { cause };
          throw cause;
        }
      },
    );

    await t.test(
      "API send/context use the actual target and canonical Chinese/image metering",
      async () => {
        if (state.failed) throw state.failed.cause;
        try {
          const messages = [{ role: "user", content: "中文 English" }, imageMessage()];
          for (const count of [-1, 0.5, NaN, Infinity, messages.length + 1]) {
            const pressure = contextPressure({
              lastUsage: { inputTokens: 1, outputTokens: 1 },
              lastUsageMessageCount: count,
              messages,
              contextWindow: window,
              estimator: estimateMessage,
            });
            assert.equal(pressure.source, "estimate");
            assert.equal(pressure.usedTokens, canonical(messages));
          }
          const incremental = contextPressure({
            lastUsage: { inputTokens: 100, outputTokens: 20 },
            lastUsageMessageCount: 1,
            messages,
            contextWindow: window,
            estimator: estimateMessage,
          });
          assert.equal(incremental.source, "usage");
          assert.equal(incremental.usedTokens, 120 + estimateMessage(messages[1]));
          const { SessionSendRequests } = await import(new URL("session-send-rpc.ts", api));
          const { SessionControlRequests } = await import(new URL("session-control-rpc.ts", api));
          const schemas = await import(new URL("protocol.ts", api));
          for (const projected of [false, true]) {
            reset(projected ? { inputTokens: 500, outputTokens: 12 } : undefined);
            const manager = makeManager(),
              socket = new HandlerPeer(
                manager,
                SessionSendRequests,
                SessionControlRequests,
                schemas,
              );
            try {
              const session = await manager.start(directory);
              state.owner = session;
              session.history = [...seed(projected), imageMessage()];
              const response = await socket.call("session/send", {
                sessionId: session.id,
                text: "当前输入",
              });
              const context = await socket.call("session/context", { sessionId: session.id });
              assert.deepEqual(context, await manager.readContextBreakdown(session.id));
              assert.deepEqual(response.pressure, { ratio: context.ratio, source: context.source });
              assert.equal(context.source, "estimate");
              assert.equal(context.usedTokens, canonical(session.history));
              assert.ok(
                context.historyTokens >= 4096,
                "canonical image cost must survive API projection",
              );
              estimateData = context;
              const cause = new Error("Original effective target read failed");
              state.targetFailure = cause;
              await assert.rejects(
                socket.call("session/context", { sessionId: session.id }),
                (error) => error === cause,
              );
              socket.acknowledge(cause);
              state.targetFailure = undefined;
              await socket.close();
              await manager.drain();
              assert.equal(manager.hasActiveWork, false);
            } catch (cause) {
              state.failed = { cause, manager, socket };
              throw cause;
            }
          }
          // Manual compact window/pre-post pressure/raw preservation/adoption are covered by
          // DDD14 §14.5 ROOT-POSTCHECK (two real 32K compactions); no obsolete V1 view stub.
          assert.equal(state.denied, 0);
        } catch (cause) {
          state.failed ??= { cause };
          throw cause;
        }
      },
    );

    await t.test(
      "actual View/Ink labels estimates and mixed usage baselines without claiming precision",
      async () => {
        if (state.failed) throw state.failed.cause;
        try {
          const { fitScreenModel, TuiView } = await import(new URL("view.tsx", tui));
          const { computeLayout } = await import(new URL("layout.ts", tui));
          const { createElement } = await import("react"),
            { renderToString } = await import("ink");
          const frames = await mkdtemp(join(tmpdir(), "codant-ddd13-metering-frames-"));
          t.diagnostic("Retained metering frames: " + frames);
          for (const [name, data, label] of [
            ["estimate", estimateData, "估算"],
            ["usage", usageData, "用量基线"],
          ]) {
            const model = fitScreenModel({
              layout: computeLayout({ columns: 100, rows: 28, hasMessages: false }),
              ascii: true,
              accent: undefined,
              brandFrame: 0,
              cwd: "fixture",
              version: "fixture",
              probe: { status: "ok", instanceId: "fixture" },
              messages: [],
              messageScroll: 0,
              draftLines: [{ text: "" }],
              cursorVisual: { row: 0, column: 0 },
              pasteMode: false,
              mentionPanel: undefined,
              approval: undefined,
              helpOpen: false,
              helpScroll: 0,
              statusOpen: false,
              contextOpen: true,
              compactCount: 0,
              contextData: data,
              memoryOpen: false,
              sessionsOpen: false,
              sessionList: [],
              sessionCursor: 0,
              swarm: undefined,
              exitConfirm: false,
              screenReader: false,
            });
            // renderToString owns and synchronously releases its offscreen root; no terminal is mounted.
            const text = renderToString(createElement(TuiView, { model }), { columns: 100 });
            assert.ok(text.includes("来源 " + label));
            assert.ok(text.includes(Math.round(data.ratio * 100) + "%"));
            assert.ok(!text.includes("精确"));
            assert.ok(text.includes("Esc 返回"));
            await writeFile(join(frames, name + ".txt"), text, { flag: "wx" });
          }
          assert.equal(state.denied, 0);
        } catch (cause) {
          state.failed ??= { cause };
          throw cause;
        }
      },
    );
    t.diagnostic(
      "Actual production source closure: " +
        [...state.loaded]
          .map((url) => url.slice(fixture.packages.href.length))
          .sort()
          .join(", "),
    );
    if (state.failed) throw state.failed.cause;
    fixture.restore();
    if (previousDev === undefined) delete process.env.DEV;
    else process.env.DEV = previousDev;
    if (previousColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousColor;
  } catch (cause) {
    state.failed ??= { cause };
    globalThis[Symbol.for("codant.ddd13.metering")] = state;
    throw cause;
  }
});
