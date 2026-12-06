// DDD16 S8: actual bwrap source discovery and pure resolve; no executor or probes.
import assert from "node:assert/strict";
import { constants, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import test from "node:test";

test("DDD16 Linux selects canonical executable bwrap outside cwd and workspace", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const launchUrl = new URL("sandbox/platform-launch.ts?ddd16-s8-source", core).href;
  const linuxUrl = new URL("sandbox/linux-sandbox.ts?ddd16-s8-source", core).href;
  const nativeUrl = new URL("sandbox/linux-native-launch.ts?ddd16-s8-source", core).href;
  const allowed = new Set([launchUrl, linuxUrl, nativeUrl]);
  const key = Symbol.for("codant.ddd16.bwrap-source");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const processNames = ["platform", "cwd", "env"];
  const processDescriptors = processNames.map((name) =>
    Object.getOwnPropertyDescriptor(process, name),
  );
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const timers = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok([...processDescriptors, ...timers].every((descriptor) => descriptor?.configurable));
  const logicalCwd = "/fixture/daemon link";
  const canonicalCwd = "/fixture/daemon";
  const workspace = "/fixture/码蚁 worktree link";
  const canonicalWorkspace = "/fixture/码蚁 worktree";
  const systemTarget = "/fixture/system/bwrap";
  const systemLink = "/fixture/system-link";
  const file = { isFile: () => true, mode: 0o755, uid: 0, nlink: 1 };
  const directory = { isFile: () => false };
  const fakeEnv = {};
  const state = {
    loaded: new Set(),
    calls: [],
    cwdCalls: 0,
    cwd: logicalCwd,
    xok: constants.X_OK,
    canonical: new Map(),
    stat: new Map(),
    access: new Map(),
    layoutChecks: 0,
    denied: { fs: 0, process: 0, other: 0, timer: 0, import: 0 },
  };
  function deny(kind, detail) {
    state.denied[kind]++;
    throw new Error(`Bwrap source fixture denied ${kind}: ${detail}`);
  }
  function lookup(kind, path) {
    if (!state[kind].has(path)) return deny("fs", `${kind} ${path}`);
    const value = state[kind].get(path);
    if (value instanceof Error) throw value;
    return value;
  }
  state.inspect = (kind, path) => {
    state.calls.push([kind, path]);
    return lookup(kind, path);
  };
  state.checkAccess = (path, mode) => {
    state.calls.push(["access", path, mode]);
    if (mode !== constants.X_OK) return deny("fs", "wrong access mode");
    lookup("access", path);
  };
  state.read = (path, encoding) => {
    state.calls.push(["read", path, encoding]);
    if (path !== "/proc/version" || encoding !== "utf8") return deny("fs", "unknown read");
    return "Linux version fixture-generic";
  };
  function reset(cwd = logicalCwd, canonical = canonicalCwd) {
    state.cwd = cwd;
    state.cwdCalls = 0;
    state.calls = [];
    state.canonical = new Map([
      [cwd, canonical],
      [workspace, canonicalWorkspace],
    ]);
    state.stat = new Map();
    state.access = new Map();
    fakeEnv.PATH = systemLink;
  }
  function candidate(dir, target, stat = file, access = true) {
    state.canonical.set(posix.resolve(state.cwd, dir, "bwrap"), target);
    if (typeof target === "string") {
      state.stat.set(target, stat);
      state.access.set(target, access);
    }
  }
  // The original metadata owner is an explicit RAM boundary; no constructor/IO is permitted.
  const layout = {
    assertCurrent() {
      state.layoutChecks++;
    },
    linkedProtectedNames: [],
    writableRoots: [],
    readOnlyRoots: [],
    missingRoots: [],
  };
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.bwrap-source")];';
  const blocked = `${prelude} const deny=(kind)=>{s.denied[kind]++;throw new Error("Bwrap source native operation denied");};`;
  const sources = new Map([
    [
      "codant:s8:fs",
      `${blocked}
      export const constants=Object.freeze({X_OK:s.xok});
      export const closeSync=()=>deny("fs"),fstatSync=()=>deny("fs"),openSync=()=>deny("fs"),readSync=()=>deny("fs");
      export const realpathSync=Object.assign(()=>deny("fs"),{native:(path)=>s.inspect("canonical",path)});
      export const lstatSync=(path)=>s.inspect("stat",path);
      export const accessSync=(path,mode)=>s.checkAccess(path,mode);
      export const readFileSync=(path,encoding)=>s.read(path,encoding);
      export const existsSync=()=>deny("fs");`,
    ],
    [
      "codant:s8:process",
      `${blocked} export const spawn=()=>deny("process"),spawnSync=()=>deny("process");`,
    ],
    [
      "codant:s8:mac",
      `${blocked}
      export const MACOS_PATH_TO_SEATBELT_EXECUTABLE="/usr/bin/sandbox-exec";
      export const buildSeatbeltProfile=()=>deny("other"),buildSeatbeltCommandArgs=()=>deny("other");`,
    ],
    [
      "codant:s8:inactive",
      `${blocked}
      class Inactive { constructor(){deny("other");} }
      export class SandboxMetadataLayout extends Inactive {}
      export class SandboxNetworkBinding extends Inactive {}
      export class WindowsGitReadScope extends Inactive {}
      export class LinuxReadScope extends Inactive {}
      export class MacosReadScope extends Inactive {}
      export class OriginalNativeFd extends Inactive {}
      export class LinuxNativeCloseError extends Error {}
      export class LinuxInstallationOverlapError extends Error {}
      export const LINUX_NETWORK_VERSION=1;
      export const openInstalledLinuxNetwork=()=>deny("other"),hasMacosTreeInstallation=()=>deny("other");`,
    ],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:s8:fs"],
    ["node:child_process", "codant:s8:process"],
    ["./macos-sandbox.js", "codant:s8:mac"],
    ...[
      "./windows-git-read-scope.js",
      "./sandbox-network.js",
      "./metadata-layout.js",
      "./linux-read-scope.js",
      "./macos-read-scope.js",
      "./linux-network-artifact.js",
      "./linux-network.js",
      "./macos-tree-launch.js",
    ].map((specifier) => [specifier, "codant:s8:inactive"]),
  ]);
  let hook;
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    // All platform, cwd and environment values are fixture memory, never host mutations/reads.
    Object.defineProperty(process, "platform", { ...processDescriptors[0], value: "linux" });
    Object.defineProperty(process, "cwd", {
      ...processDescriptors[1],
      value: () => {
        state.cwdCalls++;
        return state.cwd;
      },
    });
    Object.defineProperty(process, "env", { ...processDescriptors[2], value: fakeEnv });
    for (let i = 0; i < timerNames.length; i++)
      Object.defineProperty(globalThis, timerNames[i], {
        ...timers[i],
        value: () => deny("timer", timerNames[i]),
      });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (substitutes.has(specifier))
            return { url: substitutes.get(specifier), shortCircuit: true };
          if (context.parentURL === launchUrl && specifier === "./linux-sandbox.js")
            return { url: linuxUrl, shortCircuit: true };
          if (context.parentURL === launchUrl && specifier === "./linux-native-launch.js")
            return { url: nativeUrl, shortCircuit: true };
          if (
            specifier === "node:path" ||
            (context.parentURL === nativeUrl && specifier === "node:stream")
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
    const { findBwrapInPath } = await import(linuxUrl);
    const { resolvePlatformArgv } = await import(launchUrl);

    await t.test("canonical exclusions and file/X_OK failures skip to a valid system link", () => {
      reset();
      const dirs = [
        "/fixture/link-cwd",
        "/fixture/link-worktree",
        "relative-bin",
        "/fixture/bad-link",
        "/fixture/directory",
        "/fixture/noexec",
        systemLink,
      ];
      const cwdTarget = `${canonicalCwd}/bin/bwrap`;
      const workspaceTarget = `${canonicalWorkspace}/bin/bwrap`;
      candidate(dirs[0], cwdTarget);
      candidate(dirs[1], workspaceTarget);
      candidate(dirs[2], `${canonicalCwd}/relative/bwrap`);
      candidate(dirs[3], new Error("Fixture canonical failure"));
      candidate(dirs[4], "/fixture/system-directory", directory);
      candidate(
        dirs[5],
        "/fixture/system-noexec",
        file,
        Object.assign(new Error("Fixture X_OK denied"), { code: "EACCES" }),
      );
      candidate(systemLink, systemTarget);
      fakeEnv.PATH = dirs.join(":");
      assert.equal(findBwrapInPath(workspace), systemTarget);
      assert.equal(state.cwdCalls, 1);
      assert.deepEqual(
        state.calls.filter(([kind]) => kind === "canonical").map(([, path]) => path),
        [logicalCwd, workspace, ...dirs.map((dir) => posix.resolve(logicalCwd, dir, "bwrap"))],
      );
      assert.deepEqual(
        state.calls.filter(([kind]) => kind === "stat"),
        [
          ["stat", "/fixture/system-directory"],
          ["stat", "/fixture/system-noexec"],
          ["stat", systemTarget],
        ],
      );
      assert.deepEqual(
        state.calls.filter(([kind]) => kind === "access"),
        [
          ["access", "/fixture/system-noexec", constants.X_OK],
          ["access", systemTarget, constants.X_OK],
        ],
      );
    });

    await t.test(
      "early/root boundaries and actual resolve use the workspace and canonical file",
      () => {
        reset();
        Object.defineProperty(process, "platform", { ...processDescriptors[0], value: "win32" });
        assert.equal(findBwrapInPath(workspace), undefined);
        assert.deepEqual(state.calls, []);
        assert.equal(state.cwdCalls, 0);
        Object.defineProperty(process, "platform", { ...processDescriptors[0], value: "linux" });
        fakeEnv.PATH = undefined;
        assert.equal(findBwrapInPath(workspace), undefined);
        assert.deepEqual(state.calls, []);
        assert.equal(state.cwdCalls, 0);
        for (const failedRoot of [logicalCwd, workspace]) {
          reset();
          state.canonical.set(failedRoot, new Error("Fixture root canonical failure"));
          assert.equal(findBwrapInPath(workspace), undefined);
          assert.deepEqual(
            state.calls,
            failedRoot === logicalCwd
              ? [["canonical", logicalCwd]]
              : [
                  ["canonical", logicalCwd],
                  ["canonical", workspace],
                ],
          );
        }
        reset("/", "/");
        candidate(systemLink, systemTarget);
        assert.equal(findBwrapInPath(), systemTarget); // Original cwd=/ exception, no workspace argument.
        state.calls = [];
        state.canonical.set("/", "/");
        assert.equal(findBwrapInPath("/"), undefined);
        assert.equal(
          state.calls.some(([kind]) => kind === "stat" || kind === "access"),
          false,
        );

        reset();
        const workLink = "/fixture/worktree-link";
        const workTarget = `${canonicalWorkspace}/bin/bwrap`;
        candidate(workLink, workTarget);
        fakeEnv.PATH = workLink;
        const options = {
          command: ["fixture-query", "参数 with spaces"],
          workspaceRoot: workspace,
          tempRoot: "/fixture/shared-temp-parent",
          platform: "linux",
          mode: "read-only",
          layout,
        };
        const missing = resolvePlatformArgv(options);
        assert.equal(missing.kind, "unavailable");
        assert.equal(missing.reason, "bwrap-missing");
        assert.ok(state.calls.some(([kind, path]) => kind === "canonical" && path === workspace));
        assert.equal(
          state.calls.some(([kind, path]) => kind === "stat" && path === workTarget),
          false,
        );
        candidate(systemLink, systemTarget);
        // inspectBwrapPath really re-canonicalizes the file and checks every original ancestor.
        state.canonical.set(systemTarget, systemTarget);
        for (const ancestor of ["/fixture/system", "/fixture", "/"])
          state.stat.set(ancestor, { mode: 0o755, uid: 0, isFile: () => false });
        fakeEnv.PATH = `${workLink}:${systemLink}`;
        const ready = resolvePlatformArgv(options);
        assert.equal(ready.kind, "ready");
        assert.equal(ready.file, systemTarget);
        assert.equal(ready.native, "linux");
        assert.equal(ready.layout, layout);
        assert.equal(state.layoutChecks, 2);
        assert.deepEqual(state.calls.slice(-5), [
          ["canonical", systemTarget],
          ["stat", systemTarget],
          ["stat", "/fixture/system"],
          ["stat", "/fixture"],
          ["stat", "/"],
        ]);
        assert.deepEqual(ready.args.slice(ready.args.indexOf("--") + 1), options.command);
        assert.ok(ready.args.includes("--unshare-net"));
        assert.deepEqual(
          ready.args.slice(ready.args.indexOf("--chdir"), ready.args.indexOf("--chdir") + 2),
          ["--chdir", workspace],
        );
        assert.deepEqual(
          state.calls.filter(([kind]) => kind === "read"),
          [
            ["read", "/proc/version", "utf8"],
            ["read", "/proc/version", "utf8"],
          ],
        );
        // No executeSandboxed/detectBwrap/probe invocation; ready is only inspected.
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    try {
      // Unknown IO and caught candidate errors must never become a false green result.
      assert.deepEqual(state.denied, { fs: 0, process: 0, other: 0, timer: 0, import: 0 });
    } finally {
      try {
        hook?.deregister();
      } finally {
        for (let i = 0; i < processNames.length; i++)
          Object.defineProperty(process, processNames[i], processDescriptors[i]);
        for (let i = 0; i < timerNames.length; i++)
          Object.defineProperty(globalThis, timerNames[i], timers[i]);
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
