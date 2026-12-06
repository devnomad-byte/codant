// DDD16 S10: actual Linux ordinary-metadata file mounts; ready plans never execute.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 Linux mounts single-link metadata files without widening execution", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const executeUrl = new URL("sandbox/execute.ts?ddd16-s10-files", core).href;
  const linuxUrl = new URL("sandbox/linux-sandbox.ts?ddd16-s10-files", core).href;
  const allowed = new Set([executeUrl, linuxUrl]);
  const key = Symbol.for("codant.ddd16.metadata-files");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const timers = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok(platform?.configurable && timers.every((descriptor) => descriptor?.configurable));
  const workspace = "/fixture/码蚁 workspace";
  const metadata = [".git", ".codant", ".agents"].map((name) => `${workspace}/${name}`);
  const commondir = `${metadata[0]}/commondir`;
  const stats = (kind, nlink = 1) => ({
    isDirectory: () => kind === "directory",
    isFile: () => kind === "file",
    isSymbolicLink: () => kind === "link",
    nlink,
  });
  const directory = stats("directory");
  const ordinaryFile = stats("file");
  const fsError = (code) => Object.assign(new Error(`Fixture inspection ${code}`), { code });
  const noDenied = { fs: 0, process: 0, other: 0, timer: 0, import: 0 };
  const state = {
    loaded: new Set(),
    lstat: [],
    realpath: [],
    entries: new Map(),
    guard: 0,
    denied: { ...noDenied },
  };
  function resetLayout() {
    state.entries = new Map(metadata.map((path) => [path, { stat: directory, canonical: path }]));
    state.entries.set(commondir, { stat: fsError("ENOENT") });
    state.lstat = [];
    state.realpath = [];
  }
  function deny(kind, detail) {
    state.denied[kind]++;
    throw new Error(`Metadata files fixture denied ${kind}: ${detail}`);
  }
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.metadata-files")];';
  const blocked = `${prelude} const deny=(kind)=>{s.denied[kind]++;throw new Error("Metadata files native operation denied");};`;
  const sources = new Map([
    [
      "codant:s10:fs",
      `${blocked}
      export const constants=Object.freeze({X_OK:1}),accessSync=()=>deny("fs");
      export const closeSync=()=>deny("fs"),fstatSync=()=>deny("fs"),openSync=()=>deny("fs"),readSync=()=>deny("fs");
      const entry=(path)=>{if(!s.entries.has(path))return deny("fs");return s.entries.get(path);};
      export const lstatSync=(path)=>{s.lstat.push(path);const value=entry(path).stat;
        if(value instanceof Error)throw value;
        if(value===undefined)return deny("fs");return value;};
      export const realpathSync=Object.assign(()=>deny("fs"),{native:(path)=>{
        s.realpath.push(path);const value=entry(path).canonical;
        if(value instanceof Error)throw value;
        if(typeof value!=="string")return deny("fs");return value;}});
      export const existsSync=()=>deny("fs"),readFileSync=()=>deny("fs");`,
    ],
    ["codant:s10:process", `${blocked} export const spawn=()=>deny("process");`],
    [
      "codant:s10:mac",
      `${blocked}
      export const MACOS_PATH_TO_SEATBELT_EXECUTABLE="/usr/bin/sandbox-exec";
      export const buildSeatbeltProfile=()=>deny("other"),buildSeatbeltCommandArgs=()=>deny("other");`,
    ],
    ["codant:s10:runner", 'export const RUNNER_SIGNATURE="codant-sandbox-run";'],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:s10:fs"],
    ["node:child_process", "codant:s10:process"],
    ["./macos-sandbox.js", "codant:s10:mac"],
    ["./win32-runner.js", "codant:s10:runner"],
  ]);
  const options = {
    command: ["fixture-query", "参数 with spaces"],
    workspaceRoot: workspace,
    tempRoot: "/fixture/shared-temp-parent",
    platform: "linux",
    bwrapPath: "/fixture/bwrap",
    mode: "workspace-write",
  };
  let hook;
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    // Actual isWsl1 returns before /proc inspection; options still select the Linux branch.
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    for (let i = 0; i < timerNames.length; i++)
      Object.defineProperty(globalThis, timerNames[i], {
        ...timers[i],
        value: () => deny("timer", timerNames[i]),
      });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (
            substitutes.has(specifier) &&
            (specifier.startsWith("node:") || context.parentURL === executeUrl)
          )
            return { url: substitutes.get(specifier), shortCircuit: true };
          if (context.parentURL === executeUrl && specifier === "./linux-sandbox.js")
            return { url: linuxUrl, shortCircuit: true };
          if (
            specifier === "node:path" ||
            (context.parentURL === executeUrl && specifier === "node:string_decoder")
          )
            return nextResolve(specifier, context);
          return deny("import", specifier);
        }
        if (sources.has(context.parentURL)) return deny("import", specifier);
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return { format: "module", source: sources.get(url), shortCircuit: true };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) return deny("import", url);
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
    const { resolvePlatformArgv, executeSandboxed } = await import(executeUrl);

    await t.test(
      "each and both single-link ordinary metadata files receive the real RO tuples",
      () => {
        for (const files of [[metadata[1]], [metadata[2]], metadata.slice(1)]) {
          resetLayout();
          for (const path of files)
            state.entries.set(path, { stat: ordinaryFile, canonical: path });
          const resolved = resolvePlatformArgv(options);
          assert.equal(resolved.kind, "ready", files.join(","));
          assert.equal(resolved.file, options.bwrapPath);
          assert.deepEqual(state.lstat, [...metadata, commondir]);
          assert.deepEqual(state.realpath, metadata);
          assert.deepEqual(resolved.args, [
            "--new-session",
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--bind-try",
            "/dev/shm",
            "/dev/shm",
            "--bind",
            workspace,
            workspace,
            ...metadata.flatMap((path) => ["--ro-bind", path, path]),
            "--tmpfs",
            "/tmp",
            "--tmpfs",
            "/run/WSL",
            "--unshare-user",
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-net",
            "--proc",
            "/proc",
            "--chdir",
            workspace,
            "--cap-drop",
            "ALL",
            "--",
            ...options.command,
          ]);
          assert.equal(resolved.args.includes(options.tempRoot), false);
          assert.deepEqual(state.denied, noDenied);
          assert.equal(state.guard, 0);
          // No ready plan is passed to executeSandboxed.
        }
      },
    );

    await t.test(
      "unsupported ordinary-file layouts fail before commondir, guard and dispatch",
      async () => {
        const cases = [
          ["multiple hard links", metadata[1], { stat: stats("file", 2), canonical: metadata[1] }],
          ["special type", metadata[2], { stat: stats("special") }],
          ["symbolic link", metadata[1], { stat: stats("link") }],
          ["missing ordinary metadata", metadata[2], { stat: fsError("ENOENT") }],
          ["canonical alias", metadata[1], { stat: ordinaryFile, canonical: "/fixture/other" }],
          ["lstat failure", metadata[2], { stat: fsError("EACCES") }],
          ["canonical failure", metadata[1], { stat: ordinaryFile, canonical: fsError("EIO") }],
        ];
        for (const [name, path, entry] of cases) {
          resetLayout();
          state.entries.set(path, entry);
          const result = await executeSandboxed({
            ...options,
            beforeSpawn: () => {
              state.guard++;
              throw new Error("Unavailable metadata plan reached guard");
            },
          });
          assert.equal(result.unavailableReason, "metadata-isolation-unavailable", name);
          assert.equal(result.outcome, "failed", name);
          assert.equal(result.isError, true, name);
          assert.equal(result.exitCode, null, name);
          assert.equal(result.timedOut, false, name);
          assert.equal(result.denied, false, name);
          assert.equal(result.assemblyFailure, false, name);
          assert.equal(result.stdout, "", name);
          assert.equal(
            result.stderr,
            "当前 Linux 沙箱无法隔离此项目的受保护元数据，命令未执行。",
            name,
          );
          assert.match(result.output, /命令未执行/u, name);
          assert.deepEqual(state.lstat, metadata.slice(0, metadata.indexOf(path) + 1), name);
          assert.equal(state.lstat.includes(commondir), false, name);
          assert.deepEqual(state.denied, noDenied, name);
          assert.equal(state.guard, 0, name);
        }
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    try {
      // Production catches cannot hide a rejected unknown IO/import or unexpected dispatch.
      assert.deepEqual(state.denied, noDenied);
      assert.equal(state.guard, 0);
    } finally {
      try {
        hook?.deregister();
      } finally {
        Object.defineProperty(process, "platform", platform);
        for (let i = 0; i < timerNames.length; i++)
          Object.defineProperty(globalThis, timerNames[i], timers[i]);
        state.entries.clear();
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
