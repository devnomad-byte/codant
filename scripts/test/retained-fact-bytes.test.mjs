// DDD14 S12: one actual pure leaf; no model, Worker, persistence, subprocess, or cleanup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD14 active retained facts use actual UTF8 byte limits", async (t) => {
  const sourceUrl = new URL("../../packages/core/src/ant/retained-context.ts", import.meta.url)
    .href;
  const coreUrl = new URL("../../packages/core/src/", import.meta.url).href;
  const state = { denied: 0, loaded: new Set() };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === sourceUrl) {
        state.denied++;
        throw new Error(
          "No runtime import is allowed from the retained-fact fixture: " + specifier,
        );
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(coreUrl)) return nextLoad(url, context);
      if (url !== sourceUrl) throw new Error("Unaudited retained-fact source: " + url);
      state.loaded.add(url);
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
      };
    },
  });
  try {
    const { RetainedContext } = await import(sourceUrl);
    const fact = (content, index = 1) =>
      Object.freeze({
        kind: "verified-answer",
        content,
        acceptedAt: index,
        sourceSessionId: "fixture-" + index,
      });
    const bytes = (text) => Buffer.byteLength(text, "utf8");
    function checkedFact(context, original, expected) {
      assert.equal(context.size, 1);
      assert.deepEqual(context.facts[0], { ...original, content: expected });
      assert.ok(bytes(context.facts[0].content) <= 16384);
      assert.ok(context.facts[0].content.isWellFormed());
      assert.ok(original.content.startsWith(context.facts[0].content));
    }

    await t.test("keeps the longest complete-code-point prefix at the 16KiB boundary", () => {
      const chineseExact = "中".repeat(5461) + "x";
      const emojiExact = "😀".repeat(4096);
      const cases = [
        ["a".repeat(16384), "a".repeat(16384)],
        ["a".repeat(16385), "a".repeat(16384)],
        [chineseExact, chineseExact],
        [chineseExact + "中", chineseExact],
        ["中".repeat(5462), "中".repeat(5461)],
        [emojiExact, emojiExact],
        [emojiExact + "😀", emojiExact],
        // Three bytes remain before the next four-byte emoji: do not skip it to take END.
        ["x" + emojiExact + "END", "x" + "😀".repeat(4095)],
      ];
      assert.equal(bytes(chineseExact), 16384);
      assert.equal(bytes(emojiExact), 16384);
      for (const [input, expected] of cases) {
        const original = fact(input),
          before = structuredClone(original);
        const context = new RetainedContext();
        context.add(original);
        checkedFact(context, original, expected);
        assert.deepEqual(original, before);
        assert.equal(context.facts[0].acceptedAt, original.acceptedAt);
        assert.equal(context.facts[0].sourceSessionId, original.sourceSessionId);
      }
      const context = new RetainedContext();
      const mixed = fact("x" + emojiExact + "END");
      context.add(mixed);
      assert.equal(bytes(context.facts[0].content), 16381);
      assert.ok(!context.facts[0].content.includes("END"));
    });

    await t.test(
      "enforces total byte/count bounds in original order and keeps approval scope first",
      () => {
        const full = "中".repeat(5461) + "x";
        const context = new RetainedContext();
        const originals = Array.from({ length: 5 }, (_, index) => fact(full, index + 1));
        for (const original of originals.slice(0, 4)) context.add(original);
        assert.equal(context.size, 4);
        assert.equal(
          context.facts.reduce((sum, item) => sum + bytes(item.content), 0),
          65536,
        );
        assert.deepEqual(
          context.facts.map((item) => item.acceptedAt),
          [1, 2, 3, 4],
        );
        context.add(originals[4]);
        assert.equal(context.size, 4);
        assert.equal(
          context.facts.reduce((sum, item) => sum + bytes(item.content), 0),
          65536,
        );
        assert.deepEqual(
          context.facts.map((item) => item.acceptedAt),
          [2, 3, 4, 5],
        );
        assert.deepEqual(context.facts, originals.slice(1));
        const short = new RetainedContext();
        for (let index = 1; index <= 9; index++) short.add(fact("短证据" + index, index));
        assert.equal(short.size, 8);
        assert.deepEqual(
          short.facts.map((item) => item.acceptedAt),
          [2, 3, 4, 5, 6, 7, 8, 9],
        );

        const tool = "read_file";
        const path = "fixture/路径-" + "😀".repeat(9000) + ".txt";
        for (const [decision, scope] of [
          ["approved", "本次操作已获批准（后续操作仍需按权限门判断）"],
          ["approved_for_session", "会话内原操作范围已获批准（仍需按权限门判断）"],
        ]) {
          const approved = new RetainedContext();
          const start = Date.now();
          approved.recordApproval(tool, path, "approval-fixture", decision);
          const record = approved.facts[0];
          const original = `${scope}：${JSON.stringify(tool)} → ${JSON.stringify(path)}`;
          assert.equal(approved.size, 1);
          assert.equal(record.kind, "approval-grant");
          assert.equal(record.sourceSessionId, "approval-fixture");
          assert.ok(Number.isSafeInteger(record.acceptedAt));
          assert.ok(record.acceptedAt >= start && record.acceptedAt <= Date.now());
          assert.ok(
            record.content.startsWith(`${scope}：${JSON.stringify(tool)} → "fixture/路径-`),
          );
          assert.ok(original.startsWith(record.content));
          assert.ok(record.content.length < original.length);
          assert.ok(bytes(record.content) <= 16384);
          assert.ok(record.content.isWellFormed());
          const injection = approved.toInjectionMessages();
          assert.equal(injection.length, 1);
          assert.equal(injection[0].role, "system");
          assert.ok(injection[0].content.includes("审批记录仅为历史证据，不新增权限"));
          assert.ok(injection[0].content.includes(record.content));
          // This is evidence formatting only; no actual approval/permission or tool path is invoked.
        }
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded], [sourceUrl]);
  } finally {
    hook.deregister();
  }
});
