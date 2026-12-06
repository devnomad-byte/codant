// DDD16 S4: actual execute/macOS profile assembly only; no executor or OS probe is called.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

test("DDD16 macOS resolves the approved workspace into its full profile and argv", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const executeUrl = new URL("sandbox/execute.ts?ddd16-s4-profile", core).href;
  const macUrl = new URL("sandbox/macos-sandbox.ts?ddd16-s4-profile", core).href;
  const allowed = new Set([executeUrl, macUrl]);
  const key = Symbol.for("codant.ddd16.workspace-profile");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const originals = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok(originals.every((descriptor) => descriptor?.configurable));
  const state = { loaded: new Set(), fs: [], denied: 0 };
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.workspace-profile")];';
  const blocked = `${prelude} const deny=()=>{s.denied++;throw new Error("Profile fixture native operation denied");};`;
  const sources = new Map([
    [
      "codant:profile:fs",
      `${blocked}
      export const constants={},closeSync=deny,fstatSync=deny,openSync=deny,readSync=deny;
      export const realpathSync=Object.assign(deny,{native:deny});
      export const lstatSync=(path)=>{
        if(![".git",".codant",".agents"].some(name=>path==="/fixture/码蚁 workspace/"+name))return deny();
        s.fs.push(path);throw Object.assign(new Error("Fixture metadata absent"),{code:"ENOENT"});};
      export const existsSync=(path)=>{s.fs.push(path);
        if(path!=="/usr/bin/sandbox-exec") return deny();return true;};`,
    ],
    ["codant:profile:process", `${blocked} export const spawn=deny;`],
    [
      "codant:profile:linux",
      `${blocked}
      export const buildBwrapArgs=deny,filterExistingRoots=deny,findBwrapInPath=deny,isWsl1=deny;`,
    ],
    [
      "codant:profile:runner",
      `${blocked}
      export const RUNNER_SIGNATURE="codant-sandbox-run";
      export const buildWin32RunnerArgv=deny,resolveWin32RunnerEntry=deny;`,
    ],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:profile:fs"],
    ["node:child_process", "codant:profile:process"],
    ["./linux-sandbox.js", "codant:profile:linux"],
    ["./win32-runner.js", "codant:profile:runner"],
  ]);
  const workspace = "/fixture/码蚁 workspace";
  const sharedTemp = "/fixture/shared-temp-parent";
  const command = ["fixture-query", "argument with space", "参数😀"];
  const options = { command, workspaceRoot: workspace, tempRoot: sharedTemp, platform: "darwin" };
  const denyTimer = () => {
    state.denied++;
    throw new Error("Profile assembly cannot own timers");
  };
  let hook;
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    for (let i = 0; i < timerNames.length; i++)
      Object.defineProperty(globalThis, timerNames[i], { ...originals[i], value: denyTimer });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (allowed.has(context.parentURL)) {
          if (substitutes.has(specifier))
            return { url: substitutes.get(specifier), shortCircuit: true };
          if (context.parentURL === executeUrl && specifier === "./macos-sandbox.js")
            return { url: macUrl, shortCircuit: true };
          if (
            specifier === "node:path" ||
            (context.parentURL === executeUrl && specifier === "node:string_decoder")
          )
            return nextResolve(specifier, context);
          throw new Error("Unaudited profile import: " + specifier);
        }
        if (sources.has(context.parentURL))
          throw new Error("Profile substitute imports are forbidden");
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (sources.has(url))
          return { format: "module", source: sources.get(url), shortCircuit: true };
        if (!url.startsWith(core.href)) return nextLoad(url, context);
        if (!allowed.has(url)) throw new Error("Unaudited profile source: " + url);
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
    const { SEATBELT_BASE_POLICY } = await import(macUrl);

    await t.test(
      "workspace-write grants exactly the approved root with its existing protection",
      () => {
        const resolved = resolvePlatformArgv({ ...options, mode: "workspace-write" });
        assert.equal(resolved.kind, "ready");
        assert.equal(resolved.file, "/usr/bin/sandbox-exec");
        assert.equal(resolved.args[0], "-p");
        const policy = resolved.args[1];
        assert.ok(policy.startsWith(SEATBELT_BASE_POLICY));
        assert.ok(policy.includes("(deny default)"));
        assert.ok(
          policy.includes(
            '(allow file-write*\n(require-all (subpath (param "WRITABLE_ROOT_0")))\n)',
          ),
        );
        assert.ok(
          policy.includes(
            '(deny file-write-unlink (require-all (literal (param "WRITABLE_ROOT_0")) (vnode-type DIRECTORY)))',
          ),
        );
        for (const name of ["\\.git", "\\.codant", "\\.agents"])
          assert.ok(policy.includes(`(deny file-write* (regex #"^${workspace}/${name}(/.*)?$"))`));
        assert.deepEqual(resolved.args.slice(2), [
          "-D",
          `WRITABLE_ROOT_0=${workspace}`,
          "--",
          ...command,
        ]);
        assert.equal(policy.includes("WRITABLE_ROOT_1"), false);
        assert.equal(/\(allow network-(?:outbound|inbound|bind)\b/u.test(policy), false);
        assert.equal(policy.includes(sharedTemp), false);
        assert.equal(
          resolved.args.some((arg) => arg.includes(sharedTemp)),
          false,
        );
      },
    );

    await t.test(
      "read-only keeps base device exceptions without granting workspace or shared temp",
      () => {
        const resolved = resolvePlatformArgv({ ...options, mode: "read-only" });
        assert.equal(resolved.kind, "ready");
        assert.equal(resolved.file, "/usr/bin/sandbox-exec");
        const policy = resolved.args[1];
        assert.ok(policy.startsWith(SEATBELT_BASE_POLICY));
        assert.ok(policy.includes("(allow file-read*)"));
        assert.equal(policy.includes("allow writes to approved roots"), false);
        assert.equal(policy.includes("WRITABLE_ROOT_"), false);
        assert.equal(policy.includes(workspace), false);
        assert.equal(policy.includes(sharedTemp), false);
        assert.equal(/\(allow network-(?:outbound|inbound|bind)\b/u.test(policy), false);
        assert.deepEqual(resolved.args.slice(2), ["--", ...command]);
      },
    );
    assert.deepEqual(state.fs, [
      "/usr/bin/sandbox-exec",
      ...[".git", ".codant", ".agents"].map((name) => `${workspace}/${name}`),
      "/usr/bin/sandbox-exec",
    ]);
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
