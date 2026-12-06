// S4a: actual guidance/Worker loop and pure model-step/native-pause validation.
// Fixed source/compiler reads only. Model, history, context projection and tool execution are RAM.
// No WorkerAnt constructor, Bus, database, file owner, subprocess, network or cleanup is loaded.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test, { afterEach, beforeEach } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const z = require("zod").z;
assert.equal(ts.version, "5.9.3");
const sources = new Map();
for (const [name, pin] of [
  ["ant/session-guidance", "c02ce921601c40a1eec79b9c3eb7f242dcb7c8ee66ead24ff0e60d808f6f8da9"],
  ["ant/worker-message", "8d517e5be05790842c635f66f5a2261e3404a2071d3194c79aea0aacc26e42eb"],
  ["ant/model-step"],
  ["model/types"],
  ["model/native-search"],
  ["context/native-search-schema"],
]) {
  const bytes = readFileSync(new URL(`../src/${name}.ts`, import.meta.url));
  if (pin !== undefined) assert.equal(createHash("sha256").update(bytes).digest("hex"), pin);
  sources.set(
    `ram:///${name}.js`,
    ts.transpileModule(bytes.toString("utf8"), {
      fileName: `${name}.ts`,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText,
  );
}

function gate(own) {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise: own(promise, "original RAM gate"), resolve, reject };
}

const fixtures = new Set(),
  retained = new Set(),
  expectedRetained = new Set();
beforeEach(() => assert.equal(retained.size, 0, "An unexpected original RAM graph is retained"));
afterEach(() => {
  for (const graph of fixtures) if (!graph.verified) retained.add(graph);
  for (const graph of fixtures) if (graph.verified) fixtures.delete(graph);
});

async function fixture() {
  const graph = { jobs: new Map(), channels: new Set(), verified: false };
  fixtures.add(graph);
  const expectedCauses = new Set();
  const own = (original, label) => {
    if (graph.jobs.has(original)) return original;
    const job = { original, label, status: "pending", reason: undefined };
    graph.jobs.set(original, job);
    job.observer = original.then(
      () => {
        job.status = "fulfilled";
      },
      (reason) => {
        job.status = "rejected";
        job.reason = reason;
      },
    );
    return original;
  };
  const rejects = async (original, expected) => {
    own(original, "expected rejection");
    await own(assert.rejects(original, expected), "rejection assertion");
    expectedCauses.add(graph.jobs.get(original).reason);
  };
  const deny = () => assert.fail("Unapproved external operation in the S4a RAM fixture");
  const context = createContext(
    { Error, TypeError, AggregateError, URL },
    {
      codeGeneration: { strings: false, wasm: false },
    },
  );
  const modules = new Map();
  for (const [name, source] of sources)
    modules.set(
      name,
      new SourceTextModule(source, {
        context,
        identifier: name,
        importModuleDynamically: deny,
      }),
    );
  // Every non-pure Worker dependency is explicit. None imports the product IO implementation.
  const boundaries = [
    ["zod", { z }],
    ["ant/image-history", { hydrateImageMessages: async (messages) => messages }],
    ["ant/mcp-image-history", { storeMcpImageRefs: deny }],
    ["ant/mcp-round", { adoptMcpRound: (round) => round, registerMcpCalls: deny }],
    ["context/history-view", { createPostToolHook: deny }],
    [
      "ant/mcp-audit",
      {
        attachMcpAudit: deny,
        projectAuditMessage: (value) => value,
        projectMcpCall: (value) => value,
      },
    ],
    [
      "context/request-view",
      {
        buildRequestView: (input) => ({
          dropped: 0,
          limits: { history: 1024 },
          fileProjections: [],
          request: { messages: input.history.slice(), tools: input.tools },
        }),
      },
    ],
    [
      "context/ant-mail-context",
      {
        antMailRecord: deny,
        readAntMailProjection: (message) => {
          assert.equal(
            message.role === "system" &&
              typeof message.content === "string" &&
              message.content.startsWith('{"version":1,"source":"ant-mailbox",'),
            false,
          );
          return undefined;
        },
      },
    ],
    [
      "ant/desktop-image-history",
      {
        attachDesktopReceipt: deny,
        storeDesktopImageRefs: deny,
        desktopImagesPrepared: (history, selected, hydrated) => {
          for (const message of [...history, ...selected, ...hydrated]) {
            if (message.role === "tool") assert.equal(message.name, "ram_noop");
            assert.equal(message.images?.length ?? 0, 0);
          }
          return () => {};
        },
      },
    ],
    [
      "ant/desktop-tools",
      {
        desktopDiagnosticInput: deny,
        isDesktopTool: (name) => {
          assert.equal(name, "ram_noop");
          return false;
        },
      },
    ],
    ["ant/permission", { MODE_PROMPTS: { confirm: "RAM mode" }, WORKER_PROMPT: "RAM worker" }],
    [
      "ant/tool-step",
      {
        runToolStep: async (call, history, execute, current) => {
          current();
          const result = await execute(); // execute is the fixed RAM callback below, never product tools.
          history.push({
            role: "tool",
            toolCallId: call.callId,
            name: call.name,
            content: result.output,
          });
          current();
        },
      },
    ],
    ["ant/plan-audit", { attachPlanFact: deny, planSourceFor: deny }],
    ["ant/history-manager", { messageOfEnvelope: deny }],
    ["ant/session-user-files-consumer", { adoptRecordedSessionUser: () => false }],
    ["context/user-file-status", { fileRequestSummary: () => ({}), fileFreshnessTask: deny }],
    ["skills/skill-tools", { isSkillTool: () => false }],
    ["skills/package-tools", { isSkillPackageTool: () => false }],
    ["ant/scout", { collectStream: async (result) => result }],
    ["ant/memory-tools", { memoryReadingEnabled: () => false }],
    ["ant/caste", { getCasteConfig: deny }],
    ["ant/worker-role", { scoutSearchFailure: () => undefined }],
    ["ant/session-init-owner", { sessionInitialization: () => undefined }],
    ["ant/session-init-tools", { initializationTools: deny }],
  ];
  for (const [name, values] of boundaries) {
    const key = name === "zod" ? name : `ram:///${name}.js`;
    modules.set(
      key,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [name, value] of Object.entries(values)) this.setExport(name, value);
        },
        { context },
      ),
    );
  }
  const link = (specifier, parent) => {
    const key = specifier.startsWith(".") ? new URL(specifier, parent.identifier).href : specifier;
    assert.ok(modules.has(key), `Unapproved import: ${specifier}`);
    return modules.get(key);
  };
  for (const name of ["ant/session-guidance", "ant/worker-message"]) {
    const module = modules.get(`ram:///${name}.js`);
    await module.link(link);
    await module.evaluate({ timeout: 1000 });
  }
  assert.equal(context.process, undefined);
  assert.equal(context.fetch, undefined);
  assert.equal(context.setTimeout, undefined);
  const ActualChannel = modules.get("ram:///ant/session-guidance.js").namespace
    .SessionGuidanceChannel;
  function Channel(...args) {
    const channel = new ActualChannel(...args);
    graph.channels.add(channel);
    for (const name of ["consume", "close"]) {
      const actual = channel[name];
      channel[name] = (...values) => own(actual.apply(channel, values), "channel " + name);
    }
    return channel;
  }
  const actualWork = modules.get("ram:///ant/worker-message.js").namespace.runWorkerMessage;
  return {
    own,
    rejects,
    retainClose: (channel, closing, cause, resource) => {
      assert.ok(graph.channels.has(channel));
      assert.equal(graph.jobs.get(closing).status, "rejected");
      assert.equal(graph.jobs.get(closing).reason, cause);
      assert.equal(graph.jobs.get(resource).status, "rejected");
      assert.equal(graph.jobs.get(resource).reason, cause);
      assert.throws(() => channel.assertSettled(), /保留/);
      graph.expectedClose = { channel, closing, cause, resource };
    },
    verify: async () => {
      await Promise.resolve();
      for (const job of graph.jobs.values()) {
        assert.notEqual(job.status, "pending", job.label);
        if (job.status === "rejected") assert.ok(expectedCauses.has(job.reason), job.label);
      }
      await Promise.all([...graph.jobs.values()].map((job) => job.observer));
      for (const channel of graph.channels) {
        if (channel === graph.expectedClose?.channel)
          assert.throws(() => channel.assertSettled(), /保留/);
        else channel.assertSettled();
      }
      if (graph.expectedClose) expectedRetained.add(graph);
      graph.verified = true;
    },
    Channel,
    runWorkerMessage: (...args) => own(actualWork(...args), "original Worker work"),
  };
}

test("S4a channel rechecks the queued consumption boundary and retains its exact pending or failed close owner", async () => {
  const f = await fixture(),
    { Channel } = f;
  for (const stale of [false, true]) {
    let current = true,
      consumed = 0;
    const reasons = [],
      sourceFailure = new Error("RAM original Task changed");
    const channel = new Channel(
      {
        hasPending: () => true,
        consume: async () => {
          consumed++;
        },
        settle: async (reason) => {
          reasons.push(reason);
        },
      },
      () => {
        if (!current) throw sourceFailure;
      },
      () => {},
    );
    assert.equal(channel.status().guidanceOpen, false);
    channel.open();
    const consumption = channel.consume();
    // Same JS turn: cancellation/source loss precedes the queued consumer microtask.
    if (stale) current = false;
    else channel.seal("cancelled");
    await f.rejects(consumption, (error) =>
      stale ? error === sourceFailure : /封口/.test(error.message),
    );
    assert.equal(consumed, 0);
    const closing = channel.close("failed");
    assert.equal(channel.close("completed"), closing);
    await closing;
    channel.assertSettled();
    assert.deepEqual(reasons, [stale ? "failed" : "cancelled"]);
    assert.equal(channel.status().guidanceOpen, false);
    assert.throws(() => channel.open());
  }
  const entered = gate(f.own),
    body = gate(f.own),
    settling = gate(f.own),
    resources = gate(f.own);
  const failure = new Error("RAM original history close remains unknown");
  let calls = 0;
  const channel = new Channel(
    {
      hasPending: () => true,
      consume: async () => {
        entered.resolve();
        await body.promise;
      },
      settle: async (reason) => {
        assert.equal(reason, "cancelled");
        calls++;
        settling.resolve();
        await resources.promise;
      },
    },
    () => {},
    () => {},
  );
  channel.open();
  const consumption = channel.consume();
  await f.own(Promise.race([entered.promise, consumption]), "consumer entry");
  await f.rejects(channel.consume());
  const closing = channel.close("cancelled");
  const rejected = f.own(
    f.rejects(closing, (error) => error === failure),
    "close rejection view",
  );
  assert.equal(channel.close("completed"), closing);
  assert.equal(channel.status().guidanceOpen, false);
  assert.equal(calls, 0, "Close must wait for the original pending consumer");
  assert.throws(() => channel.assertSettled());
  body.resolve();
  await consumption;
  await settling.promise;
  assert.throws(() => channel.assertSettled());
  resources.reject(failure);
  await rejected;
  assert.equal(calls, 1);
  assert.equal(channel.close("completed"), closing);
  assert.throws(() => channel.assertSettled(), /保留/);
  f.retainClose(channel, closing, failure, resources.promise);
  await f.verify();
});

test("S4a actual Worker defers guidance across native continuations, consumes before prepare and seals completion or limits before return", async () => {
  const f = await fixture(),
    { Channel, runWorkerMessage } = f;
  const approval = new AsyncLocalStorage(),
    noninteractive = new AsyncLocalStorage();
  for (const scenario of ["continuation", "final-limit", "mailbox-limit"]) {
    const trace = [],
      requests = [],
      history = [],
      reasons = [];
    const closeEntered = gate(f.own),
      closeGate = gate(f.own);
    let pending = false,
      consumes = 0,
      tools = 0,
      completed = false;
    const authority = () => {
      assert.equal(approval.getStore(), "original-task-owner");
      assert.equal(noninteractive.getStore(), false);
    };
    const channel = new Channel(
      {
        hasPending: () => pending,
        consume: async () => {
          authority();
          trace.push("consume");
          consumes++;
          pending = false;
          history.push({ role: "user", content: "RAM adopted guidance" });
        },
        settle: async (reason) => {
          authority();
          reasons.push(reason);
          closeEntered.resolve();
          await closeGate.promise;
        },
      },
      authority,
      () => trace.push(channel.status().guidanceOpen ? "open" : "sealed"),
    );
    const native = {
      version: 1,
      wire: "anthropic-messages",
      source: { provider: "RAM", endpoint: "https://ram.invalid/messages", model: "RAM" },
      replayable: true,
      stopReason: "pause_turn",
      tools: [{ type: "web_search_20250305", name: "web_search" }],
      blocks: [
        { type: "server_tool_use", id: "search", name: "web_search", input: { query: "RAM" } },
      ],
    };
    const bound = { model: "RAM", contextWindow: 4096 };
    const deps = {
      caste: "worker",
      rootTaskId: "original-task",
      imageFiles: {},
      imageDirectory: "RAM",
      imageScope: {},
      maxToolRounds: scenario === "continuation" ? 4 : 0,
      budgetOwner: undefined,
      memory: undefined,
      memoryWorkspaceRoot: "RAM",
      signal: undefined,
      assertCurrent: authority,
      resolveAlias: async () => "RAM",
      modelClient: {
        scopeBound: () => bound,
        adapterFor: () => ({
          stream(_bound, request) {
            authority();
            const step = requests.length;
            requests.push(JSON.parse(JSON.stringify(request)));
            trace.push(`model-${step}`);
            if (step === 0) pending = true; // A later client post only supplies RAM metadata here.
            const result = {
              text: `answer-${step}`,
              toolCalls: [],
              usage: {},
              finishReason: "stop",
            };
            if (scenario === "continuation" && step === 0)
              return { ...result, finishReason: "pause", nativeSearch: native };
            if (scenario === "continuation" && step === 1)
              return {
                ...result,
                finishReason: "tool_use",
                nativeSearch: { ...native, stopReason: "tool_use" },
                toolCalls: [{ callId: "ram-call", name: "ram_noop", arguments: "{}" }],
              };
            return result;
          },
        }),
        resolveWebSearch: async () => ({ mode: "none", reason: "RAM" }),
      },
      readFileState: { verify: async () => [] },
      getMode: () => "confirm",
      tools: { writeDomainContext: () => undefined },
      toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
      skillMessagesFor: async () => [],
      skillMessagesAreCurrent: () => true,
      projectSkillHistory: (value) => value,
      observeSkillRequest: () => [],
      gitContext: async () => undefined,
      depositSkillTrail: authority,
      executeTool: async (name) => {
        authority();
        assert.equal(name, "ram_noop");
        tools++;
        trace.push("ram-tool");
        return { output: "RAM tool result" };
      },
      ...(scenario === "mailbox-limit"
        ? {
            mailboxPath: "RAM",
            mailbox: { peek: () => [], hasTrigger: () => true },
          }
        : {}),
    };
    const input = {
      sessionId: "original-session",
      taskId: "original-task",
      generation: 3,
      text: "original user",
      projectDoc: { content: "" },
      history,
      boundModel: bound,
      guidance: channel,
      prepareContext: async () => {
        authority();
        trace.push(`prepare-${requests.length}`);
        return history;
      },
    };
    const work = approval.run("original-task-owner", () =>
      noninteractive.run(false, () => runWorkerMessage(deps, input, { emit: () => authority() })),
    );
    const observed = f.own(
      work.then(
        (result) => {
          completed = true;
          return { result };
        },
        (error) => {
          completed = true;
          return { error };
        },
      ),
      "Worker result observer",
    );
    await f.own(Promise.race([closeEntered.promise, work]), "Worker close entry");
    assert.equal(channel.status().guidanceOpen, false);
    assert.equal(
      completed,
      false,
      "The original close acknowledgement is part of Worker completion",
    );
    assert.throws(() => channel.assertSettled());
    closeGate.resolve();
    const outcome = await observed;
    channel.assertSettled();
    if (scenario === "continuation") {
      assert.equal(outcome.result.reply, "answer-3");
      assert.equal(requests.length, 4);
      assert.equal(tools, 1);
      assert.equal(consumes, 1);
      assert.deepEqual(reasons, ["completed"]);
      assert.deepEqual(requests[1].nativeSearchContinuation, native);
      assert.equal(requests[2].nativeSearchContinuation, undefined);
      for (const request of requests.slice(0, 3))
        assert.equal(
          request.messages.some((message) => message.content === "RAM adopted guidance"),
          false,
        );
      assert.equal(
        requests[3].messages.some((message) => message.content === "RAM adopted guidance"),
        true,
      );
      assert.ok(trace.indexOf("model-2") < trace.indexOf("consume"));
      assert.ok(trace.indexOf("consume") < trace.indexOf("prepare-3"));
      assert.ok(trace.indexOf("open") < trace.indexOf("prepare-0"));
      assert.equal(pending, false);
    } else {
      assert.equal(requests.length, 1);
      assert.equal(consumes, 0);
      assert.equal(pending, true);
      assert.deepEqual(reasons, ["limit"]);
      if (scenario === "mailbox-limit") {
        assert.match(outcome.error.message, /工具轮次上限/);
        await f.rejects(work, (error) => error === outcome.error);
      } else assert.equal(outcome.result.reply, "answer-0");
    }
  }
  await f.verify();
});
