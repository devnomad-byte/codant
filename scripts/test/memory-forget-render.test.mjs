import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
        timer = setTimeout(() => reject(new Error("Forget UI operation timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function until(predicate) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("Forget UI condition timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}

function card(id, title) {
  return {
    id,
    title,
    scope: "fixture-project",
    topic: "fixture",
    type: "project",
    importance: 8,
    strength: 3,
    created: "2026-10-02T00:00:00.000Z",
    modified: "2026-10-02T00:00:00.000Z",
    manual: true,
    content: "受控传输提供的记忆正文；没有连接任何真实存储。",
  };
}

function readPage(value) {
  const { content, ...metadata } = value;
  return {
    id: metadata.id,
    cursor: 0,
    content,
    metadata,
    version: "a".repeat(64),
    totalCharacters: content.length,
  };
}

test("DDD12 forget UI resolves explicit IDs with isolated bootstrap and RPC", async (t) => {
  const tui = new URL("../../packages/cli/src/tui/", import.meta.url);
  const rootSource = await readFile(new URL("root.tsx", tui), "utf8");
  const submitSource = await readFile(new URL("root-submit.ts", tui), "utf8");
  assert.match(rootSource, /\bconfirmInput\s*=\s*useRootSubmit\(/);
  assert.ok(
    /forgetMemory\s*\(\s*trimmed\.slice/.test(submitSource),
    "Root submission must use the real forget workflow",
  );
  const loaderSource = await readFile(
    new URL("fixtures/memory-controls-render-loader.mjs", import.meta.url),
    "utf8",
  );
  assert.ok(
    loaderSource.includes(
      '["memory/set","memory/list","memory/forget","memory/catalog","memory/read","memory/save"]',
    ),
  );
  assert.ok(loaderSource.includes("ui.transport(params,method)"));
  assert.doesNotMatch(loaderSource, /\.connect\(|nextCall|originalCall/);
  const previousDev = process.env.DEV,
    previousColor = process.env.NO_COLOR;
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  try {
    const { ui } = await import("./fixtures/memory-controls-render-loader.mjs");
    const { renderAudit } = await import("./fixtures/session-feedback-render-loader.mjs");
    const { Root } = await import("../../packages/cli/src/tui/root.tsx");
    const { TuiView } = await import("../../packages/cli/src/tui/view.tsx");
    const { createElement } = await import("react");
    const { render, renderToString } = await import("ink");
    const frames = await mkdtemp(join(tmpdir(), "codant-ddd12-forget-frames-"));

    async function mount(body) {
      ui.client = undefined;
      ui.connected = true;
      ui.calls.length = 0;
      ui.props = undefined;
      ui.model = undefined;
      const deferred = new Set(),
        accepted = new Set(),
        chunks = [];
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
      const lookups = () =>
        ui.calls.filter((call) => ["memory/catalog", "memory/read"].includes(call.method));
      function transport(handler) {
        ui.transport = (params, method) => {
          assert.ok(["memory/forget", "memory/catalog", "memory/read"].includes(method));
          const operation = Promise.resolve().then(() => handler(params, method));
          accepted.add(operation);
          void operation.then(
            () => accepted.delete(operation),
            () => accepted.delete(operation),
          );
          return operation;
        };
      }
      function defer() {
        let resolve;
        const promise = new Promise((done) => (resolve = done));
        const wait = { resolve, promise: within(promise) };
        deferred.add(wait);
        void wait.promise.catch(() => undefined);
        return wait;
      }
      try {
        app = render(
          createElement(Root, {
            options: { animation: false, ascii: true },
            version: "fixture",
            cwd: () => "fixture",
            closing: { current: false },
            onExit() {},
            onFatal: (error) => (fatal = error),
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
        await body({
          messages,
          forgets,
          lookups,
          transport,
          defer,
          key(text) {
            input.write(text);
          },
          async command(text) {
            await until(() => ui.props?.draftLines.map((line) => line.text).join("\n") === "");
            input.write(text);
            await until(() => ui.props?.draftLines.map((line) => line.text).join("\n") === text);
            input.write("\r");
          },
          async snapshot(name, expected) {
            await within(app.waitUntilRenderFlush());
            assert.equal(fatal, undefined);
            const frame = renderToString(createElement(TuiView, { model: ui.model }), {
              columns: 120,
            });
            for (const text of expected)
              assert.ok(frame.includes(text), "Missing visible forget feedback: " + text);
            assert.ok(chunks.join("").length > 0);
            await writeFile(join(frames, name + ".txt"), frame, { flag: "wx" });
          },
        });
        assert.equal(fatal, undefined);
      } catch (error) {
        failure = error;
      } finally {
        const errors = [];
        async function settle(operation) {
          try {
            await within(Promise.resolve().then(operation));
          } catch (error) {
            errors.push(error);
          }
        }
        for (const wait of deferred) wait.resolve({ ok: false });
        await settle(async () => {
          await Promise.allSettled([...accepted, ...[...deferred].map((wait) => wait.promise)]);
          await new Promise((done) => setImmediate(done));
          await Promise.allSettled([...accepted]);
        });
        if (app) {
          await settle(() => app.waitUntilRenderFlush());
          await settle(() => app.unmount());
          await settle(() => app.waitUntilExit());
        }
        await settle(() => input.destroy());
        await settle(() => output.destroy());
        ui.transport = undefined;
        if (errors.length > 0)
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), ...errors],
            "Forget UI cleanup failed",
            { cause: failure ?? errors[0] },
          );
      }
      if (failure !== undefined) throw failure;
    }

    await t.test("exact full ID uses bounded read and waits for the real controlled ACK", () =>
      mount(async ({ command, messages, lookups, forgets, transport, defer, snapshot }) => {
        const target = card("mem-deadbeef", "准确目标");
        const wait = defer();
        transport(async (params, method) => {
          if (method === "memory/read") {
            assert.deepEqual(params, { id: target.id, cursor: 0 });
            return readPage(target);
          }
          assert.equal(method, "memory/forget");
          assert.deepEqual(params, { id: target.id });
          return wait.promise;
        });
        await command("/forget " + target.id);
        await until(() => forgets().length === 1 && messages().includes("等待 daemon 确认"));
        assert.equal(lookups().length, 1);
        assert.deepEqual(forgets()[0].params, { id: target.id });
        assert.doesNotMatch(messages(), /已忘记/);
        await snapshot("id-waiting", ["正在删除记忆", target.id, "等待 daemon 确认"]);
        wait.resolve({ ok: true });
        await until(() => messages().includes("已忘记：" + target.id));
        await snapshot("id-confirmed", ["已忘记：" + target.id, target.title]);
        assert.equal(forgets().length, 1);
      }),
    );

    await t.test("a unique ordinary title submits exactly its full ID", () =>
      mount(async ({ command, messages, lookups, forgets, transport, snapshot }) => {
        const target = card("mem-22222222", "唯一关键约定");
        transport(async (_params, method) =>
          method === "memory/catalog"
            ? {
                data: [readPage(target).metadata],
                currentScope: "fixture-project",
              }
            : { ok: true },
        );
        await command("/forget --title 唯一关键");
        await until(() => messages().includes("已忘记：" + target.id));
        assert.equal(lookups().length, 1);
        assert.deepEqual(
          forgets().map((call) => call.params),
          [{ id: target.id }],
        );
        await snapshot("unique-title", ["已忘记：" + target.id, target.title]);
      }),
    );

    await t.test(
      "ambiguity is bounded and the omitted candidate ID is reachable in real details",
      () =>
        mount(async ({ command, key, messages, lookups, forgets, transport, snapshot }) => {
          const catalog = Array.from({ length: 7 }, (_, index) =>
            card(
              "mem-" + (index + 1).toString(16).padStart(8, "0"),
              index === 0 ? "共有\n\x1b[31m" + "长".repeat(100) : "共有约定" + index,
            ),
          );
          transport(async (params, method) => {
            if (method === "memory/catalog") {
              assert.equal(params.scope, "project");
              const filtered = params.titleQuery === "共有";
              assert.equal(params.limit, filtered ? 5 : 20);
              return {
                data: (filtered ? catalog.slice(0, 5) : catalog).map(
                  ({ content, ...metadata }) => metadata,
                ),
                currentScope: "fixture-project",
                ...(filtered ? { nextCursor: "remaining-matches" } : {}),
              };
            }
            assert.equal(method, "memory/read");
            assert.deepEqual(params, { id: catalog[6].id, cursor: 0 });
            const { content, ...metadata } = catalog[6];
            return {
              id: metadata.id,
              cursor: 0,
              content,
              metadata,
              version: "a".repeat(64),
              totalCharacters: content.length,
            };
          });
          await command("/forget --title 共有");
          await until(() => messages().includes("尚不能确定唯一匹配"));
          assert.equal(lookups().length, 1);
          assert.equal(forgets().length, 0);
          const ambiguity = ui.props.messages.find((message) =>
            message.text.startsWith("尚不能确定唯一匹配"),
          ).text;
          const candidates = ambiguity.split("\n").filter((line) => line.startsWith("mem-"));
          assert.equal(candidates.length, 5);
          for (const [index, line] of candidates.entries()) {
            assert.ok(line.startsWith(catalog[index].id + " · "));
            assert.ok([...line.split(" · ")[1]].length <= 81);
            assert.doesNotMatch(line, /\x1b|\r|\n/);
          }
          assert.ok(!ambiguity.includes(catalog[5].id));
          assert.ok(!ambiguity.includes(catalog[6].id));
          await snapshot("ambiguous", [
            "尚不能确定唯一匹配",
            "未提交删除",
            ...catalog.slice(0, 5).map((entry) => entry.id),
            "/memory project",
          ]);
          await command("/memory");
          await until(() => ui.props?.memoryOpen && ui.props.memory?.catalog.data.length === 7);
          for (let cursor = 1; cursor <= 6; cursor++) {
            key("\x1b[B");
            await until(() => ui.props.memory.catalog.selected === cursor);
          }
          key("\r");
          await until(
            () =>
              ui.props.memory.mode === "detail" &&
              ui.props.memory.detail?.id === catalog[6].id &&
              !ui.props.memory.detail.loading,
          );
          await snapshot("omitted-id-detail", [
            "记忆详情 · fixture-project",
            "ID：" + catalog[6].id,
            catalog[6].title,
          ]);
          assert.equal(lookups().length, 3);
          assert.equal(ui.calls.filter((call) => call.method === "memory/catalog").length, 2);
          assert.equal(ui.calls.filter((call) => call.method === "memory/read").length, 1);
          assert.equal(forgets().length, 0);
        }),
    );

    await t.test("empty input, unknown memory ID and an ordinary miss never submit forget", () =>
      mount(async ({ command, messages, lookups, forgets, transport, snapshot }) => {
        transport(async (_params, method) => {
          if (method === "memory/read") return null;
          assert.equal(method, "memory/catalog");
          return { data: [], currentScope: "fixture-project" };
        });
        await command("/forget");
        await until(() => messages().includes("用法：/forget [--] <完整ID>"));
        assert.equal(ui.calls.length, 0);
        await snapshot("empty-usage", ["用法：/forget [--] <完整ID>", "--title <关键词>"]);
        await command("/forget mem-99999999");
        await until(() => messages().includes("未找到该完整ID，未提交删除"));
        assert.equal(ui.calls.filter((call) => call.method === "memory/catalog").length, 0);
        await command("/forget --title 无匹配词");
        await until(() => messages().includes("所选范围未找到匹配标题，未提交删除"));
        assert.equal(lookups().length, 2);
        assert.equal(forgets().length, 0);
        assert.doesNotMatch(messages(), /正在删除记忆|已忘记/);
        await snapshot("unknown-id-and-title", [
          "未找到该完整ID",
          "所选范围未找到匹配标题",
          "未提交删除",
        ]);
      }),
    );

    await t.test(
      "false, transport rejection and read failure stay honest without automatic retries",
      () =>
        mount(async ({ command, messages, lookups, forgets, transport, snapshot }) => {
          const target = card("mem-55555555", "失败目标");
          transport(async (_params, method) =>
            method === "memory/read" ? readPage(target) : { ok: false },
          );
          await command("/forget " + target.id);
          await until(() => messages().includes("删除结果未确认"));
          assert.doesNotMatch(messages(), /已忘记/);
          await snapshot("false-unconfirmed", ["删除结果未确认", "先查看 /memory all 核实"]);
          const count = messages().split("删除结果未确认").length - 1;
          transport(async (_params, method) => {
            if (method === "memory/read") return readPage(target);
            throw new Error("Controlled memory/forget timeout");
          });
          await command("/forget " + target.id);
          await until(() => messages().split("删除结果未确认").length - 1 === count + 1);
          assert.equal(forgets().length, 2);
          assert.doesNotMatch(messages(), /已忘记/);
          await snapshot("transport-unconfirmed", ["删除结果未确认", "再决定是否重试"]);
          transport(async (_params, method) => {
            assert.equal(method, "memory/read");
            throw new Error("Controlled memory/read failure");
          });
          await command("/forget " + target.id);
          await until(() => messages().includes("读取记忆失败，未提交删除"));
          assert.equal(lookups().length, 3);
          assert.equal(forgets().length, 2);
          assert.doesNotMatch(messages(), /已忘记/);
          await snapshot("read-failed", ["读取记忆失败", "未提交删除"]);
          for (const response of [{}, { ...readPage(target), metadata: { id: target.id } }]) {
            const failedReads = messages().split("读取记忆失败，未提交删除").length - 1;
            transport(async (_params, method) => {
              assert.equal(method, "memory/read");
              return response;
            });
            await command("/forget " + target.id);
            await until(
              () => messages().split("读取记忆失败，未提交删除").length - 1 === failedReads + 1,
            );
            assert.equal(forgets().length, 2);
            assert.doesNotMatch(messages(), /已忘记/);
          }
          await snapshot("malformed-read", ["读取记忆失败", "未提交删除"]);
          await new Promise((done) => setTimeout(done, 30));
          assert.equal(lookups().length, 5);
          assert.equal(forgets().length, 2);
        }),
    );
    assert.equal(renderAudit.terminalFallbacks, 0);
    t.diagnostic("Retained actual Ink forget frames: " + frames);
  } finally {
    if (previousDev === undefined) delete process.env.DEV;
    else process.env.DEV = previousDev;
    if (previousColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousColor;
  }
});
