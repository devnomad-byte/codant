import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

const DAY = 86_400_000;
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
        timer = setTimeout(() => reject(new Error("Retention fixture gate timed out")), 5000);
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
        throw new Error("Retention IO gate was not reached");
      }),
    ]),
  );
}

test("DDD12 S10: idle memory is archived with bytes retained", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const [storeSource, cardSource, scoringSource, pipelineSource] = await Promise.all(
    ["store", "card-file", "scoring", "pipeline"].map((name) =>
      readFile(new URL(`memory/${name}.ts`, core), "utf8"),
    ),
  );
  // This gate must finish before loader registration or any real memory import.
  const start = storeSource.indexOf("  async ratchet("),
    archiveStart = storeSource.indexOf("  async #archiveWeak(", start),
    end = storeSource.indexOf("/** SSOT 重建", archiveStart);
  assert.ok(start > 0 && archiveStart > start && end > archiveStart);
  const automaticArchive = storeSource.slice(start, end);
  assert.doesNotMatch(
    automaticArchive + cardSource,
    /node:(?:child_process|net)|\b(?:rm|unlink|rmdir|truncate|copyFile|forget|pruneByUsage|spawn|execFile)\s*\(/,
  );
  assert.match(automaticArchive, /return\s*\{\s*archived,\s*deleted:\s*0\s*\}/);
  assert.match(automaticArchive, /#shouldArchive\(latest, now, usage\)/);
  assert.match(automaticArchive, /latest\.scope === row\.scope/);
  assert.match(automaticArchive, /latest\.path === row\.path/);
  assert.match(scoringSource, /input\.idleDays > 90/);
  assert.doesNotMatch(scoringSource, /return\s*["']delete["']/);
  const helperStart = cardSource.indexOf("export async function archiveMemorySource("),
    helperEnd = cardSource.indexOf("export interface MemorySource", helperStart),
    helper = cardSource.slice(helperStart, helperEnd);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  assert.match(helper, /if\s*\(!eligible\(\)\)\s*return undefined/);
  assert.ok(
    helper.indexOf("if (!eligible())") > helper.indexOf("const latest = await lstat(source)"),
  );
  assert.ok(
    helper.indexOf("if (!eligible())") < helper.indexOf("await rename(source, destination)"),
  );
  assert.match(pipelineSource, /let ops: ConsolidateOp\[\] = \[\]/);
  assert.match(pipelineSource, /if \(candidates\.length > 0\)/);

  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
  const { ratchet } = await import(new URL("memory/scoring.ts", core));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-retention-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root),
      scope = projectScope(root),
      pending = new Set(),
      releases = [];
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
    const db = () => [...fixture.databases].at(-1);
    const row = (id) => {
      const value = db().prepare("SELECT * FROM cards WHERE id = ?").get(id);
      return value === undefined ? undefined : { ...value };
    };
    async function seed(title, options = {}) {
      const card = await own(
        store.save({
          scope,
          type: "project",
          title,
          content: `${title}的长期知识正文😀`,
          importance: 8,
          originSession: "retained-original-session.jsonl",
          ...options,
        }),
      );
      return { card, path: row(card.id).path };
    }
    function age(item, now, days, strength = 3) {
      db()
        .prepare("UPDATE cards SET last_used = ?, strength = ? WHERE id = ?")
        .run(now - days * DAY, strength, item.card.id);
    }
    let failure;
    const cleanupErrors = [];
    try {
      await body({
        root,
        scope,
        store,
        own,
        db,
        row,
        seed,
        age,
        controlledGate,
      });
    } catch (error) {
      failure = error;
    } finally {
      for (const release of releases) release();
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
      t.diagnostic("Retained retention fixture: " + root);
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "Retention fixture cleanup failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }
  async function archiveFiles(directory) {
    const files = [];
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isFile()) files.push(path);
      else if (item.isDirectory()) {
        for (const name of await readdir(path)) files.push(join(path, name));
      }
    }
    return files;
  }

  await t.test(
    "shared policy preserves old inputs and archives idle/weak bytes without touching manual sources",
    () =>
      fresh(async ({ root, scope, store, own, db, row, seed, age }) => {
        const policy = {
          effectiveStrength: 2,
          idleDays: 90,
          manual: false,
          consecutiveMisses: 0,
        };
        assert.equal(ratchet(policy), "keep");
        assert.equal(ratchet({ ...policy, idleDays: 90 + 1 / DAY }), "archive");
        assert.equal(ratchet({ ...policy, idleDays: 400, consecutiveMisses: 0 }), "archive");
        assert.equal(ratchet({ ...policy, idleDays: 400, consecutiveMisses: 99 }), "archive");
        assert.equal(ratchet({ ...policy, idleDays: 400, manual: true }), "keep");
        assert.equal(ratchet({ ...policy, idleDays: 0, effectiveStrength: 0.3 }), "archive");
        const old90 = await seed("归档证据九十天"),
          old400 = await seed("归档证据四百天"),
          weak = await seed("归档证据弱卡"),
          sqlManual = await seed("用户手编长期规则", { manual: true }),
          sourceManual = await seed("正文手编长期规则"),
          recent = await seed("最近使用规则");
        for (const item of [old90, old400, weak]) {
          const raw = await readFile(item.path, "utf8");
          await writeFile(
            item.path,
            raw.replace(/^---\n/, "---\nretained_extra: 原字段保留\n"),
            "utf8",
          );
        }
        const sourceRaw = await readFile(sourceManual.path, "utf8");
        await writeFile(
          sourceManual.path,
          sourceRaw.replace(/^---\n/, "---\norigin: manual\n"),
          "utf8",
        );
        const now = Date.now();
        age(old90, now, 90, 10);
        age(old400, now, 400, 10);
        age(weak, now, 0, 0.3);
        age(sqlManual, now, 400, 0.1);
        age(sourceManual, now, 400);
        age(recent, now, 0);
        const snapshots = await Promise.all(
          [old90, old400, weak, sqlManual, sourceManual, recent].map(async (item) => ({
            ...item,
            raw: await readFile(item.path),
            row: { ...row(item.card.id) },
          })),
        );
        const archive = join(dirname(dirname(old90.path)), "archive");
        await mkdir(archive, { recursive: true });
        const historicalPath = join(archive, basename(old90.path)),
          historical = Buffer.from("既有归档同名原文\r\n", "utf8");
        await writeFile(historicalPath, historical, { flag: "wx" });
        const before = await own(store.summaryFor(root));
        assert.ok(before.includes(old90.card.id) && before.includes(old400.card.id));
        assert.deepEqual(await own(store.ratchet(now)), {
          archived: 3,
          deleted: 0,
        });
        const archivedPaths = await archiveFiles(archive);
        assert.equal(archivedPaths.length, 4);
        assert.deepEqual(await readFile(historicalPath), historical);
        for (const item of snapshots.slice(0, 3)) {
          assert.equal(row(item.card.id), undefined);
          assert.equal(
            db().prepare("SELECT 1 FROM cards_search WHERE id = ?").get(item.card.id),
            undefined,
          );
          await assert.rejects(readFile(item.path), (error) => error.code === "ENOENT");
          const matches = archivedPaths.filter(
            (path) => path !== historicalPath && basename(path) === basename(item.path),
          );
          assert.equal(matches.length, 1);
          assert.deepEqual(await readFile(matches[0]), item.raw);
        }
        for (const item of snapshots.slice(3)) {
          assert.deepEqual(row(item.card.id), item.row);
          assert.deepEqual(await readFile(item.path), item.raw);
        }
        assert.deepEqual(await own(store.search("归档证据", scope, 20)), []);
        const after = await own(store.summaryFor(root));
        for (const item of snapshots.slice(0, 3)) assert.ok(!after.includes(item.card.id));
        assert.ok(
          after.includes(sqlManual.card.id) &&
            after.includes(sourceManual.card.id) &&
            after.includes(recent.card.id),
        );
        fixture.calls.length = 0;
        const pipeline = new MemoryPipeline({ store, modelClient: {} });
        assert.deepEqual(await own(pipeline.consolidate(root, [])), {
          added: 0,
          updated: 0,
          deleted: 0,
        });
        assert.ok(
          fixture.calls.includes("readFile:" + sourceManual.path),
          "actual empty-candidate maintenance reaches the source manual guard",
        );
        assert.deepEqual(await readFile(sourceManual.path), snapshots[4].raw);
        assert.deepEqual(await readFile(historicalPath), historical);
      }),
  );

  await t.test(
    "a hit during archive IO keeps the latest counters; idle rename failure retains its original cause and retries safely",
    () =>
      fresh(async ({ root, scope, store, own, db, row, seed, age, controlledGate }) => {
        const current = await seed("归档等待中真实命中"),
          now = Date.now();
        age(current, now, 400);
        const original = await readFile(current.path),
          before = { ...row(current.card.id) },
          ready = controlledGate(),
          release = controlledGate(),
          key = "readFile:" + current.path;
        fixture.faults.set(key, async (...args) => {
          fixture.faults.delete(key);
          ready.resolve();
          await release.promise;
          return readFile(...args);
        });
        const outgoing = own(store.ratchet(now));
        await entered(ready, outgoing);
        store.markUsed(current.card.id);
        const hit = { ...row(current.card.id) };
        assert.equal(hit.usage_count, before.usage_count + 1);
        assert.equal(hit.strength, before.strength + 1);
        assert.ok(hit.last_used >= now && hit.last_used - now < 5000);
        const unchangedFields = (value) =>
          Object.fromEntries(
            Object.entries(value).filter(
              ([name]) => !["usage_count", "strength", "last_used"].includes(name),
            ),
          );
        assert.deepEqual(unchangedFields(hit), unchangedFields(before));
        release.resolve();
        assert.deepEqual(await outgoing, { archived: 0, deleted: 0 });
        assert.deepEqual(row(current.card.id), hit);
        assert.deepEqual(await readFile(current.path), original);
        assert.ok(!fixture.calls.includes("rename:" + current.path));
        assert.equal(
          db().prepare("SELECT id FROM cards_search WHERE cards_search MATCH ?").get('"真实命中"')
            .id,
          current.card.id,
        );
        assert.ok((await own(store.summaryFor(root))).includes(current.card.id));

        const idle = await seed("故障归档保留原文"),
          failureNow = Date.now();
        age(idle, failureNow, 400);
        const failedBytes = await readFile(idle.path),
          failedRow = { ...row(idle.card.id) },
          fault = Object.assign(new Error("fixture archive rename denied"), {
            code: "EACCES",
          });
        fixture.faults.set("rename:" + idle.path, fault);
        await assert.rejects(own(store.ratchet(failureNow)), (error) => error === fault);
        assert.deepEqual(await readFile(idle.path), failedBytes);
        assert.deepEqual(row(idle.card.id), failedRow);
        assert.equal(
          db().prepare("SELECT id FROM cards_search WHERE cards_search MATCH ?").get('"故障归档"')
            .id,
          idle.card.id,
        );
        fixture.faults.delete("rename:" + idle.path);
        assert.deepEqual(await own(store.ratchet(failureNow)), {
          archived: 1,
          deleted: 0,
        });
        assert.equal(row(idle.card.id), undefined);
        assert.equal(
          db().prepare("SELECT id FROM cards_search WHERE id = ?").get(idle.card.id),
          undefined,
        );
        const archive = join(dirname(dirname(idle.path)), "archive"),
          retained = (await archiveFiles(archive)).filter(
            (path) => basename(path) === basename(idle.path),
          );
        assert.equal(retained.length, 1);
        assert.deepEqual(await readFile(retained[0]), failedBytes);
        assert.deepEqual(await readFile(current.path), original);
        assert.ok(
          (await own(store.search("真实命中", scope, 5))).some(
            (item) => item.card.id === current.card.id,
          ),
        );
        const summary = await own(store.summaryFor(root));
        assert.ok(summary.includes(current.card.id) && !summary.includes(idle.card.id));
      }),
  );
});
