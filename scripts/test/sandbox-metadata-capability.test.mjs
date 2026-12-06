// DDD16 S7: actual Linux capability/argv and unavailable receipts; never ready execution.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 Linux refuses unsupported protected metadata layouts before dispatch", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const executeUrl = new URL("sandbox/execute.ts?ddd16-s7-capability", core).href;
  const linuxUrl = new URL("sandbox/linux-sandbox.ts?ddd16-s7-capability", core).href;
  const allowed = new Set([executeUrl, linuxUrl]);
  const key = Symbol.for("codant.ddd16.metadata-capability");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const timers = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok(platform?.configurable && timers.every((descriptor) => descriptor?.configurable));
  const workspace = "/fixture/码蚁 workspace";
  const metadata = [".git", ".codant", ".agents"].map((name) => `${workspace}/${name}`);
  const commondir = `${metadata[0]}/commondir`;
  const directory = { isDirectory: () => true };
  const fileOrLink = { isDirectory: () => false, isFile: () => false };
  const fsError = (code) => Object.assign(new Error(`Fixture inspection ${code}`), { code });
  const state = {
    loaded: new Set(),
    lstat: [],
    realpath: [],
    entries: new Map(),
    guard: 0,
    denied: { fs: 0, process: 0, other: 0, timer: 0, import: 0 },
  };
  function resetLayout() {
    state.entries = new Map(metadata.map((path) => [path, { stat: directory, canonical: path }]));
    state.entries.set(commondir, { stat: fsError("ENOENT") });
  }
  function deny(kind, detail) {
    state.denied[kind]++;
    throw new Error(`Metadata capability fixture denied ${kind}: ${detail}`);
  }
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.metadata-capability")];';
  const blocked = `${prelude} const deny=(kind)=>{s.denied[kind]++;throw new Error("Metadata capability native operation denied");};`;
  const sources = new Map([
    [
      "codant:s7:fs",
      `${blocked}
      export const constants={X_OK:1},accessSync=()=>deny("fs");
      export const closeSync=()=>deny("fs"),fstatSync=()=>deny("fs"),openSync=()=>deny("fs"),readSync=()=>deny("fs");
      const entry=(path)=>{if(!s.entries.has(path))return deny("fs");return s.entries.get(path);};
      export const lstatSync=(path)=>{s.lstat.push(path);const value=entry(path).stat;
        if(value instanceof Error || value===null || typeof value==="string")throw value;
        return value;};
      export const realpathSync=Object.assign(()=>deny("fs"),{native:(path)=>{
        s.realpath.push(path);const value=entry(path).canonical;
        if(value instanceof Error)throw value;
        if(typeof value!=="string")return deny("fs");return value;}});
      export const existsSync=()=>deny("fs"),readFileSync=()=>deny("fs");`,
    ],
    ["codant:s7:process", `${blocked} export const spawn=()=>deny("process");`],
    [
      "codant:s7:mac",
      `${blocked}
      export const MACOS_PATH_TO_SEATBELT_EXECUTABLE="/usr/bin/sandbox-exec";
      export const buildSeatbeltProfile=()=>deny("other"),buildSeatbeltCommandArgs=()=>deny("other");`,
    ],
    ["codant:s7:runner", 'export const RUNNER_SIGNATURE="codant-sandbox-run";'],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:s7:fs"],
    ["node:child_process", "codant:s7:process"],
    ["./macos-sandbox.js", "codant:s7:mac"],
    ["./win32-runner.js", "codant:s7:runner"],
  ]);
  const options = {
    command: "fixture-query 参数 with spaces",
    workspaceRoot: workspace,
    tempRoot: "/fixture/shared-temp-parent",
    platform: "linux",
    bwrapPath: "/fixture/bwrap",
  };
  const triples = (args, operation) =>
    args.flatMap((arg, i) => (arg === operation ? [args.slice(i, i + 3)] : []));
  const tmpfsTargets = (args) => args.flatMap((arg, i) => (arg === "--tmpfs" ? [args[i + 1]] : []));
  let hook;
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    // This discriminator only avoids /proc reads in actual isWsl1; options still select Linux.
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
    const { filterExistingRoots } = await import(linuxUrl);

    await t.test(
      "only canonical direct directories and explicit absent commondir are ready",
      () => {
        resetLayout();
        assert.deepEqual(filterExistingRoots(["relative-root", ...metadata]), metadata);
        assert.deepEqual(state.lstat, metadata);
        assert.deepEqual(state.realpath, metadata);
        const before = state.lstat.length;
        const resolved = resolvePlatformArgv({ ...options, mode: "workspace-write" });
        assert.equal(resolved.kind, "ready");
        assert.equal(resolved.file, options.bwrapPath);
        assert.deepEqual(state.lstat.slice(before), [...metadata, commondir]);
        assert.deepEqual(state.realpath.slice(before), metadata);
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
          "/bin/sh",
          "-c",
          options.command,
        ]);
        assert.equal(resolved.args.includes(options.tempRoot), false);
        // The ready plan is inspected only; never pass it to executeSandboxed.
      },
    );

    await t.test(
      "unsupported or uncertain layouts return failed without guard or spawn",
      async () => {
        const cases = [
          ["missing root", metadata[2], { stat: fsError("ENOENT") }],
          ["gitfile", metadata[0], { stat: fileOrLink }],
          ["symlink", metadata[2], { stat: fileOrLink }],
          ["canonical alias", metadata[1], { stat: directory, canonical: "/fixture/other" }],
          ["lstat refused", metadata[0], { stat: fsError("EACCES") }],
          ["realpath refused", metadata[0], { stat: directory, canonical: fsError("EIO") }],
          ["commondir present", commondir, { stat: fileOrLink }],
          ["commondir inaccessible", commondir, { stat: fsError("EACCES") }],
          ["commondir unclassified error", commondir, { stat: new Error("Fixture uncertain") }],
          ["commondir null exception", commondir, { stat: null }],
        ];
        for (const [name, path, entry] of cases) {
          resetLayout();
          state.entries.set(path, entry);
          const before = state.lstat.length;
          const result = await executeSandboxed({
            ...options,
            mode: "workspace-write",
            beforeSpawn: () => {
              state.guard++;
              throw new Error("Unavailable plan reached guard");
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
          assert.equal(state.lstat.slice(before).includes(commondir), path === commondir, name);
          assert.equal(state.guard, 0, name);
          assert.deepEqual(
            state.denied,
            { fs: 0, process: 0, other: 0, timer: 0, import: 0 },
            name,
          );
        }
      },
    );

    await t.test("read-only performs no metadata inspection and keeps existing pure argv", () => {
      // Any metadata query now independently records DENY even if production catches it.
      state.entries.clear();
      const before = [state.lstat.length, state.realpath.length];
      const command = ["fixture-query", "参数 with spaces"];
      const resolved = resolvePlatformArgv({ ...options, command, mode: "read-only" });
      assert.equal(resolved.kind, "ready");
      assert.equal(resolved.file, options.bwrapPath);
      assert.deepEqual([state.lstat.length, state.realpath.length], before);
      assert.deepEqual(triples(resolved.args, "--bind"), []);
      assert.deepEqual(triples(resolved.args, "--ro-bind"), [["--ro-bind", "/", "/"]]);
      assert.deepEqual(tmpfsTargets(resolved.args), ["/run/WSL"]);
      assert.ok(resolved.args.includes("--unshare-net"));
      assert.ok(resolved.args.includes("--unshare-user"));
      assert.deepEqual(resolved.args.slice(resolved.args.indexOf("--") + 1), command);
      assert.deepEqual(
        resolved.args.slice(resolved.args.indexOf("--chdir"), resolved.args.indexOf("--chdir") + 2),
        ["--chdir", workspace],
      );
      for (const path of [...metadata, commondir, options.tempRoot])
        assert.equal(resolved.args.includes(path), false);
    });
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    try {
      // Independent counters prevent caught mock-boundary errors from yielding false success.
      assert.deepEqual(state.denied, { fs: 0, process: 0, other: 0, timer: 0, import: 0 });
      assert.equal(state.guard, 0);
    } finally {
      try {
        hook?.deregister();
      } finally {
        Object.defineProperty(process, "platform", platform);
        for (let i = 0; i < timerNames.length; i++)
          Object.defineProperty(globalThis, timerNames[i], timers[i]);
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
