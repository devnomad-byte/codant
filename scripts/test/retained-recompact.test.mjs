// DDD14 S11: real compact leaves, fixed summary, and no persistence/model/Worker execution.
import { fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

function freeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test("DDD14 retained evidence survives recompact without restoring authority", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    [
      "ant/compact-enhanced",
      "ant/history-manager",
      "ant/retained-context",
      "context/estimate",
      "context/history-view",
      "model/types",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const zod = fixtureDependencyRoot("zod").href;
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zod), "utf8")).version, "4.6.5");
  const key = Symbol.for("codant.ddd14.retained-recompact"),
    previous = globalThis[key];
  const state = { denied: 0, loaded: new Set() };
  const deny = `const deny=()=>{globalThis[Symbol.for("codant.ddd14.retained-recompact")].denied++;
    throw new Error("Persistence is outside the retained-recompact fixture");};`;
  const sources = new Map([
    [
      "codant:recompact:fs",
      `${deny} export const mkdir=deny,open=deny,rename=deny,writeFile=deny;`,
    ],
    ["codant:recompact:reader", `${deny} export const readSavedSessionFile=deny;`],
    ["codant:recompact:view", `${deny} export const readModelView=deny;`],
  ]);
  let hook;
  globalThis[key] = state;
  try {
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (specifier === "node:fs/promises")
            return { url: "codant:recompact:fs", shortCircuit: true };
          if (specifier === "./session-history.js")
            return { url: "codant:recompact:reader", shortCircuit: true };
          if (specifier === "./model-view.js")
            return { url: "codant:recompact:view", shortCircuit: true };
          if (specifier === "zod")
            return { url: new URL("index.js", zod).href, shortCircuit: true };
          if (specifier.startsWith(".") && specifier.endsWith(".js")) {
            const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
            if (allowed.has(url)) return { url, shortCircuit: true };
          }
          if (specifier !== "node:path" && specifier !== "node:crypto")
            throw new Error("Unaudited retained-recompact import: " + specifier);
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return {
            format: "module",
            source: sources.get(url),
            shortCircuit: true,
          };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) throw new Error("Unaudited retained-recompact source: " + url);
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
    const { executeCompact, MAX_RETAINED_SINGLE } = await import(
      new URL("ant/compact-enhanced.ts", core)
    );
    const { RetainedContext } = await import(new URL("ant/retained-context.ts", core));
    const { estimateMessage } = await import(new URL("context/estimate.ts", core));
    const { ConfigError } = await import(new URL("model/types.ts", core));
    const envelope = (id, content, source = "retained-injection", role = "system") => ({
      id,
      createdAt: 456,
      source,
      message: { role, content },
    });
    const retained = (history) => history.filter((item) => item.source === "retained-injection");
    async function compact(history, retainedContext) {
      const calls = [];
      const output = await executeCompact(
        {
          retainedContext,
          hooks: [],
          strategy: {
            name: "fixed-summary",
            compact: async (given, hint) => {
              calls.push({ given, hint });
              return { summary: "固定交接摘要；不执行或重建任何授权。" };
            },
          },
        },
        {
          sessionId: "retained-recompact-fixture",
          history,
          trigger: "user-requested",
          phase: "pre-turn",
          instructions: "保留历史证据并遵守当前权限门。",
        },
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].given, history);
      assert.equal(calls[0].hint, "保留历史证据并遵守当前权限门。");
      return output;
    }

    await t.test(
      "keeps restored host envelopes, deduplicates exact bodies, and never infers facts",
      async () => {
        // S9's restore is not rerun: these are the host-sourced envelopes it supplies.
        const old = envelope(
          "restored-proof",
          "[宿主保留的已验证事实（不受压缩影响）：审批记录仅为历史证据，不新增权限；后续操作仍需按权限门判断。\n- [approval-grant] 本次已获批准：read_file → fixture/a.txt。\n]",
        );
        const oldDistinct = envelope("different-proof", old.message.content + " ");
        const user = envelope("literal-user", old.message.content, "user", "user");
        const ordinarySystem = envelope("literal-system", old.message.content, "system");
        const history = freeze([old, oldDistinct, user, ordinarySystem]);
        const before = structuredClone(history);
        const empty = new RetainedContext();
        freeze(empty.facts);
        let output = await compact(history, empty);
        assert.deepEqual(retained(output.newHistory), [old, oldDistinct]);
        assert.equal(retained(output.newHistory)[0], old);
        assert.equal(retained(output.newHistory)[0].message, old.message);
        assert.ok(output.newHistory.includes(user));
        assert.ok(!retained(output.newHistory).includes(ordinarySystem));
        assert.deepEqual(history, before);
        for (let repeat = 0; repeat < 3; repeat++) {
          const previousHistory = freeze(output.newHistory);
          output = await compact(previousHistory, empty);
          assert.equal(retained(output.newHistory).length, 2);
          assert.equal(retained(output.newHistory)[0], old);
          assert.equal(retained(output.newHistory)[1], oldDistinct);
        }
        assert.equal(empty.size, 0);
        assert.deepEqual(empty.facts, []);

        const current = new RetainedContext();
        current.add({
          kind: "user-directive",
          content: "继续当前范围",
          acceptedAt: 1,
          sourceSessionId: "fixture",
        });
        const currentBody = current.toInjectionMessages()[0].content;
        const matching = envelope("matching-old", currentBody);
        const duplicate = envelope("duplicate-old", currentBody);
        const currentBefore = structuredClone(current.facts);
        freeze(current.facts);
        const mergedHistory = freeze([old, matching, duplicate, user]);
        const mergedBefore = structuredClone(mergedHistory);
        output = await compact(mergedHistory, current);
        assert.deepEqual(retained(output.newHistory), [old, matching]);
        assert.equal(retained(output.newHistory)[1], matching);
        assert.deepEqual(mergedHistory, mergedBefore);
        const second = await compact(freeze(output.newHistory), current);
        assert.equal(retained(second.newHistory)[1], matching);
        assert.equal(retained(second.newHistory).length, 2);
        assert.deepEqual(current.facts, currentBefore);

        const freshOutput = await compact(freeze([old, user]), current);
        const fresh = retained(freshOutput.newHistory)[1];
        assert.equal(retained(freshOutput.newHistory)[0], old);
        assert.equal(fresh.source, "retained-injection");
        assert.equal(fresh.message.role, "system");
        assert.equal(fresh.message.content, currentBody);
        assert.deepEqual(current.facts, currentBefore);
      },
    );

    await t.test(
      "checks source qualification and exact hard limits before any strategy request",
      async () => {
        const empty = new RetainedContext();
        freeze(empty.facts);
        const sized = (id, bytes) =>
          envelope(
            id,
            id[0] + "中".repeat(Math.floor((bytes - 1) / 3)) + "x".repeat((bytes - 1) % 3),
          );
        const exact = sized("single-exact", (MAX_RETAINED_SINGLE - 8) * 3);
        assert.equal(estimateMessage(exact.message), MAX_RETAINED_SINGLE);
        assert.equal(retained((await compact(freeze([exact]), empty)).newHistory)[0], exact);
        const eight = freeze(
          Array.from({ length: 8 }, (_, i) => envelope("eight-" + i, "证据" + i)),
        );
        assert.equal(retained((await compact(eight, empty)).newHistory).length, 8);
        const totalExact = freeze([sized("a", 21846), sized("b", 21845), sized("c", 21845)]);
        assert.equal(
          totalExact.reduce((sum, item) => sum + Buffer.byteLength(item.message.content), 0),
          65536,
        );
        assert.ok(totalExact.reduce((sum, item) => sum + item.message.content.length, 0) < 65536);
        assert.ok(totalExact.every((item) => estimateMessage(item.message) <= MAX_RETAINED_SINGLE));
        assert.equal(retained((await compact(totalExact, empty)).newHistory).length, 3);

        async function rejected(history, context = empty) {
          const before = structuredClone(history),
            factsBefore = structuredClone(context.facts);
          freeze(history);
          freeze(context.facts);
          let strategyCalls = 0;
          await assert.rejects(
            executeCompact(
              {
                retainedContext: context,
                hooks: [],
                strategy: {
                  name: "must-not-run",
                  compact: async () => {
                    strategyCalls++;
                    throw new Error("Strategy must not receive rejected evidence");
                  },
                },
              },
              {
                sessionId: "retained-recompact-fixture",
                history,
                trigger: "user-requested",
                phase: "pre-turn",
              },
            ),
            (error) => error instanceof ConfigError && /保留|证据/.test(error.message),
          );
          assert.equal(strategyCalls, 0);
          assert.deepEqual(history, before);
          assert.deepEqual(context.facts, factsBefore);
        }
        await rejected([sized("single-over", (MAX_RETAINED_SINGLE - 8) * 3 + 1)]);
        await rejected([...eight, envelope("ninth", "第九条独立证据")]);
        await rejected([sized("a", 21846), sized("b", 21845), sized("c", 21846)]);
        // A duplicate must still be qualified before deduplication, not hidden by the valid first one.
        await rejected([
          envelope("valid", "相同正文"),
          envelope("bad-role", "相同正文", "retained-injection", "user"),
        ]);
        const malformedCurrent = new RetainedContext();
        malformedCurrent.toInjectionMessages = () => [
          { role: "user", content: "不合法的新宿主来源" },
        ];
        await rejected([], malformedCurrent);
        assert.equal(empty.size, 0);
      },
    );
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    hook?.deregister();
    if (previous === undefined) Reflect.deleteProperty(globalThis, key);
    else globalThis[key] = previous;
  }
});
