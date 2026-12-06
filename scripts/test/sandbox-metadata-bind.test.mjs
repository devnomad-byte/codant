// DDD16 S5: actual Linux filtering/argv assembly; no execution, probe or host metadata IO.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 Linux binds existing protected metadata read-only after the workspace", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const executeUrl = new URL("sandbox/execute.ts?ddd16-s5-metadata", core).href;
  const linuxUrl = new URL("sandbox/linux-sandbox.ts?ddd16-s5-metadata", core).href;
  const allowed = new Set([executeUrl, linuxUrl]);
  const key = Symbol.for("codant.ddd16.metadata-bind");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const originals = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok(platform?.configurable && originals.every((descriptor) => descriptor?.configurable));
  const workspace = "/fixture/码蚁 workspace";
  const metadata = [".git", ".codant", ".agents"].map((name) => `${workspace}/${name}`);
  const state = {
    loaded: new Set(),
    fs: [],
    denied: 0,
    existing: new Map(metadata.map((path) => [path, true])),
  };
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.metadata-bind")];';
  const blocked = `${prelude} const deny=()=>{s.denied++;throw new Error("Metadata fixture native operation denied");};`;
  const sources = new Map([
    [
      "codant:metadata:fs",
      `${blocked}
      export const constants={X_OK:1},accessSync=deny;
      export const closeSync=deny,fstatSync=deny,openSync=deny,readSync=deny;
      export const existsSync=(path)=>{s.fs.push(path);
        if(!s.existing.has(path)) return deny();return s.existing.get(path);};
      export const lstatSync=(path)=>{s.fs.push(path);
        if(path==="/fixture/码蚁 workspace/.git/commondir")
          throw Object.assign(new Error("Fixture commondir absent"),{code:"ENOENT"});
        if(!s.existing.has(path))return deny();
        if(!s.existing.get(path))throw Object.assign(new Error("Fixture metadata absent"),{code:"ENOENT"});
        return {isDirectory:()=>true};};
      export const realpathSync=Object.assign(deny,{native:(path)=>{
        if(!s.existing.get(path))return deny();return path;}});
      export const readFileSync=deny;`,
    ],
    ["codant:metadata:process", `${blocked} export const spawn=deny;`],
    [
      "codant:metadata:mac",
      `${blocked}
      export const MACOS_PATH_TO_SEATBELT_EXECUTABLE="/usr/bin/sandbox-exec";
      export const buildSeatbeltProfile=deny,buildSeatbeltCommandArgs=deny;`,
    ],
    [
      "codant:metadata:runner",
      `${blocked}
      export const RUNNER_SIGNATURE="codant-sandbox-run";
      export const buildWin32RunnerArgv=deny,resolveWin32RunnerEntry=deny;`,
    ],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:metadata:fs"],
    ["node:child_process", "codant:metadata:process"],
    ["./macos-sandbox.js", "codant:metadata:mac"],
    ["./win32-runner.js", "codant:metadata:runner"],
  ]);
  const options = {
    command: "fixture-query 参数 with spaces",
    workspaceRoot: workspace,
    tempRoot: "/fixture/shared-temp-parent",
    platform: "linux",
    bwrapPath: "/fixture/bwrap",
  };
  const denyTimer = () => {
    state.denied++;
    throw new Error("Pure metadata assembly cannot own timers");
  };
  const triples = (args, operation) =>
    args.flatMap((arg, index) => (arg === operation ? [args.slice(index, index + 3)] : []));
  const tmpfsTargets = (args) =>
    args.flatMap((arg, index) => (arg === "--tmpfs" ? [args[index + 1]] : []));
  function commonArgs(resolved) {
    assert.equal(resolved.kind, "ready");
    assert.equal(resolved.file, "/fixture/bwrap");
    assert.ok(resolved.args.includes("--unshare-net"));
    assert.ok(resolved.args.includes("--unshare-user"));
    assert.deepEqual(resolved.args.slice(resolved.args.indexOf("--") + 1), [
      "/bin/sh",
      "-c",
      options.command,
    ]);
    assert.deepEqual(
      resolved.args.slice(resolved.args.indexOf("--chdir"), resolved.args.indexOf("--chdir") + 2),
      ["--chdir", workspace],
    );
    assert.equal(resolved.args.includes(options.tempRoot), false);
  }
  let hook;
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    // Only the in-memory discriminator changes; actual OS modules and /proc are never used.
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    for (let i = 0; i < timerNames.length; i++)
      Object.defineProperty(globalThis, timerNames[i], { ...originals[i], value: denyTimer });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (substitutes.has(specifier))
            return { url: substitutes.get(specifier), shortCircuit: true };
          if (context.parentURL === executeUrl && specifier === "./linux-sandbox.js")
            return { url: linuxUrl, shortCircuit: true };
          if (
            specifier === "node:path" ||
            (context.parentURL === executeUrl && specifier === "node:string_decoder")
          )
            return nextResolve(specifier, context);
          throw new Error("Unaudited metadata import: " + specifier);
        }
        if (sources.has(context.parentURL))
          throw new Error("Metadata substitute imports are forbidden");
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return { format: "module", source: sources.get(url), shortCircuit: true };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) throw new Error("Unaudited metadata source: " + url);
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
    const { resolvePlatformArgv } = await import(executeUrl);

    await t.test(
      "canonical existing metadata is mounted and partially missing layouts are unavailable",
      () => {
        for (const present of [metadata, [metadata[1]]]) {
          for (const path of metadata) state.existing.set(path, present.includes(path));
          const before = state.fs.length;
          const resolved = resolvePlatformArgv({ ...options, mode: "workspace-write" });
          if (present.length !== metadata.length) {
            assert.deepEqual(state.fs.slice(before), [metadata[0]]);
            assert.equal(resolved.kind, "unavailable");
            assert.equal(resolved.reason, "metadata-isolation-unavailable");
            continue;
          }
          commonArgs(resolved);
          assert.deepEqual(state.fs.slice(before), [...metadata, `${workspace}/.git/commondir`]);
          assert.deepEqual(triples(resolved.args, "--bind"), [["--bind", workspace, workspace]]);
          assert.deepEqual(triples(resolved.args, "--ro-bind"), [
            ["--ro-bind", "/", "/"],
            ...present.map((path) => ["--ro-bind", path, path]),
          ]);
          const writeIndex = resolved.args.indexOf("--bind");
          for (const path of present) {
            const index = resolved.args.findIndex(
              (arg, i) => arg === "--ro-bind" && resolved.args[i + 1] === path,
            );
            assert.ok(index > writeIndex);
            assert.deepEqual(resolved.args.slice(index, index + 3), ["--ro-bind", path, path]);
          }
          for (const path of metadata.filter((path) => !present.includes(path)))
            assert.equal(resolved.args.includes(path), false);
          assert.deepEqual(tmpfsTargets(resolved.args), ["/tmp", "/run/WSL"]);
        }
      },
    );

    await t.test("read-only adds no metadata queries, write mounts or private tmp", () => {
      const before = state.fs.length;
      const resolved = resolvePlatformArgv({ ...options, mode: "read-only" });
      commonArgs(resolved);
      assert.equal(state.fs.length, before);
      assert.deepEqual(triples(resolved.args, "--bind"), []);
      assert.deepEqual(triples(resolved.args, "--ro-bind"), [["--ro-bind", "/", "/"]]);
      assert.deepEqual(tmpfsTargets(resolved.args), ["/run/WSL"]);
      for (const path of metadata) assert.equal(resolved.args.includes(path), false);
    });
    assert.equal(state.fs.length, 7);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.equal(state.denied, 0);
  } finally {
    Object.defineProperty(process, "platform", platform);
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
