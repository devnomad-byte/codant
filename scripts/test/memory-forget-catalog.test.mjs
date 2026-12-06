// Actual target resolver and Root/Hook/client/View; reads and deletion acknowledgements are controlled.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Forget catalogue fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Forget catalogue condition timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}
function metadata(id = "historical-card", title = "共有  约定🙂") {
  return {
    id,
    title,
    scope: "fixture-project",
    topic: "fixture",
    type: "reference",
    importance: 7.5,
    strength: 3.125,
    created: "2026-10-03T00:00:00.000Z",
    modified: "2026-10-03T00:00:00.000Z",
    originSession: "retained-source.arc",
    manual: true,
    status: "active",
  };
}
function firstPage(card) {
  return {
    id: card.id,
    cursor: 0,
    content: "首段🙂",
    nextCursor: 4,
    version: "a".repeat(64),
    totalCharacters: 100,
    metadata: card,
  };
}

test("DDD12 S15b3: bounded explicit-ID and title forget resolution", async (t) => {
  const previousDev = process.env.DEV,
    previousColor = process.env.NO_COLOR;
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  const tui = new URL("../../packages/cli/src/tui/", import.meta.url);
  try {
    const { ui } = await import("./fixtures/memory-controls-render-loader.mjs");
    const { renderAudit } = await import("./fixtures/session-feedback-render-loader.mjs");
    const deniedNet = "codant:forget-catalog-native-net-denied";
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL === new URL("connection.ts", tui).href && specifier === "node:net")
          return { url: deniedNet, shortCircuit: true };
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === deniedNet)
          return {
            format: "module",
            shortCircuit: true,
            source:
              'export function createConnection(){throw new Error("Native IPC is outside forget catalogue fixtures");}',
          };
        return nextLoad(url, context);
      },
    });
    const { forgetMemory } = await import(new URL("inventory-commands.ts", tui));

    await t.test(
      "resolver requires an exact ID or a complete unique title result before one fake deletion",
      async () => {
        const run = async (input, options = {}) => {
          const calls = [],
            messages = [];
          const target = options.target ?? metadata();
          const daemon = {
            memory: {
              async read(params) {
                calls.push(["read", params]);
                return options.read ? options.read(params) : firstPage(target);
              },
              async catalog(params) {
                calls.push(["catalog", params]);
                return options.catalog
                  ? options.catalog(params)
                  : { data: [target], currentScope: params.scope };
              },
            },
            async memoryForget(id) {
              calls.push(["forget", id]);
              return options.remove ? options.remove(id) : true;
            },
          };
          await within(forgetMemory(input, daemon, (text) => messages.push(text)));
          return { calls, messages, text: messages.join("\n") };
        };
        for (const input of [
          "",
          "--",
          "--unknown value",
          "--scope foreign --title query",
          "--scope user",
          "--title",
          "--scope all --title",
          "--scope user --scope all --title query",
        ])
          assert.deepEqual(
            (await run(input)).calls,
            [],
            "invalid syntax must stop before any read or mutation",
          );
        for (const [input, id] of [
          ["historical-card", "historical-card"],
          ["ordinary ID with spaces", "ordinary ID with spaces"],
          ["-- --title-like-id", "--title-like-id"],
        ]) {
          const result = await run(input, { target: metadata(id) });
          assert.deepEqual(result.calls, [
            ["read", { id, cursor: 0 }],
            ["forget", id],
          ]);
          assert.match(result.text, /等待 daemon 确认/);
          assert.match(result.text, /已忘记/);
        }
        const target = metadata();
        const missing = await run(target.id, { read: async () => null });
        assert.deepEqual(missing.calls, [["read", { id: target.id, cursor: 0 }]]);
        assert.match(missing.text, /完整ID.*未提交删除.*--title/);
        for (const change of [
          { id: "other" },
          { cursor: 1 },
          { metadata: metadata("other") },
          { metadata: undefined },
        ]) {
          const result = await run(target.id, {
            read: async () => ({ ...firstPage(target), ...change }),
          });
          assert.equal(result.calls.filter(([method]) => method === "forget").length, 0);
          assert.match(result.text, /身份.*不一致/);
        }
        for (const [input, scope] of [
          ["--title two  words", "project"],
          ["--scope user --title two  words", "user"],
          ["--scope all --title two  words", "all"],
        ]) {
          const result = await run(input);
          assert.deepEqual(result.calls, [
            ["catalog", { scope, titleQuery: "two  words", limit: 5 }],
            ["forget", target.id],
          ]);
        }
        const candidates = Array.from({ length: 7 }, (_, index) =>
          metadata("mem-" + index, "共同\n\u001b[31m" + "长".repeat(100)),
        );
        for (const result of [
          { data: [], currentScope: "all" },
          { data: [], currentScope: "all", nextCursor: "more" },
          { data: [target], currentScope: "all", nextCursor: "more" },
          { data: candidates, currentScope: "all" },
        ]) {
          const observed = await run("--scope all --title common", { catalog: async () => result });
          assert.deepEqual(observed.calls, [
            ["catalog", { scope: "all", titleQuery: "common", limit: 5 }],
          ]);
          if (result.data.length === 0 && result.nextCursor === undefined)
            assert.match(observed.text, /未找到匹配标题/);
          else {
            assert.match(observed.text, /尚不能确定唯一匹配/);
            assert.match(observed.text, /\/memory all/);
            assert.doesNotMatch(observed.text, /匹配 \d+ 条|\u001b/);
            const lines = observed.text.split("\n").filter((line) => line.startsWith("mem-"));
            assert.ok(lines.length <= 5);
            for (const line of lines) assert.ok([...line.split(" · ")[1]].length <= 81);
            if (result.data === candidates) {
              assert.equal(lines.length, 5);
              assert.ok(!observed.text.includes("mem-5") && !observed.text.includes("mem-6"));
            }
          }
        }
        for (const input of [target.id, "--title common"]) {
          const unavailable = async () => {
            throw new Error("记忆浏览需要新版daemon，请升级并重新连接");
          };
          const result = await run(input, { read: unavailable, catalog: unavailable });
          assert.equal(result.calls.length, 1);
          assert.match(result.text, /读取记忆失败.*升级/);
        }
        for (const remove of [
          async () => false,
          async () => {
            throw new Error("lost fake acknowledgement");
          },
        ]) {
          const result = await run(target.id, { remove });
          assert.deepEqual(result.calls, [
            ["read", { id: target.id, cursor: 0 }],
            ["forget", target.id],
          ]);
          assert.match(result.text, /删除结果未确认.*核实.*再决定是否重试/);
          assert.doesNotMatch(result.text, /已忘记/);
        }
        for (const name of ["connection.ts", "useDaemon.ts", "daemon-types.ts"])
          assert.doesNotMatch(
            await readFile(new URL(name, tui), "utf8"),
            /\bmemory(?:List|Show)\b/,
          );
        const oldApi = await readFile(
          new URL("../../packages/api/src/client.ts", import.meta.url),
          "utf8",
        );
        assert.ok(oldApi.includes('"memory/list"') && oldApi.includes('"memory/show"'));
      },
    );

    await t.test(
      "real Root/Hook/client and Ink reject a continued title page and await the exact ID acknowledgement",
      async () => {
        const { Root } = await import(new URL("root.tsx", tui));
        const { TuiView } = await import(new URL("view.tsx", tui));
        const { createElement } = await import("react");
        const { render, renderToString } = await import("ink");
        const directory = await mkdtemp(join(tmpdir(), "codant-ddd12-forget-catalog-frames-"));
        const pending = new Set(),
          chunks = [];
        let resolveAck;
        const acknowledgement = new Promise((done) => {
          resolveAck = done;
        });
        const target = metadata("--historical-memory");
        ui.client = undefined;
        ui.connected = true;
        ui.calls.length = 0;
        ui.props = undefined;
        ui.model = undefined;
        ui.transport = (params, method) => {
          assert.ok(
            ["memory/catalog", "memory/read", "memory/forget"].includes(method),
            "No legacy full-list or unrelated RPC",
          );
          const operation = Promise.resolve().then(() => {
            if (method === "memory/catalog") {
              assert.deepEqual(params, {
                scope: "all",
                titleQuery: "共有  约定",
                limit: 5,
                cwd: process.cwd(),
              });
              return { data: [target], currentScope: "all", nextCursor: "more-matches" };
            }
            if (method === "memory/read") {
              assert.deepEqual(params, { id: target.id, cursor: 0 });
              return firstPage(target);
            }
            assert.deepEqual(params, { id: target.id });
            return acknowledgement;
          });
          pending.add(operation);
          void operation.then(
            () => pending.delete(operation),
            () => pending.delete(operation),
          );
          return operation;
        };
        const input = Object.assign(new PassThrough(), {
          isTTY: true,
          setRawMode() {},
          ref() {},
          unref() {},
        });
        const output = Object.assign(
          new Writable({
            write(chunk, _encoding, done) {
              chunks.push(String(chunk));
              done();
            },
          }),
          { columns: 120, rows: 38, isTTY: false },
        );
        let app, fatal, failure;
        const messages = () => ui.props?.messages.map((message) => message.text).join("\n") ?? "";
        const forgets = () => ui.calls.filter((call) => call.method === "memory/forget");
        async function command(text) {
          await until(() => ui.props?.draftLines.map((line) => line.text).join("\n") === "");
          input.write(text);
          await until(() => ui.props?.draftLines.map((line) => line.text).join("\n") === text);
          input.write("\r");
        }
        async function snapshot(name, expected) {
          await within(app.waitUntilRenderFlush());
          assert.equal(fatal, undefined);
          const frame = renderToString(createElement(TuiView, { model: ui.model }), {
            columns: 120,
          });
          for (const text of expected)
            assert.ok(frame.includes(text), "Missing actual forget feedback: " + text);
          assert.ok(chunks.join("").length > 0);
          await writeFile(join(directory, name + ".txt"), frame, { flag: "wx" });
        }
        const closing = [];
        try {
          app = render(
            createElement(Root, {
              options: { animation: false, ascii: true },
              version: "fixture",
              cwd: () => "fixture",
              closing: { current: false },
              onExit() {},
              onFatal(error) {
                fatal = error;
              },
            }),
            {
              stdin: input,
              stdout: output,
              stderr: output,
              debug: true,
              interactive: false,
              patchConsole: false,
              exitOnCtrlC: false,
              alternateScreen: false,
              kittyKeyboard: { mode: "disabled" },
              isScreenReaderEnabled: false,
              concurrent: false,
            },
          );
          await until(() => ui.client && ui.props);
          await command("/forget --scope all --title 共有  约定");
          await until(() => messages().includes("尚不能确定唯一匹配"));
          assert.equal(forgets().length, 0);
          assert.equal(ui.calls.length, 1);
          await snapshot("title-continuation", [
            "尚不能确定唯一匹配",
            "未提交删除",
            "/memory all",
            target.id,
          ]);
          await command("/forget -- " + target.id);
          await until(() => forgets().length === 1 && messages().includes("等待 daemon 确认"));
          assert.doesNotMatch(messages(), /已忘记/);
          await snapshot("id-waiting", ["正在删除记忆", "等待 daemon 确认", target.id]);
          resolveAck({ ok: true });
          await until(() => messages().includes("已忘记：" + target.id));
          await snapshot("id-confirmed", [
            "已忘记：" + target.id,
            target.title.replace(/\s+/g, " "),
          ]);
          assert.deepEqual(
            ui.calls.map((call) => call.method),
            ["memory/catalog", "memory/read", "memory/forget"],
          );
          assert.equal(forgets().length, 1);
          assert.equal(fatal, undefined);
        } catch (error) {
          failure = error;
        } finally {
          async function settle(operation) {
            try {
              await within(Promise.resolve().then(operation));
            } catch (error) {
              closing.push(error);
            }
          }
          resolveAck({ ok: false });
          await settle(async () => {
            await Promise.allSettled([...pending]);
            await new Promise((done) => setImmediate(done));
            await Promise.allSettled([...pending]);
          });
          if (app) {
            await settle(() => app.waitUntilRenderFlush());
            await settle(() => app.unmount());
            await settle(() => app.waitUntilExit());
          }
          await settle(() => input.destroy());
          await settle(() => output.destroy());
          ui.transport = undefined;
          t.diagnostic("Retained actual forget catalogue frames: " + directory);
        }
        if (closing.length)
          throw new AggregateError(
            [...(failure ? [failure] : []), ...closing],
            "Forget catalogue closing failed",
          );
        if (failure) throw failure;
      },
    );
    assert.equal(renderAudit.terminalFallbacks, 0);
  } finally {
    if (previousDev === undefined) delete process.env.DEV;
    else process.env.DEV = previousDev;
    if (previousColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousColor;
  }
});
