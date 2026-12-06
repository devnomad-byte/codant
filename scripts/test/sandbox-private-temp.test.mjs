// DDD16 S6: actual Manager/execute/Seatbelt/boundary; all filesystem and processes are memory substitutes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import test from "node:test";

test("DDD16 macOS execution owns a separate private temporary write domain", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const leafNames = ["manager", "execute", "macos-sandbox", "win32-boundary"];
  const leafUrls = new Map(
    leafNames.map((name) => [name, new URL(`sandbox/${name}.ts?ddd16-s6-temp`, core).href]),
  );
  const allowed = new Set(leafUrls.values());
  const key = Symbol.for("codant.ddd16.private-temp");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const environment = Object.getOwnPropertyDescriptor(process, "env");
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const originals = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok(platform?.configurable && environment?.configurable);
  assert.ok(originals.every((descriptor) => descriptor?.configurable));
  const state = { current: undefined, loaded: new Set(), denied: 0 };
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.private-temp")];';
  const blocked = `${prelude} const deny=()=>{s.denied++;throw new Error("Private-temp native operation denied");};`;
  const sources = new Map([
    [
      "codant:temp:fs",
      `${blocked}
      export const constants={},closeSync=deny,fstatSync=deny,openSync=deny,readSync=deny;
      export const lstatSync=(path)=>{
        if(![".git",".codant",".agents"].some(name=>path===s.current.workspace+"/"+name))return deny();
        throw Object.assign(new Error("Fixture metadata absent"),{code:"ENOENT"});};
      export const realpathSync=Object.assign(deny,{native:(path)=>s.current.realpath(path)});
      export const mkdirSync=(...args)=>s.current.mkdir(...args);
      export const mkdtempSync=(...args)=>s.current.mkdtemp(...args);
      export const existsSync=(path)=>s.current.exists(path);`,
    ],
    ["codant:temp:process", `${prelude} export const spawn=(...args)=>s.current.spawn(...args);`],
    ["codant:temp:os", `${blocked} export const tmpdir=deny;`],
    [
      "codant:temp:linux",
      `${blocked}
      export const buildBwrapArgs=deny,filterExistingRoots=deny,findBwrapInPath=deny,isWsl1=deny;`,
    ],
    [
      "codant:temp:runner",
      `${blocked}
      export const RUNNER_SIGNATURE="codant-sandbox-run";
      export const buildWin32RunnerArgv=deny,resolveWin32RunnerEntry=deny;`,
    ],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:temp:fs"],
    ["node:child_process", "codant:temp:process"],
    ["node:os", "codant:temp:os"],
    ["./linux-sandbox.js", "codant:temp:linux"],
    ["./win32-runner.js", "codant:temp:runner"],
  ]);
  const fixtureEnv = {
    PATH: "fixture-path",
    HOME: "/fixture/home",
    TMPDIR: "/fixture/host-temp",
    TMP: "/fixture/host-temp",
    TEMP: "/fixture/host-temp",
    USERSECRET: "fixture-not-a-secret",
    HTTP_PROXY: "http://host.invalid:1000",
  };
  const command = "fixture-query 参数";
  let hook, SandboxManager;
  async function scenario(body, { workspace = "/fixture/project", parent = "/fixture/temp" } = {}) {
    const aliases = new Map([
      ["fixture-workspace", workspace],
      ["fixture-parent", parent],
      [workspace, workspace],
      [parent, parent],
    ]);
    const children = [],
      jobs = [],
      timers = new Map();
    let nextChild;
    const ctx = {
      workspace,
      parent,
      aliases,
      children,
      timers,
      fs: [],
      created: [],
      spawns: [],
      nextCanonical: undefined,
      creationError: undefined,
      childRealpathError: undefined,
      realpath(path) {
        ctx.fs.push(["realpath", path]);
        assert.ok(aliases.has(path), "Only fixed canonical filesystem paths are allowed");
        const value = aliases.get(path);
        if (value instanceof Error) throw value;
        return value;
      },
      mkdir(path, options) {
        ctx.fs.push(["mkdir", path]);
        assert.equal(path, "fixture-parent");
        assert.deepEqual(options, { recursive: true });
      },
      mkdtemp(prefix) {
        ctx.fs.push(["mkdtemp", prefix]);
        assert.equal(prefix, join(parent, "codant-"));
        if (ctx.creationError) throw ctx.creationError;
        const index = ctx.created.length + 1;
        const raw = prefix + index;
        const canonical = ctx.nextCanonical ?? `${parent}/codant-${index}`;
        aliases.set(raw, ctx.childRealpathError ?? canonical);
        if (!aliases.has(canonical)) aliases.set(canonical, canonical);
        ctx.created.push({ raw, canonical });
        return raw;
      },
      exists(path) {
        ctx.fs.push(["exists", path]);
        assert.equal(path, "/usr/bin/sandbox-exec");
        return true;
      },
      spawn(file, args, options) {
        ctx.spawns.push({ file, args, options });
        assert.equal(file, "/usr/bin/sandbox-exec");
        assert.ok(nextChild, "Native dispatch has no fallback");
        const child = nextChild;
        nextChild = undefined;
        return child;
      },
      makeChild() {
        assert.equal(nextChild, undefined);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = new EventEmitter();
        child.input = [];
        child.closed = false;
        child.kills = 0;
        child.stdin.end = (text, encoding, callback) => {
          child.input.push([text, encoding]);
          callback(null);
        };
        child.kill = () => {
          child.kills++;
          return true;
        };
        child.close = () => {
          if (child.closed) return;
          child.closed = true;
          child.emit("close", 0, null);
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
      start(options = {}) {
        const child = ctx.makeChild();
        const job = ctx.own(
          ctx.manager.execute(command, { mode: "workspace-write", timeoutMs: 10, ...options }),
        );
        child.emit("spawn");
        return { child, job };
      },
      setTimeout(callback, delay, ...args) {
        assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 30000);
        assert.ok(timers.size < 8);
        const handle = {};
        timers.set(handle, { callback, delay, args });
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
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try {
      ctx.manager = new SandboxManager({
        workspaceRoot: "fixture-workspace",
        tempRoot: "fixture-parent",
      });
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
        assert.equal(timers.size, 0, "Actual close must clear all virtual timers");
        if (closeError !== undefined) throw closeError;
      } finally {
        timers.clear();
        state.current = undefined;
        Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
      }
    }
  }
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    Object.defineProperty(process, "env", { ...environment, value: fixtureEnv });
    Object.defineProperty(globalThis, "setTimeout", {
      ...originals[0],
      value: (...args) => state.current.setTimeout(...args),
    });
    Object.defineProperty(globalThis, "clearTimeout", {
      ...originals[1],
      value: (handle) => state.current.timers.delete(handle),
    });
    const denyInterval = () => {
      state.denied++;
      throw new Error("Intervals are outside this fixture");
    };
    for (const i of [2, 3])
      Object.defineProperty(globalThis, timerNames[i], { ...originals[i], value: denyInterval });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (substitutes.has(specifier))
            return { url: substitutes.get(specifier), shortCircuit: true };
          for (const [name, url] of leafUrls)
            if (specifier === `./${name}.js`) return { url, shortCircuit: true };
          if (
            specifier === "node:path" ||
            (context.parentURL === leafUrls.get("execute") && specifier === "node:string_decoder")
          )
            return nextResolve(specifier, context);
          throw new Error("Unaudited private-temp import: " + specifier);
        }
        if (sources.has(context.parentURL))
          throw new Error("Private-temp substitute imports are forbidden");
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return { format: "module", source: sources.get(url), shortCircuit: true };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) throw new Error("Unaudited private-temp source: " + url);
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
    ({ SandboxManager } = await import(leafUrls.get("manager")));

    await t.test(
      "separate owned roots reach full profiles and normal/hook child environments",
      async () => {
        await scenario(async (ctx) => {
          let guards = 0;
          for (const hookInput of [
            undefined,
            { stdin: "fixture stdin", event: "post_tool_use", sessionId: "fixture-session" },
          ]) {
            const options = {
              beforeSpawn() {
                guards++;
              },
            };
            if (hookInput)
              Object.assign(options, {
                hookInput,
                proxyEnv: {
                  HTTPS_PROXY: "http://approved.invalid:1234",
                  USERSECRET: "excluded-proxy-data",
                  PATH: "excluded-path",
                  TMPDIR: "/fixture/outside",
                },
              });
            const { child, job } = ctx.start(options);
            const created = ctx.created.at(-1),
              dispatched = ctx.spawns.at(-1);
            assert.ok(created.canonical.startsWith(ctx.parent + "/codant-"));
            assert.equal(dispatched.args[0], "-p");
            const policy = dispatched.args[1];
            assert.ok(policy.includes('(subpath (param "WRITABLE_ROOT_1"))'));
            assert.deepEqual(dispatched.args.slice(2), [
              "-D",
              `WRITABLE_ROOT_0=${ctx.workspace}`,
              "-D",
              `WRITABLE_ROOT_1=${created.canonical}`,
              "--",
              "/bin/sh",
              "-c",
              command,
            ]);
            for (const variable of ["TMPDIR", "TMP", "TEMP"])
              assert.equal(dispatched.options.env[variable], created.canonical);
            assert.equal(dispatched.options.env.PATH, fixtureEnv.PATH);
            if (hookInput) {
              assert.deepEqual(child.input, [[hookInput.stdin, "utf8"]]);
              assert.equal(dispatched.options.env.CODEANT_HOOK_EVENT, hookInput.event);
              assert.equal(dispatched.options.env.CODEANT_SESSION_ID, hookInput.sessionId);
              assert.equal(dispatched.options.env.USERSECRET, undefined);
              assert.equal(dispatched.options.env.HTTP_PROXY, undefined);
              assert.equal(dispatched.options.env.HTTPS_PROXY, options.proxyEnv.HTTPS_PROXY);
              assert.ok(policy.includes("(allow network-outbound)"));
            } else {
              assert.equal(dispatched.options.env.USERSECRET, fixtureEnv.USERSECRET);
              assert.equal(policy.includes("(allow network-outbound)"), false);
            }
            child.close();
            const result = await ctx.value(job);
            assert.equal(result.outcome, "unknown");
            assert.equal(result.isError, true);
            assert.ok(ctx.aliases.has(created.raw));
          }
          assert.equal(guards, 2);
          assert.equal(ctx.created.length, 2);
          assert.notEqual(ctx.created[0].canonical, ctx.created[1].canonical);
          ctx.manager.dispose();
          for (const created of ctx.created) assert.ok(ctx.aliases.has(created.raw));
        });
      },
    );

    await t.test(
      "availability/read-only and Windows rejection create no private directory",
      async () => {
        await scenario(async (ctx) => {
          assert.deepEqual(ctx.manager.availability(), { platform: "darwin", available: true });
          assert.equal(ctx.created.length, 0);
          assert.equal(ctx.spawns.length, 0);
          const { child, job } = ctx.start({ mode: "read-only" });
          assert.equal(ctx.spawns[0].args[1].includes("WRITABLE_ROOT_"), false);
          assert.deepEqual(ctx.spawns[0].args.slice(2), ["--", "/bin/sh", "-c", command]);
          assert.equal(ctx.spawns[0].options.env, undefined);
          child.close();
          assert.equal((await ctx.value(job)).outcome, "unknown");
          Object.defineProperty(process, "platform", { ...platform, value: "win32" });
          const result = await ctx.value(
            ctx.own(ctx.manager.execute(command, { mode: "workspace-write" })),
          );
          assert.equal(result.unavailableReason, "network-isolation-unavailable");
          assert.equal(result.outcome, "failed");
          assert.equal(ctx.spawns.length, 1);
          assert.equal(
            ctx.fs.some(([operation]) => operation === "mkdtemp"),
            false,
          );
        });
      },
    );

    await t.test(
      "cancellation, canonical aliases, creation and owner failures cannot dispatch",
      async () => {
        const creationError = new Error("fixture creation failure " + "诊断".repeat(30)),
          canonicalError = new Error("fixture canonical failure"),
          ownerError = new Error("fixture owner failure");
        for (const failure of [
          "preabort",
          "parent-alias",
          "create",
          "canonical",
          "outside-parent",
          "private-overlap",
          "private-ancestor",
          "guard",
          "cancel-created",
        ]) {
          const overlap = failure === "private-overlap" || failure === "private-ancestor";
          await scenario(
            async (ctx) => {
              const before = ctx.fs.length,
                options = { mode: "workspace-write", maxOutputBytes: 64 };
              let expected;
              if (failure === "preabort") {
                const controller = new AbortController();
                controller.abort(ownerError);
                options.signal = controller.signal;
                expected = ownerError;
              } else if (failure === "parent-alias") {
                ctx.aliases.set("fixture-parent", ctx.workspace);
                expected = /temp root must be outside the workspace/u;
              } else if (failure === "create") {
                ctx.creationError = creationError;
                expected = creationError;
              } else if (failure === "canonical") {
                ctx.childRealpathError = canonicalError;
                expected = canonicalError;
              } else if (failure === "outside-parent") {
                ctx.nextCanonical = "/fixture/unrelated/private";
                expected = /resolved outside its parent/u;
              } else if (overlap) {
                ctx.nextCanonical = "/fixture/project";
                expected = /private temp directory must be disjoint/u;
              } else if (failure === "cancel-created") {
                const controller = new AbortController();
                options.signal = controller.signal;
                options.beforeSpawn = () => controller.abort(ownerError);
                expected = ownerError;
              } else {
                options.beforeSpawn = () => {
                  throw ownerError;
                };
                expected = ownerError;
              }
              const job = ctx.own(ctx.manager.execute(command, options));
              if (failure === "preabort" || failure === "guard" || failure === "cancel-created") {
                await assert.rejects(
                  () => ctx.value(job),
                  (error) => error === expected,
                );
              } else {
                const { output, stderr, ...qualification } = await ctx.value(job);
                assert.deepEqual(qualification, {
                  stdout: "",
                  isError: true,
                  timedOut: false,
                  denied: false,
                  assemblyFailure: true,
                  exitCode: null,
                  outcome: "failed",
                });
                if (expected instanceof Error) assert.equal(stderr, expected.message);
                else assert.ok(expected.test(stderr));
                assert.ok(output.startsWith("沙箱临时目录准备失败："));
                assert.ok(Buffer.byteLength(output, "utf8") <= 64);
                if (failure === "create") assert.ok(output.endsWith("\n[已截断至 64 字节]"));
              }
              assert.equal(ctx.spawns.length, 0);
              if (failure === "preabort") assert.equal(ctx.fs.length, before);
              if (failure === "parent-alias") assert.equal(ctx.created.length, 0);
              if (failure === "guard" || failure === "cancel-created") {
                assert.equal(ctx.created.length, 1);
                assert.ok(ctx.aliases.has(ctx.created[0].raw));
              } else
                assert.equal(
                  ctx.fs.some(([operation]) => operation === "exists"),
                  false,
                );
            },
            overlap
              ? {
                  parent: "/fixture",
                  workspace:
                    failure === "private-ancestor" ? "/fixture/project/nested" : "/fixture/project",
                }
              : {},
          );
        }
        await scenario(async (ctx) => {
          const before = ctx.fs.length;
          for (const limit of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            const job = ctx.own(
              ctx.manager.execute(command, { mode: "workspace-write", maxOutputBytes: limit }),
            );
            await assert.rejects(() => ctx.value(job), {
              name: "RangeError",
              message: "Invalid sandbox output byte budget",
            });
            assert.equal(ctx.fs.length, before);
            assert.equal(ctx.spawns.length, 0);
          }
          assert.equal(ctx.created.length, 0);
        });
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.equal(state.denied, 0);
    assert.deepEqual(fixtureEnv, {
      PATH: "fixture-path",
      HOME: "/fixture/home",
      TMPDIR: "/fixture/host-temp",
      TMP: "/fixture/host-temp",
      TEMP: "/fixture/host-temp",
      USERSECRET: "fixture-not-a-secret",
      HTTP_PROXY: "http://host.invalid:1000",
    });
  } finally {
    Object.defineProperty(process, "platform", platform);
    Object.defineProperty(process, "env", environment);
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
