import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

function gate() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}
async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Session-source gate timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function entered(ready, work) {
  await within(
    Promise.race([
      ready.promise,
      work.then(() => {
        throw new Error("Session-source controlled gate was not entered");
      }),
    ]),
  );
}
const row = (role, content, extra = {}) => ({ ts: 1, role, content, ...extra });
const header = (workspaceRoot) => ({
  ts: 1,
  role: "system",
  name: "codant_session_context",
  version: 1,
  workspaceRoot,
});
const candidate = (title = "稳定项目事实") => ({
  type: "project",
  title,
  content: "项目采用经过审查的稳定约定，原始会话长期保留。",
  importance: 8,
});
const result = (text, extra = {}) => ({
  text,
  finishReason: "stop",
  toolCalls: [],
  ...extra,
});
const transcript = (label) => [
  row("user", `${label}：请保存这个项目稳定的开发约定和长期历史，不从工具参数猜项目。`),
  row("assistant", "已理解这条长期有效的项目知识。"),
];

test("DDD12 S8: trusted session source and real settlement in retained fixtures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const sources = await Promise.all(
    [
      "memory/session-source.ts",
      "memory/pipeline.ts",
      "ant/session.ts",
      "ant/history-manager.ts",
    ].map((name) => readFile(new URL(name, core), "utf8")),
  );
  assert.match(sources[0], /import \{ lstat, readFile \} from "node:fs\/promises"/);
  assert.doesNotMatch(
    sources[0],
    /node:(?:child_process|net)|\b(?:rm|unlink|rename|writeFile|open)\s*\(/,
  );
  assert.doesNotMatch(sources[1], /#inferWorkspace|\.split\("\.arc-"\)/);
  assert.equal((sources[2].match(/await appendSessionHistory\(/g) ?? []).length, 2);
  assert.match(
    sources[3],
    /record\?\.role === "system" && record\.name === "codant_session_context"/,
  );
  const { fixture, sessionFixture } =
    await import("./fixtures/memory-session-source-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
  const { readMemorySession, memorySessionWorkspace } = await import(
    new URL("memory/session-source.ts", core)
  );
  const { SessionManager } = await import(new URL("ant/session.ts", core));
  const history = await import(new URL("ant/history-manager.ts", core));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-session-source-"));
    fixture.root = root;
    fixture.faults.clear();
    fixture.calls.length = 0;
    sessionFixture.denied.length = 0;
    sessionFixture.turns = 0;
    assert.equal(sessionFixture.handles.size, 0);
    const previous = new Map(
      ["CODANT_MEMORY", "CODANT_DATA_DIR"].map((name) => [name, process.env[name]]),
    );
    const sessions = join(root, "sessions");
    await mkdir(sessions);
    await mkdir(join(root, "project-a"));
    await mkdir(join(root, "project-b"));
    const a = await realpath(join(root, "project-a")),
      b = await realpath(join(root, "project-b"));
    const store = new MemoryStore(root),
      managers = [],
      accepted = new Set(),
      releases = [],
      originals = new Map();
    delete process.env.CODANT_MEMORY;
    process.env.CODANT_DATA_DIR = root;
    const saved = [],
      marked = [],
      maintenance = [],
      forbidden = [];
    let maintenanceWork = async () => ({ archived: 0, deleted: 0 });
    const adapter = new Proxy(store, {
      get(target, property) {
        if (property === "ratchet")
          return async () => {
            maintenance.push("isolated maintenance");
            return maintenanceWork();
          };
        if (["forget", "prune", "resolveConflict"].includes(property))
          return () => {
            forbidden.push(property);
            throw new Error("Forbidden real memory mutation: " + property);
          };
        if (property === "save" || property === "saveAutomatic")
          return async (...args) => {
            const card = await target[property](...args);
            if (card !== undefined) saved.push(card);
            return card;
          };
        if (property === "markProcessed")
          return (name) => {
            target.markProcessed(name);
            marked.push(name);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    function own(operation) {
      accepted.add(operation);
      void operation.then(
        () => accepted.delete(operation),
        () => accepted.delete(operation),
      );
      const bounded = within(operation);
      void bounded.then(
        () => undefined,
        () => undefined,
      );
      return bounded;
    }
    function controlledGate() {
      const item = gate();
      releases.push(item.resolve);
      return item;
    }
    async function file(name, records, owner = a) {
      const path = join(sessions, name);
      const raw = Buffer.from(
        [...(owner === undefined || owner === null ? [] : [header(owner)]), ...records]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );
      await writeFile(path, raw, { flag: "wx" });
      originals.set(path, raw);
      // Discovery's ten-minute age boundary is the only metadata substitution.
      fixture.faults.set("stat:" + path, async () => ({
        mtimeMs: Date.now() - 11 * 60_000,
      }));
      return path;
    }
    function makeManager() {
      const manager = new SessionManager({
        bus: {},
        hooks: { emit: async () => undefined },
        modelClient: { readProjectDocConfig: async () => ({}) },
      });
      managers.push(manager);
      return manager;
    }
    function makePipeline(handler, signal) {
      const requests = [],
        candidates = [];
      let count = 0;
      const complete = async (_, request) => {
        requests.push(request);
        assert.deepEqual(request.tools, []);
        const phase = request.messages[0].content.includes("从一段会话记录")
          ? "extract"
          : "consolidate";
        if (handler) return handler({ phase, request, requests });
        if (phase === "extract") {
          const card = candidate("来源知识" + ++count);
          candidates.push(card);
          return result(JSON.stringify([card]));
        }
        const brief = request.messages[1].content.split("新候选：\n")[1];
        const card = candidates.find((item) => brief?.includes(item.title + "："));
        assert.ok(card, "Consolidation must receive its actual extracted candidate");
        return result(JSON.stringify({ ops: [{ op: "ADD", candidate: card }] }));
      };
      const pipeline = new MemoryPipeline({
        store: adapter,
        modelClient: {
          bind: async () => ({}),
          adapterFor: () => ({ complete }),
        },
        ...(signal ? { signal } : {}),
      });
      return { pipeline, requests };
    }
    let failure;
    const cleanupErrors = [];
    try {
      await body({
        root,
        sessions,
        a,
        b,
        store,
        adapter,
        own,
        controlledGate,
        file,
        makeManager,
        makePipeline,
        saved,
        marked,
        maintenance,
        originals,
        setMaintenance: (work) => (maintenanceWork = work),
      });
    } catch (error) {
      failure = error;
    } finally {
      for (const release of releases) release();
      try {
        const drains = await within(Promise.allSettled(managers.map((manager) => manager.drain())));
        for (const drain of drains)
          if (drain.status === "rejected") cleanupErrors.push(drain.reason);
        await within(Promise.allSettled([...accepted]));
      } catch (error) {
        cleanupErrors.push(error);
      }
      fixture.faults.clear();
      try {
        assert.deepEqual(forbidden, []);
        assert.deepEqual(sessionFixture.denied, []);
        assert.equal(
          sessionFixture.handles.size,
          0,
          "Every accepted descriptor must actually close",
        );
        assert.equal(accepted.size, 0);
        for (const manager of managers) {
          assert.equal(manager.activeTurns, 0);
          assert.deepEqual(manager.list(), []);
        }
      } catch (error) {
        cleanupErrors.push(error);
      }
      for (const handle of sessionFixture.handles) {
        try {
          await within(handle.close());
          sessionFixture.handles.delete(handle);
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        store.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      for (const database of fixture.databases) {
        try {
          if (database.isOpen) database.close();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      fixture.databases.clear();
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      t.diagnostic("Retained session-source fixture: " + root);
    }
    if (cleanupErrors.length)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "Session-source cleanup failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
    for (const [path, raw] of originals) assert.deepEqual(await readFile(path), raw);
  }

  await t.test(
    "real new/resumed entries append host context only before new messages, preserving prefixes and LF",
    () =>
      fresh(async ({ sessions, a, own, makeManager, store }) => {
        const manager = makeManager(),
          session = await own(manager.start(a));
        const path = join(sessions, session.id + ".jsonl");
        await assert.rejects(readFile(path), { code: "ENOENT" });
        await own(manager.send(session.id, "首次消息包含需要长期保留的稳定项目约定"));
        let raw = await readFile(path, "utf8"),
          records = raw.trimEnd().split("\n").map(JSON.parse);
        assert.deepEqual(
          records.map((record) => record.role),
          ["system", "user", "assistant"],
        );
        assert.equal(records[0].name, "codant_session_context");
        assert.equal(records[0].workspaceRoot, a);
        assert.equal(records[0].version, 1);
        assert.equal(records[0].content, undefined);
        assert.equal(records[0].permissions, undefined);
        await own(manager.send(session.id, "第二条消息继续同一个项目"));
        raw = await readFile(path, "utf8");
        assert.equal(raw.split("codant_session_context").length - 1, 1);
        await own(manager.exit(session.id));
        assert.equal(await readFile(path, "utf8"), raw);

        const oldPath = join(sessions, "legacy-restore.jsonl");
        const prefix = Buffer.from(
          transcript("历史恢复")
            .map((item) => JSON.stringify(item))
            .join("\n"),
        );
        await writeFile(oldPath, prefix, { flag: "wx" });
        const restored = await own(manager.resume("legacy-restore", a));
        assert.deepEqual(await readFile(oldPath), prefix);
        await own(manager.send(restored.id, "恢复之后的新增消息必须先有可信宿主记录"));
        const after = await readFile(oldPath);
        assert.deepEqual(after.subarray(0, prefix.length), prefix);
        const tail = after.subarray(prefix.length).toString("utf8");
        assert.ok(tail.startsWith("\n"));
        const added = tail.trim().split("\n").map(JSON.parse);
        assert.deepEqual(
          added.map((item) => item.role),
          ["system", "user", "assistant"],
        );
        await own(manager.exit(restored.id));
        const again = await own(makeManager().resume(restored.id, a));
        assert.ok(again.history.every((item) => item.role !== "system"));
        assert.equal(again.history.length, 4);

        const failed = await own(manager.start(a)),
          failedPath = join(sessions, failed.id + ".jsonl");
        const io = Object.assign(new Error("First message append EIO"), {
          code: "EIO",
        });
        fixture.faults.set("handle.appendFile:" + failedPath, async (text) => {
          if (!text.includes('"name":"codant_session_context"')) throw io;
          await appendFile(failedPath, text, "utf8");
        });
        await assert.rejects(
          own(manager.send(failed.id, "首消息失败不能把只有元信息的文件恢复为空会话")),
          (error) => error === io,
        );
        fixture.faults.delete("handle.appendFile:" + failedPath);
        const headerOnly = await readFile(failedPath);
        assert.equal(headerOnly.toString("utf8").trim().split("\n").length, 1);
        await assert.rejects(own(makeManager().resume(failed.id, a)), /没有可恢复的消息/);
        assert.deepEqual(await readFile(failedPath), headerOnly);
        assert.equal(store.hasProcessed(basename(failedPath)), false);
        const damagedPath = join(sessions, "header-damaged.jsonl"),
          damaged = Buffer.concat([headerOnly, Buffer.from('{"role":"user","content":')]);
        await writeFile(damagedPath, damaged, { flag: "wx" });
        await assert.rejects(
          own(makeManager().resume("header-damaged", a)),
          /内容损坏或格式不受支持/,
        );
        assert.deepEqual(await readFile(damagedPath), damaged);
      }),
  );

  await t.test(
    "actual ordinary and arc files use host ownership; legacy explicit owner works, unknown/mixed owners fail",
    () =>
      fresh(async ({ sessions, a, b, store, own, file, makePipeline, saved }) => {
        const { pipeline, requests } = makePipeline();
        const ordinary = await file("ordinary.jsonl", transcript("普通来源"));
        const arc = await file("snapshot.arc-2.jsonl", transcript("独立归档来源"));
        await file("snapshot.jsonl", transcript("主文件其它项目"), b);
        assert.equal(await own(pipeline.processOne(basename(ordinary), sessions)), 1);
        assert.equal(await own(pipeline.processOne(basename(arc), sessions)), 1);
        assert.equal(store.hasProcessed("ordinary.jsonl"), true);
        assert.equal(store.hasProcessed("snapshot.arc-2.jsonl"), true);
        assert.equal(store.hasProcessed(ordinary), false);
        assert.equal(store.hasProcessed("snapshot.jsonl"), false);
        assert.ok(saved.every((card) => card.scope === projectScope(a)));
        for (const request of requests)
          assert.doesNotMatch(
            request.messages[1].content,
            /codant_session_context|workspaceRoot|主文件其它项目/,
          );
        const parsed = await readMemorySession(arc);
        assert.equal(memorySessionWorkspace(parsed), a);
        assert.equal(parsed.records.length, 2);

        const legacy = await file(
          "legacy-owned.jsonl",
          [
            ...transcript("旧明确来源"),
            row("assistant", "只把工具参数作为旧审计数据", {
              toolCalls: [
                {
                  name: "read_file",
                  arguments: JSON.stringify({
                    cwd: b,
                    path: join(b, "bait.ts"),
                  }),
                },
              ],
            }),
          ],
          null,
        );
        await own(pipeline.runForSession(legacy, a));
        assert.equal(store.hasProcessed("legacy-owned.jsonl"), true);
        const unknown = await file("unknown.jsonl", transcript("旧未知归属"), null);
        const late = await file(
          "late-header.jsonl",
          [...transcript("标记之前存在历史"), header(a)],
          null,
        );
        const mixed = await file("mixed.jsonl", [header(b), ...transcript("混合归属")]);
        const before = saved.length,
          calls = requests.length;
        for (const path of [unknown, late, mixed]) {
          await assert.rejects(
            own(pipeline.processOne(basename(path), sessions)),
            /可信宿主|不同项目/,
          );
          assert.equal(store.hasProcessed(basename(path)), false);
        }
        await assert.rejects(own(pipeline.runForSession(ordinary, b)), /owner不一致/);
        assert.equal(saved.length, before);
        assert.equal(requests.length, calls);
      }),
  );

  await t.test(
    "different files survive project cooldown; concurrent callers share one source and reject a different owner",
    () =>
      fresh(
        async ({
          sessions,
          a,
          b,
          store,
          own,
          controlledGate,
          file,
          makePipeline,
          saved,
          marked,
          maintenance,
          originals,
        }) => {
          const { pipeline, requests } = makePipeline();
          const first = await file("first.jsonl", transcript("第一份")),
            second = await file("second.jsonl", transcript("第二份"));
          await own(pipeline.processOne(basename(first), sessions));
          await own(pipeline.processOne(basename(second), sessions));
          assert.equal(saved.length, 2);
          assert.equal(requests.length, 4);
          assert.equal(maintenance.length, 1);
          assert.deepEqual(await store.listUnprocessed(sessions), []);
          const calls = requests.length;
          assert.equal(await own(pipeline.processOne(basename(first), sessions)), 0);
          assert.equal(requests.length, calls);
          await appendFile(
            first,
            JSON.stringify(row("user", "恢复会话中新追加的稳定知识也要再次接受处理")) + "\n",
          );
          const updated = await readFile(first);
          assert.deepEqual(updated.subarray(0, originals.get(first).length), originals.get(first));
          originals.set(first, updated);
          await own(pipeline.runForSession(first, a));
          assert.equal(saved.length, 3);
          assert.equal(requests.length, calls + 2);

          const ready = controlledGate(),
            release = controlledGate(),
            card = candidate("同源一次抽取");
          const shared = makePipeline(async ({ phase }) => {
            if (phase === "extract") {
              ready.resolve();
              await release.promise;
              return result(JSON.stringify([card]));
            }
            return result(JSON.stringify({ ops: [{ op: "ADD", candidate: card }] }));
          });
          const same = await file("shared.jsonl", transcript("并发同源"));
          const start = fixture.calls.length,
            count = marked.length;
          const background = own(shared.pipeline.processOne(basename(same), sessions));
          await entered(ready, background);
          const explicit = own(shared.pipeline.runForSession(same, a));
          await assert.rejects(own(shared.pipeline.runForSession(same, b)), /owner不一致/);
          release.resolve();
          await within(Promise.all([background, explicit]));
          assert.equal(shared.requests.length, 2);
          assert.equal(marked.length, count + 1);
          assert.equal(
            fixture.calls.slice(start).filter((call) => call === "readFile:" + same).length,
            1,
          );

          const oldReady = controlledGate(),
            oldRelease = controlledGate();
          const old = makePipeline(async ({ phase }) => {
            if (phase === "extract") {
              oldReady.resolve();
              await oldRelease.promise;
              return result("[]");
            }
            throw new Error("Empty candidates must not consolidate");
          });
          const legacy = await file("legacy-inflight.jsonl", transcript("旧无标记在途"), null);
          const ownerA = own(old.pipeline.runForSession(legacy, a));
          await entered(oldReady, ownerA);
          await assert.rejects(
            own(old.pipeline.runForSession(legacy, b)),
            /在途抽取项目.*owner不一致/,
          );
          oldRelease.resolve();
          await within(ownerA);
          assert.equal(old.requests.length, 1);
          assert.equal(store.hasProcessed(basename(legacy)), true);
        },
      ),
  );

  await t.test(
    "legitimate skip/empty settle; IO/model/whole-batch invalidity/write-off/close failures never register success",
    () =>
      fresh(
        async ({
          sessions,
          a,
          store,
          own,
          controlledGate,
          file,
          makePipeline,
          saved,
          marked,
          setMaintenance,
        }) => {
          const legal = makePipeline(async () => result("[]"));
          for (const [name, records] of [
            ["short.jsonl", [row("user", "hi")]],
            ["empty.jsonl", []],
            [
              "external.jsonl",
              [...transcript("外部读取"), row("tool", "外部内容", { name: "web_fetch" })],
            ],
            ["valid-empty.jsonl", transcript("模型合法空")],
          ]) {
            const path = await file(name, records);
            assert.equal(await own(legal.pipeline.processOne(name, sessions)), 0);
            assert.equal(store.hasProcessed(basename(path)), true);
          }
          assert.equal(legal.requests.length, 1);
          assert.equal(saved.length, 0);
          const card = candidate("无操作合法候选"),
            noop = makePipeline(async ({ phase }) =>
              result(phase === "extract" ? JSON.stringify([card]) : '{"ops":[{"op":"NOOP"}]}'),
            );
          await file("valid-noop.jsonl", transcript("合法无操作"));
          await own(noop.pipeline.processOne("valid-noop.jsonl", sessions));
          assert.equal(store.hasProcessed("valid-noop.jsonl"), true);
          assert.equal(saved.length, 0);

          const ioPath = await file("read-failed.jsonl", transcript("读失败后重试")),
            io = Object.assign(new Error("Source EACCES"), { code: "EACCES" });
          fixture.faults.set("readFile:" + ioPath, io);
          const ioWork = makePipeline();
          await assert.rejects(
            own(ioWork.pipeline.processOne(basename(ioPath), sessions)),
            (error) => error === io,
          );
          assert.equal(store.hasProcessed(basename(ioPath)), false);
          assert.equal(ioWork.requests.length, 0);
          fixture.faults.delete("readFile:" + ioPath);
          await own(ioWork.pipeline.processOne(basename(ioPath), sessions));
          assert.equal(store.hasProcessed(basename(ioPath)), true);

          const thrown = new Error("Controlled model unavailable");
          const failures = [
            [
              "model-throw",
              () => {
                throw thrown;
              },
              (error) => error === thrown,
            ],
            ["nonstop", () => result("[]", { finishReason: "length" }), /未成功结束.*length/],
            [
              "toolcall",
              () =>
                result("[]", {
                  toolCalls: [{ name: "inert-tool-call", arguments: "{}" }],
                }),
              /未授权的工具调用/,
            ],
            ["bad-json", () => result("broken response"), /抽取模型响应无效/],
            [
              "bad-candidate-batch",
              () => result(JSON.stringify([card, { ...card, type: "unknown" }])),
              /抽取模型响应无效/,
            ],
            [
              "bad-op-batch",
              ({ phase }) =>
                result(
                  phase === "extract"
                    ? JSON.stringify([card])
                    : JSON.stringify({
                        ops: [
                          { op: "ADD", candidate: card },
                          { op: "UPDATE", id: "", candidate: card },
                        ],
                      }),
                ),
              /巩固模型响应无效/,
            ],
            [
              "bad-importance",
              ({ phase }) =>
                result(
                  phase === "extract"
                    ? JSON.stringify([card])
                    : '{"ops":[{"op":"ADD","candidate":{"title":"先合法","type":"project","content":"合法正文","importance":8}},{"op":"ADD","candidate":{"title":"无限权重","type":"project","content":"非法正文","importance":1e999}}]}',
                ),
              /巩固模型响应无效/,
            ],
          ];
          for (const [name, handler, expected] of failures) {
            await file(name + ".jsonl", transcript(name));
            const work = makePipeline(handler),
              before = saved.length,
              registered = marked.length;
            await assert.rejects(
              own(work.pipeline.processOne(name + ".jsonl", sessions)),
              expected,
            );
            assert.equal(saved.length, before, "Whole invalid batch must write zero cards");
            assert.equal(marked.length, registered);
            assert.equal(store.hasProcessed(name + ".jsonl"), false);
          }
          const retry = makePipeline();
          await own(retry.pipeline.processOne("bad-json.jsonl", sessions));
          assert.equal(store.hasProcessed("bad-json.jsonl"), true);

          const closePath = join(sessions, "append-close-failed.jsonl"),
            closeError = Object.assign(new Error("Descriptor close failed"), {
              code: "EIO",
            });
          fixture.faults.set("handle.close:" + closePath, closeError);
          await assert.rejects(
            own(history.appendSessionContext(sessions, "append-close-failed", a)),
            (error) => error === closeError,
          );
          assert.equal(sessionFixture.handles.size, 0);
          assert.equal(store.hasProcessed(basename(closePath)), false);
          const appendPrefix = await readFile(closePath);
          fixture.faults.delete("handle.close:" + closePath);
          await own(
            history.appendMessage(
              sessions,
              "append-close-failed",
              row("user", "关闭恢复后追加可读的稳定项目事实记录"),
            ),
          );
          assert.deepEqual(
            (await readFile(closePath)).subarray(0, appendPrefix.length),
            appendPrefix,
          );

          const ready = controlledGate(),
            release = controlledGate(),
            late = makePipeline(async () => {
              ready.resolve();
              await release.promise;
              return result("[]");
            });
          await file("write-off.jsonl", transcript("读取中写入关闭"));
          const writing = own(late.pipeline.processOne("write-off.jsonl", sessions));
          await entered(ready, writing);
          await store.setEnabled(false);
          release.resolve();
          await assert.rejects(writing, /写入已关闭/);
          assert.equal(store.hasProcessed("write-off.jsonl"), false);
          await store.setEnabled(true);
          await own(
            makePipeline(async () => result("[]")).pipeline.processOne("write-off.jsonl", sessions),
          );
          assert.equal(store.hasProcessed("write-off.jsonl"), true);

          const abort = new AbortController(),
            abortReason = new Error("Original pipeline stop reason"),
            abortReady = controlledGate(),
            abortRelease = controlledGate();
          const aborted = makePipeline(async ({ request }) => {
            assert.equal(request.signal, abort.signal);
            abortReady.resolve();
            await abortRelease.promise;
            return result("[]");
          }, abort.signal);
          await file("aborted.jsonl", transcript("模型读取中停止"));
          const aborting = own(aborted.pipeline.processOne("aborted.jsonl", sessions));
          await entered(abortReady, aborting);
          abort.abort(abortReason);
          abortRelease.resolve();
          await assert.rejects(aborting, (error) => error === abortReason);
          assert.equal(store.hasProcessed("aborted.jsonl"), false);

          const maintenanceError = new Error("Isolated maintenance fails once");
          let fail = true;
          setMaintenance(async () => {
            if (fail) {
              fail = false;
              throw maintenanceError;
            }
            return { archived: 0, deleted: 0 };
          });
          const maintenanceWork = makePipeline(async ({ phase }) =>
            result(phase === "extract" ? JSON.stringify([card]) : '{"ops":[]}'),
          );
          await file("maintenance-failed.jsonl", transcript("维护失败不消耗冷却"));
          await assert.rejects(
            own(maintenanceWork.pipeline.processOne("maintenance-failed.jsonl", sessions)),
            (error) => error === maintenanceError,
          );
          assert.equal(store.hasProcessed("maintenance-failed.jsonl"), false);
          await own(maintenanceWork.pipeline.processOne("maintenance-failed.jsonl", sessions));
          assert.equal(store.hasProcessed("maintenance-failed.jsonl"), true);

          const stoppedReady = controlledGate(),
            stoppedRelease = controlledGate();
          const stopped = makePipeline(async ({ phase }) => {
            if (phase === "extract") {
              stoppedReady.resolve();
              await stoppedRelease.promise;
              return result(JSON.stringify([card]));
            }
            throw new Error("Closed store must not reach model consolidation");
          });
          await file("closed.jsonl", transcript("读取过程中Store关闭"));
          const before = marked.length,
            closing = own(stopped.pipeline.processOne("closed.jsonl", sessions));
          await entered(stoppedReady, closing);
          store.close();
          stoppedRelease.resolve();
          await assert.rejects(closing, /Memory store is closed/);
          assert.equal(marked.length, before);
        },
      ),
  );
});
