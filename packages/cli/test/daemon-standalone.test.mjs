/** Real ensureDaemon; filesystem, endpoint and spawn effects stay in memory. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import ts from "typescript";

const sourceUrl = new URL("../src/daemon-spawn.ts", import.meta.url);
const code = ts.transpileModule(readFileSync(sourceUrl, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;

async function load(standalone) {
  const observed = { spawns: [], directories: [], probes: 0, diagnostics: [] };
  const execPath = standalone ? "C:\\installed\\codant.exe" : "C:\\installed\\node.exe";
  const env = { CODANT_DATA_DIR: "original-data" };
  const context = createContext({
    ...(standalone ? { __CODANT_STANDALONE__: true } : {}),
    process: { execPath, env, stderr: { write: (text) => observed.diagnostics.push(text) } },
    URL,
    setTimeout,
    clearTimeout,
  });
  const ports = {
    "node:child_process": {
      spawn(executable, args, options) {
        observed.spawns.push({ executable, args: Array.from(args), options });
        const child = new EventEmitter();
        child.unref = () => undefined;
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
    },
    "node:fs": { mkdirSync: (path, options) => observed.directories.push({ path, options }) },
    "node:fs/promises": { readFile: () => assert.fail("No stop/lock read expected") },
    "node:net": {
      connect() {
        const socket = new EventEmitter();
        socket.destroy = () => undefined;
        const first = observed.probes++ === 0;
        queueMicrotask(() =>
          first
            ? socket.emit("error", Object.assign(new Error("absent"), { code: "ENOENT" }))
            : socket.emit("connect"),
        );
        return socket;
      },
    },
    "node:url": { fileURLToPath },
    "@codant/api/client": {
      daemonPaths: () => ({ directory: "ram-run", endpoint: "ram-endpoint" }),
      requestDaemonShutdown: () => assert.fail("No shutdown expected"),
    },
  };
  const module = new SourceTextModule(code, {
    context,
    initializeImportMeta(meta) {
      meta.url = sourceUrl.href;
    },
  });
  await module.link((specifier) => {
    assert.ok(Object.hasOwn(ports, specifier), `Unexpected IO import: ${specifier}`);
    const values = ports[specifier];
    return new SyntheticModule(
      Object.keys(values),
      function () {
        for (const [name, value] of Object.entries(values)) this.setExport(name, value);
      },
      { context },
    );
  });
  await module.evaluate();
  return { observed, execPath, ensure: module.namespace.ensureDaemon };
}

test("standalone auto-start invokes its own CLI with serve only", async () => {
  const { observed, execPath, ensure } = await load(true);
  assert.equal(await ensure({ pollMs: 1, dataDirectory: "dedicated-data" }), "spawned");
  assert.equal(observed.spawns.length, 1);
  const child = observed.spawns[0];
  assert.equal(child.executable, execPath);
  assert.deepEqual(child.args, ["serve"]);
  assert.equal(child.options.detached, true);
  assert.equal(child.options.stdio, "ignore");
  assert.equal(child.options.windowsHide, true);
  assert.equal(child.options.env.CODANT_DATA_DIR, "dedicated-data");
});

test("Node auto-start retains its original script entry", async () => {
  const { observed, execPath, ensure } = await load(false);
  assert.equal(await ensure({ pollMs: 1 }), "spawned");
  assert.equal(observed.spawns[0].executable, execPath);
  assert.deepEqual(observed.spawns[0].args, [
    fileURLToPath(new URL("./index.js", sourceUrl)),
    "serve",
  ]);
  assert.equal(observed.spawns[0].options.env, undefined);
});

test("Node auto-start keeps an explicit entry without a shell", async () => {
  const { observed, ensure } = await load(false);
  const entryPath = "C:\\fixture with spaces\\entry.js";
  assert.equal(await ensure({ entryPath, pollMs: 1 }), "spawned");
  assert.deepEqual(observed.spawns[0].args, [entryPath, "serve"]);
  assert.equal(observed.spawns[0].options.shell, undefined);
});

test("standalone rejects a custom script before endpoint or filesystem effects", async () => {
  const { observed, ensure } = await load(true);
  assert.equal(await ensure({ entryPath: "unusable-entry.js" }), "failed");
  assert.equal(observed.probes, 0);
  assert.equal(observed.spawns.length, 0);
  assert.equal(observed.directories.length, 0);
});
