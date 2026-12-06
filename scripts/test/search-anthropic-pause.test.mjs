// DDD18 S7 NEW. Root alone runs after author/root same-SHA FULL safety gates.
// Actual Worker loops, request budget, Messages, HTTP, SSE/parser and collector.
// Fixed readonly inputs; bounded memory HTTP/clock/current-owner port and one memory tool.
// Fixed RAM ports; WorkerAnt/lease/authority construction is outside this loop verification.
import assert from "node:assert/strict";
import test from "node:test";

import { createAnthropicFixture } from "./fixtures/search-anthropic-current.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const ROOT = "memory-root";
const server = (id) => ({
  type: "server_tool_use",
  id,
  name: "web_search",
  input: { query: `query ${id}` },
  opaque: null,
});
const paused = (id) => [
  { type: "text", text: `暂停 ${id}` },
  server(id),
  { type: "redacted_thinking", data: `PRIVATE-CIPHER-${id}` },
];
const finalText = [{ type: "text", text: "最终正文" }];
const fnBlock = { type: "tool_use", id: "client", name: "memory_lookup", input: { done: true } };
function frames(content, reason, usage = {}) {
  return [
    {
      type: "message_start",
      message: {
        usage: usage.input_tokens === undefined ? {} : { input_tokens: usage.input_tokens },
      },
    },
    ...content.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: reason },
      usage: usage.output_tokens === undefined ? {} : { output_tokens: usage.output_tokens },
    },
    { type: "message_stop" },
  ];
}

async function closed({ maxRounds = 5, maxTurns = 5 } = {}) {
  const controller = new AbortController();
  const model = {
    alias: "memory-s7",
    provider: "fixture-anthropic",
    wire: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    model: "memory-model",
    apiKey: "memory-only-key",
    contextWindow: 128000,
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    streamIdleTimeoutMs: 300000,
  };
  const h = await createAnthropicFixture(model, "pause");
  const state = h.state;
  Object.assign(state, {
    events: [],
    toolCalls: [],
    binds: 0,
    leaseFailure: undefined,
    observerFailure: undefined,
    fnTools: [
      {
        name: "memory_lookup",
        parameters: {
          type: "object",
          properties: { done: { type: "boolean" } },
        },
      },
    ],
  });
  const hosted = { type: "web_search", vendor: "anthropic", settings: { maxUses: 2 } };
  const deny = () => {
    state.outside++;
    throw new Error("Outside the S7 owned RAM ports");
  };
  const assertCurrent = () => {
    controller.signal.throwIfAborted();
    if (state.leaseFailure) throw state.leaseFailure;
  };
  const execute = (name, args, taskId, generation) => {
    assert.equal(name, "memory_lookup");
    assert.equal(taskId, "memory-task");
    assert.equal(generation, 1);
    assert.deepEqual(JSON.parse(args), { done: true });
    assert.ok(state.toolCalls.length < 2);
    state.toolCalls.push({ name, args });
    return h.own(Promise.resolve({ output: "memory-only result" }), "memory tool");
  };
  const client = {
    bind(alias, scope, context) {
      assert.equal(alias, model.alias);
      assert.equal(scope, undefined);
      assert.equal(context.taskId, "memory-task");
      assert.equal(context.rootTaskId, "memory-task");
      assert.ok(["conversation", "subtask"].includes(context.purpose));
      h.capacityContext = context;
      state.binds++;
      return h.own(Promise.resolve(model), "model bind");
    },
    adapterFor(bound) {
      assert.equal(bound, model);
      return h.adapter;
    },
    resolveWebSearch(bound) {
      assert.equal(bound, model);
      return h.own(Promise.resolve({ mode: "hosted", tool: hosted }), "hosted search plan");
    },
    readProjectDocConfig() {
      return h.own(Promise.resolve({}), "project config");
    },
  };
  const readFileState = { verify: () => h.own(Promise.resolve([]), "file freshness") };
  const sink = {
    emit(event) {
      assert.ok(state.events.length < 4096);
      state.events.push(plain(event));
      state.onEvent?.(event);
    },
  };
  const deps = {
    rootTaskId: "memory-task",
    caste: "worker",
    modelClient: client,
    budgetOwner: undefined,
    imageFiles: new Proxy({}, { get: deny }),
    imageDirectory: "memory-root/images",
    imageScope: {},
    workspaceRoot: ROOT,
    memoryWorkspaceRoot: ROOT,
    memory: undefined,
    maxToolRounds: maxRounds,
    limits: { maxTurns },
    readFileState,
    getMode: () => "confirm",
    tools: {
      // This fixed RAM loop fixture substitutes the host approval, not the real Worker owner.
      authorizeHostedSearch: async (_bound, request) => ({
        tools: request.tools ?? [],
        assertBeforeSend: assertCurrent,
      }),
      writeDomainContext(taskId) {
        assert.equal(taskId, "memory-task");
        return undefined;
      },
    },
    signal: controller.signal,
    assertCurrent,
    resolveAlias: () => h.own(Promise.resolve(model.alias), "model alias"),
    toolSpecs: () =>
      h.own(
        Promise.resolve({
          tools: [...state.fnTools, hosted],
          selections: new Map(),
          projections: new Map(),
        }),
        "round tool declaration",
      ),
    skillMessagesFor: () => h.own(Promise.resolve([]), "empty skills"),
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (history) => [...history],
    observeSkillRequest: () => [],
    gitContext: () => h.own(Promise.resolve(undefined), "empty Git context"),
    depositSkillTrail() {
      if (state.observerFailure) throw state.observerFailure;
    },
    executeTool: execute,
  };
  Object.assign(h, { controller, model, hosted, assertCurrent, execute });
  h.session = (prepareContext) => {
    const input = {
      sessionId: "memory-session",
      taskId: "memory-task",
      generation: 1,
      text: "memory question",
      history: [],
      projectDoc: { content: "" },
      ...(prepareContext ? { prepareContext } : {}),
    };
    state.input = input;
    const original = h.runWorkerMessage(
      deps,
      input,
      new h.TurnEmitter("memory-session", "memory-turn", sink, "memory-worker"),
    );
    h.own(original, "runWorkerMessage");
    state.pending = original;
    return original;
  };
  h.hunt = () => {
    const original = h.runWorkerTask(
      deps,
      "memory-task",
      { title: "memory task", acceptance: "memory acceptance" },
      1,
      {},
      new h.TurnEmitter("memory-session", "memory-turn", sink, "memory-worker"),
    );
    h.own(original, "runWorkerTask");
    state.pending = original;
    return original;
  };
  return h;
}

async function rejected(invoke) {
  let failure;
  try {
    await invoke();
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, "The real path must reject");
  return failure;
}
async function until(predicate) {
  for (let turn = 0; turn < 4096; turn++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail("Owned memory boundary was not reached");
}
async function drain(h) {
  // Never abort or wait indefinitely from finally. The shared afterEach owns unresolved graphs.
  const original = h.state.pending;
  if (original === undefined) return;
  const resource = h.resources.find((item) => item.original === original);
  if (resource?.status !== "pending") await Promise.allSettled([original]);
}
const assistants = (history) => history.filter((message) => message.role === "assistant");
function stepFacts(h, history, content, usage) {
  const records = assistants(history);
  assert.equal(records.length, content.length);
  for (let index = 0; index < records.length; index++) {
    assert.deepEqual(plain(records[index].nativeSearch.blocks), content[index]);
    assert.deepEqual(plain(records[index].nativeSearch.usage), usage[index]);
    assert.deepEqual(plain(records[index].nativeSearch.source), {
      provider: "fixture-anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "memory-model",
    });
    assert.equal(h.nativeSearchSchema.safeParse(records[index].nativeSearch).success, true);
  }
  assert.equal(h.state.binds, 1);
  assert.equal(h.state.toolCalls.length, 0);
  assert.equal(JSON.stringify(h.state.events).includes("PRIVATE-CIPHER"), false);
}

// Repeated session pauses run in packages/core/test/model-private-tool-continuation.test.ts.

test("S7: actual WorkerAnt hunt continues bounded model steps with independent raw and source", async () => {
  const h = await closed();
  const content = [paused("hunt-one"), paused("hunt-two"), finalText];
  const usage = [
    { inputTokens: 15, outputTokens: 2 },
    { inputTokens: 29, outputTokens: 4 },
    { inputTokens: 43, outputTokens: 6 },
  ];
  h.state.replies.push(
    ...content.map((blocks, index) => ({
      content: blocks,
      reason: index < 2 ? "pause_turn" : "end_turn",
      usage: { input_tokens: usage[index].inputTokens, output_tokens: usage[index].outputTokens },
    })),
  );
  try {
    const result = await h.hunt();
    assert.equal(result.kind, "answer");
    assert.equal(result.reply, "最终正文");
    assert.equal(result.hadToolActivity, true);
    assert.equal(h.state.requests.length, 3);
    stepFacts(h, result.history, content, usage);
    for (let index = 1; index < 3; index++) {
      assert.deepEqual(h.state.requests[index].body.tools, h.state.requests[0].body.tools);
      assert.deepEqual(
        h.state.requests[index].body.messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.content),
        content.slice(0, index),
      );
    }
    assert.equal(assistants(result.history).at(-1).nativeSearch.replayable, true);
  } finally {
    await drain(h);
  }
});

test("S7: active anchors reject changed tools source history and actual budget projection", async () => {
  for (const reason of ["tools", "source", "raw", "strip", "later-user", "budget"]) {
    const h = await closed();
    const content = paused(reason);
    if (reason === "budget") content[1].input.query = "b".repeat(32000);
    const original = JSON.stringify(content);
    h.state.replies.push({
      content,
      reason: "pause_turn",
      usage: { input_tokens: 20, output_tokens: 3 },
    });
    let saved;
    try {
      const failure = await rejected(() =>
        h.session(async () => {
          if (h.state.requests.length === 0) return h.state.input.history;
          saved = assistants(h.state.input.history)[0];
          if (reason === "tools")
            h.state.fnTools[0].parameters.properties.done = {
              type: "boolean",
              description: "changed",
            };
          if (reason === "source") h.model.provider = "different-provider";
          if (reason === "raw") {
            const history = plain(h.state.input.history);
            assistants(history)[0].nativeSearch.blocks[1].input.query = "changed raw";
            return history;
          }
          if (reason === "strip") return h.state.input.history.map(h.stripSearchCalls);
          if (reason === "later-user")
            return [...h.state.input.history, { role: "user", content: "later question" }];
          return h.state.input.history;
        }),
      );
      assert.equal(failure.code, "INVALID", reason);
      assert.match(failure.message, /暂停原块|未发送续接请求/, reason);
      assert.equal(h.state.requests.length, 1, reason);
      assert.deepEqual(plain(saved.nativeSearch.blocks), content, reason);
      assert.equal(JSON.stringify(content), original, reason);
      assert.equal(h.state.toolCalls.length, 0, reason);
      if (reason === "budget") {
        assert.ok(h.estimateMessage(saved) > 10000);
        const view = h.buildRequestView({
          bound: h.model,
          castePrompt: h.WORKER_PROMPT,
          history: h.state.input.history,
          tools: [...h.state.fnTools, h.hosted],
        });
        assert.ok(view.dropped > 0);
        assert.equal(view.request.messages.includes(saved), false);
      }
    } finally {
      await drain(h);
    }
  }
  for (const reason of ["tools", "source"]) {
    const h = await closed();
    h.state.replies.push({
      content: paused(`hunt-${reason}`),
      reason: "pause_turn",
      usage: { input_tokens: 20, output_tokens: 3 },
      afterJson() {
        if (reason === "tools")
          h.state.fnTools[0].parameters.properties.done = {
            type: "boolean",
            description: "changed",
          };
        else h.model.provider = "different-provider";
      },
    });
    try {
      const failure = await rejected(() => h.hunt());
      assert.equal(failure.code, "INVALID");
      assert.equal(h.state.requests.length, 1);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
});

test("S7: real round and turn limits exhaust pause without changing the final session tools policy", async () => {
  {
    const h = await closed({ maxRounds: 1 });
    const content = paused("last-round");
    h.state.replies.push({
      content,
      reason: "pause_turn",
      usage: { input_tokens: 9, output_tokens: 2 },
    });
    try {
      const failure = await rejected(() => h.session());
      assert.equal(failure.code, "INVALID");
      assert.match(failure.message, /工具轮次上限/);
      assert.equal(h.state.requests.length, 1);
      assert.equal(assistants(h.state.input.history)[0].nativeSearch.replayable, false);
      assert.deepEqual(plain(assistants(h.state.input.history)[0].nativeSearch.usage), {
        inputTokens: 9,
        outputTokens: 2,
      });
      assert.deepEqual(plain(assistants(h.state.input.history)[0].nativeSearch.blocks), content);
      assert.match(h.state.input.history.at(-1).content, /本轮未完成/);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
  {
    const h = await closed({ maxTurns: 1 });
    const content = paused("last-turn");
    h.state.replies.push({
      content,
      reason: "pause_turn",
      usage: { input_tokens: 11, output_tokens: 3 },
    });
    try {
      const result = await h.hunt();
      assert.equal(result.kind, "exhausted");
      assert.match(result.reason, /暂停续接未完成/);
      assert.equal(h.state.requests.length, 1);
      assert.deepEqual(plain(assistants(result.history)[0].nativeSearch.blocks), content);
      assert.deepEqual(plain(assistants(result.history)[0].nativeSearch.usage), {
        inputTokens: 11,
        outputTokens: 3,
      });
      assert.equal(assistants(result.history)[0].nativeSearch.replayable, false);
      assert.match(result.history.at(-1).content, /本轮未完成/);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
  {
    const h = await closed({ maxRounds: 1 });
    h.state.replies.push(
      { content: [fnBlock], reason: "tool_use", usage: {} },
      { content: finalText, reason: "end_turn", usage: {} },
    );
    try {
      const result = await h.session();
      assert.equal(result.reply, "最终正文");
      assert.equal(h.state.requests.length, 2);
      assert.equal(h.state.requests[1].body.tools, undefined);
      assert.equal(h.state.toolCalls.length, 1);
      assert.equal(h.state.input.history.filter((message) => message.role === "tool").length, 1);
    } finally {
      await drain(h);
    }
  }
});

test("S7: cancellation lease loss and failed continuations preserve only acquired step facts", async () => {
  for (const reason of ["cancel", "lease", "read", "no-frame", "fetch"]) {
    const h = await closed();
    const cause = new Error(`owned ${reason}`);
    const first = paused(`failure-${reason}`);
    h.state.replies.push({
      content: first,
      reason: "pause_turn",
      usage: { input_tokens: 12, output_tokens: 2 },
    });
    const events = frames([{ type: "text", text: "已取得续步" }], "end_turn", {
      input_tokens: 31,
      output_tokens: 6,
    });
    if (reason === "cancel" || reason === "read") events.pop();
    h.state.replies.push(
      reason === "fetch"
        ? { fetchFailure: cause }
        : {
            events: reason === "no-frame" ? [] : events,
            ...(reason === "cancel" ? { wait: true } : {}),
            ...(reason === "read" ? { readFailure: cause } : {}),
            ...(reason === "lease"
              ? {
                  afterCancel() {
                    h.state.leaseFailure = cause;
                  },
                }
              : {}),
          },
    );
    try {
      const promise = h.session();
      if (reason === "cancel") {
        await until(() => h.state.requests.length === 2 && h.state.bodies[1]?.waiting === true);
        h.controller.abort(cause);
      }
      const failure = await rejected(() => promise);
      if (reason === "cancel" || reason === "lease") assert.equal(failure, cause);
      else assert.equal(failure.code, "TRANSPORT");
      assert.equal(h.state.requests.length, 2);
      const records = assistants(h.state.input.history);
      assert.deepEqual(plain(records[0].nativeSearch.blocks), first);
      assert.equal(records[0].nativeSearch.replayable, true);
      assert.deepEqual(plain(records[0].nativeSearch.usage), { inputTokens: 12, outputTokens: 2 });
      if (reason === "no-frame" || reason === "fetch") assert.equal(records.length, 1);
      else {
        assert.equal(records.length, 2);
        assert.equal(records[1].content, "已取得续步");
        assert.equal(records[1].nativeSearch.replayable, false);
        assert.deepEqual(plain(records[1].nativeSearch.blocks), [
          { type: "text", text: "已取得续步" },
        ]);
        assert.deepEqual(plain(records[1].nativeSearch.usage), {
          inputTokens: 31,
          outputTokens: 6,
        });
        assert.equal(records[1].toolCalls, undefined);
      }
      assert.match(h.state.input.history.at(-1).content, /本轮未完成/);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
  for (const kind of ["observer", "sink-throw", "sink-cancel"]) {
    const h = await closed();
    const cause = new Error(`owned ${kind} failure after acquired continuation`);
    const first = paused(`observer-${kind}`);
    h.state.replies.push(
      {
        content: first,
        reason: "pause_turn",
        usage: { input_tokens: 12, output_tokens: 2 },
      },
      {
        content: finalText,
        reason: "end_turn",
        usage: { input_tokens: 22, output_tokens: 4 },
        afterCancel() {
          if (kind === "observer") h.state.observerFailure = cause;
        },
      },
    );
    h.state.onEvent = (event) => {
      if (event.type !== "model/completed" || h.state.requests.length !== 2) return;
      if (kind === "sink-throw") throw cause;
      if (kind === "sink-cancel") h.controller.abort(cause);
    };
    let prior;
    let priorJson;
    try {
      const failure = await rejected(() =>
        h.session(async () => {
          if (h.state.requests.length === 1) {
            prior = assistants(h.state.input.history)[0];
            priorJson = JSON.stringify(prior);
          }
          return h.state.input.history;
        }),
      );
      assert.equal(failure, cause);
      assert.equal(h.state.requests.length, 2);
      const records = assistants(h.state.input.history);
      assert.equal(records.length, 2);
      assert.equal(records[0], prior);
      assert.equal(JSON.stringify(prior), priorJson);
      assert.deepEqual(plain(records[0].nativeSearch.blocks), first);
      assert.deepEqual(plain(records[0].nativeSearch.usage), { inputTokens: 12, outputTokens: 2 });
      assert.equal(records[0].nativeSearch.replayable, true);
      assert.equal(records[1].content, "最终正文");
      assert.deepEqual(plain(records[1].nativeSearch.blocks), finalText);
      assert.deepEqual(plain(records[1].nativeSearch.usage), { inputTokens: 22, outputTokens: 4 });
      assert.equal(records[1].nativeSearch.replayable, false);
      assert.equal(records[1].toolCalls, undefined);
      assert.equal(
        h.state.input.history.filter(
          (message) => message.role === "system" && message.content.startsWith("本轮未完成："),
        ).length,
        1,
      );
      assert.equal(h.state.input.history.at(-1).role, "system");
      assert.match(h.state.input.history.at(-1).content, /本轮未完成：.*通知或执行权检查失败/);
      assert.equal(
        h.state.events.filter((event) => event.type === "model/completed").length,
        kind === "observer" ? 1 : 2,
      );
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
  {
    const h = await closed();
    const cause = new Error("owned preparation failure before continuation dispatch");
    const first = paused("prepare-failure");
    h.state.replies.push({
      content: first,
      reason: "pause_turn",
      usage: { input_tokens: 12, output_tokens: 2 },
    });
    let prepares = 0;
    let accepted;
    let acceptedJson;
    try {
      const failure = await rejected(() =>
        h.session(async () => {
          if (++prepares === 1) return h.state.input.history;
          assert.equal(prepares, 2);
          accepted = assistants(h.state.input.history)[0];
          acceptedJson = JSON.stringify(accepted);
          throw cause;
        }),
      );
      assert.equal(failure, cause);
      assert.equal(prepares, 2);
      assert.equal(h.state.requests.length, 1);
      const records = assistants(h.state.input.history);
      assert.equal(records.length, 1);
      assert.equal(records[0], accepted);
      assert.equal(JSON.stringify(accepted), acceptedJson);
      assert.deepEqual(plain(records[0].nativeSearch.blocks), first);
      assert.deepEqual(plain(records[0].nativeSearch.usage), { inputTokens: 12, outputTokens: 2 });
      assert.equal(records[0].nativeSearch.replayable, true);
      assert.equal(
        h.state.input.history.filter(
          (message) => message.role === "system" && message.content.startsWith("本轮未完成："),
        ).length,
        1,
      );
      assert.equal(h.state.input.history.at(-1).role, "system");
      assert.equal(
        h.state.input.history.at(-1).content,
        "本轮未完成：暂停续接的下一模型步准备失败，未发送续接请求。",
      );
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
  {
    const h = await closed();
    const req = {
      messages: [{ role: "user", content: "memory question" }],
      tools: [...h.state.fnTools, h.hosted],
      signal: h.controller.signal,
    };
    h.state.replies.push({
      content: paused("complete-failure"),
      reason: "pause_turn",
      usage: { input_tokens: 12, output_tokens: 2 },
    });
    try {
      const first = await h.adapter.complete(h.model, req);
      const prior = JSON.stringify(first.nativeSearch);
      const history = [];
      let callbacks = 0;
      h.state.replies.push({
        content: finalText,
        reason: "end_turn",
        usage: { input_tokens: 22, output_tokens: 4 },
        error: true,
      });
      const failure = await rejected(() =>
        h.adapter.complete(h.model, {
          ...req,
          messages: [
            ...req.messages,
            {
              role: "assistant",
              content: first.text,
              searchCalls: first.searchCalls,
              nativeSearch: first.nativeSearch,
            },
          ],
          nativeSearchContinuation: plain(first.nativeSearch),
          onNativeSearchFailure(partial) {
            callbacks++;
            h.recordFailedModelStep(partial, history, "已取得续步但模型失败");
          },
        }),
      );
      assert.equal(failure.code, "INVALID");
      assert.equal(callbacks, 1);
      assert.deepEqual(plain(history[0].nativeSearch.blocks), finalText);
      assert.deepEqual(plain(history[0].nativeSearch.usage), { inputTokens: 22, outputTokens: 4 });
      assert.equal(history[0].nativeSearch.replayable, false);
      assert.equal(history[0].toolCalls, undefined);
      assert.equal(history[0].searchCalls, undefined);
      assert.match(history[1].content, /本轮未完成/);
      assert.equal(JSON.stringify(first.nativeSearch), prior);
      assert.equal(h.state.requests.length, 2);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
});

test("S7: zero partial and cumulative usage stay honest in both loops and the final baseline", async () => {
  for (const loop of ["session", "hunt"])
    for (const kind of ["zero", "partial", "invalid"]) {
      const h = await closed();
      const firstUsage =
        kind === "invalid"
          ? { input_tokens: -1, output_tokens: 1.5 }
          : { input_tokens: 15, output_tokens: 2 };
      const lastUsage =
        kind === "zero"
          ? { input_tokens: 0, output_tokens: 0 }
          : kind === "partial"
            ? { output_tokens: 7 }
            : { input_tokens: 11 };
      const firstEvents = frames(paused(`usage-${kind}`), "pause_turn", firstUsage);
      if (kind !== "invalid")
        firstEvents.splice(-1, 0, {
          type: "message_delta",
          delta: { stop_reason: null },
          usage: { output_tokens: 9 },
        });
      h.state.replies.push(
        {
          content: paused(`usage-${kind}`),
          reason: "pause_turn",
          usage: { ...firstUsage, ...(kind === "invalid" ? {} : { output_tokens: 9 }) },
          events: firstEvents,
        },
        { content: finalText, reason: "end_turn", usage: lastUsage },
      );
      try {
        const result = await h[loop]();
        const history = loop === "session" ? h.state.input.history : result.history;
        const records = assistants(history);
        assert.equal(records.length, 2);
        assert.deepEqual(
          plain(records[0].nativeSearch.usage),
          kind === "invalid" ? {} : { inputTokens: 15, outputTokens: 9 },
        );
        assert.deepEqual(
          plain(records[1].nativeSearch.usage),
          kind === "zero"
            ? { inputTokens: 0, outputTokens: 0 }
            : kind === "partial"
              ? { outputTokens: 7 }
              : { inputTokens: 11 },
        );
        assert.equal(h.nativeSearchSchema.safeParse(records[1].nativeSearch).success, true);
        const { usage: oldUsage, ...old } = plain(records[0].nativeSearch);
        assert.notEqual(oldUsage, undefined);
        assert.equal(h.nativeSearchSchema.safeParse(old).success, true);
        if (loop === "session") {
          const completed = h.state.events.filter((event) => event.type === "model/completed");
          assert.equal(completed.length, 2);
          assert.deepEqual(
            completed[0].usage,
            kind === "invalid" ? undefined : { inputTokens: 15, outputTokens: 9 },
          );
          if (kind === "zero") {
            assert.deepEqual(completed[1].usage, { inputTokens: 0, outputTokens: 0 });
            assert.deepEqual(plain(result.usage), {
              inputTokens: 0,
              outputTokens: 0,
              contextWindow: 128000,
            });
          } else {
            assert.equal(completed[1].usage, undefined);
            assert.equal(result.usage, undefined);
          }
        } else assert.equal(result.kind, "answer");
        assert.equal(h.state.requests.length, 2);
        assert.equal(h.state.toolCalls.length, 0);
      } finally {
        await drain(h);
      }
    }
});

test("S7: mixed client calls remain ordinary and noncontinuation consumers reject real pause", async () => {
  for (const loop of ["session", "hunt"]) {
    const h = await closed();
    const raw = [{ type: "text", text: "普通客户端步骤" }, server("mixed"), fnBlock];
    h.state.replies.push(
      { content: raw, reason: "tool_use", usage: { input_tokens: 12, output_tokens: 2 } },
      { content: finalText, reason: "end_turn", usage: { input_tokens: 23, output_tokens: 4 } },
    );
    try {
      const result = await h[loop]();
      assert.equal(result.reply, "最终正文");
      assert.equal(h.state.requests.length, 2);
      assert.equal(h.state.toolCalls.length, 1);
      const history = loop === "session" ? h.state.input.history : result.history;
      const messages = h.state.requests[1].body.messages;
      assert.deepEqual(messages.find((message) => message.role === "assistant").content, raw);
      assert.equal(
        messages.filter(
          (message) =>
            message.role === "user" &&
            Array.isArray(message.content) &&
            message.content[0]?.type === "tool_result",
        ).length,
        1,
      );
      assert.equal(history.filter((message) => message.role === "tool").length, 1);
      assert.equal(assistants(history)[0].nativeSearch.stopReason, "tool_use");
      assert.equal(assistants(history).at(-1).nativeSearch, undefined);
    } finally {
      await drain(h);
    }
  }
  {
    const h = await closed();
    const raw = paused("consumer");
    h.state.replies.push({
      content: raw,
      reason: "pause_turn",
      usage: { input_tokens: 12, output_tokens: 2 },
    });
    try {
      const result = await h.adapter.complete(h.model, {
        messages: [{ role: "user", content: "memory question" }],
        tools: [...h.state.fnTools, h.hosted],
        signal: h.controller.signal,
      });
      assert.equal(result.finishReason, "pause");
      assert.equal(result.nativeSearch.replayable, true);
      const history = [];
      const failure = await rejected(() => h.assertModelStep(result, history));
      assert.equal(failure.code, "INVALID");
      assert.match(failure.message, /暂停续接/);
      assert.equal(result.nativeSearch.replayable, true);
      assert.equal(history[0].nativeSearch.replayable, false);
      assert.deepEqual(plain(history[0].nativeSearch.blocks), raw);
      assert.equal(h.state.requests.length, 1);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
  {
    const h = await closed();
    const raw = [...paused("mixed-pause"), fnBlock];
    const history = [];
    let callbacks = 0;
    h.state.replies.push({
      content: raw,
      reason: "pause_turn",
      usage: { input_tokens: 12, output_tokens: 2 },
    });
    try {
      const failure = await rejected(() =>
        h.adapter.complete(h.model, {
          messages: [{ role: "user", content: "memory question" }],
          tools: [...h.state.fnTools, h.hosted],
          signal: h.controller.signal,
          onNativeSearchFailure(partial) {
            callbacks++;
            h.recordFailedModelStep(partial, history, "非法混合暂停");
          },
        }),
      );
      assert.equal(failure.code, "INVALID");
      assert.equal(callbacks, 1);
      assert.deepEqual(plain(history[0].nativeSearch.blocks), raw);
      assert.equal(history[0].nativeSearch.replayable, false);
      assert.equal(history[0].toolCalls, undefined);
      assert.equal(h.state.requests.length, 1);
      assert.equal(h.state.toolCalls.length, 0);
    } finally {
      await drain(h);
    }
  }
});
