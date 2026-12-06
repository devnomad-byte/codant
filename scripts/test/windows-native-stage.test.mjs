// Actual packaging script with RAM-only filesystem, compiler and native artifact ports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const source = readFileSync(new URL("../build-windows-native.mjs", import.meta.url), "utf8");
const aggregateSource = readFileSync(new URL("../build-native.mjs", import.meta.url), "utf8");
const preflightSource = readFileSync(
  new URL("../check-windows-native-output.mjs", import.meta.url),
  "utf8",
);
const p = path.win32;
const root = "D:\\codant-native-fixture";
const sourceUrl = "file:///D:/codant-native-fixture/scripts/build-windows-native.mjs";
const aggregateUrl = "file:///D:/codant-native-fixture/scripts/build-native.mjs";
const crate = p.join(root, "packages/core/native/windows-sandbox");
const buildRoot = p.join(root, "dist");
const build = p.join(buildRoot, "codant-windows-native-ram");
const stage = p.join(build, "sidecar");
const native = p.join(root, "packages/core/dist/native");
const destination = p.join(native, "windows-x64");
const marker = p.join(destination, "original.marker");
const target = "x86_64-pc-windows-msvc";
const sourceFile = "Cargo.toml";
const binaries = [
  "codant-windows-sandbox.exe",
  "codant-windows-sandbox-setup.exe",
  "codant-command-runner.exe",
];
const metadata = ["LICENSE", "NOTICE", "source-provenance.json"];
const filesInStage = [...binaries, "manifest.json", ...metadata];
const reviewedSource = Buffer.from("synthetic pinned source");
const errno = (code) => Object.assign(new Error(code), { code });

async function fixture(occupancy, aggregate = false) {
  const dirs = new Set(["D:\\", root, native]);
  const files = new Map([[p.join(crate, sourceFile), reviewedSource]]);
  for (const name of metadata) files.set(p.join(crate, name), Buffer.from(name));
  const events = [];
  const occupy = () => {
    dirs.add(destination);
    files.set(marker, Buffer.from("existing output"));
  };
  if (occupancy === "before-build") occupy();

  const fs = {
    async lstat(name) {
      events.push(["lstat", name]);
      const data = files.get(name);
      if (data === undefined && !dirs.has(name)) throw errno("ENOENT");
      return {
        isFile: () => data !== undefined,
        isSymbolicLink: () => false,
        nlink: 1,
        size: data?.length ?? 0,
      };
    },
    async mkdir(name, options = {}) {
      assert.ok([buildRoot, stage, native, destination].includes(name), name);
      events.push(["mkdir", name, options.recursive === true]);
      if (name === destination && occupancy === "during-build") occupy();
      if (dirs.has(name) && !options.recursive) throw errno("EEXIST");
      dirs.add(name);
    },
    async mkdtemp(prefix) {
      assert.equal(prefix, p.join(buildRoot, "codant-windows-native-"));
      events.push(["mkdtemp", prefix]);
      dirs.add(build);
      return build;
    },
    async readFile(name) {
      events.push(["read", name]);
      const data = files.get(name);
      assert.ok(data !== undefined, name);
      return data;
    },
    async realpath(name) {
      assert.equal(name, root);
      return root;
    },
    async writeFile(name, data, options) {
      assert.ok([stage, destination].includes(p.dirname(name)), name);
      assert.ok(filesInStage.includes(p.basename(name)), name);
      assert.equal(options.flag, "wx");
      events.push(["write", name]);
      if (files.has(name)) throw errno("EEXIST");
      files.set(name, Buffer.from(data));
    },
  };

  const ports = {
    "node:fs/promises": fs,
    "node:path": { dirname: p.dirname, join: p.join },
    "node:url": {
      fileURLToPath(url) {
        assert.equal(url.href, "file:///D:/codant-native-fixture/");
        return root;
      },
    },
    "node:crypto": { createHash },
    "node:child_process": {
      spawnSync(command, args, options) {
        assert.equal(command, "cargo");
        assert.ok(args.includes("--locked"));
        assert.equal(options.shell, false);
        events.push(["cargo"]);
        for (const name of binaries)
          files.set(p.join(build, "cargo-target", target, "release", name), Buffer.alloc(64));
        return { status: 0 };
      },
    },
    "../packages/core/dist/sandbox/windows-native-artifact.js": {
      WINDOWS_NATIVE_BINARIES: binaries,
      WINDOWS_NATIVE_TARGETS: { x64: target },
      WINDOWS_NATIVE_VERSION: "1.0.0",
      inspectWindowsNativeArtifact(name, workspace, arch) {
        assert.ok([stage, destination].includes(name), name);
        assert.equal(workspace, undefined);
        assert.equal(arch, "x64");
        assert.ok(filesInStage.every((file) => files.has(p.join(name, file))));
        events.push(["inspect", name]);
        return { close: () => events.push(["close", name]) };
      },
    },
    "../packages/core/dist/sandbox/windows-native-source.js": {
      PINNED_WINDOWS_NATIVE_SOURCES: [
        { name: sourceFile, sha256: createHash("sha256").update(reviewedSource).digest("hex") },
      ],
      WINDOWS_NATIVE_SOURCE_SHA256: "synthetic reviewed manifest digest",
    },
    "../packages/core/dist/runtime-privacy-win32.js": {
      assertWindowsInstallationIntegrity(name) {
        assert.ok([build, buildRoot, root, "D:\\"].includes(name), name);
      },
    },
  };
  const context = createContext({
    URL,
    Error,
    process: {
      argv: ["node", "build-windows-native.mjs"],
      platform: "win32",
      arch: "x64",
      env: {},
      stdout: { write: (text) => events.push(["stdout", text]) },
    },
  });
  const preflight = new SourceTextModule(preflightSource, {
    context,
    identifier: "file:///D:/codant-native-fixture/scripts/check-windows-native-output.mjs",
    initializeImportMeta: (meta, module) => {
      meta.url = module.identifier;
    },
  });
  const script = new SourceTextModule(aggregate ? aggregateSource : source, {
    context,
    identifier: aggregate ? aggregateUrl : sourceUrl,
    initializeImportMeta: (meta) => {
      meta.url = sourceUrl;
    },
    importModuleDynamically(name) {
      events.push(["import", name]);
      throw new Error("Unexpected native build import: " + name);
    },
  });
  await script.link((name) => {
    if (name === "./check-windows-native-output.mjs") return preflight;
    assert.ok(Object.hasOwn(ports, name), "Unexpected packaging import: " + name);
    const entries = Object.entries(ports[name]);
    return new SyntheticModule(
      entries.map(([key]) => key),
      function () {
        for (const [key, value] of entries) this.setExport(key, value);
      },
      { context },
    );
  });
  return { script, files, events };
}

function occupiedError(error) {
  assert.match(error.message, /already exists|occupied/iu);
  assert.match(error.message, /fresh/iu);
  assert.ok(error.message.includes(destination));
  return true;
}

test("rejects occupied Windows sidecar output before reading sources or starting Cargo", async () => {
  const { script, files, events } = await fixture("before-build");
  await assert.rejects(script.evaluate(), occupiedError);
  assert.deepEqual(events, [["lstat", destination]]);
  assert.equal(files.get(marker)?.toString(), "existing output");
});

test("rejects occupied Windows output before the aggregate imports any build", async () => {
  const { script, files, events } = await fixture("before-build", true);
  await assert.rejects(script.evaluate(), occupiedError);
  assert.deepEqual(events, [["lstat", destination]]);
  assert.equal(files.get(marker)?.toString(), "existing output");
});

test("rejects a Windows sidecar destination claimed after staging without writing into it", async () => {
  const { script, files, events } = await fixture("during-build");
  await assert.rejects(script.evaluate(), occupiedError);
  assert.ok(events.some(([type, name]) => type === "close" && name === stage));
  assert.deepEqual(events.at(-1), ["mkdir", destination, false]);
  assert.deepEqual(
    [...files.keys()].filter((name) => p.dirname(name) === destination),
    [marker],
  );
  assert.equal(files.get(marker)?.toString(), "existing output");
});
