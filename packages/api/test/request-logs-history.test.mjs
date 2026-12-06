// DDD39 finite production-source verification. ROOT alone executes after safety closure review.
// HTTP, mutable files, clock, daemon transport and stdout are explicit RAM ports.
// No native filesystem mutation, subprocess, cleanup, model endpoint or terminal mounting.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import { types } from "node:util";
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
import { ramAppendFiles } from "./fixtures/ram-append-files.mjs";

const { sourceGraph, inventory } = createSourceLoader();
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const dataRoot = path.resolve("RAM-DDD39-data");
const runtimeId = uuid(1),
  rootTaskId = uuid(2),
  taskId = uuid(3);

function ramClock(start = Date.UTC(2026, 9, 12, 12)) {
  let now = start;
  const pending = new Set();
  class ClockDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }
  const schedule = (callback, delay) => {
    assert.ok(pending.size < 128, "finite RAM timers");
    const item = { callback, at: now + delay };
    pending.add(item);
    return () => pending.delete(item);
  };
  const advance = (ms) => {
    now += ms;
    let fired = 0;
    for (;;) {
      const item = [...pending].find((entry) => entry.at <= now);
      if (!item) break;
      assert.ok(fired++ < 256, "finite RAM clock advance");
      pending.delete(item);
      item.callback();
    }
  };
  const timeout = (callback, delay) => ({
    cancel: schedule(callback, delay),
    unref() {
      return this;
    },
  });
  return {
    now: () => now,
    schedule,
    advance,
    Date: ClockDate,
    pending,
    globals: {
      Date: ClockDate,
      performance: { now: () => now },
      setTimeout: timeout,
      clearTimeout: (timer) => timer?.cancel(),
    },
    delay: async (ms, _value, options) => {
      options?.signal?.throwIfAborted();
      advance(ms);
      options?.signal?.throwIfAborted();
    },
  };
}

function filePorts(ram) {
  const ports = corePorts(ram.fs);
  ports.set(sourceUrl("core/platform"), {
    assertPrivateRuntimePath: async (name, facts) => {
      assert.ok(name === dataRoot || name.startsWith(dataRoot + path.sep));
      assert.equal(facts.isSymbolicLink(), false);
    },
  });
  ports.set("node:timers/promises", { setImmediate: async () => {} });
  return ports;
}

async function logApi(ram, clock) {
  const schema = await sourceGraph([["modelRequestLogEventSchema", "core/model/request-log"]]);
  const ports = filePorts(ram);
  ports.set("@codant/core/model", schema);
  return sourceGraph(
    [
      ["RuntimeLogs", "api/runtime-logs"],
      ["logRecordSchema", "api/log-protocol"],
    ],
    ports,
    { Error, AggregateError, process: { stderr: { write: () => true } }, ...clock.globals },
  );
}

function modelRecord(owner, clock, extra = {}) {
  return {
    version: 1,
    source: "model-request",
    runtimeId: owner,
    requestId: `${owner}:1`,
    phase: "request",
    atMs: clock.now(),
    purpose: "subtask",
    provider: "provider",
    model: "model",
    wire: "openai-chat-completions",
    rootTaskId,
    taskId,
    sent: false,
    resourcesClosed: true,
    ...extra,
  };
}

async function modelApi(clock) {
  const ports = corePorts();
  const require = createRequire(new URL("../../core/package.json", import.meta.url));
  ports.set("eventsource-parser", require("eventsource-parser"));
  ports.set("node:util", { types });
  ports.set("node:timers/promises", { setTimeout: clock.delay, setImmediate: async () => {} });
  return sourceGraph(
    [
      ["ModelCapacityOwner", "core/model/capacity-owner"],
      ["ChatCompletionsAdapter", "core/model/chat"],
      ["AnthropicMessagesAdapter", "core/model/anthropic"],
      ["OpenAIResponsesAdapter", "core/model/responses"],
      ["modelRequestLogEventSchema", "core/model/request-log"],
    ],
    ports,
    { Error, AggregateError, Headers, Response, ReadableStream, ...clock.globals },
  );
}

function capacityConfig(maxConcurrency = 1) {
  return {
    maxWaitMs: 120000,
    maxPending: 16,
    maxPendingPerPrincipal: 8,
    groups: {
      shared: {
        id: "shared",
        scope: "account",
        maxConcurrency,
        sourceKind: "user",
        source: "RAM fixture",
        observedAt: "2026-10-12",
      },
    },
    modelGroups: { fixture: ["shared"] },
    providerGroups: { fixture: ["shared"] },
  };
}

test("A: real adapters and shared owner correlate attempts, cancellation and whitelist-only usage", async () => {
  const clock = ramClock(),
    api = await modelApi(clock),
    records = [];
  const owner = new api.ModelCapacityOwner(clock, {
    runtimeId,
    emit: (record) => records.push(plain(api.modelRequestLogEventSchema.parse(record))),
  });
  owner.apply(1, capacityConfig());
  const binding = owner.bind({ kind: "model", name: "fixture" });
  const secret = "PRIVATE-DATA-SENTINEL",
    base = {
      alias: "fixture",
      provider: "fixture",
      model: "fixture-model",
      baseUrl: `https://invalid.test/${secret}?token=${secret}`,
      apiKey: secret,
      contextWindow: 8192,
      maxOutputTokens: 32,
      retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
    };
  const reference = (bound, purpose) => ({
    owner,
    binding,
    configRevision: 1,
    context: { purpose, taskId, rootTaskId },
    log: { provider: bound.provider, model: bound.alias, wire: bound.wire },
  });
  const cases = [
    [
      api.ChatCompletionsAdapter,
      "openai-chat-completions",
      "subtask",
      {
        choices: [{ message: { role: "assistant", content: secret }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, secret },
      },
    ],
    [
      api.AnthropicMessagesAdapter,
      "anthropic-messages",
      "memory",
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: secret }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          secret,
        },
      },
    ],
    [
      api.OpenAIResponsesAdapter,
      "openai-responses",
      "review",
      {
        status: "completed",
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: secret }] },
        ],
        usage: { input_tokens: 4, output_tokens: 2, secret },
      },
    ],
  ];
  for (const [Adapter, wire, purpose, payload] of cases) {
    let sends = 0;
    const start = records.length,
      bound = { ...base, wire };
    const adapter = new Adapter(
      async (_url, init) => {
        sends++;
        assert.ok(init.body.includes(secret));
        if (wire === "openai-chat-completions" && sends === 1)
          return new Response(
            JSON.stringify({ error: { message: secret, type: "server_error" } }),
            { status: 503, headers: { "x-request-id": secret } },
          );
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "x-request-id": secret },
        });
      },
      () => reference(bound, purpose),
    );
    const result = await adapter.complete(bound, { messages: [{ role: "user", content: secret }] });
    assert.equal(result.text, secret);
    const own = records.slice(start),
      requests = own.filter((event) => event.phase === "request");
    assert.equal(requests.length, 1);
    assert.equal(new Set(own.map((event) => event.requestId)).size, 1);
    assert.deepEqual(
      own.filter((event) => event.phase === "sent").map((event) => event.attempt),
      wire === "openai-chat-completions" ? [1, 2] : [1],
    );
    assert.equal(own.filter((event) => event.phase === "logical-finished").length, 1);
    const usage = own.findLast((event) => event.phase === "usage");
    assert.equal(usage.usage.state, "actual", wire);
    assert.equal(usage.usage.tokens.inputTokens, 4);
    assert.equal(usage.usage.tokens.outputTokens, 2);
    assert.ok(own.some((event) => event.phase === "finished" && event.resourcesClosed));
    assert.ok(own.every((event) => event.taskId === taskId && event.purpose === purpose));
  }

  const heldRequest = owner.createRequest(binding, {
    purpose: "discovery",
    demand: { kind: "token-free" },
  });
  const held = await owner.acquire(heldRequest);
  assert.equal(owner.markSent(held), true);
  const controller = new AbortController(),
    waitingStart = records.length,
    bound = { ...base, wire: "openai-chat-completions" };
  const waiting = new api.ChatCompletionsAdapter(deny, () =>
    reference(bound, "compaction"),
  ).complete(bound, { messages: [{ role: "user", content: secret }], signal: controller.signal });
  const waitingResult = waiting.then(
    () => {
      throw new Error("queued request unexpectedly sent");
    },
    (error) => error,
  );
  await until(() => records.slice(waitingStart).some((event) => event.phase === "queued"));
  clock.advance(7);
  controller.abort(new Error(secret));
  await waitingResult;
  const unsent = records.slice(waitingStart);
  assert.ok(unsent.some((event) => event.phase === "cancelled" && !event.sent));
  assert.ok(!unsent.some((event) => event.phase === "sent"));
  assert.equal(owner.finish(held, undefined, true), true);
  owner.requestLog.end(heldRequest);

  const streamStart = records.length,
    streamAbort = new AbortController();
  let cancelled = 0;
  const stream = new api.ChatCompletionsAdapter(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: secret } }] })}\n\n`,
              ),
            );
          },
          cancel() {
            cancelled++;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    () => reference(bound, "conversation"),
  );
  const iterator = stream
    .stream(bound, { messages: [{ role: "user", content: secret }], signal: streamAbort.signal })
    [Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  streamAbort.abort(new Error(secret));
  await iterator.return();
  const partial = records.slice(streamStart);
  assert.ok(partial.some((event) => event.phase === "cancelled" && event.sent));
  assert.ok(partial.some((event) => event.phase === "usage" && event.usage.state === "unknown"));
  assert.ok(partial.some((event) => event.phase === "finished" && event.resourcesClosed));
  assert.equal(cancelled, 1);
  assert.ok(
    !JSON.stringify(records).includes(secret),
    "prompt, response, key, URL, header, error and raw usage never enter log records",
  );
  owner.close();
  await owner.drain();
  assert.equal(owner.hasActiveWork, false);
});

test("B: log files preserve days and size segments, bounded admission and original failed handles", async () => {
  const ram = ramAppendFiles(dataRoot),
    clock = ramClock(),
    api = await logApi(ram, clock);
  const logs = new api.RuntimeLogs(dataRoot, runtimeId);
  const stderr = new EventEmitter(),
    terminalWrites = [];
  const originalWrite = (chunk, encodingOrCallback, callback) => {
    terminalWrites.push(String(chunk));
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return false;
  };
  stderr.write = originalWrite;
  const diagnostics = await sourceGraph(
    [["captureDaemonDiagnostics", "api/daemon-diagnostics"]],
    new Map(),
    { process: { stderr } },
  );
  const restoreStderr = diagnostics.captureDaemonDiagnostics(logs);
  let acknowledged = 0;
  assert.equal(
    stderr.write("PRIVATE-STDERR-SENTINEL", "utf8", () => acknowledged++),
    false,
  );
  assert.equal(acknowledged, 1);
  assert.deepEqual(terminalWrites, ["PRIVATE-STDERR-SENTINEL"]);
  restoreStderr();
  assert.equal(stderr.write, originalWrite);
  await logs.drain();
  logs.daemon("starting");
  await logs.drain();
  clock.advance(24 * 60 * 60 * 1000);
  logs.daemon("ready");
  await logs.drain();
  clock.advance(-24 * 60 * 60 * 1000);
  logs.daemon("diagnostic");
  await logs.drain();
  const dayFiles = [...ram.files].filter(([name]) => name.includes(`daemon-${runtimeId}`));
  assert.equal(
    dayFiles.length,
    3,
    "day rollback creates a fresh segment without replacing prior bytes",
  );
  assert.equal(new Set(dayFiles.map(([name]) => name)).size, 3);
  assert.deepEqual(
    dayFiles.flatMap(([, file]) =>
      file.bytes
        .toString()
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).code),
    ),
    ["unstructured_omitted", "starting", "ready", "diagnostic"],
  );
  assert.ok(dayFiles.every(([, file]) => !file.bytes.includes("PRIVATE-STDERR-SENTINEL")));
  const priorCount = logs.status().confirmed;
  logs.daemon("diagnostic");
  const flushing = logs.drain();
  await Promise.resolve().then(() => logs.daemon("diagnostic"));
  await flushing;
  await logs.drain();
  assert.equal(logs.status().confirmed, priorCount + 2);
  assert.equal(logs.status().pending, 0);
  await logs.close();
  assert.equal(logs.physicallyClosed, true);

  const largeId = uuid(10),
    large = new api.RuntimeLogs(dataRoot, largeId);
  const record = modelRecord(largeId, clock, { provider: "p".repeat(512), model: "m".repeat(512) });
  const target = Math.ceil((8 * 1024 * 1024) / (Buffer.byteLength(JSON.stringify(record)) + 1)) + 2;
  assert.ok(target < 8192, "finite eight-MiB rotation load");
  for (let n = 0; n < target; n++) {
    large.modelObserver.emit(record);
    if (n % 128 === 127) await large.drain();
  }
  await large.drain();
  const sizeFiles = [...ram.files].filter(([name]) => name.includes(`model-${largeId}`));
  assert.equal(sizeFiles.length, 2);
  assert.ok(sizeFiles.every(([, file]) => file.bytes.length <= 8 * 1024 * 1024));
  assert.equal(
    sizeFiles.reduce(
      (sum, [, file]) => sum + file.bytes.toString().trimEnd().split("\n").length,
      0,
    ),
    target,
  );
  assert.equal(large.status().confirmed, target);
  await large.close();

  const countLimited = new api.RuntimeLogs(dataRoot, uuid(11));
  for (let n = 0; n < 1100; n++) countLimited.daemon("diagnostic");
  assert.ok(countLimited.status().dropped > 0);
  await countLimited.drain();
  assert.equal(countLimited.status().confirmed + countLimited.status().dropped, 1100);
  await countLimited.close();
  const byteId = uuid(12),
    byteLimited = new api.RuntimeLogs(dataRoot, byteId);
  for (let n = 0; n < 1024; n++) byteLimited.modelObserver.emit({ ...record, runtimeId: byteId });
  assert.ok(byteLimited.status().dropped > 0, "byte budget rejects before count budget");
  await byteLimited.drain();
  assert.equal(byteLimited.status().confirmed + byteLimited.status().dropped, 1024);
  await byteLimited.close();

  const broken = new api.RuntimeLogs(dataRoot, uuid(13));
  ram.failWrite(7);
  broken.daemon("ready");
  await broken.drain();
  assert.equal(broken.status().state, "failed");
  assert.equal(broken.status().unconfirmed, 1);
  const partial = [...ram.files].find(([name]) => name.includes(uuid(13)))[1];
  const originalPartial = Buffer.from(partial.bytes);
  broken.daemon("diagnostic");
  await broken.drain();
  assert.deepEqual(partial.bytes, originalPartial);
  ram.failClose();
  await assert.rejects(broken.close(), /关闭/);
  assert.equal(broken.status().state, "close_failed");
  assert.equal(ram.active.size, 1);
  await broken.close();
  assert.equal(ram.active.size, 0);

  const invalid = new api.RuntimeLogs(dataRoot, uuid(14));
  invalid.modelObserver.emit(modelRecord(uuid(14), clock, { prompt: "PRIVATE-PROMPT-SENTINEL" }));
  await invalid.drain();
  assert.equal(invalid.status().reason, "invalid_record");
  assert.equal(invalid.status().confirmed, 0);
  await invalid.close();
  assert.ok(
    [...ram.files.values()].every((file) => !file.bytes.includes("PRIVATE-PROMPT-SENTINEL")),
  );
  assert.equal(ram.active.size, 0);
});

test("D: real log RPC, offline query and CLI preserve filters, captured pages and error ownership", async () => {
  const ram = ramAppendFiles(dataRoot),
    clock = ramClock();
  const schema = await sourceGraph([["modelRequestLogEventSchema", "core/model/request-log"]]);
  const ports = filePorts(ram);
  let online;
  ports.set("@codant/core/model", schema);
  ports.set("@codant/core/platform", { dataRoot: (root) => root ?? dataRoot });
  ports.set(sourceUrl("api/task-query-client"), {
    requestLogQuery: (method, params) => online(method, params),
  });
  const api = await sourceGraph(
    [
      ["RuntimeLogs", "api/runtime-logs"],
      ["LogReader", "api/log-reader"],
      ["LogRequests", "api/log-rpc"],
      ["createLogClient", "api/log-client"],
      ["requestLogQuery", "api/log-query"],
      ["logListParamsSchema,logReadParamsSchema", "api/log-protocol"],
    ],
    ports,
    { Error, AggregateError, process: { stderr: { write: () => true } }, ...clock.globals },
  );
  const logs = new api.RuntimeLogs(dataRoot, runtimeId);
  const big = modelRecord(runtimeId, clock, { provider: "p".repeat(512), model: "m".repeat(512) });
  for (let n = 0; n < 250; n++) logs.modelObserver.emit({ ...big, requestId: `${runtimeId}:${n}` });
  await logs.drain();
  assert.equal(logs.status().confirmed, 250);
  const replies = new Map();
  let current = true,
    serial = 0,
    calls = 0;
  const rpc = new api.LogRequests({
    logs,
    version: "0.14",
    run(operation, fail) {
      void operation().catch(fail);
    },
    send(value) {
      replies.get(value.id).resolve(value.result);
      replies.delete(value.id);
      return true;
    },
    fail(id, code, message) {
      replies.get(id).reject(Object.assign(new Error(message), { code }));
      replies.delete(id);
    },
  });
  online = (method, params) => {
    calls++;
    const id = String(++serial),
      result = deferred();
    replies.set(id, result);
    assert.equal(rpc.handle(id, method, params), true);
    return result.promise;
  };
  const client = api.createLogClient({ call: online, isCurrent: () => current });
  assert.equal((await client.status()).mode, "online");
  const first = await client.list({ kind: "model", taskId, limit: 2 });
  assert.equal(first.data.length, 2);
  assert.ok(first.nextCursor);
  const next = await client.list({ kind: "model", taskId, limit: 2, cursor: first.nextCursor });
  assert.ok(next.data[0].offset > first.data[1].offset);
  await assert.rejects(client.list({ kind: "model", taskId: uuid(90), cursor: first.nextCursor }));
  const fileId = first.data[0].fileId,
    original = await client.read({ fileId });
  assert.ok(original.nextCursor);
  logs.modelObserver.emit({ ...big, requestId: `${runtimeId}:APPENDED` });
  await logs.drain();
  const second = await client.read({ fileId, cursor: original.nextCursor });
  assert.equal(second.fromByte, original.toByte);
  assert.equal(second.capturedBytes, original.capturedBytes);
  assert.ok(!second.content.includes(":APPENDED"));
  const sparse = await client.list({ kind: "model", taskId: uuid(90) });
  assert.equal(sparse.data.length, 0);
  assert.ok(sparse.nextCursor, "empty filtered page preserves finite scanning progress");
  await assert.rejects(client.read({ fileId: "../run/daemon.log" }));

  const offline = await api.requestLogQuery(
    "log/status",
    {},
    { offline: true, dataDirectory: dataRoot },
  );
  assert.equal(offline.mode, "offline");
  assert.equal(offline.state, "unknown");
  assert.equal(offline.confirmed, null);
  const stdout = new EventEmitter(),
    output = [];
  stdout.write = (text) => {
    output.push(String(text));
    return true;
  };
  const cli = await sourceGraph(
    [["runLogsCommand", "cli/logs-command"]],
    new Map([
      ["@codant/api/log-query", { requestLogQuery: api.requestLogQuery }],
      ["@codant/api/log-protocol", api],
    ]),
    { process: { stdout } },
  );
  assert.equal(await cli.runLogsCommand(["status", "--offline"]), 0);
  assert.equal(JSON.parse(output.pop()).state, "unknown");
  assert.equal(
    await cli.runLogsCommand(["list", "--kind", "model", "--task", taskId, "--limit", "2"]),
    0,
  );
  assert.equal(JSON.parse(output.pop()).data.length, 2);
  assert.equal(
    await cli.runLogsCommand(["read", fileId, "--cursor", original.nextCursor, "--offline"]),
    0,
  );
  assert.equal(JSON.parse(output.pop()).fromByte, original.toByte);
  await assert.rejects(cli.runLogsCommand(["status", "--offline", "--offline"]));
  current = false;
  const before = calls;
  await assert.rejects(client.status(), /连接/);
  assert.equal(calls, before);
  current = true;
  const unsupported = api.createLogClient({
    isCurrent: () => true,
    call: async () => {
      throw Object.assign(new Error("unsupported"), { code: -32601 });
    },
  });
  await assert.rejects(unsupported.status(), (error) => error.code === -32601);
  const malformedId = `2026-10-12/model-${uuid(18)}-0000000001.jsonl`,
    malformedPath = path.join(dataRoot, "logs", malformedId);
  const canonical = JSON.stringify(modelRecord(uuid(18), clock));
  ram.put(
    malformedPath,
    canonical.replace(
      '"provider":"provider"',
      '"provider":"PRIVATE-HIDDEN-SENTINEL","provider":"provider"',
    ) + "\n",
  );
  await assert.rejects(api.requestLogQuery("log/read", { fileId: malformedId }, { offline: true }));
  const providerAt = canonical.indexOf('"provider":"provider"') + '"provider":"'.length;
  ram.put(
    malformedPath,
    Buffer.concat([
      Buffer.from(canonical.slice(0, providerAt)),
      Buffer.from([0xff]),
      Buffer.from(canonical.slice(providerAt + "provider".length) + "\n"),
    ]),
  );
  await assert.rejects(api.requestLogQuery("log/read", { fileId: malformedId }, { offline: true }));
  const name = path.join(dataRoot, "logs", fileId),
    old = ram.get(name).bytes;
  ram.put(name, Buffer.from(old));
  await assert.rejects(client.read({ fileId, cursor: original.nextCursor }), /source-changed/);
  assert.equal(replies.size, 0);
  await logs.close();
  assert.equal(ram.active.size, 0);
});

async function historyApi(ram, clock) {
  const require = createRequire(new URL("../../core/package.json", import.meta.url));
  // Same synchronous parsers reviewed in DDD37; no Node stream or native IO is exported.
  const [parser, definitions] = await Promise.all([
    import(pathToFileURL(require.resolve("stream-json/core/parser.js")).href),
    import(pathToFileURL(require.resolve("stream-chain/defs.js")).href),
  ]);
  const ports = filePorts(ram);
  ports.set("stream-json/core/parser.js", { jsonParser: parser.jsonParser });
  ports.set("stream-chain/defs.js", {
    none: definitions.none,
    getManyValues: definitions.getManyValues,
  });
  return sourceGraph(
    [
      ["SessionHistoryWriter", "core/ant/session-history-writer"],
      ["HistorySource,historySegmentsDirectory,historySegmentPath", "core/ant/history-source"],
      ["SessionHistoryReader", "core/ant/session-history-reader"],
      ["readHistoryCatalog", "core/ant/history-catalog"],
      ["loadModelHistory", "core/ant/history-manager"],
      ["snapshotHistory", "core/ant/history-snapshot"],
      ["TaskHistoryReader", "core/ant/task-history-reader"],
      ["ModelViewFiles", "core/ant/model-view"],
    ],
    ports,
    { Error, AggregateError, ...clock.globals },
  );
}

async function startupDiagnosticFrame(t) {
  const require = createRequire(new URL("../../cli/package.json", import.meta.url));
  const React = require("react"),
    jsx = require("react/jsx-runtime"),
    ink = path.dirname(require.resolve("ink"));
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
  const stats = await sourceGraph([
    ["deriveWorkspaceDiffStats,summarizeWorkspaceDiffStats", "api/workspace-diff-stats"],
  ]);
  const api = await sourceGraph(
    [
      ["TuiView,fitScreenModel", "cli/tui/view"],
      ["computeLayout", "cli/tui/layout"],
    ],
    new Map([
      ["react", React],
      ["react/jsx-runtime", jsx],
      ["ink", { Box, Text }],
      ["string-width", { default: stringWidth }],
      ["@codant/api/workspace-diff-stats", stats],
    ]),
  );
  // Read the exact production message; the native daemon-spawn branch is never imported/executed.
  const source = readFileSync(new URL(sourceUrl("cli/tui/daemon-bootstrap")), "utf8");
  const text = source.match(/"(自动启动失败；用 codant logs list --offline[^"\r\n]+)"/u)?.[1];
  assert.ok(text);
  const columns = 100,
    rows = 28;
  const model = api.fitScreenModel({
    layout: api.computeLayout({ columns, rows, hasMessages: true }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "RAM",
    version: "fixture",
    probe: { status: "fail" },
    messages: [{ id: 1, text: "后台服务启动失败：" + text, at: new Date(0) }],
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
    swarmOpen: false,
    exitConfirm: false,
    screenReader: false,
  });
  const frame = renderToString(React.createElement(api.TuiView, { model }), { columns });
  assert.ok(frame.split("\n").length <= rows - 1);
  assert.ok(frame.split("\n").every((line) => stringWidth(line) <= columns));
  assert.match(frame.replace(/\n/gu, ""), /codant logs list --offline/);
  assert.match(frame.replace(/\n/gu, ""), /codant serve/);
  t.diagnostic(
    `Actual startup diagnostic 100x28 (bootstrap source SHA256 ${sha(source)}; native bootstrap not executed):\n${frame}`,
  );
}

test("D2: sparse log listing verifies a bounded slice without re-reading the full file per page", async (t) => {
  const ram = ramAppendFiles(dataRoot),
    clock = ramClock();
  let physicalBytes = 0;
  let changeAfterRead;
  const day = "2026-10-12";
  let directoryUnavailable = false;
  const ports = filePorts({
    ...ram,
    fs: {
      ...ram.fs,
      lstat: async (name, options) => {
        if (directoryUnavailable && name === path.join(dataRoot, "logs", day))
          throw Object.assign(new Error("Original log directory unavailable"), { code: "ENOENT" });
        return ram.fs.lstat(name, options);
      },
      open: async (...args) => {
        const handle = await ram.fs.open(...args);
        const read = handle.read;
        handle.read = async (...args) => {
          const result = await read(...args);
          physicalBytes += result.bytesRead;
          changeAfterRead?.();
          return result;
        };
        return handle;
      },
    },
  });
  ports.set(
    "@codant/core/model-request-log",
    await sourceGraph([["modelRequestLogEventSchema", "core/model/request-log"]]),
  );
  const { LogReader, logRecordSchema } = await sourceGraph(
    [
      ["LogReader", "api/log-reader"],
      ["logRecordSchema", "api/log-protocol"],
    ],
    ports,
    { Error },
  );
  const fileId = `${day}/model-${runtimeId}-0000000001.jsonl`;
  const record = modelRecord(runtimeId, clock, {
    provider: "p".repeat(512),
    model: "m".repeat(512),
  });
  const line = (value) => JSON.stringify(logRecordSchema.parse(value)) + "\n";
  const prefix = line(record).repeat(320);
  const match = { ...record, taskId: uuid(90) };
  const original = Buffer.from(prefix + line(match));
  const file = path.join(dataRoot, "logs", fileId);
  ram.put(file, original);
  const reader = new LogReader(dataRoot);
  const filter = { kind: "model", taskId: match.taskId };
  try {
    const first = await reader.list(filter);
    assert.equal(first.data.length, 0);
    assert.ok(first.nextCursor);
    assert.ok(first.scannedBytes >= 256 * 1024 && first.scannedBytes < original.length);
    assert.ok(
      physicalBytes <= 4 * original.length,
      `Unexpected physical reads: ${physicalBytes} for ${original.length} bytes`,
    );
    t.diagnostic(`Sparse query read ${physicalBytes} bytes for a ${original.length}-byte file`);
    const append = await ram.fs.open(file, "a");
    try {
      await append.appendFile(line({ ...match, requestId: `${runtimeId}:appended` }));
    } finally {
      await append.close();
    }
    const second = await reader.list({ ...filter, cursor: first.nextCursor });
    assert.equal(second.nextCursor, null);
    assert.equal(second.data.length, 1);
    assert.equal(second.data[0].fileId, fileId);
    assert.equal(second.data[0].offset, Buffer.byteLength(prefix));
    assert.equal(second.data[0].record.taskId, match.taskId);
    changeAfterRead = () => {
      changeAfterRead = undefined;
      ram.put(file, ram.get(file).bytes);
    };
    await assert.rejects(reader.list({ ...filter, cursor: first.nextCursor }), /source-changed/);
    const stable = await reader.list(filter);
    assert.ok(stable.nextCursor);
    changeAfterRead = () => {
      changeAfterRead = undefined;
      directoryUnavailable = true;
    };
    await assert.rejects(reader.list({ ...filter, cursor: stable.nextCursor }), /source-changed/);
    directoryUnavailable = false;
    ram.put(file, line(record) + "{}\n");
    await assert.rejects(reader.list({ kind: "model", limit: 1 }));
  } finally {
    await reader.close();
  }
  assert.equal(ram.active.size, 0);
});

test("D3: the log date filter accepts valid UTC dates, including leap day", async () => {
  const ports = new Map([
    [
      "@codant/core/model-request-log",
      await sourceGraph([["modelRequestLogEventSchema", "core/model/request-log"]]),
    ],
  ]);
  const { logListParamsSchema } = await sourceGraph(
    [["logListParamsSchema", "api/log-protocol"]],
    ports,
  );
  for (const date of ["2024-02-29", "2026-12-04"])
    assert.equal(logListParamsSchema.parse({ date }).date, date);
  for (const date of ["2026-02-29", "2026-04-31", "2026-13-01", "2026-00-01"])
    assert.equal(logListParamsSchema.safeParse({ date }).success, false, date);
});

test("C: original histories remain intact while segmented writers, recovery, readers and snapshots share all confirmed bytes", async (t) => {
  const ram = ramAppendFiles(dataRoot),
    clock = ramClock(),
    api = await historyApi(ram, clock);
  const dir = path.join(dataRoot, "sessions"),
    id = "session-original",
    rawPath = path.join(dir, id + ".jsonl");
  const line = (role, content, extra = {}) => JSON.stringify({ role, content, ...extra }) + "\n";
  const old = line("user", "original question"),
    first = line("assistant", "first answer " + "中".repeat(6000));
  const second = line("user", "next day follow-up"),
    recovered = line("assistant", "accepted after sync retry");
  ram.put(rawPath, old);
  const oldArcPath = path.join(dir, id + ".arc-1.jsonl"),
    oldArc = line("user", "old archive stays available");
  ram.put(oldArcPath, oldArc);
  const writer = new api.SessionHistoryWriter(dir, id, { segmented: true });
  await writer.append(first);
  assert.equal(
    ram.get(rawPath).bytes.toString(),
    old,
    "segmentation never rewrites the legacy base",
  );
  const captured = await api.HistorySource.open(rawPath),
    capturedHash = await captured.hash();
  assert.equal(capturedHash, sha(old + first));
  clock.advance(24 * 60 * 60 * 1000);
  await writer.append(second);
  assert.equal(
    await captured.hash(),
    capturedHash,
    "captured history excludes later accepted segments",
  );
  assert.equal(
    Number((await captured.stat({ bigint: true })).size),
    Buffer.byteLength(old + first),
  );
  await captured.close();
  ram.failSync();
  await assert.rejects(writer.append(recovered));
  assert.equal(writer.hasUnconfirmedWork, true);
  await writer.drain();
  assert.equal(writer.hasUnconfirmedWork, false);
  const expected = old + first + second + recovered;
  const source = await api.HistorySource.open(rawPath),
    chunks = [],
    segments = [];
  for await (const record of source.lines()) chunks.push(record.raw);
  for await (const segment of source.segments()) segments.push(plain(segment));
  assert.equal(chunks.join(""), expected, "recover confirms the original accepted batch once");
  assert.equal(await source.hash(), sha(expected));
  assert.equal(segments.length, 3);
  await source.close();
  const restarted = new api.SessionHistoryWriter(dir, id, { segmented: true });
  await restarted.recover();
  assert.equal((await restarted.checkpoint()).sha256, sha(expected));

  const reader = await api.SessionHistoryReader.open(dir, id, "sessions"),
    fragments = [];
  let cursor = 0,
    pages = 0;
  for (;;) {
    assert.ok(pages++ < 16, "finite session pages");
    const page = await reader.read(cursor);
    assert.equal(page.progress.totalBytes, Buffer.byteLength(expected));
    fragments.push(...page.fragments);
    if (page.done) break;
    assert.ok(page.nextCursor > cursor);
    cursor = page.nextCursor;
  }
  await reader.close();
  assert.ok(pages > 1, "large visible history is paged across segment boundaries");
  assert.equal(
    fragments
      .filter((part) => part.kind === "text" && part.field === "content")
      .map((part) => part.text)
      .join(""),
    [
      "original question",
      "first answer " + "中".repeat(6000),
      "next day follow-up",
      "accepted after sync retry",
    ].join(""),
  );
  const restored = await api.loadModelHistory(dir, id);
  assert.deepEqual(
    restored.items.map((item) => item.message.content).join("\n"),
    [
      "original question",
      "first answer " + "中".repeat(6000),
      "next day follow-up",
      "accepted after sync retry",
    ].join("\n"),
  );
  const catalog = await api.readHistoryCatalog(dir, { source: "sessions", limit: 8 });
  assert.equal(catalog.data.find((row) => row.id === id).size, Buffer.byteLength(expected));
  const archivePath = await api.snapshotHistory(dir, id);
  assert.equal(path.basename(archivePath), id + ".arc-2.jsonl");
  const archive = await api.HistorySource.open(archivePath);
  assert.equal(await archive.hash(), sha(expected));
  await archive.close();
  const legacyArchive = await api.HistorySource.open(oldArcPath);
  assert.equal(await legacyArchive.hash(), sha(oldArc));
  await legacyArchive.close();
  assert.equal(ram.get(oldArcPath).bytes.toString(), oldArc);

  const taskDir = path.join(dataRoot, "tasks"),
    taskWriter = new api.SessionHistoryWriter(taskDir, taskId, { segmented: true });
  const taskRecord = (recordId, generation, content) =>
    line("assistant", content, {
      version: 1,
      source: "worker-task-history",
      taskId,
      rootTaskId,
      agentId: "worker",
      generation,
      recordId,
      envelope: { id: recordId },
    });
  await taskWriter.append(taskRecord("task-record-1", 1, "previous generation result"));
  clock.advance(24 * 60 * 60 * 1000);
  await taskWriter.append(taskRecord("task-record-2", 2, "resumed generation result"));
  const owner = new api.ModelViewFiles(),
    taskReader = new api.TaskHistoryReader(owner);
  const taskPage = await taskReader.read(taskDir, {
    taskId,
    rootTaskId,
    kind: "all",
    source: "raw",
  });
  assert.equal(taskPage.state, "readable");
  assert.equal(taskPage.complete, true);
  assert.deepEqual(
    plain(taskPage.data.filter((part) => part.field === "content").map((part) => part.text)),
    ["previous generation result", "resumed generation result"],
  );
  assert.equal((await owner.drain()).length, 0);
  await taskWriter.drain();

  // One accepted long record is not split. The next append rotates by the real eight-MiB threshold.
  const largeId = "large-batch",
    largePath = path.join(dir, largeId + ".jsonl"),
    large = new api.SessionHistoryWriter(dir, largeId, { segmented: true });
  const largePayload = line("assistant", "x".repeat(8 * 1024 * 1024)),
    tail = line("user", "after long record");
  await large.append(largePayload);
  await large.append(tail);
  await large.drain();
  const largeSource = await api.HistorySource.open(largePath),
    largeSegments = [];
  for await (const segment of largeSource.segments()) largeSegments.push(plain(segment));
  assert.equal(largeSegments.length, 3);
  assert.equal(largeSegments[1].bytes, Buffer.byteLength(largePayload));
  assert.equal(await largeSource.hash(), sha(largePayload + tail));
  await largeSource.close();
  assert.equal(ram.get(rawPath).bytes.toString(), old);
  await restarted.drain();
  ram.hide(api.historySegmentPath(rawPath, segments[1]));
  await assert.rejects(api.HistorySource.open(rawPath), /缺失|ENOENT/);
  assert.equal(ram.active.size, 0, "all RAM file owners physically close");
  await startupDiagnosticFrame(t);
});

test("C-checkpoint: logical guidance checkpoints retain the complete-line requirement", async () => {
  const ram = ramAppendFiles(dataRoot),
    clock = ramClock();
  const api = await sourceGraph(
    [["SessionHistoryWriter", "core/ant/session-history-writer"]],
    filePorts(ram),
    { Error, AggregateError, ...clock.globals },
  );
  const directory = path.join(dataRoot, "checkpoint"),
    row = JSON.stringify({ role: "user", content: "original history" });
  ram.put(path.join(directory, "unterminated.jsonl"), row);
  const incomplete = new api.SessionHistoryWriter(directory, "unterminated", { segmented: true });
  await incomplete.recover();
  await assert.rejects(incomplete.checkpoint(), /末行|完整/);
  assert.equal(ram.get(path.join(directory, "unterminated.jsonl")).bytes.toString(), row);
  ram.put(path.join(directory, "complete.jsonl"), row + "\n");
  const complete = new api.SessionHistoryWriter(directory, "complete", { segmented: true });
  await complete.recover();
  const checkpoint = await complete.checkpoint();
  assert.equal(checkpoint.bytes, Buffer.byteLength(row + "\n"));
  assert.equal(checkpoint.sha256, sha(row + "\n"));
  await incomplete.drain();
  await complete.drain();
  assert.equal(ram.active.size, 0);
});

const retainedMemoryDiagnostics = new Set();
test("E: current memory failure metadata persists through the original owner and log RPC without private report data", async () => {
  assert.equal(retainedMemoryDiagnostics.size, 0);
  const ram = ramAppendFiles(dataRoot),
    clock = ramClock(),
    records = [],
    replies = new Map();
  const graph = { ram, clock, records, replies };
  retainedMemoryDiagnostics.add(graph);
  const own = (promise) => {
    const record = { promise, phase: "pending", reason: undefined };
    records.push(record);
    record.observer = promise.then(
      () => {
        record.phase = "fulfilled";
      },
      (cause) => {
        record.phase = "rejected";
        record.reason = cause;
      },
    );
    return promise;
  };
  try {
    const ports = filePorts(ram),
      terminal = [],
      fatal = [];
    ports.set("@codant/core/bus", {
      BusStorageError: function () {
        deny("unused bus fatal");
      },
    });
    ports.set("@codant/core/model", {
      ModelDiscoveryFailure: function () {
        deny("unused model discovery");
      },
    });
    const api = await sourceGraph(
      [
        ["DefaultSwarmOwner", "api/default-swarm-owner"],
        ["RuntimeLogs", "api/runtime-logs"],
        ["LogRequests", "api/log-rpc"],
        [
          "daemonLogRecordSchema,logStatusResponseSchema,logListResponseSchema,logReadResponseSchema",
          "api/log-protocol",
        ],
      ],
      ports,
      {
        Error,
        AggregateError,
        ...clock.globals,
        process: {
          stderr: {
            write: (message) => {
              terminal.push(message);
              return true;
            },
          },
        },
        clearInterval: (timer) => assert.equal(timer, undefined),
      },
    );
    const logs = new api.RuntimeLogs(dataRoot, uuid(101));
    const owner = new api.DefaultSwarmOwner((error) => fatal.push(error), logs);
    Object.assign(graph, { api, logs, owner });
    const secret = "PRIVATE-MEMORY-SOURCE-CREDENTIAL",
      current = {
        kind: "memory-phase1",
        jobId: "sha256-v1:" + "a".repeat(64),
        runId: uuid(102),
        reason: "processing_failed",
      },
      other = { ...current, jobId: "sha256-v1:" + "b".repeat(64), runId: uuid(103) },
      original = new Error(secret + " C:/private/source.jsonl");
    const notice = {
      reason: "job_failed",
      message: secret,
      cause: original,
      failure: { ...current, cause: original, path: secret },
      report: {
        failures: [
          { ...current, cause: original },
          { ...other, cause: original },
        ],
      },
    };
    graph.notice = notice;
    logs.daemon("ready");
    logs.daemon("diagnostic");
    assert.doesNotThrow(() => owner.handleMemoryDegraded(notice));
    await own(logs.drain());
    assert.deepEqual(fatal, []);
    assert.equal(terminal.length, 1);
    assert.ok(terminal[0].includes(secret), "original terminal notice is retained");
    assert.equal(notice.cause, original);
    let serial = 0;
    const rpc = new api.LogRequests({
      logs,
      version: "0.14",
      run(operation, fail) {
        const originalPromise = own(operation());
        own(originalPromise.catch(fail));
      },
      send(value) {
        replies.get(value.id).resolve(value.result);
        replies.delete(value.id);
        return true;
      },
      fail(id, code) {
        replies.get(id).reject(Object.assign(new Error("RAM log RPC rejected"), { code }));
        replies.delete(id);
      },
    });
    const query = (method, params) => {
      const id = "memory-log-" + ++serial,
        result = deferred();
      own(result.promise);
      replies.set(id, result);
      assert.equal(rpc.handle(id, method, params), true);
      return result.promise;
    };
    const status = api.logStatusResponseSchema.parse(await query("log/status", {}));
    assert.equal(status.runtimeId, logs.runtimeId);
    assert.equal(status.confirmed, 3);
    for (const key of ["pending", "dropped", "unconfirmed", "observerFailures"])
      assert.equal(status[key], 0);
    const page = api.logListResponseSchema.parse(
      await query("log/list", { kind: "daemon", limit: 16 }),
    );
    assert.equal(page.data.length, 3, "only one current failure, never full report replay");
    const rows = page.data.map((item) => item.record);
    for (const row of rows) assert.equal(row.runtimeId, logs.runtimeId);
    assert.equal(rows[0].code, "ready");
    assert.equal(rows[1].code, "diagnostic");
    assert.equal(Object.hasOwn(rows[1], "diagnostic"), false, "old v1 diagnostic remains readable");
    assert.deepEqual(plain(rows[2].diagnostic), {
      component: "memory",
      reason: "job_failed",
      failure: current,
    });
    const file = api.logReadResponseSchema.parse(
      await query("log/read", { fileId: page.data[0].fileId }),
    );
    assert.equal(file.nextCursor, null);
    assert.deepEqual(
      file.content
        .trimEnd()
        .split("\n")
        .map((line) => plain(api.daemonLogRecordSchema.parse(JSON.parse(line)))),
      plain(rows),
    );
    assert.equal(file.content.includes(secret), false);
    assert.equal(file.content.includes(other.runId), false);
    assert.equal(file.content.includes("cause"), false);
    assert.equal(file.content.includes("source.jsonl"), false);
    assert.equal(replies.size, 0);
    for (const diagnostic of [
      { component: "memory", reason: "arbitrary" },
      { ...rows[2].diagnostic, message: secret },
      { ...rows[2].diagnostic, failure: { ...current, kind: "arbitrary" } },
      { ...rows[2].diagnostic, failure: { ...current, reason: "arbitrary" } },
      { ...rows[2].diagnostic, failure: { ...current, jobId: secret } },
      { ...rows[2].diagnostic, failure: { ...current, runId: secret } },
      { ...rows[2].diagnostic, failure: { ...current, cause: secret } },
    ])
      assert.equal(api.daemonLogRecordSchema.safeParse({ ...rows[2], diagnostic }).success, false);
    assert.equal(api.daemonLogRecordSchema.safeParse({ ...rows[2], code: "ready" }).success, false);
    assert.doesNotThrow(() => logs.memoryDiagnostic({ ...rows[2].diagnostic, message: secret }));
    assert.equal(logs.status().dropped, 1);
    assert.equal(logs.status().reason, "invalid_record");
    await own(owner.close());
    assert.equal(owner.resourcesConfirmed, true);
    await own(logs.close());
    assert.equal(logs.physicallyClosed, true);

    const broken = new api.RuntimeLogs(dataRoot, uuid(104));
    const brokenOwner = new api.DefaultSwarmOwner((error) => fatal.push(error), broken);
    Object.assign(graph, { broken, brokenOwner });
    ram.failWrite();
    assert.doesNotThrow(() => brokenOwner.handleMemoryDegraded(notice));
    await own(broken.drain());
    assert.equal(broken.status().state, "failed");
    assert.equal(broken.status().reason, "io_failed");
    assert.equal(broken.status().unconfirmed, 1);
    assert.equal(broken.status().pending, 0);
    assert.deepEqual(fatal, []);
    assert.equal(notice.cause, original);
    await own(brokenOwner.close());
    await own(broken.close());
    assert.equal(broken.physicallyClosed, true);
    await Promise.all(records.map((record) => record.observer));
    assert.ok(records.every((record) => record.phase === "fulfilled"));
    assert.equal(ram.active.size, 0);
    assert.equal(clock.pending.size, 0);
    retainedMemoryDiagnostics.delete(graph);
  } catch (cause) {
    graph.cause = cause;
    throw cause; // Original graph remains strong; no finally close/re-drain/retry.
  }
});

test("DDD39 logs help and memory detail support ASCII output", async () => {
  const output = [];
  const calls = [];
  const runId = uuid(101);
  const readFailure = new Error("Original read failure");
  let detail = {
    version: 1,
    source: "memory-detail",
    runtimeId,
    atMs: 1,
    jobId: "sha256-v1:" + "a".repeat(64),
    runId,
    kind: "memory-task",
    phase: "extract",
    reason: "extract_response_invalid",
    finishReason: "stop",
    observedToolCalls: false,
  };
  const cli = await sourceGraph(
    [["runLogsCommand", "cli/logs-command"]],
    new Map([
      [
        "@codant/api/log-query",
        {
          requestLogQuery: deny,
          requestMemoryDetail: async (id) => {
            calls.push(id);
            if (id === uuid(103)) throw readFailure;
            return detail;
          },
        },
      ],
      ["@codant/api/log-protocol", { logListParamsSchema: {}, logReadParamsSchema: {} }],
    ]),
    { process: { stdout: { write: (value) => output.push(String(value)) } } },
  );
  async function asciiOutput(args) {
    assert.equal(await cli.runLogsCommand([...args, "--ascii"]), 0);
    assert.equal(output.length, 1);
    const text = output.pop();
    assert.match(text, /^[\x20-\x7e\n]+$/);
    return text;
  }

  assert.match(await asciiOutput(["help"]), /codant logs memory --run UUID \[--ascii\]/);
  assert.match(await asciiOutput(["--help"]), /Queries the running daemon/);
  assert.deepEqual(calls, []);
  const memory = ["memory", "--run", runId];
  const recorded = await asciiOutput(memory);
  assert.ok(recorded.includes("run=" + runId));
  assert.match(recorded, /Phase=extract Reason=extract_response_invalid/);
  assert.match(recorded, /Model reported a normal finish\. Memory processing failed\./);
  assert.match(recorded, /Tool calls=None observed/);
  assert.deepEqual(calls, [runId]);

  assert.equal(await cli.runLogsCommand(memory), 0);
  assert.match(output.pop(), /模型报告正常结束，记忆处理仍失败/);
  detail = { ...detail, observedToolCalls: true };
  assert.match(await asciiOutput(memory), /Tool calls=Observed/);
  detail = { ...detail, finishReason: null, observedToolCalls: null };
  assert.match(await asciiOutput(memory), /Finish status=Unknown\nTool calls=Unknown/);
  detail = null;
  assert.match(await asciiOutput(memory), /Memory finish details are unknown/);
  await assert.rejects(
    cli.runLogsCommand(["memory", "--run", uuid(103), "--ascii"]),
    (error) => error === readFailure,
  );
  await assert.rejects(cli.runLogsCommand(["memory", "--run", "--ascii"]), /Usage: .*--ascii/);
  assert.deepEqual(calls, [runId, runId, runId, runId, runId, uuid(103)]);
  assert.deepEqual(output, []);
});

test.after((context) => {
  const used = inventory();
  context.diagnostic("DDD39 actual source inputs " + JSON.stringify(used.sources));
  context.diagnostic("DDD39 RAM/pure ports " + JSON.stringify(used.ports));
});
