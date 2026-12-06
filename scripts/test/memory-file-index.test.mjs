import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("File-index fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function edit(raw, fields, body) {
  const normalized = raw
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .replaceAll("\r\n", "\n");
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  assert.ok(match, "fixture source has frontmatter");
  const values = Object.fromEntries(
    match[1].split("\n").map((line) => {
      const colon = line.indexOf(":");
      return [line.slice(0, colon), line.slice(colon + 1).trim()];
    }),
  );
  for (const [name, value] of Object.entries(fields)) {
    if (value === null) delete values[name];
    else values[name] = String(value);
  }
  return `---\n${Object.entries(values)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n\n${body ?? match[2].trim()}\n`;
}

test("DDD12 S13: Markdown edits refresh the existing index without resetting memory state", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const [storeSource, cardSource, indexSource, summarySource] = await Promise.all(
    ["store", "card-file", "search-index", "summary"].map((name) =>
      readFile(new URL(`memory/${name}.ts`, core), "utf8"),
    ),
  );
  // The actual selected call graph is reviewed before registering the loader.
  const methods = [
    "save",
    "#save",
    "list",
    "#list",
    "show",
    "search",
    "#hits",
    "listActive",
    "summaryFor",
    "consolidationCards",
    "rebuild",
    "rebuildIfEmpty",
    "#refresh",
    "#prepareSearch",
    "#cardFromRow",
    "#allScopes",
    "#refreshIndexFile",
    "#mutate",
  ];
  for (const name of methods) {
    const declaration = new RegExp(`^  (?:async )?${name}(?:<[^\\n]*>)?\\(`, "m").exec(storeSource);
    const start = declaration?.index ?? -1;
    const end = storeSource.indexOf("\n  }", start);
    assert.ok(start >= 0 && end > start, `reviewed Store method ${name} exists`);
    assert.doesNotMatch(
      storeSource.slice(start, end),
      /\b(?:rm|unlink|rmdir|truncate|forget|ratchet|pruneByUsage|resolveConflict|spawn|execFile)\s*\(/,
    );
  }
  const scanStart = cardSource.indexOf("export async function scanMemoryScope(");
  const scanEnd = cardSource.indexOf("\n}", scanStart);
  assert.ok(scanStart >= 0 && scanEnd > scanStart);
  assert.doesNotMatch(
    cardSource.slice(scanStart, scanEnd) + indexSource + summarySource,
    /node:(?:child_process|net|http)|\b(?:rm|unlink|rmdir|truncate|forget|ratchet|pruneByUsage|spawn|execFile)\s*\(/,
  );
  const { fixture } = await import("./fixtures/memory-archive-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-file-index-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root),
      scope = projectScope(root),
      pending = new Set();
    let forbiddenCalls = 0;
    for (const name of ["forget", "ratchet", "pruneByUsage", "resolveConflict"]) {
      store[name] = () => {
        forbiddenCalls += 1;
        throw new Error("This fixture never invokes maintenance or deletion");
      };
    }
    function own(operation) {
      pending.add(operation);
      void operation.then(
        () => pending.delete(operation),
        () => pending.delete(operation),
      );
      return within(operation);
    }
    const db = () => [...fixture.databases].at(-1);
    const row = (id) => {
      const result = db().prepare("SELECT * FROM cards WHERE id = ?").get(id);
      return result === undefined ? undefined : { ...result };
    };
    const snapshot = () => ({
      cards: db()
        .prepare("SELECT * FROM cards ORDER BY id")
        .all()
        .map((value) => ({ ...value })),
      search: db()
        .prepare("SELECT id, title, content FROM cards_search ORDER BY id")
        .all()
        .map((value) => ({ ...value })),
    });
    async function seed(title, extra = {}) {
      const card = await own(
        store.save({
          scope,
          type: "project",
          title,
          content: `${title}原有正文`,
          importance: 5,
          originSession: "fixture-retained-session.jsonl",
          ...extra,
        }),
      );
      return { card, path: row(card.id).path };
    }
    let failure;
    const cleanupErrors = [];
    try {
      await body({ root, scope, store, own, db, row, snapshot, seed });
      assert.equal(forbiddenCalls, 0);
    } catch (error) {
      failure = error;
    } finally {
      try {
        await within(Promise.allSettled([...pending]));
      } catch (error) {
        cleanupErrors.push(error);
      }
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
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      t.diagnostic("Retained file-index fixture: " + root);
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "File-index fixture closing failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }

  await t.test(
    "warm body and knowledge fields, BOM/CRLF and new disk cards reach actual readers",
    () =>
      fresh(async ({ root, scope, store, own, row, seed }) => {
        const item = await seed("暖索引旧标题", { content: "旧版专属字串" });
        const changed = Buffer.from(
          "\uFEFF" +
            edit(
              await readFile(item.path),
              {
                title: "手编新标题",
                type: "feedback",
                importance: 9,
                retained_extra: "原始字段保留",
              },
              "新版专属字串与中文😀",
            ).replaceAll("\n", "\r\n"),
        );
        await writeFile(item.path, changed);
        const newPath = join(dirname(item.path), "new-from-disk.md");
        const added = Buffer.from(
          edit(
            changed,
            {
              id: "mem_01300001",
              title: "外部新增卡片",
              type: "reference",
              importance: 7,
            },
            "磁盘新增专属字串",
          ),
        );
        await writeFile(newPath, added, { flag: "wx" });
        await writeFile(
          join(dirname(item.path), "ordinary-notes.md"),
          "普通Markdown没有卡片身份\n",
          { flag: "wx" },
        );
        fixture.calls.length = 0;
        assert.deepEqual(await own(store.search("旧版专属字串", scope)), []);
        const shown = await own(store.show(item.card.id));
        assert.equal(shown.title, "手编新标题");
        assert.equal(shown.type, "feedback");
        assert.equal(shown.importance, 9);
        assert.equal(shown.content, "新版专属字串与中文😀");
        assert.equal(row(item.card.id).type, "feedback");
        assert.deepEqual(
          (await own(store.search("新版专属字串", scope))).map((hit) => hit.card.id),
          [item.card.id],
        );
        assert.deepEqual(
          (await own(store.search("磁盘新增专属字串", scope))).map((hit) => hit.card.id),
          ["mem_01300001"],
        );
        assert.deepEqual(
          new Set((await own(store.list(scope))).map((card) => card.id)),
          new Set([item.card.id, "mem_01300001"]),
        );
        assert.equal((await own(store.listActive(scope))).length, 2);
        assert.equal((await own(store.consolidationCards(scope))).length, 2);
        const summary = await own(store.summaryFor(root));
        assert.ok(
          summary.includes("手编新标题") &&
            summary.includes("新版专属字串") &&
            summary.includes("外部新增卡片"),
        );
        assert.deepEqual(await readFile(item.path), changed);
        assert.deepEqual(await readFile(newPath), added);
        assert.ok(
          !fixture.calls.some((call) => /^(?:writeFile|rename|appendFile):/.test(call)),
          "read-side refresh does not publish source files",
        );
      }),
  );

  await t.test(
    "refresh preserves counters and protections; absent files do not consume selection limits",
    () =>
      fresh(async ({ root, scope, store, own, db, row, seed }) => {
        const current = await seed("甲有效卡片", { importance: 2 });
        const manual = await seed("手编保护卡片");
        const merged = await seed("已合并保留卡片");
        const absent = [];
        for (let i = 0; i < 4; i += 1)
          absent.push(await seed(`甲缺失高分${i}`, { importance: 10 }));
        db()
          .prepare(
            "UPDATE cards SET strength = 6, usage_count = 17, last_used = 1700000000000, status = 'superseded', replaced_by = 'retained-successor' WHERE id = ?",
          )
          .run(current.card.id);
        db()
          .prepare("UPDATE cards SET status = 'merged', replaced_by = ? WHERE id = ?")
          .run(current.card.id, merged.card.id);
        for (const item of absent)
          db()
            .prepare("UPDATE cards SET strength = 10, last_used = ? WHERE id = ?")
            .run(Date.now() + 10000, item.card.id);
        const original = row(current.card.id);
        const currentBytes = Buffer.from(
          edit(await readFile(current.path), {
            title: "甲有效手编",
            importance: 3,
            strength: 1,
            created: null,
            modified: null,
          }),
        );
        await writeFile(current.path, currentBytes);
        await writeFile(manual.path, edit(await readFile(manual.path), { origin: "manual" }));
        await own(store.rebuildIfEmpty(scope));
        assert.equal(row(manual.card.id).manual, 1);
        const manualBytes = Buffer.from(edit(await readFile(manual.path), { origin: null }));
        await writeFile(manual.path, manualBytes);
        const retainedAbsent = await Promise.all(absent.map((item) => readFile(item.path)));
        const hiddenNames = new Set(absent.map((item) => basename(item.path)));
        const topics = dirname(current.path),
          missing = Object.assign(new Error("fixture source is absent"), { code: "ENOENT" });
        fixture.faults.set("readdir:" + topics, async (...args) =>
          (await readdir(...args)).filter((name) => !hiddenNames.has(name)),
        );
        for (const item of absent) fixture.faults.set("lstat:" + item.path, missing);
        await own(store.rebuild());
        for (const field of [
          "strength",
          "usage_count",
          "last_used",
          "status",
          "replaced_by",
          "created",
          "modified",
        ])
          assert.equal(row(current.card.id)[field], original[field], field);
        assert.equal(row(current.card.id).importance, 3);
        assert.equal((await own(store.show(manual.card.id))).manual, true);
        assert.equal(db().prepare("SELECT COUNT(*) AS n FROM cards").get().n, 7);
        for (const item of absent) {
          assert.ok(row(item.card.id), "missing source keeps its durable state row");
          assert.equal(
            db().prepare("SELECT 1 FROM cards_search WHERE id = ?").get(item.card.id),
            undefined,
          );
        }
        assert.deepEqual(
          (await own(store.search("甲", scope, 1))).map((hit) => hit.card.id),
          [current.card.id],
        );
        const summary = await own(store.summaryFor(root));
        assert.ok(summary.includes(current.card.id));
        for (const item of absent) assert.ok(!summary.includes(item.card.id));
        const candidates = await own(store.consolidationCards(scope));
        assert.ok(candidates.some((card) => card.id === current.card.id));
        for (const item of absent) assert.ok(!candidates.some((card) => card.id === item.card.id));
        assert.ok(!(await own(store.listActive(scope))).some((card) => card.id === merged.card.id));
        assert.equal((await own(store.show(merged.card.id))).status, "merged");

        // A precise IO view models rename; neither the old file nor any path is removed.
        const renamed = join(topics, "safe-rename-view.md");
        fixture.faults.set("readdir:" + topics, async (...args) =>
          (await readdir(...args))
            .filter((name) => !hiddenNames.has(name))
            .map((name) => (name === basename(current.path) ? basename(renamed) : name)),
        );
        fixture.faults.set("lstat:" + current.path, missing);
        fixture.faults.set("lstat:" + renamed, () => lstat(current.path));
        fixture.faults.set("readFile:" + renamed, (_path, ...args) =>
          readFile(current.path, ...args),
        );
        await own(store.rebuildIfEmpty(scope));
        assert.equal(row(current.card.id).path, renamed);
        assert.equal((await own(store.show(current.card.id))).title, "甲有效手编");
        assert.deepEqual(await readFile(current.path), currentBytes);
        assert.deepEqual(await readFile(manual.path), manualBytes);
        for (let i = 0; i < absent.length; i += 1)
          assert.deepEqual(await readFile(absent[i].path), retainedAbsent[i]);
        fixture.faults.clear();
        await own(store.rebuild());
        assert.equal(row(current.card.id).path, current.path);
        for (const item of absent)
          assert.ok(db().prepare("SELECT 1 FROM cards_search WHERE id = ?").get(item.card.id));
      }),
  );

  await t.test(
    "second-source IO, identity and SQL failures publish no partial bucket and preserve bytes",
    () =>
      fresh(async ({ scope, store, own, db, row, snapshot, seed }) => {
        const first = await seed("首卡旧标题"),
          second = await seed("次卡旧标题");
        const topics = dirname(first.path);
        fixture.faults.set("readdir:" + topics, () => [
          basename(first.path),
          basename(second.path),
        ]);
        const firstChanged = Buffer.from(
          edit(await readFile(first.path), { title: "首卡新标题" }, "首卡更新知识"),
        );
        const secondOriginal = await readFile(second.path);
        await writeFile(first.path, firstChanged);
        const beforeIo = snapshot(),
          failure = Object.assign(new Error("fixture second-source permission failure"), {
            code: "EACCES",
          });
        fixture.faults.set("readFile:" + second.path, failure);
        await assert.rejects(own(store.list(scope)), (error) => error === failure);
        assert.deepEqual(snapshot(), beforeIo);
        assert.deepEqual(await readFile(first.path), firstChanged);
        assert.deepEqual(await readFile(second.path), secondOriginal);
        fixture.faults.delete("readFile:" + second.path);
        await own(store.rebuildIfEmpty(scope));
        assert.equal(row(first.card.id).title, "首卡新标题");
        const beforeIdentity = snapshot();
        const duplicate = Buffer.from(edit(secondOriginal, { id: first.card.id }));
        await writeFile(second.path, duplicate);
        await assert.rejects(own(store.rebuildIfEmpty(scope)));
        assert.deepEqual(snapshot(), beforeIdentity);
        assert.deepEqual(await readFile(second.path), duplicate);
        const changedId = Buffer.from(edit(secondOriginal, { id: "mem_01309999" }));
        await writeFile(second.path, changedId);
        await assert.rejects(own(store.rebuildIfEmpty(scope)));
        assert.deepEqual(snapshot(), beforeIdentity);
        assert.deepEqual(await readFile(second.path), changedId);

        const sqlFirst = Buffer.from(edit(firstChanged, { title: "事务首卡新标题" }));
        const sqlSecond = Buffer.from(edit(secondOriginal, { title: "fixture-sql-fault" }));
        await writeFile(first.path, sqlFirst);
        await writeFile(second.path, sqlSecond);
        db().exec(
          "CREATE TEMP TRIGGER fixture_reconcile_failure BEFORE UPDATE ON cards WHEN NEW.title = 'fixture-sql-fault' BEGIN SELECT RAISE(ABORT, 'fixture index publication rejected'); END",
        );
        const beforeSql = snapshot();
        await assert.rejects(
          own(store.rebuildIfEmpty(scope)),
          /fixture index publication rejected/,
        );
        assert.deepEqual(snapshot(), beforeSql);
        assert.deepEqual(await readFile(first.path), sqlFirst);
        assert.deepEqual(await readFile(second.path), sqlSecond);
        const recovered = Buffer.from(edit(secondOriginal, { title: "事务次卡恢复" }));
        await writeFile(second.path, recovered);
        await own(store.rebuildIfEmpty(scope));
        assert.equal(row(first.card.id).title, "事务首卡新标题");
        assert.equal(row(second.card.id).title, "事务次卡恢复");
        assert.equal(
          db().prepare("SELECT title FROM cards_search WHERE id = ?").get(first.card.id).title,
          "事务首卡新标题",
        );
        assert.deepEqual(await readFile(first.path), sqlFirst);
        assert.deepEqual(await readFile(second.path), recovered);
      }),
  );
});
