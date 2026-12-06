// DDD22 S6 NEW: actual mounted Root/React/Ink, finite keyboard/paste and wire boundary.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
  withSkillRootEnvironment,
  bounded,
  tick,
  attempt,
} from "./skills-management-root-loader.mjs";
import { finiteSkillTuiPeer } from "./skills-management-root-ports.mjs";
const clean = (value) => value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (value) => clean(value).replace(/\s+/gu, "");
export async function withSkillRoot(t, body) {
  return withSkillRootEnvironment(t, async (env) => {
    let mounts = 0;
    async function mount(name, mountedBody, options = {}) {
      assert.match(name, /^[a-z0-9-]+$/);
      assert.ok(mounts++ < 8);
      const peer = finiteSkillTuiPeer(env.protocol, options);
      options.setup?.(peer);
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
      let app,
        success = false,
        primary,
        outputBytes = 0;
      ctx.track = (promise) => {
        assert.ok(ctx.operations.length < 128);
        ctx.operations.push(promise);
        promise.catch(() => {});
        return promise;
      };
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
              const text = String(chunk);
              outputBytes += Buffer.byteLength(text);
              assert.ok(values.length < 1200 && outputBytes <= 8 * 1024 * 1024);
              values.push(text);
              if (output && text.trim()) ctx.lastFrame = text;
              done();
            },
          }),
          { columns: ctx.size.columns, rows: ctx.size.rows, isTTY: false },
        );
      const stdout = memoryStream(ctx.frames, true),
        stderr = memoryStream(ctx.errors, false);
      const node = () =>
        env.React.createElement(env.Root, {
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
      ctx.draft = () => ctx.inputState().composerRef.current.text;
      ctx.attachments = () => ctx.inputState().pendingImages;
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
          bytes = Buffer.alloc(size, 1);
        bytes[0] = 0x89;
        bytes[1] = 0x50;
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
      ctx.closed = true;
      input.destroy();
      stdout.destroy();
      stderr.destroy();
      if (primary && failures.length)
        throw new AggregateError(
          [primary, ...failures],
          "S6 actual Root assertion and original settlement failed",
          { cause: primary },
        );
      if (primary) throw primary;
      if (failures.length) throw new AggregateError(failures, "S6 actual Root settlement failed");
    }
    await body({ mount, frameRoot: env.frameRoot });
  });
}
