import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
        timer = setTimeout(() => reject(new Error("Summary fixture gate timed out")), 5000);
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
        throw new Error("Summary fixture gate was not reached");
      }),
    ]),
  );
}

function headings(summary) {
  assert.deepEqual(summary.match(/^## .+$/gm), [
    "## 用户偏好",
    "## 项目约定",
    "## 经验教训",
    "## 记忆清单",
  ]);
}

test("DDD12 hot summary: current cards and retained safe fixtures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const storeSource = await readFile(new URL("memory/store.ts", core), "utf8");
  const archiveStart = storeSource.indexOf("async #archiveWeak(");
  assert.ok(archiveStart > 0);
  assert.doesNotMatch(
    storeSource.slice(archiveStart, storeSource.indexOf("/** Legacy entry point", archiveStart)) +
      (await readFile(new URL("memory/card-file.ts", core), "utf8")),
    /\b(?:rm|unlink|rmdir|truncate|copyFile|forget)\s*\(/,
  );
  assert.match(storeSource, /#shouldArchive\(row, now\)/);
  const summarySource = await readFile(new URL("memory/summary.ts", core), "utf8");
  assert.doesNotMatch(summarySource, /node:fs|child_process|summary\.md/);
  const pipelineSource = await readFile(new URL("memory/pipeline.ts", core), "utf8");
  assert.doesNotMatch(pipelineSource, /#fallbackSummary|writeFile\(|mkdir\(/);
  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-summary-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root);
    const accepted = new Set();
    function own(operation) {
      accepted.add(operation);
      void operation.then(
        () => accepted.delete(operation),
        () => accepted.delete(operation),
      );
      return operation;
    }
    let failure;
    const cleanupErrors = [];
    try {
      await body({ root, store, own, db: () => [...fixture.databases].at(-1) });
    } catch (error) {
      failure = error;
    } finally {
      try {
        await within(Promise.allSettled([...accepted]));
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      fixture.faults.clear();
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
      t.diagnostic("Retained summary fixture: " + root);
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "Summary fixture cleanup failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }

  async function oldSummary(root, scope) {
    const directory = join(root, "memory", "projects", scope);
    await mkdir(directory, { recursive: true });
    const path = join(directory, "summary.md");
    const raw = Buffer.from("历史派生秘密：这份旧摘要必须保留原字节\r\n", "utf8");
    await writeFile(path, raw, { flag: "wx" });
    return { path, raw };
  }

  const manual = { manual: true, importance: 8 };

  await t.test(
    "warm view refreshes its buckets, projects at most four cards each and ignores old summary",
    () =>
      fresh(async ({ root, store, db }) => {
        const current = projectScope(root);
        const selected = [],
          excluded = [];
        const bucketTypes = [
          ["user", ["user", "user", "feedback", "reference"]],
          [current, ["project", "feedback", "reference", "skill"]],
        ];
        for (const [scope, types] of bucketTypes) {
          for (const [index, type] of types.entries())
            selected.push(
              await store.save({
                ...manual,
                scope,
                type,
                importance: 10 - index,
                title: `${scope === "user" ? "用户" : "项目"}所选${index}`,
                content: `所选正文${scope === "user" ? "U" : "P"}${index}`,
              }),
            );
          excluded.push(
            await store.save({
              ...manual,
              scope,
              type: "reference",
              importance: 1,
              title: "低优先级未选卡",
              content: "未选择的正文秘密",
            }),
          );
        }
        const merged = await store.save({
          ...manual,
          scope: "user",
          type: "user",
          importance: 10,
          title: "已合并卡秘密",
          content: "已合并正文秘密",
        });
        await store.resolveConflict(merged.id, "merge", selected[0].id);
        excluded.push(merged);
        excluded.push(
          await store.save({
            ...manual,
            scope: current,
            type: "antibody",
            importance: 10,
            title: "抗体单独检索秘密",
            content: "抗体正文秘密",
          }),
        );
        excluded.push(
          await store.save({
            ...manual,
            scope: projectScope(join(root, "foreign")),
            type: "project",
            title: "其他项目秘密",
            content: "其他项目正文秘密",
          }),
        );
        const old = await oldSummary(root, current);
        const denied = Object.assign(new Error("Unselected IO must not occur"), { code: "EACCES" });
        for (const card of excluded) {
          if (card.scope === current || card.scope === "user") continue;
          const path = db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path;
          fixture.faults.set("readFile:" + path, denied);
        }
        fixture.faults.set("readFile:" + old.path, denied);
        fixture.calls.length = 0;
        const summary = await store.summaryFor(root);
        headings(summary);
        for (const card of selected) {
          assert.ok(summary.includes(card.id));
          assert.ok(summary.includes(card.content));
        }
        assert.doesNotMatch(
          summary,
          /历史派生秘密|未选择的正文秘密|已合并正文秘密|抗体正文秘密|其他项目正文秘密/,
        );
        const reads = fixture.calls.filter((call) => call.startsWith("readFile:"));
        const synchronized = [
          ...selected,
          ...excluded.filter((card) => card.scope === current || card.scope === "user"),
        ];
        // Refresh reads the bucket once; only the eight selected cards are read again.
        const expected = [...synchronized, ...selected].map(
          (card) =>
            "readFile:" + db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path,
        );
        assert.equal(selected.length, 8);
        assert.equal(reads.length, synchronized.length + selected.length);
        assert.deepEqual(reads.slice().sort(), expected.sort());
        assert.deepEqual(await readFile(old.path), old.raw);
      }),
  );

  await t.test("hand edits, saves, merged status and safe weak archive update the next view", () =>
    fresh(async ({ root, store, db }) => {
      const current = projectScope(root);
      const card = await store.save({
        ...manual,
        scope: current,
        type: "project",
        title: "手编约定",
        content: "原始知识正文",
      });
      const old = await oldSummary(root, current);
      assert.match(await store.summaryFor(root), /原始知识正文/);
      const path = db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path;
      const raw = await readFile(path, "utf8");
      assert.ok(raw.includes("原始知识正文"));
      await writeFile(path, raw.replace("原始知识正文", "手编新增正文"), "utf8");
      const edited = await store.summaryFor(root);
      assert.match(edited, /手编新增正文/);
      assert.doesNotMatch(edited, /原始知识正文/);
      const saved = await store.save({
        ...manual,
        scope: current,
        type: "feedback",
        title: "刚保存经验",
        content: "即时保存正文",
      });
      assert.match(await store.summaryFor(root), /即时保存正文/);
      await store.resolveConflict(card.id, "merge", saved.id);
      const merged = await store.summaryFor(root);
      assert.doesNotMatch(merged, /手编新增正文/);
      assert.ok(!merged.includes(card.id));
      const weak = await store.save({
        scope: "user",
        type: "feedback",
        title: "弱经验",
        content: "弱经验当前正文",
      });
      assert.match(await store.summaryFor(root), /弱经验当前正文/);
      const weakPath = db().prepare("SELECT path FROM cards WHERE id = ?").get(weak.id).path;
      const weakBytes = await readFile(weakPath);
      const future = Date.now() + 70 * 86_400_000;
      const rows = db().prepare("SELECT manual, last_used FROM cards").all();
      assert.equal(rows.filter((row) => row.manual !== 1).length, 1);
      assert.ok(
        rows.every((row) => row.manual === 1 || (future - row.last_used) / 86_400_000 < 80),
      );
      assert.deepEqual(await store.ratchet(future), {
        archived: 1,
        deleted: 0,
      });
      const archived = await store.summaryFor(root);
      assert.doesNotMatch(archived, /弱经验当前正文/);
      assert.ok(!archived.includes(weak.id));
      assert.match(archived, /即时保存正文/);
      const archive = join(root, "memory", "user", "archive");
      const containers = await readdir(archive);
      assert.equal(containers.length, 1);
      const container = join(archive, containers[0]);
      const names = await readdir(container);
      assert.equal(names.length, 1);
      assert.deepEqual(await readFile(join(container, names[0])), weakBytes);
      assert.deepEqual(await readFile(old.path), old.raw);
    }),
  );

  await t.test(
    "UTF8 title and body excerpts keep four sections and source IDs within eight KiB",
    () =>
      fresh(async ({ root, store, db }) => {
        assert.equal(await store.summaryFor(root), undefined);
        const current = projectScope(root);
        const cards = [];
        const content = "中文😀星际🚀".repeat(1500);
        for (const scope of ["user", current])
          for (const [index, type] of ["user", "project", "feedback", "skill"].entries()) {
            const card = await store.save({
              ...manual,
              scope,
              type,
              title: `预算卡${index}`,
              content,
            });
            cards.push(card);
            const path = db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path;
            const raw = await readFile(path, "utf8");
            await writeFile(
              path,
              raw.replace(`title: ${card.title}\n`, `title: ${"标题😀".repeat(80)}\n`),
              "utf8",
            );
          }
        const summary = await store.summaryFor(root);
        headings(summary);
        assert.ok(Buffer.byteLength(summary, "utf8") <= 8192);
        assert.match(summary, /标题截断/);
        assert.match(summary, /要点截断/);
        assert.match(summary, /memory_read/);
        assert.doesNotMatch(summary, /\uFFFD/);
        assert.equal(Buffer.from(summary, "utf8").toString("utf8"), summary);
        for (const card of cards) assert.ok(summary.includes(card.id));
        // Full selected Markdown is read; this bounds emitted context, not disk read bytes.
      }),
  );

  await t.test("read closes during selected IO and failures settle before the original error", () =>
    fresh(async ({ root, store, db, own }) => {
      const current = projectScope(root);
      const cards = [];
      for (const index of [0, 1])
        cards.push(
          await store.save({
            ...manual,
            scope: current,
            type: "project",
            title: `并行卡${index}`,
            content: `并行正文${index}`,
          }),
        );
      const paths = cards.map(
        (card) => db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path,
      );
      const ready = gate(),
        release = gate();
      let selectedReads = 0;
      fixture.faults.set("readFile:" + paths[0], async (path, encoding) => {
        if (++selectedReads === 2) {
          ready.resolve();
          await within(release.promise);
        }
        return readFile(path, encoding);
      });
      const work = own(store.summaryFor(root));
      let setting;
      try {
        await entered(ready, work);
        setting = own(store.setEnabled(undefined, false));
        await within(setting);
        assert.equal(store.readEnabled, false);
        release.resolve();
        assert.equal(await within(work), undefined);
      } finally {
        release.resolve();
        await within(Promise.allSettled([work, ...(setting ? [setting] : [])]));
      }
      fixture.faults.clear();
      fixture.calls.length = 0;
      assert.equal(await store.summaryFor(root), undefined);
      assert.equal(fixture.calls.length, 0);
      await store.setEnabled(undefined, true);
      const denied = Object.assign(new Error("Selected summary card EACCES"), { code: "EACCES" });
      const errorReady = gate(),
        errorRelease = gate();
      let failedReads = 0,
        waitingReads = 0;
      fixture.faults.set("readFile:" + paths[0], (path, encoding) => {
        if (++failedReads === 2) throw denied;
        return readFile(path, encoding);
      });
      fixture.faults.set("readFile:" + paths[1], async (path, encoding) => {
        if (++waitingReads === 2) {
          errorReady.resolve();
          await within(errorRelease.promise);
        }
        return readFile(path, encoding);
      });
      const failing = own(store.summaryFor(root));
      let settled = false;
      void failing.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      try {
        await entered(errorReady, failing);
        await new Promise((done) => setImmediate(done));
        assert.equal(settled, false);
        errorRelease.resolve();
        await assert.rejects(within(failing), (error) => error === denied);
      } finally {
        errorRelease.resolve();
        await within(Promise.allSettled([failing]));
      }
      fixture.faults.clear();
      assert.match(await store.summaryFor(root), /并行正文0/);
      assert.match(await store.summaryFor(root), /并行正文1/);
    }),
  );

  await t.test("targeted NOOP and ADD prompt replay keeps live cards and appends real audit", () =>
    fresh(async ({ root, store, db, own }) => {
      const current = projectScope(root);
      await store.save({
        ...manual,
        scope: current,
        type: "project",
        title: "现有约定",
        content: "现有正文",
      });
      const old = await oldSummary(root, current);
      const logPath = join(store.root, "memory_changes.log");
      const prefix = Buffer.from(
        JSON.stringify({
          ts: 1,
          op: "ADD",
          id: "fixture-baseline",
          title: "原审计记录",
          scope: current,
          type: "project",
          manual: true,
          after_content: "原审计正文",
        }) + "\n",
      );
      await writeFile(logPath, prefix, { flag: "wx" });
      const requests = [];
      let maintenanceCalls = 0;
      // Real persistence and audit; dangerous maintenance has no executable path here.
      const pipelineStore = {
        root: store.root,
        get writeEnabled() {
          return store.writeEnabled;
        },
        consolidationCards: store.consolidationCards.bind(store),
        validateAutomatic: store.validateAutomatic.bind(store),
        saveAutomatic: store.saveAutomatic.bind(store),
        async ratchet() {
          maintenanceCalls++;
          return { archived: 0, deleted: 0 };
        },
      };
      const ready = gate(),
        release = gate();
      function client(response, wait = false) {
        return {
          async bind() {
            return { model: "summary-replay" };
          },
          adapterFor() {
            return {
              async complete(_bound, request) {
                requests.push(request);
                assert.deepEqual(request.tools, []);
                const system = request.messages[0].content;
                assert.match(system, /单个 JSON 对象/);
                assert.ok(system.includes('输出格式：{"ops":[...]}'));
                assert.doesNotMatch(system, /summary|摘要/);
                if (wait) {
                  ready.resolve();
                  await within(release.promise);
                }
                return { text: JSON.stringify(response) };
              },
            };
          },
        };
      }
      const candidate = {
        type: "feedback",
        title: "候选经验",
        content: "安全巩固正文",
        importance: 8,
      };
      const noop = new MemoryPipeline({
        store: pipelineStore,
        modelClient: client({ ops: [{ op: "NOOP" }], summary: "迟到旧生成秘密" }, true),
      });
      const work = own(noop.consolidate(root, [candidate]));
      let saved;
      try {
        await entered(ready, work);
        saved = await store.save({
          ...manual,
          scope: current,
          type: "feedback",
          title: "等待期间手动保存",
          content: "等待期间最新正文",
        });
        release.resolve();
        assert.deepEqual(await within(work), {
          added: 0,
          updated: 0,
          deleted: 0,
        });
      } finally {
        release.resolve();
        await within(Promise.allSettled([work]));
      }
      const afterNoop = await store.summaryFor(root);
      assert.match(afterNoop, /等待期间最新正文/);
      assert.ok(afterNoop.includes(saved.id));
      assert.doesNotMatch(afterNoop, /迟到旧生成秘密|历史派生秘密/);
      assert.deepEqual(await readFile(old.path), old.raw);
      assert.deepEqual(await readFile(logPath), prefix);
      const addedCandidate = { ...candidate, title: "回放新增经验" };
      const add = new MemoryPipeline({
        store: pipelineStore,
        modelClient: client({
          ops: [{ op: "ADD", candidate: addedCandidate }],
        }),
      });
      fixture.calls.length = 0;
      assert.deepEqual(await within(own(add.consolidate(root, [addedCandidate]))), {
        added: 1,
        updated: 0,
        deleted: 0,
      });
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.deepEqual(request.tools, []);
        const system = request.messages[0].content;
        assert.match(system, /单个 JSON 对象/);
        assert.ok(system.includes('输出格式：{"ops":[...]}'));
        assert.doesNotMatch(system, /summary|摘要/);
      }
      assert.equal(maintenanceCalls, 2);
      const bytes = await readFile(logPath);
      assert.deepEqual(bytes.subarray(0, prefix.length), prefix);
      const records = bytes
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(records.length, 2);
      assert.equal(records[1].op, "ADD");
      assert.equal(records[1].title, addedCandidate.title);
      assert.equal(records[1].after_content, addedCandidate.content);
      assert.equal(
        db().prepare("SELECT COUNT(*) AS n FROM cards WHERE id = ?").get(records[1].id).n,
        1,
      );
      assert.equal(fixture.calls.filter((call) => call === "appendFile:" + logPath).length, 1);
      const reports = (await readdir(store.root)).filter((name) => /^diff-.*\.md$/.test(name));
      assert.equal(reports.length, 1);
      const report = await readFile(join(store.root, reports[0]), "utf8");
      assert.ok(report.includes(records[1].id));
      assert.ok(report.includes(addedCandidate.title));
      assert.match(await store.summaryFor(root), /安全巩固正文/);
      assert.deepEqual(await readFile(old.path), old.raw);
      assert.equal(fixture.calls.filter((call) => call === "writeFile:" + old.path).length, 0);
    }),
  );
});
