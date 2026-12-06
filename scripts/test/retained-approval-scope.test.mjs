// S3 only: real SessionManager approval wrapper and retained evidence; never execute a tool.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";

test("DDD14 approval evidence preserves decision scope without restoring authority", async () => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const allowed = new Set(
    ["ant/session", "ant/session-operations", "ant/retained-context", "model/types"].map(
      (name) => new URL(name + ".ts", core).href,
    ),
  );
  const root = resolve("codant-approval-scope-virtual");
  const key = Symbol.for("codant.ddd14.approval-scope"),
    previous = globalThis[key];
  const state = {
    workers: [],
    loaded: new Set(),
    denied: 0,
    root,
    directory: join(root, "sessions"),
    savedId: undefined,
    saved: [],
  };
  const deny = () => {
    state.denied++;
    throw new Error("Outside approval-evidence fixture");
  };
  state.directoryCheck = (path) => {
    assert.equal(path, root);
    return root;
  };
  state.load = (directory, id) => {
    assert.equal(directory, state.directory);
    assert.equal(id, state.savedId);
    return structuredClone(state.saved);
  };
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.approval-scope")];
    const deny=()=>{s.denied++;throw new Error("Outside approval-evidence fixture");};`;
  const replacements = new Map([
    [
      "node:fs/promises",
      `${shared}
      export const realpath=async p=>s.directoryCheck(p),stat=async p=>{s.directoryCheck(p);return {isDirectory:()=>true};};`,
    ],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
    [
      "./worker.js",
      `${shared} export class WorkerAnt {
      constructor(deps){s.workers.push(deps);this.id="fixture-worker-"+s.workers.length;this.readFileState=new Map();}
      runMessage=deny; runTask=deny;
    }`,
    ],
    [
      "./context.js",
      `${shared} export async function discoverProjectDoc(root){s.directoryCheck(root);return {content:"",files:[],truncated:false};}`,
    ],
    ["./scout.js", "export const DEFAULT_SCOUT_LIMITS={idleTimeoutS:3600};"],
    ["../context/estimate.js", `${shared} export const estimateMessage=deny;`],
    ["./context-budget.js", `${shared} export const contextPressure=deny,MICROCOMPACT_RATIO=0.75;`],
    [
      "./session-history.js",
      `${shared} export const sessionsDir=()=>s.directory,listSavedSessions=deny,sweepExpiredSessions=deny;`,
    ],
    [
      "./history-catalog.js",
      `${shared}
      export async function findSavedSessionFile(dir,id){s.load(dir,id);return {id};}
      export const latestSavedSessionFile=deny,readHistoryCatalog=deny;`,
    ],
    [
      "./history-manager.js",
      `${shared}
      export const messageOfEnvelope=(item,message=item.message)=>message; export const loadModelHistory=async(...args)=>({items:await s.load(...args),persistentView:false}),appendSessionHistory=deny;
      export function ensurePairing(items){if(items.some(item=>item.message.role!=="user"&&item.message.role!=="system"))return deny();return {repaired:0};}`,
    ],
    [
      "./session-history-reader.js",
      `${shared} export class SessionHistoryReader {constructor(){deny();} static open=deny;}`,
    ],
    ["./compact-session.js", `${shared} export const summaryAsMessage=deny;`],
    [
      "./session-compaction.js",
      `${shared} export class SessionCompaction {
      clear(){} compact=deny; autoManageBeforeTurn=deny; manageBeforeModelStep=deny;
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
      { source, url: `codant:approval-scope:${index}` },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        if (virtual.has(specifier)) return { url: virtual.get(specifier).url, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        if (specifier !== "node:path" && specifier !== "node:crypto")
          throw new Error("Unaudited approval-scope import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(core.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited approval-scope source: " + url);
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
    intervals = new Set();
  const originalSetInterval = globalThis.setInterval,
    originalClearInterval = globalThis.clearInterval;
  globalThis[key] = state;
  globalThis.setInterval = (...args) => {
    const timer = originalSetInterval(...args);
    intervals.add(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    intervals.delete(timer);
    return originalClearInterval(timer);
  };
  try {
    const { SessionManager } = await import(new URL("ant/session.ts", core));
    const { RetainedContext } = await import(new URL("ant/retained-context.ts", core));
    const decisions = ["approved", "approved_for_session", "denied", "abort"],
      received = [],
      hooks = [];
    function manager() {
      const value = new SessionManager({
        bus: {},
        modelClient: { readProjectDocConfig: async () => ({}), bind: deny, adapterFor: deny },
        hooks: {
          emit: async (name) => {
            assert.equal(name, "session_start");
            hooks.push(name);
          },
        },
        getMode: () => "confirm",
        approvalHandler: async (request) => {
          const decision = decisions[received.length];
          assert.ok(decision, "No extra approval requests");
          received.push(request);
          return decision;
        },
      });
      managers.push(value);
      return value;
    }
    const first = manager(),
      session = await first.start(root);
    const callback = state.workers[0].approvalHandler;
    assert.equal(state.workers[0].getMode(), "confirm");
    const requests = decisions.map((_, index) =>
      Object.freeze({
        approvalId: `approval-${index}`,
        tool: 'write_"file',
        path: 'notes/"quoted"\nsecond-line.md',
      }),
    );
    for (let index = 0; index < decisions.length; index++) {
      assert.equal(await callback(requests[index]), decisions[index]);
      assert.equal(
        received[index],
        requests[index],
        "Wrapper preserves the original approval request",
      );
    }
    const retained = first.retainedContextOf(session.id);
    assert.equal(retained.size, 2, "Denied and aborted requests add no evidence");
    const [once, scoped] = retained.facts;
    assert.match(once.content, /^本次操作已获批准（后续操作仍需按权限门判断）/);
    assert.match(scoped.content, /^会话内原操作范围已获批准（仍需按权限门判断）/);
    for (const fact of retained.facts) {
      assert.equal(fact.sourceSessionId, session.id);
      assert.ok(fact.content.includes(JSON.stringify(requests[0].tool)));
      assert.ok(fact.content.includes(JSON.stringify(requests[0].path)));
      assert.ok(
        !fact.content.includes("\n"),
        "Quoted operation text cannot start a new evidence line",
      );
      assert.ok(!fact.content.includes("本会话有效"));
    }
    const injection = retained.toInjectionMessages();
    assert.equal(injection.length, 1);
    assert.equal(injection[0].role, "system");
    assert.match(
      injection[0].content,
      /审批记录仅为历史证据，不新增权限；后续操作仍需按权限门判断/,
    );
    assert.ok(
      injection[0].content.includes(once.content) && injection[0].content.includes(scoped.content),
    );
    assert.equal(
      session.history.length,
      0,
      "Recording evidence does not append a conversation or execute a tool",
    );

    const legacy = new RetainedContext(),
      longPath = "长路径".repeat(7000);
    legacy.recordApproval("read_file", longPath, "legacy"); // Three-argument compatibility is single-use.
    legacy.recordApproval("read_file", longPath, "legacy", "approved_for_session");
    for (const fact of legacy.facts) {
      const bytes = Buffer.byteLength(fact.content, "utf8");
      assert.ok(bytes >= 16382 && bytes <= 16384); // The next Chinese code point costs 3 bytes.
    }
    assert.match(legacy.facts[0].content, /^本次操作已获批准（后续操作仍需按权限门判断）/);
    assert.match(legacy.facts[1].content, /^会话内原操作范围已获批准（仍需按权限门判断）/);
    assert.match(legacy.toInjectionMessages()[0].content, /历史证据，不新增权限/);

    const second = await first.start(root);
    assert.notEqual(second.id, session.id);
    assert.equal(first.retainedContextOf(second.id).size, 0);
    assert.notEqual(first.retainedContextOf(second.id), retained);
    assert.equal(first.getPermissionMode(second.id), "confirm");
    await first.drain();
    assert.equal(intervals.size, 0);

    state.savedId = session.id;
    state.saved = [
      {
        id: "saved-user",
        createdAt: 1,
        source: "user",
        message: { role: "user", content: "旧会话用户正文" },
      },
      { id: "saved-system", createdAt: 2, source: "system", message: injection[0] },
    ];
    const before = structuredClone(state.saved),
      restoredManager = manager();
    const restored = await restoredManager.resume(session.id, root);
    assert.equal(restored.id, session.id);
    assert.deepEqual(restored.history, [state.saved[0].message]);
    assert.equal(restoredManager.retainedContextOf(restored.id).size, 0);
    assert.deepEqual(restoredManager.retainedContextOf(restored.id).toInjectionMessages(), []);
    assert.equal(restoredManager.getPermissionMode(restored.id), "confirm");
    assert.deepEqual(state.saved, before);
    assert.equal(state.workers.length, 3);
    assert.equal(hooks.length, 3);
    await restoredManager.drain();
    assert.equal(intervals.size, 0);
    assert.equal(state.denied, 0);
    assert.deepEqual([...state.loaded].sort(), [...allowed].sort());
  } finally {
    try {
      const results = await Promise.allSettled(managers.map((manager) => manager.drain()));
      const errors = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason);
      if (errors.length) throw new AggregateError(errors, "Approval fixture drain failed");
    } finally {
      for (const timer of intervals) originalClearInterval(timer);
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      hook.deregister();
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    }
  }
});
