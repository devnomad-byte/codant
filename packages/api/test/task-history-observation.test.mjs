// DDD37 finite integration fixture; ROOT executes only after reviewing all imported sources.
// The TaskStore journal, FileHandles, transport and stdout below are RAM ports. Product
// sources are read-only. No native daemon, model, tool, file mutation or cleanup is invoked.
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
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
const sha = (text) => createHash("sha256").update(text).digest("hex");
const rootId = uuid(1),
  childId = uuid(2),
  agentId = "ram-original-agent";
const taskDirectory = path.resolve("RAM-task-history");

// The actual query source validates and reprojects these original-style facts. RAM never
// substitutes the catalog/filter/cursor algorithms, which are loaded from production.
function journalFixture() {
  const entries = [];
  const append = (facts, command = "task.create") => {
    entries.push({
      journalSeq: entries.length + 1,
      recordedAt: 1000 + entries.length,
      command,
      schemaVersion: 1,
      facts: plain(facts),
    });
  };
  const task = (id, title, status = "pending", parentTaskId, rootTaskId = id) => ({
    id,
    rootTaskId,
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    title,
    status,
    acceptance: "保留原历史",
    dependencies: [],
    acceptanceMet: status === "completed",
    createdAt: 1000 + entries.length,
    updatedAt: 1000 + entries.length,
    nextGeneration: 0,
  });
  const create = (...args) => {
    const card = task(...args);
    append([{ kind: "task.create", task: card }]);
    return card;
  };
  return {
    entries,
    append,
    create,
    store: {
      get watermarks() {
        return { lastJournalSeq: entries.length };
      },
      readJournal: (start, count) => entries.slice(start - 1, start - 1 + count),
    },
  };
}

// All reader descriptors retain the original RAM inode. Path replacement cannot update a
// descriptor behind the product reader's source checks; close failures remain observable.
function ramHistoryFiles() {
  const files = new Map(),
    active = new Set(),
    opened = [];
  let nextInode = 1n,
    closeFailures = 0,
    readCount = 0,
    onRead;
  const missing = () => Object.assign(new Error("RAM history missing"), { code: "ENOENT" });
  const put = (file, text) => {
    const item = {
      bytes: Buffer.isBuffer(text) ? Buffer.from(text) : Buffer.from(text, "utf8"),
      ino: nextInode++,
      stamp: 1n,
    };
    files.set(path.resolve(file), item);
    return item;
  };
  const info = (item) => ({
    dev: 1n,
    ino: item.ino,
    size: BigInt(item.bytes.length),
    mtimeNs: item.stamp,
    ctimeNs: item.stamp,
    mtimeMs: item.stamp / 1_000_000n,
    ctimeMs: item.stamp / 1_000_000n,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  });
  const lookup = (file) => {
    const item = files.get(path.resolve(file));
    if (!item) throw missing();
    return item;
  };
  const fs = {
    lstat: async (file) =>
      path.resolve(file) === path.join(taskDirectory, "views")
        ? { isDirectory: () => true, isSymbolicLink: () => false }
        : info(lookup(file)),
    realpath: async (file) => path.resolve(file),
    open: async (file, mode) => {
      assert.equal(mode, "r", "history browsing only opens read descriptors");
      const item = lookup(file);
      const handle = {
        stat: async () => info(item),
        read: async (target, offset, length, position) => {
          assert.ok(active.has(handle), "same descriptor still owned");
          assert.ok(length <= 8192, "each production read is bounded to 8KiB");
          readCount++;
          const callback = onRead;
          onRead = undefined;
          callback?.();
          const bytesRead = Math.min(length, Math.max(0, item.bytes.length - position));
          item.bytes.copy(target, offset, position, position + bytesRead);
          return { bytesRead };
        },
        close: async () => {
          if (closeFailures > 0) {
            closeFailures--;
            throw new Error("RAM original close unconfirmed");
          }
          active.delete(handle);
        },
        writeFile: deny,
        write: deny,
        sync: deny,
      };
      active.add(handle);
      opened.push(path.resolve(file));
      return handle;
    },
  };
  return {
    files,
    active,
    opened,
    fs,
    put,
    append(file, text) {
      const item = lookup(file);
      item.bytes = Buffer.concat([item.bytes, Buffer.from(text)]);
      item.stamp++;
    },
    failClose(count = 1) {
      closeFailures = count;
    },
    nextRead(callback) {
      onRead = callback;
    },
    get readCount() {
      return readCount;
    },
  };
}

async function historyProtocol() {
  const core = await sourceGraph(
    [
      ["taskHistoryKindSchema,taskHistoryReadResultSchema", "core/context/task-history-schema"],
      ["TaskHistoryEncodedPathRedactor", "core/ant/task-history-encoded-path"],
    ],
    corePorts(),
  );
  const ports = new Map([
    ["@codant/core/ant", core],
    ["node:timers/promises", { setImmediate: async () => {} }],
  ]);
  const protocol = await sourceGraph(
    [
      [
        "taskCatalogParamsSchema,taskCatalogResponseSchema,taskHistoryParamsSchema,taskHistoryResponseSchema",
        "api/task-history-protocol",
      ],
    ],
    ports,
  );
  return { ...protocol, core, ports };
}

async function queryApi() {
  const protocol = await historyProtocol();
  return {
    ...(await sourceGraph(
      [
        ["TaskQuerySource", "api/task-query-source"],
        ["queryTaskCatalog", "api/task-catalog-query"],
      ],
      protocol.ports,
    )),
    ...protocol,
  };
}

function querySource(api, fixture) {
  return new api.TaskQuerySource({
    store: fixture.store,
    scheduler: deny,
    live: () => ({ source: "cold-unknown", observedAt: 1000, owned: false }),
  });
}

test("A: actual persistent catalog and tree preserve filters and cursor identity across cold reconstruction", async () => {
  const api = await queryApi(),
    f = journalFixture();
  f.create(rootId, "原蚁群进行中", "running");
  f.create(childId, "工具步骤失败", "failed", rootId, rootId);
  f.create(uuid(3), "子任务完成", "completed", rootId, rootId);
  f.create(uuid(4), "旧蚁群完成", "completed");
  f.create(uuid(5), "旧蚁群失败", "failed");
  f.create(uuid(6), "旧蚁群取消", "cancelled");
  const source = querySource(api, f);
  const first = api.taskCatalogResponseSchema.parse(
    await api.queryTaskCatalog(source, { limit: 1 }, "catalog"),
  );
  assert.equal(first.status, "found");
  assert.equal(first.data.length, 1);
  assert.ok(first.nextCursor);
  const captured = first.throughSeq,
    originalCursor = first.nextCursor;
  f.create(uuid(7), "查询后的新蚁群", "pending");
  const rows = [...first.data];
  let cursor = originalCursor;
  for (let page = 0; cursor !== undefined && page < 10; page++) {
    const next = await api.queryTaskCatalog(
      querySource(api, f),
      { limit: 1, cursor },
      "cold-catalog",
    );
    assert.equal(next.throughSeq, captured, "new client reads original fixed prefix");
    rows.push(...next.data);
    cursor = next.nextCursor;
  }
  assert.equal(cursor, undefined);
  assert.deepEqual(rows.map((row) => row.id).sort(), [rootId, uuid(4), uuid(5), uuid(6)].sort());
  assert.ok(rows.every((row) => row.live.source === "cold-unknown" && !row.live.owned));
  const children = await api.queryTaskCatalog(
    source,
    { rootTaskId: rootId, parentTaskId: rootId },
    "children",
  );
  assert.deepEqual(children.data.map((row) => row.id).sort(), [childId, uuid(3)]);
  assert.ok(children.data.every((row) => row.rootTaskId === rootId && row.parentTaskId === rootId));
  const failed = await api.queryTaskCatalog(
    source,
    { status: "failed", query: "旧蚁群" },
    "filter",
  );
  assert.deepEqual(
    failed.data.map((row) => row.id),
    [uuid(5)],
  );
  const empty = await api.queryTaskCatalog(source, { query: "没有匹配标题" }, "empty");
  assert.equal(empty.status, "found");
  assert.equal(empty.data.length, 0);
  assert.equal(empty.complete, true);
  await assert.rejects(
    api.queryTaskCatalog(
      source,
      { cursor: originalCursor, status: "failed", limit: 1 },
      "changed-filter",
    ),
  );
  await assert.rejects(api.queryTaskCatalog(source, { rootTaskId: uuid(9000) }, "unknown-root"));
  const abort = new AbortController();
  abort.abort(new Error("RAM reader cancelled"));
  await assert.rejects(api.queryTaskCatalog(source, {}, "cancelled-query", abort.signal));
  f.entries[0].facts[0].task.title = "RAM original prefix replaced";
  await assert.rejects(
    api.queryTaskCatalog(
      querySource(api, f),
      { cursor: originalCursor, limit: 1 },
      "replaced-source",
    ),
  );
});

async function readerApi(ram) {
  const require = createRequire(new URL("../../core/package.json", import.meta.url));
  // These two installed parser entrypoints contain only synchronous JSON/sequence logic;
  // no Node streams are constructed and no filesystem/network functions are exported.
  const [parser, definitions] = await Promise.all([
    import(pathToFileURL(require.resolve("stream-json/core/parser.js")).href),
    import(pathToFileURL(require.resolve("stream-chain/defs.js")).href),
  ]);
  const ports = corePorts(ram.fs);
  ports.set("node:crypto", {
    createHash,
    createHmac,
    randomUUID,
    randomBytes: (size) => {
      assert.equal(size, 32, "only the in-memory tool continuation key is initialized");
      return Buffer.alloc(size, 0x37);
    },
  });
  ports.set("stream-json/core/parser.js", { jsonParser: parser.jsonParser });
  ports.set("stream-chain/defs.js", {
    none: definitions.none,
    getManyValues: definitions.getManyValues,
  });
  ports.set("node:timers/promises", { setImmediate: async () => {} });
  return sourceGraph(
    [
      ["TaskHistoryReader", "core/ant/task-history-reader"],
      ["ModelViewFiles", "core/ant/model-view"],
      ["taskHistoryReadResultSchema", "core/context/task-history-schema"],
    ],
    ports,
  );
}

test("B: actual bounded raw reader reconstructs cold pages, proves original identity and retains failed descriptor ownership", async () => {
  const ram = ramHistoryFiles(),
    api = await readerApi(ram),
    owner = new api.ModelViewFiles();
  const input = { taskId: childId, rootTaskId: rootId, kind: "all", source: "raw" };
  const file = path.join(taskDirectory, `${childId}.jsonl`);
  const record = (n, content, extra = {}) => ({
    content,
    role: "assistant",
    version: 1,
    source: "worker-task-history",
    taskId: childId,
    rootTaskId: rootId,
    agentId,
    generation: 3,
    recordId: uuid(n),
    envelope: { id: uuid(n), secretInternal: "NEVER_PUBLIC_ENVELOPE" },
    ...extra,
  });
  const line = (value) => JSON.stringify(value) + "\n";
  // Host identity appears after the large content. The first metadata-only page must not
  // publish any body until that complete original line is validated, even on cold readers.
  const body = "x".repeat(140000) + " token = \t fixture-secret-value \n🙂原文尾端";
  ram.put(
    file,
    line(
      record(10, body, {
        observation: { reasoning: "可公开推理摘要" },
        toolCalls: [{ callId: "call-1", name: "read_file", arguments: '{"path":"fixture.txt"}' }],
      }),
    ) +
      line(record(11, "工具结果", { role: "tool", toolCallId: "call-1" })) +
      line(record(12, "同级消息", { role: "user" })) +
      line({
        version: 1,
        source: "worker-task-context",
        taskId: childId,
        rootTaskId: rootId,
        agentId,
        generation: 3,
        name: "codant_task_context",
        status: "failed",
        reason: "压缩重试耗尽，原文保留",
      }),
  );
  const first = api.taskHistoryReadResultSchema.parse(
    await new api.TaskHistoryReader(owner).read(taskDirectory, input),
  );
  assert.equal(first.data.length, 0);
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
  const originalCursor = first.nextCursor,
    captured = first.capturedBytes,
    hash = first.sourceSHA256;
  ram.append(file, line(record(15, "LATER_APPEND_NOT_CAPTURED")));
  const parts = [...first.data];
  let cursor = first.nextCursor,
    pages = 0;
  while (cursor !== undefined && pages++ < 80) {
    const page = api.taskHistoryReadResultSchema.parse(
      await new api.TaskHistoryReader(owner).read(taskDirectory, { ...input, cursor }),
    );
    assert.equal(page.capturedBytes, captured);
    assert.equal(page.sourceSHA256, hash);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 32 * 1024);
    assert.ok(
      !page.data.some((part) => /[\uD800-\uDBFF]$/u.test(part.text)),
      "UTF16 pairs stay intact",
    );
    parts.push(...page.data);
    cursor = page.nextCursor;
    assert.equal(ram.active.size, 0, "every page releases its read-only descriptor");
  }
  assert.equal(cursor, undefined, "bounded cold traversal completes");
  const content = parts.filter((part) => part.recordId === uuid(10) && part.field === "content");
  let offset = 0;
  for (const part of content) {
    assert.equal(part.textOffset, offset);
    offset += part.text.length;
  }
  const reconstructed = content.map((part) => part.text).join("");
  assert.ok(reconstructed.startsWith("x".repeat(140000)));
  assert.ok(reconstructed.endsWith("🙂原文尾端"));
  assert.match(reconstructed, /REDACTED_SECRET/);
  assert.ok(!reconstructed.includes("fixture-secret-value"));
  assert.ok(parts.some((part) => part.kind === "tool" && part.field === "toolCalls.0.arguments"));
  assert.ok(parts.some((part) => part.kind === "tool" && part.text === "工具结果"));
  assert.ok(parts.some((part) => part.kind === "message" && part.text === "同级消息"));
  assert.ok(parts.some((part) => part.kind === "compact" && part.status === "failed"));
  assert.ok(!JSON.stringify(parts).includes("NEVER_PUBLIC_ENVELOPE"));
  assert.ok(!JSON.stringify(parts).includes("LATER_APPEND_NOT_CAPTURED"));
  ram.put(file, line(record(16, "替换后的来源")));
  assert.equal(
    (
      await new api.TaskHistoryReader(owner).read(taskDirectory, {
        ...input,
        cursor: originalCursor,
      })
    ).state,
    "source-changed",
  );

  ram.put(
    file,
    line(record(17, "WRONG_TASK_PRIVATE", { taskId: uuid(99) })) +
      JSON.stringify(record(18, "UNCONFIRMED_TAIL")),
  );
  const notices = await new api.TaskHistoryReader(owner).read(taskDirectory, input);
  assert.equal(notices.data.length, 2);
  assert.ok(notices.data.every((part) => part.kind === "notice"));
  assert.ok(!JSON.stringify(notices.data).includes("PRIVATE"));
  assert.ok(!JSON.stringify(notices.data).includes("UNCONFIRMED_TAIL"));
  const sessionId = "original-session";
  ram.put(
    path.join(taskDirectory, `${sessionId}.jsonl`),
    line(record(20, "当前轮会话正文", { source: "session-task-history", sessionId })) +
      line(
        record(21, "OTHER_SESSION_TASK", {
          source: "session-task-history",
          sessionId,
          taskId: uuid(3),
        }),
      ) +
      line({ role: "assistant", content: "LEGACY_UNBOUND_BODY" }),
  );
  const session = await new api.TaskHistoryReader(owner).read(
    taskDirectory,
    input,
    undefined,
    sessionId,
  );
  assert.equal(session.scope, "session-wide");
  assert.ok(session.data.some((part) => part.text === "当前轮会话正文"));
  assert.ok(session.data.some((part) => part.kind === "notice"));
  assert.ok(!JSON.stringify(session.data).includes("OTHER_SESSION_TASK"));
  assert.ok(!JSON.stringify(session.data).includes("LEGACY_UNBOUND_BODY"));

  const viewId = uuid(30),
    contextSource = {
      taskId: childId,
      rootTaskId: rootId,
      agentId,
      generation: 3,
      rawCount: 2,
      lastRecordId: uuid(12),
      sourceSnapshot: `${childId}.arc-1.jsonl`,
    };
  const view = {
    version: 1,
    kind: "codant-task-context-view",
    viewId,
    source: contextSource,
    inputHash: "a".repeat(64),
    hashAlgorithm: "sha256-json-v1",
    createdAt: 1,
    summary: "原压缩摘要",
    modelUsed: "fixture-model",
    keptRecordIds: [uuid(12)],
    beforeTokens: 200,
    afterTokens: 50,
  };
  const viewText = JSON.stringify(view),
    viewName = `${childId}.${viewId}.json`;
  ram.put(path.join(taskDirectory, "views", viewName), viewText);
  ram.put(
    file,
    line({
      version: 1,
      source: "worker-task-context",
      taskId: childId,
      rootTaskId: rootId,
      agentId,
      generation: 3,
      name: "codant_task_context",
      status: "adopted",
      viewId,
      contextSource,
      reference: {
        file: viewName,
        bytes: Buffer.byteLength(viewText),
        hash: sha(viewText),
        hashAlgorithm: "sha256-utf8-v1",
      },
    }),
  );
  const viewInput = { ...input, source: "context-view", viewId };
  const restored = await new api.TaskHistoryReader(owner).read(taskDirectory, viewInput);
  assert.equal(restored.data[0].text, "原压缩摘要");
  const beforeUnknownView = ram.opened.length;
  assert.equal(
    (await new api.TaskHistoryReader(owner).read(taskDirectory, { ...viewInput, viewId: uuid(31) }))
      .state,
    "missing",
  );
  const unknownViewReads = ram.opened.slice(beforeUnknownView);
  assert.ok(unknownViewReads.length > 0);
  assert.ok(
    unknownViewReads.every((openedPath) => openedPath === path.resolve(file)),
    "unknown view opens only original raw history, never a guessed view file",
  );
  assert.equal(ram.active.size, 0);
  assert.equal(owner.hasUnconfirmedClose, false);
  ram.put(
    path.join(taskDirectory, "views", viewName),
    viewText.replace("原压缩摘要", "假压缩摘要"),
  );
  await assert.rejects(new api.TaskHistoryReader(owner).read(taskDirectory, viewInput), /hash/);
  assert.equal(ram.active.size, 0);

  ram.put(file, line(record(40, "关闭失败仍归原 owner")));
  ram.nextRead(() => ram.failClose());
  await assert.rejects(new api.TaskHistoryReader(owner).read(taskDirectory, input), (error) => {
    assert.equal(error.name, "AggregateError");
    assert.equal(error.message, "原历史句柄关闭未确认");
    assert.ok(Array.isArray(error.errors));
    assert.equal(error.errors.length, 1);
    assert.equal(error.errors[0].message, "RAM original close unconfirmed");
    return true;
  });
  assert.equal(owner.hasUnconfirmedCloseFor(childId), true);
  assert.equal(ram.active.size, 1);
  assert.equal((await owner.drain()).length, 0);
  assert.equal(owner.hasUnconfirmedClose, false);
  assert.equal(ram.active.size, 0);
  const abort = new AbortController();
  ram.nextRead(() => abort.abort(new Error("RAM read cancelled")));
  await assert.rejects(new api.TaskHistoryReader(owner).read(taskDirectory, input, abort.signal));
  assert.equal(ram.active.size, 0);
  assert.equal(owner.hasUnconfirmedClose, false);
});

test("B2: actual context-view reader skips an invalid UTF-8 line and only opens an intact adopted reference", async () => {
  const ram = ramHistoryFiles(),
    api = await readerApi(ram),
    owner = new api.ModelViewFiles(),
    viewId = uuid(71);
  const input = {
    taskId: childId,
    rootTaskId: rootId,
    kind: "all",
    source: "context-view",
    viewId,
  };
  const raw = path.join(taskDirectory, `${childId}.jsonl`);
  const viewName = `${childId}.${viewId}.json`;
  const viewPath = path.join(taskDirectory, "views", viewName);
  const contextSource = {
    taskId: childId,
    rootTaskId: rootId,
    agentId,
    generation: 3,
    rawCount: 1,
    lastRecordId: uuid(72),
    sourceSnapshot: `${childId}.arc-1.jsonl`,
  };
  const viewText = JSON.stringify({
    version: 1,
    kind: "codant-task-context-view",
    viewId,
    source: contextSource,
    inputHash: "a".repeat(64),
    hashAlgorithm: "sha256-json-v1",
    createdAt: 1,
    summary: "原压缩摘要",
    modelUsed: "fixture-model",
    keptRecordIds: [contextSource.lastRecordId],
    beforeTokens: 200,
    afterTokens: 50,
  });
  const marker = `${JSON.stringify({
    version: 1,
    source: "worker-task-context",
    taskId: childId,
    rootTaskId: rootId,
    agentId,
    generation: 3,
    name: "codant_task_context",
    status: "adopted",
    viewId,
    contextSource,
    reference: {
      file: viewName,
      bytes: Buffer.byteLength(viewText),
      hash: sha(viewText),
      hashAlgorithm: "sha256-utf8-v1",
    },
  })}\n`;
  const prefix = Buffer.from('{"unrelated":true}\n');
  const brokenStart = Buffer.from('{"content":"');
  const corrupted = Buffer.concat([
    prefix,
    brokenStart,
    Buffer.alloc(8191 - prefix.length - brokenStart.length, 0x78),
    Buffer.from([0xe2, 0x28, 0xa1]),
    Buffer.from('"}\n'),
  ]);
  assert.equal(corrupted[8191], 0xe2, "the malformed UTF-8 sequence crosses the read boundary");
  assert.equal(corrupted[8192], 0x28);
  const source = Buffer.concat([corrupted, Buffer.from(marker)]);
  const read = async () =>
    api.taskHistoryReadResultSchema.parse(
      await new api.TaskHistoryReader(owner).read(taskDirectory, input),
    );
  const onlyRawOpened = (since) => {
    const opened = ram.opened.slice(since);
    assert.ok(opened.length > 0 && opened.every((file) => file === raw));
  };
  ram.put(viewPath, viewText);
  ram.put(raw, source);
  const restored = await read();
  assert.equal(restored.state, "readable");
  assert.equal(restored.data[0].text, "原压缩摘要");
  assert.equal(restored.data[0].viewId, viewId);
  assert.match(restored.reason, /无效 UTF-8/u);
  assert.ok(
    restored.reason.includes(String(prefix.length)),
    "first corrupt record byte offset is reported",
  );
  assert.equal(restored.capturedBytes, source.length);
  assert.equal(restored.sourceSHA256, sha(source));
  assert.equal(restored.complete, true);
  assert.equal(restored.nextCursor, undefined);
  assert.deepEqual(ram.files.get(raw).bytes, source);

  const terminal = await terminalRuntime();
  const { taskHistoryOverlay } = await sourceGraph(
    [["taskHistoryOverlay", "cli/tui/task-history-view"]],
    terminal.ports,
  );
  const overlay = taskHistoryOverlay(
    {
      page: {
        method: "task/history",
        params: input,
        result: { ...visibleHistory(), history: restored },
      },
      scroll: 0,
      viewSelection: 0,
      liveMode: false,
    },
    96,
    24,
  );
  const frame = terminal.renderToString(
    terminal.React.createElement(terminal.ports.get("ink").Text, null, overlay.lines.join("\n")),
    { columns: 96 },
  );
  assert.equal(
    frame.split("\n").find((line) => line.includes("无效 UTF-8")),
    `原 Task 历史含无效 UTF-8 记录，首处字节偏移 ${prefix.length}。`,
  );
  assert.match(frame, /原压缩摘要/u);

  ram.put(raw, corrupted);
  let opened = ram.opened.length;
  const missing = await read();
  assert.equal(missing.state, "missing");
  assert.match(missing.reason, /未确认/u);
  assert.equal(missing.data.length, 0);
  onlyRawOpened(opened);

  ram.put(raw, marker.slice(0, -1));
  opened = ram.opened.length;
  const partial = await read();
  assert.equal(partial.state, "missing");
  assert.match(partial.reason, /最后一行/u);
  onlyRawOpened(opened);

  ram.put(raw, Buffer.concat([source, Buffer.from(marker)]));
  opened = ram.opened.length;
  await assert.rejects(read(), /引用重复或身份不符/u);
  onlyRawOpened(opened);

  ram.put(raw, source);
  ram.put(viewPath, viewText.replace("原压缩摘要", "假压缩摘要"));
  await assert.rejects(read(), /hash/u);
  assert.equal(ram.active.size, 0);
  assert.equal(owner.hasUnconfirmedClose, false);
});

async function protocolApi() {
  const base = await historyProtocol();
  const { BusError } = await sourceGraph([["BusError", "core/bus/signals"]]);
  // Unrelated plan and budget query branches are denied. Catalog/history and their original
  // TaskQuery dispatcher, RPC, initialization and shared client remain actual product source.
  const ports = new Map([
    ...base.ports,
    ["@codant/core/bus", { BusError, projectFacts: deny, recordSessionSubmission: deny }],
    ["@codant/core/model", { ModelBudgetProjection: deny, SessionUsageProjection: deny }],
    ["@codant/core/ant", { ...base.core, planIdentityOf: deny, readPlanConfirmation: deny }],
  ]);
  return {
    ...base,
    ...(await sourceGraph(
      [
        ["TaskQuerySource", "api/task-query-source"],
        ["TaskQuery", "api/task-query"],
        ["TaskQueryRequests", "api/task-query-rpc"],
        ["createTaskHistoryClient", "api/task-history-client"],
        [
          "ConnectionProtocol,initializeTaskHistoryResponseSchema,initializeInputQueueResponseSchema",
          "api/protocol-initialization",
        ],
        ["negotiateSessionProtocol", "api/session-handshake"],
      ],
      ports,
    )),
    ports,
  };
}

test("B2: task query preserves a scanned missing context view warning at its original owner", async () => {
  const protocol = await historyProtocol(),
    api = await sourceGraph(
      [
        ["TaskQuerySource", "api/task-query-source"],
        ["queryTaskHistory", "api/task-history-query"],
      ],
      protocol.ports,
    ),
    journal = journalFixture();
  journal.create(rootId, "原会话根");
  journal.entries[0].command = "task.submit";
  journal.entries[0].facts[0].task.sessionSubmission = {
    version: 1,
    submissionId: uuid(73),
    sessionId: "original-session",
    kind: "message",
    requestFingerprint: "a".repeat(64),
  };
  const missing = {
    ...visibleHistory(rootId).history,
    source: "context-view",
    state: "missing",
    reason: "原记录含无效 UTF-8，视图引用未确认。",
    data: [],
    nextCursor: undefined,
    complete: true,
    progress: { readBytes: 20000, totalBytes: 20000 },
  };
  const source = new api.TaskQuerySource({
    store: journal.store,
    scheduler: deny,
    live: () => ({ source: "cold-unknown", observedAt: 1, owned: false }),
    readTaskHistory: async () => missing,
    readSessionTaskHistory: deny,
  });
  const result = await api.queryTaskHistory(
    source,
    { taskId: rootId, source: "context-view", viewId: uuid(74) },
    "B2",
  );
  assert.equal(result.status, "found");
  assert.equal(result.history.state, "missing");
  assert.equal(result.history.reason, missing.reason);
  assert.equal(result.sessionSource.sessionId, "original-session");
});

function protocolFixture(api, source, historyAvailable = true) {
  const replies = new Map(),
    pending = new Set(),
    calls = [];
  let alive = true,
    serial = 0,
    current = true;
  const fail = (id, code, message) => {
    const error = Object.assign(new Error(message), { code });
    const reply = replies.get(id);
    replies.delete(id);
    if (reply) reply.reject(error);
    else throw error;
  };
  const send = (frame) => {
    const reply = replies.get(frame.id);
    assert.ok(reply, "RAM reply belongs to an issued request");
    replies.delete(frame.id);
    reply.resolve(frame.result);
    return true;
  };
  const queries = new api.TaskQuery(source);
  const protocol = new api.ConnectionProtocol({
    instanceId: "ram-daemon",
    available: () => ({
      runtime: true,
      history: true,
      shutdown: false,
      submission: true,
      queries: true,
      taskHistory: historyAvailable && queries.historySupported,
      permissionCeiling: true,
      inputQueue: true,
      modelCapacity: false,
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
    get taskHistoryEnabled() {
      return protocol.taskHistoryEnabled;
    },
    alive: () => alive,
    run(operation, onFailure) {
      const running = Promise.resolve().then(operation).catch(onFailure);
      pending.add(running);
      void running.then(() => pending.delete(running));
    },
    send,
    fail,
    failOperation: (id, error) => fail(id, error.code ?? -32000, error.message),
  });
  const call = (method, params) => {
    calls.push({ method, params });
    const id = `rpc-${++serial}`,
      reply = deferred();
    replies.set(id, reply);
    if (method === "daemon/initialize") protocol.initialize(id, params);
    else assert.equal(rpc.handle(id, method, params), true);
    return reply.promise;
  };
  return {
    protocol,
    rpc,
    queries,
    call,
    calls,
    pending,
    current: () => current,
    change() {
      current = false;
    },
    async dispose() {
      alive = false;
      await rpc.dispose();
      await Promise.all([...pending]);
    },
  };
}

test("C: actual opt-in negotiation, query RPC and common client retain original history authority and reject stale replies", async () => {
  const api = await protocolApi(),
    journal = journalFixture(),
    reads = [];
  journal.create(rootId, "原会话根");
  journal.entries[0].command = "task.submit";
  journal.entries[0].facts[0].task.sessionSubmission = {
    version: 1,
    submissionId: uuid(77),
    sessionId: "original-session",
    kind: "message",
    requestFingerprint: "a".repeat(64),
  };
  journal.create(childId, "原子任务", "completed", rootId, rootId);
  let held, capturedSignal;
  const source = new api.TaskQuerySource({
    store: journal.store,
    scheduler: deny,
    live: () => ({ source: "cold-unknown", observedAt: 1, owned: false }),
    readTaskHistory: async (input, signal) => {
      reads.push({ kind: "task", input });
      capturedSignal = signal;
      if (held) await held.promise;
      const history = { ...visibleHistory(input.taskId).history, rootTaskId: input.rootTaskId };
      return input.taskId === rootId
        ? {
            ...history,
            state: "missing",
            capturedBytes: 0,
            data: [],
            nextCursor: undefined,
            progress: { readBytes: 0, totalBytes: 0 },
            complete: true,
          }
        : history;
    },
    readSessionTaskHistory: async (sessionId, input) => {
      reads.push({ kind: "session", sessionId, input });
      return {
        ...visibleHistory(input.taskId).history,
        rootTaskId: input.rootTaskId,
        sessionId,
        scope: "session-wide",
        nextCursor: undefined,
        complete: true,
      };
    },
  });
  const f = protocolFixture(api, source);
  const negotiated = await api.negotiateSessionProtocol(
    { call: f.call },
    f.current,
    (error) => error.code === -32001,
    { isInvalidInitializeParams: (error) => error.code === -32602 },
  );
  assert.equal(negotiated.supportsTaskHistory, true);
  assert.equal(f.calls[0].params.requestTaskHistory, true);
  assert.equal(f.calls[0].params.requestModelCapacity, true);
  const acceptedInitialization = f.calls.findLast((call) => call.method === "daemon/initialize");
  assert.ok(acceptedInitialization);
  assert.equal(acceptedInitialization.params.requestTaskHistory, true);
  assert.equal(acceptedInitialization.params.requestModelCapacity, undefined);
  assert.equal(f.protocol.taskHistoryEnabled, true);
  const client = api.createTaskHistoryClient({
    call: f.call,
    isCurrent: f.current,
    supported: negotiated.supportsTaskHistory,
  });
  const page = await client.catalog({});
  assert.equal(page.status, "found");
  assert.equal(page.data[0].id, rootId);
  const task = await client.history({ taskId: childId });
  assert.equal(task.history.data[0].text, visibleHistory().history.data[0].text);
  const session = await client.history({ taskId: rootId });
  assert.equal(session.sessionSource.sessionId, "original-session");
  assert.equal(session.history.scope, "session-wide");
  assert.equal(reads.at(-1).kind, "session");
  assert.equal(reads.at(-1).input.rootTaskId, rootId);
  const beforeUnknown = reads.length;
  assert.equal((await client.history({ taskId: uuid(9000) })).status, "not-found");
  assert.equal(reads.length, beforeUnknown);
  await assert.rejects(f.call("task/history", { taskId: childId, path: "not-an-authorized-path" }));
  const wrongSessionCursor = Buffer.from(JSON.stringify({ sessionId: "other-session" })).toString(
    "base64url",
  );
  await assert.rejects(client.history({ taskId: rootId, cursor: wrongSessionCursor }));
  const matchingCursor = Buffer.from(JSON.stringify({ sessionId: "original-session" })).toString(
    "base64url",
  );
  await client.history({ taskId: rootId, cursor: matchingCursor });
  assert.equal(
    reads.at(-1).kind,
    "session",
    "original session cursor never falls back to another Task file",
  );
  const old = protocolFixture(api, source, false);
  const previous = await api.negotiateSessionProtocol(
    { call: old.call },
    old.current,
    (error) => error.code === -32001,
    { isInvalidInitializeParams: (error) => error.code === -32602 },
  );
  assert.equal(previous.protocolVersion, "0.14");
  assert.equal(previous.supportsTaskHistory, false);
  assert.equal(old.protocol.taskHistoryEnabled, false);
  await assert.rejects(old.call("task/catalog", {}), (error) => error.code === -32601);
  const unsupported = api.createTaskHistoryClient({
    call: deny,
    isCurrent: () => true,
    supported: false,
  });
  await assert.rejects(unsupported.history({ taskId: childId }), /协商/);
  const delayed = deferred();
  let sameConnection = true;
  const stale = api.createTaskHistoryClient({
    call: async () => delayed.promise,
    isCurrent: () => sameConnection,
    supported: true,
  });
  const staleRead = stale.history({ taskId: childId });
  sameConnection = false;
  delayed.resolve(visibleHistory());
  await assert.rejects(staleRead, /连接已变化/);
  const wrong = api.createTaskHistoryClient({
    call: async () => visibleHistory(uuid(3)),
    isCurrent: () => true,
    supported: true,
  });
  await assert.rejects(wrong.history({ taskId: childId }), /身份/);
  held = deferred();
  const unconfirmed = client.history({ taskId: childId });
  await until(() => capturedSignal !== undefined && reads.at(-1)?.input.taskId === childId);
  await f.rpc.dispose();
  assert.equal(capturedSignal.aborted, true);
  held.resolve();
  await assert.rejects(unconfirmed);
  await f.dispose();
  await old.dispose();
  assert.equal(f.pending.size, 0);
  assert.equal(old.pending.size, 0);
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

function visibleHistory(taskId = childId, cursor) {
  const body = "模型回复已完整保存🙂，原消息不产生用户授权。";
  return {
    status: "found",
    taskId,
    rootTaskId: rootId,
    source: "task-store-journal",
    version: 1,
    throughSeq: 7,
    fingerprint: "b".repeat(64),
    history: {
      state: "readable",
      taskId,
      rootTaskId: rootId,
      source: "raw",
      capturedBytes: 20000,
      sourceSHA256: "a".repeat(64),
      progress: { readBytes: cursor ? 20000 : 10000, totalBytes: 20000 },
      complete: Boolean(cursor),
      ...(cursor ? {} : { nextCursor: "RAM-next-original-page" }),
      data: [
        {
          kind: "model",
          lineOffset: 0,
          recordId: uuid(50),
          generation: 3,
          role: "assistant",
          field: "content",
          textOffset: cursor ? body.length : 0,
          text: cursor ? "续页尾文" : body,
          end: Boolean(cursor),
        },
      ],
    },
  };
}

test("D: actual CLI and history browser navigate retained trees, full text pages and bounded live steps in wide/narrow Ink", async (t) => {
  const protocol = await historyProtocol(),
    terminal = await terminalRuntime(),
    requests = [],
    output = [];
  const projections = await sourceGraph([
    ["taskChangeListParamsSchema,taskChangeReadParamsSchema", "api/task-change-protocol"],
    ["deriveWorkspaceDiffStats,summarizeWorkspaceDiffStats", "api/workspace-diff-stats"],
  ]);
  const entry = (id, title, parentTaskId) => ({
    id,
    rootTaskId: parentTaskId ? rootId : id,
    ...(parentTaskId ? { parentTaskId } : {}),
    status: "completed",
    titlePreview: title,
    createdAt: 1,
    updatedAt: 2,
    logicalTaskId: id,
    attempt: 0,
    live: { source: "cold-unknown", observedAt: 3, owned: false },
  });
  const catalog = (params = {}) =>
    protocol.taskCatalogResponseSchema.parse({
      status: "found",
      source: "task-store-journal",
      version: 1,
      throughSeq: 7,
      fingerprint: "b".repeat(64),
      complete: true,
      data: params.parentTaskId
        ? [entry(childId, "原子任务完成", rootId)]
        : [entry(uuid(4), "旧蚁群"), entry(rootId, "原蚁群")],
    });
  const stdout = new EventEmitter();
  stdout.write = (value, callback) => {
    output.push(value);
    callback();
    return true;
  };
  const ports = new Map([
    ...terminal.ports,
    ["@codant/api/task-history-protocol", protocol],
    ["@codant/api/task-change-protocol", projections],
    ["@codant/api/workspace-diff-stats", projections],
    [
      "@codant/api/client",
      {
        requestTask: deny,
        requestTaskQuery: deny,
        requestHuntQuery: deny,
        requestTaskChangeQuery: deny,
        requestTaskHistoryQuery: async (method, params) => {
          requests.push({ method, params });
          return method === "task/catalog"
            ? catalog(params)
            : visibleHistory(params.taskId, params.cursor);
        },
      },
    ],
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
    [sourceUrl("cli/daemon-spawn"), { ensureDaemon: async () => "running" }],
  ]);
  const api = await sourceGraph(
    [
      ["runTaskCommand", "cli/task"],
      ["parseTaskHistoryArgs", "cli/task-history-args"],
      ["TaskHistoryBrowser", "cli/tui/task-history-browser"],
      ["TaskLiveHistory", "cli/tui/task-live-history"],
      ["taskHistoryOverlay", "cli/tui/task-history-view"],
      ["fitScreenModel,TuiView", "cli/tui/view"],
      ["computeLayout", "cli/tui/layout"],
    ],
    ports,
    { process: { env: {}, stdout } },
  );
  await api.runTaskCommand(["history", "--status", "completed", "--query", "原蚁群"]);
  await api.runTaskCommand(["history", childId, "--kind", "model"]);
  assert.deepEqual(plain(requests), [
    { method: "task/catalog", params: { status: "completed", query: "原蚁群" } },
    { method: "task/history", params: { taskId: childId, kind: "model" } },
  ]);
  assert.match(output.join(""), /模型回复已完整保存/);
  assert.equal(stdout.eventNames().length, 0);
  assert.throws(() => api.parseTaskHistoryArgs([childId, "--kind", "bad"]));
  assert.throws(() => api.parseTaskHistoryArgs(["--status", "completed", "--status", "failed"]));
  assert.equal(api.parseTaskHistoryArgs('--query "fix UI"').params.query, "fix UI");
  const observations = [],
    reads = [];
  const browser = new api.TaskHistoryBrowser(
    {
      catalog: async (params) => catalog(params),
      history: async (params) => {
        reads.push(params);
        return protocol.taskHistoryResponseSchema.parse(
          visibleHistory(params.taskId, params.cursor),
        );
      },
      planSource: (taskId) => {
        const source = {
          supported: true,
          current: () => !source.closed,
          read: deny,
          observe: async (receive) => {
            source.receive = receive;
            return true;
          },
          close: async () => {
            source.closed = true;
          },
        };
        observations.push({ taskId, source });
        return source;
      },
    },
    () => {},
  );
  await browser.open();
  browser.handleKey("", { downArrow: true });
  assert.equal(browser.state.selection, 1);
  browser.handleKey("c", {});
  await until(
    () => browser.state.phase === "ready" && browser.state.page.params.parentTaskId === rootId,
  );
  browser.handleKey("", { return: true });
  await until(
    () => browser.state.phase === "ready" && browser.state.page.method === "task/history",
  );
  await until(() => observations.at(-1)?.source.receive !== undefined);
  const original = observations.at(-1).source;
  const event = (seq, type, extra = {}) => ({
    sessionId: childId,
    turnId: "task-3",
    seq,
    type,
    at: 1,
    ...extra,
  });
  original.receive(event(1, "model/started"));
  original.receive(event(2, "model/text-delta", { delta: "实时回答" }));
  original.receive(event(3, "tool/started", { tool: "read_file", summary: "读取文件" }));
  original.receive(
    event(4, "tool/completed", { tool: "read_file", preview: "文件正文", isError: false }),
  );
  original.receive(event(5, "compact/completed", { summaryPreview: "压缩摘要" }));
  const liveCount = browser.state.live.length;
  original.receive(event(4, "tool/completed", { preview: "迟到正文" }));
  original.receive({ ...event(6, "model/text-delta"), sessionId: uuid(90), delta: "另一任务" });
  assert.equal(browser.state.live.length, liveCount);
  assert.equal(liveCount, 5);
  assert.equal(
    browser.state.page.result.history.data[0].text,
    visibleHistory().history.data[0].text,
  );
  const first = browser.state.page.result.history.data[0].text;
  await browser.next();
  assert.equal(browser.state.page.result.history.data[0].text, "续页尾文");
  browser.previous();
  assert.equal(browser.state.page.result.history.data[0].text, first);
  const saved = browser.state;
  for (const [columns, rows] of [
    [120, 50],
    [40, 18],
  ]) {
    const all = api.taskHistoryOverlay(saved, columns, 200);
    const offset = all.lines.join("").indexOf("模型回复已完整保存");
    assert.ok(offset >= 0);
    let body = 0,
      chars = 0;
    while (body < all.lines.length && chars + all.lines[body].length <= offset)
      chars += all.lines[body++].length;
    const props = {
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
      taskHistory: { ...saved, scroll: Math.max(0, body - 2) },
      exitConfirm: false,
      screenReader: false,
      approval: undefined,
    };
    const rendered = terminal.renderToString(
      terminal.React.createElement(api.TuiView, { model: api.fitScreenModel(props) }),
      { columns },
    );
    assert.ok(rendered.split("\n").length <= rows - 1);
    assert.ok(rendered.split("\n").every((line) => terminal.stringWidth(line) <= columns));
    assert.match(rendered.replace(/\s/g, ""), /模型回复已完整保存/);
    t.diagnostic(`Actual Task history ${columns}x${rows}:\n${rendered}`);
  }
  await browser.back();
  assert.equal(browser.state.page.method, "task/catalog");
  assert.equal(browser.state.page.params.parentTaskId, rootId);
  await browser.back();
  assert.equal(browser.state.selection, 1);
  assert.equal(browser.selectedTask(), rootId);
  await browser.enter({ method: "task/history", params: { taskId: uuid(3) } });
  const beforeLate = browser.state.live.length;
  original.receive(event(20, "model/text-delta", { delta: "已关闭原观察迟到" }));
  assert.equal(browser.state.live.length, beforeLate);
  const retained = browser.state.page;
  browser.disconnected();
  assert.equal(browser.state.phase, "disconnected");
  assert.equal(browser.state.page, retained);
  await browser.close();
  assert.ok(observations.every((item) => item.source.closed));
  const pendingPage = deferred();
  const racing = new api.TaskHistoryBrowser(
    {
      history: async (params) => {
        if (params.cursor === "third-page") return pendingPage.promise;
        const page = visibleHistory(childId, params.cursor);
        if (params.cursor) {
          page.history.complete = false;
          page.history.nextCursor = "third-page";
        }
        return page;
      },
    },
    () => {},
  );
  await racing.open({ method: "task/history", params: { taskId: childId } });
  await racing.next();
  const pendingNext = racing.next();
  assert.equal(racing.state.phase, "loading");
  racing.previous();
  assert.equal(racing.state.phase, "ready");
  assert.equal(racing.state.page.result.history.data[0].text, first);
  pendingPage.resolve(visibleHistory(childId, "late-third"));
  await pendingNext;
  assert.equal(racing.state.page.result.history.data[0].text, first);
  await racing.close();
  const bounded = new api.TaskLiveHistory(childId);
  for (let seq = 1; seq <= 80; seq++)
    bounded.receive(event(seq, "tool/started", { summary: "x".repeat(4000) }));
  assert.ok(bounded.rows.length <= 64);
  assert.ok(bounded.rows.reduce((n, row) => n + Buffer.byteLength(row.text), 0) <= 24 * 1024);
  assert.equal(bounded.omitted, true);
});

test.after(() => {
  console.log("# DDD37 source-inputs " + JSON.stringify(inventory().sources));
  console.log("# DDD37 RAM/pure ports " + JSON.stringify(inventory().ports));
});
