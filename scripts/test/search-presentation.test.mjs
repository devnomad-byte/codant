import {
  fixtureDependencyRoot,
  fixtureEvidenceDirectory,
} from "./fixtures/workspace-dependencies.mjs";
import { createUnsupportedMcpFacade } from "./fixtures/mcp-unsupported-facade.mjs";
import { createUnsupportedSkillsPorts } from "./fixtures/skills-unsupported-ports.mjs";
import { searchPresentationPorts } from "./fixtures/search-presentation-ports.mjs";
import { searchSchemaSources, searchZodRoot } from "./fixtures/search-presentation-vendors.mjs";
// S8 author-only NEW. Run only after author/root FULL review of this exact SHA.
// Actual API -> effect-registered useDaemon -> useDaemonMessages -> messages/phase -> Ink.
// Replacements: React hook scheduling, connection/bootstrap/other hooks, owned clocks.
// No model, daemon, TTY, tools, product filesystem, process or network execution.
// One compatibility group selects five affected pure TS cases with memory assert substitutes.
// Only the last group writes four fixed, new wx frame/receipt files; no cleanup payload.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import test from "node:test";

const root = new URL("../../", import.meta.url);
const tui = new URL("packages/cli/src/tui/", root).href;
const outputRoot = new URL(fixtureEvidenceDirectory("CODANT_TEST_SESSION_EVIDENCE_DIR").href);
const compiler = new URL(new URL("lib/typescript.js", fixtureDependencyRoot("typescript")).href);
const sha = (value) => createHash("sha256").update(value).digest("hex");
assert.equal(
  sha(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(fileURLToPath(compiler));
assert.equal(ts.version, "5.9.3");

// Exact fixed reads; no directory scan, user path, config load or generated test import.
const locked = [
  [
    "packages/api/src/daily-protocol.ts",
    "972e15106924111764fde6aebb4707cdafed112d8fccc0e70edefc9c93bf6fc1",
  ],
  [
    "packages/api/src/session-event-protocol.ts",
    "389cd6e3f6bc0854be339ee79668d8ec8b9a23f776a4bdceb4738e3825d4d5c8",
  ],
  [
    "packages/cli/src/capacity-display.ts",
    "1de9638f786f7e7f37115aff409608c0e93ee1b075ec6bcfa9afe13abb3ecd8c",
  ],
  [
    "packages/cli/src/computer-command.ts",
    "94676850dae7696d19977e2495dd46f3128451010a0621073cb1752f5f504b24",
  ],
  [
    "packages/cli/src/tui/status-view.ts",
    "8134b1dbd509baa58c91493762e15346ecd6c926076f1089485b3cb4ac1b4173",
  ],
  [
    "packages/cli/src/tui/image-draft-view.ts",
    "28a7a01a4885b8d4a84001629a1abbae9f64a10fa31616d6218ec92340cf3723",
  ],
  [
    "packages/cli/src/tui/mention-view.ts",
    "98f10da23a6c0aabdbe192d3d1b93f8037bdd84120afa891bc2b4c2156196d0d",
  ],
  [
    "packages/cli/src/tui/computer-view.ts",
    "e925ae1b4391b39883f7da7c5cc141a2b2e3f42da3e0141a4269bd1662214fd7",
  ],
  [
    "packages/cli/src/tui/skill-browser.ts",
    "eb0829a7c37b33c1cd5927ecc83bf75d68be3b152106ff3ef551b9ab3f98719b",
  ],
  [
    "packages/cli/src/tui/skill-view.ts",
    "7e5b3bba1410721c5070050d5c2ce6bcc1f9744d8d2861e7811fb73896329d61",
  ],
  [
    "packages/cli/src/tui/useDaemon.ts",
    "52054faf574b114078b9da2074ded5443f3017e17572cf093537d48338116421",
  ],
  [
    "packages/cli/src/tui/daemon-messages.ts",
    "6a5b7eea900a0938df7db5932ed2cc859be818aa1765885e5b3766518687ea08",
  ],
  [
    "packages/cli/src/tui/messages.ts",
    "c21508449d73587d4662cba85d87dc17713c6aadd6c77f91eee60a43368e4f14",
  ],
  [
    "packages/cli/src/tui/daemon-state.ts",
    "04e17b2cc0493d37da8917e3e55c82c3f2553197d6b788d72842a4d1b4722009",
  ],
  [
    "packages/cli/src/tui/daemon-types.ts",
    "f2facfae5735fc8f8e6b59f57c242386e531c302747d456f41607d4290ef00d9",
  ],
  [
    "packages/cli/src/tui/view.tsx",
    "2c559322e33740fd6a4affaeeaff264bbbba6b52ef1c401d28afbe343bd6b013",
  ],
  [
    "packages/cli/src/tui/conversation-view.ts",
    "168965ab0dea0a9a8d4fea298ccae0556815243a23fb7168dc76c1bf058a942d",
  ],
  [
    "packages/cli/src/tui/approval.tsx",
    "3eb481db49b633647f23e9cc932aef733ea504175f3678aab167bd401344e165",
  ],
  [
    "packages/cli/src/tui/screen-text.ts",
    "912d9608d9494dd95834486cc62eff50d2d36a4986c3a2fdce8934367cc2ff65",
  ],
  [
    "packages/cli/src/tui/composer.ts",
    "a24edbcc85fbcfcef9051c159c76aa49b71fee1adbb33f287ef71104fd5f7c10",
  ],
  [
    "packages/cli/src/tui/layout.ts",
    "1f16363f13b612d5477b0160964a0dcb0d73ae0e33228c2061cc43cff1498c20",
  ],
  [
    "packages/cli/src/tui/brand.ts",
    "2cc01647be31523edb5926c0ce72b4448839df7ece0d12ad6978376b84cd0a18",
  ],
  [
    "packages/cli/src/tui/transcript.ts",
    "abd0becf4f9e77d9163ca7d4d3de51d5ec8a0c4a5c6701d3d42b1e20127c1d2e",
  ],
  [
    "packages/cli/src/tui/list-view.ts",
    "9bc818c798b9f58e98944f39447968e059f67cfad911117976f3ff28483ebd2b",
  ],
  [
    "packages/cli/src/tui/swarm-view.ts",
    "db4dd05391adab3f9e81390b6ad023d0ba8ed3a3c5abfa061931558b4ca47016",
  ],
  [
    "packages/cli/src/tui/history-view.ts",
    "14d6a26a68ff7815d80e4f1e492d022dad4f22b6865a49b81eae3ae36ec50d12",
  ],
  [
    "packages/cli/src/tui/memory-view.ts",
    "a9ec0bdb58b0a77dc1de1206526f4820cdd8c8142eb55ac9332ce5decb9762f7",
  ],
  [
    "packages/cli/src/tui/relative-time.ts",
    "317f97f729f3849df8c77eeea84600e544e7d26673e03adf855d5d8057c31b53",
  ],
  [
    "packages/api/src/session-events.ts",
    "2a51c4b4d9d874871207edf526e15e04547e60092199c55080bed393be7f30c0",
  ],
  [
    "packages/api/src/event-redaction.ts",
    "5c9172467f4e0446780db1b560560d5c89c42fa6cccbb8b45d412ae26b12ad4f",
  ],
  [
    "packages/api/src/framing.ts",
    "495c330bcef1c482d49d961669040460fdc293dbfd9ecd627a9c87d24500317a",
  ],
  [
    "packages/core/src/ant/events.ts",
    "af542468a5ebf4d5a76cd92266a1daa380c357986550385ed4b60e8f84af0113",
  ],
  [
    "packages/cli/test/tui/web-search-rows.test.ts",
    "e8db8558509154d61c8de74f76d786e2f8049790537905aa273b92570cbe68ee",
  ],
  [
    "packages/cli/src/tui/mcp-view.ts",
    "7d17a963eb98954baab9524bc33e2c7988ab49e4c45c2c87987c29cc1d0356e1",
  ],
  [
    "packages/cli/src/tui/mcp-actions.ts",
    "ad83a6d9904c090b0c0a522a85cc473e0792df5f2e8225d2a1de3a79203d3be5",
  ],
];
const sourceCode = searchSchemaSources();
for (const [name, digest] of locked) {
  const file = new URL(name, root);
  const source = readFileSync(file, "utf8");
  assert.equal(sha(source), digest, name);
  const result = ts.transpileModule(source, {
    fileName: fileURLToPath(file),
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  assert.ok(!result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error));
  sourceCode.set(file.href.replace(/\.tsx?$/, ".js"), result.outputText);
}

function modulesFor(context, replacements, deny) {
  const modules = new Map();
  for (const [identifier, exports] of new Map([
    ...searchPresentationPorts(tui, deny),
    ...replacements,
  ])) {
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
        },
        { context, identifier },
      ),
    );
  }
  for (const [identifier, source] of sourceCode) {
    if (modules.has(identifier)) continue;
    modules.set(
      identifier,
      new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      }),
    );
  }
  const link = (specifier, referencing) => {
    if (specifier === "zod") return modules.get(new URL("index.js", searchZodRoot).href);
    if (specifier === "@codant/core/ant")
      return modules.get(new URL("packages/core/src/ant/events.js", root).href);
    const key = specifier.startsWith(".")
      ? new URL(specifier, referencing.identifier).href
      : specifier;
    return modules.get(key) ?? deny("unlisted import: " + specifier);
  };
  return { modules, link };
}

class FixedDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : [1_700_000_000_000]));
  }
  static now() {
    return 1_700_000_000_000;
  }
}

async function closed(rootSnapshot = false) {
  let outside = 0,
    dirty = false,
    cursor = 0,
    current,
    clients = 0,
    disconnects = 0;
  const sessionId = rootSnapshot ? "event-session" : "s8-session";
  const model = rootSnapshot ? "fixture-model" : "memory-model";
  const deny = (detail) => {
    outside++;
    throw new Error("Outside S8 memory fixture: " + detail);
  };
  const cells = [],
    timeouts = new Map(),
    intervals = new Map(),
    listeners = new Map();
  let nextTimer = 0;
  const clock = (map, ms, expected, callback) => {
    assert.equal(ms, expected);
    assert.equal(typeof callback, "function");
    assert.ok(timeouts.size + intervals.size < 8);
    map.set(++nextTimer, callback);
    return nextTimer;
  };
  const slot = (kind, initial) => {
    assert.ok(cursor < 128);
    const index = cursor++;
    if (!cells[index]) cells[index] = { kind, ...initial() };
    assert.equal(cells[index].kind, kind);
    return cells[index];
  };
  const changed = (a, b) => !a || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const React = {
    useRef(value) {
      return slot("ref", () => ({ value: { current: value } })).value;
    },
    useState(initial) {
      const cell = slot("state", () => ({
        value: typeof initial === "function" ? initial() : initial,
      }));
      cell.set ??= (update) => {
        cell.value = typeof update === "function" ? update(cell.value) : update;
        dirty = true;
      };
      return [cell.value, cell.set];
    },
    useCallback(callback, deps) {
      const cell = slot("callback", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.value = callback;
        cell.deps = [...deps];
      }
      return cell.value;
    },
    useEffect(effect, deps) {
      const cell = slot("effect", () => ({}));
      if (changed(cell.deps, deps)) {
        cell.effect = effect;
        cell.deps = [...deps];
        cell.pending = true;
      }
    },
  };
  const inert = () => {},
    forbidden = () => deny("connection or sibling-hook operation");
  const replacements = new Map([
    ["react", React],
    ["node:crypto", { randomUUID: () => deny("random execution identity") }],
    [
      tui + "connection.js",
      {
        TuiRpcError: class extends Error {},
        // A constructible connection port returns its single owned RAM socket.
        // eslint-disable-next-line @typescript-eslint/no-extraneous-class
        TuiDaemonClient: class {
          constructor(endpoint) {
            assert.equal(endpoint, "memory-only-s8");
            assert.equal(++clients, 1);
            const client = {
              connected: true,
              on(name, callback) {
                assert.ok(
                  [
                    "stateChange",
                    "reconnecting",
                    "reconnected",
                    "sessionState",
                    "sessionEvent",
                    "hookDiagnostic",
                    "hookDiagnosticError",
                    "approvalRequest",
                    "commandRulesChanged",
                    "swarmEvent",
                    "busEvent",
                  ].includes(name),
                );
                assert.ok(!listeners.has(name));
                listeners.set(name, callback);
              },
              disconnect() {
                disconnects++;
                listeners.clear();
              },
            };
            return new Proxy(client, {
              get(target, name) {
                return name in target ? target[name] : forbidden;
              },
            });
          }
        },
      },
    ],
    [
      tui + "daemon-bootstrap.js",
      {
        bootstrapDaemon(options) {
          assert.equal(options.isCurrent(), true);
          options.updateState({ status: "connected", sessionId, model });
          options.onReady();
        },
      },
    ],
    [tui + "daemon-history.js", { useDaemonHistory: () => ({}) }],
    [tui + "daemon-memory.js", { useDaemonMemory: () => ({}) }],
    [
      tui + "daemon-swarm.js",
      {
        useDaemonSwarm: () => ({
          swarm: undefined,
          refreshSwarm: forbidden,
          startSwarm: inert,
          resetSwarm: inert,
          receiveSwarm: forbidden,
          receiveSwarmBus: forbidden,
        }),
      },
    ],
    [
      tui + "daemon-approvals.js",
      {
        useDaemonApprovals: () => ({
          approval: undefined,
          respondApproval: forbidden,
          receiveApproval: forbidden,
          resetApprovals: inert,
          rules: { list: forbidden, revoke: forbidden },
        }),
      },
    ],
    [
      tui + "daemon-sender.js",
      {
        useDaemonSender: () => ({
          submit: forbidden,
          requestInFlightRef: { current: undefined },
          resetSender: inert,
          drainQueue: inert,
          resumeQueue: inert,
          durableInputs: undefined,
          hasHeld: forbidden,
          pauseQueue: forbidden,
          notifyHeld: forbidden,
          confirmHistory: forbidden,
        }),
      },
    ],
    [
      tui + "daemon-recovery.js",
      {
        useDaemonRecovery: () => ({
          resetRecovery: inert,
          recoverSession: forbidden,
          receiveState: forbidden,
        }),
      },
    ],
    [
      tui + "daemon-sessions.js",
      {
        useDaemonSessions: () => ({
          exitSession: forbidden,
          resumeSession: forbidden,
          newSession: forbidden,
          initializeSession: forbidden,
          initialSessionOwner: forbidden,
          sessionOwner: forbidden,
          resetSessions: inert,
        }),
        useDaemonInitSubmit: () => forbidden,
      },
    ],
    [
      tui + "daemon-context.js",
      {
        useDaemonContext: () => ({
          compactNow: forbidden,
          contextBreakdown: forbidden,
          resetContext: inert,
        }),
      },
    ],
    [
      tui + "daemon-controls.js",
      {
        useDaemonControls: () => ({
          setMode: forbidden,
          refresh: forbidden,
          resetControls: inert,
          noteKeystroke: forbidden,
        }),
      },
    ],
    [tui + "daemon-skills.js", { useDaemonSkills: () => createUnsupportedSkillsPorts(deny) }],
    [
      tui + "daemon-skill-submit.js",
      { useDaemonSkillSubmit: () => createUnsupportedSkillsPorts(deny).submitSkill },
    ],
    [
      tui + "daemon-inventory.js",
      {
        useDaemonInventory: () => ({
          mcp: createUnsupportedMcpFacade(deny),
          mcpStatus: forbidden,
          skillsList: forbidden,
          resetInventory: inert,
        }),
      },
    ],
  ]);
  const context = createContext(
    {
      URL,
      TextEncoder,
      TextDecoder,
      Date: FixedDate,
      Buffer: Object.freeze({ byteLength: (value) => Buffer.byteLength(value), alloc: forbidden }),
      process: new Proxy({}, { get: forbidden }),
      fetch: forbidden,
      console: new Proxy({}, { get: forbidden }),
      setTimeout: (callback, ms) => clock(timeouts, ms, 100, callback),
      clearTimeout: (id) => timeouts.delete(id),
      setInterval: (callback, ms) => clock(intervals, ms, 1000, callback),
      clearInterval: (id) => intervals.delete(id),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const { modules, link } = modulesFor(context, replacements, deny);
  const hook = modules.get(tui + "useDaemon.js"),
    messages = modules.get(tui + "daemon-messages.js");
  const api = modules.get(new URL("packages/api/src/session-events.js", root).href);
  for (const module of [hook, messages, api]) {
    await module.link(link);
    await module.evaluate();
  }
  const delivered = [],
    seqs = new Map();
  const onEvent = (event) => {
    delivered.push({ ...event });
    current.messages.onDaemonEvent(event);
  };
  const render = () => {
    for (let count = 0; count < 12; count++) {
      cursor = 0;
      dirty = false;
      const projected = messages.namespace.useDaemonMessages();
      const daemon = hook.namespace.useDaemon(onEvent, "memory-only-s8");
      current = { messages: projected, daemon };
      for (const cell of cells)
        if (cell.kind === "effect" && cell.pending) {
          cell.pending = false;
          cell.cleanup?.();
          cell.cleanup = cell.effect();
        }
      if (!dirty) return;
    }
    throw new Error("Bounded memory React scheduling did not settle");
  };
  const close = () => {
    const failures = [];
    for (const cell of [...cells].reverse())
      if (cell.kind === "effect" && cell.cleanup) {
        try {
          const cleanup = cell.cleanup;
          cell.cleanup = undefined;
          cleanup();
        } catch (error) {
          failures.push(error);
        }
      }
    try {
      assert.equal(timeouts.size, 0);
      assert.equal(intervals.size, 0);
      assert.equal(listeners.size, 0);
      assert.equal(disconnects, 1);
      assert.equal(outside, 0);
    } catch (error) {
      failures.push(error);
    } finally {
      timeouts.clear();
      intervals.clear();
      listeners.clear();
      cells.length = 0;
    }
    if (failures.length)
      throw new AggregateError(failures, "Owned S8 memory resources failed to settle");
  };
  try {
    render();
  } catch (error) {
    try {
      close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup]);
    }
    throw error;
  }
  return {
    get messages() {
      return current.messages.messages;
    },
    get state() {
      return current.daemon.state;
    },
    get pending() {
      return timeouts.size;
    },
    delivered,
    close,
    addUser(text) {
      current.messages.addMessage(text, "user");
      render();
    },
    send(type, fields = {}, turnId = "turn") {
      assert.ok(delivered.length < 200);
      const seq = fields.seq ?? (seqs.get(turnId) ?? 0) + 1;
      seqs.set(turnId, Math.max(seq, seqs.get(turnId) ?? 0));
      const wire = api.namespace.toWireSessionEvent({
        sessionId,
        turnId,
        seq,
        at: 1_700_000_000,
        type,
        ...fields,
      });
      listeners.get("sessionEvent")(wire);
      render();
      return wire;
    },
    tick() {
      assert.equal(timeouts.size, 1);
      for (const [id, callback] of [...timeouts]) {
        timeouts.delete(id);
        callback();
      }
      render();
    },
  };
}

const texts = (messages) => Array.from(messages, (message) => message.text);
const assistants = (h, turn = "turn") =>
  Array.from(h.messages).filter((m) => m.kind === "assistant" && m.turnId === turn);
const searchFacts = (h) =>
  Array.from(h.messages).filter((m) => m.kind === "tool" && m.text.startsWith("🔍 搜索"));

function closeAll(owned) {
  const failures = [];
  for (const h of owned)
    try {
      h.close();
    } catch (error) {
      failures.push(error);
    }
  if (failures.length) throw new AggregateError(failures, "Owned S8 hook settlement failed");
}

test("S8: real hook flushes independent interleaved search facts without query pairing", async () => {
  const h = await closed();
  try {
    h.send("turn/started");
    h.send("model/started");
    h.send("model/text-delta", { delta: "搜索前" });
    assert.equal(h.messages.length, 0);
    assert.equal(h.pending, 1);
    h.send("search/started", { query: "A" });
    assert.equal(h.pending, 0);
    assert.equal(assistants(h)[0].searchSealed, true);
    assert.equal(assistants(h)[0].streaming, true);
    h.send("search/started", { query: "B" });
    const originalFacts = JSON.stringify(searchFacts(h));
    h.send("model/text-delta", { delta: "结束前缓冲" });
    h.send("search/completed", { query: "A", searchStatus: "ok", resultCount: 0 });
    assert.equal(h.pending, 0);
    assert.deepEqual(texts(h.messages), [
      "搜索前",
      "🔍 搜索：A · 已发起",
      "🔍 搜索：B · 已发起",
      "结束前缓冲",
      "🔍 搜索：A · 0 条结果",
    ]);
    h.send("search/completed", { query: "B", searchStatus: "ok" });
    assert.equal(h.state.phase, "蚁群工作中");
    assert.equal(h.state.busy, true);
    assert.equal(JSON.stringify(searchFacts(h).slice(0, 2)), originalFacts);
    h.send("search/started", { query: "A" });
    h.send("search/completed", { query: "A", searchStatus: "failed", error: "固定失败" });
    const prefix = "q".repeat(120);
    const first = h.send("search/started", { query: prefix + "one" });
    const second = h.send("search/started", { query: prefix + "two" });
    assert.equal(first.query, second.query);
    assert.equal(first.query, prefix + "…");
    h.send("search/completed", { query: prefix + "one", resultCount: 1 });
    h.send("search/completed", { query: prefix + "two", resultCount: 2 });
    assert.deepEqual(texts(searchFacts(h).slice(-4)), [
      `🔍 搜索：${prefix}… · 已发起`,
      `🔍 搜索：${prefix}… · 已发起`,
      `🔍 搜索：${prefix}… · 1 条结果`,
      `🔍 搜索：${prefix}… · 2 条结果`,
    ]);
    assert.ok(
      searchFacts(h)
        .filter((m) => m.text.endsWith("已发起"))
        .every((m) => m.toolState === undefined),
    );
    const failed = searchFacts(h).find((m) => m.text.includes("固定失败"));
    assert.equal(failed.toolState, "error");
    assert.equal(failed.text, "🔍 搜索：A · 失败（固定失败）");
    assert.equal(searchFacts(h).length, 10);
  } finally {
    h.close();
  }
});

test("S8: authoritative finals preserve consistent sealed prefixes and replace revisions or empty replies", async () => {
  for (const [delta, reply, expected] of [
    ["后", "前中后终", ["前", "中", "后终"]],
    ["", "前中权威尾", ["前", "中", "权威尾"]],
    ["旧尾", "前中", ["前", "中", ""]],
    ["后", "修订正文", ["修订正文"]],
    ["后", "", [""]],
  ]) {
    const h = await closed();
    try {
      h.send("model/text-delta", { delta: "他轮原文" }, "other");
      h.tick();
      const other = assistants(h, "other")[0],
        otherBefore = JSON.stringify(other);
      h.send("turn/started");
      h.send("model/started");
      h.send("model/text-delta", { delta: "前" });
      h.send("search/started", { query: "q" });
      h.send("model/text-delta", { delta: "中" });
      h.send("search/completed", { query: "q", resultCount: 0 });
      const facts = JSON.stringify(searchFacts(h)),
        oldMessages = h.messages,
        oldBytes = JSON.stringify(h.messages);
      if (delta) h.send("model/text-delta", { delta });
      h.send("turn/completed", { reply });
      assert.deepEqual(texts(assistants(h)), expected);
      assert.equal(
        assistants(h)
          .map((m) => m.text)
          .join(""),
        reply,
      );
      assert.ok(assistants(h).every((m) => !m.streaming && m.turnClosed));
      assert.equal(JSON.stringify(searchFacts(h)), facts);
      assert.equal(JSON.stringify(assistants(h, "other")[0]), otherBefore);
      assert.equal(assistants(h, "other")[0], other);
      assert.equal(JSON.stringify(oldMessages), oldBytes);
      const final = JSON.stringify(h.messages);
      h.send("model/text-delta", { delta: "迟到" });
      h.send("search/completed", { query: "q", resultCount: 9 });
      assert.equal(JSON.stringify(h.messages), final);
      assert.equal(h.state.busy, false);
      assert.equal(h.state.phase, undefined);
    } finally {
      h.close();
    }
  }
});

test("S8: real model-step boundaries isolate search-first and end-only pause text", async () => {
  for (const firstType of ["search/started", "search/completed"]) {
    const h = await closed();
    try {
      h.send("model/text-delta", { delta: "他轮未封口" }, "other");
      h.tick();
      const other = assistants(h, "other")[0];
      h.send("model/started");
      h.send(firstType, {
        query: "先搜索",
        ...(firstType.endsWith("completed") ? { resultCount: 0 } : {}),
      });
      h.send("model/text-delta", { delta: "第一步正文" });
      const boundary = h.delivered.length;
      h.send("model/started");
      assert.deepEqual(
        h.delivered.slice(boundary).map((e) => e.kind),
        ["assistant-delta", "assistant-step-start"],
      );
      const first = assistants(h)[0],
        before = JSON.stringify(first);
      assert.equal(first.text, "第一步正文");
      assert.equal(first.streaming, false);
      assert.equal(first.turnClosed, undefined);
      assert.equal(first.searchSealed, undefined);
      assert.equal(assistants(h, "other")[0], other);
      assert.equal(other.streaming, true);
      h.send("model/text-delta", { delta: "第二步" });
      h.send("search/started", { query: "新步" });
      h.send("search/completed", { query: "新步", resultCount: 3 });
      h.send("turn/completed", { reply: "第二步权威尾" });
      assert.deepEqual(texts(assistants(h)), ["第一步正文", "第二步", "权威尾"]);
      assert.equal(JSON.stringify(assistants(h)[0]), before);
      assert.equal(assistants(h)[0], first);
      assert.equal(searchFacts(h).length, 3);
    } finally {
      h.close();
    }
  }
});

test("S8: interruption, absent search signals, ordinary Kimi tools and sequence ownership stay factual", async () => {
  const owned = [];
  try {
    const pending = await closed();
    owned.push(pending);
    const plain = await closed();
    owned.push(plain);
    const tool = await closed();
    owned.push(tool);
    const seq = await closed();
    owned.push(seq);
    pending.send("model/started");
    pending.send("search/started", { query: "未完成" });
    pending.send("model/text-delta", { delta: "中断前正文" });
    pending.send("turn/interrupted");
    assert.equal(searchFacts(pending).length, 1);
    assert.equal(searchFacts(pending)[0].text, "🔍 搜索：未完成 · 已发起");
    assert.equal(searchFacts(pending)[0].toolState, undefined);
    assert.equal(searchFacts(pending)[0].turnClosed, true);
    assert.ok(texts(pending.messages).includes("── 轮次已中断（可继续对话）──"));
    const stopped = JSON.stringify(pending.messages);
    pending.send("search/completed", { query: "未完成", resultCount: 1 });
    assert.equal(JSON.stringify(pending.messages), stopped);
    assert.equal(pending.state.busy, false);
    plain.send("model/started");
    plain.send("model/text-delta", { delta: "无独立搜索信号" });
    plain.send("turn/completed", { reply: "无独立搜索信号" });
    assert.equal(searchFacts(plain).length, 0);
    assert.deepEqual(texts(plain.messages), ["无独立搜索信号"]);
    tool.send("model/started");
    tool.send("model/text-delta", { delta: "工具前说明" });
    tool.send("tool/started", { tool: "web_search", args: JSON.stringify({ query: "Kimi" }) });
    assert.equal(assistants(tool)[0].streaming, false);
    const running = Array.from(tool.messages).find((m) => m.kind === "tool");
    assert.equal(running.toolState, "running");
    assert.equal(searchFacts(tool).length, 0);
    tool.send("tool/completed", { tool: "web_search", result: "真实内存预览", isError: false });
    assert.equal(Array.from(tool.messages).filter((m) => m.kind === "tool").length, 1);
    const done = Array.from(tool.messages).find((m) => m.kind === "tool");
    assert.equal(done.id, running.id);
    assert.equal(done.toolState, "done");
    assert.equal(done.text, "[工具] 🔍 搜索 Kimi\n真实内存预览");
    tool.send("model/text-delta", { delta: "工具后正文" });
    tool.send("turn/completed", { reply: "工具后正文" });
    assert.deepEqual(texts(assistants(tool)), ["工具前说明", "工具后正文"]);
    seq.send("turn/started");
    seq.send("model/started");
    seq.send("model/text-delta", { delta: "只一次", seq: 3 });
    seq.send("model/text-delta", { delta: "重复", seq: 3 });
    seq.send("search/started", { query: "外部会话", sessionId: "other-session", seq: 4 });
    seq.send("model/text-delta", { delta: "也一次", seq: 4 });
    seq.send("search/completed", { query: "缺开始", resultCount: 0, seq: 6 });
    seq.send("search/completed", { query: "再次缺开始", seq: 8 });
    assert.deepEqual(texts(assistants(seq)), ["只一次也一次"]);
    assert.equal(texts(seq.messages).filter((s) => s.includes("部分过程事件丢失")).length, 1);
    assert.equal(searchFacts(seq).length, 2);
    assert.ok(!texts(seq.messages).some((s) => s.includes("外部会话") || s.includes("重复")));
    seq.send("turn/failed", { error: "轮次固定失败" });
    assert.equal(searchFacts(seq)[0].toolState, "done");
    assert.equal(searchFacts(seq)[1].toolState, "done");
    assert.ok(texts(seq.messages).includes("轮次失败：轮次固定失败"));
  } finally {
    closeAll(owned);
  }
});

test("S8: five affected pure TS compatibility cases retain their actual assertions", async () => {
  const registered = [],
    selected = new Set([
      "search-start 保留已发起事实；complete 独立追加结果",
      "complete failed → 失败（error）+ error 态",
      "无 query 不造检索词；真实零结果保留为 0 条",
      "start 封口正文段并保留当前模型步的权威终态归属",
      "search/started 显示联网阶段；结束后不推定其它搜索或思考状态",
    ]);
  let outside = 0;
  const deny = () => {
    outside++;
    throw new Error("Outside S8 pure compatibility fixture");
  };
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const context = createContext(
    {
      Date: FixedDate,
      process: new Proxy({}, { get: deny }),
      fetch: deny,
      setTimeout: deny,
      setInterval: deny,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const { modules, link } = modulesFor(
    context,
    new Map([
      [
        "vitest",
        {
          describe(_name, body) {
            body();
          },
          it(name, body) {
            assert.ok(registered.length < 7);
            registered.push({ name, body });
          },
          expect(value) {
            return {
              toEqual(expected) {
                assert.deepEqual(clone(value), clone(expected));
              },
              toBe(expected) {
                assert.equal(value, expected);
              },
              toBeUndefined() {
                assert.equal(value, undefined);
              },
            };
          },
        },
      ],
    ]),
    deny,
  );
  const module = modules.get(new URL("packages/cli/test/tui/web-search-rows.test.js", root).href);
  await module.link(link);
  await module.evaluate();
  assert.equal(registered.length, 7);
  assert.equal(registered.filter(({ name }) => selected.has(name)).length, 5);
  for (const { name, body } of registered) if (selected.has(name)) body();
  assert.equal(outside, 0);
  // Registration is memory-only. Unaffected end-only/Kimi cases are never invoked here.
});

const withoutAnsi = (text) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
const compact = (text) => withoutAnsi(text).replace(/\s+/gu, "");

test("S8: actual API hook projection renders complete wide and narrow Ink frames", async () => {
  const runtime = fixtureEvidenceDirectory("CODANT_TEST_INK_RUNTIME_ROOT").href;
  const json = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
  const cli = json(new URL("packages/cli/package.json", root).href);
  for (const [name, version] of [
    ["react", "19.3.0"],
    ["ink", "7.1.1"],
    ["string-width", "8.2.2"],
  ]) {
    assert.equal(cli.dependencies[name], version);
    assert.equal(json(runtime + "node_modules/" + name + "/package.json").version, version);
  }
  const report = json(runtime + "acquisition-report.json");
  assert.equal(report.status, "verified");
  assert.equal(report.packages.length, 38);
  assert.ok(report.packages.every((pkg) => pkg.integrity === pkg.computedIntegrity));
  const packageRoots = report.packages.map((pkg) => runtime + "node_modules/" + pkg.name + "/");
  const inRuntime = (url) => packageRoots.some((prefix) => url.startsWith(prefix));
  const yoga = runtime + "node_modules/yoga-layout/";
  assert.equal(json(yoga + "package.json").version, "3.2.1");
  const yogaSource = readFileSync(new URL(yoga + "dist/binaries/yoga-wasm-base64-esm.js"), "utf8");
  assert.equal(sha(yogaSource), "2cfeda49ae87f57bcd4a5fe433940edefc531a69bd0f83e32759fb5837df205c");
  const yogaUri = /\bH="(data:application\/octet-stream;base64,[A-Za-z0-9+/=]+)"/.exec(
    yogaSource,
  )?.[1];
  assert.ok(yogaUri);
  const yogaBytes = Buffer.from(yogaUri.slice(37), "base64");
  assert.equal(yogaBytes.length, 71736);
  assert.equal(sha(yogaBytes), "7ba9c9483c8c38a468e9aef4a95ed72fad8a43594be8e5123eb3bdb6479edf5b");
  const audit = { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 };
  const deny = (kind) => {
    audit[kind]++;
    throw new Error("Outside S8 Ink fixture: " + kind);
  };
  const key = Symbol.for("codant.ddd18.search-presentation");
  const oldSymbol = Object.getOwnPropertyDescriptor(globalThis, key);
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const oldEnv = new Map(
    ["DEV", "NODE_ENV", "NO_COLOR", "FORCE_COLOR"].map((name) => [name, process.env[name]]),
  );
  const bridge = 'const f=globalThis[Symbol.for("codant.ddd18.search-presentation")];';
  const virtual = new Map([
    [
      "codant:s8-fs",
      bridge +
        "export function existsSync(){return f.deny('fs');}export function readFileSync(){return f.deny('fs');}export function readFile(){return f.deny('fs');}export function writeFile(){return f.deny('fs');}export default {existsSync,readFileSync,readFile,writeFile};",
    ],
    ["codant:s8-tty", "export function isatty(){return false;}export default {isatty};"],
    ["codant:s8-terminal", bridge + "export default function(){return f.deny('terminal');}"],
  ]);
  const externals = new Map([
    ["react", runtime + "node_modules/react/index.js"],
    ["react/jsx-runtime", runtime + "node_modules/react/jsx-runtime.js"],
    ["ink", runtime + "node_modules/ink/build/index.js"],
    ["string-width", runtime + "node_modules/string-width/index.js"],
  ]);
  const pureBuiltins = new Set([
    "process",
    "os",
    "assert",
    "events",
    "module",
    "util",
    "path",
    "buffer",
    "stream",
  ]);
  const wasmOperations = [],
    frames = [];
  let hook,
    bodyFailure,
    wasmFetches = 0,
    h,
    rootHarness;
  const cleanupFailures = [];
  try {
    h = await closed();
    h.send("model/started");
    h.send("model/text-delta", { delta: "搜索前" });
    h.send("search/started", { query: "alpha / beta" });
    h.send("model/text-delta", { delta: "两事件间" });
    h.send("search/completed", { query: "alpha / beta", searchStatus: "ok" });
    h.send("search/completed", { query: "empty", resultCount: 0 });
    // Same affected S4 trace: start/end + end-only is three facts, never a fabricated start.
    assert.equal(searchFacts(h).length, 3);
    h.send("search/completed", { query: "failed", searchStatus: "failed", error: "固定失败" });
    h.send("search/started", { query: "仍待执行" });
    h.send("model/text-delta", { delta: "后续正文" });
    h.send("model/completed");
    assert.equal(h.state.phase, "蚁群工作中");
    assert.equal(h.pending, 0);
    assert.deepEqual(texts(assistants(h)), ["搜索前", "两事件间", "后续正文"]);
    assert.deepEqual(
      assistants(h).map((m) => !!m.searchSealed),
      [true, true, false],
    );
    rootHarness = await closed(true);
    rootHarness.addUser("QUESTION");
    rootHarness.send("turn/started");
    rootHarness.send("model/text-delta", { delta: "BEFORE " });
    rootHarness.send("search/started", { query: "fixture" });
    rootHarness.send("search/completed", { query: "fixture", resultCount: 1 });
    rootHarness.send("model/text-delta", { delta: "AFTER" });
    rootHarness.send("model/completed");
    rootHarness.send("turn/completed", { reply: "BEFORE AFTER" });
    assert.deepEqual(texts(assistants(rootHarness)), ["BEFORE ", "AFTER"]);
    assert.equal(rootHarness.state.busy, false);
    assert.equal(rootHarness.state.permissionMode, "confirm");
    Object.assign(process.env, {
      DEV: "false",
      NODE_ENV: "production",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    Object.defineProperty(globalThis, key, { configurable: true, value: { deny } });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: (url, options) => {
        if (
          url !== yogaUri ||
          options === null ||
          typeof options !== "object" ||
          Reflect.ownKeys(options).length !== 1 ||
          options.credentials !== "same-origin" ||
          wasmFetches !== 0
        )
          return deny("network");
        wasmFetches++;
        const track = (operation) => {
          wasmOperations.push(operation);
          operation.catch(() => {});
          return operation;
        };
        return track(
          Promise.resolve({
            ok: true,
            arrayBuffer: () => track(Promise.resolve(Uint8Array.from(yogaBytes).buffer)),
          }),
        );
      },
    });
    hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
        if (externals.has(specifier)) return { url: externals.get(specifier), shortCircuit: true };
        if (inRuntime(context.parentURL ?? "")) {
          const builtin = specifier.replace(/^node:/, "");
          if (builtin === "fs" || builtin === "fs/promises")
            return { url: "codant:s8-fs", shortCircuit: true };
          if (builtin === "tty") return { url: "codant:s8-tty", shortCircuit: true };
          if (specifier === "terminal-size")
            return { url: "codant:s8-terminal", shortCircuit: true };
          if (pureBuiltins.has(builtin)) return nextResolve(specifier, context);
          if (
            specifier.startsWith("node:") ||
            [
              "net",
              "tls",
              "http",
              "https",
              "child_process",
              "koffi",
              "ws",
              "react-devtools-core",
            ].includes(builtin)
          )
            return deny("native");
          const resolved = nextResolve(specifier, context);
          if (!inRuntime(resolved.url)) return deny("imports");
          return resolved;
        }
        return deny("imports");
      },
      load(url, context, nextLoad) {
        if (virtual.has(url))
          return { format: "module", source: virtual.get(url), shortCircuit: true };
        if (inRuntime(url) || url.startsWith("node:")) return nextLoad(url, context);
        return deny("imports");
      },
    });
    const React = await import("react"),
      jsx = await import("react/jsx-runtime"),
      Ink = await import("ink"),
      stringWidth = await import("string-width");
    assert.equal(typeof Ink.renderToString, "function");
    const context = createContext(
      {
        Date: FixedDate,
        Buffer: Object.freeze({ byteLength: (value) => Buffer.byteLength(value) }),
        process: new Proxy(
          {},
          {
            get(_target, name) {
              if (name !== "env") return deny("env");
              return new Proxy(
                {},
                {
                  get(_env, field) {
                    return field === "NO_COLOR" ? "1" : deny("env");
                  },
                },
              );
            },
          },
        ),
        fetch: () => deny("network"),
        setTimeout: () => deny("native"),
        setInterval: () => deny("native"),
      },
      { codeGeneration: { strings: false, wasm: false } },
    );
    const { modules, link } = modulesFor(
      context,
      new Map([
        ["react/jsx-runtime", jsx],
        ["ink", { Box: Ink.Box, Text: Ink.Text }],
        ["string-width", stringWidth],
      ]),
      () => deny("imports"),
    );
    const view = modules.get(tui + "view.js"),
      layout = modules.get(tui + "layout.js");
    for (const module of [view, layout]) {
      if (module.status === "unlinked") await module.link(link);
      if (module.status === "linked") await module.evaluate();
    }
    for (const [columns, rows, rendered] of [
      [100, 48, h],
      [40, 48, h],
      [80, 16, rootHarness],
    ]) {
      const computed = layout.namespace.computeLayout({ columns, rows, hasMessages: true });
      const screen = view.namespace.fitScreenModel({
        layout: computed,
        ascii: true,
        accent: undefined,
        brandFrame: 0,
        cwd: rendered === rootHarness ? "fixture" : "memory-only-s8",
        version: "fixture",
        probe: { status: "ok" },
        daemon: rendered.state,
        approval: undefined,
        messages: rendered.messages,
        messageScroll: 0,
        messageAnchor: undefined,
        draftLines: [{ text: "" }],
        cursorVisual: { row: 0, column: 0 },
        pasteMode: false,
        mentionPanel: undefined,
        helpOpen: false,
        helpScroll: 0,
        statusOpen: false,
        contextOpen: false,
        compactCount: undefined,
        contextData: undefined,
        memoryOpen: false,
        sessionsOpen: false,
        sessionList: [],
        sessionCursor: 0,
        swarm: undefined,
        exitConfirm: false,
        screenReader: false,
      });
      const frame = withoutAnsi(
        Ink.renderToString(
          React.createElement(view.namespace.TuiView, { model: screen, accent: undefined }),
          { columns },
        ),
      );
      const expected = screen.lines.map((line) => line.map((seg) => seg.text).join("")).join("\n");
      assert.equal(compact(frame), compact(expected));
      assert.ok(frame.includes("码蚁 / codant"));
      if (rendered === rootHarness) {
        assert.ok(frame.includes("fixture-model · confirm · event-session"));
        assert.ok(frame.includes("> QUESTION"));
        assert.ok(frame.includes("· 🔍 搜索：fixture · 已发起"));
        assert.ok(frame.includes("+ 🔍 搜索：fixture · 1 条结果"));
        assert.equal((frame.match(/BEFORE/g) ?? []).length, 1);
        assert.equal((frame.match(/AFTER/g) ?? []).length, 1);
        assert.equal((frame.match(/▌/g) ?? []).length, 0);
        assert.ok(frame.indexOf("BEFORE") < frame.indexOf("已发起"));
        assert.ok(frame.indexOf("1 条结果") < frame.indexOf("AFTER"));
      } else {
        assert.ok(frame.includes("蚁群工作中"));
        assert.ok(frame.includes("alpha / beta"));
        assert.ok(frame.includes("0 条结果"));
        assert.ok(compact(frame).includes("完成（结果数量未知）"));
        assert.ok(compact(frame).includes("失败（固定失败）"));
        assert.ok(compact(frame).includes("仍待执行·已发起"));
        assert.equal((frame.match(/▌/g) ?? []).length, 1);
        assert.ok(compact(frame).indexOf("搜索前") < compact(frame).indexOf("alpha/beta"));
        assert.ok(
          compact(frame).indexOf("两事件间") < compact(frame).indexOf("完成（结果数量未知）"),
        );
        assert.ok(compact(frame).indexOf("仍待执行") < compact(frame).indexOf("后续正文"));
      }
      assert.ok(
        screen.transcript && screen.transcript.start === 0,
        "Every source row must be present, not a scrolled fragment",
      );
      assert.ok(frame.split("\n").length <= rows);
      assert.ok(frame.split("\n").every((line) => stringWidth.default(line) <= columns));
      assert.ok(Buffer.byteLength(frame) <= 16 * 1024);
      frames.push({ columns, rows, frame, bytes: Buffer.byteLength(frame), sha256: sha(frame) });
    }
    assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  } catch (error) {
    bodyFailure = error;
  } finally {
    const attempt = (operation) => {
      try {
        operation();
      } catch (error) {
        cleanupFailures.push(error);
      }
    };
    try {
      const settled = await Promise.allSettled(wasmOperations);
      assert.ok(settled.every((operation) => operation.status === "fulfilled"));
    } catch (error) {
      cleanupFailures.push(error);
    }
    attempt(() => h?.close());
    attempt(() => rootHarness?.close());
    attempt(() => hook?.deregister());
    attempt(() => {
      if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
    });
    attempt(() => {
      if (oldSymbol) Object.defineProperty(globalThis, key, oldSymbol);
      else Reflect.deleteProperty(globalThis, key);
    });
    for (const [name, value] of oldEnv)
      attempt(() => {
        if (value === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = value;
      });
    // Property restoration and owned memory/WASM teardown only; no file deletion or product IO.
  }
  assert.deepEqual(audit, { imports: 0, native: 0, fs: 0, network: 0, env: 0, terminal: 0 });
  if (bodyFailure || cleanupFailures.length)
    throw new AggregateError(
      [...(bodyFailure ? [bodyFailure] : []), ...cleanupFailures],
      "S8 frame or owned resource settlement failed",
    );
  assert.equal(frames.length, 3);
  // New owned directory only, after assertions/restoration. Each file remains exclusive wx.
  const fixture = pathToFileURL(mkdtempSync(new URL("search-presentation-", outputRoot)) + "/");
  writeFileSync(new URL("search-wide.txt", fixture), frames[0].frame, {
    encoding: "utf8",
    flag: "wx",
  });
  writeFileSync(new URL("search-narrow.txt", fixture), frames[1].frame, {
    encoding: "utf8",
    flag: "wx",
  });
  writeFileSync(new URL("root-search-frame.txt", fixture), frames[2].frame, {
    encoding: "utf8",
    flag: "wx",
  });
  writeFileSync(
    new URL("search-presentation-frames.json", fixture),
    JSON.stringify(
      {
        renderer: "ink@7.1.1 renderToString",
        frames: frames.map(({ columns, rows, bytes, sha256 }) => ({
          columns,
          rows,
          bytes,
          sha256,
        })),
        audit,
      },
      null,
      2,
    ) + "\n",
    { encoding: "utf8", flag: "wx" },
  );
});
