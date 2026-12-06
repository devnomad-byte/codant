import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

test("DDD12 search: reviewed source and retained safe fixtures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const indexSource = await readFile(new URL("memory/search-index.ts", core), "utf8");
  assert.doesNotMatch(
    indexSource,
    /node:fs|child_process|\b(?:rm|unlink|rmdir|truncate|copyFile)\s*\(/,
  );
  assert.match(indexSource, /id UNINDEXED/);
  const storeSource = await readFile(new URL("memory/store.ts", core), "utf8");
  const archiveStart = storeSource.indexOf("async #archiveWeak(");
  assert.ok(archiveStart > 0);
  assert.doesNotMatch(
    storeSource.slice(archiveStart, storeSource.indexOf("/** SSOT 重建", archiveStart)),
    /\b(?:rm|unlink|rmdir|truncate|copyFile|forget)\s*\(/,
  );
  assert.match(storeSource, /if \(idleDays > 90\)/);
  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { MemorySearchIndex } = await import(new URL("memory/search-index.ts", core));
  const { executeMemoryToolV2 } = await import(new URL("ant/memory-tools.ts", core));
  const { executeMemoryTool } = await import(new URL("ant/tools.ts", core));
  const { ScoutAnt } = await import(new URL("ant/scout.ts", core));
  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-search-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root);
    try {
      await body({ root, store, db: () => [...fixture.databases].at(-1) });
    } finally {
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      fixture.faults.clear();
      store.close();
      for (const db of fixture.databases) if (db.isOpen) db.close();
      fixture.databases.clear();
    }
    t.diagnostic("Retained search fixture: " + root);
  }
  const input = { type: "project", title: "同名约定", manual: true };

  await t.test("stable IDs keep same-title bodies and scope precedes limits", () =>
    fresh(async ({ root, store, db }) => {
      const current = projectScope(join(root, "current"));
      const foreign = projectScope(join(root, "foreign"));
      const target = await store.save({
        ...input,
        scope: current,
        content: "命中共同词 当前独有正文",
      });
      const user = await store.save({
        ...input,
        scope: "user",
        content: "命中共同词 用户独有正文",
      });
      for (let n = 0; n < 20; n++)
        await store.save({ ...input, scope: foreign, content: `命中共同词 其他项目独有正文 ${n}` });
      assert.equal((await store.search("当前独有正文", current, 1))[0].card.id, target.id);
      assert.equal((await store.search("用户独有正文", "user", 1))[0].card.id, user.id);
      assert.deepEqual(await store.search("其他项目独有正文", current, 5), []);
      assert.equal((await store.search("命中共同词", current, 1))[0].card.id, target.id);
      assert.equal((await store.search("同", current, 1))[0].card.id, target.id);
      const before = db().prepare("SELECT usage_count FROM cards WHERE id = ?").get(target.id);
      assert.deepEqual(await store.search("   ", current), []);
      assert.deepEqual(
        db().prepare("SELECT usage_count FROM cards WHERE id = ?").get(target.id),
        before,
      );
      await store.save({ ...input, scope: current, title: "字面%约定", content: "百分号" });
      await store.save({ ...input, scope: current, title: "字面_约定", content: "下划线" });
      assert.deepEqual(
        (await store.search("%", current)).map((hit) => hit.card.title),
        ["字面%约定"],
      );
      assert.deepEqual(
        (await store.search("_", current)).map((hit) => hit.card.title),
        ["字面_约定"],
      );
      await store.resolveConflict(target.id, "merge", user.id);
      assert.deepEqual(await store.search("同", current), []);
      assert.deepEqual(await store.search("当前独有正文", current), []);
      assert.ok(!(await store.listActive(current)).some((card) => card.id === target.id));
    }),
  );

  await t.test("actual FTS cache accepts a legacy nullable status as active", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE cards(id TEXT PRIMARY KEY, scope TEXT, title TEXT, status TEXT, last_used INTEGER)",
      );
      db.prepare("INSERT INTO cards VALUES (?, ?, ?, NULL, ?)").run(
        "legacy-id",
        "user",
        "旧知识",
        Date.now(),
      );
      const index = new MemorySearchIndex(db);
      index.replace("legacy-id", "旧知识", "旧知识内容");
      assert.deepEqual(index.find("旧", "user", 5), ["legacy-id"]);
      assert.deepEqual(index.find("旧知识内容", "user", 5), ["legacy-id"]);
    } finally {
      db.close();
    }
  });

  await t.test("old title cache backfill stays scoped, retains source and retries IO errors", () =>
    fresh(async ({ root, store, db }) => {
      const current = projectScope(join(root, "current"));
      const foreign = projectScope(join(root, "foreign"));
      const card = await store.save({ ...input, scope: current, content: "旧缓存恢复词" });
      const other = await store.save({ ...input, scope: foreign, content: "其他项目恢复词" });
      const cardPath = db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path;
      const otherPath = db().prepare("SELECT path FROM cards WHERE id = ?").get(other.id).path;
      const raw = await readFile(cardPath);
      db().exec("DELETE FROM cards_search"); // Derived cache in actual :memory: SQLite only.
      db()
        .prepare("INSERT INTO cards_fts(title, content) VALUES (?, ?)")
        .run("同名约定", "旧索引内容保留");
      const oldCache = db().prepare("SELECT * FROM cards_fts").all();
      const denied = Object.assign(new Error("fixture card EACCES"), { code: "EACCES" });
      fixture.faults.set("readFile:" + otherPath, denied);
      assert.equal((await store.search("旧缓存恢复词", current))[0].card.id, card.id);
      assert.equal(
        db().prepare("SELECT COUNT(*) AS n FROM cards_search WHERE id = ?").get(other.id).n,
        0,
      );
      db().prepare("DELETE FROM cards_search WHERE id = ?").run(card.id);
      fixture.faults.set("readFile:" + cardPath, denied);
      await assert.rejects(store.search("旧缓存恢复词", current), (error) => error === denied);
      await assert.rejects(store.list(current), (error) => error === denied);
      fixture.faults.delete("readFile:" + cardPath);
      assert.equal((await store.search("旧缓存恢复词", current))[0].card.id, card.id);
      assert.deepEqual(await readFile(cardPath), raw);
      assert.deepEqual(db().prepare("SELECT * FROM cards_fts").all(), oldCache);
    }),
  );

  await t.test("cold cards cache scans only requested scope and preserves existing metadata", () =>
    fresh(async ({ root, store, db }) => {
      const current = projectScope(join(root, "current"));
      const foreign = projectScope(join(root, "foreign"));
      const card = await store.save({ ...input, scope: current, content: "冷缓存当前词" });
      const second = await store.save({
        ...input,
        scope: current,
        title: "第二卡",
        content: "冷缓存第二词",
      });
      const other = await store.save({ ...input, scope: foreign, content: "冷缓存其他词" });
      const secondPath = db().prepare("SELECT path FROM cards WHERE id = ?").get(second.id).path;
      const otherPath = db().prepare("SELECT path FROM cards WHERE id = ?").get(other.id).path;
      db().exec("DELETE FROM cards_search; DELETE FROM cards"); // Rebuildable in-memory cache only.
      const denied = Object.assign(new Error("cold scope EACCES"), { code: "EACCES" });
      fixture.faults.set("readFile:" + secondPath, denied);
      fixture.faults.set("readFile:" + otherPath, denied);
      await assert.rejects(store.search("冷缓存当前词", current), (error) => error === denied);
      assert.equal(
        db().prepare("SELECT COUNT(*) AS n FROM cards WHERE scope = ?").get(current).n,
        0,
      );
      fixture.faults.delete("readFile:" + secondPath);
      fixture.calls.length = 0;
      assert.equal((await store.search("冷缓存当前词", current))[0].card.id, card.id);
      assert.equal((await store.search("冷缓存第二词", current))[0].card.id, second.id);
      assert.ok(!fixture.calls.includes("readFile:" + otherPath));
      assert.equal(
        db().prepare("SELECT COUNT(*) AS n FROM cards WHERE scope = ?").get(foreign).n,
        0,
      );
      await store.resolveConflict(card.id, "merge", other.id);
      const existing = db()
        .prepare("SELECT status, usage_count FROM cards WHERE id = ?")
        .get(card.id);
      await assert.rejects(store.list(), (error) => error === denied);
      fixture.faults.delete("readFile:" + otherPath);
      assert.equal((await store.list()).length, 3);
      assert.deepEqual(
        db().prepare("SELECT status, usage_count FROM cards WHERE id = ?").get(card.id),
        existing,
      );
    }),
  );

  await t.test("affected weak archive removes only its stable index and retains bytes", () =>
    fresh(async ({ root, store, db }) => {
      const card = await store.save({
        scope: "user",
        type: "feedback",
        title: "同名经验",
        content: "弱卡独有词",
      });
      const other = await store.save({
        ...input,
        scope: "other-project",
        title: "同名经验",
        content: "活跃独有词",
      });
      const path = db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path;
      const raw = await readFile(path);
      const rows = db().prepare("SELECT manual, last_used FROM cards").all();
      const future = Date.now() + 70 * 86_400_000;
      assert.ok(
        rows.every((row) => row.manual === 1 || (future - row.last_used) / 86_400_000 < 80),
      );
      assert.deepEqual(await store.ratchet(future), { archived: 1, deleted: 0 });
      assert.equal(
        db().prepare("SELECT COUNT(*) AS n FROM cards_search WHERE id = ?").get(card.id).n,
        0,
      );
      assert.equal((await store.search("活跃独有词", "other-project"))[0].card.id, other.id);
      assert.deepEqual(await store.search("弱卡独有词", "user"), []);
      const archive = join(root, "memory", "user", "archive");
      const containers = await readdir(archive);
      assert.equal(containers.length, 1);
      const destination = join(archive, containers[0]);
      const names = await readdir(destination);
      assert.equal(names.length, 1);
      assert.deepEqual(await readFile(join(destination, names[0])), raw);
    }),
  );

  await t.test("actual V1/V2 read current plus user, exclude merged and preserve read gates", () =>
    fresh(async ({ root, store }) => {
      const current = projectScope(root);
      const user = await store.save({
        ...input,
        scope: "user",
        title: "用户偏好",
        content: "工具共同词 用户正文",
      });
      await store.save({
        ...input,
        scope: current,
        title: "项目约定",
        content: "工具共同词 当前正文",
      });
      await store.save({
        ...input,
        scope: projectScope(join(root, "foreign")),
        title: "其他项目秘密",
        content: "工具共同词 禁止串入",
      });
      const merged = await store.save({
        ...input,
        scope: "user",
        title: "已合并秘密",
        content: "工具共同词 过时正文",
      });
      await store.resolveConflict(merged.id, "merge", user.id);
      const scopes = [];
      const provider = {
        get readEnabled() {
          return store.readEnabled;
        },
        search(query, scope, limit) {
          scopes.push(scope);
          return store.search(query, scope, limit);
        },
        listActive(scope) {
          scopes.push(scope);
          return store.listActive(scope);
        },
      };
      for (const execute of [executeMemoryTool, executeMemoryToolV2]) {
        const result = await execute("memory_search", '{"query":"工具共同词"}', provider, root);
        assert.match(result, /用户偏好/);
        assert.match(result, /项目约定/);
        assert.doesNotMatch(result, /其他项目秘密|禁止串入|已合并秘密|过时正文/);
        assert.match(
          await execute("memory_read", '{"title":"用户偏好"}', provider, root),
          /用户正文/,
        );
        const unscoped = await execute("memory_search", '{"query":"工具共同词"}', provider);
        assert.match(unscoped, /用户偏好/);
        assert.doesNotMatch(unscoped, /项目约定/);
      }
      assert.match(await executeMemoryToolV2("memory_list", "{}", provider, root), /用户偏好/);
      assert.ok(scopes.every((scope) => scope === current || scope === "user"));
      await store.setEnabled(undefined, false);
      const count = scopes.length;
      assert.match(
        await executeMemoryToolV2("memory_search", '{"query":"工具共同词"}', provider, root),
        /读取已关闭/,
      );
      assert.equal(scopes.length, count);
      let enabled = true;
      const waiting = [];
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      const delayed = {
        get readEnabled() {
          return enabled;
        },
        search(_query, scope) {
          scopes.push(scope);
          waiting.push(scope);
          return released.then(() => [
            { card: { type: "user", title: "迟到秘密", content: "迟到正文" }, score: 1 },
          ]);
        },
      };
      const work = executeMemoryToolV2("memory_search", '{"query":"工具共同词"}', delayed, root);
      try {
        assert.equal(waiting.length, 2);
        enabled = false;
        release();
        assert.doesNotMatch(await work, /迟到秘密|迟到正文/);
      } finally {
        release();
        await Promise.allSettled([work]);
      }
    }),
  );

  await t.test("actual Scout antibody request uses current project and user only", () =>
    fresh(async ({ root, store }) => {
      const current = projectScope(root);
      for (const [scope, title] of [
        [current, "当前教训"],
        ["user", "用户教训"],
        [projectScope(join(root, "foreign")), "其他项目教训"],
      ])
        await store.save({ scope, type: "antibody", title, content: "抗体共同词", manual: true });
      const scopes = [],
        requests = [];
      const memory = {
        get readEnabled() {
          return store.readEnabled;
        },
        summaryFor() {
          return Promise.resolve(undefined);
        }, // Summary policy is outside S3.
        search(query, scope, limit) {
          scopes.push(scope);
          return store.search(query, scope, limit);
        },
      };
      const bus = {
        taskGet: () => ({ task: { title: "抗体共同词", acceptance: "完成" } }),
        claim: () => ({ generation: 1 }),
        renew() {},
        setAcceptance() {},
        release() {},
      };
      const modelClient = {
        async bind() {
          return { model: "fixture", contextWindow: 100000, maxOutputTokens: 1024 };
        },
        async readProjectDocConfig() {
          return {};
        },
        adapterFor() {
          return {
            async complete(_bound, request) {
              requests.push(request);
              return {
                text: "完成",
                toolCalls: [],
                usage: {},
                finishReason: "stop",
                model: "fixture",
              };
            },
          };
        },
      };
      const ant = new ScoutAnt({ bus, modelClient, workspaceRoot: root, memory });
      await ant.runTask("fixture-task");
      assert.equal(requests.length, 1);
      assert.match(JSON.stringify(requests), /当前教训/);
      assert.match(JSON.stringify(requests), /用户教训/);
      assert.doesNotMatch(JSON.stringify(requests), /其他项目教训/);
      assert.deepEqual(scopes.sort(), [current, "user"].sort());
    }),
  );
});
