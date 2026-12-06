// Real save handler/Store in a retained fixture, then real Root/Hook/client/View with controlled RPC.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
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
        timer = setTimeout(() => reject(new Error("Remember scope fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Remember scope condition timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}

test("DDD12 S16: explicit personal or project memory saving", async (t) => {
  const packages = new URL("../../packages/", import.meta.url);
  const tui = new URL("cli/src/tui/", packages);
  const previousMemory = process.env.CODANT_MEMORY,
    previousDev = process.env.DEV,
    previousColor = process.env.NO_COLOR;
  delete process.env.CODANT_MEMORY;
  process.env.DEV = "false";
  process.env.NO_COLOR = "1";
  try {
    await t.test(
      "actual save RPC writes only the selected bucket and respects the write gate",
      async () => {
        // Finish and close real storage before adding the render fixture's core import boundaries.
        const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
        const { MemoryStore, projectScope } = await import(
          new URL("core/src/memory/store.ts", packages)
        );
        const { handleMemoryRequest } = await import(new URL("api/src/memory-rpc.ts", packages));
        const directory = await mkdtemp(join(tmpdir(), "codant-ddd12-remember-store-"));
        fixture.root = directory;
        fixture.calls.length = 0;
        fixture.faults.clear();
        const store = new MemoryStore(directory);
        const forbidden = [];
        for (const name of ["forget", "ratchet", "pruneByUsage", "resolveConflict"])
          store[name] = () => {
            forbidden.push(name);
            throw new Error("Maintenance is outside remember scope fixtures");
          };
        const request = async (params) => {
          const replies = [],
            errors = [];
          await handleMemoryRequest(
            "memory/save",
            params,
            store,
            (result) => replies.push(result),
            (code, message) => errors.push({ code, message }),
          );
          assert.deepEqual(errors, []);
          assert.equal(replies.length, 1);
          return replies[0];
        };
        try {
          const cwd = join(directory, "project"),
            scope = projectScope(cwd);
          const text = "保留  两个空格🙂\n下一行 --scope user 是正文";
          const project = await request({ text, cwd });
          const personal = await request({ text });
          assert.notEqual(project.id, personal.id);
          const originals = new Map();
          for (const [saved, expectedScope, bucket] of [
            [project, scope, join(store.root, "projects", scope)],
            [personal, "user", join(store.root, "user")],
          ]) {
            const card = await store.show(saved.id);
            assert.equal(card.scope, expectedScope);
            assert.equal(card.content, text);
            assert.equal(card.title, text.split("\n")[0]);
            assert.equal(card.type, "feedback");
            assert.equal(card.manual, true);
            assert.equal(card.importance, 8);
            assert.deepEqual(saved, { id: card.id, title: card.title });
            const topics = join(bucket, "topics"),
              names = await readdir(topics);
            assert.equal(names.length, 1);
            const path = join(topics, names[0]);
            originals.set(path, await readFile(path));
            assert.deepEqual(
              (await store.catalog(expectedScope)).map((row) => row.id),
              [saved.id],
            );
          }
          assert.deepEqual(await readdir(join(store.root, "projects")), [scope]);
          process.env.CODANT_MEMORY = "off";
          for (const params of [{ text: "拒绝个人写入" }, { text: "拒绝项目写入", cwd }]) {
            const before = fixture.calls.length;
            await assert.rejects(request(params), /记忆写入已关闭/);
            assert.equal(fixture.calls.length, before, "closed write gate precedes source IO");
          }
          delete process.env.CODANT_MEMORY;
          for (const [path, bytes] of originals) assert.deepEqual(await readFile(path), bytes);
          assert.equal((await store.catalog()).length, 2);
          assert.deepEqual(forbidden, []);
        } finally {
          delete process.env.CODANT_MEMORY;
          fixture.faults.clear();
          store.close();
          for (const db of fixture.databases) if (db.isOpen) db.close();
          fixture.databases.clear();
          t.diagnostic("Retained actual remember storage: " + directory);
        }
      },
    );

    await t.test(
      "real Root/Hook/client and Ink preserve scope and refuse unconfirmed saves",
      async () => {
        const { ui } = await import("./fixtures/memory-controls-render-loader.mjs");
        const { renderAudit } = await import("./fixtures/session-feedback-render-loader.mjs");
        const virtualNet = "codant:remember-scope-controlled-net";
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (
              context.parentURL === new URL("connection.ts", tui).href &&
              specifier === "node:net"
            )
              return { url: virtualNet, shortCircuit: true };
            return nextResolve(specifier, context);
          },
          load(url, context, nextLoad) {
            if (url === virtualNet)
              return {
                format: "module",
                shortCircuit: true,
                source: `
            import { EventEmitter } from "node:events";
            export function createConnection(endpoint) {
              if(endpoint !== "remember-owner-fixture") throw new Error("No native IPC in remember fixtures");
              const socket = new EventEmitter(); socket.destroyed = false;
              socket.write = () => { throw new Error("No socket writes in remember fixtures"); };
              socket.destroy = () => { if(!socket.destroyed) { socket.destroyed = true;
                queueMicrotask(() => socket.emit("close")); } return socket; };
              queueMicrotask(() => socket.emit("connect")); return socket;
            }`,
              };
            return nextLoad(url, context);
          },
        });
        const { rememberMemory } = await import(new URL("inventory-commands.ts", tui));
        const { TuiDaemonClient } = await import(new URL("connection.ts", tui));
        const { Root } = await import(new URL("root.tsx", tui));
        const { TuiView } = await import(new URL("view.tsx", tui));
        const { createElement } = await import("react");
        const { render, renderToString } = await import("ink");
        const directory = await mkdtemp(join(tmpdir(), "codant-ddd12-remember-frames-"));
        const parsed = [],
          notices = [];
        for (const input of [
          "",
          "--",
          "--scope",
          "--scope all note",
          "--scope user",
          "--scope user --",
          "--scope user --scope project note",
          "--unknown note",
          "--scope=project note",
        ])
          await rememberMemory(
            input,
            async (...args) => parsed.push(args),
            (text) => notices.push(text),
          );
        assert.deepEqual(parsed, []);
        assert.equal(notices.length, 9);
        for (const input of ["first  line\nnext --scope user", "--scope user -- --flag  body"])
          await rememberMemory(
            input,
            async (...args) => parsed.push(args),
            (text) => notices.push(text),
          );
        assert.deepEqual(parsed, [
          ["first  line\nnext --scope user", "project"],
          ["--flag  body", "user"],
        ]);

        const pending = new Set(),
          releases = new Set(),
          chunks = [];
        function own(operation) {
          pending.add(operation);
          void operation.then(
            () => pending.delete(operation),
            () => pending.delete(operation),
          );
          return operation;
        }
        function gate() {
          let release;
          const promise = new Promise((done) => {
            release = done;
          });
          releases.add(release);
          return { promise, release };
        }
        const direct = new TuiDaemonClient("remember-owner-fixture");
        // Keep the connected getter true to isolate socket ownership from the separate Hook guard.
        Object.defineProperty(direct, "connected", { get: () => true });
        ui.client = undefined;
        ui.connected = true;
        ui.calls.length = 0;
        ui.props = undefined;
        ui.model = undefined;
        let respond = () => ({ id: "project-default", title: "项目确认" });
        ui.transport = (params, method) => {
          assert.equal(method, "memory/save", "only the existing save RPC is allowed");
          return own(Promise.resolve().then(() => respond(params)));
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
        const messages = () => ui.props?.messages.map((message) => message.text) ?? [];
        const savedCount = () =>
          messages().filter((message) => message.startsWith("已记住")).length;
        const unknownCount = () =>
          messages().filter((message) => message.startsWith("保存结果未确认")).length;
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
            assert.ok(frame.includes(text), "Missing remember feedback: " + text);
          assert.ok(chunks.join("").length > 0);
          await writeFile(join(directory, name + ".txt"), frame, { flag: "wx" });
        }
        const closing = [];
        try {
          await within(direct.connect());
          const ack = gate(),
            directCalls = [];
          direct.call = async (method, params) => {
            directCalls.push({ method, params });
            return ack.promise;
          };
          const stale = own(direct.memorySave("old owner"));
          direct.disconnect();
          ack.release({ id: "stale", title: "must not confirm" });
          await assert.rejects(stale, /连接已变化/);
          assert.deepEqual(directCalls, [
            { method: "memory/save", params: { text: "old owner", cwd: process.cwd() } },
          ]);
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
          await command("/remember 项目  默认🙂");
          await until(() => savedCount() === 1);
          assert.deepEqual(ui.calls[0], {
            method: "memory/save",
            params: { text: "项目  默认🙂", cwd: process.cwd() },
          });
          await snapshot("project-confirmed", [
            "已记住（当前项目）",
            "project-default",
            "项目确认",
          ]);
          respond = () => ({ id: "project-explicit", title: "显式项目" });
          await command("/remember --scope project 正文  --scope user");
          await until(() => savedCount() === 2);
          assert.deepEqual(ui.calls[1].params, { text: "正文  --scope user", cwd: process.cwd() });
          const userAck = gate();
          respond = () => userAck.promise;
          await command("/remember --scope user -- --flag  个人约定");
          await until(() => ui.calls.length === 3);
          assert.deepEqual(ui.calls[2].params, { text: "--flag  个人约定" });
          assert.equal(savedCount(), 2, "a submitted request is not a confirmed save");
          userAck.release({ id: "personal-complete-id", title: "个人确认" });
          await until(() => savedCount() === 3);
          await snapshot("user-confirmed", [
            "用户记忆（跨项目）",
            "personal-complete-id",
            "个人确认",
          ]);
          await command("/remember --scope user --scope project note");
          await until(() => messages().some((text) => text.startsWith("用法：/remember")));
          assert.equal(ui.calls.length, 3);
          for (const result of [null, { id: " ", title: "title" }, { id: "id", title: " " }]) {
            const before = unknownCount(),
              calls = ui.calls.length;
            respond = () => result;
            await command("/remember --scope user 检查回执");
            await until(() => unknownCount() === before + 1);
            assert.equal(ui.calls.length, calls + 1, "invalid acknowledgements are not retried");
            assert.match(messages().at(-1), /保存结果未确认.*\/memory user.*保存回执无效/);
            assert.equal(savedCount(), 3);
          }
          respond = () => {
            throw new Error("记忆写入已关闭 fixture");
          };
          const unknown = unknownCount(),
            calls = ui.calls.length;
          await command("/remember 拒绝写入");
          await until(() => unknownCount() === unknown + 1);
          assert.equal(ui.calls.length, calls + 1);
          assert.match(
            messages().at(-1),
            /保存结果未确认.*\/memory project.*记忆写入已关闭 fixture/,
          );
          await snapshot("write-unconfirmed", [
            "保存结果未确认",
            "/memory project",
            "记忆写入已关闭 fixture",
          ]);
          const disconnectedAck = gate();
          respond = () => disconnectedAck.promise;
          await command("/remember --scope user 连接改变");
          await until(() => ui.calls.length === calls + 2);
          ui.connected = false;
          disconnectedAck.release({ id: "late", title: "late" });
          await until(() => unknownCount() === unknown + 2);
          assert.match(messages().at(-1), /保存结果未确认.*\/memory user.*连接已变化/);
          assert.equal(savedCount(), 3);
          assert.equal(ui.calls.length, calls + 2);
          assert.equal(renderAudit.terminalFallbacks, 0);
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
          for (const release of releases) release(null);
          await settle(async () => {
            await Promise.allSettled([...pending]);
            await new Promise((done) => setImmediate(done));
            await Promise.allSettled([...pending]);
          });
          await settle(() => direct.disconnect());
          if (app) {
            await settle(() => app.waitUntilRenderFlush());
            await settle(() => app.unmount());
            await settle(() => app.waitUntilExit());
          }
          await settle(() => input.destroy());
          await settle(() => output.destroy());
          ui.transport = undefined;
          t.diagnostic("Retained actual remember frames: " + directory);
        }
        if (closing.length)
          throw new AggregateError(
            [...(failure ? [failure] : []), ...closing],
            "Remember fixture closing failed",
          );
        if (failure) throw failure;
      },
    );
  } finally {
    if (previousMemory === undefined) delete process.env.CODANT_MEMORY;
    else process.env.CODANT_MEMORY = previousMemory;
    if (previousDev === undefined) delete process.env.DEV;
    else process.env.DEV = previousDev;
    if (previousColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousColor;
  }
});
