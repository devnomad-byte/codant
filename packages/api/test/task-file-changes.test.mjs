// DDD38 finite integration runner. ROOT is the sole behavior executor after closure review.
// All mutable filesystem, Git, daemon and model boundaries use RAM ports; no cleanup runs.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  createSourceLoader,
  corePorts,
  deferred,
  deny,
  plain,
  sourceUrl,
  until,
} from "./fixtures/source-vm.mjs";

const { sourceGraph, inventory } = createSourceLoader();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const rootId = uuid(1),
  taskId = uuid(2),
  agentId = "ram-file-agent";
const dataDirectory = path.resolve("RAM-changes-data");
const workspaceRoot = path.resolve("RAM-changes-workspace");

function diffRecord(n, patch, change = {}) {
  const bytes = patch === undefined ? undefined : Buffer.from(patch);
  const metadata = {
    path: `src/file-${n}.txt`,
    repositoryPath: `src/file-${n}.txt`,
    view: "worktree",
    stage: 0,
    conflicted: false,
    flags: {
      skipWorktree: false,
      assumeUnchanged: false,
      intentToAdd: false,
      sparseInherited: false,
    },
    from: { kind: "file" },
    to: { kind: "file" },
    complete: true,
    status: "changed",
    ...(bytes === undefined
      ? {}
      : {
          comparison: {
            kind: "raw-bytes",
            equal: bytes.length === 0,
            patch: { encoding: "utf8", bytes: bytes.length, sha256: sha(bytes) },
            stderr: { encoding: "base64", bytes: 0, sha256: sha("") },
          },
        }),
    ...change,
  };
  return {
    record: n,
    metadata,
    patch: bytes,
    stderr: bytes === undefined ? undefined : new Uint8Array(0),
  };
}

// Wire pages are RAM bytes, but decoding/order/identity/hash confirmation remains production.
function diffPage(records) {
  const zero = () => ({ records: 0, compared: 0, equal: 0, changed: 0, partial: 0 });
  const views = { staged: zero(), worktree: zero(), untracked: zero() },
    chunks = [];
  const chunk = (kind, record, value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    assert.ok(bytes.length > 0 && bytes.length <= 12 * 1024, "finite original wire chunk");
    chunks.push({
      kind,
      record,
      offset: 0,
      bytes: bytes.length,
      totalBytes: bytes.length,
      sha256: sha(bytes),
      body: bytes.toString("base64"),
    });
  };
  chunk("scope", 0, { workspaceRoot });
  for (const record of records) {
    const m = record.metadata,
      count = views[m.view];
    count.records++;
    if (m.comparison) count.compared++;
    if (!m.complete) count.partial++;
    else if (m.status === "equal") count.equal++;
    else if (m.status !== "sparse-absent") count.changed++;
    chunk("file", record.record, m);
    if (record.patch?.length) chunk("patch", record.record, record.patch);
  }
  const counts = { paths: new Set(records.map((r) => r.metadata.path)).size, ...zero() };
  for (const view of Object.values(views))
    for (const key of Object.keys(view)) counts[key] += view[key];
  return {
    kind: "page",
    sessionId: "original-session",
    queryId: uuid(10),
    version: uuid(11),
    capturedAt: 1,
    summary: {
      kind: "raw-bytes",
      complete: records.every((r) => r.metadata.complete),
      inventoryComplete: true,
      sourceVersionsConfirmed: true,
      head: { kind: "unborn" },
      reasons: records.every((r) => r.metadata.complete) ? [] : ["capture-budget"],
      counts,
      views,
      provenance: {
        stageGraphSHA256: sha("stages"),
        sourceRecordCount: records.length,
        sourceRecordSHA256: sha("sources"),
      },
    },
    chunks,
  };
}

async function workspaceApi() {
  const schema = await sourceGraph([
    [
      "workspaceDiffFileMetadataSchema,workspaceDiffConversionHintsSchema,workspaceDiffPageSchema,workspaceDiffScopeSchema",
      "core/context/workspace-diff-schema",
    ],
  ]);
  const ports = new Map([["@codant/core/workspace-diff", schema]]);
  const api = await sourceGraph(
    [
      ["WorkspaceDiffDecoder", "api/workspace-diff-decoder"],
      ["deriveWorkspaceDiffStats,summarizeWorkspaceDiffStats", "api/workspace-diff-stats"],
    ],
    ports,
    { crypto: webcrypto, atob, btoa },
  );
  return { ...api, schema, ports };
}

function workspaceFixture() {
  const patch =
    "diff --git a/src/file-0.txt b/src/file-0.txt\n--- a/src/file-0.txt\n+++ b/src/file-0.txt\n" +
    "@@ -1,2 +1,3 @@\n same\n-old\n+new\n+++looks-like-a-header\n" +
    "@@ -9 +10 @@\n-last\n+final\n\\ No newline at end of file\n";
  return [
    diffRecord(0, patch),
    diffRecord(1, "diff --git a/image b/image\nBinary files a/image and b/image differ\n", {
      view: "staged",
    }),
    diffRecord(2, undefined, {
      view: "untracked",
      complete: false,
      status: "partial",
      reason: "capture-budget",
    }),
    diffRecord(3, undefined, { status: "mode-changed", metadataOnly: true }),
    diffRecord(4, "--- a/file\n+++ b/file\n@@ -1,2 +1,2 @@\n-old\n+new\n"),
    diffRecord(5, "--- a/file\n+++ b/file\n"),
  ];
}

function changeFixture(n = 20) {
  const entryId = uuid(n),
    before = "用户已有内容\n原值\n",
    after = "用户已有内容\n新值\n新增🙂\n";
  const diff =
    "--- a/src/review.txt\n+++ b/src/review.txt\n@@ -1,2 +1,3 @@\n 用户已有内容\n-原值\n+新值\n+新增🙂\n";
  const content = (part, text) => ({
    file: `${entryId}.${part}`,
    bytes: Buffer.byteLength(text),
    sha256: sha(text),
    text: true,
    lines: text.split("\n").length - 1,
  });
  const row = {
    entryId,
    identity: {
      taskId,
      rootTaskId: rootId,
      agentId,
      generation: 3,
      turnId: "task-3",
      callId: "call-file-1",
      actionId: null,
      workspaceRoot,
    },
    source: "writes",
    path: "src/review.txt",
    operation: "modify",
    createdAt: 10,
    state: "confirmed",
    before: content("before", before),
    after: content("after", after),
    stats: { kind: "text", added: 2, deleted: 1, algorithm: "line-alignment" },
    continuity: "first",
  };
  const list = {
    status: "found",
    taskId,
    data: [row],
    prefix: { bytes: 100, sha256: sha("original-journal-prefix") },
    coverage: "file-tools-only",
    notice: "文件工具已确认成果；外部命令变化归属未确认。",
  };
  const read = (part) => {
    const body = { before, after, diff }[part];
    return {
      status: "found",
      taskId,
      entryId,
      part,
      row,
      encoding: "utf8",
      body,
      offset: 0,
      bytes: Buffer.byteLength(body),
      totalBytes: Buffer.byteLength(body),
      sha256: sha(body),
      startLine: 1,
      notice: "原不可变审查内容。",
    };
  };
  return { row, list, read, before, after, diff };
}

// Descriptor state and mutations are solely in these Maps. Native unlink/rm and directory
// cleanup are not provided; the finite B group selects only creation and update operations.
function changeFilePorts() {
  const files = new Map(),
    directories = new Set([dataDirectory, workspaceRoot]),
    active = new Set(),
    calls = [];
  let inode = 100n,
    descriptor = 10,
    closeFailures = 0,
    failAppend;
  const resolve = (name) => {
    const target = path.resolve(name);
    assert.ok(
      [dataDirectory, workspaceRoot].some(
        (root) => target === root || target.startsWith(root + path.sep),
      ),
      "RAM namespace only",
    );
    return target;
  };
  const error = (code) => Object.assign(new Error(`RAM ${code}`), { code });
  const put = (name, value) => {
    const target = resolve(name),
      item = { bytes: Buffer.from(value), ino: inode++, stamp: 1n };
    files.set(target, item);
    return item;
  };
  const get = (name) => {
    const item = files.get(resolve(name));
    if (!item) throw error("ENOENT");
    return item;
  };
  const info = (item, dir = false) => ({
    dev: 1n,
    ino: item?.ino ?? 1n,
    size: BigInt(item?.bytes.length ?? 0),
    mtimeNs: item?.stamp ?? 1n,
    ctimeNs: item?.stamp ?? 1n,
    mode: dir ? 0o40700n : 0o100600n,
    uid: 1n,
    nlink: 1n,
    mtimeMs: Number(item?.stamp ?? 1n),
    isFile: () => !dir,
    isDirectory: () => dir,
    isSymbolicLink: () => false,
  });
  const stat = async (name) =>
    directories.has(resolve(name)) ? info(undefined, true) : info(get(name));
  const fs = {
    lstat: stat,
    stat,
    realpath: async (name) => resolve(name),
    mkdir: async (name) => {
      directories.add(resolve(name));
    },
    writeFile: async (name, body, options) => {
      if (options?.flag === "wx" && files.has(resolve(name))) throw error("EEXIST");
      put(name, body);
    },
    rename: async (from, to) => {
      calls.push({ kind: "RAM-rename", from, to });
      files.set(resolve(to), get(from));
      files.delete(resolve(from));
    },
    link: async (from, to) => {
      if (files.has(resolve(to))) throw error("EEXIST");
      files.set(resolve(to), get(from));
    },
    open: async (name, mode) => {
      const target = resolve(name);
      assert.ok(["r", "wx", "a"].includes(mode));
      if (mode === "wx" && files.has(target)) throw error("EEXIST");
      const item =
        mode === "wx" || (mode === "a" && !files.has(target))
          ? put(target, Buffer.alloc(0))
          : get(target);
      let position = mode === "a" ? item.bytes.length : 0;
      const set = (body, at) => {
        const next = Buffer.alloc(Math.max(item.bytes.length, at + body.length));
        item.bytes.copy(next);
        body.copy(next, at);
        item.bytes = next;
        item.stamp++;
      };
      const handle = {
        fd: ++descriptor,
        stat: async () => info(item),
        readFile: async () => Buffer.from(item.bytes),
        read: async (buffer, offset, length, explicit) => {
          assert.ok(active.has(handle));
          const at = explicit ?? position,
            bytesRead = Math.min(length, Math.max(0, item.bytes.length - at));
          item.bytes.copy(buffer, offset, at, at + bytesRead);
          if (explicit == null) position += bytesRead;
          return { bytesRead };
        },
        write: async (buffer, offset, length, explicit) => {
          assert.notEqual(mode, "r");
          const body = Buffer.from(buffer).subarray(offset, offset + length),
            at = explicit ?? position;
          set(body, at);
          if (explicit == null) position += body.length;
          return { bytesWritten: body.length };
        },
        writeFile: async (body) => {
          assert.notEqual(mode, "r");
          if (mode === "a" && failAppend?.(Buffer.from(body).toString("utf8")))
            throw new Error("RAM append unconfirmed");
          const bytes = Buffer.from(body),
            at = mode === "a" ? item.bytes.length : position;
          set(bytes, at);
          position = at + bytes.length;
        },
        sync: async () => {},
        close: async () => {
          if (closeFailures > 0) {
            closeFailures--;
            throw new Error("RAM close unconfirmed");
          }
          active.delete(handle);
        },
      };
      active.add(handle);
      calls.push({ kind: "RAM-open", path: target, mode });
      return handle;
    },
  };
  return {
    fs,
    files,
    directories,
    active,
    calls,
    put,
    get,
    info,
    failClose() {
      closeFailures++;
    },
    failAppend(predicate) {
      failAppend = predicate;
    },
  };
}

test("A: actual verified workspace patches count complete hunks and keep binary, metadata and partial statistics distinct", async () => {
  const api = await workspaceApi(),
    raw = workspaceFixture(),
    page = diffPage(raw),
    decoder = new api.WorkspaceDiffDecoder();
  const first = { ...page, chunks: page.chunks.slice(0, 2), nextCursor: uuid(12) };
  assert.equal(
    (await decoder.accept(first)).length,
    0,
    "metadata alone cannot publish unreceived patch statistics",
  );
  const records = await decoder.accept({ ...page, chunks: page.chunks.slice(2) });
  assert.equal(decoder.finished, true);
  assert.equal(records.length, raw.length);
  assert.deepEqual(plain(api.deriveWorkspaceDiffStats(records[0])), {
    kind: "text",
    added: 3,
    deleted: 2,
  });
  assert.equal(api.deriveWorkspaceDiffStats(records[1]).kind, "binary");
  assert.equal(api.deriveWorkspaceDiffStats(records[2]).kind, "unknown");
  assert.equal(api.deriveWorkspaceDiffStats(records[3]).kind, "metadata-only");
  assert.equal(
    api.deriveWorkspaceDiffStats(records[4]).kind,
    "unknown",
    "hunk truncation is not a partial numeric result",
  );
  assert.equal(
    api.deriveWorkspaceDiffStats(records[5]).kind,
    "unknown",
    "file headers are never counted as changed source lines",
  );
  assert.deepEqual(plain(api.summarizeWorkspaceDiffStats(records)), {
    records: 6,
    added: 3,
    deleted: 2,
    text: 1,
    binary: 1,
    metadataOnly: 1,
    unknown: 3,
  });
  assert.equal(
    api.summarizeWorkspaceDiffStats(records.filter((r) => r.metadata.view === "staged")).binary,
    1,
  );
  assert.equal(
    api.summarizeWorkspaceDiffStats(records.filter((r) => r.metadata.view === "untracked")).unknown,
    1,
  );
  const corrupted = plain(page);
  corrupted.chunks[2].body = Buffer.from("different-patch").toString("base64");
  await assert.rejects(
    new api.WorkspaceDiffDecoder().accept(corrupted),
    "unverified bytes never reach the statistics consumer",
  );
});

async function changesStoreApi(ram) {
  const ports = corePorts(ram.fs);
  // Windows ACL/native isolation is not under test; the fixture admits only its two RAM roots.
  ports.set(sourceUrl("core/platform"), {
    assertPrivateRuntimePath: async (name, facts) => {
      assert.ok(name.startsWith(dataDirectory + path.sep));
      assert.equal(facts.isSymbolicLink(), false);
      assert.equal(facts.uid, 1n);
      assert.equal(facts.nlink, 1n);
    },
  });
  return sourceGraph(
    [
      ["TaskChangeStore", "core/ant/task-change-store"],
      ["TaskWriteChanges", "core/ant/task-change-write"],
      ["changeBytes", "core/ant/task-change-files"],
      ["executeWriteFile", "core/ant/edit-tools"],
      ["ScoutChangeReview", "api/scout-change-review"],
    ],
    ports,
    { Error, AggregateError },
  );
}

test("B: actual file writes persist original before/after and candidate publications retain their exact delivery identity", async () => {
  const ram = changeFilePorts(),
    api = await changesStoreApi(ram),
    f = changeFixture(),
    store = new api.TaskChangeStore(dataDirectory);
  const target = path.join(workspaceRoot, f.row.path),
    identity = f.row.identity;
  let guards = 0;
  const guard = () => {
      guards++;
    },
    observer = new api.TaskWriteChanges(store, identity, workspaceRoot, guard);
  const ctx = {
    workspaceRoot,
    backupDir: path.join(dataDirectory, "backups"),
    changes: observer,
    changed: new Map(),
    beforeWrite: guard,
    readFileState: { record() {} },
  };
  ram.put(target, f.before);
  assert.equal(
    (await api.executeWriteFile({ path: f.row.path, content: f.after }, ctx)).isError,
    undefined,
  );
  let page = await store.list({ taskId, source: "writes" });
  assert.equal(page.status, "found");
  assert.equal(page.data.length, 1);
  const initial = page.data[0];
  assert.equal(initial.state, "confirmed");
  assert.equal(initial.before.sha256, sha(f.before));
  assert.equal(initial.identity.turnId, "task-3");
  assert.deepEqual(plain(initial.stats), f.row.stats);
  assert.equal(
    (await store.read({ taskId, entryId: initial.entryId, part: "before" })).body,
    f.before,
  );
  assert.equal(
    (await store.read({ taskId, entryId: initial.entryId, part: "after" })).body,
    f.after,
  );
  assert.match(observer.observation().notice, /已保存/);
  assert.ok(guards > 0);
  const later = f.after + "第二次修改\n";
  await api.executeWriteFile({ path: f.row.path, content: later }, ctx);
  page = await store.list({ taskId, source: "writes" });
  const continuous = page.data.at(-1);
  assert.equal(continuous.continuity, "continuous");
  assert.equal(continuous.before.sha256, sha(f.before));
  assert.equal(page.data[0].supersededBy, continuous.entryId);
  const external = "用户在两次写入之间自行修改\n";
  ram.put(target, external);
  await api.executeWriteFile({ path: f.row.path, content: external + "本次补充\n" }, ctx);
  page = await store.list({ taskId, source: "writes" });
  assert.equal(page.data.at(-1).continuity, "external-change");
  assert.equal(page.data.at(-1).before.sha256, sha(external));
  const firstPage = await store.list({ taskId, source: "writes", limit: 1 });
  assert.ok(firstPage.nextCursor);
  const prepared = await store.prepare(
    {
      identity,
      source: "writes",
      path: "cancelled.txt",
      operation: "add",
      before: null,
      after: api.changeBytes("保存计划，不执行写入"),
    },
    guard,
  );
  await assert.rejects(store.confirm({ entryId: prepared.entryId }), /issuer/);
  const cold = new api.TaskChangeStore(dataDirectory);
  const oldNext = await cold.list({
    taskId,
    source: "writes",
    limit: 1,
    cursor: firstPage.nextCursor,
  });
  assert.deepEqual(plain(oldNext.prefix), plain(firstPage.prefix));
  assert.ok(oldNext.data.every((row) => row.entryId !== prepared.entryId));
  const cancelled = (await cold.list({ taskId, source: "writes" })).data.find(
    (row) => row.entryId === prepared.entryId,
  );
  assert.equal(cancelled.state, "prepared");
  assert.ok(!ram.files.has(path.join(workspaceRoot, "cancelled.txt")));
  await assert.rejects(
    cold.list({ taskId, source: "candidate", limit: 1, cursor: firstPage.nextCursor }),
    /游标/,
  );

  // The production observer consumes original producer byte capabilities. The producer and
  // artifact writer are RAM ports here; publication/installing a real worktree is not invoked.
  const paths = ["src/from-command.txt", "src/unpublished.txt"],
    beforeBodies = ["原用户内容\n", "原二号\n"],
    afterBodies = ["原用户内容\n命令生成变化\n", "候选二号\n"];
  const treeEntry = (name, text) => ({
    path: name,
    type: "file",
    mode: "33188",
    bytes: Buffer.byteLength(text),
    sha256: sha(text),
  });
  const candidate = {
    complete: true,
    status: "clean",
    semanticRoot: workspaceRoot,
    artifactId: uuid(40),
    identity,
    sha256: sha("candidate"),
    baseSHA256: sha("base"),
    oursSHA256: sha("ours"),
    theirsSHA256: sha("theirs"),
    changedPaths: paths,
    assertCurrent: guard,
    ours: {
      entries: paths.map((p, i) => treeEntry(p, beforeBodies[i])),
      pump: async (entry, accept) => accept(Buffer.from(beforeBodies[paths.indexOf(entry.path)])),
    },
    nodes: paths.map((p, i) => treeEntry(p, afterBodies[i])),
    pump: async (node, accept) => accept(Buffer.from(afterBodies[paths.indexOf(node.path)])),
  };
  const artifactRows = [],
    review = new api.ScoutChangeReview(
      store,
      { append: async (...args) => artifactRows.push(args) },
      guard,
    );
  await review.capture(candidate);
  review.assertSettled();
  assert.equal(artifactRows.length, 2);
  const candidates = await store.list({ taskId, source: "candidate" });
  assert.equal(candidates.data.length, 2);
  assert.ok(
    candidates.data.every(
      (row) => row.state === "confirmed" && row.provenance.oursSHA256 === candidate.oursSHA256,
    ),
  );
  const fact = {
    kind: "hunt-publication",
    version: 1,
    source: "hunt-publication",
    ...identity,
    artifactId: candidate.artifactId,
    candidateSHA256: candidate.sha256,
    publicationId: "pub-one",
    actionId: "publish-action",
    fingerprint: sha("publish"),
    checkPlanSHA256: sha("check"),
    phase: "planned",
    outcome: "pending",
    resourcesClosed: false,
  };
  await review.publication(candidate, fact);
  await review.publication(candidate, {
    ...fact,
    phase: "operation-confirmed",
    outcome: "succeeded",
    resourcesClosed: true,
    operation: { path: paths[0] },
  });
  await review.publication(candidate, {
    ...fact,
    phase: "failed",
    outcome: "failed",
    resourcesClosed: true,
  });
  await assert.rejects(
    review.publication(candidate, {
      ...fact,
      publicationId: "pub-two",
      phase: "complete",
      outcome: "succeeded",
      resourcesClosed: true,
    }),
    /publication/,
  );
  await review.handoff(candidate, {
    kind: "handoff",
    target: "parent",
    targetTaskId: rootId,
    publicationId: null,
    actionId: "original-handoff",
    fingerprint: sha("handoff"),
    status: "confirmed",
    resourcesClosed: true,
  });
  const delivered = await store.list({ taskId, source: "delivered" });
  assert.ok(
    delivered.data.some(
      (row) =>
        row.path === paths[0] && row.delivery.target === "workspace" && row.state === "confirmed",
    ),
  );
  assert.ok(
    delivered.data.some(
      (row) =>
        row.path === paths[1] && row.delivery.target === "workspace" && row.state === "unknown",
    ),
  );
  assert.ok(
    !delivered.data.some(
      (row) =>
        row.path === paths[1] && row.delivery.target === "workspace" && row.state === "confirmed",
    ),
  );
  assert.equal(
    delivered.data.filter((row) => row.delivery.target === "parent" && row.state === "confirmed")
      .length,
    2,
  );

  // Actual publisher emits per-operation closure before the final publication closure.
  // The latter must neither double-count a closed path nor lose a not-yet-closed path.
  const fullIdentity = { ...identity, taskId: uuid(81) },
    fullCandidate = { ...candidate, identity: fullIdentity };
  const fullReview = new api.ScoutChangeReview(store, { append: async () => {} }, guard);
  await fullReview.capture(fullCandidate);
  const fullFact = { ...fact, taskId: fullIdentity.taskId };
  await fullReview.publication(fullCandidate, {
    ...fullFact,
    phase: "operation-confirmed",
    outcome: "succeeded",
    resourcesClosed: true,
    operation: { path: paths[0] },
  });
  await fullReview.publication(fullCandidate, {
    ...fullFact,
    phase: "operation-confirmed",
    outcome: "succeeded",
    resourcesClosed: false,
    operation: { path: paths[1] },
  });
  await fullReview.publication(fullCandidate, {
    ...fullFact,
    phase: "complete",
    outcome: "succeeded",
    resourcesClosed: true,
  });
  const fullDelivered = await store.list({ taskId: fullIdentity.taskId, source: "delivered" });
  for (const filePath of paths)
    assert.equal(
      fullDelivered.data.filter((row) => row.path === filePath && row.state === "confirmed").length,
      1,
    );

  const failureIdentity = { ...identity, taskId: uuid(80) };
  const failedObserver = new api.TaskWriteChanges(store, failureIdentity, workspaceRoot, guard);
  ram.failAppend((text) => JSON.parse(text).kind === "confirmed");
  const beforeRenames = ram.calls.filter((call) => call.kind === "RAM-rename").length;
  await api.executeWriteFile(
    { path: "audit-failure.txt", content: "已物理提交" },
    { ...ctx, changes: failedObserver },
  );
  assert.equal(
    ram.get(path.join(workspaceRoot, "audit-failure.txt")).bytes.toString(),
    "已物理提交",
  );
  assert.equal(ram.calls.filter((call) => call.kind === "RAM-rename").length, beforeRenames + 1);
  assert.match(failedObserver.observation().notice, /不要因此重复执行/);
  ram.failAppend(undefined);
  const retained = await cold.list({ taskId: failureIdentity.taskId, source: "writes" });
  assert.equal(retained.data[0].state, "prepared");
  ram.failClose();
  const failedRead = await cold.read({ taskId, entryId: initial.entryId, part: "before" });
  assert.equal(failedRead.status, "source-changed");
  assert.equal(cold.files.hasUnconfirmedClose, true);
  await cold.files.confirmFailed();
  assert.equal(cold.files.hasUnconfirmedClose, false);
  await store.drain();
  await cold.drain();
  assert.equal(ram.active.size, 0);
});

async function terminalRuntime() {
  const require = createRequire(new URL("../../cli/package.json", import.meta.url));
  const React = require("react"),
    jsx = require("react/jsx-runtime"),
    ink = path.dirname(require.resolve("ink"));
  assert.equal(require("react/package.json").version, "19.3.0");
  const [
    { default: renderToString },
    { default: Box },
    { default: Text },
    { default: stringWidth },
  ] = await Promise.all([
    import(pathToFileURL(path.join(ink, "render-to-string.js")).href),
    import(pathToFileURL(path.join(ink, "components/Box.js")).href),
    import(pathToFileURL(path.join(ink, "components/Text.js")).href),
    import(pathToFileURL(require.resolve("string-width")).href),
  ]);
  return {
    React,
    renderToString,
    stringWidth,
    ports: new Map([
      ["react", React],
      ["react/jsx-runtime", jsx],
      ["ink", { Box, Text }],
      ["string-width", { default: stringWidth }],
    ]),
  };
}

async function changeProtocol() {
  const core = await sourceGraph([
    ["taskChangeListResultSchema,taskChangeReadResultSchema", "core/context/task-change-schema"],
    ["taskHistoryKindSchema,taskHistoryReadResultSchema", "core/context/task-history-schema"],
  ]);
  const ports = new Map([
    ["@codant/core/ant", core],
    ["node:timers/promises", { setImmediate: async () => {} }],
  ]);
  const protocol = await sourceGraph(
    [
      [
        "taskChangeListParamsSchema,taskChangeListResponseSchema,taskChangeReadParamsSchema,taskChangeReadResponseSchema",
        "api/task-change-protocol",
      ],
      ["taskCatalogParamsSchema,taskHistoryParamsSchema", "api/task-history-protocol"],
    ],
    ports,
  );
  return { ...protocol, core, ports };
}

function originalTaskJournal() {
  const task = {
    id: taskId,
    rootTaskId: rootId,
    parentTaskId: rootId,
    title: "原文件任务",
    status: "completed",
    acceptance: "审查原成果",
    acceptanceMet: true,
    dependencies: [],
    createdAt: 1,
    updatedAt: 2,
    nextGeneration: 3,
  };
  const entries = [
    {
      journalSeq: 1,
      recordedAt: 1,
      schemaVersion: 1,
      command: "task.create",
      facts: [{ kind: "task.create", task }],
    },
    {
      journalSeq: 2,
      recordedAt: 2,
      schemaVersion: 1,
      command: "task.claim",
      facts: [
        { kind: "task.patch", id: taskId, set: { lease: { agentId, generation: 3, until: 10 } } },
      ],
    },
  ];
  return {
    entries,
    store: {
      get watermarks() {
        return { lastJournalSeq: entries.length };
      },
      readJournal: (start, count) => entries.slice(start - 1, start - 1 + count),
    },
  };
}

async function changeRpcApi() {
  const base = await changeProtocol();
  const { BusError } = await sourceGraph([["BusError", "core/bus/signals"]]);
  const ports = new Map([
    ...base.ports,
    ["@codant/core/ant", { ...base.core, planIdentityOf: deny, readPlanConfirmation: deny }],
    ["@codant/core/bus", { BusError, projectFacts: deny, recordSessionSubmission: deny }],
    ["@codant/core/model", { ModelBudgetProjection: deny, SessionUsageProjection: deny }],
  ]);
  return {
    ...base,
    ...(await sourceGraph(
      [
        ["TaskQuerySource", "api/task-query-source"],
        ["TaskQuery", "api/task-query"],
        ["TaskQueryRequests", "api/task-query-rpc"],
        ["createTaskChangeClient", "api/task-change-client"],
        ["ConnectionProtocol", "api/protocol-initialization"],
        ["negotiateSessionProtocol", "api/session-handshake"],
      ],
      ports,
      { atob },
    )),
    ports,
  };
}

function changeRpc(api, source, enabled = true) {
  const replies = new Map(),
    pending = new Set(),
    calls = [];
  let serial = 0,
    alive = true;
  const fail = (id, code, message) => {
    const reply = replies.get(id);
    assert.ok(reply);
    replies.delete(id);
    reply.reject(Object.assign(new Error(message), { code }));
  };
  const send = (frame) => {
    const reply = replies.get(frame.id);
    assert.ok(reply);
    replies.delete(frame.id);
    reply.resolve(frame.result);
    return true;
  };
  const queries = new api.TaskQuery(source);
  const protocol = new api.ConnectionProtocol({
    instanceId: "ram-changes-daemon",
    available: () => ({
      runtime: true,
      history: true,
      submission: true,
      queries: true,
      shutdown: false,
      permissionCeiling: true,
      inputQueue: true,
      modelCapacity: false,
      taskHistory: queries.historySupported,
      taskChanges: enabled && queries.changesSupported,
    }),
    connectApprovals() {},
    onInitialized() {},
    send,
    fail,
    failOperation: (id, error) => fail(id, error.code ?? -32000, error.message),
  });
  const rpc = new api.TaskQueryRequests({
    queries,
    get protocolVersion() {
      return protocol.legacyVersion;
    },
    get taskChangesEnabled() {
      return protocol.taskChangesEnabled;
    },
    get taskHistoryEnabled() {
      return protocol.taskHistoryEnabled;
    },
    alive: () => alive,
    run(operation, onFailure) {
      const job = Promise.resolve().then(operation).catch(onFailure);
      pending.add(job);
      void job.then(() => pending.delete(job));
    },
    send,
    fail,
    failOperation: (id, error) => fail(id, error.code ?? -32000, error.message),
  });
  const call = (method, params) => {
    const id = `changes-rpc-${++serial}`,
      reply = deferred();
    replies.set(id, reply);
    calls.push({ method, params });
    if (method === "daemon/initialize") protocol.initialize(id, params);
    else assert.equal(rpc.handle(id, method, params), true);
    return reply.promise;
  };
  return {
    rpc,
    protocol,
    calls,
    call,
    async dispose() {
      alive = false;
      await rpc.dispose();
      await Promise.all([...pending]);
      assert.equal(replies.size, 0);
    },
  };
}

test("C: actual changes RPC and client bind journal ownership and retain independent capabilities during opt-in fallback", async () => {
  const api = await changeRpcApi(),
    f = changeFixture(),
    journal = originalTaskJournal(),
    reads = [];
  let held,
    capturedSignal,
    foreignGeneration = false;
  // The store IO is an explicit RAM port here; B exercises the real append-only store.
  const source = new api.TaskQuerySource({
    store: journal.store,
    scheduler: deny,
    live: () => ({ source: "cold-unknown", observedAt: 1, owned: false }),
    readTaskHistory: deny,
    changes: {
      list: async (input) => {
        reads.push(input);
        const result = plain(f.list);
        if (foreignGeneration) result.data[0].identity.generation = 4;
        return result;
      },
      read: async (input, signal) => {
        capturedSignal = signal;
        reads.push(input);
        if (held) await held.promise;
        return f.read(input.part);
      },
    },
  });
  const host = changeRpc(api, source);
  const negotiate = (target) =>
    api.negotiateSessionProtocol(
      { call: target.call },
      () => true,
      (error) => error.code === -32001,
      { isInvalidInitializeParams: (error) => error.code === -32602 },
    );
  const capabilities = await negotiate(host);
  assert.equal(capabilities.supportsTaskChanges, true);
  assert.equal(capabilities.supportsTaskHistory, true);
  assert.equal(capabilities.supportsModelCapacity, false);
  assert.equal(host.calls[0].params.requestTaskChanges, true);
  const client = api.createTaskChangeClient({
    call: host.call,
    supported: capabilities.supportsTaskChanges,
    isCurrent: () => true,
  });
  const listed = await client.list({ taskId, generation: 3, turnId: "task-3" });
  assert.equal(listed.rootTaskId, rootId);
  assert.equal(listed.journal.throughSeq, 2);
  assert.equal(listed.data[0].entryId, f.row.entryId);
  const body = await client.read({ taskId, entryId: f.row.entryId, part: "before" });
  assert.equal(body.body, f.before);
  const beforeUnknown = reads.length;
  assert.equal((await client.list({ taskId: uuid(99) })).status, "missing");
  assert.equal(reads.length, beforeUnknown);
  await assert.rejects(
    host.call("task/changeRead", {
      taskId,
      entryId: f.row.entryId,
      part: "after",
      path: "outside.txt",
    }),
  );
  foreignGeneration = true;
  await assert.rejects(client.list({ taskId }));
  foreignGeneration = false;
  const old = changeRpc(api, source, false),
    older = await negotiate(old);
  assert.equal(older.supportsTaskChanges, false);
  assert.equal(
    older.supportsTaskHistory,
    true,
    "unsupported changes does not discard available history",
  );
  await assert.rejects(old.call("task/changeList", { taskId }), (error) => error.code === -32601);
  const unsupported = api.createTaskChangeClient({
    call: deny,
    supported: false,
    isCurrent: () => true,
  });
  await assert.rejects(unsupported.list({ taskId }), /协商/);
  const delay = deferred();
  let current = true;
  const stale = api.createTaskChangeClient({
    call: async () => delay.promise,
    supported: true,
    isCurrent: () => current,
  });
  const awaiting = stale.list({ taskId });
  current = false;
  delay.resolve(listed);
  await assert.rejects(awaiting, /连接已变化/);
  const bad = api.createTaskChangeClient({
    call: async () => ({ ...body, entryId: uuid(99) }),
    supported: true,
    isCurrent: () => true,
  });
  await assert.rejects(bad.read({ taskId, entryId: f.row.entryId, part: "before" }), /身份/);
  held = deferred();
  capturedSignal = undefined;
  const pending = client.read({ taskId, entryId: f.row.entryId, part: "after" });
  await until(() => capturedSignal !== undefined);
  await host.rpc.dispose();
  assert.equal(capturedSignal.aborted, true);
  held.resolve();
  await assert.rejects(pending);
  await host.dispose();
  await old.dispose();
});

test("D: actual CLI and Ink consumers expose file statistics and preserve task-to-diff-to-source navigation", async (t) => {
  const protocol = await changeProtocol(),
    workspace = await workspaceApi(),
    terminal = await terminalRuntime();
  const f = changeFixture(),
    second = changeFixture(21);
  second.row.path = "src/selected.txt";
  const journal = {
    source: "task-store-journal",
    version: 1,
    throughSeq: 2,
    fingerprint: sha("RAM-journal"),
  };
  const wire = (value) => ({ ...value, rootTaskId: rootId, journal });
  const list = (params) => {
    const source = params.source ?? "writes";
    const data = [f.row, second.row].map((row) => ({
      ...row,
      source,
      ...(source !== "delivered"
        ? {}
        : {
            delivery: {
              kind: "handoff",
              target: "parent",
              targetTaskId: rootId,
              publicationId: null,
              actionId: "original-handoff",
              fingerprint: sha("handoff"),
              status: "confirmed",
              resourcesClosed: true,
            },
          }),
    }));
    return protocol.taskChangeListResponseSchema.parse(
      wire({
        ...f.list,
        data,
        coverage:
          source === "writes"
            ? "file-tools-only"
            : source === "candidate"
              ? "candidate-tree"
              : "delivery-facts",
      }),
    );
  };
  const read = (params) =>
    protocol.taskChangeReadResponseSchema.parse(
      wire((params.entryId === second.row.entryId ? second : f).read(params.part)),
    );
  const requests = [],
    output = [],
    stdout = new EventEmitter();
  stdout.write = (text, callback) => {
    output.push(text);
    callback?.();
    return true;
  };
  const ports = new Map([
    ...terminal.ports,
    ["@codant/api/task-change-protocol", protocol],
    ["@codant/api/task-history-protocol", protocol],
    ["@codant/api/workspace-diff-stats", workspace],
    ["@codant/api/workspace-diff-decoder", workspace],
    [
      "@codant/api/protocol",
      {
        taskListParamsSchema: { parse: deny },
        taskInspectParamsSchema: { parse: deny },
        taskEvidenceParamsSchema: { parse: deny },
      },
    ],
    [
      "@codant/api/hunt-artifact-protocol",
      {
        taskArtifactListParamsSchema: { parse: deny },
        taskArtifactReadParamsSchema: { parse: deny },
      },
    ],
    [
      "@codant/api/client",
      {
        requestTask: deny,
        requestTaskQuery: deny,
        requestHuntQuery: deny,
        requestTaskHistoryQuery: deny,
        requestTaskChangeQuery: async (method, params) => {
          requests.push({ method, params });
          return method === "task/changeList" ? list(params) : read(params);
        },
      },
    ],
    [sourceUrl("cli/daemon-spawn"), { ensureDaemon: async () => ({ status: "running", pid: 1 }) }],
  ]);
  const api = await sourceGraph(
    [
      ["runTaskCommand", "cli/task"],
      ["parseTaskChangeArgs", "cli/task-change-args"],
      ["TaskChangeBrowser", "cli/tui/task-change-browser"],
      ["taskChangeOverlay", "cli/tui/task-change-view"],
      ["TuiView,fitScreenModel", "cli/tui/view"],
      ["computeLayout", "cli/tui/layout"],
    ],
    ports,
    { process: { env: {}, stdout }, atob, btoa },
  );
  await api.runTaskCommand(["changes", taskId, "--turn", "task-3", "--generation", "3"]);
  await api.runTaskCommand(["change", taskId, f.row.entryId, "--part", "before"]);
  assert.deepEqual(plain(requests), [
    { method: "task/changeList", params: { taskId, turnId: "task-3", generation: 3 } },
    { method: "task/changeRead", params: { taskId, entryId: f.row.entryId, part: "before" } },
  ]);
  assert.match(output.join(""), /用户已有内容/);
  assert.equal(stdout.eventNames().length, 0);
  assert.throws(() => api.parseTaskChangeArgs(["changes", taskId, "--generation", "0"]));
  assert.throws(() =>
    api.parseTaskChangeArgs([
      "change",
      taskId,
      f.row.entryId,
      "--part",
      "after",
      "--part",
      "before",
    ]),
  );
  const browser = new api.TaskChangeBrowser(
    { changeList: async (params) => list(params), changeRead: async (params) => read(params) },
    () => {},
  );
  await browser.open({ method: "task/changeList", params: { taskId } });
  browser.handleKey("", { downArrow: true });
  assert.equal(browser.state.selection, 1);
  await browser.enter();
  assert.equal(browser.state.page.params.part, "diff");
  assert.match(browser.state.page.result.body, /\+新增🙂/);
  await browser.enter("before");
  assert.equal(browser.state.page.result.body, f.before);
  browser.back();
  assert.equal(browser.state.page.params.part, "diff");
  await browser.enter("after");
  const saved = browser.state;
  browser.back();
  browser.back();
  assert.equal(browser.state.selection, 1);
  assert.equal(browser.selected().entryId, second.row.entryId);
  await browser.filter("delivered", "turn");
  assert.equal(browser.state.page.params.turnId, "task-3");
  const delivered = api.taskChangeOverlay(browser.state, 120, 200).lines.join("\n");
  assert.match(delivered, /父任务/);
  assert.ok(!delivered.includes("用户工作区 · confirmed"));
  const original = browser.state.page;
  browser.disconnected();
  assert.equal(browser.state.page, original);
  assert.equal(browser.state.phase, "disconnected");
  browser.close();
  const decoder = new workspace.WorkspaceDiffDecoder(),
    page = diffPage(workspaceFixture());
  const records = await decoder.accept(page);
  const workspaceState = {
    revision: 1,
    open: true,
    phase: "ready",
    path: undefined,
    snapshot: page,
    scope: { workspaceRoot },
    records,
    view: "worktree",
    selected: 0,
    detail: false,
    scroll: 0,
    pages: 1,
    finished: true,
    retained: false,
  };
  for (const [columns, rows] of [
    [120, 50],
    [40, 18],
  ]) {
    const common = {
      layout: api.computeLayout({ columns, rows, hasMessages: false }),
      ascii: true,
      accent: undefined,
      brandFrame: 0,
      cwd: "RAM",
      version: "fixture",
      probe: { status: "ok" },
      messages: [],
      messageScroll: 0,
      draftLines: [{ text: "" }],
      cursorVisual: { row: 0, column: 0 },
      pasteMode: false,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      memoryOpen: false,
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      swarmOpen: true,
      exitConfirm: false,
      screenReader: false,
      approval: undefined,
    };
    const full = api.taskChangeOverlay(saved, columns, 200).lines;
    const offset = full.join("").indexOf("新增🙂");
    assert.ok(offset >= 0);
    let body = 0,
      consumed = 0;
    while (body < full.length && consumed + full[body].length <= offset)
      consumed += full[body++].length;
    for (const [label, overlay, expected] of [
      [
        "task original source",
        { taskChanges: { ...saved, scroll: Math.max(0, body - 3) } },
        /新增🙂/,
      ],
      [
        "workspace statistics",
        { workspaceDiff: workspaceState, swarmOpen: false },
        /\+3\s*\/\s*-2/,
      ],
    ]) {
      const rendered = terminal.renderToString(
        terminal.React.createElement(api.TuiView, {
          model: api.fitScreenModel({ ...common, ...overlay }),
        }),
        { columns },
      );
      assert.ok(rendered.split("\n").length <= rows - 1);
      assert.ok(rendered.split("\n").every((line) => terminal.stringWidth(line) <= columns));
      assert.match(rendered.replace(/\n/g, ""), expected);
      t.diagnostic(`Actual ${label} ${columns}x${rows}:\n${rendered}`);
    }
  }
});

test.after(() => {
  console.log("# DDD38 source-inputs " + JSON.stringify(inventory().sources));
  console.log("# DDD38 RAM/pure ports " + JSON.stringify(inventory().ports));
});
