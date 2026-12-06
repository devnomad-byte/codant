// DDD23 S6 NEW: actual mounted Root/React/Ink, finite keyboard/paste and wire boundary.
import nativeAssert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve, basename, sep } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { withMcpTuiEnvironment, bounded, tick, retainMcpTuiFailure } from "./mcp-tui-loader.mjs";
import { finiteMcpTuiPeer } from "./mcp-tui-ports.mjs";
const clean = (value) => value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (value) => clean(value).replace(/\s+/gu, "");
export async function withMcpTuiRoot(t, body) {
  return withMcpTuiEnvironment(t, async (env) => {
    const assert = Object.fromEntries(
      ["ok", "equal", "match", "deepEqual"].map((name) => [
        name,
        (...args) => env.checked(() => nativeAssert[name](...args)),
      ]),
    );
    let mounts = 0;
    async function mount(name, mountedBody, options = {}) {
      assert.match(name, /^[a-z0-9-]+$/);
      assert.ok(mounts++ < 8);
      const ctx = {
        name,
        size: { columns: 120, rows: 36 },
        subscriptions: 0,
        frames: [],
        errors: [],
        operations: [],
        jobs: new Map(),
        streams: [],
        writes: [],
        imageOwners: [],
        computerClose: { current: undefined },
        setupClose: { current: undefined },
        fatals: [],
        exits: [],
        images: new Map(),
        closed: false,
        closing: { current: false },
        cursor: {
          setCursorPosition(position) {
            ctx.cursorPosition = position;
          },
        },
      };
      env.setActive(ctx);
      const peer = finiteMcpTuiPeer(env.protocol, {
        ...options,
        checked: env.checked,
        own: (original, label, lifecycle) => env.own(original, label, ctx, lifecycle),
      });
      ctx.peer = peer;
      env.checked(() => options.setup?.(peer));

      let app,
        outputBytes = 0,
        snapshotBytes = 0,
        snapshots = 0;
      ctx.track = (promise) =>
        env.checked(() => {
          assert.ok(ctx.operations.length < 128);
          ctx.operations.push(promise);
          return env.own(promise, "explicit original operation", ctx);
        });
      const observeStream = (stream, label) => {
        const row = { stream, label, closed: false, errors: [], destroyCalls: 0 };
        row.original = env.own(
          new Promise((resolve) =>
            stream.once("close", () => {
              row.closed = true;
              resolve();
            }),
          ),
          label + " first close",
          ctx,
          true,
        );
        stream.on("error", (cause) => row.errors.push(cause));
        ctx.streams.push(row);
        return stream;
      };
      ctx.createImageInputs = () => {
        assert.ok(ctx.imageOwners.length < 2);
        const owner = { closed: false, active: 0, reads: [], drains: [] };
        ctx.imageOwners.push(owner);
        return {
          get hasActiveWork() {
            return owner.active > 0;
          },
          readFile(workspace, source, signal, detail) {
            assert.equal(owner.closed, false);
            assert.equal(resolve(workspace), resolve("D:/fixture/codant-project"));
            const target = resolve(workspace, source),
              bytes = ctx.images.get(target);
            assert.ok(
              target.startsWith(resolve(workspace) + sep) && bytes && bytes.length <= 80 * 1024,
            );
            const original = (async () => {
              owner.active++;
              try {
                signal?.throwIfAborted();
                const image = env.inputImageSchema.parse({
                  mime: "image/png",
                  dataB64: bytes.toString("base64"),
                  detail,
                });
                return { image, name: basename(target), sizeBytes: bytes.length };
              } finally {
                owner.active--;
              }
            })();
            owner.reads.push(original);
            return env.own(original, "RAM acquisition read", ctx);
          },
          drain() {
            assert.equal(owner.closed, false);
            assert.equal(owner.active, 0);
            const original = Promise.resolve([]);
            owner.closed = true;
            owner.drains.push(original);
            return env.own(original, "RAM acquisition original drain", ctx, true);
          },
          readClipboard: () => env.deny("native", "clipboard acquisition"),
          readScreen: () => env.deny("native", "screen acquisition"),
          screenTargets: () => env.deny("native", "screen targets"),
          cancelScreen: () => env.deny("native", "screen cancel"),
        };
      };
      let clipboardCloses = 0;
      ctx.copy = new env.CopyController(
        {
          copy: () => env.deny("native", "clipboard write"),
          close: () => {
            assert.equal(++clipboardCloses, 1);
            return env.own(Promise.resolve(), "RAM clipboard original close", ctx, true);
          },
        },
        () => env.deny("native", "history copy read"),
      );
      const input = observeStream(
        Object.assign(new PassThrough(), {
          isTTY: false,
          setRawMode() {
            return env.deny("rawInput", "setRawMode");
          },
        }),
        "private stdin",
      );
      const memoryStream = (values, output) =>
        observeStream(
          Object.assign(
            new Writable({
              write(chunk, _encoding, done) {
                const row = { original: done, calls: 0, settled: false };
                assert.ok(ctx.writes.length < 2400);
                ctx.writes.push(row);
                env.checked(() => {
                  const text = String(chunk);
                  outputBytes += Buffer.byteLength(text);
                  assert.ok(values.length < 1200 && outputBytes <= 8 * 1024 * 1024);
                  values.push(text);
                  if (output && text.trim()) ctx.lastFrame = text;
                  row.calls++;
                  done();
                  row.settled = true;
                });
              },
            }),
            { columns: ctx.size.columns, rows: ctx.size.rows, isTTY: false },
          ),
          output ? "private stdout" : "private stderr",
        );
      const stdout = memoryStream(ctx.frames, true),
        stderr = memoryStream(ctx.errors, false);
      const node = () =>
        env.React.createElement(env.Root, {
          copy: ctx.copy,
          computerClose: ctx.computerClose,
          setupClose: ctx.setupClose,
          options: {
            ascii: true,
            animation: false,
            mode: options.initialMode ?? "confirm",
            continueLast: options.continueLast ?? false,
          },
          version: "S6-fixture",
          cwd: () => "D:/fixture/codant-project",
          closing: ctx.closing,
          onExit: (code) => ctx.exits.push(code),
          onFatal: (error) => ctx.fatals.push(error),
        });
      ctx.flush = async () => {
        for (const [timer] of [...env.timers])
          if (timer.kind === "Timeout" && [32, 50, 100].includes(timer.delay)) {
            env.timers.delete(timer);
            timer.fn(...timer.args);
          }
        await bounded(app.waitUntilRenderFlush());
        await tick();
        assert.deepEqual(ctx.fatals, []);
      };
      ctx.advance = async () => {
        env.advanceTime(2000);
        for (const [timer] of [...env.timers])
          if (timer.kind === "Timeout" && timer.delay <= 2000) {
            env.timers.delete(timer);
            timer.fn(...timer.args);
          }
        await ctx.flush();
      };
      ctx.wait = async (predicate) => {
        for (let step = 0; step < 120; step++) {
          await ctx.flush();
          if (predicate()) return;
        }
        throw new Error(
          "S6 observation did not converge: " +
            name +
            "; requests=" +
            peer.state.requests.map((v) => v.method).join(",") +
            "; screen=" +
            ctx.text().slice(-1800),
        );
      };
      ctx.key = async (text = "", key = {}) => {
        assert.equal(typeof ctx.input, "function");
        ctx.input(text, key);
        await ctx.flush();
      };
      ctx.type = async (text) => {
        assert.equal(typeof ctx.paste, "function");
        ctx.paste(text);
        await ctx.flush();
      };
      ctx.text = () => clean(ctx.lastFrame ?? "");
      ctx.inputState = () => {
        assert.ok(ctx.rootInputArgs?.[0]);
        return ctx.rootInputArgs[0];
      };
      ctx.panel = () => {
        assert.ok(ctx.mcpPanel?.browser);
        return ctx.mcpPanel;
      };
      ctx.model = () => ctx.inputState().modelRef.current;
      ctx.draft = () => ctx.inputState().composerRef.current.text;
      ctx.attachments = () => {
        assert.ok(ctx.imageDraft);
        return ctx.imageDraft.images;
      };
      // Arrange a fresh draft through the real Composer, then the real paste/key handlers submit it.
      ctx.setDraft = async (text) => {
        ctx.inputState().composerRef.current.clear();
        await ctx.type(text);
        if (!text) await ctx.key("", { backspace: true });
      };
      ctx.command = async (text) => {
        await ctx.setDraft(text);
        await ctx.key("", { return: true });
      };
      ctx.addImage = async (label, size = 16) => {
        assert.match(label, /^[a-z0-9-]+$/);
        assert.ok(ctx.images.size < 4 && size >= 8 && size <= 80 * 1024);
        const path = resolve("D:/fixture/codant-project/" + label + ".png"),
          bytes = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
            "base64",
          );
        ctx.images.set(path, bytes);
        const prior = ctx.attachments().length;
        await ctx.command("/image " + path);
        await ctx.wait(() => ctx.attachments().length === prior + 1);
        return ctx.attachments().at(-1);
      };
      ctx.resize = async (columns, rows = 24) => {
        assert.ok(columns >= 10 && columns <= 160 && rows >= 8 && rows <= 60);
        ctx.size = { columns, rows };
        stdout.columns = columns;
        stdout.rows = rows;
        app.rerender(node());
        await ctx.flush();
      };
      ctx.frame = async (label, expected, absent = []) => {
        assert.match(label, /^[a-z0-9-]+$/);
        await ctx.flush();
        const text = ctx.text();
        assert.ok(text.trim());
        for (const part of expected)
          assert.ok(compact(text).includes(compact(part)), "Actual frame missing " + part);
        for (const part of absent)
          assert.ok(!compact(text).includes(compact(part)), "Actual frame falsely shows " + part);
        assert.ok(text.split("\n").length <= ctx.size.rows - 1);
        assert.ok(text.split("\n").every((line) => env.stringWidth(line) <= ctx.size.columns - 1));
        snapshotBytes += Buffer.byteLength(text);
        assert.ok(
          snapshots++ < 48 &&
            Buffer.byteLength(text) <= 64 * 1024 &&
            snapshotBytes <= 2 * 1024 * 1024,
        );
        await env.own(
          writeFile(join(env.frameRoot, name + "-" + label + ".txt"), text, {
            flag: "wx",
            encoding: "utf8",
          }),
          "original frame file write",
          ctx,
        );
      };
      ctx.sends = () => peer.state.requests.filter((row) => row.method === "session/send");
      ctx.calls = (method) => peer.state.requests.filter((row) => row.method === method);
      ctx.uuidCount = env.uuidCount;
      try {
        app = env.ink.render(node(), {
          stdin: input,
          stdout,
          stderr,
          debug: true,
          interactive: false,
          patchConsole: false,
          exitOnCtrlC: false,
          alternateScreen: false,
          kittyKeyboard: { mode: "disabled" },
          isScreenReaderEnabled: false,
          concurrent: false,
        });
        ctx.app = app;
        ctx.exited = env.own(app.waitUntilExit(), "first public Ink waitUntilExit", ctx, true);
        await ctx.flush();
        await mountedBody(ctx);
        for (let step = 0; step < 4; step++) await tick();
        env.assertHealthy();
        peer.assertIdle();
        assert.ok(ctx.writes.every((row) => row.settled && row.calls === 1));
        assert.ok(
          [...ctx.jobs.values()].every((row) => row.lifecycle || row.settled),
          "Original body work pending before normal unmount",
        );
        assert.ok(ctx.imageOwners.every((owner) => owner.active === 0));
        assert.ok(ctx.streams.every((row) => !row.closed && row.errors.length === 0));
        ctx.closing.current = true;
        ctx.unmountCalls = (ctx.unmountCalls ?? 0) + 1;
        assert.equal(ctx.unmountCalls, 1);
        app.unmount();
        await bounded(ctx.exited);
        for (const ref of [ctx.computerClose, ctx.setupClose])
          if (ref.current)
            await bounded(env.own(ref.current(), "original feature close", ctx, true));
        await bounded(env.own(ctx.copy.close(), "actual CopyController close", ctx, true));
        for (let step = 0; step < 8; step++) await tick();
        assert.ok(
          ctx.imageOwners.every(
            (owner) => owner.closed && owner.active === 0 && owner.drains.length === 1,
          ),
        );
        assert.equal(clipboardCloses, 1);
        peer.close(true);
        for (const row of peer.state.closes) await bounded(row.original);
        assert.equal(ctx.subscriptions, 0);
        assert.equal(ctx.input, undefined);
        assert.equal(ctx.paste, undefined);
        assert.equal(ctx.cursorPosition, undefined);
        assert.equal(env.timers.size, 0);
        assert.deepEqual(ctx.fatals, []);
        for (const row of ctx.streams) {
          assert.equal(row.closed, false);
          assert.equal(++row.destroyCalls, 1);
          row.stream.destroy();
          await bounded(row.original);
          assert.equal(row.closed, true);
          assert.equal(row.errors.length, 0);
        }
        assert.ok([...ctx.jobs.values()].every((row) => row.settled));
        env.assertHealthy();
        ctx.closed = true;
      } catch (cause) {
        ctx.failure = { cause };
        retainMcpTuiFailure(cause, ctx);
        throw cause;
      }
    }
    await body({ mount, frameRoot: env.frameRoot, env });
  });
}
