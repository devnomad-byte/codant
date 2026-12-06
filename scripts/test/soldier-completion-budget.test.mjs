// DDD15 S3: actual Soldier/estimate leaves, fixed responses, no model or tool execution.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";
import test from "node:test";

test("DDD15 Soldier accepts only complete, budgeted review requests and responses", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const soldier = new URL("ant/soldier.ts", core).href;
  const allowed = new Set(
    [
      "ant/soldier",
      "context/estimate",
      "context/user-file-projection",
      "context/user-file-history",
      "context/file-attachment-schema",
      "model/types",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const require = createRequire(new URL("../package.json", core));
  const zod = new URL("./", pathToFileURL(require.resolve("zod/package.json"))).href;
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zod), "utf8")).version, "4.6.5");
  const state = { loaded: new Set(), denied: 0 };
  function deny(specifier) {
    state.denied++;
    throw new Error("Unaudited Soldier fixture import: " + specifier);
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        if (specifier === "zod") return { url: new URL("index.js", zod).href, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        return deny(specifier);
      }
      if (context.parentURL?.startsWith(zod)) {
        if (
          !specifier.startsWith(".") ||
          !new URL(specifier, context.parentURL).href.startsWith(zod)
        )
          return deny(specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) return deny(url);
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
    const { reviewDiff, filterReviewForWorker } = await import(soldier);
    const { estimateMessage, ITEM_LIMIT } = await import(new URL("context/estimate.ts", core));
    const card = Object.freeze({
      title: "Review complete change",
      acceptance: "Preserve all evidence",
    });
    const userContent = (diff, task = card) =>
      `任务卡：\n标题：${task.title}\n验收：${task.acceptance}\n\n代码变更：\n${diff}`;
    const pass = Object.freeze({ verdict: "pass", findings: [] });
    const stopped = {
      text: JSON.stringify(pass),
      toolCalls: [],
      usage: {},
      finishReason: "stop",
      model: "fixture",
    };
    function fixture(result = stopped, afterBind, afterComplete) {
      const calls = { binds: 0, adapters: 0, requests: [] };
      const bound = Object.freeze({ fixture: "fixed-model" });
      const client = {
        async bind(alias) {
          assert.equal(alias, undefined);
          calls.binds++;
          afterBind?.();
          return bound;
        },
        adapterFor(actual) {
          assert.equal(actual, bound);
          calls.adapters++;
          return {
            async complete(actualBound, request) {
              assert.equal(actualBound, bound);
              calls.requests.push(request);
              afterComplete?.();
              return result;
            },
          };
        },
      };
      return { client, calls };
    }

    await t.test(
      "sends the complete exact 10K request and rejects oversize before binding",
      async () => {
        assert.equal(ITEM_LIMIT, 10_000);
        const tail = "+ final evidence must remain\n";
        const maxDiffBytes = 3 * (ITEM_LIMIT - 8) - Buffer.byteLength(userContent(""));
        const exact = "a".repeat(maxDiffBytes - Buffer.byteLength(tail)) + tail;
        assert.equal(estimateMessage({ role: "user", content: userContent(exact) }), ITEM_LIMIT);
        const fixed = fixture();
        assert.deepEqual(await reviewDiff(fixed.client, card, exact), pass);
        assert.equal(fixed.calls.binds, 1);
        assert.equal(fixed.calls.adapters, 1);
        assert.equal(fixed.calls.requests.length, 1);
        const request = fixed.calls.requests[0];
        assert.deepEqual(Object.keys(request).sort(), ["messages", "tools"]);
        assert.deepEqual(request.tools, []);
        assert.deepEqual(
          request.messages.map((message) => message.role),
          ["system", "user"],
        );
        assert.match(request.messages[0].content, /只输出完整 JSON/);
        assert.equal(request.messages[1].content, userContent(exact));
        assert.ok(request.messages.every((message) => estimateMessage(message) <= ITEM_LIMIT));
        assert.equal(
          estimateMessage({ role: "user", content: userContent(exact + "a") }),
          ITEM_LIMIT + 1,
        );
        for (const [task, diff] of [
          [card, exact + "a"],
          [card, "中".repeat(10_000)],
          [{ title: "长".repeat(10_000), acceptance: "whole task" }, "+ tiny diff"],
          [{ title: "whole task", acceptance: "验".repeat(10_000) }, "+ tiny diff"],
        ]) {
          const rejected = fixture();
          await assert.rejects(reviewDiff(rejected.client, task, diff), /完整.*10K.*未执行/);
          assert.deepEqual(rejected.calls, { binds: 0, adapters: 0, requests: [] });
        }
      },
    );

    await t.test(
      "requires stop without tools before parsing a valid pass; keeps ordinary reports",
      async () => {
        for (const result of [
          ...["length", "error", "tool_use"].map((finishReason) => ({ ...stopped, finishReason })),
          {
            ...stopped,
            toolCalls: [{ callId: "fixture-call", name: "fixture_tool", arguments: "{}" }],
          },
        ]) {
          const fixed = fixture(result);
          await assert.rejects(
            reviewDiff(fixed.client, card, "+ change"),
            /未完成或返回了工具调用/,
          );
          assert.equal(fixed.calls.requests.length, 1);
          assert.deepEqual(fixed.calls.requests[0].tools, []);
        }
        const report = await reviewDiff(fixture().client, card, "+ ordinary change");
        assert.deepEqual(filterReviewForWorker(report), { shouldShow: false, message: "审查通过" });
        const warn = {
          verdict: "warn",
          findings: [
            { severity: "major", file: "safe.ts", line: 3, description: "Preserve boundary" },
          ],
        };
        const warning = await reviewDiff(
          fixture({ ...stopped, text: JSON.stringify(warn) }).client,
          card,
          "+ change",
        );
        assert.deepEqual(warning, warn);
        assert.deepEqual(filterReviewForWorker(warning), {
          shouldShow: true,
          message: "审查结果：warn\n  [重要] safe.ts:3 Preserve boundary",
        });
      },
    );

    await t.test(
      "preserves cancellation reason at entry, after bind, and before response eligibility",
      async () => {
        for (const stage of ["entry", "bind", "complete"]) {
          const controller = new AbortController();
          const reason = new Error("controlled cancellation at " + stage);
          const cancel = () => controller.abort(reason);
          const fixed = fixture(
            { ...stopped, finishReason: "length", text: "not JSON" },
            stage === "bind" ? cancel : undefined,
            stage === "complete" ? cancel : undefined,
          );
          if (stage === "entry") cancel();
          const diff = stage === "entry" ? "中".repeat(10_000) : "+ change";
          await assert.rejects(
            reviewDiff(fixed.client, card, diff, controller.signal),
            (error) => error === reason,
          );
          assert.equal(fixed.calls.binds, stage === "entry" ? 0 : 1);
          assert.equal(fixed.calls.adapters, stage === "complete" ? 1 : 0);
          assert.equal(fixed.calls.requests.length, stage === "complete" ? 1 : 0);
          if (stage === "complete") assert.equal(fixed.calls.requests[0].signal, controller.signal);
        }
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    hook.deregister();
  }
});
