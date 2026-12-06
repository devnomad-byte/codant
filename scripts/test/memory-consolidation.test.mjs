import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
        timer = setTimeout(() => reject(new Error("Consolidation fixture gate timed out")), 5000);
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
        throw new Error("Consolidation gate was not entered");
      }),
    ]),
  );
}
const candidate = (title, content = "这是一条需要长期保存的稳定项目知识。") => ({
  title,
  content,
  type: "project",
  importance: 8,
});
const fields = (card) => ({
  title: card.title,
  content: card.content,
  type: card.type,
  importance: card.importance,
});
const isExclusive = (options) => typeof options === "object" && options?.flag === "wx";

test("DDD12 S9: protected consolidation and stable identities in retained fixtures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const [storeSource, pipelineSource, cardSource] = await Promise.all(
    ["memory/store.ts", "memory/pipeline.ts", "memory/card-file.ts"].map((name) =>
      readFile(new URL(name, core), "utf8"),
    ),
  );
  const updateStart = storeSource.indexOf("async update("),
    updateEnd = storeSource.indexOf("  #row(", updateStart),
    forgetStart = storeSource.indexOf("async forget("),
    showStart = storeSource.indexOf("async show(", forgetStart);
  assert.ok(
    updateStart > 0 && updateEnd > updateStart && forgetStart > 0 && showStart > forgetStart,
  );
  assert.doesNotMatch(
    storeSource.slice(updateStart, updateEnd),
    /\b(?:rm|unlink|forget|resolveConflict)\s*\(/,
  );
  const forget = storeSource.slice(forgetStart, showStart);
  assert.match(forget, /#automatic/);
  assert.match(forget, /await rm\(/);
  assert.ok(forget.indexOf("#automatic") < forget.indexOf("await rm("));
  assert.doesNotMatch(cardSource, /node:(?:child_process|net)|\b(?:rm|unlink|rmdir|truncate)\s*\(/);
  assert.doesNotMatch(pipelineSource, /resolveConflict\(/);
  const { fixture, consolidationFixture: audit } =
    await import("./fixtures/memory-consolidation-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-consolidation-"));
    fixture.root = root;
    fixture.faults.clear();
    fixture.calls.length = 0;
    audit.writes.length = 0;
    audit.renames.length = 0;
    audit.denied.length = 0;
    audit.beforeWrite = audit.afterWrite = audit.beforeRename = undefined;
    const previous = process.env.CODANT_MEMORY;
    const store = new MemoryStore(root),
      scope = projectScope(root),
      foreign = projectScope(join(root, "foreign"));
    const pending = new Set(),
      releases = [],
      deletes = [],
      allowedDeletes = new Map(),
      updates = [],
      additions = [],
      marked = [],
      denied = [];
    const adapter = new Proxy(store, {
      get(target, property) {
        if (property === "ratchet") return async () => ({ archived: 0, deleted: 0 });
        if (["pruneByUsage", "resolveConflict"].includes(property))
          return () => {
            denied.push(property);
            throw new Error("Forbidden maintenance: " + property);
          };
        if (property === "forget")
          return async (id, before, signal) => {
            assert.ok(
              allowedDeletes.has(id),
              "Unexpected DELETE intent must never reach a real method",
            );
            assert.equal(before?.id, id);
            await target.validateAutomatic(before, signal);
            deletes.push({ id, before, signal });
            return allowedDeletes.get(id);
          };
        if (property === "update")
          return async (...args) => {
            const card = await target.update(...args);
            updates.push(card);
            return card;
          };
        if (property === "saveAutomatic")
          return async (...args) => {
            const card = await target.saveAutomatic(...args);
            if (card) additions.push(card);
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
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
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
    const database = () => [...fixture.databases].at(-1);
    const row = (id) => ({
      ...database().prepare("SELECT * FROM cards WHERE id = ?").get(id),
    });
    async function seed(title, options = {}) {
      const card = await own(store.save({ scope, ...candidate(title), ...options }));
      return { card, path: row(card.id).path };
    }
    async function rawCards() {
      const rows = database().prepare("SELECT * FROM cards ORDER BY id").all();
      return {
        rows,
        raw: await Promise.all(rows.map(async (item) => [item.path, await readFile(item.path)])),
      };
    }
    async function unchanged(before) {
      const after = await rawCards();
      assert.deepEqual(after.rows, before.rows);
      assert.deepEqual(after.raw, before.raw);
    }
    const logPath = join(store.root, "memory_changes.log");
    await mkdir(store.root, { recursive: true });
    const prefix = Buffer.from(
      JSON.stringify({
        ts: 1,
        op: "ADD",
        id: "historical-audit",
        title: "既有原始审计前缀",
      }) + "\n",
    );
    await writeFile(logPath, prefix, { flag: "wx" });
    async function changes() {
      const raw = await readFile(logPath);
      assert.deepEqual(raw.subarray(0, prefix.length), prefix);
      return raw
        .subarray(prefix.length)
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    }
    function work(ops, options = {}) {
      const requests = [],
        extracted = candidate("来源候选");
      const modelClient = {
        bind: async () => ({}),
        adapterFor: () => ({
          complete: async (_, request) => {
            requests.push(request);
            assert.deepEqual(request.tools, []);
            const extracting = request.messages[0].content.includes("从一段会话记录");
            if (!extracting) await options.onModel?.(request);
            return {
              text: JSON.stringify(extracting ? [extracted] : { ops }),
              finishReason: "stop",
              toolCalls: [],
            };
          },
        }),
      };
      const pipeline = new MemoryPipeline({
        store: adapter,
        modelClient,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        pipeline,
        requests,
        run: () => own(pipeline.consolidate(root, [extracted])),
      };
    }
    let failure;
    const cleanupErrors = [];
    delete process.env.CODANT_MEMORY;
    try {
      await body({
        root,
        scope,
        foreign,
        store,
        adapter,
        own,
        controlledGate,
        database,
        row,
        seed,
        rawCards,
        unchanged,
        work,
        changes,
        logPath,
        prefix,
        deletes,
        allowedDeletes,
        updates,
        additions,
        marked,
      });
    } catch (error) {
      failure = error;
    } finally {
      for (const release of releases) release();
      try {
        await within(Promise.allSettled([...pending]));
        assert.equal(pending.size, 0);
        assert.deepEqual(denied, []);
        assert.deepEqual(audit.denied, []);
      } catch (error) {
        cleanupErrors.push(error);
      }
      audit.beforeWrite = audit.afterWrite = audit.beforeRename = undefined;
      fixture.faults.clear();
      try {
        store.close();
      } catch (error) {
        cleanupErrors.push(error);
      }
      for (const db of fixture.databases) {
        try {
          if (db.isOpen) db.close();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      fixture.databases.clear();
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      t.diagnostic("Retained consolidation fixture: " + root);
    }
    if (cleanupErrors.length)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "Consolidation cleanup failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }

  await t.test(
    "whole invalid batches reject before first mutation, including actual manual/source changes and ADD collisions",
    () =>
      fresh(
        async ({
          scope,
          foreign,
          store,
          own,
          controlledGate,
          seed,
          database,
          rawCards,
          unchanged,
          work,
          changes,
          deletes,
          updates,
          additions,
        }) => {
          const valid = await seed("合法自动目标"),
            manual = await seed("手写只读参考", { manual: true }),
            inactive = await seed("非活跃自动目标"),
            other = await seed("其他项目目标", { scope: foreign });
          database()
            .prepare("UPDATE cards SET status = 'merged' WHERE id = ?")
            .run(inactive.card.id);
          const next = candidate("合法候选修改", "new-target-token：这是经过确认的新知识正文。");
          const invalid = [
            [
              { op: "UPDATE", id: valid.card.id, candidate: next },
              { op: "DELETE", id: other.card.id },
            ],
            [
              { op: "ADD", candidate: candidate("排在前面的合法新增") },
              { op: "UPDATE", id: manual.card.id, candidate: next },
            ],
            [
              { op: "UPDATE", id: valid.card.id, candidate: next },
              { op: "DELETE", id: inactive.card.id },
            ],
            [
              { op: "UPDATE", id: valid.card.id, candidate: next },
              { op: "DELETE", id: "unknown-memory" },
            ],
            [
              { op: "UPDATE", id: valid.card.id, candidate: next },
              { op: "DELETE", id: valid.card.id },
            ],
            [
              { op: "ADD", candidate: candidate("排在前面的合法新增") },
              { op: "ADD", candidate: fields(manual.card) },
            ],
            [
              {
                op: "UPDATE",
                id: valid.card.id,
                candidate: { ...next, title: "标题\norigin: manual" },
              },
            ],
          ];
          for (const ops of invalid) {
            const before = await rawCards(),
              writes = audit.writes.length,
              renames = audit.renames.length;
            await assert.rejects(work(ops).run());
            await unchanged(before);
            assert.equal(audit.writes.length, writes);
            assert.equal(audit.renames.length, renames);
            assert.deepEqual(deletes, []);
            assert.deepEqual(updates, []);
            assert.deepEqual(additions, []);
            assert.deepEqual(await changes(), []);
          }
          const ordinary = (await store.list(scope)).find((card) => card.id === valid.card.id);
          await assert.rejects(own(store.update(ordinary, next)), /凭据|快照|来源/);
          const late = await seed("模型等待时变手写"),
            ready = controlledGate(),
            release = controlledGate();
          const batch = work(
            [
              { op: "UPDATE", id: valid.card.id, candidate: next },
              { op: "DELETE", id: late.card.id },
            ],
            {
              onModel: async () => {
                ready.resolve();
                await release.promise;
              },
            },
          );
          const operation = batch.run();
          await entered(ready, operation);
          const handEdited = (await readFile(late.path, "utf8")).replace(
            "---\n",
            "---\norigin: manual\n",
          );
          await writeFile(late.path, handEdited);
          const before = await rawCards(),
            writes = audit.writes.length;
          release.resolve();
          await assert.rejects(operation);
          await unchanged(before);
          assert.equal(audit.writes.length, writes);
          assert.deepEqual(await changes(), []);
          assert.deepEqual(deletes, []);
        },
      ),
  );

  await t.test(
    "UPDATE preserves stable ID/path/provenance/unknown metadata and latest counters, updates real FTS and appends audit",
    () =>
      fresh(
        async ({
          scope,
          store,
          seed,
          database,
          row,
          controlledGate,
          work,
          changes,
          deletes,
          updates,
        }) => {
          const original = await seed("原知识标题", {
            content: "old-knowledge-token：旧版本的可搜索知识。",
            originSession: "original-session",
          });
          const oldModified = "2026-09-01T00:00:00.000Z";
          const raw = (await readFile(original.path, "utf8"))
            .replace(/^modified: .*$/m, "modified: " + oldModified)
            .replace("---\n", "---\ncustom_note: 必须保留未知字段\n");
          await writeFile(original.path, raw);
          database()
            .prepare(
              "UPDATE cards SET modified=?,usage_count=7,last_used=123456,strength=8,status='active',replaced_by='keep-reference' WHERE id=?",
            )
            .run(oldModified, original.card.id);
          const before = row(original.card.id),
            ready = controlledGate(),
            release = controlledGate();
          const next = {
            ...candidate(
              "更新后的新标题",
              "new-knowledge-token：这条知识已经修正，保持原始标识和来源。",
            ),
            type: "reference",
            importance: 6,
          };
          const batch = work([{ op: "UPDATE", id: original.card.id, candidate: next }], {
            onModel: async () => {
              ready.resolve();
              await release.promise;
            },
          });
          const operation = batch.run();
          await entered(ready, operation);
          store.markUsed(original.card.id);
          const used = row(original.card.id);
          release.resolve();
          assert.deepEqual(await operation, {
            added: 0,
            updated: 1,
            deleted: 0,
          });
          const after = row(original.card.id);
          for (const key of [
            "id",
            "scope",
            "topic",
            "path",
            "created",
            "origin_session",
            "manual",
            "status",
            "replaced_by",
          ])
            assert.equal(after[key], before[key], key);
          for (const key of ["strength", "usage_count", "last_used"])
            assert.equal(after[key], used[key], key);
          assert.equal(after.title, next.title);
          assert.equal(after.type, next.type);
          assert.equal(after.importance, next.importance);
          assert.notEqual(after.modified, oldModified);
          const current = await readFile(original.path, "utf8");
          assert.match(current, /custom_note: 必须保留未知字段/);
          assert.match(current, /origin_session: original-session/);
          assert.ok(current.includes(next.content));
          assert.deepEqual(deletes, []);
          assert.equal(updates[0].id, original.card.id);
          assert.equal(
            database().prepare("SELECT COUNT(*) AS n FROM cards WHERE scope=?").get(scope).n,
            1,
          );
          const hits = await store.search("new-knowledge-token", scope, 4);
          assert.deepEqual(
            hits.map((hit) => hit.card.id),
            [original.card.id],
          );
          assert.deepEqual(await store.search("old-knowledge-token", scope, 4), []);
          const records = await changes();
          assert.equal(records.length, 1);
          assert.equal(records[0].op, "UPDATE");
          assert.equal(records[0].id, original.card.id);
          assert.equal(records[0].before_content, original.card.content);
          assert.equal(records[0].after_content, next.content);
        },
      ),
  );

  await t.test(
    "genuine repeated ADD is a NOOP with unchanged bytes/counters/audit; stable old hash conflicts and current knowledge deduplicates",
    () =>
      fresh(
        async ({
          scope,
          store,
          seed,
          database,
          row,
          rawCards,
          unchanged,
          work,
          changes,
          additions,
        }) => {
          const original = await seed("重复自动知识", {
            content: "重复正文会脱敏并 trim，保持既有计量。",
          });
          database()
            .prepare(
              "UPDATE cards SET usage_count=9,last_used=321,strength=9,status='active',replaced_by='unchanged-reference' WHERE id=?",
            )
            .run(original.card.id);
          const before = await rawCards(),
            writes = audit.writes.length,
            renames = audit.renames.length;
          assert.deepEqual(
            await work([
              {
                op: "ADD",
                candidate: {
                  ...fields(original.card),
                  content: "  " + original.card.content + "  ",
                },
              },
            ]).run(),
            { added: 0, updated: 0, deleted: 0 },
          );
          await unchanged(before);
          assert.equal(audit.writes.length, writes);
          assert.equal(audit.renames.length, renames);
          assert.deepEqual(additions, []);
          assert.deepEqual(await changes(), []);
          const next = candidate("稳定ID的新知识", "stable-current-token：稳定ID更新后的新正文。");
          await work([{ op: "UPDATE", id: original.card.id, candidate: next }]).run();
          const updated = await rawCards(),
            count = (await changes()).length;
          await assert.rejects(work([{ op: "ADD", candidate: fields(original.card) }]).run());
          await unchanged(updated);
          assert.equal((await changes()).length, count);
          assert.deepEqual(await work([{ op: "ADD", candidate: next }]).run(), {
            added: 0,
            updated: 0,
            deleted: 0,
          });
          await unchanged(updated);
          assert.equal((await changes()).length, count);
          assert.equal(row(original.card.id).id, original.card.id);
          assert.equal(
            database().prepare("SELECT COUNT(*) AS n FROM cards WHERE scope=?").get(scope).n,
            1,
          );
          assert.equal((await store.list(scope))[0].content, next.content);
          const fresh = candidate(
            "同批重复的一条新知识",
            "new-add-token：相同ADD两次只应该真正新增一张卡。",
          );
          assert.deepEqual(
            await work([
              { op: "ADD", candidate: fresh },
              { op: "ADD", candidate: fresh },
            ]).run(),
            { added: 1, updated: 0, deleted: 0 },
          );
          assert.equal(additions.length, 1);
          assert.equal(
            database().prepare("SELECT COUNT(*) AS n FROM cards WHERE scope=?").get(scope).n,
            2,
          );
          const addedAudit = (await changes()).slice(count);
          assert.equal(addedAudit.length, 1);
          assert.equal(addedAudit[0].op, "ADD");
          assert.equal(addedAudit[0].id, additions[0].id);
          const combined = await seed("同批更新之前的A", {
            content: "same-batch-A：原始知识。",
          });
          const combinedNext = candidate(
            "同批更新之后的B",
            "same-batch-B：同批ADD必须识别已更新的稳定卡。",
          );
          const rowCount = database()
              .prepare("SELECT COUNT(*) AS n FROM cards WHERE scope=?")
              .get(scope).n,
            addedCount = additions.length,
            auditCount = (await changes()).length;
          assert.deepEqual(
            await work([
              { op: "UPDATE", id: combined.card.id, candidate: combinedNext },
              { op: "ADD", candidate: combinedNext },
            ]).run(),
            { added: 0, updated: 1, deleted: 0 },
          );
          assert.equal(
            database().prepare("SELECT COUNT(*) AS n FROM cards WHERE scope=?").get(scope).n,
            rowCount,
          );
          assert.equal(additions.length, addedCount);
          const combinedAudit = (await changes()).slice(auditCount);
          assert.equal(combinedAudit.length, 1);
          assert.equal(combinedAudit[0].op, "UPDATE");
          assert.equal(combinedAudit[0].id, combined.card.id);
        },
      ),
  );

  await t.test(
    "late edits/write-off/abort and wx/rename faults preserve unpublished cards; post-publication errors stay failures; DELETE is method-only",
    () =>
      fresh(
        async ({
          root,
          scope,
          store,
          own,
          seed,
          database,
          row,
          controlledGate,
          rawCards,
          unchanged,
          work,
          changes,
          logPath,
          deletes,
          allowedDeletes,
          marked,
        }) => {
          const original = await seed("故障目标", {
              content: "fault-original-token：发布前必须保留的旧正文。",
            }),
            next = candidate("故障目标的新知识", "fault-new-token：计划发布的新正文。");
          const before = await rawCards(),
            wxError = Object.assign(new Error("Dedicated wx write EIO"), {
              code: "EIO",
            });
          audit.beforeWrite = async (_, __, options) => {
            if (isExclusive(options)) throw wxError;
          };
          await assert.rejects(
            work([{ op: "UPDATE", id: original.card.id, candidate: next }]).run(),
            (error) => error === wxError || error.cause === wxError,
          );
          audit.beforeWrite = undefined;
          await unchanged(before);
          assert.deepEqual(await changes(), []);
          const renameError = Object.assign(new Error("Dedicated publish EACCES"), {
            code: "EACCES",
          });
          audit.beforeRename = async (_, to) => {
            if (to === original.path) throw renameError;
          };
          const start = audit.writes.length;
          await assert.rejects(
            work([{ op: "UPDATE", id: original.card.id, candidate: next }]).run(),
            (error) => error === renameError || error.cause === renameError,
          );
          audit.beforeRename = undefined;
          await unchanged(before);
          const temporary = audit.writes.slice(start).find((write) => isExclusive(write.args[1]));
          assert.ok(temporary);
          assert.ok((await readFile(temporary.path, "utf8")).includes(next.content));

          for (const mode of ["hand-edit", "write-off", "abort", "status-change"]) {
            const ready = controlledGate(),
              release = controlledGate(),
              controller = new AbortController(),
              reason = new Error("Original automatic-write abort reason");
            audit.afterWrite = async (_, __, options) => {
              if (isExclusive(options)) {
                ready.resolve();
                await release.promise;
              }
            };
            const baseline = await rawCards(),
              renameCount = audit.renames.length;
            const batch = work([{ op: "UPDATE", id: original.card.id, candidate: next }], {
                signal: controller.signal,
              }),
              operation = batch.run();
            await entered(ready, operation);
            if (mode === "hand-edit")
              await writeFile(
                original.path,
                (await readFile(original.path, "utf8")).replace(
                  "---\n",
                  "---\ncustom_race: 用户新增的未知元数据\n",
                ),
              );
            else if (mode === "write-off") process.env.CODANT_MEMORY = "off";
            else if (mode === "abort") controller.abort(reason);
            else
              await own(
                store.resolveConflict(original.card.id, "merge", "safe-fixture-replacement"),
              );
            const current = await rawCards();
            release.resolve();
            await assert.rejects(
              operation,
              mode === "abort" ? (error) => error === reason : undefined,
            );
            audit.afterWrite = undefined;
            delete process.env.CODANT_MEMORY;
            await unchanged(current);
            if (mode === "status-change") {
              assert.equal(row(original.card.id).status, "merged");
              const prior = baseline.rows.find((item) => item.id === original.card.id);
              database()
                .prepare("UPDATE cards SET status=?,modified=?,replaced_by=? WHERE id=?")
                .run(prior.status, prior.modified, prior.replaced_by, original.card.id);
            } else assert.deepEqual(current.rows, baseline.rows);
            assert.equal(audit.renames.length, renameCount);
            assert.deepEqual(await changes(), []);
          }
          const io = Object.assign(new Error("Snapshot body EACCES"), {
            code: "EACCES",
          });
          fixture.faults.set("readFile:" + original.path, io);
          await assert.rejects(
            work([{ op: "UPDATE", id: original.card.id, candidate: next }]).run(),
            (error) => error === io || error.cause === io,
          );
          fixture.faults.delete("readFile:" + original.path);

          const sessions = join(root, "sessions");
          await mkdir(sessions);
          const source = join(sessions, "publication-failed.jsonl"),
            sourceRaw = Buffer.from(
              [
                JSON.stringify({
                  role: "system",
                  name: "codant_session_context",
                  version: 1,
                  workspaceRoot: root,
                }),
                JSON.stringify({
                  role: "user",
                  content: "请把这个项目的稳定知识修正并保留全部历史和原始标识。",
                }),
              ].join("\n") + "\n",
            );
          await writeFile(source, sourceRaw, { flag: "wx" });
          const derivedError = Object.assign(new Error("Derived MEMORY.md EIO after publication"), {
              code: "EIO",
            }),
            memoryIndex = join(dirname(dirname(original.path)), "MEMORY.md");
          fixture.faults.set("writeFile:" + memoryIndex, derivedError);
          const published = work([{ op: "UPDATE", id: original.card.id, candidate: next }]);
          await assert.rejects(
            own(published.pipeline.processOne("publication-failed.jsonl", sessions)),
            (error) => error === derivedError || error.cause === derivedError,
          );
          fixture.faults.delete("writeFile:" + memoryIndex);
          assert.ok((await readFile(original.path, "utf8")).includes(next.content));
          assert.equal(store.hasProcessed("publication-failed.jsonl"), false);
          assert.deepEqual(marked, []);
          assert.deepEqual(await changes(), []);
          assert.deepEqual(await readFile(source), sourceRaw);

          const deletable = await seed("明确删除的自动卡"),
            retained = await readFile(deletable.path);
          allowedDeletes.set(deletable.card.id, false);
          await assert.rejects(work([{ op: "DELETE", id: deletable.card.id }]).run());
          assert.deepEqual(await changes(), []);
          allowedDeletes.set(deletable.card.id, true);
          assert.deepEqual(await work([{ op: "DELETE", id: deletable.card.id }]).run(), {
            added: 0,
            updated: 0,
            deleted: 1,
          });
          assert.equal(deletes.length, 2);
          assert.ok(
            deletes.every(
              (entry) => entry.id === deletable.card.id && entry.before.id === deletable.card.id,
            ),
          );
          assert.deepEqual(await readFile(deletable.path), retained);
          assert.equal(row(deletable.card.id).id, deletable.card.id);
          const records = await changes();
          assert.equal(records.length, 1);
          assert.equal(records[0].op, "DELETE");
          assert.equal(records[0].id, deletable.card.id);
          assert.equal(audit.denied.length, 0);
          assert.ok((await readdir(dirname(original.path))).length >= 2);
          assert.ok((await readFile(logPath)).length > 0);
        },
      ),
  );
});
