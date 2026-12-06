import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const DAY = 86_400_000;
const source = new URL("../../packages/core/src/memory/store.ts", import.meta.url);
const input = { scope: "user", type: "feedback", title: "共享标题", content: "归档独有指纹词 old" };
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitForEntry(entered, operation) {
  let timer;
  try {
    await Promise.race([
      entered.promise,
      operation.then(() => {
        throw new Error("Operation completed without entering its gate");
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Gate entry timed out")), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("DDD12 archive: safety gate precedes all product imports and fixtures", async (t) => {
  const rawSource = await readFile(source, "utf8");
  const start = rawSource.indexOf("async #archiveWeak(");
  assert.ok(start >= 0, "Old deletion branch must be retired before this test can run");
  const archiveCode =
    rawSource.slice(start, rawSource.indexOf("/** SSOT 重建", start)) +
    (await readFile(
      new URL("../../packages/core/src/memory/card-file.ts", import.meta.url),
      "utf8",
    ));
  assert.doesNotMatch(archiveCode, /\b(?:rm|unlink|rmdir|truncate|copyFile|forget)\s*\(/);
  assert.match(rawSource, /this\.#mutate\(\(\) => this\.#archiveWeak/);
  const { fixture } = await import("./fixtures/memory-archive-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(source);
  const { MemoryPipeline } = await import(
    new URL("../../packages/core/src/memory/pipeline.ts", import.meta.url)
  );

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-archive-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const store = new MemoryStore(root);
    try {
      await body({ root, store, future: Date.now() + 60 * DAY });
    } finally {
      fixture.faults.clear();
      const errors = [];
      try {
        store.close();
      } catch (error) {
        errors.push(error);
      }
      for (const db of fixture.databases) {
        try {
          if (db.isOpen) db.close();
        } catch (error) {
          errors.push(error);
        }
      }
      fixture.databases.clear();
      if (errors.length) throw new AggregateError(errors, "Memory fixture release failed");
    }
    t.diagnostic(`Retained fixture: ${root}`);
  }
  function cardPath(root, card) {
    return join(
      root,
      "memory",
      card.scope === "user" ? "user" : `projects/${card.scope}`,
      "topics",
      `${card.topic}-${card.id.slice(4)}.md`,
    );
  }
  async function archived(root) {
    const dir = join(root, "memory", "user", "archive");
    const containers = (await readdir(dir)).filter((name) => name.startsWith("card-"));
    const results = [];
    for (const name of containers)
      for (const file of await readdir(join(dir, name))) results.push(join(dir, name, file));
    return results;
  }

  await t.test(
    "keeps bytes and prior archive/summary; retires FTS and rebuild visibility",
    async () => {
      await fresh(async ({ root, store, future }) => {
        const workspace = join(root, "project");
        const card = await store.save(input);
        const path = cardPath(root, card);
        const before = await readFile(path);
        const manual = await store.save({
          ...input,
          title: "手写偏好",
          content: "保留手写",
          manual: true,
        });
        const other = await store.save({
          ...input,
          scope: projectScope(workspace),
          content: "活跃独有指纹词 current",
          manual: true,
        });
        const edited = await store.save({ ...input, title: "用户手编", content: "保护手编资产" });
        const editedPath = cardPath(root, edited);
        await writeFile(
          editedPath,
          (await readFile(editedPath, "utf8")).replace(/^---\r?\n/, "$&origin: manual\n"),
        );
        const editedBefore = await readFile(editedPath);
        const archive = join(root, "memory", "user", "archive");
        await mkdir(archive, { recursive: true });
        const old = join(archive, "existing.md");
        await writeFile(old, "existing archive", { flag: "wx" });
        const summary = join(root, "memory", "projects", other.scope, "summary.md");
        await writeFile(summary, "归档独有指纹词 stale");
        assert.deepEqual(await store.ratchet(future), { archived: 1, deleted: 0 });
        const files = await archived(root);
        assert.equal(files.length, 1);
        assert.deepEqual(await readFile(files[0]), before);
        assert.equal(await readFile(old, "utf8"), "existing archive");
        assert.deepEqual(await readFile(editedPath), editedBefore);
        assert.equal((await store.search("归档独有指纹词")).length, 0);
        assert.equal((await store.search("活跃独有指纹词"))[0].card.id, other.id);
        assert.equal(await readFile(summary, "utf8"), "归档独有指纹词 stale");
        assert.doesNotMatch(await store.summaryFor(workspace), /归档独有指纹词/);
        assert.doesNotMatch(
          await readFile(join(root, "memory", "user", "MEMORY.md"), "utf8"),
          new RegExp(card.id),
        );
        await store.rebuild();
        assert.equal(await store.show(card.id), undefined);
        assert.equal((await store.show(manual.id)).manual, true);
        const rebuilt = new MemoryStore(root); // New real memory SQLite cache; files remain unchanged.
        try {
          assert.equal(await rebuilt.show(card.id), undefined);
        } finally {
          rebuilt.close();
        }
        assert.deepEqual(await readFile(files[0]), before);
      });
    },
  );

  await t.test(
    "failure before moving preserves source and rejects without fake archive success",
    async () => {
      await fresh(async ({ root, store, future }) => {
        const card = await store.save(input);
        const path = cardPath(root, card);
        const before = await readFile(path);
        const summary = join(root, "memory", "user", "summary.md");
        await writeFile(summary, "stale derived summary");
        await mkdir(join(root, "memory", "user", "archive"), { recursive: true });
        const failure = Object.assign(new Error("source verification failed"), { code: "EACCES" });
        fixture.faults.set(`lstat:${path}`, failure);
        await assert.rejects(store.ratchet(future), (error) => error === failure);
        assert.deepEqual(await readFile(path), before);
        assert.equal((await archived(root)).length, 0);
        assert.equal((await store.show(card.id)).id, card.id);
      });
    },
  );

  await t.test("failure after moving retains unique bytes and reports index cause", async () => {
    await fresh(async ({ root, store, future }) => {
      const card = await store.save(input);
      const before = await readFile(cardPath(root, card));
      const failure = new Error("injected index failure");
      fixture.faults.set("sql:DELETE FROM cards WHERE id = ?", failure);
      await assert.rejects(
        store.ratchet(future),
        (error) => error.cause === failure && /preserved/.test(error.message),
      );
      const files = await archived(root);
      assert.equal(files.length, 1);
      assert.deepEqual(await readFile(files[0]), before);
      fixture.faults.clear();
      await store.rebuild();
      assert.equal(await store.show(card.id), undefined);
      assert.deepEqual(await readFile(files[0]), before);
    });
  });

  await t.test("manual save and archive use actual Store mutation queue", async () => {
    await fresh(async ({ root, store, future }) => {
      const card = await store.save(input);
      const path = cardPath(root, card);
      const entered = deferred(),
        gate = deferred();
      fixture.faults.set(`writeFile:${path}`, async (...args) => {
        entered.resolve();
        await gate.promise;
        return writeFile(...args);
      });
      const saving = store.save({ ...input, manual: true });
      void saving.catch(() => undefined);
      const accepted = [saving];
      try {
        await waitForEntry(entered, saving);
        const moving = store.ratchet(future);
        accepted.push(moving);
        void moving.catch(() => undefined);
        gate.resolve();
        const [saved, result] = await Promise.all([saving, moving]);
        assert.equal(saved.manual, true);
        assert.deepEqual(result, { archived: 0, deleted: 0 });
        assert.equal((await store.show(card.id)).manual, true);
        assert.match(await readFile(path, "utf8"), /origin: manual/);
        assert.equal(fixture.calls.filter((call) => call.startsWith("rename:")).length, 0);
      } finally {
        gate.resolve();
        await Promise.allSettled(accepted);
      }
    });
  });

  await t.test("actual Pipeline serializes global archive across scopes", async () => {
    await fresh(async ({ root }) => {
      const entered = deferred(),
        gate = deferred(),
        calls = [];
      let invoked = 0;
      const first = join(root, "first"),
        second = join(root, "second");
      const store = {
        root: join(root, "memory"),
        writeEnabled: true,
        async ratchet() {
          invoked += 1;
          calls.push(`archive-started:${invoked}`);
          if (invoked === 1) {
            entered.resolve();
            await gate.promise;
          }
          calls.push("archive-finished");
          return { archived: 0, deleted: 0 };
        },
      };
      const pipeline = new MemoryPipeline({ store, modelClient: {} });
      const a = pipeline.consolidate(first, []);
      void a.catch(() => undefined);
      const accepted = [a];
      try {
        await waitForEntry(entered, a);
        const b = pipeline.consolidate(second, []);
        accepted.push(b);
        void b.catch(() => undefined);
        await Promise.resolve();
        assert.deepEqual(calls, ["archive-started:1"]);
        gate.resolve();
        await Promise.all([a, b]);
        assert.deepEqual(calls, [
          "archive-started:1",
          "archive-finished",
          "archive-started:2",
          "archive-finished",
        ]);
      } finally {
        gate.resolve();
        await Promise.allSettled(accepted);
      }
    });
  });
});
