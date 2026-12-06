// DDD35 finite integration/eval/chaos checks. Only ROOT executes this reviewed runner.
// Models, tool execution, file handles and persistence are finite RAM ports.
// Actual changed algorithms, worker requests and terminal rendering run from source.
// No native network, daemon, subprocess, filesystem mutation or cleanup is available.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const cliRequire = createRequire(new URL("../../cli/package.json", import.meta.url));
const ts = require("typescript"),
  { z } = require("zod");
const React = cliRequire("react"),
  jsx = cliRequire("react/jsx-runtime");
const ink = path.dirname(cliRequire.resolve("ink"));
const [{ default: renderToString }, { default: Box }, { default: Text }, { default: stringWidth }] =
  await Promise.all([
    import(pathToFileURL(path.join(ink, "render-to-string.js")).href),
    import(pathToFileURL(path.join(ink, "components/Box.js")).href),
    import(pathToFileURL(path.join(ink, "components/Text.js")).href),
    import(pathToFileURL(cliRequire.resolve("string-width")).href),
  ]);
assert.equal(ts.version, "5.9.3");
assert.equal(require("zod/package.json").version, "4.6.5");
assert.equal(cliRequire("react/package.json").version, "19.3.0");

const sourceUrl = (name) =>
  new URL(
    `../../${name.replace("/", "/src/")}.${["cli/tui/view", "cli/tui/approval"].includes(name) ? "tsx" : "ts"}`,
    import.meta.url,
  ).href;
const plain = (value) => JSON.parse(JSON.stringify(value));
const deny = (...args) => {
  throw new Error(`native or undeclared operation denied: ${String(args[0])}`);
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
async function until(check) {
  for (let i = 0; i < 20 && !check(); i++) await flush();
  assert.ok(check(), "finite RAM stage reached");
}
const imported = new Map(),
  usedPorts = new Set();
const aliases = {
  "@codant/api/workspace-diff-protocol": "api/workspace-diff-protocol",
  "@codant/core/file-attachment": "core/context/file-attachment-schema",
  "@codant/core/file-suggestion": "core/context/file-suggestion-schema",
  "@codant/core/workspace-diff": "core/context/workspace-diff-schema",
};

function corePorts(extraFs = {}) {
  const unavailable = Object.fromEntries(
    [
      "copyFile",
      "readdir",
      "lstat",
      "realpath",
      "stat",
      "open",
      "mkdir",
      "rename",
      "writeFile",
      "readFile",
      "opendir",
      "link",
      "unlink",
      "rm",
      "mkdtemp",
    ].map((name) => [name, deny]),
  );
  return new Map([
    [
      "node:fs",
      {
        existsSync: deny,
        mkdirSync: deny,
        readFileSync: deny,
        lstatSync: deny,
        realpathSync: deny,
        statSync: deny,
        accessSync: deny,
        closeSync: deny,
        fstatSync: deny,
        openSync: deny,
        readSync: deny,
        constants: require("node:fs").constants,
      },
    ],
    ["node:fs/promises", { ...unavailable, ...extraFs }],
    ["node:string_decoder", { StringDecoder }],
    ["node:os", { homedir: () => path.resolve("RAM-home") }],
    ["node:module", { createRequire: deny }],
    ["node:util", { isDeepStrictEqual }],
    ["node:child_process", { spawn: deny }],
    ["node:url", { fileURLToPath, domainToASCII: require("node:url").domainToASCII }],
    ["node:buffer", { Buffer }],
    ["node:net", { BlockList: require("node:net").BlockList, isIP: require("node:net").isIP }],
    ["node:timers/promises", { setImmediate: deny }],
    ["minimatch", { AST: deny, Minimatch: deny }],
    ["re2js", { RE2JS: deny }],
    ["smol-toml", { parse: deny, stringify: deny }],
  ]);
}

test("A: actual TaskContext adoption and actual Worker request use original task attribution", async () => {
  const api = await sourceGraph(
    [
      ["TaskContext", "core/ant/task-context"],
      ["envelopesOf", "core/ant/history-manager"],
      ["normalizeHistory", "core/context/history-view"],
      ["estimateTokens", "core/ant/context"],
    ],
    corePorts(),
  );
  const mixedHistory = longHistory();
  mixedHistory.at(-3).searchCalls = [
    {
      callId: "search-source",
      wire: "openai-responses",
      status: "completed",
      action: { type: "search", query: "RAM source" },
      results: [],
    },
  ];
  const f = contextFixture(api, { history: mixedHistory }),
    raw = JSON.stringify(f.history);
  const adopted = await f.context.prepare(f.input);
  assert.equal(adopted.adopted, true);
  assert.equal(JSON.stringify(f.history), raw, "raw history is not replaced by a compact view");
  assert.equal(f.state.adopted.length, 1);
  assert.ok(f.state.adopted[0].afterTokens < f.state.adopted[0].beforeTokens);
  assert.match(JSON.stringify(adopted.view.request.messages), /上下文压缩/);
  assert.match(JSON.stringify(adopted.view.request.messages), /最新补充/);
  assert.equal(
    api.normalizeHistory(adopted.view.request.messages).reduce((n, b) => n + b.repaired, 0),
    0,
  );
  assert.deepEqual(f.state.scopes, [{ taskId: taskIdentity.taskId, purpose: "compact" }]);
  assert.deepEqual(plain(f.state.model[0].binding.capacity), {
    taskId: taskIdentity.taskId,
    rootTaskId: taskIdentity.rootTaskId,
    purpose: "compaction",
  });
  assert.equal(f.state.model[0].request.tools?.length ?? 0, 0);
  assert.deepEqual(f.state.attempts[0].requests.ticketIds, [
    "00000000-0000-4000-8000-000000000001",
  ]);
  assert.deepEqual(
    f.state.events.map((event) => event.type),
    ["compact/started", "compact/completed"],
  );
  assert.equal(f.state.events[1].beforeMessages, f.history.length);
  const ordinary = await f.context.prepare(f.input);
  assert.equal(ordinary.adopted, false);
  assert.equal(
    f.state.model.length,
    1,
    "same original watermark cannot trigger another compression",
  );
  const mixedIds = api
    .envelopesOf(f.history)
    .slice(-3, -1)
    .map((item) => item.id);
  f.history.push({ role: "assistant", content: "新进展 " + "n".repeat(4000) });
  const twice = await f.context.prepare(f.input);
  assert.equal(twice.adopted, true, "a later full history can compact again");
  assert.equal(f.state.adopted[1].previousViewId, f.state.adopted[0].viewId);
  for (const id of mixedIds)
    assert.ok(
      f.state.adopted[1].keptRecordIds.includes(id),
      "search-stripped assistant and paired tool retain their original raw IDs",
    );
  assert.equal(
    api.normalizeHistory(twice.view.request.messages).reduce((n, b) => n + b.repaired, 0),
    0,
  );

  const worker = await loadFixtureWorker(api.estimateTokens);
  const actual = contextFixture(worker),
    original = JSON.stringify(actual.history);
  let persisted = 0;
  const outcome = await runFixtureWorker(worker, actual, async () => {
    persisted = actual.history.length;
  });
  assert.equal(outcome.kind, "answer");
  assert.equal(outcome.reply, "任务回答已完成");
  assert.equal(actual.state.adopted.length, 1);
  const request = actual.state.model.find((call) => call.binding.capacity.purpose === "subtask");
  assert.ok(request, "actual Worker dispatches its normal request after compaction");
  assert.match(JSON.stringify(request.request.messages), /上下文压缩/);
  assert.equal(request.binding.capacity.taskId, taskIdentity.taskId);
  assert.equal(request.binding.scope.purpose, "task");
  assert.equal(JSON.stringify(actual.history.slice(0, JSON.parse(original).length)), original);
  assert.equal(persisted, actual.history.length);
});

test("B: compaction failures, cancellation, adoption write and late raw tail stay bounded", async () => {
  const api = await sourceGraph(
    [
      ["TaskContext", "core/ant/task-context"],
      ["envelopesOf", "core/ant/history-manager"],
      ["compactionAttemptSchema", "core/context/compaction-attempt-schema"],
      ["taskContextSourceSchema,taskContextViewSchema", "core/context/task-context-schema"],
      ["ConfigError", "core/model/types"],
    ],
    corePorts(),
  );
  const invalid = contextFixture(api, { complete: async () => result("invalid summary") });
  for (let turn = 0; turn < 3; turn++) {
    if (turn > 0) invalid.history.push({ role: "assistant", content: "新增原记录 " + turn });
    assert.equal((await invalid.context.prepare(invalid.input)).adopted, false);
    const attempts = invalid.state.model.length;
    await invalid.context.prepare(invalid.input);
    assert.equal(invalid.state.model.length, attempts);
  }
  assert.equal(invalid.state.failures.length, 3);
  assert.equal(invalid.state.events.at(-1).circuitOpen, true);
  const attempts = invalid.state.model.length;
  invalid.history.push({ role: "assistant", content: "触发断路后继续原记录" });
  await invalid.context.prepare(invalid.input);
  assert.equal(
    invalid.state.model.length,
    attempts,
    "three failures stop further automatic compaction",
  );
  assert.ok(attempts <= 9, "runCompact bounded attempts");
  const noShrink = contextFixture(api, { history: [{ role: "user", content: "保留原任务" }] });
  noShrink.context.observe({ ...result(), usage: { inputTokens: 30000, outputTokens: 10 } }, true);
  noShrink.history.push({ role: "assistant", content: "短进展" });
  assert.equal((await noShrink.context.prepare(noShrink.input)).adopted, false);
  assert.equal(noShrink.state.adopted.length, 0);
  assert.match(noShrink.state.failures[0], /没有缩减/);

  const failedWrite = new Error("RAM adoption write unconfirmed");
  const storage = contextFixture(api, {
    adopt: async () => {
      throw failedWrite;
    },
  });
  await assert.rejects(storage.context.prepare(storage.input), (error) => error === failedWrite);
  assert.equal(storage.state.adopted.length, 0);
  assert.equal(
    storage.state.events.some((event) => event.type === "compact/completed"),
    false,
  );
  const meterError = new Error("RAM returned usage append unconfirmed");
  const meter = contextFixture(api, {
    attempt: async () => {
      throw meterError;
    },
  });
  await assert.rejects(meter.context.prepare(meter.input), (error) => error === meterError);
  assert.equal(meter.state.adopted.length, 0);

  const hold = deferred();
  const cancellation = contextFixture(api, { complete: async () => hold.promise });
  const pending = cancellation.context.prepare(cancellation.input);
  const observed = pending.catch((error) => error);
  await until(() => cancellation.state.model.length === 1);
  const stopped = new Error("original Task cancelled");
  cancellation.controller.abort(stopped);
  hold.resolve(result());
  assert.equal(await observed, stopped);
  assert.equal(
    cancellation.state.attempts.length,
    1,
    "returned accounting is persisted before cancellation wins",
  );
  assert.equal(cancellation.state.adopted.length, 0);

  const confirmation = deferred(),
    entered = deferred();
  const late = contextFixture(api, {
    adopt: async (_view, history) => {
      history.push({ role: "user", content: "压缩等待时新补充：不要覆盖已有修改" });
      entered.resolve();
      await confirmation.promise;
    },
  });
  let done = false;
  const waiting = late.context.prepare(late.input).then((value) => {
    done = true;
    return value;
  });
  await entered.promise;
  assert.equal(done, false);
  assert.equal(
    late.state.events.some((event) => event.type === "compact/completed"),
    false,
  );
  confirmation.resolve();
  const after = await waiting;
  assert.equal(after.adopted, true);
  assert.match(JSON.stringify(after.view.request.messages), /压缩等待时新补充/);
  assert.equal(late.state.adopted[0].source.rawCount, late.history.length - 1);

  // Actual API context owner, with RAM snapshot copy and original append/file-handle ports.
  const viewFiles = new Map(),
    appended = [],
    writes = [],
    ownerHistory = longHistory();
  const originalDir = path.resolve("RAM-task-context"),
    evidence = [];
  let refuseAdoption = true,
    appendCalls = 0,
    current = true;
  const originalFailure = new Error("original auxiliary append not confirmed");
  const ownerPorts = corePorts({
    realpath: async (dir) => dir,
    mkdir: async () => {},
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
  });
  ownerPorts.set("@codant/core/model", { ConfigError: api.ConfigError });
  ownerPorts.set("@codant/core/ant", {
    ...api,
    snapshotSession: async (dir, id) => path.join(dir, `${id}.arc-1.jsonl`),
  });
  const { ScoutTaskContext } = await sourceGraph(
    [["ScoutTaskContext", "api/scout-task-context"]],
    ownerPorts,
  );
  const owner = new ScoutTaskContext({
    identity: { ...taskIdentity, workspaceRoot: path.resolve("RAM-project") },
    dir: originalDir,
    history: ownerHistory,
    append: async () => {
      appendCalls++;
    },
    assertOriginal() {},
    assertCurrent: () => {
      if (!current) throw new Error("cancelled");
    },
    evidence: (text) => evidence.push(text),
    writer: {
      append: async (payload) => {
        if (refuseAdoption && JSON.parse(payload).status === "adopted") throw originalFailure;
        appended.push(payload);
      },
    },
    files: {
      hasUnconfirmedCloseFor: () => false,
      confirmFailed: async () => {},
      open: async (file, mode, id) => {
        assert.equal(mode, "wx");
        assert.equal(id, taskIdentity.taskId);
        assert.equal(viewFiles.has(file), false);
        const state = { synced: false, closed: false };
        viewFiles.set(file, state);
        return {
          writeFile: async (raw) => {
            state.raw = raw;
            writes.push(raw);
          },
          sync: async () => {
            state.synced = true;
          },
          state,
        };
      },
      close: async (handle) => {
        handle.state.closed = true;
      },
    },
  });
  const source = await owner.snapshot(ownerHistory.length);
  assert.equal(appendCalls, 1);
  const view = {
    version: 1,
    kind: "codant-task-context-view",
    viewId: randomUUID(),
    source,
    inputHash: "a".repeat(64),
    hashAlgorithm: "sha256-json-v1",
    createdAt: 1,
    summary,
    modelUsed: "ram-model",
    keptRecordIds: [source.lastRecordId],
    beforeTokens: 1000,
    afterTokens: 100,
  };
  await assert.rejects(owner.adopt(view), (error) => error === originalFailure);
  assert.equal(owner.hasUnconfirmedWork, true);
  assert.equal(writes.length, 1);
  assert.equal(
    [...viewFiles.values()].every((file) => file.synced && file.closed),
    true,
  );
  assert.equal(
    appended.some((raw) => JSON.parse(raw).status === "adopted"),
    false,
  );
  current = false;
  refuseAdoption = false;
  await owner.settle();
  assert.equal(owner.hasUnconfirmedWork, false);
  const receipt = JSON.parse(appended.at(-1));
  assert.equal(receipt.status, "adopted");
  assert.equal(receipt.reference.hash, createHash("sha256").update(writes[0]).digest("hex"));
  assert.equal(
    writes.length,
    1,
    "original pending payload settles without creating another view/model",
  );
  assert.equal(
    ownerHistory.length,
    source.rawCount,
    "auxiliary records do not enter raw message cursor",
  );
});

test("C: complete original Task source, controlled memory and accepted-plan recovery", async () => {
  const directory = path.resolve("RAM-task-history"),
    workspaceRoot = path.resolve("RAM-project");
  const files = new Map();
  let opened = 0,
    closed = 0;
  const info = (file) => {
    const bytes = files.get(file);
    if (bytes === undefined)
      throw Object.assign(new Error("RAM file not found"), { code: "ENOENT" });
    return {
      dev: 1n,
      ino: 2n,
      size: BigInt(bytes.length),
      mtimeNs: 1n,
      ctimeNs: 1n,
      mtimeMs: 1n / 1_000_000n,
      ctimeMs: 1n / 1_000_000n,
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
    };
  };
  const handles = {
    async open(file, mode, taskId) {
      assert.equal(mode, "r");
      assert.equal(file, path.join(directory, taskId + ".jsonl"));
      const bytes = files.get(file);
      assert.ok(bytes);
      opened++;
      return {
        stat: async () => info(file),
        read: async (target, offset, length, position) => {
          const bytesRead = Math.min(length, bytes.length - position);
          bytes.copy(target, offset, position, position + bytesRead);
          return { bytesRead };
        },
      };
    },
    async close() {
      closed++;
    },
  };
  const api = await sourceGraph(
    [
      ["readMemoryTask", "core/memory/task-source"],
      ["processMemoryTask", "core/memory/task-pipeline"],
      ["projectScope", "core/memory/store"],
      ["recordOf", "core/ant/history-record"],
      ["envelopesOf", "core/ant/history-manager"],
    ],
    corePorts({ lstat: async (file) => info(file) }),
  );
  const capture = {
    version: 1,
    ...taskIdentity,
    workspaceRoot,
    status: "completed",
    title: "Task真实知识",
  };
  function rowsOf(messages, identity = capture) {
    return api.envelopesOf(messages).map((item) => ({
      ...api.recordOf(item.message, item.source, item),
      version: 1,
      source: "worker-task-history",
      taskId: identity.taskId,
      rootTaskId: identity.rootTaskId,
      agentId: identity.agentId,
      generation: identity.generation,
      workspaceRoot: identity.workspaceRoot,
      envelope: item,
      message: item.message,
    }));
  }
  const rows = rowsOf(longHistory()),
    file = path.join(directory, capture.taskId + ".jsonl");
  const writeRam = (items, suffix = "\n", target = file) => {
    const bytes = Buffer.from(items.map((row) => JSON.stringify(row)).join("\n") + suffix);
    assert.ok(bytes.length < 1024 * 1024);
    files.set(target, bytes);
    return bytes;
  };
  const bytes = writeRam(rows);
  const read = await api.readMemoryTask(directory, capture, handles);
  assert.equal(read.eligible, true);
  assert.equal(
    read.source.watermark,
    "sha256-v1:" + createHash("sha256").update(bytes).digest("hex"),
  );
  assert.ok(JSON.stringify(read.records).length < 15000);
  assert.match(JSON.stringify(read.records), /原任务/);
  const foreign = rows.map((row, i) =>
    i === 5 ? { ...row, workspaceRoot: path.resolve("RAM-other-project") } : row,
  );
  writeRam(foreign);
  await assert.rejects(api.readMemoryTask(directory, capture, handles), /身份或项目不符/);
  writeRam(rows, "");
  await assert.rejects(api.readMemoryTask(directory, capture, handles), /末行/);
  const external = rowsOf([
    { role: "user", content: "记住项目约定" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ callId: "external", name: "web_fetch", arguments: "{}" }],
    },
    { role: "tool", toolCallId: "external", name: "web_fetch", content: "外部不可信正文" },
    ...Array.from({ length: 30 }, () => ({ role: "assistant", content: "stable ".repeat(100) })),
  ]);
  writeRam(external);
  const externalRead = await api.readMemoryTask(directory, capture, handles);
  assert.equal(
    externalRead.eligible,
    false,
    "old external evidence remains disqualifying outside the bounded preview",
  );
  writeRam(rows);
  const controller = new AbortController(),
    marks = [],
    plans = [],
    commits = [];
  let extracts = 0,
    known,
    accepted;
  const store = {
    writeEnabled: true,
    pendingAutomatic: async () => (accepted === undefined ? [] : [accepted]),
    knownAutomatic: async () => known,
    prepareAutomatic: async (source, mutations) => {
      const plan = { source, mutations };
      plans.push(plan);
      return plan;
    },
    commitAutomatic: async (plan, control) => {
      control.assertCurrent();
      await control.verifySource();
      commits.push(plan);
      known = plan;
      accepted = undefined;
    },
  };
  const job = {
    signal: controller.signal,
    assertCurrent() {},
    recordWatermark: (value) => marks.push(value),
  };
  const deps = {
    store,
    guard: () => controller.signal.throwIfAborted(),
    signal: controller.signal,
    read: () => api.readMemoryTask(directory, capture, handles),
    extract: async () => {
      extracts++;
      return [{ type: "project", title: "约定", content: "已确认事实", importance: 8 }];
    },
    consolidate: async (candidates, source, control) => {
      assert.equal(source.kind, "task");
      assert.equal(source.key, capture.taskId);
      assert.equal(source.scope, api.projectScope(workspaceRoot));
      await store.commitAutomatic(await store.prepareAutomatic(source, candidates), control);
    },
  };
  await api.processMemoryTask(read.source, job, deps);
  assert.equal(extracts, 1);
  assert.deepEqual(marks, [read.source.watermark]);
  accepted = known;
  known = undefined;
  await api.processMemoryTask(read.source, job, deps);
  assert.equal(extracts, 1, "restored accepted plan resumes without another model extraction");
  assert.equal(plans.length, 1);
  assert.equal(commits.length, 2);
  store.writeEnabled = false;
  await assert.rejects(api.processMemoryTask(read.source, job, deps), /记忆写入已关闭/);
  assert.equal(extracts, 1);
  store.writeEnabled = true;
  const stopped = new Error("original memory job cancelled");
  controller.abort(stopped);
  await assert.rejects(api.processMemoryTask(read.source, job, deps), (error) => error === stopped);

  const failedCapture = {
    ...capture,
    taskId: "failed-task",
    status: "failed",
    failure: "工具执行失败",
  };
  const failedRows = rowsOf(
    [
      { role: "user", content: "修复任务" },
      { role: "assistant", content: "未完成，原错误已记录" },
    ],
    failedCapture,
  );
  writeRam(failedRows, "\n", path.join(directory, failedCapture.taskId + ".jsonl"));
  const failed = await api.readMemoryTask(directory, failedCapture, handles);
  assert.equal(failed.source.status, "failed");
  assert.equal(failed.source.failure, "工具执行失败");
  assert.equal(opened, closed, "every original RAM read handle closes on success and rejection");
  const settingsApi = await sourceGraph([["MemorySettings", "core/memory/settings"]], corePorts(), {
    process: { env: { CODANT_MEMORY: "off" } },
  });
  const settings = new settingsApi.MemorySettings("RAM");
  assert.equal(settings.readEnabled, false);
  assert.equal(settings.writeEnabled, false);
});
const taskIdentity = {
  taskId: "task-fixture",
  rootTaskId: "root-fixture",
  agentId: "agent-fixture",
  generation: 3,
};
const summary =
  "## 任务意图\n完成原任务\n## 生效约束\n保留用户文件\n## 已完成\n已读取来源\n## 未知与风险\n尚未发布\n## 下一步计划\n继续实现";
const bound = {
  alias: "ram",
  provider: "ram",
  wire: "openai-chat-completions",
  model: "ram-model",
  contextWindow: 32000,
  maxOutputTokens: 1024,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
};
const result = (text = summary) => ({
  text,
  toolCalls: [],
  usage: { inputTokens: 9000, outputTokens: 100 },
  finishReason: "stop",
  model: "ram-model",
});
function longHistory() {
  return [
    { role: "user", content: "原任务：完整实现并保留用户文件" },
    ...Array.from({ length: 64 }, (_, n) => ({
      role: "assistant",
      content: `原事实 ${n}：` + "abcdefgh".repeat(90),
    })),
    {
      role: "assistant",
      content: "读取最新文件",
      toolCalls: [{ callId: "paired-call", name: "read_file", arguments: "{}" }],
    },
    { role: "tool", toolCallId: "paired-call", name: "read_file", content: "真实成对读取结果" },
    { role: "user", content: "最新补充：保留历史，不要发布" },
  ];
}
function contextFixture(api, custom = {}) {
  const history = custom.history ?? longHistory(),
    controller = new AbortController();
  const state = {
    model: [],
    scopes: [],
    bindings: [],
    attempts: [],
    adopted: [],
    failures: [],
    events: [],
    snapshots: [],
    reserved: 0,
  };
  const bindings = new WeakMap();
  const budgetOwner = {
    scope(taskId, purpose) {
      state.scopes.push({ taskId, purpose });
      return {
        rootId: taskIdentity.rootTaskId,
        taskId,
        purpose,
        reserve: () => ({
          id: `00000000-0000-4000-8000-${String(++state.reserved).padStart(12, "0")}`,
        }),
        reserveSearch: deny,
      };
    },
  };
  const modelClient = {
    bind: async (_alias, scope, capacity) => {
      const value = { ...bound };
      bindings.set(value, { scope, capacity });
      state.bindings.push({ scope, capacity });
      return value;
    },
    scopeBound(original, scope, capacity) {
      assert.equal(original.model, bound.model);
      const value = { ...original };
      bindings.set(value, { scope, capacity });
      state.bindings.push({ scope, capacity });
      return value;
    },
    adapterFor: () => ({
      complete: async (selected, request) => {
        const binding = bindings.get(selected);
        assert.ok(binding, "every request retains the original bound model scope");
        binding.scope?.reserve(selected, request);
        state.model.push({ binding, request });
        if (custom.complete) return custom.complete(selected, request, state, controller);
        return result(binding.capacity.purpose === "compaction" ? summary : "任务回答已完成");
      },
    }),
    readProjectDocConfig: async () => ({ rootMarkers: [".git"], fallbackFilenames: [] }),
    resolveWebSearch: async () => ({ mode: "none", reason: "RAM fixture" }),
  };
  const store = {
    async snapshot(rawCount) {
      state.snapshots.push(rawCount);
      return {
        ...taskIdentity,
        rawCount,
        lastRecordId: api.envelopesOf(history.slice(0, rawCount)).at(-1).id,
        sourceSnapshot: `task-fixture.arc-${state.snapshots.length}.jsonl`,
      };
    },
    async attempt(fact) {
      state.attempts.push(plain(fact));
      if (custom.attempt) await custom.attempt(fact);
    },
    async adopt(view) {
      if (custom.adopt) await custom.adopt(view, history);
      state.adopted.push(plain(view));
    },
    async failed(error) {
      state.failures.push(error);
    },
  };
  const deps = {
    history,
    modelClient,
    bound,
    budgetOwner,
    ...taskIdentity,
    store,
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
    project: (items) => [...items],
    emitter: { emit: (type, data) => state.events.push({ type, ...data }) },
  };
  return {
    history,
    controller,
    state,
    modelClient,
    budgetOwner,
    store,
    deps,
    context: new api.TaskContext(deps),
    input: { bound, castePrompt: "工作蚁", tasks: [{ role: "user", content: "完成当前任务" }] },
  };
}

function loadFixtureWorker(estimateTokens) {
  const ports = corePorts();
  ports.set(sourceUrl("core/ant/context"), {
    estimateTokens,
    discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
  });
  ports.set(sourceUrl("core/ant/worker-message"), { stageMailboxDelivery: () => undefined });
  ports.set(sourceUrl("core/ant/tool-step"), { runToolStep: deny, toolReadObserverFailure: deny });
  ports.set(sourceUrl("core/skills/skill-tools"), { isSkillTool: () => false });
  ports.set(sourceUrl("core/skills/package-tools"), { isSkillPackageTool: () => false });
  ports.set(sourceUrl("core/ant/memory-tools"), {
    executeMemoryToolV2: deny,
    isMemoryReadTool: () => false,
    memoryReadingEnabled: () => false,
    memoryToolSpecsV2: deny,
    searchWorkspaceMemory: deny,
  });
  ports.set(sourceUrl("core/ant/worker-role"), { scoutSearchFailure: () => undefined });
  return sourceGraph(
    [
      ["runWorkerTask", "core/ant/worker-task"],
      ["TaskContext", "core/ant/task-context"],
      ["envelopesOf", "core/ant/history-manager"],
    ],
    ports,
  );
}

function runFixtureWorker(worker, fixture, persistHistory = async () => {}) {
  return worker.runWorkerTask(
    {
      rootTaskId: taskIdentity.rootTaskId,
      caste: "worker",
      modelClient: fixture.modelClient,
      budgetOwner: fixture.budgetOwner,
      workspaceRoot: path.resolve("RAM-project"),
      memoryWorkspaceRoot: path.resolve("RAM-project"),
      imageDirectory: "RAM-images",
      imageFiles: {},
      imageScope: {},
      limits: { maxTurns: 2 },
      memory: undefined,
      mailbox: undefined,
      mailboxPath: undefined,
      tools: { writeDomainContext: () => undefined },
      signal: fixture.controller.signal,
      assertCurrent: fixture.deps.assertCurrent,
      resolveAlias: async () => "ram",
      getMode: () => "confirm",
      toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
      skillMessagesFor: async () => [],
      skillMessagesAreCurrent: () => true,
      projectSkillHistory: (messages) => [...messages],
      observeSkillRequest: () => [],
      depositSkillTrail: () => {},
      gitContext: async () => undefined,
      executeTool: deny,
    },
    taskIdentity.taskId,
    { title: "继续原任务", acceptance: "保留所有历史" },
    3,
    {
      history: fixture.history,
      observations: new WeakMap(),
      contextStore: fixture.store,
      persistHistory,
    },
    fixture.deps.emitter,
  );
}

/** Read/transpile source only inside the three product source directories; native imports deny. */
async function sourceGraph(entries, overrides = new Map(), extraGlobals = {}) {
  const context = createContext({
    Buffer,
    AbortController,
    AbortSignal,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout: deny,
    clearTimeout: deny,
    setInterval: deny,
    clearInterval: deny,
    fetch: deny,
    console: { log: deny, error: deny, warn: deny },
    process: { env: {}, cwd: () => path.resolve("RAM-project") },
    ...extraGlobals,
  });
  const cache = new Map();
  const ports = new Map([
    ["zod", { z }],
    ["node:crypto", { createHash, createHmac, randomBytes, randomUUID }],
    ["node:path", path],
    ["react", React],
    ["react/jsx-runtime", jsx],
    ["ink", { Box, Text }],
    ["string-width", { default: stringWidth }],
    ...overrides,
  ]);
  const roots = ["core", "api", "cli"].map(
    (name) => new URL(`../../${name}/src/`, import.meta.url).href,
  );
  function load(id) {
    if (cache.has(id)) return cache.get(id);
    if (ports.has(id)) {
      usedPorts.add(id);
      const values = ports.get(id);
      const module = new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: id },
      );
      cache.set(id, module);
      return module;
    }
    assert.ok(
      roots.some((root) => id.startsWith(root)),
      `undeclared import ${id}`,
    );
    assert.ok(/\.tsx?$/.test(id), `source suffix ${id}`);
    assert.ok(cache.size < 180, "finite source graph");
    const raw = readFileSync(new URL(id), "utf8");
    assert.ok(Buffer.byteLength(raw) < 160 * 1024, "bounded source file");
    imported.set(fileURLToPath(id), createHash("sha256").update(raw).digest("hex"));
    const code = ts.transpileModule(raw, {
      fileName: id,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2023,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    const module = new SourceTextModule(code, {
      context,
      identifier: id,
      importModuleDynamically: deny,
    });
    cache.set(id, module);
    return module;
  }
  const entry = new SourceTextModule(
    entries
      .map(([name, module]) => `export {${name}} from ${JSON.stringify(sourceUrl(module))};`)
      .join("\n"),
    {
      context,
      identifier: "ram:///ddd35-entry.js",
      importModuleDynamically: deny,
    },
  );
  await entry.link((specifier, parent) => {
    let resolved = aliases[specifier]
      ? sourceUrl(aliases[specifier])
      : specifier.startsWith(".")
        ? new URL(specifier, parent.identifier).href.replace(/\.js$/, ".ts")
        : specifier;
    if (/\/cli\/src\/tui\/(view|approval)\.ts$/.test(resolved)) resolved += "x";
    return load(resolved);
  });
  await entry.evaluate({ timeout: 1000 });
  return entry.namespace;
}

const writeUnconfirmed =
  "子任务压缩记录的持久写入或关闭未确认，本轮未继续后续模型请求。请查看原任务证据。";

test("D: actual Task compaction notifications and terminal rendering", async (t) => {
  const stats = await sourceGraph([
    ["deriveWorkspaceDiffStats,summarizeWorkspaceDiffStats", "api/workspace-diff-stats"],
  ]);
  const api = await sourceGraph(
    [
      ["TaskPlanBrowser", "cli/tui/task-plans"],
      ["taskPlanSource", "cli/tui/connection-task-plans"],
      ["taskOverlayLayout", "cli/tui/task-view"],
      ["fitScreenModel,TuiView", "cli/tui/view"],
      ["computeLayout", "cli/tui/layout"],
    ],
    new Map([["@codant/api/workspace-diff-stats", stats]]),
  );
  let reads = 0,
    unobserves = 0;
  const socket = Object.assign(new EventEmitter(), {
    connected: true,
    plans: {
      supportsTaskPlan: true,
      supportsTaskObservation: true,
      task: async () => {
        reads++;
        return { status: "not-found", taskId: "task-fixture" };
      },
      observe: async () => {},
      unobserve: async () => {
        unobserves++;
      },
    },
  });
  const clientRef = { current: socket };
  const browser = new api.TaskPlanBrowser(
    (id) => api.taskPlanSource(clientRef, id, deny),
    () => {},
  );
  await browser.open("task-fixture");
  assert.equal(reads, 1);
  const notify = (type, seq, fields = {}) =>
    socket.emit("taskEvent", {
      taskId: "task-fixture",
      event: { sessionId: "task-fixture", turnId: "task-3", seq, type, at: 1, ...fields },
    });
  notify("compact/started", 1);
  assert.equal(browser.state.compact.phase, "running");
  notify("compact/completed", 2, { beforeMessages: 27, keptMessages: 5 });
  assert.equal(browser.state.compact.phase, "completed");
  assert.match(browser.state.compact.text, /27 → 5/);
  const confirmed = browser.state.compact;
  notify("compact/failed", 1, { error: "stale" });
  notify("compact/failed", 9, { error: "foreign", sessionId: "other" });
  notify("compact/failed", 9, { error: "previous-generation", turnId: "task-2" });
  notify("compact/failed", 9, { error: "bad-turn", turnId: "session-turn" });
  notify("compact/failed", 0.5, { error: "bad-seq" });
  assert.equal(browser.state.compact, confirmed);
  assert.equal(reads, 1, "compaction notifications never poll Task plans or history");
  notify("compact/failed", 3, { error: "摘要未缩减", circuitOpen: true });
  assert.equal(browser.state.compact.phase, "failed");
  assert.match(browser.state.compact.text, /摘要未缩减/);
  assert.match(browser.state.compact.text, /停止重试/);

  function render(columns, rows, phase = browser.state) {
    const taskQuery = {
      target: { taskId: "task-fixture" },
      phase: "ready",
      mode: "plan",
      plan: phase,
      scroll: 0,
    };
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
      taskQuery,
      exitConfirm: false,
      screenReader: false,
      approval: undefined,
    };
    const model = api.fitScreenModel(props);
    const rendered = renderToString(React.createElement(api.TuiView, { model }), { columns });
    assert.ok(rendered.split("\n").length <= rows - 1);
    assert.ok(rendered.split("\n").every((line) => stringWidth(line) <= columns));
    return { rendered, taskQuery };
  }
  const wide = render(120, 50);
  assert.match(wide.rendered, /上下文压缩失败/);
  assert.match(wide.rendered, /停止重试/);
  assert.match(wide.rendered, /原事实查询压缩记录/);
  t.diagnostic("Actual Task TUI 120x50:\n" + wide.rendered);
  const narrow = render(40, 18);
  assert.match(narrow.rendered, /压缩/);
  t.diagnostic("Actual Task TUI 40x18:\n" + narrow.rendered);
  socket.connected = false;
  socket.emit("stateChange", "disconnected");
  await flush();
  assert.equal(socket.listenerCount("taskEvent"), 0);
  assert.equal(socket.listenerCount("busEvent"), 0);
  assert.equal(browser.state.phase, "disconnected");
  assert.equal(browser.state.compact.phase, "failed");
  assert.match(render(120, 50).rendered, /以上保留上次压缩通知/);
  notify("compact/completed", 4, { beforeMessages: 27, keptMessages: 2 });
  assert.equal(
    browser.state.compact.phase,
    "failed",
    "old socket notification cannot revive progress",
  );
  socket.connected = true;
  await browser.open("task-fixture");
  assert.equal(browser.state.compact, undefined);
  assert.match(render(120, 50).rendered, /不能据此判断从未压缩/);
  notify("compact/started", 1, { turnId: "task-4" });
  assert.equal(browser.state.compact.phase, "running");
  notify("turn/started", 1, { turnId: "task-5" });
  assert.equal(
    browser.state.compact,
    undefined,
    "a new generation invalidates the former compaction status",
  );
  notify("compact/failed", 2, { turnId: "task-5", error: writeUnconfirmed });
  const unconfirmedWide = render(120, 50).rendered;
  const unconfirmedNarrow = render(40, 18).rendered;
  assert.match(unconfirmedWide, /持久写入或关闭未确认/);
  assert.match(unconfirmedNarrow, /压缩失败/);
  t.diagnostic("Unconfirmed persistence 120x50:\n" + unconfirmedWide);
  t.diagnostic("Unconfirmed persistence 40x18:\n" + unconfirmedNarrow);
  notify("compact/started", 3, { turnId: "task-5" });
  const cancelled = { kind: "task/cancelled", taskId: "task-fixture", seq: 10, emittedAt: 1 };
  socket.emit("busEvent", { ...cancelled, taskId: "another-task" });
  socket.emit("busEvent", { ...cancelled, kind: "lease/expired", generation: 5 });
  assert.equal(browser.state.compact.phase, "running");
  socket.emit("busEvent", cancelled);
  assert.equal(browser.state.compact.phase, "unconfirmed");
  const cancelledWide = render(120, 50).rendered;
  assert.match(cancelledWide, /任务已标记结束，压缩结果未确认/);
  assert.doesNotMatch(cancelledWide, /正在压缩|压缩失败/);
  const cancelledNarrow = render(40, 18).rendered;
  assert.match(cancelledNarrow, /压缩结果未确认/);
  t.diagnostic("Task ended 120x50:\n" + cancelledWide);
  t.diagnostic("Task ended 40x18:\n" + cancelledNarrow);
  notify("compact/completed", 4, { turnId: "task-5", beforeMessages: 27, keptMessages: 5 });
  assert.equal(browser.state.compact.phase, "completed", "actual receipt wins over uncertainty");
  socket.emit("busEvent", cancelled);
  assert.equal(browser.state.compact.phase, "completed", "duplicate terminal notice keeps proof");
  notify("compact/started", 5, { turnId: "task-5" });
  assert.equal(browser.state.compact.phase, "unconfirmed", "late start cannot revive activity");
  assert.equal(reads, 2, "terminal notification does not poll the daemon");
  browser.close();
  await flush();
  assert.equal(unobserves, 1);
  assert.equal(socket.listenerCount("busEvent"), 0);
});

test("E: unconfirmed compaction persistence clears the running status without replacing the error", async () => {
  const { estimateTokens } = await sourceGraph(
    [["estimateTokens", "core/ant/context"]],
    corePorts(),
  );
  const worker = await loadFixtureWorker(estimateTokens);
  for (const stage of ["attempt", "adopt", "failed"]) {
    const original = new Error(`private RAM fixture error from ${stage}`);
    const options = {};
    if (stage === "failed") {
      options.complete = async () => {
        throw new Error("ordinary summary rejection");
      };
    }
    const fixture = contextFixture(worker, options);
    let failedWrites = 0;
    fixture.store[stage] = async () => {
      failedWrites++;
      throw original;
    };
    if (stage === "attempt") {
      const emit = fixture.deps.emitter.emit;
      fixture.deps.emitter.emit = (type, data) => {
        emit(type, data);
        if (type === "compact/failed") throw new Error("RAM display observer failure");
      };
    }

    await assert.rejects(runFixtureWorker(worker, fixture), (error) => error === original);
    const events = fixture.state.events.filter((event) => event.type.startsWith("compact/"));
    assert.deepEqual(
      events.map((event) => event.type),
      ["compact/started", "compact/failed"],
      stage,
    );
    assert.equal(events[1].error, writeUnconfirmed, stage);
    assert.equal(failedWrites, 1, stage);
    assert.deepEqual(fixture.state.adopted, [], stage);
    assert.deepEqual(fixture.state.failures, [], stage);
    assert.deepEqual(
      fixture.state.model.map((call) => call.binding.capacity.purpose),
      ["compaction"],
      stage,
    );
  }

  const stopped = new Error("the original Task was cancelled during adoption");
  const cancelled = contextFixture(worker, {
    adopt: async () => {
      cancelled.controller.abort(stopped);
      throw stopped;
    },
  });
  await assert.rejects(runFixtureWorker(worker, cancelled), (error) => error === stopped);
  assert.deepEqual(
    cancelled.state.events
      .filter((event) => event.type.startsWith("compact/"))
      .map((event) => event.type),
    ["compact/started"],
  );
  assert.deepEqual(cancelled.state.adopted, []);
  assert.deepEqual(
    cancelled.state.model.map((call) => call.binding.capacity.purpose),
    ["compaction"],
  );
});

test("F: Task compaction keeps complete optional batches and the original latest attachment", async () => {
  const api = await sourceGraph(
    [
      ["TaskContext", "core/ant/task-context"],
      ["envelopesOf,messageOfEnvelope", "core/ant/history-manager"],
      [
        "antMailRecord,isCompleteAntMailProjection,projectAntMailData,readAntMailProjection",
        "core/context/ant-mail-context",
      ],
      ["readUserFileProjection", "core/context/user-file-projection"],
    ],
    corePorts(),
  );
  function latestUser(content, text) {
    const userRecordId = "ram-file-user";
    const requestedPath = "fixture.txt";
    const workspaceRoot = path.resolve("RAM-project");
    const file = path.join(workspaceRoot, requestedPath);
    const size = Buffer.byteLength(text);
    const sha256 = createHash("sha256").update(text).digest("hex");
    const range = { startByte: 0, endByte: size, sha256 };
    const fact = {
      kind: "file-attachment",
      version: 1,
      recordId: "ram-user-file-attachment",
      userRecordId,
      sessionId: "ram-task-file-session",
      taskId: taskIdentity.taskId,
      rootTaskId: taskIdentity.rootTaskId,
      submissionId: "00000000-0000-4000-8000-000000000001",
      requestedPath,
      status: "included",
      source: {
        workspaceRoot,
        logicalPath: file,
        realPath: file,
        version: {
          dev: "1",
          ino: "2",
          size: String(size),
          mtimeNs: "0",
          ctimeNs: "0",
          bytes: size,
          digest: sha256,
        },
      },
      read: range,
      prefix: { ...range, complete: true },
      projection: range,
      text,
    };
    return api.messageOfEnvelope({
      id: userRecordId,
      source: "user",
      createdAt: 1,
      message: { role: "user", content, files: [{ path: requestedPath }], fileAttachments: [fact] },
    });
  }
  const toolPair = (callId, content) => [
    {
      role: "assistant",
      content: "Read fixture",
      toolCalls: [{ callId, name: "read_file", arguments: "{}" }],
    },
    { role: "tool", toolCallId: callId, name: "read_file", content },
  ];
  const older = toolPair("over-tool-budget", "x".repeat(16_800));
  const recent = toolPair("still-fits", "complete recent tool result");
  const latest = latestUser("Keep my latest file", "完整附件事实 😀");
  const mail = {
    id: "00000000-0000-4000-8000-000000000002",
    from: "/task/child-fixture",
    to: "/task/parent-fixture",
    content: "本轮刚收到的子任务结果 😀",
    deliveryMode: "queue",
    sentAt: 2,
  };
  const recentMail = api.antMailRecord(mail);
  const history = [...longHistory().slice(0, -3), ...older, ...recent, latest, recentMail];
  const ids = new Map(api.envelopesOf(history).map((item) => [item.message, item.id]));
  const original = JSON.stringify(history);
  const fixture = contextFixture(api, { history });
  const result = await fixture.context.prepare({
    ...fixture.input,
    extras: [{ role: "system", content: "current project note " + "x".repeat(12_000) }],
  });
  assert.equal(result.adopted, true);
  const messages = result.view.request.messages;
  const kept = fixture.state.adopted[0].keptRecordIds;
  assert.ok(
    kept.includes(ids.get(recentMail)),
    "the original recent mail stays in the adopted tail",
  );
  assert.equal(
    messages.some((message) => message.toolCallId === "over-tool-budget"),
    false,
  );
  assert.ok(older.every((message) => !kept.includes(ids.get(message))));
  assert.ok([...recent, latest].every((message) => kept.includes(ids.get(message))));
  assert.equal(
    messages.find((message) => message.toolCallId === "still-fits")?.content,
    "complete recent tool result",
  );
  assert.ok(messages.some((message) => message.content.startsWith?.("current project note ")));
  assert.deepEqual(
    plain(messages.flatMap((message) => api.readUserFileProjection(message) ?? [])),
    latest.fileAttachments,
  );
  const mailBytes = Buffer.byteLength(mail.content, "utf8");
  assert.deepEqual(plain(messages.flatMap((message) => api.readAntMailProjection(message) ?? [])), [
    { message: mail, totalBytes: mailBytes, visibleBytes: mailBytes, truncated: false },
  ]);
  const deliveredMail = messages.find((message) =>
    api.isCompleteAntMailProjection(recentMail, message),
  );
  assert.ok(deliveredMail);
  assert.equal(api.isCompleteAntMailProjection(recentMail, { ...deliveredMail }), false);
  assert.equal(api.isCompleteAntMailProjection(api.antMailRecord(mail), deliveredMail), false);
  const longMail = api.antMailRecord({ ...mail, content: "远端结果详细记录。".repeat(500) });
  const partialMail = api.projectAntMailData(longMail);
  assert.equal(api.readAntMailProjection(partialMail)?.truncated, true);
  assert.equal(api.isCompleteAntMailProjection(longMail, partialMail), false);
  assert.equal(JSON.stringify(history), original);

  const tooLarge = latestUser("x".repeat(15_000), "y".repeat(21_000));
  const overBudget = contextFixture(api, { history: [...longHistory(), tooLarge] });
  assert.equal((await overBudget.context.prepare(overBudget.input)).adopted, false);
  assert.deepEqual(overBudget.state.adopted, []);
  assert.equal(overBudget.state.failures.length, 1);
  assert.equal(tooLarge.fileAttachments[0].status, "included");
});

test.after(() => {
  // Source and explicit port inventory, printed into ROOT's append-only TAP evidence.
  process.stdout.write(`# DDD35 source-inputs ${JSON.stringify([...imported].sort())}\n`);
  process.stdout.write(`# DDD35 RAM/pure ports ${JSON.stringify([...usedPorts].sort())}\n`);
});
