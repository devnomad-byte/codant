import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
function gate() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}
async function until(predicate) {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("UI condition timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("DDD12 actual control UI with isolated bootstrap/transport", async (t) => {
  const source = await readFile(
    new URL("../../packages/cli/src/tui/root.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(/daemonHook\s*\.memorySet/.test(source), "Root must call the real memory setter");
  assert.doesNotMatch(source, /本轮 daemon 生效/);
  const oldDev = process.env.DEV,
    oldColor = process.env.NO_COLOR;
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  try {
    const { ui } = await import("./fixtures/memory-controls-render-loader.mjs");
    const { renderAudit } = await import("./fixtures/session-feedback-render-loader.mjs");
    const { Root } = await import("../../packages/cli/src/tui/root.tsx");
    const { TuiView } = await import("../../packages/cli/src/tui/view.tsx");
    const { createElement } = await import("react");
    const { render, renderToString } = await import("ink");
    const frames = await mkdtemp(join(tmpdir(), "codant-ddd12-control-frames-"));
    async function mount(body) {
      ui.client = undefined;
      ui.connected = true;
      ui.calls.length = 0;
      ui.model = undefined;
      ui.props = undefined;
      const pending = new Set(),
        chunks = [],
        input = Object.assign(new PassThrough(), {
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
        { columns: 100, rows: 28, isTTY: false },
      );
      let fatal, app, failure;
      const messages = () => ui.props?.messages.map((m) => m.text).join("\n") ?? "";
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
          pending,
          async command(text) {
            input.write(text);
            await until(() => ui.props?.draftLines.map((l) => l.text).join("\n") === text);
            input.write("\r");
          },
          async snapshot(name, expected) {
            await app.waitUntilRenderFlush();
            assert.equal(fatal, undefined);
            const frame = renderToString(createElement(TuiView, { model: ui.model }), {
              columns: 100,
            });
            for (const text of expected)
              assert.ok(frame.includes(text), "Missing visible control feedback: " + text);
            assert.ok(chunks.join("").length);
            await writeFile(join(frames, name + ".txt"), frame, { flag: "wx" });
          },
        });
      } catch (error) {
        failure = { error };
      } finally {
        const errors = [];
        async function settle(operation) {
          try {
            await operation();
          } catch (error) {
            errors.push(error);
          }
        }
        for (const deferred of pending)
          await settle(() => deferred.resolve({ write: false, read: false }));
        if (app) {
          await settle(() => app.waitUntilRenderFlush());
          await settle(() => app.unmount());
          await settle(() => app.waitUntilExit());
        }
        await settle(() => input.destroy());
        await settle(() => output.destroy());
        if (errors.length)
          throw new AggregateError(
            failure ? [failure.error, ...errors] : errors,
            "Control UI cleanup failed",
            failure ? { cause: failure.error } : undefined,
          );
      }
      if (failure) throw failure.error;
    }
    await t.test("write close waits real callback, confirmed read scope renders", () =>
      mount(async ({ command, messages, snapshot, pending }) => {
        const wait = gate();
        pending.add(wait);
        ui.transport = async () => wait.promise;
        await command("/memory write off");
        await until(() => ui.calls.length === 1);
        assert.deepEqual(ui.calls[0], { method: "memory/set", params: { write: false } });
        assert.doesNotMatch(messages(), /全局记忆写入已关闭/);
        await snapshot("write-waiting", ["正在关闭全局记忆写入", "等待已接受写入完成"]);
        wait.resolve({ write: false, read: true });
        await until(() => messages().includes("全局记忆写入已关闭并保存"));
        await snapshot("write-confirmed", ["全局记忆写入已关闭并保存"]);
        ui.transport = async () => ({ write: false, read: false });
        await command("/memory read off");
        await until(() => messages().includes("后续注入/检索已停"));
        assert.match(messages(), /所有连接及重启生效.*已有上下文仍保留/);
        await snapshot("read-confirmed", ["全局记忆读取已关闭并保存", "已有上下文仍保留"]);
      }),
    );
    await t.test("env preference and timed-out outcomes remain honest without retry", () =>
      mount(async ({ command, messages, snapshot }) => {
        ui.transport = async () => ({ write: false, read: false });
        await command("/memory read on");
        await until(() => messages().includes("开启偏好已保存"));
        assert.deepEqual(ui.calls[0].params, { read: true });
        assert.doesNotMatch(messages(), /读取已开启/);
        await snapshot("env-disabled", ["开启偏好已保存", "当前仍关闭"]);
        ui.transport = async () => {
          throw new Error("request memory/set timeout (30s)");
        };
        await command("/memory read off");
        await until(() => messages().includes("结果未确认"));
        assert.match(messages(), /request memory\/set timeout/);
        await snapshot("unknown-timeout", ["记忆设置结果未确认"]);
        await new Promise((done) => setTimeout(done, 30));
        assert.equal(ui.calls.length, 2);
      }),
    );
    await t.test("actual useDaemon rejects a disconnected late acknowledgement", () =>
      mount(async ({ command, messages, snapshot, pending }) => {
        const wait = gate();
        pending.add(wait);
        ui.transport = async () => wait.promise;
        await command("/memory read off");
        await until(() => ui.calls.length === 1);
        ui.connected = false;
        wait.resolve({ write: false, read: false });
        await until(() => messages().includes("连接已变化"));
        assert.doesNotMatch(messages(), /全局记忆读取已关闭/);
        await snapshot("late-disconnect", ["记忆设置结果未确认", "连接已变化"]);
        assert.equal(ui.calls.length, 1);
      }),
    );
    assert.equal(renderAudit.terminalFallbacks, 0);
    t.diagnostic("Retained actual Ink frames: " + frames);
  } finally {
    if (oldDev === undefined) delete process.env.DEV;
    else process.env.DEV = oldDev;
    if (oldColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = oldColor;
  }
});
