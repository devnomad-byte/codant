// DDD26 D NEW: actual mounted Root/React/Ink, finite keyboard/paste and wire boundary.
import nativeAssert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { withImageTuiEnvironment, bounded, tick, attempt } from "./image-tui-loader.mjs";
import { finiteClipboardPort, finiteImageTuiPeer } from "./image-tui-ports.mjs";
import { createImagePorts } from "./image-runtime-ports.mjs";
import { createImageFilesPort } from "./image-session-files.mjs";
import { tinyImages } from "./image-runtime-data.mjs";
const clean = (value) => value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (value) => clean(value).replace(/\s+/gu, "");
export async function withImageTuiRoot(t, body) {
  return withImageTuiEnvironment(t, async (env) => {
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
      const peer = finiteImageTuiPeer(env.protocol, env.imageTransfer.SessionInputTransferPool, {
        ...options,
        checked: env.checked,
      });
      env.checked(() => options.setup?.(peer));
      const ctx = {
        name,
        peer,
        size: { columns: 120, rows: 36 },
        subscriptions: 0,
        frames: [],
        errors: [],
        operations: [],
        fatals: [],
        exits: [],
        ports: createImagePorts(),
        clipboard: finiteClipboardPort(env.checked),
        closed: false,
        closing: { current: false },
        cursor: {
          setCursorPosition(position) {
            ctx.cursorPosition = position;
          },
        },
      };
      ctx.files = createImageFilesPort(ctx.ports);
      ctx.files.seed("/image-session/work", Buffer.alloc(0), "directory");
      env.setActive(ctx);
      let app,
        success = false,
        primary,
        outputBytes = 0,
        snapshotBytes = 0,
        snapshots = 0;
      ctx.track = (promise) =>
        env.checked(() => {
          assert.ok(ctx.operations.length < 128);
          ctx.operations.push(promise);
          promise.catch(() => {});
          return promise;
        });
      const input = Object.assign(new PassThrough(), {
        isTTY: false,
        setRawMode() {
          return env.deny("rawInput", "setRawMode");
        },
      });
      const memoryStream = (values, output) =>
        Object.assign(
          new Writable({
            write(chunk, _encoding, done) {
              env.checked(() => {
                const text = String(chunk);
                outputBytes += Buffer.byteLength(text);
                assert.ok(values.length < 1200 && outputBytes <= 8 * 1024 * 1024);
                values.push(text);
                if (output && text.trim()) ctx.lastFrame = text;
                done();
              });
            },
          }),
          { columns: ctx.size.columns, rows: ctx.size.rows, isTTY: false },
        );
      const stdout = memoryStream(ctx.frames, true),
        stderr = memoryStream(ctx.errors, false);
      const onExit = (code) => ctx.exits.push(code),
        onFatal = (error) => ctx.fatals.push(error);
      const node = () =>
        env.React.createElement(env.Root, {
          options: {
            ascii: true,
            animation: false,
            mode: options.initialMode ?? "confirm",
            continueLast: options.continueLast ?? false,
          },
          version: "DDD26-image-fixture",
          cwd: () => "/image-session/work",
          closing: ctx.closing,
          onExit,
          onFatal,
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
          "DDD26 D observation did not converge: " +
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
      ctx.addImage = async (label, image = tinyImages[0], detail = "auto") => {
        assert.match(label, /^[a-z0-9-]+$/);
        assert.ok(["auto", "low", "high", "original"].includes(detail));
        const path = "/image-session/work/" + label + ".png";
        ctx.files.seed(path, Buffer.from(image.dataB64, "base64"));
        ctx.files.planOpen({});
        const prior = ctx.attachments().length;
        await ctx.command("/image --detail " + detail + " " + path);
        await ctx.wait(() => ctx.attachments().length === prior + 1 && !ctx.imageDraft.capturing);
        return ctx.attachments().at(-1);
      };
      ctx.seedImage = (label, image = tinyImages[0], plan = {}) =>
        env.checked(() => {
          assert.match(label, /^[a-z0-9-]+$/);
          const path = "/image-session/work/" + label + ".png";
          ctx.files.seed(path, Buffer.from(image.dataB64, "base64"));
          ctx.files.planOpen(plan);
          return path;
        });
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
        await writeFile(join(env.frameRoot, name + "-" + label + ".txt"), text, {
          flag: "wx",
          encoding: "utf8",
        });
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
        await ctx.flush();
        await mountedBody(ctx);
        success = true;
      } catch (error) {
        primary = error;
      }
      const failures = [],
        exited = app?.waitUntilExit();
      await attempt(async () => {
        if (success)
          assert.equal(
            peer.state.held.size,
            0,
            "Successful body must settle original finite held requests",
          );
      }, failures);
      await attempt(async () => peer.settleOutstanding(), failures);
      await attempt(async () => {
        for (const gate of ctx.ports.state.gates)
          if (!gate.settled)
            gate.reject(primary ?? new Error("Original image capture settled during finally"));
      }, failures);
      await attempt(async () => ctx.clipboard.close(), failures);
      await attempt(async () => bounded(ctx.imageDraft?.drain()), failures);
      await attempt(async () => app?.unmount(), failures);
      await attempt(() => bounded(Promise.allSettled(ctx.operations)), failures);
      for (let step = 0; step < 8; step++) await tick();
      if (exited) await attempt(() => bounded(exited), failures);
      await attempt(async () => {
        assert.equal(ctx.subscriptions, 0);
        assert.equal(ctx.input, undefined);
        assert.equal(ctx.paste, undefined);
        assert.equal(ctx.cursorPosition, undefined);
        assert.equal(env.timers.size, 0);
        assert.deepEqual(ctx.fatals, []);
      }, failures);
      await attempt(async () => peer.close(success), failures);
      await attempt(async () => ctx.files.close(), failures);
      await attempt(async () => ctx.files.prove(), failures);
      await attempt(async () => ctx.clipboard.prove(), failures);
      await attempt(async () => ctx.ports.finish(), failures);
      ctx.closed = true;
      await attempt(async () => input.destroy(), failures);
      await attempt(async () => stdout.destroy(), failures);
      await attempt(async () => stderr.destroy(), failures);
      if (primary && failures.length)
        throw new AggregateError(
          [primary, ...failures],
          "DDD26 D actual Root assertion and original settlement failed",
          { cause: primary },
        );
      if (primary) throw primary;
      if (failures.length)
        throw new AggregateError(failures, "DDD26 D actual Root settlement failed");
    }
    await body({ mount, frameRoot: env.frameRoot, env });
  });
}

export function diagnosticImageTuiError(t, error) {
  const rows = [],
    seen = new Set();
  const visit = (value, depth) => {
    if (rows.length >= 16 || depth > 4 || seen.has(value)) return;
    if (value && typeof value === "object") seen.add(value);
    const text = typeof value?.stack === "string" ? value.stack : String(value);
    rows.push(text.slice(0, 4096));
    if (value?.cause !== undefined) visit(value.cause, depth + 1);
    if (Array.isArray(value?.errors))
      for (const child of value.errors.slice(0, 16)) visit(child, depth + 1);
  };
  visit(error, 0);
  t.diagnostic("DDD26 D original failure causes:\n" + rows.join("\n---\n"));
  throw error;
}
