// S6a only: actual summary request/response governance. All snapshot/model/native IO is controlled.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("DDD13 S6a: bounded summary requests preserve intent and reject incomplete answers", async (parent) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const require = createRequire(new URL("../../packages/core/package.json", import.meta.url));
  const ts = require("typescript");
  const zod = new URL("./index.js", pathToFileURL(require.resolve("zod/package.json"))).href;
  assert.equal(ts.version, "5.9.3");
  assert.equal(require("zod/package.json").version, "4.6.5");
  const allowed = new Set(
    [
      "ant/compact-session",
      "ant/context-budget",
      "context/compact-request",
      "context/request-view",
      "context/history-view",
      "context/estimate",
      "model/types",
      "context/compaction-budget-observation",
      "context/compaction-attempt-schema",
      "context/ant-mail-context",
      "context/user-file-view",
      "context/user-file-projection",
      "context/git-context",
      "context/skill-package-context",
      "context/write-domain-context",
      "context/skill-context",
      "context/file-attachment-schema",
      "context/user-file-history",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const sources = new Map([
    [
      "codant:compact-budget:snapshot",
      'export const snapshotHistory=()=>{throw new Error("Unselected native snapshot forbidden");};',
    ],
    ["codant:compact-budget:crypto", 'export {randomUUID,createHash} from "node:crypto";'],
    ["codant:compact-budget:path", 'export {relative,sep} from "node:path";'],
    // Only the unchanged legacy kept-tail helper uses this old estimator; no DDD14 claim.
    [
      "codant:compact-budget:context",
      "export const estimateTokens=text=>Math.ceil(text.length/4);",
    ],
  ]);
  const boundaries = new Map([
    ["node:crypto", "codant:compact-budget:crypto"],
    ["node:path", "codant:compact-budget:path"],
  ]);
  const loaded = new Set();
  const jobs = [],
    fixtures = [],
    acknowledged = new Map();
  let failed = false,
    failure;
  function own(original, kind) {
    const job = { original, kind, status: "pending", value: undefined, reason: undefined };
    jobs.push(job);
    job.observer = original.then(
      (value) => {
        job.status = "fulfilled";
        job.value = value;
      },
      (reason) => {
        job.status = "rejected";
        job.reason = reason;
      },
    );
    return original;
  }
  function retain(reason) {
    if (!failed) {
      failed = true;
      failure = reason;
    }
    globalThis[Symbol.for("codant.compact-request-budget.retained")] = {
      reason: failure,
      hook,
      jobs,
      acknowledged,
      fixtures,
      loaded,
      allowed,
      sources,
    };
  }
  async function confirmed(start) {
    const current = jobs.slice(start);
    assert.ok(
      current.every((job) => job.status !== "pending"),
      "Original operation remains pending",
    );
    await Promise.all(current.map((job) => job.observer));
    // Only a completely asserted child acknowledges its original negative operations.
    const rejected = current.filter((job) => job.kind === "compact" && job.status === "rejected");
    for (const job of current) {
      if (job.status !== "rejected") continue;
      assert.ok(
        job.kind === "compact" || rejected.some((root) => Object.is(root.reason, job.reason)),
      );
      acknowledged.set(job.original, job.reason);
    }
  }
  const t = {
    async test(name, body) {
      if (failed) throw failure;
      await parent.test(name, async () => {
        const start = jobs.length;
        try {
          await body();
          await confirmed(start);
        } catch (reason) {
          retain(reason);
          throw reason;
        }
      });
      if (failed) throw failure;
    },
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        if (boundaries.has(specifier))
          return { url: boundaries.get(specifier), shortCircuit: true };
        if (context.parentURL === new URL("ant/compact-session.ts", core).href) {
          if (specifier === "./context.js")
            return { url: "codant:compact-budget:context", shortCircuit: true };
          if (specifier === "./history-snapshot.js")
            return { url: "codant:compact-budget:snapshot", shortCircuit: true };
        }
        if (specifier === "zod") return { url: zod, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        throw new Error("Unaudited compact request import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited compact request source: " + url);
      loaded.add(url);
      return {
        format: "module",
        shortCircuit: true,
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          fileName: new URL(url).pathname,
          compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
        }).outputText,
      };
    },
  });
  try {
    const { runCompact: actualRunCompact, SUMMARIZE_PROMPT } = await import(
      new URL("ant/compact-session.ts", core)
    );
    const runCompact = (...args) => own(actualRunCompact(...args), "compact");
    const { buildCompactRequest } = await import(new URL("context/compact-request.ts", core));
    const { estimateMessage, estimateText, ITEM_LIMIT } = await import(
      new URL("context/estimate.ts", core)
    );
    const { ModelFailure, ConfigError } = await import(new URL("model/types.ts", core));
    const headings = ["任务意图", "生效约束", "已完成", "未知与风险", "下一步计划"];
    const summary = headings.map((name) => `## ${name}\n无`).join("\n\n");
    const result = (text = summary, extra = {}) => ({
      text,
      toolCalls: [],
      usage: {},
      finishReason: "stop",
      model: "fixture",
      ...extra,
    });
    const bound = { contextWindow: 16384, maxOutputTokens: 4096 };
    function replay(responses, signal) {
      const calls = [],
        counts = { snapshot: 0, bind: 0 };
      const fixture = {
        calls,
        counts,
        deps: {
          signal,
          snapshot: () => {
            counts.snapshot++;
            return own(Promise.resolve(), "snapshot");
          },
          modelClient: {
            bind: () => {
              counts.bind++;
              return own(Promise.resolve(bound), "bind");
            },
            adapterFor: (given) => {
              assert.equal(given, bound);
              return {
                complete(given, request) {
                  return own(
                    (async () => {
                      assert.equal(given, bound);
                      const index = calls.length;
                      calls.push(request);
                      assert.ok(index < responses.length, "unexpected extra model request");
                      const response = responses[index];
                      return typeof response === "function" ? response(request) : response;
                    })(),
                    "complete",
                  );
                },
              };
            },
          },
        },
      };
      fixtures.push(fixture);
      return fixture;
    }
    function freeze(value) {
      if (value && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    }
    function bounded(request, limits = bound) {
      const output = Math.min(
        limits.maxOutputTokens ?? 2048,
        2048,
        Math.floor(limits.contextWindow / 8),
      );
      assert.equal(request.maxOutputTokens, output);
      assert.deepEqual(request.tools, []);
      assert.equal(request.messages.length, 2);
      assert.deepEqual(request.messages[0], { role: "system", content: SUMMARIZE_PROMPT });
      const payload = request.messages[1];
      assert.equal(payload.role, "user");
      assert.ok(estimateText(payload.content) <= ITEM_LIMIT);
      assert.ok(estimateMessage(payload) <= Math.floor((limits.contextWindow - output - 64) * 0.5));
      assert.ok(
        request.messages.reduce((sum, m) => sum + estimateMessage(m), 0) + output <=
          limits.contextWindow,
      );
      return JSON.parse(payload.content);
    }

    await t.test(
      "actual compact request protects the complete latest text and projects bounded source records",
      async () => {
        const first = "最新真实意图：" + "新".repeat(1800),
          last = "LATEST_INTENT_END 保留完整尾意图";
        const instructions = "保留特别约束：" + "约".repeat(220) + " INSTRUCTIONS_END";
        const args = '{"path":"ARG_HEAD_' + "参".repeat(2300) + '_ARG_TAIL"}',
          output = "RESULT_HEAD_" + "返".repeat(4300) + "_RESULT_TAIL";
        const history = [
          { role: "system", content: "SOURCE_SYSTEM_MUST_NOT_ESCALATE" },
          ...Array.from({ length: 55 }, (_, index) => ({
            role: "assistant",
            content: `OLD_${index}_` + "旧".repeat(2200),
          })),
          {
            role: "user",
            content: [
              { type: "text", text: first },
              { type: "image", mime: "image/png", dataB64: "NEVER_SEND_BASE64" },
              { type: "text", text: last },
            ],
          },
          {
            role: "assistant",
            content: "执行记录",
            toolCalls: [{ callId: "call-precise", name: "read_file", arguments: args }],
            searchCalls: [
              {
                callId: "search-source",
                wire: "anthropic-messages",
                status: "completed",
                action: { type: "search", query: "public-query" },
                results: [
                  {
                    url: "https://example.com/source",
                    title: "PUBLIC_TITLE",
                    snippet: "PUBLIC_SNIPPET",
                    pageAge: "today",
                    encryptedContent: "NEVER_SEND_ENCRYPTED_RESULT",
                  },
                ],
              },
            ],
          },
          { role: "tool", toolCallId: "call-precise", name: "read_file", content: output },
        ];
        const before = structuredClone(history);
        freeze(history);
        const fixture = replay([result()]);
        const outcome = await runCompact(fixture.deps, history, instructions);
        assert.equal(outcome.summary, summary);
        assert.equal(outcome.originalCount, history.length);
        assert.deepEqual(fixture.counts, { snapshot: 1, bind: 1 });
        assert.equal(fixture.calls.length, 1);
        const request = fixture.calls[0],
          payload = bounded(request);
        assert.equal(payload.version, 1);
        assert.equal(payload.source, "session-model-view");
        assert.equal(payload.instructions, instructions);
        assert.equal(payload.latestUserIndex, 56);
        assert.ok(payload.omittedRecords > 0);
        assert.equal(
          payload.omittedRecords,
          history.filter((m) => m.role !== "system").length - payload.history.length,
        );
        assert.deepEqual(
          payload.history.map((m) => m.index),
          payload.history.map((m) => m.index).sort((a, b) => a - b),
        );
        const latest = payload.history.find((m) => m.index === payload.latestUserIndex);
        assert.ok(latest.content.startsWith(first));
        assert.ok(latest.content.endsWith(last));
        assert.match(latest.content, /图片已省略.*image\/png/u);
        assert.doesNotMatch(latest.content, /摘要输入已裁剪/u);
        const call = payload.history.find((m) => m.toolCalls)?.toolCalls[0],
          tool = payload.history.find((m) => m.role === "tool");
        assert.equal(call.callId, "call-precise");
        assert.equal(call.name, "read_file");
        assert.ok(call.arguments.startsWith('{"path":"ARG_HEAD_'));
        assert.ok(call.arguments.endsWith('_ARG_TAIL"}'));
        assert.match(call.arguments, /摘要输入已裁剪/u);
        assert.equal(tool.toolCallId, "call-precise");
        assert.equal(tool.name, "read_file");
        assert.ok(tool.content.startsWith("RESULT_HEAD_"));
        assert.ok(tool.content.endsWith("_RESULT_TAIL"));
        assert.match(tool.content, /摘要输入已裁剪/u);
        assert.match(payload.history.find((m) => m.search).search, /PUBLIC_SNIPPET/u);
        assert.doesNotMatch(
          JSON.stringify(request),
          /NEVER_SEND_BASE64|SOURCE_SYSTEM_MUST_NOT_ESCALATE|NEVER_SEND_ENCRYPTED_RESULT|encryptedContent/u,
        );
        assert.deepEqual(history, before);
        // Only the reservation branches; no provider or complete calls for these pure checks.
        for (const limited of [
          { contextWindow: 8192 },
          { contextWindow: 16384, maxOutputTokens: 512 },
        ])
          bounded(
            buildCompactRequest(limited, SUMMARIZE_PROMPT, [{ role: "user", content: "简短意图" }]),
            limited,
          );
        const tooLarge = freeze([{ role: "user", content: "新".repeat(11000) }]),
          untouched = structuredClone(tooLarge);
        const refused = replay([]);
        await assert.rejects(
          runCompact(refused.deps, tooLarge),
          (error) => error instanceof ConfigError && /意图|预算/u.test(error.message),
        );
        assert.equal(refused.calls.length, 0);
        assert.deepEqual(tooLarge, untouched);
        assert.throws(
          () =>
            buildCompactRequest(
              bound,
              SUMMARIZE_PROMPT,
              [{ role: "user", content: "短" }],
              "约".repeat(11000),
            ),
          ConfigError,
        );
      },
    );

    await t.test(
      "invalid answers reuse at most three requests; provider errors and cancellation publish nothing",
      async () => {
        const history = freeze([
          { role: "user", content: "当前意图" },
          { role: "assistant", content: "已知事实" },
        ]);
        const before = structuredClone(history),
          call = { callId: "not-executed", name: "read_file", arguments: "{}" };
        const sequences = [
          {
            responses: [
              result(""),
              result(summary, { finishReason: "length" }),
              result(summary, { finishReason: "tool_use", toolCalls: [call] }),
            ],
            success: false,
          },
          {
            responses: [
              result(summary, { searchCalls: [{ callId: "hosted-not-executed" }] }),
              result(summary + "超".repeat(1200)),
              result(),
            ],
            success: true,
          },
          {
            responses: [
              result(summary.replace("## 未知与风险\n无\n\n", "")),
              result(summary.replace("## 已完成", "## 生效约束")),
              result(summary.replace("## 生效约束\n无", "## 生效约束\n")),
            ],
            success: false,
          },
        ];
        for (const { responses, success } of sequences) {
          const fixture = replay(responses),
            operation = runCompact(fixture.deps, history, "保留约束");
          if (success) assert.equal((await operation).summary, summary);
          else await assert.rejects(operation, /五节|重试上限/u);
          assert.equal(fixture.calls.length, 3);
          assert.deepEqual(fixture.counts, { snapshot: 1, bind: 1 });
          for (const request of fixture.calls) {
            assert.deepEqual(request, fixture.calls[0]);
            bounded(request);
          }
          assert.deepEqual(history, before);
        }
        const auth = new ModelFailure("AUTH", "fixture authentication denied");
        const failed = replay([
          () => {
            throw auth;
          },
        ]);
        await assert.rejects(runCompact(failed.deps, history), (error) => error === auth);
        assert.equal(failed.calls.length, 1);
        const controller = new AbortController(),
          cause = new Error("fixture cancelled before publication");
        const cancelled = replay(
          [
            () => {
              controller.abort(cause);
              return result();
            },
          ],
          controller.signal,
        );
        await assert.rejects(runCompact(cancelled.deps, history), (error) => error === cause);
        assert.equal(cancelled.calls.length, 1);
        assert.equal(cancelled.calls[0].signal, controller.signal);
        assert.deepEqual(history, before);
      },
    );
    assert.equal(loaded.size, allowed.size);
    for (const job of jobs) {
      assert.notEqual(job.status, "pending");
      if (job.status === "rejected") {
        assert.equal(acknowledged.has(job.original), true);
        assert.equal(acknowledged.get(job.original), job.reason);
      }
    }
    hook.deregister();
  } catch (reason) {
    retain(reason);
    throw reason;
  }
});
