import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readFile,
  realpath,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const retainedGraphs = new Set();

test("retired expiry preserves old sessions, archives and attachments", async (t) => {
  assert.equal(retainedGraphs.size, 0, "an earlier original resource graph is unconfirmed");
  // This is the exact module imported below. A failing guard stops this single test
  // before any import, fixture or legacy helper call; stale dist is never loaded.
  const historyUrl = new URL("../../packages/core/src/ant/session-history.ts", import.meta.url);
  const historySource = await readFile(historyUrl, "utf8");
  const factorySource = await readFile(
    new URL("../../packages/api/src/default-swarm.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(historySource, /\b(?:unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync)\b/);
  assert.doesNotMatch(factorySource, /\.sweepExpired\s*\(/);
  // Fixed current runtime closure, not the much larger erased type-import graph.
  const core = new URL("../../packages/core/src/", import.meta.url);
  const require = createRequire(new URL("../package.json", core));
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  assert.equal(
    digest(readFileSync(require.resolve("typescript"))),
    "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
  );
  assert.equal(
    digest(readFileSync(require.resolve("zod"))),
    "d93a8730d52c0fedab13619c8bc971cc99934c13d8dce7c97ee4d03a98d4096e",
  );
  assert.equal(
    digest(factorySource),
    "414b3af63593261e61feb3e98090179e4f3834ad87da8fbcfedb1bef8962e1dd",
  );
  const ts = require("typescript"),
    { z } = require("zod");
  assert.equal(ts.version, "5.9.3");
  assert.equal(require("zod/package.json").version, "4.6.5");
  const sources = [
    ["ant/session-history", "3e5ed0de00b661f7f27cf466c92642d9101fc05ef23ea533ee1fc0207809168e"],
    ["model/types", "e64076ee26966fe7b3d76ae52b04e441c4d20130370844412f4356fa2a3cfc6d"],
    ["ant/history-catalog", "c40bda45920334b513e7d1b1ef3fac85fda781d97803202efcb40b0715180b84"],
    ["ant/history-source", "76e8b9b4a5d0e7b652e0f338a61bbf107e4a747570bd3a02878a6ce95f249060"],
    [
      "context/history-segment-schema",
      "f0efc727641c8ec4a5b6d1cde16ceec1e2833c21ca99db27708ba7bb07a31cd3",
    ],
  ];
  const jobs = [],
    handles = [],
    denied = [],
    expected = new Map();
  const env = {};
  const graph = { jobs, handles, denied, expected, env, sources, root: undefined };
  function own(original, label) {
    const job = { original, label, status: "pending", value: undefined, reason: undefined };
    jobs.push(job);
    job.observer = original.then(
      (value) => {
        job.status = "fulfilled";
        job.value = value;
      },
      (reason) => {
        job.status = "rejected";
        job.reason = reason;
      },
    );
    return original;
  }
  function deny(label) {
    const cause = new Error("Outside retention fixture: " + label);
    denied.push(cause);
    throw cause;
  }
  function checked(path) {
    if (typeof path !== "string" || graph.root === undefined) return deny("unowned path");
    const distance = relative(graph.root, resolve(path));
    if (isAbsolute(distance) || distance === ".." || distance.startsWith(".." + sep))
      return deny("path outside root");
    return path;
  }
  function observeHandle(handle, kind, path) {
    const resource = { handle, kind, path, closes: 0, firstClose: undefined };
    handles.push(resource);
    for (const name of kind === "file" ? ["read", "stat", "close"] : ["read", "close"]) {
      const actual = handle[name].bind(handle);
      handle[name] = (...args) => {
        const original = own(actual(...args), kind + "." + name);
        if (name === "close") {
          resource.closes += 1;
          resource.firstClose ??= original;
        }
        return original;
      };
    }
  }
  const reads = {
    open(path, mode) {
      checked(path);
      if (mode !== "r") return deny("product write mode");
      const original = own(open(path, mode), "open");
      own(
        original.then((handle) => observeHandle(handle, "file", path)),
        "register file",
      );
      return original;
    },
    opendir(path) {
      checked(path);
      const original = own(opendir(path), "opendir");
      own(
        original.then((handle) => observeHandle(handle, "directory", path)),
        "register directory",
      );
      return original;
    },
    lstat(path, ...args) {
      const original = own(lstat(checked(path), ...args), "lstat");
      jobs[jobs.length - 1].path = path;
      return original;
    },
    realpath(path) {
      return own(realpath(checked(path)), "realpath");
    },
  };
  const context = createContext({
    Buffer,
    TextDecoder,
    TextEncoder,
    process: { env },
  });
  const modules = new Map();
  for (const [name, pin] of sources) {
    const url = new URL(name + ".ts", core);
    const bytes = readFileSync(url);
    assert.equal(digest(bytes), pin, name + " source pin");
    const emitted = ts.transpileModule(bytes.toString("utf8"), {
      fileName: fileURLToPath(url),
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      reportDiagnostics: true,
    });
    assert.equal(
      emitted.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error).length ??
        0,
      0,
      name + " RAM emit diagnostics",
    );
    modules.set(
      url.href,
      new SourceTextModule(emitted.outputText, {
        context,
        identifier: url.href,
        importModuleDynamically() {
          return deny("dynamic import");
        },
      }),
    );
  }
  const ports = {
    zod: { z },
    "node:crypto": { createHash },
    "node:path": { basename, dirname, join, resolve },
    "node:os": {
      homedir() {
        return deny("user homedir fallback");
      },
    },
    "node:fs/promises": reads,
  };
  for (const [name, values] of Object.entries(ports)) {
    modules.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  }
  graph.modules = modules;
  const entry = modules.get(historyUrl.href);
  const previous = new Map(
    ["CODANT_DATA_DIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]),
  );
  graph.previous = previous;
  try {
    await own(
      entry.link((specifier, parent) => {
        const key =
          specifier.startsWith(".") && specifier.endsWith(".js")
            ? new URL(specifier.slice(0, -3) + ".ts", parent.identifier).href
            : specifier;
        return modules.get(key) ?? deny("module " + specifier);
      }),
      "link fixed closure",
    );
    await own(entry.evaluate(), "evaluate fixed closure");
    const { listSavedSessions, sweepExpiredSessions } = entry.namespace;

    const createdRoot = await own(
      mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-ddd11-retention-")),
      "fixture root",
    );
    graph.root = createdRoot;
    const root = await own(realpath(createdRoot), "canonical fixture root");
    graph.root = root;
    env.CODANT_DATA_DIR = root;
    process.env.CODANT_DATA_DIR = root;
    process.env.TEMP = root;
    process.env.TMP = root;
    const sessions = join(root, "sessions");
    await own(mkdir(sessions, { recursive: true }), "fixture sessions");
    const before = new Map();
    const mtimes = new Map();
    graph.before = before;
    graph.mtimes = mtimes;
    for (const age of [40, 400]) {
      const body = Buffer.from(
        `${JSON.stringify({ ts: 1, role: "user", content: `历史对话 ${age}` })}\n`,
      );
      for (const name of [`chat-${age}.jsonl`, `chat-${age}.arc-1.jsonl`]) {
        const path = join(sessions, name);
        await own(writeFile(path, body, { flag: "wx" }), "fixture JSONL");
        const mtime = new Date(Date.now() - age * 86400_000);
        await own(utimes(path, mtime, mtime), "fixture JSONL mtime");
        assert.ok(
          (await own(stat(path), "JSONL age")).mtimeMs < Date.now() - (age - 1) * 86400_000,
        );
        mtimes.set(path, (await own(stat(path, { bigint: true }), "JSONL exact mtime")).mtimeNs);
        before.set(path, body);
      }
      const attachments = join(root, "attachments", `chat-${age}`);
      await own(mkdir(attachments, { recursive: true }), "fixture attachment directory");
      const attachment = join(attachments, "history.bin");
      const bytes = Buffer.from([0, 255, age % 256, 10]);
      await own(writeFile(attachment, bytes, { flag: "wx" }), "fixture attachment");
      const mtime = new Date(Date.now() - age * 86400_000);
      await own(utimes(attachment, mtime, mtime), "fixture attachment mtime");
      mtimes.set(
        attachment,
        (await own(stat(attachment, { bigint: true }), "attachment exact mtime")).mtimeNs,
      );
      before.set(attachment, bytes);
    }

    const retired = /历史会话长期保留，按期限自动删除已停用，未删除任何文件/;
    const refusals = [];
    const first = own(sweepExpiredSessions(), "retired default");
    refusals.push(first);
    await own(assert.rejects(first, retired), "assert retired default");
    const zero = own(sweepExpiredSessions(0), "retired zero");
    refusals.push(zero);
    await own(assert.rejects(zero, retired), "assert retired zero");
    const thirty = own(sweepExpiredSessions(30), "retired thirty");
    refusals.push(thirty);
    await own(assert.rejects(thirty, retired), "assert retired thirty");
    for (const [path, bytes] of before) {
      assert.deepEqual(await own(readFile(path), "original byte comparison"), bytes);
      assert.equal(
        (await own(stat(path, { bigint: true }), "mtime after refusals")).mtimeNs,
        mtimes.get(path),
      );
    }
    const rows = await own(listSavedSessions(), "actual catalogue");
    assert.deepEqual(new Set(rows.map((row) => row.id)), new Set(["chat-40", "chat-400"]));
    assert.ok(rows.every((row) => !row.id.includes(".arc-")));
    assert.ok(rows.every((row) => row.firstUserMessage?.startsWith("历史对话")));
    for (const [path, bytes] of before) {
      assert.deepEqual(await own(readFile(path), "bytes after catalogue"), bytes);
      assert.equal(
        (await own(stat(path, { bigint: true }), "mtime after catalogue")).mtimeNs,
        mtimes.get(path),
      );
    }
    // Acknowledge only the three original refusals and the consumed plain-file probe.
    for (const original of refusals) {
      const job = jobs.find((item) => item.original === original);
      assert.equal(job.status, "rejected");
      assert.match(job.reason.message, retired);
      expected.set(original, job.reason);
    }
    for (const job of jobs) {
      if (job.status === "rejected" && job.label === "lstat") {
        assert.equal(job.path, join(sessions, ".segments"));
        assert.equal(job.reason?.code, "ENOENT");
        expected.set(job.original, job.reason);
      }
    }
    const settlements = await own(
      Promise.allSettled(jobs.map((job) => job.observer)),
      "observer confirmations",
    );
    assert.ok(settlements.every((item) => item.status === "fulfilled"));
    for (const job of jobs) {
      assert.notEqual(job.status, "pending", job.label);
      if (job.status === "rejected") {
        assert.equal(expected.has(job.original), true, job.label);
        assert.equal(expected.get(job.original), job.reason);
      }
    }
    assert.deepEqual(denied, []);
    assert.equal(handles.filter((item) => item.kind === "directory").length, 1);
    assert.ok(handles.some((item) => item.kind === "file"));
    for (const resource of handles) {
      assert.equal(resource.closes, 1, resource.path);
      assert.notEqual(resource.firstClose, undefined);
      assert.equal(jobs.find((job) => job.original === resource.firstClose).status, "fulfilled");
      if (resource.kind === "file") assert.equal(resource.handle.fd, -1);
    }
    for (const [name, value] of previous) {
      if (value === undefined) assert.equal(Reflect.deleteProperty(process.env, name), true);
      else process.env[name] = value;
    }
    delete env.CODANT_DATA_DIR;
    t.diagnostic(`Preserved fixture: ${root}`);
  } catch (cause) {
    graph.cause = cause;
    retainedGraphs.add(graph);
    t.diagnostic(`Retained original retention graph and fixture: ${graph.root ?? "not created"}`);
    throw cause;
  }
});
