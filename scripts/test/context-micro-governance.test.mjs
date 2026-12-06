// DDD13 S3 only: real microcompact and Manager -> Compaction governance; no persistent IO.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { install } from "./fixtures/context-metering-loader.mjs";

test("DDD13 S3: microcompact savings and same-call pressure recheck", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const forbidden = [];
  const state = {
    directory: join(tmpdir(), "codant-ddd13-micro-virtual"),
    denied: forbidden,
    loaded: new Set(),
    closingWrites: [],
    async append(directory, sessionId, entry, signal) {
      assert.equal(directory, this.directory);
      assert.equal(sessionId, entry.session.id);
      signal?.throwIfAborted();
      this.closingWrites.push(structuredClone(entry.session.history));
      entry.persistedMessages = entry.session.history.length;
    },
  };
  const fixture = install(state);
  try {
    const { microcompact } = await import(new URL("ant/microcompact.ts", core));
    const { estimateMessage } = await import(new URL("context/estimate.ts", core));
    const { clearedResultPlaceholder } = await import(new URL("ant/context-budget.ts", core));
    const messages = (contents) => [
      { role: "user", content: "preserve the user's request" },
      ...contents.flatMap((content, index) => [
        {
          role: "assistant",
          content: `round ${index}`,
          toolCalls: [{ callId: `call-${index}`, name: "fixture_result", arguments: "{}" }],
        },
        { role: "tool", toolCallId: `call-${index}`, name: "fixture_result", content },
      ]),
    ];
    const estimate = (history) =>
      history.reduce((sum, message) => sum + estimateMessage(message), 0);

    await t.test(
      "real estimates handle Chinese and forged placeholders without changing protected messages",
      () => {
        try {
          const history = messages([
            "汉".repeat(400),
            "[旧工具输出已清理" + "伪".repeat(1200),
            "错误：" + "诊断".repeat(700),
            "prefix internal error " + "诊断".repeat(700),
            "x".repeat(199),
            ...Array.from({ length: 5 }, () => "近期内容".repeat(500)),
          ]);
          const before = structuredClone(history);
          const result = microcompact(history, 0.9);
          assert.ok(result);
          assert.equal(result.clearedResults, 2);
          assert.equal(result.savedEstimateTokens, estimate(history) - estimate(result.history));
          assert.ok(result.savedEstimateTokens >= 256);
          assert.deepEqual(history, before, "microcompact must not mutate its input messages");
          assert.equal(result.history.length, history.length);
          for (let index = 0; index < history.length; index++) {
            if (index === 2 || index === 4) {
              assert.deepEqual(
                { ...result.history[index], content: history[index].content },
                history[index],
              );
              assert.ok(result.history[index].content.length < 200);
              assert.match(result.history[index].content, /副作用/);
              assert.match(result.history[index].content, /勿|不要|禁止/);
            } else assert.deepEqual(result.history[index], history[index]);
          }
          assert.equal(microcompact(result.history, 0.9), undefined);
          assert.equal(microcompact(history, 0.74), undefined);
          const small = messages(["x".repeat(200), ...Array(5).fill("recent")]);
          assert.ok(
            estimateMessage(small[2]) -
              estimateMessage({ ...small[2], content: clearedResultPlaceholder(200) }) <
              256,
          );
          assert.equal(microcompact(small, 0.9), undefined);
          const chinese = microcompact(
            messages(["汉".repeat(400), ...Array(5).fill("recent")]),
            0.9,
          );
          assert.ok(chinese, "Chinese savings use byte-aware estimates, not character count / 4");
        } catch (cause) {
          state.failed = { cause };
          throw cause;
        }
      },
    );

    await t.test(
      "real Manager and Compaction recheck once, invalidate usage and preserve every outcome",
      async () => {
        if (state.failed) throw state.failed.cause;
        const { SessionManager } = await import(new URL("ant/session.ts", core));
        const { SessionCompaction } = await import(new URL("ant/session-compaction.ts", core));
        const originalCompact = SessionCompaction.prototype.compact;
        const events = [],
          compactCalls = [];
        const manager = new SessionManager({
          bus: {},
          modelClient: {
            async readProjectDocConfig() {
              return {};
            },
          },
          hooks: fixture.hooks,
          createSink: () => ({ emit: (event) => events.push(event) }),
        });
        let session, response;
        SessionCompaction.prototype.compact = async function (sessionId) {
          compactCalls.push(sessionId);
          assert.equal(sessionId, session.id);
          assert.equal(
            session.lastUsageMessageCount,
            -1,
            "micro invalidates usage before invoking compact",
          );
          if (response instanceof Error) throw response;
          return response;
        };
        try {
          session = await manager.start(join(tmpdir(), "codant-ddd13-micro-virtual"));
          const seed = (recent) => {
            session.history = messages(["旧".repeat(3000), ...Array(5).fill(recent)]);
            session.lastUsage = { inputTokens: 9000, outputTokens: 0, contextWindow: 10000 };
            session.lastUsageMessageCount = session.history.length;
            events.length = 0;
            compactCalls.length = 0;
          };
          seed("small recent result");
          assert.equal(manager.contextBreakdown(session.id).source, "usage");
          const oldUsage = session.lastUsage;
          const note = await manager.autoManageBeforeTurn(session.id, 10000);
          assert.match(note, /已清理/);
          assert.equal(compactCalls.length, 0, "micro alone lowered the remaining pressure");
          assert.equal(session.lastUsageMessageCount, -1);
          assert.equal(session.lastUsage, oldUsage, "keep the known model window");
          const breakdown = manager.contextBreakdown(session.id);
          assert.equal(breakdown.source, "estimate");
          assert.equal(breakdown.contextWindow, 10000);
          assert.equal(breakdown.usedTokens, 2000 + estimate(session.history));
          assert.ok(breakdown.ratio < 0.85);
          assert.deepEqual(
            events.map((event) => event.type),
            ["microcompact/completed"],
          );
          assert.equal(await manager.autoManageBeforeTurn(session.id, 10000), undefined);
          assert.equal(compactCalls.length, 0);

          for (const outcome of [
            { compacted: true, warning: "受控压缩后仍高" },
            { compacted: false, warning: "受控压缩未执行" },
            new Error("受控摘要失败"),
          ]) {
            seed("近".repeat(1800));
            response = outcome;
            const result = await manager.autoManageBeforeTurn(session.id, 10000);
            assert.match(result, /已清理/);
            assert.ok(
              result.includes(outcome instanceof Error ? outcome.message : outcome.warning),
            );
            if (outcome.compacted === true) assert.match(result, /已自动压缩/);
            assert.equal(
              compactCalls.length,
              1,
              "remaining high pressure enters compact once in this call",
            );
            assert.deepEqual(
              events.map((event) => event.type),
              ["microcompact/completed"],
            );
            assert.equal(manager.contextBreakdown(session.id).source, "estimate");
            assert.equal(manager.contextBreakdown(session.id).contextWindow, 10000);
          }
          assert.deepEqual(forbidden, []);
          await manager.drain();
          assert.equal(manager.hasActiveWork, false);
          assert.deepEqual(state.closingWrites, [session.history]);
          SessionCompaction.prototype.compact = originalCompact;
        } catch (cause) {
          state.failed = { cause, manager, session, originalCompact };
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
