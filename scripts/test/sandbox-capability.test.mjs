// DDD16 S1: actual execute/manager; all OS helpers, filesystem and processes are substitutes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 Windows capability rejection reaches Manager without native dispatch", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    ["sandbox/execute", "sandbox/manager"].map((name) => new URL(name + ".ts", core).href),
  );
  const key = Symbol.for("codant.ddd16.capability"),
    previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform?.configurable && (!previous || previous.configurable));
  const state = { loaded: new Set(), denied: 0, spawn: 0, guards: 0, os: [], fs: [], boundary: [] };
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.capability")];';
  const blocked = `${prelude} const deny=()=>{s.denied++; throw new Error("Native capability operation denied");};`;
  const sources = new Map([
    [
      "codant:capability:fs",
      `${blocked}
      export const realpathSync=Object.assign(deny,{native(path){s.fs.push(["realpath",path]);
        if(path!=="fixture-workspace") return deny(); return "/fixture/workspace";}});
      export const mkdirSync=(path,options)=>{s.fs.push(["mkdir",path,options]);
        if(path!=="/fixture/temp") return deny();};
      export const existsSync=(path)=>{s.fs.push(["exists",path]);
        if(path!=="/usr/bin/sandbox-exec") return deny(); return true;};
      export const mkdtempSync=deny,lstatSync=deny;
      export const constants={},closeSync=deny,fstatSync=deny,openSync=deny,readSync=deny;`,
    ],
    [
      "codant:capability:process",
      `${blocked}
      export const spawn=()=>{s.spawn++; return deny();};`,
    ],
    ["codant:capability:os", `${blocked} export const tmpdir=deny;`],
    [
      "codant:capability:boundary",
      `${blocked}
      export const assertTempRootOutsideWorkspace=(workspace,temp)=>{
        s.boundary.push([workspace,temp]);
        if(workspace!=="/fixture/workspace"||temp!=="/fixture/temp") return deny();};
      export const assertPrivateTempDisjoint=deny;`,
    ],
    [
      "codant:capability:linux",
      `${prelude}
      export const isWsl1=()=>{s.os.push(["isWsl1"]); return false;};
      export const findBwrapInPath=()=>{s.os.push(["findBwrap"]); return "/fixture/bwrap";};
      export const filterExistingRoots=()=>{s.denied++;throw new Error("Unaudited metadata operation");};
      export const buildBwrapArgs=(options)=>{s.os.push(["bwrap",options]);
        return ["fixture-linux-argv",...options.command];};`,
    ],
    [
      "codant:capability:mac",
      `${prelude}
      export const MACOS_PATH_TO_SEATBELT_EXECUTABLE="/usr/bin/sandbox-exec";
      export const buildSeatbeltProfile=(options)=>{s.os.push(["profile",options]);
        return {policy:"fixture-policy",params:[]};};
      export const buildSeatbeltCommandArgs=(profile,command)=>{s.os.push(["seatbelt",profile,command]);
        return ["fixture-mac-argv",...command];};`,
    ],
    [
      "codant:capability:runner",
      `${blocked}
      export const RUNNER_SIGNATURE="codant-sandbox-run";
      export const buildWin32RunnerArgv=deny, resolveWin32RunnerEntry=deny;`,
    ],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:capability:fs"],
    ["node:child_process", "codant:capability:process"],
    ["node:os", "codant:capability:os"],
    ["./win32-boundary.js", "codant:capability:boundary"],
    ["./linux-sandbox.js", "codant:capability:linux"],
    ["./macos-sandbox.js", "codant:capability:mac"],
    ["./win32-runner.js", "codant:capability:runner"],
  ]);
  let hook;
  Object.defineProperty(globalThis, key, { value: state, configurable: true });
  try {
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (substitutes.has(specifier))
            return { url: substitutes.get(specifier), shortCircuit: true };
          if (specifier === "node:path" || specifier === "node:string_decoder")
            return nextResolve(specifier, context);
          if (specifier.startsWith(".") && specifier.endsWith(".js")) {
            const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
            if (allowed.has(url)) return { url, shortCircuit: true };
          }
          state.denied++;
          throw new Error("Unaudited capability import: " + specifier);
        }
        if (sources.has(context.parentURL)) throw new Error("Substitute imports are forbidden");
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return { format: "module", source: sources.get(url), shortCircuit: true };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) throw new Error("Unaudited capability source: " + url);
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
    const { executeSandboxed, resolvePlatformArgv } = await import(
      new URL("sandbox/execute.ts", core)
    );
    const { SandboxManager } = await import(new URL("sandbox/manager.ts", core));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const reason = "network-isolation-unavailable";
    const base = {
      command: "echo fixture",
      workspaceRoot: "fixture-workspace",
      tempRoot: "/fixture/temp",
    };
    const guard = () => {
      state.guards++;
    };

    await t.test("current and explicit Windows cannot bypass capability rejection", async () => {
      for (const extra of [
        { mode: "read-only" },
        { mode: "workspace-write" },
        {
          mode: "workspace-write",
          platform: "win32",
          runnerEntry: "unused-fixture-runner.js",
          proxyEnv: { HTTP_PROXY: "http://127.0.0.1:1" },
        },
      ]) {
        const options = { ...base, ...extra, beforeSpawn: guard };
        const resolved = resolvePlatformArgv(options);
        assert.equal(resolved.kind, "unavailable");
        assert.equal(resolved.reason, reason);
        assert.match(resolved.detail, /网络隔离.*命令未执行/);
        const result = await executeSandboxed(options);
        assert.equal(result.unavailableReason, reason);
        assert.equal(result.outcome, "failed");
        assert.equal(result.isError, true);
        assert.equal(result.exitCode, null);
        assert.match(result.output, /网络隔离.*命令未执行/);
      }
      assert.equal(state.spawn, 0);
      assert.equal(state.guards, 0);
      assert.deepEqual(state.os, []);
      assert.deepEqual(state.fs, []);
    });

    await t.test(
      "Manager availability and execute agree using controlled constructor data",
      async () => {
        const manager = new SandboxManager({
          workspaceRoot: base.workspaceRoot,
          tempRoot: base.tempRoot,
        });
        assert.deepEqual(state.fs, [
          ["realpath", "fixture-workspace"],
          ["mkdir", "/fixture/temp", { recursive: true }],
        ]);
        assert.deepEqual(state.boundary, [["/fixture/workspace", "/fixture/temp"]]);
        const availability = manager.availability();
        assert.equal(manager.availability(), availability);
        assert.equal(availability.platform, "win32");
        assert.equal(availability.available, false);
        assert.equal(availability.reason, reason);
        const result = await manager.execute(base.command, {
          mode: "workspace-write",
          beforeSpawn: guard,
          proxyEnv: { HTTP_PROXY: "http://127.0.0.1:1" },
        });
        assert.equal(result.unavailableReason, availability.reason);
        assert.match(result.output, /网络隔离.*命令未执行/);
        assert.equal(result.outcome, "failed");
        assert.equal(state.spawn, 0);
        assert.equal(state.guards, 0);
        assert.deepEqual(state.os, []);
        assert.equal(state.fs.length, 2);
      },
    );

    await t.test("other platform routing remains compatible with exact helper substitutes", () => {
      const command = ["fixture-tool", "one argument"];
      const linux = resolvePlatformArgv({ ...base, mode: "read-only", command, platform: "linux" });
      assert.equal(linux.kind, "ready");
      assert.equal(linux.file, "/fixture/bwrap");
      assert.deepEqual(linux.args, ["fixture-linux-argv", ...command]);
      assert.deepEqual(state.os.slice(0, 2), [["isWsl1"], ["findBwrap"]]);
      assert.equal(state.os[2][0], "bwrap");
      assert.deepEqual(state.os[2][1].command, command);
      assert.equal(state.os[2][1].networkMode, "deny");
      const mac = resolvePlatformArgv({ ...base, mode: "read-only", command, platform: "darwin" });
      assert.equal(mac.kind, "ready");
      assert.equal(mac.file, "/usr/bin/sandbox-exec");
      assert.deepEqual(mac.args, ["fixture-mac-argv", ...command]);
      assert.deepEqual(state.os[3], [
        "profile",
        {
          mode: "read-only",
          writableRoots: [base.workspaceRoot],
          readOnlySubpaths: [],
          networkMode: "off",
        },
      ]);
      const unknown = resolvePlatformArgv({ ...base, mode: "read-only", platform: "freebsd" });
      assert.equal(unknown.kind, "unavailable");
      assert.equal(unknown.reason, "unknown-platform");
      assert.equal(state.os.length, 5);
      assert.equal(state.spawn, 0);
    });
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    try {
      Object.defineProperty(process, "platform", platform);
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key); // Restore only the in-memory fixture property.
    } finally {
      hook?.deregister();
    }
  }
});
