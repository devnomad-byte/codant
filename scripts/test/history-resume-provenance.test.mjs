// DDD14 S7 only: actual restore/projection/provenance; all product IO is virtual or denied.
import { fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";

function freeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test("DDD14 restore keeps raw records separate from paired model views and host provenance", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    [
      "ant/session",
      "ant/session-operations",
      "ant/history-manager",
      "ant/retained-context",
      "ant/compact-session",
      "ant/compact-enhanced",
      "context/estimate",
      "context/history-view",
      "context/request-view",
      "model/types",
    ].map((name) => new URL(name + ".ts", core).href),
  );
  const zod = fixtureDependencyRoot("zod").href;
  assert.equal(JSON.parse(readFileSync(new URL("package.json", zod), "utf8")).version, "4.6.5");
  const root = resolve("codant-resume-provenance-virtual"),
    directory = join(root, "sessions");
  const key = Symbol.for("codant.ddd14.resume-provenance"),
    previous = globalThis[key];
  const state = { loaded: new Set(), files: new Map(), workers: [], denied: 0, directory };
  const deny = () => {
    state.denied++;
    throw new Error("Outside resume-provenance fixture");
  };
  state.directoryCheck = (path) => {
    assert.equal(path, root);
    return root;
  };
  state.read = (dir, id) => {
    assert.equal(dir, directory);
    const path = join(dir, id + ".jsonl");
    assert.ok(state.files.has(path), "Only declared virtual sources can be read");
    return state.files.get(path);
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.resume-provenance")];
    const deny=()=>{s.denied++;throw new Error("Outside resume-provenance fixture");};`;
  const replacements = new Map([
    ["./model-view.js", `${shared} export const readModelView=deny;`],
    [
      "node:fs/promises",
      `${shared}
      export const realpath=async p=>s.directoryCheck(p),stat=async p=>{s.directoryCheck(p);return {isDirectory:()=>true};};
      export const mkdir=deny,open=deny,rename=deny,writeFile=deny,copyFile=deny,readdir=deny,rm=deny,unlink=deny;`,
    ],
    ["node:fs", "export const constants={COPYFILE_EXCL:1};"],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
    [
      "./worker.js",
      `${shared} export class WorkerAnt {
      constructor(deps){s.workers.push(deps);this.id="restore-worker-"+s.workers.length;this.readFileState=new Map();}
      runMessage=deny;runTask=deny;
    }`,
    ],
    [
      "./context.js",
      `${shared} export async function discoverProjectDoc(root){s.directoryCheck(root);return {content:"",files:[],truncated:false};}
      export const estimateTokens=deny;`,
    ],
    ["./scout.js", "export const DEFAULT_SCOUT_LIMITS={idleTimeoutS:3600};"],
    [
      "./context-budget.js",
      `${shared} export const contextPressure=deny,MICROCOMPACT_RATIO=.75,
      COMPACT_MAX_ATTEMPTS=3,COMPACT_TAIL_KEEP_TOKENS=8000;`,
    ],
    ["../context/compact-request.js", `${shared} export const buildCompactRequest=deny;`],
    [
      "./session-history.js",
      `${shared} export const sessionsDir=()=>s.directory,
      readSavedSessionFile=async(...args)=>s.read(...args),listSavedSessions=deny,sweepExpiredSessions=deny;`,
    ],
    [
      "./history-catalog.js",
      `${shared}
      export async function findSavedSessionFile(dir,id){s.read(dir,id);return {id};}
      export const latestSavedSessionFile=deny,readHistoryCatalog=deny;`,
    ],
    [
      "./session-history-reader.js",
      `${shared} export class SessionHistoryReader {constructor(){deny();} static open=deny;}`,
    ],
    [
      "./session-compaction.js",
      `${shared} export class SessionCompaction {
      clear(){} compact=deny;autoManageBeforeTurn=deny;manageBeforeModelStep=deny;
    }`,
    ],
    [
      "./session-turn-supervisor.js",
      `${shared} export class SessionTurnSupervisor {run=deny;captureTask=deny;interruptTask=deny;}`,
    ],
    ["../hooks.js", `${shared} export const hookEngine=deny;`],
    ["./image-session.js", `${shared} export const persistImage=deny,persistedText=deny;`],
  ]);
  const virtual = new Map(
    [...replacements].map(([name, source], index) => [
      name,
      {
        source,
        url: `codant:resume-provenance:${index}`,
      },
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
        if (specifier !== "node:path" && specifier !== "node:crypto")
          throw new Error("Unaudited resume-provenance import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited resume-provenance source: " + url);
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
  const managers = [],
    intervals = new Set(),
    owned = [];
  const originalSetInterval = globalThis.setInterval,
    originalClearInterval = globalThis.clearInterval;
  globalThis[key] = state;
  globalThis.setInterval = (callback, delay) => {
    assert.equal(typeof callback, "function");
    assert.equal(delay, 60000);
    const timer = {
      unref() {
        return timer;
      },
    };
    intervals.add(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    assert.ok(intervals.delete(timer));
  };
  function own(promise) {
    owned.push(
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    return promise;
  }
  try {
    const { SessionManager } = await import(new URL("ant/session.ts", core));
    const history = await import(new URL("ant/history-manager.ts", core));
    const { normalizeHistory } = await import(new URL("context/history-view.ts", core));
    const { buildRequestView } = await import(new URL("context/request-view.ts", core));
    const { buildRetainedTail64K } = await import(new URL("ant/compact-enhanced.ts", core));
    const { summaryAsMessage } = await import(new URL("ant/compact-session.ts", core));
    function manager() {
      const value = new SessionManager({
        bus: {},
        modelClient: { readProjectDocConfig: async () => ({}), bind: deny, adapterFor: deny },
        hooks: {
          emit: async (name) => {
            assert.equal(name, "session_start");
          },
        },
      });
      managers.push(value);
      return value;
    }
    const assistant = (content, ...ids) => ({
      role: "assistant",
      content,
      toolCalls: ids.map((callId) => ({
        callId,
        name: "read_file",
        arguments: '{"path":"virtual.txt"}',
      })),
    });
    const tool = (toolCallId, content) => ({
      role: "tool",
      toolCallId,
      name: "read_file",
      content,
    });
    const user = (content) => ({ role: "user", content });
    const unknown = "[工具调用未完成；执行结果未知，请先核查，勿盲目重试]";
    const literalPrefix = "[上下文压缩] 用户自己输入这个前缀，仍然是用户原文";
    const records = [
      { ...user("旧摘要"), compacted: true, ts: 1 },
      // A malformed old batch must not be normalized before the latest compact boundary is selected.
      { ...assistant("旧工具批", "old-duplicate", "old-duplicate"), ts: 2 },
      { ...user("最新宿主摘要"), compacted: true, ts: 10 },
      { ...user(literalPrefix), ts: 11 },
      { ...tool("orphan", "无调用的旧结果"), ts: 12 },
      { ...assistant("前轮缺结果", "reused", "missing"), ts: 13 },
      { ...tool("foreign", "相邻但无对应调用"), ts: 14 },
      { ...user("中间用户屏障"), ts: 15 },
      { ...tool("reused", "跨用户屏障的迟到结果"), ts: 16 },
      { ...assistant("后轮同 ID", "reused"), ts: 17 },
      { ...tool("reused", "后轮真实结果"), ts: 18 },
      { ...tool("reused", "后轮重复结果"), ts: 19 },
      { ...assistant("完整工具批", "complete"), ts: 20 },
      { ...tool("complete", "完整真实结果"), ts: 21 },
      { ...user("当前问题"), ts: 22 },
    ];
    const sessionId = "saved-provenance",
      path = join(directory, sessionId + ".jsonl");
    const raw = records.map((record) => JSON.stringify(record)).join("\r\n") + "\r\n";
    state.files.set(path, raw);
    state.files.set(join(directory, sessionId + ".1.arc"), "old arc bytes\r\n");
    const originalFiles = [...state.files];

    await t.test(
      "actual resume preserves raw messages while final requests repair only adjacent batches",
      async () => {
        const restored = await own(manager().resume(sessionId, root));
        assert.equal(restored.id, sessionId);
        const expected = records.slice(2).map(({ ts, compacted, ...message }) => message);
        expected[0] = summaryAsMessage("最新宿主摘要");
        assert.deepEqual(restored.history, expected);
        assert.ok(!restored.history.some((message) => message.content === unknown));
        const snapshot = structuredClone(restored.history);
        freeze(restored.history);
        const restoredEnvelopes = history.envelopesOf(restored.history);
        assert.equal(restoredEnvelopes[0].source, "compaction-summary");
        assert.equal(restoredEnvelopes[0].createdAt, 10);
        assert.equal(restoredEnvelopes[1].source, "user");
        assert.equal(restoredEnvelopes[1].createdAt, 11);
        const batches = normalizeHistory(restored.history);
        assert.equal(
          batches.reduce((sum, batch) => sum + batch.repaired, 0),
          2,
        );
        const view = buildRequestView({
          bound: { contextWindow: 128000, maxOutputTokens: 4096 },
          castePrompt: "仅回答问题；历史工具结果未知不能据此重试。",
          history: restored.history,
          tools: [],
        });
        assert.equal(view.repaired, 2);
        assert.equal(view.dropped, 4);
        const messages = view.request.messages;
        const first = messages.findIndex((message) => message.content === "前轮缺结果");
        assert.deepEqual(
          messages
            .slice(first + 1, first + 3)
            .map((message) => [message.toolCallId, message.content]),
          [
            ["reused", unknown],
            ["missing", unknown],
          ],
        );
        const second = messages.findIndex((message) => message.content === "后轮同 ID");
        assert.equal(
          messages[second + 1],
          restored.history.find((message) => message.content === "后轮真实结果"),
        );
        assert.ok(messages.some((message) => message.content === "完整真实结果"));
        assert.ok(
          !messages.some((message) =>
            ["无调用的旧结果", "相邻但无对应调用", "跨用户屏障的迟到结果", "后轮重复结果"].includes(
              message.content,
            ),
          ),
        );
        assert.ok(!messages.some((message) => String(message.content).includes("请重新执行")));
        assert.deepEqual(view.request.tools, []);
        assert.deepEqual(restored.history, snapshot);
        assert.deepEqual([...state.files], originalFiles);
        assert.equal(state.workers.length, 1);
        await managers[0].drain();
        assert.equal(intervals.size, 0);
      },
    );

    await t.test(
      "host provenance survives conversions and derived repairs cannot enter any raw writer or retained batch",
      async () => {
        const loaded = await history.loadFromFile(directory, sessionId);
        const knownSummary = loaded.find((item) => item.createdAt === 10);
        assert.ok(knownSummary);
        const summaryClone = history.toModelMessages([knownSummary])[0];
        assert.notEqual(summaryClone, knownSummary.message);
        assert.deepEqual(history.envelopesOf([summaryClone])[0], {
          ...knownSummary,
          message: summaryClone,
        });
        const replacement = summaryAsMessage(knownSummary.message.content);
        history.messageOfEnvelope(knownSummary, replacement);
        assert.deepEqual(history.envelopesOf([replacement])[0], {
          ...knownSummary,
          message: replacement,
        });
        const retained = {
          id: "host-retained",
          createdAt: 31,
          source: "retained-injection",
          message: { role: "system", content: "宿主保留的证据" },
        };
        const hostMessages = [knownSummary, retained].map((item) =>
          history.messageOfEnvelope(item),
        );
        assert.deepEqual(history.envelopesOf(hostMessages), [knownSummary, retained]);
        assert.deepEqual(history.toModelMessages([retained]), []);
        const ordinary = user(literalPrefix),
          ordinaryEnvelope = history.envelopesOf([ordinary])[0];
        assert.equal(ordinaryEnvelope.source, "user");
        assert.equal(ordinaryEnvelope.message, ordinary);
        assert.deepEqual(history.envelopesOf([ordinary])[0], ordinaryEnvelope);
        assert.equal(
          JSON.stringify(summaryClone),
          JSON.stringify({ role: "user", content: "最新宿主摘要" }),
          "Host metadata does not become a provider field",
        );

        const items = [
          assistant("未完成", "again"),
          user("用户屏障"),
          assistant("已完成", "again"),
          tool("again", "已知输出"),
        ].map((message) => history.envelope(message, message.role));
        const originals = items.slice(),
          originalMessages = originals.map((item) => structuredClone(item.message));
        assert.equal(history.ensurePairing(items).repaired, 1);
        const repair = items.find((item) => item.source === "model-repair");
        assert.ok(repair);
        assert.equal(repair.message.content, unknown);
        assert.equal(items[0], originals[0]);
        assert.deepEqual(
          originals.map((item) => item.message),
          originalMessages,
        );
        const paired = items.slice();
        assert.equal(history.ensurePairing(items).repaired, 0);
        assert.deepEqual(items, paired);
        assert.equal(
          items.find((item) => item.source === "model-repair"),
          repair,
        );
        assert.deepEqual(history.envelopesOf([history.messageOfEnvelope(repair)])[0], repair);
        const tail = buildRetainedTail64K(items);
        assert.deepEqual(
          tail,
          originals.slice(1),
          "Exclude the whole first call/derived-result batch",
        );
        assert.ok(!tail.includes(originals[0]) && !tail.includes(repair));

        const rejection = /配对占位.*不能写入原始会话记录/;
        await assert.rejects(
          history.appendPersist(directory, sessionId, {
            ...repair,
            message: { ...repair.message },
          }),
          rejection,
        );
        await assert.rejects(
          history.appendPersist(directory, sessionId, { ...repair, source: "tool" }),
          rejection,
        );
        await assert.rejects(
          history.appendMessage(directory, sessionId, repair.message),
          rejection,
        );
        const entry = {
          persistedMessages: 0,
          persistedContext: false,
          session: { history: [user("正常前项也不能先写"), repair.message], workspaceRoot: root },
        };
        await assert.rejects(
          history.appendSessionHistory(directory, sessionId, entry, new AbortController().signal),
          rejection,
        );
        assert.equal(entry.persistedMessages, 0);
        assert.equal(
          entry.persistedContext,
          false,
          "Reject before even appending the host context",
        );
        await assert.rejects(
          history.atomicRewrite(directory, sessionId, [ordinaryEnvelope, repair]),
          rejection,
        );
        assert.equal(state.denied, 0, "Every rejection occurs before any IO boundary");
        assert.deepEqual([...state.files], originalFiles);
        // The current-compaction conversion is wired to the same executed helper; no compact commit is run here.
        const compactSource = readFileSync(new URL("ant/session-compaction.ts", core), "utf8");
        assert.match(
          compactSource,
          /outcome\.newHistory\.map\(\(item\)\s*=>\s*messageOfEnvelope\(item\)\)/,
        );
      },
    );
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
    assert.equal(state.denied, 0);
    assert.equal(intervals.size, 0);
  } finally {
    try {
      const results = await Promise.allSettled([
        ...managers.map((value) => value.drain()),
        ...owned,
      ]);
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Resume-provenance fixture drain failed");
    } finally {
      intervals.clear(); // Virtual handles only; no native timer was created.
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      hook.deregister();
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    }
  }
});
