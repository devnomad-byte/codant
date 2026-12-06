// DDD14 S10: actual codec/workspace/Pipeline; all product IO is an exact Map stand-in.
// Store writes, real models, qualified rollback, databases and native cleanup are outside this fixture.
import { fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

const digest = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const ioError = (code) => Object.assign(new Error(`virtual ${code}`), { code });

test("DDD14 memory audit preserves integrity and reports only actual batch receipts", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    ["memory/audit-record", "memory/workspace", "memory/pipeline", "model/types"].map(
      (name) => new URL(name + ".ts", core).href,
    ),
  );
  const zod = fixtureDependencyRoot("zod").href;
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zod), "utf8")).version, "4.6.5");
  const root = resolve("codant-memory-audit-virtual"),
    workspace = join(root, "project");
  const logPath = join(root, "memory_changes.log"),
    scope = "proj-fixture";
  const key = Symbol.for("codant.ddd14.memory-audit-integrity"),
    previous = globalThis[key];
  const state = {
    files: new Map(),
    loaded: new Set(),
    handles: new Set(),
    denied: 0,
    appends: 0,
    closes: 0,
    reads: 0,
    reports: [],
  };
  const deny = () => {
    state.denied++;
    throw new Error("Outside memory audit fixture");
  };
  const checkLog = (path) => assert.equal(path, logPath);
  state.mkdir = async (path, options) => {
    assert.equal(path, root);
    assert.deepEqual(options, { recursive: true });
  };
  state.open = async (path, flags) => {
    checkLog(path);
    assert.equal(flags, "a+");
    if (state.openFault) throw state.openFault;
    if (!state.files.has(path)) state.files.set(path, Buffer.alloc(0));
    const handle = {
      async stat() {
        return { size: state.files.get(path).length };
      },
      async read(buffer, offset, length, position) {
        assert.equal(offset, 0);
        assert.equal(length, 1);
        assert.equal(position, state.files.get(path).length - 1);
        if (state.tailFault) return { buffer, bytesRead: 0 };
        buffer[0] = state.files.get(path)[position];
        return { buffer, bytesRead: 1 };
      },
      async appendFile(text, encoding) {
        assert.equal(encoding, "utf8");
        state.appends++;
        const bytes = Buffer.from(text, encoding);
        state.files.set(
          path,
          Buffer.concat([state.files.get(path), state.appendFault ? bytes.subarray(0, 9) : bytes]),
        );
        if (state.appendFault) throw state.appendFault;
        state.afterAppend?.();
      },
      async close() {
        assert.ok(state.handles.delete(handle));
        state.closes++;
        if (state.closeFault) throw state.closeFault;
      },
    };
    state.handles.add(handle);
    return handle;
  };
  state.readFile = async (path, encoding) => {
    checkLog(path);
    assert.equal(encoding, "utf8");
    state.reads++;
    if (state.readFault) throw state.readFault;
    if (!state.files.has(path)) throw ioError("ENOENT");
    return state.files.get(path).toString(encoding);
  };
  state.writeFile = async (path, text, options) => {
    assert.equal(dirname(path), root);
    assert.match(
      basename(path),
      /^diff-[a-z0-9]+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md$/u,
    );
    assert.deepEqual(options, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (state.collide) {
      state.collide = false;
      state.collisionPath = path;
      state.files.set(path, Buffer.from("existing immutable report"));
    }
    if (state.files.has(path)) throw ioError("EEXIST");
    state.files.set(path, Buffer.from(text, "utf8"));
    state.reports.push(path);
  };
  state.projectScope = (path) => {
    assert.equal(path, workspace);
    return scope;
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.memory-audit-integrity")];
    const deny=()=>{s.denied++;throw new Error("Outside memory audit fixture");};`;
  const replacements = new Map([
    [
      "node:fs/promises",
      `${shared}
      export const mkdir=(...args)=>s.mkdir(...args),open=(...args)=>s.open(...args),
        readFile=(...args)=>s.readFile(...args),writeFile=(...args)=>s.writeFile(...args);
      export const readdir=deny,rm=deny,unlink=deny,rename=deny,copyFile=deny;`,
    ],
    [
      "./store.js",
      `${shared}
      export const MEMORY_TYPES=["user","feedback","project","reference","skill","antibody"];
      export const projectScope=(...args)=>s.projectScope(...args),memoryCardId=deny,redactSecrets=deny;`,
    ],
    [
      "./session-source.js",
      `${shared}
      export class MemorySourceChangedError extends Error {}
      export const memorySessionWorkspace=deny,readMemorySession=deny;`,
    ],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
  ]);
  const virtual = new Map(
    [...replacements].map(([name, source], i) => [
      name,
      { source, url: `codant:memory-audit-integrity:${i}` },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(zod)) {
        const url = new URL(specifier, context.parentURL).href;
        if (specifier.startsWith(".") && url.startsWith(zod)) return { url, shortCircuit: true };
        throw new Error("Unaudited Zod dependency: " + specifier);
      }
      if (allowed.has(context.parentURL)) {
        if (virtual.has(specifier)) return { url: virtual.get(specifier).url, shortCircuit: true };
        if (specifier === "zod") return { url: new URL("index.js", zod).href, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        if (!["node:path", "node:crypto"].includes(specifier))
          throw new Error("Unaudited memory audit dependency: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited memory audit source: " + url);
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
  const owned = [],
    shutdown = new AbortController(),
    originalNow = Date.now;
  const now = 1_700_000_000_000;
  globalThis[key] = state;
  Date.now = () => now;
  const own = (promise) => {
    owned.push(
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return promise;
  };
  const seed = (records, ending = "\n") =>
    state.files.set(
      logPath,
      Buffer.from(records.map((record) => JSON.stringify(record)).join("\r\n") + ending),
    );
  const raw = () => state.files.get(logPath).toString("utf8");
  const base = {
    ts: now,
    op: "UPDATE",
    id: "card-current",
    title: "旧标题",
    scope,
    type: "project",
  };
  try {
    const codec = await import(new URL("memory/audit-record.ts", core));
    const audit = await import(new URL("memory/workspace.ts", core));
    const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
    const { ConfigError } = await import(new URL("model/types.ts", core));
    const complete = codec.encodeChange({
      ...base,
      op: "DELETE",
      before_content: "完整删除前正文",
    });
    const long = "a".repeat(codec.SNAPSHOT_MAX_CHARS - 1) + "🙂尾";
    let clipped;

    await t.test(
      "actual codec and workspace preserve raw prefix, explicit integrity and immutable reports",
      async () => {
        const legacy = {
          ...base,
          ts: now - 1,
          id: "legacy",
          before_content: "旧快照",
          old_extra: 7,
        };
        seed([legacy], "");
        const prefix = raw();
        clipped = await own(
          audit.logChange(root, { ...base, before_content: long, after_content: "新正文中文🙂" }),
        );
        assert.equal(clipped.version, 1);
        assert.equal(clipped.before_content, "a".repeat(codec.SNAPSHOT_MAX_CHARS - 1));
        assert.deepEqual(clipped.before_snapshot, {
          hashAlgorithm: "sha256-utf8-v1",
          originalChars: long.length,
          hash: digest(long),
          truncated: true,
        });
        assert.deepEqual(clipped.after_snapshot, {
          hashAlgorithm: "sha256-utf8-v1",
          originalChars: "新正文中文🙂".length,
          hash: digest("新正文中文🙂"),
          truncated: false,
        });
        assert.equal(raw(), prefix + "\n" + JSON.stringify(clipped) + "\n");
        const records = await own(audit.readChanges(root));
        assert.deepEqual(records, [legacy, clipped]);
        assert.equal(codec.snapshotStatus(records[0], "before"), "完整性未知");
        assert.equal(codec.snapshotStatus(clipped, "before"), "已截断");
        assert.equal(codec.snapshotStatus(clipped, "after"), "完整");
        assert.deepEqual(
          codec.encodeChange(clipped),
          clipped,
          "Preserve prior truncated provenance",
        );
        const unknown = await own(
          audit.logChange(root, {
            ...base,
            id: "copied-legacy",
            before_content: legacy.before_content,
            before_snapshot: codec.UNKNOWN_SNAPSHOT,
          }),
        );
        assert.deepEqual(unknown.before_snapshot, {
          hashAlgorithm: null,
          originalChars: null,
          hash: null,
          truncated: null,
        });
        assert.equal(codec.snapshotStatus(unknown, "before"), "完整性未知");
        const validLog = raw();
        for (const invalid of [
          "{bad",
          JSON.stringify({ ...complete, version: 2 }),
          JSON.stringify({
            ...complete,
            before_snapshot: { ...complete.before_snapshot, hash: "0".repeat(64) },
          }),
          JSON.stringify({
            ...complete,
            before_snapshot: { ...codec.UNKNOWN_SNAPSHOT, hashAlgorithm: "sha256-utf8-v1" },
          }),
        ]) {
          state.files.set(logPath, Buffer.from(JSON.stringify(legacy) + "\n" + invalid + "\n"));
          await assert.rejects(
            own(audit.readChanges(root)),
            (error) =>
              error instanceof ConfigError &&
              /第2行/u.test(error.message) &&
              error.cause instanceof Error,
          );
        }
        state.files.set(logPath, Buffer.from(validLog));
        state.readFault = ioError("ENOENT");
        assert.deepEqual(await own(audit.readChanges(root)), []);
        state.readFault = ioError("EACCES");
        await assert.rejects(
          own(audit.readChanges(root)),
          (error) => error instanceof ConfigError && error.cause === state.readFault,
        );
        state.readFault = undefined;
        for (const fault of ["openFault", "tailFault", "appendFault", "closeFault"]) {
          seed([legacy], "");
          const before = raw(),
            appendCount = state.appends,
            closeCount = state.closes;
          state[fault] = fault === "tailFault" ? true : ioError("EIO");
          await assert.rejects(
            own(audit.logChange(root, { ...base, after_content: "故障写入" })),
            (error) =>
              error instanceof ConfigError &&
              (fault === "tailFault" ? error.cause instanceof Error : error.cause === state[fault]),
          );
          assert.equal(
            state.appends - appendCount,
            ["appendFault", "closeFault"].includes(fault) ? 1 : 0,
          );
          assert.equal(state.closes - closeCount, fault === "openFault" ? 0 : 1);
          assert.ok(raw().startsWith(before));
          assert.equal(state.handles.size, 0);
          state[fault] = undefined;
        }
        seed([legacy, clipped]);
        const reads = state.reads;
        const report = await own(audit.generateDiffReport(root, [legacy, clipped, complete]));
        assert.equal(state.reads, reads, "Receipt reports do not reread complete history");
        const reportPath = join(root, report.id + ".md"),
          bytes = Buffer.from(state.files.get(reportPath));
        const body = bytes.toString("utf8");
        assert.match(body, /before 完整性未知/u);
        assert.match(body, /before 已截断 \/ after 完整/u);
        assert.match(body, /before 完整 \/ after 缺少/u);
        assert.ok(body.includes("/memory rollback card-current"));
        assert.ok(!body.includes("/memory rollback " + report.id));
        assert.ok(!body.includes("/memory rollback legacy"));
        assert.ok(body.includes("原卡属性与当前保护仍需检查"));
        const next = await own(audit.generateDiffReport(root, [complete]));
        assert.notEqual(next.id, report.id);
        assert.deepEqual(state.files.get(reportPath), bytes);
        state.collide = true;
        await assert.rejects(own(audit.generateDiffReport(root, [complete])), { code: "EEXIST" });
        assert.equal(state.files.get(state.collisionPath).toString(), "existing immutable report");
        assert.equal((await own(audit.generateDiffReport(root))).changes.length, 2);
        assert.deepEqual((await own(audit.generateDiffReport(root, now - 1))).changes, [clipped]);
      },
    );

    await t.test(
      "actual Pipeline UPDATE passes its encoded receipt, excluding same-time old and concurrent records",
      async () => {
        state.reports = [];
        seed([{ ...base, id: "old-same-time", before_content: "旧历史" }]);
        const before = { ...base, content: long, manual: false, status: "active" };
        const candidate = {
          title: "更新标题",
          type: "project",
          content: "更新后的完整正文",
          importance: 8,
        };
        const after = { ...before, ...candidate };
        const calls = { update: 0, validate: 0, ratchet: 0, model: 0 };
        const store = {
          root,
          writeEnabled: true,
          async consolidationCards(actualScope) {
            assert.equal(actualScope, scope);
            return [before];
          },
          async validateAutomatic(card, signal) {
            assert.equal(card, before);
            assert.equal(signal, shutdown.signal);
            calls.validate++;
          },
          async update(card, input, signal) {
            assert.equal(card, before);
            assert.deepEqual(input, candidate);
            assert.equal(signal, shutdown.signal);
            calls.update++;
            return after; // Store file mutation and identity transaction belong to DDD19.
          },
          async ratchet() {
            calls.ratchet++;
          }, // No IO; real maintenance is outside this slice.
          save: deny,
          saveAutomatic: deny,
          forget: deny,
          show: deny,
        };
        const bound = { alias: "fixed-audit" };
        const modelClient = {
          async bind(alias) {
            assert.equal(alias, "fixed-audit");
            return bound;
          },
          adapterFor(actualBound) {
            assert.equal(actualBound, bound);
            return {
              async complete(actual, request) {
                assert.equal(actual, bound);
                assert.deepEqual(request.tools, []);
                assert.equal(request.signal, shutdown.signal);
                request.signal.throwIfAborted();
                assert.deepEqual(
                  request.messages.map((message) => message.role),
                  ["system", "user"],
                );
                calls.model++;
                return {
                  text: JSON.stringify({ ops: [{ op: "UPDATE", id: before.id, candidate }] }),
                  finishReason: "stop",
                  toolCalls: [],
                  usage: {},
                  model: "fixed-audit",
                };
              },
            };
          },
        };
        const pipeline = new MemoryPipeline({
          store,
          modelClient,
          extractModelAlias: "fixed-audit",
          signal: shutdown.signal,
        });
        state.afterAppend = () => {
          state.files.set(
            logPath,
            Buffer.concat([
              state.files.get(logPath),
              Buffer.from(
                JSON.stringify({
                  ...base,
                  id: "concurrent-same-time",
                  before_content: "其它写者",
                }) + "\n",
              ),
            ]),
          );
        };
        const reads = state.reads,
          appends = state.appends;
        try {
          assert.deepEqual(await own(pipeline.consolidate(workspace, [candidate])), {
            added: 0,
            updated: 1,
            deleted: 0,
          });
        } finally {
          state.afterAppend = undefined;
        }
        assert.deepEqual(calls, { update: 1, validate: 1, ratchet: 1, model: 1 });
        assert.equal(state.appends - appends, 1);
        assert.equal(state.reads, reads);
        assert.equal(state.reports.length, 1);
        const body = state.files.get(state.reports[0]).toString("utf8");
        assert.ok(body.includes("更新标题 (card-current)"));
        assert.ok(!body.includes("old-same-time"));
        assert.ok(!body.includes("concurrent-same-time"));
        assert.ok(body.includes("before 已截断 / after 完整"));
        assert.ok(!body.includes("/memory rollback card-current"));
        const changes = await own(audit.readChanges(root)),
          receipt = changes[1];
        assert.equal(changes.length, 3);
        assert.equal(receipt.before_snapshot.originalChars, long.length);
        assert.equal(receipt.before_snapshot.hash, digest(long));
        assert.equal(receipt.after_content, after.content);
        assert.equal(receipt.after_snapshot.truncated, false);
      },
    );

    await t.test(
      "actual rollback rejects incomplete or invalid qualification before any Store IO",
      async () => {
        const guardStore = { show: deny, forget: deny, save: deny };
        const unknown = codec.encodeChange({
          ...base,
          op: "DELETE",
          before_content: "旧正文",
          before_snapshot: codec.UNKNOWN_SNAPSHOT,
        });
        const noScope = { ...complete };
        delete noScope.scope;
        const cases = [
          { ...base, before_content: "legacy unknowable" },
          clipped,
          unknown,
          noScope,
          { ...complete, type: "unsupported-type" },
          { ...complete, scope: "" },
          codec.encodeChange({ ...base }),
          ...["MERGE", "SUPERSEDE", "ROLLBACK"].map((op) => ({ ...complete, op })),
        ];
        const appends = state.appends,
          reports = state.reports.length;
        for (const record of cases) {
          seed([record]);
          const result = await own(audit.rollbackMemory(root, guardStore, record.id));
          assert.equal(result.ok, false);
          assert.equal(typeof result.reason, "string");
        }
        for (const op of ["UPDATE", "DELETE"]) {
          for (const type of ["user", "feedback", "project", "reference", "skill", "antibody"])
            assert.equal(codec.recoveryRejection({ ...complete, op, type }), undefined);
        } // Pure qualification only; never invoke a qualified rollback or the ADD delete path.
        seed([{ ...complete, before_content: "被篡改正文" }]);
        await assert.rejects(own(audit.rollbackMemory(root, guardStore, complete.id)), ConfigError);
        assert.equal(state.appends, appends);
        assert.equal(state.reports.length, reports);
        assert.equal(state.denied, 0, "No Store mutation or other denied operation was attempted");
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.equal(state.denied, 0);
    assert.equal(state.handles.size, 0);
  } finally {
    shutdown.abort();
    try {
      await Promise.allSettled(owned);
      assert.equal(state.handles.size, 0);
    } finally {
      try {
        hook.deregister();
      } finally {
        Date.now = originalNow;
        if (previous === undefined) delete globalThis[key];
        else globalThis[key] = previous;
      }
    }
  }
});
