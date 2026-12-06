// DDD19 S5-1b1 NEW: owned reader only; journal/card/index adoption remains later S5 work.
// Author/root FULL same-SHA gates precede root-only FIRST. Runtime FS is an exact owned Map.
// No native file creation/deletion/rename/link, model, queue, process, network or cleanup business.
import { compilerEntry } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const root = new URL("../../", import.meta.url);
const productHashes = {
  "packages/core/src/memory/commit-files.ts":
    "428c04aba1a75db873ad1d22ac43b1eeca989899bac2565f6303dd0228972d03",
  "packages/core/src/ant/session-history-source.ts":
    "60f36164281e1c153e3932db5f2978444b03055b17adc4024f0a12175a76fb5a",
  "packages/core/src/model/types.ts":
    "78e5c1e9cca78a3969174a8b18a3f90dffef1a707dde8ed5e510bb3120fe537d",
};
const code = new Map();
for (const [relative, expected] of Object.entries(productHashes)) {
  const identifier = new URL(relative, root).href;
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.equal(hash(raw), expected, relative);
  const output = ts.transpileModule(raw, {
    fileName: relative,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.deepEqual(
    output.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error),
    [],
  );
  code.set(identifier, output.outputText);
}

function sealed(context, replacements, deny) {
  const modules = new Map();
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let value;
    if (replacements.has(identifier)) {
      const exports = replacements.get(identifier);
      value = new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, item] of Object.entries(exports)) this.setExport(name, item);
        },
        { context, identifier },
      );
    } else {
      const source = code.get(identifier);
      if (source === undefined) return deny("unlisted source");
      value = new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (specifier.startsWith(".")) {
      const url = new URL(specifier, parent.identifier).href;
      const candidates = [url.replace(/\.js$/, ".ts"), url.replace(/\.js$/, ".tsx")];
      for (const candidate of candidates)
        if (code.has(candidate) || replacements.has(candidate)) return module(candidate);
    }
    return deny("unlisted import: " + specifier);
  };
  return { module, modules, link };
}

async function closed() {
  const directory = resolve("D:/memory-commit-files-owned"),
    child = join(directory, "changes"),
    target = join(child, "facts.jsonl"),
    relative = "changes/facts.jsonl";
  const allowed = new Set([directory, child, target]);
  const state = {
    calls: [],
    reads: [],
    live: new Set(),
    opens: 0,
    closeCalls: 0,
    shortRead: false,
    readError: undefined,
    closeErrors: [],
    afterRead: undefined,
    fdCell: undefined,
    maxRead: 4093,
    outside: 0,
    forcedRelease: 0,
  };
  const deny = (label) => {
    state.outside++;
    throw new Error("DENY outside owned memory FS: " + label);
  };
  const cell = (kind, ino, bytes = Buffer.alloc(0)) => ({
    kind,
    dev: 17n,
    ino,
    bytes: Buffer.from(bytes),
    mtimeNs: 100n,
    ctimeNs: 101n,
    reportedSize: undefined,
    realpathValue: undefined,
    lstatError: undefined,
    realpathError: undefined,
    openError: undefined,
  });
  const cells = new Map([
    [directory, cell("directory", 1n)],
    [child, cell("directory", 2n)],
    [target, cell("file", 3n)],
  ]);
  const enoent = () => Object.assign(new Error("owned virtual ENOENT"), { code: "ENOENT" });
  const owned = (path) => {
    if (!allowed.has(path)) return deny("path");
    const value = cells.get(path);
    if (value === undefined) throw enoent();
    return value;
  };
  const stats = (value, bigint = false) => {
    const kind = value.kind,
      cast = (number) => (bigint ? BigInt(number) : Number(number));
    return {
      dev: cast(value.dev),
      ino: cast(value.ino),
      size: cast(value.reportedSize ?? value.bytes.length),
      ...(bigint ? { mtimeNs: value.mtimeNs, ctimeNs: value.ctimeNs } : {}),
      isFile: () => kind === "file",
      isDirectory: () => kind === "directory",
      isSymbolicLink: () => kind === "symlink",
    };
  };
  const fs = {
    async realpath(path) {
      state.calls.push({ op: "realpath", path });
      const value = owned(path);
      if (value.realpathError) throw value.realpathError;
      return value.realpathValue ?? path;
    },
    async lstat(path, options) {
      state.calls.push({ op: "lstat", path });
      const value = owned(path);
      if (value.lstatError) throw value.lstatError;
      return stats(value, options?.bigint === true);
    },
    mkdir: () => deny("mkdir"),
    async open(path, flags) {
      state.calls.push({ op: "open", path });
      assert.equal(flags, "r");
      const value = owned(path);
      if (value.openError) throw value.openError;
      state.opens++;
      const fd = {
        cell: state.fdCell ?? value,
        closed: false,
        async stat(options) {
          assert.ok(state.live.has(fd) && !fd.closed);
          assert.equal(options.bigint, true);
          state.calls.push({ op: "stat", path });
          return stats(fd.cell, true);
        },
        async read(buffer, offset, length, position) {
          assert.ok(state.live.has(fd) && !fd.closed);
          assert.ok(Number.isSafeInteger(length) && length > 0 && length <= 64 * 1024);
          state.reads.push({ length, position });
          state.calls.push({ op: "read", path });
          if (state.readError) throw state.readError;
          const bytesRead = state.shortRead
            ? 0
            : Math.min(length, state.maxRead, Math.max(0, fd.cell.bytes.length - position));
          fd.cell.bytes.copy(buffer, offset, position, position + bytesRead);
          if (state.afterRead) {
            const callback = state.afterRead;
            state.afterRead = undefined;
            callback();
          }
          return { bytesRead, buffer };
        },
        async close() {
          assert.ok(state.live.has(fd) && !fd.closed);
          state.closeCalls++;
          state.calls.push({ op: "close", path });
          if (state.closeErrors.length) throw state.closeErrors.shift();
          fd.closed = true;
          state.live.delete(fd);
        },
      };
      state.live.add(fd);
      return fd;
    },
  };
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      TextEncoder,
      URL,
      process: new Proxy(Object.create(null), { get: () => deny("process") }),
      fetch: () => deny("network"),
      setTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const loader = sealed(
    context,
    new Map([
      ["node:fs/promises", fs],
      ["node:path", { join, resolve }],
    ]),
    deny,
  );
  let module;
  try {
    module = loader.module(new URL("packages/core/src/memory/commit-files.ts", root).href);
    await module.link(loader.link);
    await module.evaluate();
  } catch (error) {
    loader.modules.clear();
    assert.equal(state.live.size, 0);
    throw error;
  }
  const files = new module.namespace.MemoryCommitFiles(directory);
  assert.equal(state.calls.length, 0, "constructor IO0");
  const ConfigError = loader.module(new URL("packages/core/src/model/types.ts", root).href)
    .namespace.ConfigError;
  return {
    files,
    ConfigError,
    state,
    cells,
    directory,
    child,
    target,
    relative,
    setBytes(bytes) {
      const value = cells.get(target);
      value.bytes = Buffer.from(bytes);
      value.mtimeNs++;
      value.ctimeNs++;
      value.reportedSize = undefined;
    },
    done() {
      // Assertion failure release: only fake FD state, never real drain/read/consume/IO.
      for (const fd of state.live) {
        fd.closed = true;
        state.forcedRelease++;
      }
      state.live.clear();
      loader.modules.clear();
      assert.equal(state.outside, 0);
    },
  };
}
const rejection = async (operation) => {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail("expected actual reader rejection");
};

test("DDD19 S5-1b1: bounded complete read and chunked UTF8 scan retain exact lines", async () => {
  const h = await closed();
  try {
    const prefix = '{"text":"';
    const lineOne = prefix + "x".repeat(65535 - Buffer.byteLength(prefix)) + '🙂"}\n';
    const lineTwo = '{"id":"第二行","value":0}\n';
    const bytes = Buffer.from(lineOne + lineTwo);
    h.setBytes(bytes);
    const full = await h.files.read(h.relative, bytes.length);
    assert.ok(full.equals(bytes));
    assert.ok(h.state.reads.length > 1);
    const lines = [];
    const scanned = await h.files.scan(h.relative, (line, number) => lines.push({ line, number }));
    assert.equal(scanned, true);
    assert.deepEqual(lines, [
      { line: lineOne, number: 1 },
      { line: lineTwo, number: 2 },
    ]);
    assert.equal(JSON.parse(lines[0].line).text.endsWith("🙂"), true);
    assert.deepEqual(JSON.parse(lines[1].line), { id: "第二行", value: 0 });
    assert.ok(h.cells.get(h.target).bytes.equals(bytes));
    assert.ok(h.state.reads.every((item) => item.length <= 64 * 1024));
    const reads = h.state.reads.length;
    await assert.rejects(() => h.files.read(h.relative, bytes.length - 1), /超过完整读取预算/);
    assert.equal(h.state.reads.length, reads);
    const calls = h.state.calls.length;
    for (const limit of [-1, 64 * 1024 * 1024 + 1, 0.5])
      await assert.rejects(() => h.files.read(h.relative, limit), /预算无效/);
    assert.equal(h.state.calls.length, calls);
    h.cells.get(h.target).reportedSize = 64n * 1024n * 1024n + 1n;
    await assert.rejects(() => h.files.read(h.relative, 64 * 1024 * 1024), /超过完整读取预算/);
    assert.equal(h.state.reads.length, reads);
    const complete = '{"valid":1}\n',
      partial = Buffer.from(complete + '{"partial":');
    h.setBytes(partial);
    const accepted = [];
    await assert.rejects(
      () => h.files.scan(h.relative, (line) => accepted.push(line)),
      /末行未完整/,
    );
    assert.deepEqual(accepted, [complete]);
    assert.ok(h.cells.get(h.target).bytes.equals(partial));
    h.setBytes(Buffer.from("x".repeat(256 * 1024) + "\n"));
    await assert.rejects(
      () => h.files.scan(h.relative, () => assert.fail("overlong line consumed")),
      /单行超过256KiB/,
    );
    h.setBytes(Buffer.from([0xc3, 0x28, 10]));
    await assert.rejects(
      () => h.files.scan(h.relative, () => assert.fail("invalid UTF8 consumed")),
      (error) => error.code === "ERR_ENCODING_INVALID_ENCODED_DATA",
    );
    const consumerFailure = new Error("memory-only consumer failure");
    h.setBytes(Buffer.from(complete));
    assert.equal(
      await rejection(() =>
        h.files.scan(h.relative, () => {
          throw consumerFailure;
        }),
      ),
      consumerFailure,
    );
    h.state.shortRead = true;
    assert.ok((await rejection(() => h.files.read(h.relative, 1024))) instanceof h.ConfigError);
    assert.equal(h.files.hasResources, false);
    assert.equal(h.state.live.size, 0);
  } finally {
    h.done();
  }
});

test("DDD19 S5-1b1: source paths, roots and stamps reject replacement without fallback", async () => {
  for (const kind of ["symlink", "directory"]) {
    const h = await closed();
    try {
      h.cells.get(h.target).kind = kind;
      await assert.rejects(() => h.files.read(h.relative, 1024), /不是普通文件/);
      assert.equal(h.state.opens, 0);
      assert.equal(h.files.hasResources, false);
    } finally {
      h.done();
    }
  }
  for (const location of ["root", "child"]) {
    const h = await closed();
    try {
      h.cells.get(location === "root" ? h.directory : h.child).kind =
        location === "root" ? "file" : "symlink";
      await assert.rejects(
        () => h.files.read(h.relative, 1024),
        location === "root" ? /根不是原目录/ : /子目录是链接/,
      );
      assert.equal(h.state.opens, 0);
    } finally {
      h.done();
    }
  }
  for (const change of ["fd", "path", "stamp", "parent"]) {
    const h = await closed();
    try {
      h.setBytes(Buffer.from('{"owned":1}\n'));
      const value = h.cells.get(h.target);
      if (change === "fd") h.state.fdCell = { ...value, ino: value.ino + 1n };
      else
        h.state.afterRead = () => {
          if (change === "path") h.cells.set(h.target, { ...value, ino: value.ino + 1n });
          if (change === "stamp") {
            value.mtimeNs++;
            value.ctimeNs++;
          }
          if (change === "parent") h.cells.get(h.child).ino++;
        };
      await assert.rejects(
        () => h.files.read(h.relative, 1024),
        change === "parent" ? /父目录/ : /来源.*变化/,
      );
      assert.equal(h.files.hasResources, false);
      assert.equal(h.state.live.size, 0);
      assert.equal(h.state.closeCalls, 1);
      if (change === "fd") assert.equal(h.state.reads.length, 0);
    } finally {
      h.done();
    }
  }
  const root = await closed();
  try {
    assert.equal(await root.files.directory(""), root.directory);
    root.cells.get(root.directory).ino++;
    for (let attempt = 0; attempt < 2; attempt++)
      await assert.rejects(() => root.files.read(root.relative, 1024), /根不是原目录/);
    assert.equal(root.state.opens, 0);
  } finally {
    root.done();
  }
  const h = await closed();
  try {
    const value = h.cells.get(h.target);
    h.cells.set(h.target, undefined);
    assert.equal(await h.files.read(h.relative, 1024), undefined);
    assert.equal(await h.files.scan(h.relative, () => assert.fail("missing file consumed")), false);
    h.cells.set(h.target, value);
    const denied = Object.assign(new Error("owned EACCES"), { code: "EACCES" });
    value.lstatError = denied;
    assert.equal(await rejection(() => h.files.read(h.relative, 1024)), denied);
    value.lstatError = undefined;
    h.cells.get(h.directory).realpathError = denied;
    assert.equal(await rejection(() => h.files.read(h.relative, 1024)), denied);
    assert.equal(h.state.opens, 0);
    assert.equal(h.state.live.size, 0);
  } finally {
    h.done();
  }
});

test("DDD19 S5-1b1: failed close retains owner and drain retries only owned release", async () => {
  const h = await closed();
  try {
    h.setBytes(Buffer.from('{"owned":1}\n'));
    const readFailure = new Error("owned read failure"),
      closeFailure = new Error("owned close failure"),
      drainFailure = new Error("owned drain close failure");
    h.state.readError = readFailure;
    h.state.closeErrors.push(closeFailure, drainFailure);
    const combined = await rejection(() => h.files.read(h.relative, 1024));
    assert.equal(combined.cause, readFailure);
    assert.deepEqual(Array.from(combined.errors), [readFailure, closeFailure]);
    assert.equal(h.files.hasResources, true);
    assert.equal(h.state.live.size, 1);
    const reads = h.state.reads.length,
      opens = h.state.opens;
    const drain = await rejection(() => h.files.drain());
    assert.deepEqual(Array.from(drain.errors), [drainFailure]);
    assert.equal(h.files.hasResources, true);
    assert.equal(h.state.live.size, 1);
    await h.files.drain();
    assert.equal(h.files.hasResources, false);
    assert.equal(h.state.live.size, 0);
    assert.equal(h.state.reads.length, reads);
    assert.equal(h.state.opens, opens);
    assert.equal(h.state.closeCalls, 3);
    await h.files.drain();
    assert.equal(h.state.closeCalls, 3);
    h.state.readError = undefined;
    const closeOnly = new Error("owned success-read close failure");
    h.state.closeErrors.push(closeOnly);
    let consumed = 0;
    assert.equal(
      await rejection(() =>
        h.files.scan(h.relative, () => {
          consumed++;
        }),
      ),
      closeOnly,
    );
    assert.equal(consumed, 1);
    assert.equal(h.files.hasResources, true);
    assert.equal(h.state.live.size, 1);
    const readAgain = h.state.reads.length,
      openAgain = h.state.opens;
    await h.files.drain();
    assert.equal(consumed, 1);
    assert.equal(h.state.reads.length, readAgain);
    assert.equal(h.state.opens, openAgain);
    assert.equal(h.files.hasResources, false);
    assert.equal(h.state.live.size, 0);
  } finally {
    h.done();
  }
});
