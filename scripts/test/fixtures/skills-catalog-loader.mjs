// DDD22 S2 only. Actual catalog/read/owner/API leaves; all business FS is a finite Map.
// This loader never invokes a model, tool, process, network, native business IO or cleanup.
import { compilerEntry, fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { createContext, Script, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const repository = new URL("../../../", import.meta.url);
// ROOT freeze: root-source-s2-r1.json, 6a2e0360f77b3d9d673a1e785a0c2ad7815f0ed8f9b0788339f7d5f8dc9f8e6a.
export const sourcePins = {
  read: "076c35f39541d66f7a679f25f7b3108c43e38425e6d428fffc8faf3e71494264",
  discovery: "0424a41866954764babfc80470f54d63a3bfd36ec65f5f2276799fd40654cd33",
  inject: "cb9de01712f30d27756fc25d860e3d8185b015bcd3e14be3d4b60acad752a611",
  model: "ce4be25562f36829dd6f12b6087c9d6afc167b5062e84913f7393474f7bf5a03",
  parser: "9257a512fd11b15a00a128c9a764b0b0cf23eaec5b086e1f453807a9252ddb07",
  builtin: "56fd6cadfd9b9325e5c5d01f1dfa3e5e7e8a668de58d94d30613eb7ac9c1db25",
  toolRead: "bb01d95b634e96c090dd83faf22be162468ea7db2be345e85ce60ebc6ed6b03f",
  fileVersion: "a9074b2f1980e2ddc3b65775d264099cbb026338459442728a1457d542d1a1b3",
  platform: "9e67ed61beaa7cb1e406a0e7c490a8e6139429cfc8ed6bf48e142c8e465742f9",
  scoutSkills: "530be547d891cec298644c59e7f9a3adc794210d618dbd82e559e82f2e90b504",
};
export const sourcePaths = {
  read: "packages/core/src/skills/read.ts",
  discovery: "packages/core/src/skills/discovery.ts",
  inject: "packages/core/src/skills/inject.ts",
  model: "packages/core/src/skills/model.ts",
  parser: "packages/core/src/skills/parser.ts",
  builtin: "packages/core/src/skills/builtin.ts",
  toolRead: "packages/core/src/ant/tool-read.ts",
  fileVersion: "packages/core/src/ant/file-version.ts",
  platform: "packages/core/src/platform.ts",
  scoutSkills: "packages/api/src/scout-skills.ts",
};
const compiler = compilerEntry;
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const yamlRoot = new URL(fixtureDependencyRoot("yaml").href);
const yamlManifest = new URL("../yaml-2.9.1-extracted.json", yamlRoot);
const zodRoot = new URL(fixtureDependencyRoot("zod").href);
export const dataRoot = path.resolve("/.codant-virtual-ddd22-catalog-data");
export const workspaceRoot = path.resolve("/.codant-virtual-ddd22-catalog-project");
export const userRoot = path.join(dataRoot, "skills");
export const projectRoot = path.join(workspaceRoot, ".codant", "skills");
export const customRoot = path.resolve("/.codant-virtual-ddd22-catalog-custom");
export const outsideRoot = path.resolve("/.codant-virtual-ddd22-catalog-outside");
const normalize = (value) => path.resolve(String(value));

export async function createSkillsCatalogFixture() {
  assert.ok(sourcePins !== null, "ROOT production freeze is required before execution");
  const state = {
    closed: false,
    operations: 0,
    active: 0,
    settled: 0,
    denied: 0,
    bytes: 0,
    maxHandles: 0,
    events: [],
    loaded: new Set(),
  };
  const files = new Map(),
    directories = new Map(),
    aliases = new Map();
  const aliasNodes = new Map(),
    missing = new Set();
  const errors = new Map(),
    handles = new Map(),
    owners = new Set(),
    tasks = new Set();
  const gates = new Set();
  let nextInode = 10n,
    nextHandle = 0,
    hook;
  const deny = (label) => {
    state.denied++;
    throw new Error(`DDD22 catalog fixture denied: ${label}`);
  };
  const context = createContext(
    {
      Buffer,
      TextDecoder,
      AbortController,
      AbortSignal,
      process: Object.freeze({
        platform: process.platform,
        env: Object.freeze({ CODANT_DATA_DIR: dataRoot }),
      }),
      console: Object.freeze({
        log: () => deny("console"),
        warn: () => deny("console"),
        error: () => deny("console"),
      }),
      setTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
      fetch: () => deny("network"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  // FS failures use the product realm's Error identity, as native imports would.
  const RealmError = new Script("Error").runInContext(context);
  const fsError = (code) => Object.assign(new RealmError(code), { code });
  const locate = (target) => {
    let current = normalize(target);
    for (let count = 0; count < 8; count++) {
      const pair = [...aliases]
        .sort(([a], [b]) => b.length - a.length)
        .find(([from]) => current === from || current.startsWith(from + path.sep));
      if (!pair) return current;
      current = pair[1] + current.slice(pair[0].length);
    }
    return deny("alias cycle");
  };
  const metadata = (node) => ({
    dev: 1n,
    ino: node.ino,
    size: BigInt(node.kind === "file" ? node.bytes.length : 0),
    mtimeNs: node.mtimeNs,
    ctimeNs: node.ctimeNs,
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "directory",
    isSymbolicLink: () => node.kind === "link",
  });
  const isMissing = (target) =>
    [...missing].some((entry) => target === entry || target.startsWith(entry + path.sep));
  const checkBounds = () => {
    assert.ok(files.size <= 32, "finite file set");
    assert.ok([...files.values()].reduce((n, f) => n + f.bytes.length, 0) <= 4 * 1024 * 1024);
    assert.ok([...directories.values()].reduce((n, d) => n + d.entries.length, 0) <= 512);
    assert.ok(aliases.size <= 8);
    assert.ok(directories.size <= 550 && missing.size <= 8);
  };
  const addDirectory = (target, entries = []) => {
    target = normalize(target);
    assert.ok(entries.length <= 512);
    const previous = directories.get(target);
    directories.set(target, {
      kind: "directory",
      ino: previous?.ino ?? nextInode++,
      mtimeNs: previous?.mtimeNs ?? 1n,
      ctimeNs: previous?.ctimeNs ?? 1n,
      entries: entries.map((entry) =>
        typeof entry === "string" ? { name: entry, kind: "directory" } : { ...entry },
      ),
    });
    checkBounds();
    return target;
  };
  const addFile = (target, raw, options = {}) => {
    target = normalize(target);
    const bytes = Buffer.isBuffer(raw) ? Buffer.from(raw) : Buffer.from(raw, "utf8");
    assert.ok(bytes.length <= 256 * 1024 + 1);
    const prior = files.get(target);
    files.set(target, {
      kind: "file",
      ino: options.sameIdentity && prior ? prior.ino : nextInode++,
      mtimeNs: options.sameIdentity && prior ? prior.mtimeNs : 2n,
      ctimeNs: options.sameIdentity && prior ? prior.ctimeNs : 2n,
      bytes,
      shortRead: options.shortRead,
    });
    checkBounds();
    return target;
  };
  const addSkill = (scope, name, raw, options) => {
    const namespace =
      scope === "project"
        ? projectRoot
        : scope === "user"
          ? userRoot
          : path.join(customRoot, "skills");
    const dir = path.join(namespace, name);
    if (!directories.has(namespace)) addDirectory(namespace);
    if (!directories.get(namespace).entries.some((entry) => entry.name === name))
      directories.get(namespace).entries.push({ name, kind: "directory" });
    addDirectory(dir);
    return addFile(path.join(dir, "SKILL.md"), raw, options);
  };
  for (const target of [
    path.parse(dataRoot).root,
    dataRoot,
    workspaceRoot,
    path.join(workspaceRoot, ".codant"),
    customRoot,
    outsideRoot,
    userRoot,
    projectRoot,
    path.join(customRoot, "skills"),
  ])
    addDirectory(target);

  const io = async (op, target, extra, action) => {
    assert.equal(state.closed, false);
    checkBounds();
    assert.ok(++state.operations <= 20000, "finite operation count");
    const event = { op, path: normalize(target), ...extra };
    state.events.push(event);
    state.active++;
    try {
      const error = errors.get(`${op}:${event.path}`);
      if (error) throw fsError(error);
      if (hook) await hook(event);
      return action(event);
    } finally {
      state.active--;
      state.settled++;
    }
  };
  const newHandle = (kind, target, node) => {
    assert.ok(handles.size < 4, "at most four independent API readers");
    const entry = {
      id: ++nextHandle,
      kind,
      target,
      node,
      position: 0,
      closed: false,
    };
    handles.set(entry.id, entry);
    state.maxHandles = Math.max(state.maxHandles, handles.size);
    return entry;
  };
  const closeHandle = (entry) =>
    io(`${entry.kind}.close`, entry.target, { id: entry.id }, () => {
      assert.equal(entry.closed, false);
      entry.closed = true;
      handles.delete(entry.id);
    });
  const fs = {
    realpath: (target) =>
      io("realpath", target, {}, () => {
        const resolved = locate(target);
        if (
          isMissing(normalize(target)) ||
          isMissing(resolved) ||
          (!directories.has(resolved) && !files.has(resolved))
        )
          throw fsError("ENOENT");
        return resolved;
      }),
    lstat: (target, options) =>
      io("lstat", target, {}, () => {
        if (options !== undefined) assert.equal(options.bigint, true);
        const logical = normalize(target);
        const physical = path.join(locate(path.dirname(logical)), path.basename(logical));
        if (isMissing(logical) || isMissing(physical)) throw fsError("ENOENT");
        const node = aliasNodes.get(physical) ?? files.get(physical) ?? directories.get(physical);
        if (!node) throw fsError("ENOENT");
        const info = metadata(node);
        if (options?.bigint) return info;
        const { mtimeNs, ctimeNs, ...rest } = info;
        return {
          ...rest,
          dev: Number(info.dev),
          ino: Number(info.ino),
          size: Number(info.size),
          mtimeMs: Number(mtimeNs) / 1e6,
          ctimeMs: Number(ctimeNs) / 1e6,
        };
      }),
    stat: (target, options) =>
      io("stat", target, {}, () => {
        assert.equal(options?.bigint, true);
        if (isMissing(normalize(target)) || isMissing(locate(target))) throw fsError("ENOENT");
        const node = files.get(locate(target)) ?? directories.get(locate(target));
        if (!node) throw fsError("ENOENT");
        return metadata(node);
      }),
    opendir: (target, options) =>
      io("opendir", target, {}, () => {
        assert.equal(options?.bufferSize, 32);
        const node = directories.get(locate(target));
        if (!node) throw fsError("ENOENT");
        const entry = newHandle("dir", normalize(target), node);
        return {
          read: () =>
            io("dir.read", entry.target, { id: entry.id }, () => {
              assert.equal(entry.closed, false);
              const value = node.entries[entry.position++];
              if (!value) return null;
              return {
                name: value.name,
                isDirectory: () => value.kind === "directory",
                isSymbolicLink: () => value.kind === "link",
                isFile: () => value.kind === "file",
              };
            }),
          close: () => closeHandle(entry),
        };
      }),
    open: (target, flags) =>
      io("open", target, {}, () => {
        assert.equal(flags, "r");
        const node = files.get(locate(target)) ?? directories.get(locate(target));
        if (!node) throw fsError("ENOENT");
        const entry = newHandle("file", normalize(target), node);
        return {
          stat: (options) =>
            io("file.stat", entry.target, { id: entry.id }, () => {
              assert.equal(entry.closed, false);
              assert.equal(options?.bigint, true);
              return metadata(node);
            }),
          read: (buffer, offset, length, position) =>
            io("file.read", entry.target, { id: entry.id, requested: length }, (event) => {
              assert.equal(entry.closed, false);
              assert.equal(position, null);
              assert.equal(offset, 0);
              assert.ok(Number.isSafeInteger(length) && length > 0 && length <= 8192);
              const count = Math.min(
                length,
                node.shortRead ?? length,
                Math.max(0, node.bytes.length - entry.position),
              );
              node.bytes.copy(buffer, offset, entry.position, entry.position + count);
              entry.position += count;
              state.bytes += count;
              assert.ok(state.bytes <= 16 * 1024 * 1024, "finite total replay bytes");
              event.bytes = count;
              return { bytesRead: count, buffer };
            }),
          close: () => closeHandle(entry),
          readFile: () => deny("unbounded file.readFile"),
        };
      }),
  };

  const compilerBytes = readFileSync(compiler);
  assert.equal(hash(compilerBytes), compilerPin);
  const ts = createRequire(import.meta.url)(compiler);
  assert.equal(ts.version, "5.9.3");
  const sources = new Map();
  const priorCompilerPorts = new Map();
  try {
    for (const key of ["writeFile", "deleteFile", "createDirectory"]) {
      priorCompilerPorts.set(key, ts.sys[key]);
      ts.sys[key] = () => deny(`compiler ${key}`);
    }
    for (const [name, relativePath] of Object.entries(sourcePaths)) {
      const url = new URL(relativePath, repository);
      const raw = readFileSync(url, "utf8");
      assert.equal(hash(raw), sourcePins[name], name);
      const output = ts.transpileModule(raw, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
        },
        reportDiagnostics: true,
      });
      assert.equal(
        output.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
        0,
      );
      sources.set(url.href, output.outputText);
    }
  } finally {
    for (const [key, value] of priorCompilerPorts) ts.sys[key] = value;
  }

  // Reuse S1's reviewed exact YAML/Zod distributions, not its old product pins or tests.
  const manifestBytes = readFileSync(yamlManifest);
  assert.equal(
    hash(manifestBytes),
    "1e910fbf1ea4c8ef88c826787a8ff8ab745bd232cfbec3d40c45bf7eb3aba8d1",
  );
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.version, "2.9.1");
  assert.equal(manifest.fileCount, 233);
  assert.equal(manifest.manifest.length, 233);
  const yamlCode = new Map();
  for (const row of manifest.manifest) {
    assert.ok(row.path.startsWith("package/") && !row.path.includes(".."));
    const url = new URL(row.path.slice(8), yamlRoot);
    assert.ok(url.href.startsWith(yamlRoot.href));
    const raw = readFileSync(url);
    assert.equal(raw.length, row.bytes);
    assert.equal(hash(raw), row.sha256, row.path);
    if (row.path.startsWith("package/dist/") && row.path.endsWith(".js"))
      yamlCode.set(url.href, raw.toString("utf8"));
  }
  const yamlModules = new Map();
  function requireYaml(identifier) {
    if (yamlModules.has(identifier)) return yamlModules.get(identifier).exports;
    const source = yamlCode.get(identifier);
    if (source === undefined) return deny("YAML require outside reviewed dist");
    const value = { exports: {} };
    yamlModules.set(identifier, value);
    const localRequire = (specifier) => {
      if (specifier === "process")
        return Object.freeze({
          env: Object.freeze({}),
          emitWarning: () => deny("YAML warning"),
        });
      if (specifier === "buffer") return Object.freeze({ Buffer });
      if (!specifier.startsWith(".")) return deny(`YAML native ${specifier}`);
      return requireYaml(new URL(specifier, identifier).href);
    };
    new Script(`(function(exports,require,module){\n${source}\n})`, {
      filename: identifier,
    }).runInContext(context, { timeout: 1000 })(value.exports, localRequire, value);
    return value.exports;
  }
  const yaml = requireYaml(new URL("dist/index.js", yamlRoot).href);
  const zodCode = new Map();
  function readZod(identifier) {
    if (zodCode.has(identifier)) return;
    assert.ok(
      identifier.startsWith(zodRoot.href) && identifier.endsWith(".js") && zodCode.size < 128,
    );
    const raw = readFileSync(new URL(identifier), "utf8");
    assert.ok(Buffer.byteLength(raw) < 512 * 1024);
    zodCode.set(identifier, raw);
    for (const match of raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm)) {
      assert.ok(match[1].startsWith("."));
      readZod(new URL(match[1], identifier).href);
    }
  }
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
  readZod(new URL("index.js", zodRoot).href);
  assert.equal(zodCode.size, 95);
  assert.equal(
    hash(
      [...zodCode]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([url, raw]) => url.slice(zodRoot.href.length) + "\0" + hash(raw) + "\n")
        .join(""),
    ),
    "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
  );
  const ports = new Map([
    ["node:fs/promises", fs],
    ["node:path", { ...path }],
    ["node:crypto", { createHash }],
    ["node:string_decoder", { StringDecoder }],
    ["node:os", { homedir: () => deny("homedir fallback") }],
    ["yaml", yaml],
  ]);
  const modules = new Map();
  let skillsPort;
  const unitFor = (identifier) => {
    if (modules.has(identifier)) return modules.get(identifier);
    let unit;
    if (ports.has(identifier)) {
      const values = ports.get(identifier);
      unit = new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier },
      );
    } else {
      const source = sources.get(identifier) ?? zodCode.get(identifier);
      if (source === undefined) return deny(`module ${identifier}`);
      if (sources.has(identifier)) state.loaded.add(identifier);
      unit = new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: async (specifier) => {
          if (
            identifier !== new URL(sourcePaths.scoutSkills, repository).href ||
            specifier !== "@codant/core/skills" ||
            !skillsPort
          )
            return deny(`dynamic import ${specifier}`);
          return skillsPort;
        },
      });
    }
    modules.set(identifier, unit);
    return unit;
  };
  const link = (specifier, parent) => {
    if (ports.has(specifier)) return unitFor(specifier);
    if (specifier === "zod" && sources.has(parent.identifier))
      return unitFor(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      let target = new URL(specifier, parent.identifier).href;
      if (sources.has(parent.identifier)) target = target.replace(/\.js$/, ".ts");
      return unitFor(target);
    }
    return deny(`import ${specifier}`);
  };
  const namespaces = {};
  for (const [name, relativePath] of Object.entries(sourcePaths)) {
    if (name === "scoutSkills") {
      ports.set("@codant/core/skills", {
        discoverSkills: namespaces.discovery.discoverSkills,
      });
      ports.set("@codant/core/ant", {
        ToolReadOwner: namespaces.toolRead.ToolReadOwner,
        ToolReadFailure: namespaces.toolRead.ToolReadFailure,
      });
      skillsPort = unitFor("@codant/core/skills");
      await skillsPort.link(link);
      await skillsPort.evaluate();
    }
    const unit = unitFor(new URL(relativePath, repository).href);
    if (unit.status === "unlinked") await unit.link(link);
    if (unit.status === "linked") await unit.evaluate({ timeout: 1000 });
    namespaces[name] = unit.namespace;
  }
  const readContext = (assertCurrent = () => {}) => {
    const owner = new namespaces.toolRead.ToolReadOwner();
    owners.add(owner);
    return { owner, scope: {}, assertCurrent };
  };
  return {
    ...namespaces,
    state,
    files,
    directories,
    handles,
    addDirectory,
    addFile,
    addSkill,
    readContext,
    fsError,
    hash,
    plain: (value) =>
      JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v))),
    fail: (op, target, code) => {
      const key = `${op}:${normalize(target)}`;
      if (code === undefined) errors.delete(key);
      else errors.set(key, code);
    },
    alias: (from, to) => {
      from = normalize(from);
      if (to === undefined) {
        aliases.delete(from);
        aliasNodes.delete(from);
      } else {
        aliases.set(from, normalize(to));
        aliasNodes.set(from, {
          kind: "link",
          ino: nextInode++,
          mtimeNs: 1n,
          ctimeNs: 1n,
        });
      }
      checkBounds();
    },
    missing: (target, value = true) => {
      if (value) missing.add(normalize(target));
      else missing.delete(normalize(target));
      checkBounds();
    },
    onIO: (callback) => {
      hook = callback;
    },
    gate() {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      const value = {
        promise,
        release: () => {
          gates.delete(value);
          release();
        },
      };
      gates.add(value);
      return value;
    },
    own(promise) {
      tasks.add(promise);
      void promise.then(
        () => tasks.delete(promise),
        () => tasks.delete(promise),
      );
      return promise;
    },
    async close() {
      hook = undefined;
      for (const gate of [...gates]) gate.release();
      for (const key of [...errors.keys()])
        if (key.startsWith("file.close:") || key.startsWith("dir.close:")) errors.delete(key);
      await Promise.allSettled([...tasks]);
      const failures = (await Promise.all([...owners].map((owner) => owner.drain()))).flat();
      assert.deepEqual(failures, []);
      assert.equal(handles.size, 0, "original handles closed");
      assert.equal(state.active, 0);
      assert.equal(state.operations, state.settled);
      assert.equal(state.denied, 0);
      assert.equal(state.loaded.size, Object.keys(sourcePaths).length);
      state.closed = true;
    },
  };
}
