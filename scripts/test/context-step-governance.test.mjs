// DDD13 S4: actual session model loops, with exact in-memory append/tool/model boundaries.
// No native history IO, snapshot, command, daemon, tool implementation or network is loaded.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { install } from "./fixtures/context-metering-loader.mjs";

test("DDD13 S4: prepare the current owner view before every session model step", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const directory = join(tmpdir(), "codant-ddd13-step-virtual"),
    window = 32768;
  const toolArgs = '{"path":"fixture.txt"}',
    toolOutput = "CONTROLLED_TOOL_RESULT";
  const spec = {
    name: "read_file",
    description: "Controlled fixture result",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  };
  const state = {
    directory,
    spec,
    loaded: new Set(),
    denied: [],
    log: [],
    events: [],
    requests: [],
    appends: [],
    raw: [],
    toolCalls: 0,
    compactCalls: 0,
    entry: undefined,
    mode: "success",
    appendFailures: new Map(),
    cause: undefined,
    async tool(name, args) {
      assert.equal(name, "read_file");
      assert.equal(args, toolArgs);
      this.toolCalls++;
      this.log.push("tool");
      return { output: toolOutput }; // Deliberately no mtime: no file-state record/stat/deposit.
    },
    async append(dir, id, entry, signal) {
      assert.equal(dir, directory);
      assert.equal(id, entry.session.id);
      signal?.throwIfAborted();
      this.entry = entry;
      this.log.push("append");
      const next = structuredClone(entry.session.history.slice(entry.persistedMessages));
      this.appends.push(next);
      if (this.appendFailures.has(id)) throw this.appendFailures.get(id);
      if (this.mode === "append-error") {
        this.appendFailures.set(id, this.cause);
        throw this.cause;
      }
      if (
        this.mode === "append-cancel" &&
        signal !== undefined &&
        entry.turnController !== undefined
      ) {
        entry.turnController.abort(this.cause);
        return;
      }
      this.raw.push(...next);
      entry.persistedMessages = entry.session.history.length;
    },
  };
  const fixture = install(state);
  const reset = (mode) => {
    for (const name of ["denied", "log", "events", "requests", "appends", "raw"])
      state[name].length = 0;
    state.toolCalls = 0;
    state.compactCalls = 0;
    state.entry = undefined;
    state.mode = mode;
    state.cause = new Error(`controlled ${mode}`);
  };
  const model = {
    async readProjectDocConfig() {
      return {};
    },
    async readTarget() {
      return { alias: "fixture", contextWindow: window };
    },
    async bind() {
      return (state.bound = { model: "fixture", contextWindow: window, maxOutputTokens: 1024 });
    },
    async resolveWebSearch() {
      return { mode: "off" };
    },
    adapterFor() {
      return {
        async *stream(bound, request) {
          assert.equal(bound.contextWindow, window);
          const step = state.requests.length;
          assert.ok(step < 2, "fixture accepts exactly two model steps");
          state.requests.push(structuredClone(request.messages));
          state.log.push("model");
          if (step === 0) {
            yield {
              kind: "tool-call",
              call: { callId: "fixture-call", name: "read_file", arguments: toolArgs },
            };
            yield { kind: "finish", reason: "tool_use" };
          } else {
            yield { kind: "text-delta", text: "FINAL_ANSWER" };
            yield { kind: "finish", reason: "stop" };
          }
        },
      };
    },
  };
  const busFor = () => fixture.busFor();
  const has = (history, text) =>
    history.some(
      (message) => typeof message.content === "string" && message.content.includes(text),
    );
  const sink = {
    emit(event) {
      state.events.push(event);
    },
  };
  try {
    const { SessionManager } = await import(new URL("ant/session.ts", core));
    const { SessionCompaction } = await import(new URL("ant/session-compaction.ts", core));
    const { ScoutAnt } = await import(new URL("ant/scout.ts", core));
    const { estimateMessage } = await import(new URL("context/estimate.ts", core));
    const originalCompact = SessionCompaction.prototype.compact;

    await t.test(
      "Manager -> Worker -> real governance owns append, replacement, window and cancellation",
      async () => {
        try {
          for (const mode of [
            "success",
            "compact-error",
            "append-error",
            "append-cancel",
            "replace-cancel",
          ]) {
            reset(mode);
            const manager = new SessionManager({
              bus: busFor(),
              modelClient: model,
              hooks: fixture.hooks,
              createSink: () => sink,
              limits: { maxTurns: 1, maxToolRounds: 1, trailAmount: 1, idleTimeoutS: 3600 },
            });
            let session;
            SessionCompaction.prototype.compact = async function (id, _instructions, options) {
              assert.equal(
                options.boundModel,
                state.bound,
                "compact borrows this model step bound",
              );
              state.compactCalls++;
              state.log.push("compact");
              assert.equal(id, session.id);
              assert.equal(state.entry.session, session);
              assert.ok(has(state.raw, "CURRENT_USER"), "new user is appended before compact");
              assert.ok(
                has(state.raw, "ORIGINAL_OLD_TOOL"),
                "append preserves the pre-micro tool text",
              );
              assert.equal(session.lastUsageMessageCount, -1);
              assert.equal(session.contextWindow, window);
              if (mode === "compact-error") throw state.cause;
              session.history = [
                ...session.history,
                { role: "system", content: "OWNER_CURRENT_VIEW" },
              ];
              session.lastUsage = undefined;
              state.entry.persistedMessages = session.history.length; // Controlled compact persistence boundary.
              if (mode === "replace-cancel") state.entry.turnController.abort(state.cause);
              return { compacted: true, warning: "fixture remains high" };
            };
            try {
              session = await manager.start(directory);
              const seed = [];
              for (let round = 0; round < 6; round++) {
                seed.push({ role: "user", content: "旧".repeat(2300) });
                seed.push({
                  role: "assistant",
                  content: "旧".repeat(2300),
                  ...(round === 0
                    ? { toolCalls: [{ callId: "old", name: "read_file", arguments: toolArgs }] }
                    : {}),
                });
                if (round === 0)
                  seed.push({
                    role: "tool",
                    toolCallId: "old",
                    name: "read_file",
                    content: "ORIGINAL_OLD_TOOL" + "旧".repeat(5000),
                  });
              }
              session.history = seed;
              session.lastUsage = { inputTokens: 1, outputTokens: 0, contextWindow: 128000 };
              session.lastUsageMessageCount = seed.length;
              const originalView = session.history;
              const work = manager.send(session.id, "CURRENT_USER");
              if (["append-error", "append-cancel", "replace-cancel"].includes(mode)) {
                await assert.rejects(work, (error) => {
                  const pending = [error];
                  let leaves = 0;
                  while (pending.length) {
                    const cause = pending.pop();
                    if (cause instanceof AggregateError)
                      pending.push(
                        ...cause.errors,
                        ...(Object.hasOwn(cause, "cause") ? [cause.cause] : []),
                      );
                    else if (cause?.cause !== undefined) pending.push(cause.cause);
                    else {
                      assert.equal(cause, state.cause);
                      leaves++;
                    }
                  }
                  assert.ok(leaves > 0);
                  return true;
                });
                assert.equal(state.requests.length, 0);
                assert.equal(
                  state.events.filter((event) => event.type === "model/started").length,
                  0,
                );
                assert.equal(state.toolCalls, 0);
                assert.equal(state.compactCalls, mode === "replace-cancel" ? 1 : 0);
                if (mode === "replace-cancel") {
                  assert.notEqual(session.history, originalView);
                  assert.ok(
                    has(session.history, "[中断标记]"),
                    "late interruption belongs to the replacement view",
                  );
                  assert.equal(has(originalView, "[中断标记]"), false);
                }
              } else {
                assert.equal(await work, "FINAL_ANSWER");
                assert.equal(state.requests.length, 2);
                assert.equal(state.toolCalls, 1);
                assert.equal(state.compactCalls, 1);
                assert.notEqual(session.history, originalView);
                assert.ok(state.appends.some((batch) => has(batch, "CURRENT_USER")));
                assert.ok(
                  state.appends.slice(1).some((batch) => has(batch, toolOutput)),
                  "second-step tool is appended before its next model",
                );
                assert.ok(state.log.indexOf("append") < state.log.indexOf("compact"));
                const secondModel = state.log.lastIndexOf("model"),
                  toolAt = state.log.indexOf("tool");
                assert.ok(state.log.slice(toolAt + 1, secondModel).includes("append"));
                for (const request of state.requests) assert.ok(has(request, "CURRENT_USER"));
                assert.ok(has(state.requests[1], toolOutput));
                assert.ok(has(session.history, toolOutput));
                assert.ok(has(session.history, "FINAL_ANSWER"));
                assert.equal(has(originalView, toolOutput), false);
                assert.equal(has(originalView, "FINAL_ANSWER"), false);
                assert.ok(has(state.raw, "FINAL_ANSWER"));
                if (mode === "success")
                  for (const request of state.requests)
                    assert.ok(has(request, "OWNER_CURRENT_VIEW"));
                else assert.ok(has(session.history, state.cause.message));
                assert.ok(
                  (2000 + session.history.reduce((sum, m) => sum + estimateMessage(m), 0)) /
                    window >=
                    0.85,
                  "remaining high pressure must not trigger a second compact in the same turn",
                );
                assert.equal(manager.contextBreakdown(session.id).contextWindow, window);
              }
              assert.deepEqual(state.denied, []);
              if (mode === "append-error") {
                const original = manager.drain();
                const retained = { manager, session, work, original, cause: state.cause };
                retained.observer = original.then(
                  () => {
                    retained.fulfilled = true;
                  },
                  (error) => {
                    retained.error = error;
                  },
                );
                await retained.observer;
                assert.equal(retained.fulfilled, undefined);
                const pending = [retained.error];
                let leaves = 0;
                while (pending.length) {
                  const cause = pending.pop();
                  if (cause instanceof AggregateError)
                    pending.push(
                      ...cause.errors,
                      ...(Object.hasOwn(cause, "cause") ? [cause.cause] : []),
                    );
                  else if (cause?.cause !== undefined) pending.push(cause.cause);
                  else {
                    assert.equal(cause, state.cause);
                    leaves++;
                  }
                }
                assert.ok(leaves > 0);
                assert.equal(state.appendFailures.get(session.id), state.cause);
                globalThis[Symbol.for("codant.ddd13.step-expected-append")] = retained;
              } else {
                await manager.drain();
                assert.equal(manager.hasActiveWork, false);
              }
            } catch (cause) {
              state.failed = { cause, manager, session };
              throw cause;
            }
          }
          SessionCompaction.prototype.compact = originalCompact;
        } catch (cause) {
          state.failed ??= { cause, originalCompact };
          throw cause;
        }
      },
    );

    await t.test(
      "Scout keeps the prepared array across tool steps and stops on failed/cancelled preparation",
      async () => {
        if (state.failed) throw state.failed.cause;
        try {
          for (const mode of ["success", "prepare-error", "prepare-cancel"]) {
            reset(mode);
            const controller = new AbortController();
            const bus = busFor();
            bus.claim("fixture-task", "fixture-scout");
            const scout = new ScoutAnt({
              id: "fixture-scout",
              bus,
              modelClient: model,
              workspaceRoot: directory,
              limits: { maxTurns: 1, maxToolRounds: 1, trailAmount: 1, idleTimeoutS: 3600 },
            });
            const originalView = [];
            let current = originalView,
              prepared = 0;
            const input = {
              sessionId: "fixture",
              taskId: "fixture-task",
              generation: 1,
              text: "CURRENT_USER",
              history: current,
              projectDoc: { content: "", files: [], truncated: false },
              signal: controller.signal,
              sink,
              async prepareContext(boundWindow) {
                assert.equal(boundWindow, window);
                prepared++;
                assert.ok(has(current, "CURRENT_USER"));
                if (prepared === 2) assert.ok(has(current, toolOutput));
                state.log.push("prepare");
                current = [
                  ...current,
                  { role: "system", content: `SCOUT_CURRENT_VIEW_${prepared}` },
                ];
                if (prepared === 2 && mode === "prepare-error") throw state.cause;
                if (prepared === 2 && mode === "prepare-cancel") controller.abort(state.cause);
                return current;
              },
            };
            const work = scout.runMessage(input);
            if (mode === "success") {
              assert.equal((await work).reply, "FINAL_ANSWER");
              assert.equal(state.requests.length, 2);
              assert.equal(input.history, current);
              assert.ok(has(state.requests[0], "SCOUT_CURRENT_VIEW_1"));
              assert.ok(has(state.requests[1], "SCOUT_CURRENT_VIEW_2"));
              assert.ok(has(state.requests[1], toolOutput));
              assert.ok(has(current, "FINAL_ANSWER"));
              assert.equal(has(originalView, toolOutput), false);
              assert.deepEqual(state.log, ["prepare", "model", "tool", "prepare", "model"]);
            } else {
              await assert.rejects(work, (error) => error === state.cause);
              assert.equal(state.requests.length, 1);
              assert.equal(
                state.events.filter((event) => event.type === "model/started").length,
                1,
              );
              assert.ok(has(current, toolOutput));
              assert.equal(has(current, "FINAL_ANSWER"), false);
            }
            assert.equal(prepared, 2);
            assert.equal(state.toolCalls, 1);
            assert.deepEqual(state.denied, []);
          }
        } catch (cause) {
          state.failed = { cause };
          throw cause;
        }
      },
    );
    if (state.failed) throw state.failed.cause;
    fixture.restore();
  } catch (cause) {
    state.failed ??= { cause };
    throw cause;
  }
});
