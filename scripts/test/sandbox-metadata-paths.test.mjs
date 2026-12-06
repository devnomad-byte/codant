// DDD16 S9: actual macOS metadata/profile paths; all product FS/fds are fixture memory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { posix } from "node:path";
import test from "node:test";

test("DDD16 macOS protects actual metadata paths before dispatch", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const executeUrl = new URL("sandbox/execute.ts?ddd16-s9-paths", core).href;
  const macUrl = new URL("sandbox/macos-sandbox.ts?ddd16-s9-paths", core).href;
  const allowed = new Set([executeUrl, macUrl]);
  const key = Symbol.for("codant.ddd16.metadata-paths");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const processNames = ["platform", "env"];
  const originals = processNames.map((name) => Object.getOwnPropertyDescriptor(process, name));
  const timerNames = ["setTimeout", "clearTimeout", "setInterval", "clearInterval"];
  const timers = timerNames.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  assert.ok(!previous || previous.configurable);
  assert.ok([...originals, ...timers].every((descriptor) => descriptor?.configurable));
  const workspace = "/fixture/码蚁 workspace";
  const privateTemp = "/fixture/private temp";
  const metadata = [".git", ".codant", ".agents"].map((name) => `${workspace}/${name}`);
  // Explicit Darwin flag symbols for the substituted FS, not host Windows capability evidence.
  const flags = Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 0x100, O_NONBLOCK: 0x4 });
  const stats = (kind, size = 0) => ({
    size,
    isFile: () => kind === "file",
    isDirectory: () => kind === "dir",
    isSymbolicLink: () => kind === "link",
  });
  const fsError = (code) => Object.assign(new Error(`Fixture FS ${code}`), { code });
  const noDenied = Object.freeze({ fs: 0, process: 0, other: 0, timer: 0, import: 0 });
  const state = {
    loaded: new Set(),
    calls: [],
    paths: new Map(),
    canonical: new Map(),
    files: new Map(),
    owned: new Map(),
    records: [],
    guard: 0,
    denied: { ...noDenied },
  };
  function deny(kind, detail) {
    state.denied[kind]++;
    throw new Error(`Metadata paths fixture denied ${kind}: ${detail}`);
  }
  function lookup(map, value) {
    if (!map.has(value)) return deny("fs", "unknown fixture path/fd");
    const result = map.get(value);
    if (result instanceof Error) throw result;
    return result;
  }
  state.lstat = (path) => {
    state.calls.push(["lstat", path]);
    return lookup(state.paths, path);
  };
  state.realpath = (path) => {
    state.calls.push(["realpath", path]);
    return lookup(state.canonical, path);
  };
  state.exists = (path) => {
    state.calls.push(["exists", path]);
    if (path !== "/usr/bin/sandbox-exec") return deny("fs", "unknown exists query");
    return true;
  };
  state.open = (path, mode) => {
    state.calls.push(["open", path, mode]);
    if (mode !== (flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK))
      return deny("fs", "open flags");
    const config = lookup(state.files, path);
    if (config.openError) throw config.openError;
    if (state.records.length >= 64) return deny("fs", "unbounded fixture fd creation");
    const fd = 100 + state.records.length;
    const record = {
      fd,
      path,
      config,
      position: 0,
      reads: 0,
      closeCalls: 0,
      closed: false,
      uncertain: false,
    };
    state.records.push(record);
    state.owned.set(fd, record);
    return fd;
  };
  function owned(fd) {
    const record = lookup(state.owned, fd);
    if (record.closed || record.uncertain) return deny("fs", "closed/uncertain fd reuse");
    return record;
  }
  state.fstat = (fd) => {
    const record = owned(fd);
    state.calls.push(["fstat", fd]);
    if (record.config.fstatError) throw record.config.fstatError;
    return stats(record.config.fdType ?? "file", record.config.size ?? record.config.bytes.length);
  };
  state.read = (fd, buffer, offset, length, position) => {
    const record = owned(fd);
    if (
      !Buffer.isBuffer(buffer) ||
      buffer.length !== 4097 ||
      offset !== record.position ||
      position !== record.position ||
      length !== 4097 - offset ||
      record.reads++ > 4097
    )
      return deny("fs", "unbounded or incorrect read");
    if (record.config.readError) throw record.config.readError;
    const available = Math.min(
      record.config.available ?? record.config.bytes.length,
      record.config.bytes.length,
    );
    const count = Math.min(length, record.config.chunk ?? 4097, Math.max(0, available - position));
    state.calls.push(["read", fd, buffer.length, offset, length, position, count]);
    record.config.bytes.copy(buffer, offset, position, position + count);
    record.position += count;
    return count;
  };
  state.close = (fd) => {
    const record = lookup(state.owned, fd);
    state.calls.push(["close", fd]);
    record.closeCalls++;
    if (record.closeCalls !== 1) return deny("fs", "close retry");
    if (record.config.closeError) {
      record.uncertain = true;
      throw record.config.closeError;
    }
    record.closed = true;
  };
  function absentLayout() {
    state.calls = [];
    state.paths = new Map(metadata.map((path) => [path, fsError("ENOENT")]));
    state.canonical = new Map();
    state.files = new Map();
  }
  function pointer(path, bytes, config = {}) {
    state.paths.set(path, stats("file"));
    state.canonical.set(path, path);
    state.files.set(path, {
      bytes: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes),
      ...config,
    });
  }
  const normalGit = "gitdir: fixture-target\n";
  const gitDir = `${workspace}/protected/repo`;
  function gitLayout(bytes = normalGit, config = {}) {
    absentLayout();
    pointer(metadata[0], bytes, config);
    state.canonical.set(`${workspace}/fixture-target`, gitDir);
    state.paths.set(gitDir, stats("dir"));
    state.paths.set(`${gitDir}/commondir`, fsError("ENOENT"));
  }
  function gitPatch(map, path, value) {
    gitLayout();
    state[map].set(path, value);
  }
  function commonLayout(bytes = "fixture-common\n", config = {}) {
    absentLayout();
    state.paths.set(metadata[0], stats("dir"));
    state.canonical.set(metadata[0], metadata[0]);
    const path = `${metadata[0]}/commondir`;
    pointer(path, bytes, config);
    state.canonical.set(`${metadata[0]}/fixture-common`, gitDir);
    state.paths.set(gitDir, stats("dir"));
  }
  function closedOnce(records) {
    for (const record of records) {
      assert.equal(record.closeCalls, 1, record.path);
      assert.equal(record.closed || record.uncertain, true, record.path);
      assert.equal(record.closed && record.uncertain, false, record.path);
    }
  }
  const prelude = 'const s=globalThis[Symbol.for("codant.ddd16.metadata-paths")];';
  const blocked = `${prelude} const deny=(kind)=>{s.denied[kind]++;throw new Error("Metadata paths native operation denied");};`;
  const sources = new Map([
    [
      "codant:s9:fs",
      `${blocked}
      export const constants=Object.freeze({O_RDONLY:0,O_NOFOLLOW:0x100,O_NONBLOCK:0x4});
      export const existsSync=(path)=>s.exists(path),lstatSync=(path)=>s.lstat(path);
      export const realpathSync=Object.assign(()=>deny("fs"),{native:(path)=>s.realpath(path)});
      export const openSync=(path,mode)=>s.open(path,mode),fstatSync=(fd)=>s.fstat(fd);
      export const readSync=(fd,buffer,offset,length,position)=>s.read(fd,buffer,offset,length,position);
      export const closeSync=(fd)=>s.close(fd);`,
    ],
    ["codant:s9:process", `${blocked} export const spawn=()=>deny("process");`],
    [
      "codant:s9:linux",
      `${blocked}
      export const buildBwrapArgs=()=>deny("other"),filterExistingRoots=()=>deny("other");
      export const findBwrapInPath=()=>deny("other"),isWsl1=()=>deny("other");`,
    ],
    ["codant:s9:runner", 'export const RUNNER_SIGNATURE="codant-sandbox-run";'],
  ]);
  const substitutes = new Map([
    ["node:fs", "codant:s9:fs"],
    ["node:child_process", "codant:s9:process"],
    ["./linux-sandbox.js", "codant:s9:linux"],
    ["./win32-runner.js", "codant:s9:runner"],
  ]);
  const options = {
    command: ["fixture-query", "参数 with spaces"],
    workspaceRoot: workspace,
    tempRoot: "/fixture/shared-temp-parent",
    tempDir: privateTemp,
    platform: "darwin",
    mode: "workspace-write",
  };
  function profile(resolved) {
    assert.equal(resolved.kind, "ready");
    assert.equal(resolved.file, "/usr/bin/sandbox-exec");
    assert.equal(resolved.args[0], "-p");
    const params = new Map();
    let index = 2;
    for (; resolved.args[index] === "-D"; index += 2) {
      const token = resolved.args[index + 1];
      const equals = token.indexOf("=");
      params.set(token.slice(0, equals), token.slice(equals + 1));
    }
    assert.deepEqual(resolved.args.slice(index), ["--", ...options.command]);
    return { policy: resolved.args[1], params };
  }
  const selected = (params, prefix) =>
    [...params].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value);
  function protectProfile(result, exclusions, ancestors) {
    for (let index = 0; index < 2; index++) {
      const rootKey = `WRITABLE_ROOT_${index}`;
      assert.equal(result.params.get(rootKey), index === 0 ? workspace : privateTemp);
      assert.deepEqual(selected(result.params, `${rootKey}_EXCLUDED_`), exclusions[index]);
      assert.deepEqual(
        selected(result.params, `${rootKey}_ANCESTOR_`).sort(),
        [...ancestors[index]].sort(),
      );
    }
    for (const [key] of result.params) {
      if (key.includes("_EXCLUDED_")) {
        assert.ok(result.policy.includes(`(require-not (literal (param "${key}")))`));
        assert.ok(result.policy.includes(`(require-not (subpath (param "${key}")))`));
      } else {
        const literal = `(deny file-write-unlink (require-all (literal (param "${key}")) (vnode-type DIRECTORY)))`;
        assert.equal(result.policy.split(literal).length - 1, 1);
        assert.equal(result.policy.includes(`(require-not (subpath (param "${key}")))`), false);
      }
    }
    assert.equal(result.policy.includes("(allow network-outbound)"), false);
    assert.equal([...result.params.values()].includes(options.tempRoot), false);
  }
  let hook;
  Object.defineProperty(globalThis, key, { configurable: true, value: state });
  try {
    Object.defineProperty(process, "platform", { ...originals[0], value: "darwin" });
    Object.defineProperty(process, "env", {
      ...originals[1],
      value: { PATH: "fixture-path", HOME: "/fixture/home" },
    });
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
          if (context.parentURL === executeUrl && specifier === "./macos-sandbox.js")
            return { url: macUrl, shortCircuit: true };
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
    const { buildSeatbeltProfile } = await import(macUrl);

    await t.test(
      "canonical targets, logical Git bases and component ancestors reach both roots",
      () => {
        absentLayout();
        const gitFile = `${privateTemp}/pointer staging/linked gitfile`;
        const gitPath = "alias parent/../仓库 git ";
        const actualGit = `${workspace}/repos/仓库 git `;
        const wrongBase = `${posix.dirname(gitFile)}/${gitPath}`;
        const lexicalBase = posix.resolve(workspace, gitPath);
        state.paths.set(metadata[0], stats("link"));
        state.canonical.set(metadata[0], gitFile);
        pointer(gitFile, `gitdir: ${gitPath}\n`, { chunk: 3 });
        state.canonical.set(`${workspace}/${gitPath}`, actualGit);
        for (const [raw, target] of [
          [wrongBase, `${workspace}/wrong pointer base`],
          [lexicalBase, `${workspace}/wrong lexical base`],
        ]) {
          state.canonical.set(raw, target);
          state.paths.set(target, stats("dir"));
          state.paths.set(`${target}/commondir`, fsError("ENOENT"));
        }
        state.paths.set(actualGit, stats("dir"));
        state.paths.set(metadata[1], stats("file"));
        state.canonical.set(metadata[1], metadata[1]);
        const agents = `${workspace}/config/shared/agents.json`;
        state.paths.set(metadata[2], stats("link"));
        state.canonical.set(metadata[2], agents);
        state.paths.set(agents, stats("file"));
        const commonFile = `${privateTemp}/common pointer/plain`;
        const commonPath = "../共享 git ";
        const actualCommon = `${privateTemp}/shared repo/共享 git `;
        state.paths.set(`${actualGit}/commondir`, stats("link"));
        state.canonical.set(`${actualGit}/commondir`, commonFile);
        pointer(commonFile, `${commonPath}\r\n`, { chunk: 2 });
        state.canonical.set(`${actualGit}/${commonPath}`, actualCommon);
        state.paths.set(actualCommon, stats("dir"));
        const wrongCommon = `${posix.dirname(commonFile)}/${commonPath}`;
        state.canonical.set(wrongCommon, `${workspace}/wrong common base`);
        state.paths.set(`${workspace}/wrong common base`, stats("dir"));
        const result = profile(resolvePlatformArgv(options));
        protectProfile(
          result,
          [
            [actualGit, agents],
            [gitFile, commonFile, actualCommon],
          ],
          [
            [`${workspace}/repos`, `${workspace}/config/shared`, `${workspace}/config`],
            [
              `${privateTemp}/pointer staging`,
              `${privateTemp}/common pointer`,
              `${privateTemp}/shared repo`,
            ],
          ],
        );
        assert.ok(
          state.calls.some(
            ([kind, path]) => kind === "realpath" && path === `${workspace}/${gitPath}`,
          ),
        );
        assert.ok(
          state.calls.some(
            ([kind, path]) => kind === "realpath" && path === `${actualGit}/${commonPath}`,
          ),
        );
        assert.equal(
          state.calls.some(
            ([kind, path]) =>
              kind === "realpath" && [wrongBase, lexicalBase, wrongCommon].includes(path),
          ),
          false,
        );
        assert.deepEqual(
          state.records.map((record) => record.path),
          [gitFile, commonFile],
        );
        closedOnce(state.records);

        absentLayout();
        const missing = profile(resolvePlatformArgv(options));
        protectProfile(missing, [[], []], [[], []]);
        for (const name of ["git", "codant", "agents"])
          assert.ok(missing.policy.includes(`^${workspace}/\\.${name}(/.*)?$`));
        assert.equal(
          state.calls.some(([kind]) => kind === "open"),
          false,
        );
        const outside = `${workspace}-peer/.git`;
        const excluded = `${privateTemp}/deep/repo`;
        const collision = buildSeatbeltProfile({
          mode: "workspace-write",
          writableRoots: [workspace],
          tempDir: privateTemp,
          readOnlySubpaths: [outside, excluded, excluded],
        });
        collision.params = new Map(collision.params);
        protectProfile(collision, [[], [excluded]], [[], [`${privateTemp}/deep`]]);
        assert.equal([...collision.params.values()].includes(outside), false);
        const root = buildSeatbeltProfile({
          mode: "workspace-write",
          writableRoots: ["/"],
          readOnlySubpaths: ["/outer/inner/.git", "/outer/inner/.git"],
        });
        assert.deepEqual(selected(new Map(root.params), "WRITABLE_ROOT_0_ANCESTOR_").sort(), [
          "/outer",
          "/outer/inner",
        ]);
        assert.deepEqual(selected(new Map(root.params), "WRITABLE_ROOT_0_EXCLUDED_"), [
          "/outer/inner/.git",
        ]);

        const boundPath = "k".repeat(4088);
        gitLayout(`gitdir: ${boundPath}`, { chunk: 1024 });
        state.canonical.set(`${workspace}/${boundPath}`, gitDir);
        const before = state.records.length;
        profile(resolvePlatformArgv(options));
        const record = state.records[before];
        assert.equal(record.position, 4096);
        assert.ok(record.reads > 1);
        closedOnce([record]);

        absentLayout();
        pointer(metadata[0], "gitdir:    \n");
        const blankGit = `${workspace}/   `;
        const blankCommon = `${blankGit}/   `;
        state.canonical.set(blankGit, blankGit);
        state.paths.set(blankGit, stats("dir"));
        pointer(`${blankGit}/commondir`, "   \n");
        state.canonical.set(blankCommon, blankCommon);
        state.paths.set(blankCommon, stats("dir"));
        const blankBefore = state.records.length;
        const blank = profile(resolvePlatformArgv(options));
        assert.deepEqual(selected(blank.params, "WRITABLE_ROOT_0_EXCLUDED_"), [
          blankGit,
          blankCommon,
        ]);
        closedOnce(state.records.slice(blankBefore));
      },
    );

    await t.test(
      "invalid metadata and uncertain reads/close return failed before guard/spawn",
      async () => {
        const failure = new Error("Fixture pointer secret must not enter diagnostics");
        const cases = [
          ["lstat error", () => gitPatch("paths", metadata[0], fsError("EACCES"))],
          ["canonical error", () => gitPatch("canonical", metadata[0], failure)],
          ["unsupported metadata type", () => gitPatch("paths", metadata[0], stats("fifo"))],
          ["open error", () => gitLayout(normalGit, { openError: failure })],
          ["fstat error", () => gitLayout(normalGit, { fstatError: failure })],
          ["fstat non-file", () => gitLayout(normalGit, { fdType: "fifo" })],
          ["unsafe size", () => gitLayout(normalGit, { size: NaN })],
          ["4097 declared bytes", () => gitLayout("k".repeat(4097))],
          ["read error", () => gitLayout(normalGit, { readError: failure })],
          [
            "premature EOF",
            () => gitLayout(normalGit, { available: Buffer.byteLength(normalGit) - 1 }),
          ],
          ["growth to 4097 capture cap", () => gitLayout("k".repeat(4097), { size: 4096 })],
          [
            "invalid UTF8",
            () =>
              gitLayout(
                Buffer.concat([Buffer.from("gitdir: fixture-target"), Buffer.from([0xc0, 0xaf])]),
              ),
          ],
          ["BOM is not stripped", () => gitLayout("\uFEFF" + normalGit)],
          ["NUL", () => gitLayout("gitdir: fixture-target\0")],
          ["multiple lines", () => gitLayout(normalGit + "ignored")],
          ["empty path", () => gitLayout("gitdir: \n")],
          ["malformed instruction", () => gitLayout("fixture-target")],
          ["git target is file", () => gitPatch("paths", gitDir, stats("file"))],
          ["gitfile close uncertain", () => gitLayout(normalGit, { closeError: failure })],
          [
            "commondir unsupported type",
            () => {
              commonLayout();
              state.paths.set(`${metadata[0]}/commondir`, stats("dir"));
            },
          ],
          ["commondir read error", () => commonLayout("fixture-common\n", { readError: failure })],
          ["commondir multiline", () => commonLayout("fixture-common\nignored")],
          [
            "commondir target is file",
            () => {
              commonLayout();
              state.paths.set(gitDir, stats("file"));
            },
          ],
          [
            "commondir close uncertain",
            () => commonLayout("fixture-common\n", { closeError: failure }),
          ],
        ];
        for (const [name, setup] of cases) {
          setup();
          const before = state.records.length;
          const result = await executeSandboxed({
            ...options,
            beforeSpawn: () => {
              state.guard++;
              throw new Error("Metadata unavailable reached guard");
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
          assert.match(result.output, /命令未执行/u, name);
          assert.equal(
            result.stderr,
            "当前 macOS 沙箱无法确认此项目的受保护元数据，命令未执行。",
            name,
          );
          assert.equal(result.output.includes(failure.message), false, name);
          closedOnce(state.records.slice(before));
          assert.equal(state.guard, 0, name);
          assert.deepEqual(state.denied, noDenied, name);
        }
        const uncertain = state.records.filter((record) => record.uncertain);
        assert.deepEqual(
          uncertain.map((record) => record.path),
          [metadata[0], `${metadata[0]}/commondir`],
        );
        assert.ok(uncertain.every((record) => !record.closed && record.closeCalls === 1));
        const capped = state.records.find(
          (record) => record.config.bytes.length === 4097 && record.config.size === 4096,
        );
        assert.equal(capped.position, 4097);
      },
    );

    await t.test(
      "read-only/other platforms and pre-dispatch rejection add no metadata IO",
      async () => {
        state.calls = [];
        state.paths = new Map();
        state.canonical = new Map();
        state.files = new Map();
        const readonly = profile(resolvePlatformArgv({ ...options, mode: "read-only" }));
        assert.equal(readonly.params.size, 0);
        assert.equal(readonly.policy.includes("; allow writes to approved roots"), false);
        assert.equal(readonly.policy.includes("(allow network-outbound)"), false);
        assert.deepEqual(state.calls, [["exists", "/usr/bin/sandbox-exec"]]);
        state.calls = [];
        assert.equal(
          resolvePlatformArgv({ ...options, platform: "win32" }).reason,
          "network-isolation-unavailable",
        );
        assert.equal(
          resolvePlatformArgv({ ...options, platform: "aix" }).reason,
          "unknown-platform",
        );
        const controller = new AbortController();
        const reason = new Error("Fixture pre-aborted");
        controller.abort(reason);
        await assert.rejects(
          executeSandboxed({ ...options, signal: controller.signal }),
          (error) => error === reason,
        );
        await assert.rejects(executeSandboxed({ ...options, maxOutputBytes: -1 }), {
          name: "RangeError",
          message: "Invalid sandbox output byte budget",
        });
        assert.deepEqual(state.calls, []);
        assert.equal(state.guard, 0);
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    try {
      assert.deepEqual(state.denied, noDenied);
      assert.equal(state.guard, 0);
      closedOnce(state.records);
    } finally {
      // Release only fixture memory. Uncertain close is never retried or claimed native-closed.
      state.owned.clear();
      try {
        hook?.deregister();
      } finally {
        for (let i = 0; i < processNames.length; i++)
          Object.defineProperty(process, processNames[i], originals[i]);
        for (let i = 0; i < timerNames.length; i++)
          Object.defineProperty(globalThis, timerNames[i], timers[i]);
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});
