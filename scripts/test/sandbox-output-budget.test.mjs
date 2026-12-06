// DDD16 S3: actual execute/bash; all OS, filesystem and process operations are substitutes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 final sandbox and bash outputs obey their UTF8 byte budget", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const executeUrl = new URL("sandbox/execute.ts?ddd16-s3-output", core).href;
  const bashUrl = new URL("ant/exec-tools.ts?ddd16-s3-output", core).href;
  const allowed = new Set([executeUrl, bashUrl]);
  const key = Symbol.for("codant.ddd16.output-budget");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const originals = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok(originals.every((descriptor) => descriptor?.configurable));
  const state = { current: undefined, loaded: new Set(), denied: 0, os: 0, spawn: 0 };
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.output-budget")];';
  const deny = `${prelude} const deny=()=>{s.denied++;throw new Error("Unaudited output-budget IO");};`;
  const sources = new Map([
    [
      "codant:output:fs",
      `${deny} export const existsSync=deny;
      export const constants={},closeSync=deny,fstatSync=deny,openSync=deny,readSync=deny;
      export const realpathSync=Object.assign(deny,{native:(path)=>{
        if(!["/fixture/workspace/.codant","/fixture/workspace/.agents"].includes(path))return deny();
        return path;}});
      export const lstatSync=(path)=>{
        if(["/fixture/workspace/.codant","/fixture/workspace/.agents"].includes(path))return {isDirectory:()=>true};
        if(path!=="/fixture/workspace/.git/commondir")return deny();
        throw Object.assign(new Error("Fixture commondir absent"),{code:"ENOENT"});};`,
    ],
    [
      "codant:output:process",
      `${prelude} export const spawn=(...args)=>{s.spawn++;return s.current.spawn(...args);};`,
    ],
    [
      "codant:output:linux",
      `${deny}
      export const isWsl1=()=>{s.os++;return false;};
      export const findBwrapInPath=deny;
      export const filterExistingRoots=(roots)=>{
        if(!Array.isArray(roots)||roots.length!==1||roots[0]!=="/fixture/workspace/.git")return deny();
        return [...roots];};
      export const buildBwrapArgs=(options)=>{s.os++;return ["fixture-wrapper",...options.command];};`,
    ],
    [
      "codant:output:mac",
      `${deny}
      export const MACOS_PATH_TO_SEATBELT_EXECUTABLE="/fixture/seatbelt";
      export const buildSeatbeltCommandArgs=deny,buildSeatbeltProfile=deny;`,
    ],
    ["codant:output:runner", 'export const RUNNER_SIGNATURE="codant-sandbox-run";'],
    ["codant:output:safe", `${deny} export const isSafeCommand=deny;`],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:output:fs"],
    ["node:child_process", "codant:output:process"],
    ["./linux-sandbox.js", "codant:output:linux"],
    ["./macos-sandbox.js", "codant:output:mac"],
    ["./win32-runner.js", "codant:output:runner"],
    ["./safe-command.js", "codant:output:safe"],
  ]);
  const base = {
    command: "fixture-query",
    workspaceRoot: "/fixture/workspace",
    tempRoot: "/fixture/temp",
    mode: "workspace-write",
    platform: "linux",
    bwrapPath: "/fixture/bwrap",
    timeoutMs: 10,
  };
  const bytes = (value) => Buffer.byteLength(value, "utf8");
  const marker = (limit) => `\n[已截断至 ${limit} 字节]`;
  const bounded = (value, limit) => {
    assert.ok(bytes(value) <= limit);
    assert.equal(/\p{Surrogate}/u.test(value), false);
  };
  let hook, executeSandboxed, combineOutput, executeBash, SANDBOX_MAX_OUTPUT_BYTES;
  async function scenario(body) {
    const children = [],
      jobs = [],
      timers = new Map();
    let nextChild,
      spawnError,
      now = 0;
    const ctx = {
      timers,
      spawn(file, args) {
        assert.equal(file, "/fixture/bwrap");
        assert.deepEqual(args, ["fixture-wrapper", "/bin/sh", "-c", "fixture-query"]);
        if (spawnError) throw spawnError;
        assert.ok(nextChild, "Only an owned fake child can be dispatched");
        const child = nextChild;
        nextChild = undefined;
        return child;
      },
      makeChild() {
        assert.equal(nextChild, undefined);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = null;
        child.closed = false;
        child.kills = 0;
        child.kill = () => {
          child.kills++;
          return true;
        };
        child.close = (code = 0, signal = null) => {
          if (child.closed) return;
          child.closed = true;
          child.emit("close", code, signal);
        };
        children.push(child);
        nextChild = child;
        return child;
      },
      own(promise) {
        const job = { settled: false, rejected: false, value: undefined, error: undefined };
        job.observed = promise.then(
          (value) => {
            job.settled = true;
            job.value = value;
          },
          (error) => {
            job.settled = true;
            job.rejected = true;
            job.error = error;
          },
        );
        jobs.push(job);
        return job;
      },
      start(options = {}, spawned = true) {
        const child = ctx.makeChild();
        const job = ctx.own(executeSandboxed({ ...base, ...options }));
        if (spawned) child.emit("spawn");
        return { child, job };
      },
      failSpawn(error) {
        spawnError = error;
      },
      advance(ms) {
        now += ms;
        let dispatched = 0;
        for (const [handle, timer] of [...timers]) {
          if (timer.at > now) continue;
          assert.ok(++dispatched <= 8, "Virtual timer dispatch is bounded");
          timers.delete(handle);
          timer.callback(...timer.args);
        }
      },
      setTimeout(callback, delay, ...args) {
        assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 30000);
        assert.ok(timers.size < 8, "Virtual timer ownership is bounded");
        const handle = {};
        timers.set(handle, { at: now + delay, callback, args });
        return handle;
      },
      async value(job) {
        for (let i = 0; i < 8; i++) await Promise.resolve();
        assert.equal(job.settled, true, "Owned work must settle without a native timer");
        await job.observed;
        if (job.rejected) throw job.error;
        return job.value;
      },
    };
    state.current = ctx;
    try {
      await body(ctx);
    } finally {
      let closeError;
      try {
        for (const child of children) {
          try {
            child.close();
          } catch (error) {
            closeError ??= error;
          }
        }
        for (let i = 0; i < 8; i++) await Promise.resolve();
        assert.ok(
          jobs.every((job) => job.settled),
          "Finally must settle all owned work",
        );
        await Promise.all(jobs.map((job) => job.observed));
        assert.equal(timers.size, 0, "Actual close must release all virtual timers");
        if (closeError !== undefined) throw closeError;
      } finally {
        timers.clear();
        state.current = undefined;
      }
    }
  }
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (substitutes.has(specifier))
            return { url: substitutes.get(specifier), shortCircuit: true };
          if (context.parentURL === bashUrl && specifier === "../sandbox/execute.js")
            return { url: executeUrl, shortCircuit: true };
          if (
            context.parentURL === executeUrl &&
            (specifier === "node:string_decoder" || specifier === "node:path")
          )
            return nextResolve(specifier, context);
          throw new Error("Unaudited product import: " + specifier);
        }
        if (sources.has(context.parentURL)) throw new Error("Substitute imports are forbidden");
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return { format: "module", source: sources.get(url), shortCircuit: true };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) throw new Error("Unaudited product source: " + url);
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
    ({ executeSandboxed, combineOutput, SANDBOX_MAX_OUTPUT_BYTES } = await import(executeUrl));
    ({ executeBash } = await import(bashUrl));
    Object.defineProperty(globalThis, "setTimeout", {
      ...originals[0],
      value: (...args) => state.current.setTimeout(...args),
    });
    Object.defineProperty(globalThis, "clearTimeout", {
      ...originals[1],
      value: (handle) => state.current.timers.delete(handle),
    });
    Object.defineProperty(globalThis, "setInterval", {
      ...originals[2],
      value: () => {
        throw new Error("Intervals are outside this fixture");
      },
    });
    Object.defineProperty(globalThis, "clearInterval", {
      ...originals[3],
      value: (handle) => state.current.timers.delete(handle),
    });

    await t.test(
      "pure UTF8 budgets, complete markers and invalid budgets before dispatch",
      async () => {
        assert.equal(combineOutput("abcd", "", 4), "abcd");
        assert.equal(combineOutput("中😀", "", 7), "中😀");
        assert.equal(combineOutput("ok", "错", 15), "ok\n[stderr]\n错");
        assert.equal(combineOutput("", "", 0), "");
        assert.equal(combineOutput("x", "", 0, true), "");
        for (const limit of [1, 2]) assert.equal(combineOutput("中", "", limit), "");
        assert.equal(combineOutput("abcd", "", 3), "…");
        for (const text of ["中".repeat(40), "😀".repeat(40)]) {
          const result = combineOutput(text, "", 64);
          bounded(result, 64);
          assert.ok(result.endsWith(marker(64)));
          assert.equal(
            result.slice(0, -marker(64).length),
            text[0] === "中" ? "中".repeat(13) : "😀".repeat(9),
          );
        }
        assert.equal(combineOutput("ok", "", 64, true), "ok" + marker(64));
        await scenario(async (ctx) => {
          const before = [state.os, state.spawn];
          let guards = 0;
          for (const limit of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            assert.throws(() => combineOutput("x", "", limit), RangeError);
            const job = ctx.own(
              executeSandboxed({
                ...base,
                maxOutputBytes: limit,
                beforeSpawn() {
                  guards++;
                },
              }),
            );
            await assert.rejects(() => ctx.value(job), RangeError);
          }
          assert.deepEqual([state.os, state.spawn], before);
          assert.equal(guards, 0);
        });
      },
    );

    await t.test(
      "actual capture distinguishes cross-chunk, discarded and malformed UTF8",
      async () => {
        const complete = Buffer.from("A中😀B");
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: complete.length });
          for (const chunk of [
            complete.subarray(0, 2),
            complete.subarray(2, 6),
            complete.subarray(6),
          ])
            child.stdout.emit("data", chunk);
          child.close();
          const result = await ctx.value(job);
          assert.equal(result.stdout, "A中😀B");
          assert.equal(result.output, result.stdout);
          assert.equal(result.outcome, "succeeded");
        });
        for (const [buffer, limit, expected, truncated] of [
          [Buffer.from([0x61, 0xe2, 0x82]), 8, "a�", false],
          [Buffer.from([0xff, 0x61]), 8, "�a", false],
          [Buffer.from([0xff, 0xff, 0xff]), 4, "�", true],
          [Buffer.from("a".repeat(30) + "😀Z"), 32, "a".repeat(30), true],
        ])
          await scenario(async (ctx) => {
            const { child, job } = ctx.start({ maxOutputBytes: limit });
            child.stdout.emit("data", buffer);
            child.close();
            const result = await ctx.value(job);
            assert.equal(result.stdout, expected);
            bounded(result.stdout, limit);
            bounded(result.output, limit);
            if (truncated) assert.ok(result.output.endsWith(limit >= 25 ? marker(limit) : "…"));
            else assert.equal(result.output, expected);
            assert.equal(result.outcome, "succeeded");
          });
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 64 });
          child.stdout.emit("data", Buffer.from("中".repeat(30)));
          child.stderr.emit("data", Buffer.from("😀".repeat(30)));
          child.stdout.emit("data", Buffer.from("discarded-later"));
          child.close();
          const result = await ctx.value(job);
          assert.equal(result.stdout, "中".repeat(21));
          assert.equal(result.stderr, "😀".repeat(16));
          bounded(result.output, 64);
          assert.ok(result.output.endsWith(marker(64)));
        });
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 64 });
          child.stdout.emit("data", Buffer.from("a".repeat(64)));
          child.stdout.emit("data", Buffer.from("discarded-later"));
          child.close();
          const result = await ctx.value(job);
          assert.equal(result.stdout, "a".repeat(64));
          assert.equal(result.output, "a".repeat(39) + marker(64));
        });
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 0 });
          child.stdout.emit("data", Buffer.from("x"));
          child.close();
          const result = await ctx.value(job);
          assert.equal(result.output, "");
          assert.equal(result.stdout, "");
          assert.equal(result.outcome, "succeeded");
        });
      },
    );

    await t.test(
      "final diagnostics share the budget without changing execution qualifications",
      async () => {
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 64 });
          child.emit("error", new Error("诊断".repeat(50)));
          child.close(1);
          const result = await ctx.value(job);
          bounded(result.output, 64);
          assert.ok(result.output.endsWith(marker(64)));
          assert.equal(result.outcome, "unknown");
          assert.equal(result.isError, true);
        });
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 64 });
          ctx.advance(10);
          assert.equal(child.kills, 1);
          child.close(null, "SIGTERM");
          const result = await ctx.value(job);
          bounded(result.output, 64);
          assert.ok(result.output.endsWith(marker(64)));
          assert.equal(result.timedOut, true);
          assert.equal(result.outcome, "unknown");
        });
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 64 });
          child.stderr.emit("data", Buffer.from("codant-sandbox-run " + "诊断".repeat(40)));
          child.close(127);
          const result = await ctx.value(job);
          bounded(result.output, 64);
          assert.ok(result.output.endsWith(marker(64)));
          assert.equal(result.assemblyFailure, true);
          assert.equal(result.outcome, "failed");
        });
        await scenario(async (ctx) => {
          const before = [state.os, state.spawn];
          const result = await ctx.value(
            ctx.own(executeSandboxed({ ...base, platform: "win32", maxOutputBytes: 6 })),
          );
          bounded(result.output, 6);
          assert.equal(result.outcome, "failed");
          assert.equal(result.unavailableReason, "network-isolation-unavailable");
          assert.deepEqual([state.os, state.spawn], before);
          const error = new Error("诊断".repeat(50));
          ctx.failSpawn(error);
          const failed = await ctx.value(
            ctx.own(executeSandboxed({ ...base, maxOutputBytes: 64 })),
          );
          bounded(failed.output, 64);
          assert.ok(failed.output.endsWith(marker(64)));
          assert.equal(failed.stderr, error.message);
          assert.equal(failed.assemblyFailure, true);
          assert.equal(failed.outcome, "failed");
        });
        await scenario(async (ctx) => {
          const { child, job } = ctx.start({ maxOutputBytes: 6 });
          child.close();
          const result = await ctx.value(job);
          bounded(result.output, 6);
          assert.equal(result.outcome, "succeeded");
          assert.equal(result.isError, false);
        });
      },
    );

    await t.test(
      "actual bash appends its hint then caps the result and preserves process fields",
      async () => {
        assert.equal(SANDBOX_MAX_OUTPUT_BYTES, 65536);
        for (const stdout of ["ok", "a".repeat(65536 - 15)])
          await scenario(async (ctx) => {
            const child = ctx.makeChild();
            let actualJob,
              managerCalls = 0;
            const sandbox = {
              execute(command, options) {
                managerCalls++;
                const pending = executeSandboxed({ ...base, command, ...options });
                actualJob = ctx.own(pending);
                return pending;
              },
            };
            const bashJob = ctx.own(
              executeBash({ command: "fixture-query" }, base.workspaceRoot, { sandbox }),
            );
            child.emit("spawn");
            child.stdout.emit("data", Buffer.from(stdout));
            child.stderr.emit("data", Buffer.from("EPERM"));
            child.close(1);
            const actual = await ctx.value(actualJob),
              result = await ctx.value(bashJob);
            bounded(result.output, 65536);
            assert.equal(result.isError, actual.isError);
            assert.equal(result.outcome, actual.outcome);
            assert.equal(managerCalls, 1);
            assert.deepEqual(result.process, {
              exitCode: actual.exitCode,
              timedOut: actual.timedOut,
              denied: actual.denied,
              assemblyFailure: actual.assemblyFailure,
            });
            assert.equal(result.process.denied, true);
            if (stdout === "ok")
              assert.equal(
                result.output,
                "ok\n[stderr]\nEPERM\n[沙箱] 写权限被限制在 workspace 与私有临时目录内。",
              );
            else {
              assert.equal(bytes(actual.output), 65536);
              assert.equal(actual.output.includes("已截断"), false);
              assert.equal(bytes(result.output), 65536);
              assert.ok(result.output.endsWith(marker(65536)));
            }
          });
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.equal(state.denied, 0);
  } finally {
    for (let i = 0; i < timerNames.length; i++)
      Object.defineProperty(globalThis, timerNames[i], originals[i]);
    try {
      hook?.deregister();
    } finally {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
