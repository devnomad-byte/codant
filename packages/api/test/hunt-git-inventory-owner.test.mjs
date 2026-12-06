// Finite dependency unit tests. Runtime/real Git issuer integration is covered by G/H/I.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import test from "node:test";
import { corePorts, createSourceLoader, deny, sourceUrl } from "./fixtures/source-vm.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sources = {
  "core/ant/hunt-git-inventory": "20ec7ac08e2469910a24c5f943ccd55f1ecf370ac5dfabc40513d8baaa87c22e",
  "core/ant/hunt-artifact": "b8d11281b6b79f5af772f27d4ad008857b1d9404eca697c6b20754d28a24d81a",
  "core/ant/read-boundary": "932af1d889b54868044a8db990ce09b55423e83b63a928de3623433d81d7ba7c",
  "core/platform": "10e74126621256204830076249a67a625438a2b34306a81f498a402ac940ca0d",
};
for (const [name, sha256] of Object.entries(sources))
  assert.equal(hash(readFileSync(new URL(sourceUrl(name)))), sha256, name);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}
function finiteFileSystem() {
  // External accepted FS/FD facts only; manifest bytes/identity and owner lifecycle remain real.
  const state = {
    directories: new Map(),
    files: new Map(),
    calls: [],
    nextFd: 900,
    nextInode: 1000n,
    maxWrite: Infinity,
    maxRead: Infinity,
    autoClose: false,
    onCall: undefined,
    onAcceptedWrite: undefined,
    hold: new Set(),
    accepted: [],
    closeThrow: undefined,
    failStat: undefined,
  };
  for (const path of ["/", "/owned", "/owned/user", "/owned/project"])
    state.directories.set(path, {
      path,
      ino: ++state.nextInode,
      mode: path === "/" || path === "/owned" ? 0o755 : 0o700,
    });
  const log = (call) => {
    state.calls.push(call);
    state.onCall?.(call);
  };
  const withinFixture = (path) => {
    assert.equal(typeof path, "string");
    const ancestors = ["/", "/owned", "/owned/user", "/owned/project"];
    const privateRoots = ["/owned/data", "/owned/user/.codant"];
    const allowed =
      ancestors.includes(path) ||
      privateRoots.some((root) => {
        if (path === root || path === root + "/artifacts") return true;
        if (!path.startsWith(root + "/artifacts/")) return false;
        const rest = path.slice((root + "/artifacts/").length).split("/");
        return (
          (rest.length === 1 ||
            (rest.length === 2 && ["manifest.jsonl", "baseline"].includes(rest[1])) ||
            (rest.length === 3 &&
              rest[1] === "baseline" &&
              /^[1-9][0-9]{0,5}\.blob$/u.test(rest[2]) &&
              Number(rest[2].slice(0, -5)) <= 100000)) &&
          /^[0-9a-f-]{36}\.g7\.[0-9a-f-]{36}$/u.test(rest[0])
        );
      });
    assert.ok(allowed && !path.includes("\0"), "unknown product IO path DENY");
    assert.equal(posix.normalize(path), path);
    return path;
  };
  const missing = () =>
    Object.assign(new Error("finite original path is absent"), { code: "ENOENT" });
  const facts = (record, directory) => ({
    dev: record.dev ?? 1n,
    ino: record.ino,
    size: BigInt(directory ? 0 : record.bytes.length),
    mode: BigInt(directory ? (record.mode ?? 0o700) : 0o600),
    uid: 7000n,
    nlink: 1n,
    mtimeNs: record.mtimeNs ?? 11n,
    ctimeNs: record.ctimeNs ?? 11n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  });
  const originalPath = (path) =>
    state.directories.get(path) ??
    state.files.get(path) ??
    (() => {
      throw missing();
    })();
  const acceptedOriginal = (kind, record, result) => {
    assert.ok(["manifest-open", "manifest-write", "manifest-read"].includes(kind));
    assert.ok(record.path.endsWith("/manifest.jsonl"));
    const original = deferred();
    const fact = { kind, record, original, succeed: () => original.resolve(result) };
    state.accepted.push(fact);
    if (!state.hold.has(kind)) fact.succeed();
    return original.promise;
  };
  const ports = {
    async mkdir(path, options) {
      withinFixture(path);
      assert.ok(options === undefined || typeof options === "object");
      log({ kind: "mkdir", path, options });
      if (state.directories.has(path) && options?.recursive !== true)
        throw Object.assign(new Error("finite original directory already exists"), {
          code: "EEXIST",
        });
      if (!state.directories.has(path))
        state.directories.set(path, { path, ino: ++state.nextInode });
    },
    async lstat(path, options) {
      withinFixture(path);
      assert.equal(options?.bigint, true);
      const record = originalPath(path);
      log({ kind: "lstat", path, record });
      return facts(record, state.directories.has(path));
    },
    async realpath(path) {
      withinFixture(path);
      originalPath(path);
      log({ kind: "realpath", path });
      return path;
    },
    open(path, flags, mode) {
      withinFixture(path);
      // Node wx+ is exclusive read/write. wx alone cannot read the same original FD for hash.
      assert.equal(flags, "wx+", "artifact requires exclusive same-FD read/write provenance");
      assert.equal(mode, 0o600);
      assert.equal(state.files.has(path), false);
      const record = {
        path,
        flags,
        ino: ++state.nextInode,
        fd: ++state.nextFd,
        bytes: Buffer.alloc(0),
        cursor: 0,
        writes: 0,
        reads: 0,
        syncs: 0,
        closes: 0,
        close: deferred(),
        closed: false,
      };
      state.files.set(path, record);
      log({ kind: "open", path, flags, record });
      const handle = {
        get fd() {
          return record.closed ? -1 : record.fd;
        },
        write(buffer, offset, length, position) {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) && length >= 0 && offset + length <= buffer.length,
          );
          assert.ok(position === null || (Number.isSafeInteger(position) && position >= 0));
          const bytesWritten = Math.min(length, state.maxWrite);
          const written = Buffer.from(buffer.subarray(offset, offset + bytesWritten));
          const at = position ?? record.cursor;
          const bytes = Buffer.alloc(Math.max(record.bytes.length, at + bytesWritten));
          record.bytes.copy(bytes);
          written.copy(bytes, at);
          record.bytes = bytes;
          if (position === null) record.cursor += bytesWritten;
          record.writes++;
          log({ kind: "write", path, buffer: written, bytesWritten, position: at, record });
          state.onAcceptedWrite?.(record, written);
          return acceptedOriginal("manifest-write", record, { bytesWritten, buffer });
        },
        read(buffer, offset, length, position) {
          assert.equal(record.flags, "wx+");
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.ok(Buffer.isBuffer(buffer));
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(
            Number.isSafeInteger(length) &&
              length >= 0 &&
              length <= 65536 &&
              offset + length <= buffer.length,
          );
          assert.ok(Number.isSafeInteger(position) && position >= 0);
          const bytesRead = Math.min(
            length,
            state.maxRead,
            Math.max(0, record.bytes.length - position),
          );
          record.bytes.copy(buffer, offset, position, position + bytesRead);
          record.reads++;
          log({ kind: "read", path, bytesRead, position, record });
          return acceptedOriginal("manifest-read", record, { bytesRead, buffer });
        },
        async stat(options) {
          assert.equal(record.closes, 0);
          assert.equal(record.closed, false);
          assert.equal(options?.bigint, true);
          log({ kind: "stat", path, fd: record.fd, record });
          if (state.failStat !== undefined) throw state.failStat;
          return facts(record, false);
        },
        async sync() {
          assert.equal(record.closed, false);
          assert.equal(record.closes, 0);
          record.syncs++;
          log({ kind: "sync", path, record });
        },
        close() {
          record.closes++;
          assert.equal(record.closes, 1, "first native close is the one original capability");
          log({ kind: "close", path, record, promise: record.close.promise });
          if (state.closeThrow !== undefined) throw state.closeThrow;
          void record.close.promise.then(
            () => {
              record.closed = true;
            },
            () => undefined,
          );
          if (state.autoClose) void Promise.resolve().then(() => record.close.resolve());
          return record.close.promise;
        },
      };
      record.handle = handle;
      return acceptedOriginal("manifest-open", record, handle);
    },
  };
  return { state, ports, withinFixture };
}

const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");
const ROOT = "/owned/project";
function observe(promise) {
  const state = { phase: "pending", value: undefined, error: undefined };
  void promise.then(
    (value) => {
      state.phase = "resolved";
      state.value = value;
    },
    (error) => {
      state.phase = "rejected";
      state.error = error;
    },
  );
  return state;
}
const flush = async () => {
  for (let i = 0; i < 192; i++) await Promise.resolve();
};

function containsCause(error, expected, seen = new Set()) {
  if (error === expected) return true;
  if (error === null || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  return (
    containsCause(error.cause, expected, seen) ||
    (Array.isArray(error.errors) &&
      error.errors.some((item) => containsCause(item, expected, seen)))
  );
}

const until = async (predicate, label) => {
  for (let i = 0; i < 16384; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("finite microtask boundary: " + label);
};

const stageRecord = (path, tag, mode, oid, stage) =>
  Buffer.from(`${tag} ${mode} ${oid} ${stage}\t${path}\0`);

const splitInput = (bytes) => [bytes.subarray(0, 7), bytes.subarray(7, 69), bytes.subarray(69)];

const assertIncompleteIsolation = (inventory) => {
  assert.equal(inventory.indexVersionConfirmed, true);
  assert.equal(inventory.baselineComplete, false);
  assert.equal(inventory.isolated, false);
};
const streamExpected = (records) => {
  const raw = Buffer.concat(records);
  return {
    rawBytes: raw.length,
    rawRecords: records.length,
    rawSha256: hash(raw),
    savedBytes: raw.length,
    savedRecords: records.length,
    savedSha256: hash(raw),
  };
};

async function withInventory(plan, action) {
  const fileSystem = finiteFileSystem(),
    fs = fileSystem.state,
    controller = new AbortController();
  fs.autoClose = plan.autoClose !== false;
  const ports = corePorts(fileSystem.ports);
  ports.set("node:path", { ...posix, win32 });
  ports.set("node:os", { homedir: () => "/owned/user" });
  ports.set("node:crypto", { createHash, randomUUID: () => uuid(201) });
  const loader = createSourceLoader(),
    { HuntArtifact, HuntGitInventory } = await loader.sourceGraph(
      [
        ["HuntArtifact", "core/ant/hunt-artifact"],
        ["HuntGitInventory", "core/ant/hunt-git-inventory"],
      ],
      ports,
      {
        Error,
        RangeError,
        AggregateError,
        process: Object.freeze({
          platform: "linux",
          env: Object.freeze({}),
          getuid: () => 7000,
          cwd: () => ROOT,
          kill: deny,
          exit: deny,
        }),
      },
    );
  assert.equal(loader.inventory().sources.length, 4);
  const guard = () => controller.signal.throwIfAborted(),
    taskId = uuid(plan.number),
    artifact = new HuntArtifact("/owned/data", {
      taskId,
      rootTaskId: taskId,
      parentTaskId: null,
      agentId: uuid(202),
      generation: 7,
      attempt: { logicalTaskId: taskId, ordinal: 0, previousTaskId: null, decisionId: null },
      intentId: null,
      semanticRoot: ROOT,
      sourceExecutionRoot: ROOT,
      ledger: { source: "committed-memory", throughSeq: 7, sourceComplete: true },
    });
  const source = {
    sourceRoot: ROOT,
    repository: {
      root: "/owned",
      prefix: "project/",
      gitDir: "/owned/.git",
      commonDir: "/owned/.git",
    },
    ...(plan.noHead
      ? { mode: "fs", reason: "no-head" }
      : { mode: "git", head: "a".repeat(plan.oidLength ?? 40) }),
  };
  // Only the Inventory dependency contract is finite; this is no actual HuntGit-issued capability.
  const selection = {
    context: { worktree: { root: "/owned", prefix: "project/" }, layout: { sourceRoot: ROOT } },
    objects: { indexVersionConfirmed: true },
    exclusionVersionsConfirmed: true,
    opaquePaths: [],
    resolvePath: async () => undefined,
    check: async () => guard(),
    assert: guard,
  };
  const reads = [],
    accepted = [],
    captures = [],
    closes = [];
  const git = {
    assertSource: guard,
    describeWorkingSelection: () => selection,
    assertWorkingSelection: (value) => {
      guard();
      assert.equal(value, selection);
    },
    readInventory: async (kind, accept) => {
      guard();
      assert.ok(["stage", "others"].includes(kind));
      assert.equal(reads.includes(kind), false);
      reads.push(kind);
      for (const raw of plan[kind] ?? []) {
        if (raw.length === 0) continue;
        assert.ok(Buffer.isBuffer(raw) && raw.length <= 65536);
        guard();
        const original = accept(raw);
        accepted.push({ kind, raw, original, observation: observe(original) });
        await original;
      }
    },
  };
  const inventory = new HuntGitInventory({
    git,
    source,
    artifact,
    signal: controller.signal,
    assertCurrent: guard,
  });
  const abort = () => {
    const original = artifact.close("interrupted", controller.signal.reason);
    closes.push(original);
    observe(original);
    inventory.finish();
  };
  controller.signal.addEventListener("abort", abort, { once: true });
  const fx = {
    fs,
    artifact,
    inventory,
    controller,
    source,
    selection,
    reads,
    accepted,
    taskId,
    get file() {
      return fs.files.get(artifact.path);
    },
    capture() {
      const original = inventory.capture();
      captures.push({ original, observation: observe(original) });
      return original;
    },
  };
  let failure;
  const errors = [];
  try {
    await artifact.reserve(guard);
    await action(fx);
  } catch (cause) {
    failure = cause;
  } finally {
    try {
      if (
        captures.some((entry) => entry.observation.phase === "pending") &&
        !controller.signal.aborted
      )
        controller.abort(failure ?? new Error("original unit fixture cleanup"));
      const finish = inventory.finish(),
        close = artifact.close();
      observe(finish);
      observe(close);
      fs.autoClose = true;
      for (const fact of fs.accepted) fact.succeed();
      for (const file of fs.files.values())
        if (file.closes === 1 && !file.closed) file.close.resolve();
      const settled = await Promise.allSettled([finish, close, ...closes]);
      errors.push(
        ...settled.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      );
      inventory.assertSettled();
      artifact.assertSettled();
      assert.ok([...fs.files.values()].every((file) => file.closes === 1 && file.closed));
      assert.equal(artifact.provenance.sha256, hash(fx.file.bytes));
      assert.equal(artifact.provenance.firstCloseConfirmed, true);
    } catch (cause) {
      errors.push(cause);
    }
    controller.signal.removeEventListener("abort", abort);
  }
  if (failure !== undefined || errors.length > 0)
    throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...errors],
      "inventory unit assertion/original cleanup failed",
      { cause: failure ?? errors[0] },
    );
}
const rowsOf = (fx, kind) =>
  fx.file.bytes
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.data?.kind === kind)
    .map((row) => row.data);

test("DDD29 C1a UNIT A: actual inventory preserves original records, exact ledgers and partial isolation facts", async () => {
  const declared = [
    { path: "project/file space.txt", tag: "H", mode: "100644", oid: "a".repeat(40), stage: 0 },
    { path: "project/script.sh", tag: "h", mode: "100755", oid: "b".repeat(40), stage: 0 },
    { path: "project/link", tag: "S", mode: "120000", oid: "c".repeat(40), stage: 0 },
    { path: "project/conflict.txt", tag: "M", mode: "100644", oid: "d".repeat(40), stage: 1 },
    { path: "project/conflict.txt", tag: "M", mode: "100644", oid: "e".repeat(40), stage: 2 },
    { path: "project/conflict.txt", tag: "M", mode: "100644", oid: "f".repeat(40), stage: 3 },
    { path: "project/module", tag: "s", mode: "160000", oid: "1".repeat(40), stage: 0 },
    { path: "sibling/outside.txt", tag: "H", mode: "100644", oid: "2".repeat(40), stage: 0 },
    { path: "project/.git/config", tag: "H", mode: "100644", oid: "3".repeat(40), stage: 0 },
  ];
  const paths = ["project/new space\tline\n.txt", "project/other.txt", "sibling/untracked.txt"];
  const others = paths.map((path) => Buffer.from(path + "\0"));
  for (const [number, oidLength, noHead] of [
    [91, 40, false],
    [92, 64, true],
  ]) {
    const stageDeclared = declared.map((row) => ({ ...row, oid: row.oid[0].repeat(oidLength) }));
    const stage = stageDeclared.map((row) =>
      stageRecord(row.path, row.tag, row.mode, row.oid, row.stage),
    );
    await withInventory(
      {
        number,
        oidLength,
        noHead,
        stage: splitInput(Buffer.concat(stage)),
        others: splitInput(Buffer.concat(others)),
      },
      async (fx) => {
        const taskId = fx.taskId,
          original = fx.capture();
        await original;
        fx.inventory.assertSettled();
        assert.deepEqual(fx.reads, ["stage", "others"]);
        assert.equal(fx.source.mode, noHead ? "fs" : "git");
        if (noHead) assert.equal(fx.source.reason, "no-head");
        const header = fx.file.bytes
          .toString("utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((row) => row.kind === "header");
        assert.equal(header.taskId, taskId);
        assert.equal(header.agentId, fx.artifact.identity.agentId);
        assert.equal(header.generation, fx.artifact.identity.generation);
        const policies = rowsOf(fx, "inventory-policy");
        assert.equal(policies.length, 1);
        assert.equal(policies[0].sourceRoot, ROOT);
        assert.equal(policies[0].repositoryRoot, "/owned");
        assert.equal(policies[0].prefix, "project/");
        assert.deepEqual(
          { ...policies[0].limits },
          { metadataBytes: 33554432, uniquePaths: 100000, pathBytes: 4096 },
        );
        assert.equal(policies[0].selection, "tracked-and-standard-legal-untracked");
        assert.equal(policies[0].metadataAccounting, "raw-record-and-absolute-path-bytes");
        assert.deepEqual(
          { ...policies[0].exclusions },
          {
            systemConfig: false,
            globalConfig: false,
            repositoryConfig: true,
            repositoryIncludes: "captured-effective-config-graph",
            versionsConfirmed: true,
            ignoreSources: [
              "repository/per-directory .gitignore",
              "repository info/exclude",
              "captured effective core.excludesFile or fixed native HOME git/ignore",
            ],
          },
        );
        const kept = rowsOf(fx, "inventory-entry"),
          excluded = rowsOf(fx, "inventory-excluded");
        assert.equal(kept.length, 9);
        assert.equal(excluded.length, 3);
        const all = [...kept, ...excluded];
        for (let i = 0; i < stage.length; i++) {
          const expected = stageDeclared[i],
            row = all.find(
              (item) =>
                item.stream === "stage" &&
                item.path === expected.path &&
                item.stage === expected.stage,
            );
          assert.ok(row);
          assert.equal(row.rawBase64, stage[i].toString("base64"));
          assert.equal(row.recordComplete, true);
          assert.equal(row.pathBytes, Buffer.from(expected.path).toString("base64"));
          assert.equal(row.tag, expected.tag);
          assert.equal(row.mode, expected.mode);
          assert.equal(row.oid, expected.oid);
        }
        for (let i = 0; i < others.length; i++) {
          const row = all.find((item) => item.stream === "others" && item.path === paths[i]);
          assert.ok(row);
          assert.equal(row.rawBase64, others[i].toString("base64"));
          assert.equal(row.pathBytes, Buffer.from(paths[i]).toString("base64"));
          assert.equal(row.stage, undefined);
        }
        for (const row of excluded.filter((item) => item.path.startsWith("sibling/"))) {
          assert.equal(row.reason, "outside-source-root");
          assert.equal(Object.hasOwn(row, "relativePath"), false);
        }
        assert.equal(
          excluded.find((row) => row.path === "project/.git/config").reason,
          "git-metadata-or-managed-artifact",
        );
        assert.equal(
          kept.find((row) => row.path === paths[0]).relativePath,
          "new space\tline\n.txt",
        );
        const complete = rowsOf(fx, "inventory-complete");
        assert.equal(complete.length, 1);
        assert.equal(complete[0].listComplete, true);
        assertIncompleteIsolation(complete[0]);
        assert.equal(complete[0].uniquePaths, 10);
        assert.equal(
          complete[0].metadataBytes,
          stage.reduce(
            (bytes, raw, i) => bytes + raw.length + Buffer.byteLength("/owned/" + declared[i].path),
            0,
          ) +
            others.reduce(
              (bytes, raw, i) => bytes + raw.length + Buffer.byteLength("/owned/" + paths[i]),
              0,
            ),
        );
        assert.deepEqual({ ...complete[0].streams.stage }, streamExpected(stage));
        assert.deepEqual({ ...complete[0].streams.others }, streamExpected(others));
        assert.equal(fx.inventory.provenance.listComplete, true);
        assertIncompleteIsolation(fx.inventory.provenance);
        const artifact = fx.artifact,
          file = fx.file;
        await artifact.close();
        artifact.assertSettled();
        assert.equal(artifact.provenance.sha256, hash(file.bytes));
        assert.equal(artifact.provenance.firstCloseConfirmed, true);
        assert.equal(file.closes, 1);
      },
    );
  }
});

test("DDD29 C1a UNIT B: original accepted write, first close and malformed raw records keep honest ledgers", async () => {
  const first = stageRecord("project/first.txt", "H", "100644", "a".repeat(40), 0),
    second = stageRecord("project/not-saved.txt", "H", "100644", "b".repeat(40), 0),
    raw = Buffer.concat([first, second]);

  await withInventory({ number: 93, stage: [raw], autoClose: false }, async (fx) => {
    const fs = fx.fs;
    let held = false;
    fs.onAcceptedWrite = (_file, written) => {
      if (JSON.parse(written.toString("utf8")).data?.kind === "inventory-entry") {
        held = true;
        fs.hold.add("manifest-write");
      }
    };
    const original = fx.capture(),
      capture = observe(original);
    await until(
      () => held && fs.accepted.at(-1)?.kind === "manifest-write",
      "original inventory sink accepts original FD write",
    );
    const sink = fs.accepted.at(-1),
      file = fx.file,
      artifact = fx.artifact,
      nativeBoundary = fs.calls.length,
      accepted = fx.accepted[0];
    assert.equal(sink.record, file);
    assert.equal(accepted.raw, raw);
    assert.equal(accepted.observation.phase, "pending");
    assert.equal(capture.phase, "pending");
    assert.throws(() => fx.inventory.assertSettled());
    const cause = new Error("original inventory sink cancelled");
    fx.controller.abort(cause);
    assert.equal(fx.controller.signal.reason, cause);
    const originalFinish = fx.inventory.finish(),
      finish = observe(originalFinish);
    assert.equal(fx.inventory.finish(), originalFinish);
    await until(() => file.closes === 1, "actual abort requests original manifest first close");
    assert.equal(file.closed, false);
    assert.equal(artifact.provenance.firstCloseConfirmed, false);
    file.close.resolve();
    await flush();
    assert.equal(file.closed, true);
    assert.equal(capture.phase, "pending", "first physical close cannot replace accepted sink");
    assert.equal(finish.phase, "pending");
    assert.equal(accepted.observation.phase, "pending");
    assert.throws(() => fx.inventory.assertSettled());
    assert.throws(() => artifact.assertSettled());
    assert.equal(artifact.provenance.firstCloseConfirmed, true);
    sink.succeed();
    await assert.rejects(original, (error) => containsCause(error, cause));
    await originalFinish;
    fx.inventory.assertSettled();
    await artifact.close();
    artifact.assertSettled();
    assert.equal(capture.phase, "rejected");
    assert.equal(capture.error, cause);
    assert.equal(accepted.observation.phase, "rejected");
    assert.equal(accepted.observation.error, cause);
    assert.deepEqual(fx.reads, ["stage"]);
    assert.equal(file.closes, 1);
    assert.equal(artifact.provenance.sha256, hash(file.bytes));
    assert.equal(
      fs.calls
        .slice(nativeBoundary)
        .filter((call) => ["write", "stat", "sync", "read"].includes(call.kind)).length,
      0,
    );
    const inventory = fx.inventory.provenance;
    assert.equal(inventory.listComplete, false);
    assertIncompleteIsolation(inventory);
    assert.equal(inventory.streams.stage.rawBytes, raw.length);
    assert.equal(inventory.streams.stage.rawRecords, 2);
    assert.equal(inventory.streams.stage.rawSha256, hash(raw));
    assert.equal(inventory.streams.stage.savedBytes, 0);
    assert.equal(inventory.streams.stage.savedRecords, 0);
    assert.equal(inventory.streams.stage.savedSha256, hash(Buffer.alloc(0)));
  });
  // Original malformed external byte facts reach the actual parser and original manifest.
  for (const [number, raw, recordComplete] of [
    [94, Buffer.from("H 100644 " + "a".repeat(40) + " 0\tproject/unfinished"), false],
    [
      95,
      Buffer.concat([
        Buffer.from("H 100644 " + "a".repeat(40) + " 0\tproject/"),
        Buffer.from([0xff, 0]),
      ]),
      true,
    ],
  ]) {
    await withInventory({ number, stage: [raw] }, async (fx) => {
      await assert.rejects(fx.capture());
      fx.inventory.assertSettled();
      assert.deepEqual(fx.reads, ["stage"]);
      const rejected = rowsOf(fx, "inventory-rejected");
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].rawBase64, raw.toString("base64"));
      assert.equal(rejected[0].recordComplete, recordComplete);
      assert.ok(rejected[0].reason.length > 0);
      const inventory = fx.inventory.provenance;
      assert.equal(inventory.listComplete, false);
      assertIncompleteIsolation(inventory);
      assert.equal(inventory.streams.stage.rawBytes, raw.length);
      assert.equal(inventory.streams.stage.rawRecords, recordComplete ? 1 : 0);
      assert.equal(inventory.streams.stage.rawSha256, hash(raw));
      assert.equal(inventory.streams.stage.savedBytes, raw.length);
      assert.equal(inventory.streams.stage.savedRecords, recordComplete ? 1 : 0);
      assert.equal(inventory.streams.stage.savedSha256, hash(raw));
      await fx.artifact.close();
      fx.artifact.assertSettled();
      assert.equal(fx.file.closes, 1);
    });
  }
});
