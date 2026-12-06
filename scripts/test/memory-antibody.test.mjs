import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Antibody fixture gate timed out")), 5000);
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
        throw new Error("Antibody fixture gate was not reached");
      }),
    ]),
  );
}

test("DDD12 task antibody: actual memory and Worker, retained safe fixtures", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const indexSource = await readFile(new URL("memory/search-index.ts", core), "utf8");
  assert.doesNotMatch(
    indexSource,
    /node:fs|child_process|\b(?:rm|unlink|rmdir|truncate|copyFile)\s*\(/,
  );
  const loaderSource = await readFile(
    new URL("fixtures/memory-worker-fixture-loader.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(loaderSource, /child_process|spawn\s*\(|execFile\s*\(/);
  assert.match(loaderSource, /Unaudited task-memory import/);
  assert.match(
    loaderSource,
    /async executeWithHooksResult\(\)\s*\{\s*audit\.executions\+\+;\s*denied/,
  );
  const runtimeSource = await readFile(
    new URL("../../packages/api/src/scout.ts", import.meta.url),
    "utf8",
  );
  const workerBlocks = [...runtimeSource.matchAll(/new WorkerAnt\(\{([\s\S]*?)\n\s*\}\)/g)].map(
    (match) => match[1],
  );
  assert.equal(workerBlocks.length, 3);
  for (const block of workerBlocks) assert.match(block, /memory:\s*this\.memory/);
  const childBlock = workerBlocks.find((block) => /workspaceRoot:\s*childWorkspace/.test(block));
  assert.ok(childBlock);
  assert.match(childBlock, /memoryWorkspaceRoot:\s*meta\.workspaceRoot/);
  const executionSource = await readFile(new URL("ant/worker-tool-execution.ts", core), "utf8");
  const memoryRouteStart = executionSource.indexOf('if (name === "memory_list"');
  const memoryRouteEnd = executionSource.indexOf('if (name === "', memoryRouteStart + 1);
  assert.ok(memoryRouteStart > 0 && memoryRouteEnd > memoryRouteStart);
  assert.match(
    executionSource.slice(memoryRouteStart, memoryRouteEnd),
    /executeMemoryToolV2\([\s\S]*this\.deps\.memoryWorkspaceRoot\s*\?\?\s*this\.deps\.workspaceRoot/,
  );
  assert.equal((executionSource.match(/this\.deps\.memoryWorkspaceRoot/g) ?? []).length, 1);
  const scoutSource = await readFile(new URL("ant/scout.ts", core), "utf8");
  assert.match(
    scoutSource,
    /searchWorkspaceMemory\([\s\S]*?this\.#workspaceRoot,\s*4,\s*"antibody"/,
  );

  const { fixture, workerFixture } = await import("./fixtures/memory-worker-fixture-loader.mjs");
  const { MemoryStore, projectScope, MEMORY_TYPES } = await import(
    new URL("memory/store.ts", core)
  );
  const { executeMemoryToolV2 } = await import(new URL("ant/memory-tools.ts", core));
  const { executeMemoryTool } = await import(new URL("ant/tools.ts", core));
  const { WorkerAnt } = await import(new URL("ant/worker.ts", core));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-antibody-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    workerFixture.constructions.length = 0;
    workerFixture.executions = 0;
    workerFixture.gitReads = 0;
    workerFixture.denied.length = 0;
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const accepted = new Set();
    const releases = new Set();
    let store;
    function own(operation) {
      accepted.add(operation);
      void operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    }
    function gate() {
      let resolve;
      const promise = new Promise((done) => {
        resolve = done;
      });
      releases.add(resolve);
      return { promise, resolve };
    }
    try {
      store = new MemoryStore(root);
      await body({
        root,
        store,
        own,
        gate,
        db: () => [...fixture.databases].at(-1),
      });
      assert.equal(workerFixture.executions, 0);
      assert.deepEqual(workerFixture.denied, []);
    } finally {
      for (const release of releases) release();
      try {
        await within(Promise.allSettled([...accepted]));
      } finally {
        if (previous === undefined) delete process.env.CODANT_MEMORY;
        else process.env.CODANT_MEMORY = previous;
        fixture.faults.clear();
        try {
          store?.close();
        } finally {
          for (const db of fixture.databases) if (db.isOpen) db.close();
          fixture.databases.clear();
        }
      }
    }
    t.diagnostic("Retained antibody fixture: " + root);
  }

  function modelFor(requests) {
    return {
      async bind() {
        return {
          model: "fixture",
          contextWindow: 100000,
          maxOutputTokens: 1024,
        };
      },
      async readProjectDocConfig() {
        return {};
      },
      async resolveWebSearch() {
        return { mode: "off" };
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
  }

  function taskBus(title, id) {
    // Controlled bus boundary: real ExecutionLease runs against this narrow fake.
    // This does not exercise the actual pheromone bus or Runtime lifecycle.
    const lease = { agentId: id, generation: 1 };
    return {
      taskGet: () => ({ task: { title, acceptance: "完成" }, lease }),
      claim(taskId, agentId) {
        assert.equal(taskId, "fixture-task");
        assert.equal(agentId, id);
        return lease;
      },
      assertExecution(taskId, agentId, generation) {
        assert.equal(taskId, "fixture-task");
        assert.equal(agentId, id);
        assert.equal(generation, 1);
      },
      renew(taskId, agentId, generation) {
        this.assertExecution(taskId, agentId, generation);
      },
    };
  }

  function workerFor(root, memory, requests, title, memoryRoot) {
    const id = "memory-worker-fixture";
    return new WorkerAnt({
      id,
      bus: taskBus(title, id),
      modelClient: modelFor(requests),
      workspaceRoot: root,
      memory,
      ...(memoryRoot === undefined ? {} : { memoryWorkspaceRoot: memoryRoot }),
      hooks: { async emit() {} },
    });
  }

  function pathFor(db, card) {
    return db().prepare("SELECT path FROM cards WHERE id = ?").get(card.id).path;
  }

  function denyBodies(db, cards) {
    const paths = cards.map((card) => pathFor(db, card));
    for (const path of paths)
      fixture.faults.set(
        "readFile:" + path,
        Object.assign(new Error("Unselected body must stay unread"), {
          code: "EACCES",
        }),
      );
    return paths;
  }

  function assertWarm(db) {
    const n = db().prepare("SELECT COUNT(*) AS n FROM cards").get().n;
    assert.equal(db().prepare("SELECT COUNT(*) AS n FROM cards_search").get().n, n);
  }

  await t.test("warm SQL filters antibody before both short and long query limits", () =>
    fresh(async ({ root, store, db }) => {
      const current = projectScope(join(root, "project"));
      const foreign = projectScope(join(root, "foreign"));
      const chosen = [];
      const excluded = [];
      for (const scope of [current, "user"]) {
        for (let n = 0; n < 2; n++)
          chosen.push(
            await store.save({
              scope,
              type: "antibody",
              title: `共同索引 抗体 ${scope} ${n}`,
              content: `共同索引 有效失败教训 ${scope} ${n}`,
              manual: true,
            }),
          );
        for (let n = 0; n < 12; n++)
          excluded.push(
            await store.save({
              scope,
              type: "project",
              title: `共同索引 普通 ${scope} ${n}`,
              content: `共同索引 普通诱饵 ${scope} ${n}`,
              manual: true,
            }),
          );
      }
      const merged = await store.save({
        scope: current,
        type: "antibody",
        title: "共同索引 已合并",
        content: "共同索引 过时教训",
        manual: true,
      });
      await store.resolveConflict(merged.id, "merge", chosen[0].id);
      excluded.push(
        merged,
        await store.save({
          scope: foreign,
          type: "antibody",
          title: "共同索引 外项目",
          content: "共同索引 外项目教训",
          manual: true,
        }),
      );
      // Existing active rows and complete FTS cache: this is deliberately a warm-index guarantee.
      assertWarm(db);
      const bytes = new Map();
      for (const card of chosen) bytes.set(card.id, await readFile(pathFor(db, card)));
      const unread = denyBodies(
        db,
        excluded.filter((card) => card.scope !== current && card.scope !== "user"),
      );
      fixture.calls.length = 0;
      for (const scope of [current, "user"])
        for (const query of ["共同", "共同索引"])
          for (const limit of [1, 4]) {
            const hits = await store.search(query, scope, limit, "antibody");
            assert.equal(hits.length, Math.min(limit, 2));
            assert.ok(
              hits.every((hit) => hit.card.type === "antibody" && hit.card.scope === scope),
            );
            assert.ok(hits.every((hit) => chosen.some((card) => card.id === hit.card.id)));
            if (limit === 4)
              assert.deepEqual(
                hits.map((hit) => hit.card.id).sort(),
                chosen
                  .filter((card) => card.scope === scope)
                  .map((card) => card.id)
                  .sort(),
              );
          }
      assert.ok(unread.every((path) => !fixture.calls.includes("readFile:" + path)));
      for (const card of chosen)
        assert.deepEqual(await readFile(pathFor(db, card)), bytes.get(card.id));
    }),
  );

  await t.test(
    "actual Worker task request uses logical project plus user and at most two antibodies",
    () =>
      fresh(async ({ root, store, db, own }) => {
        const logicalRoot = join(root, "project");
        const executionRoot = join(root, "child-worktree");
        const current = projectScope(logicalRoot);
        const excluded = [];
        const high = [];
        for (const [scope, title, importance] of [
          [current, "项目失败教训", 10],
          ["user", "用户失败教训", 9],
        ]) {
          high.push(
            await store.save({
              scope,
              type: "antibody",
              title,
              content: "任务抗体词 正确正文",
              importance,
              manual: true,
            }),
          );
          await store.save({
            scope,
            type: "antibody",
            title: title + "低分",
            content: "任务抗体词 低分正文",
            importance: 1,
            manual: true,
          });
          for (let n = 0; n < 12; n++)
            excluded.push(
              await store.save({
                scope,
                type: "feedback",
                title: `普通诱饵 ${scope} ${n}`,
                content: `任务抗体词 普通正文 ${scope} ${n}`,
                manual: true,
              }),
            );
        }
        const merged = await store.save({
          scope: current,
          type: "antibody",
          title: "已合并失败教训",
          content: "任务抗体词 合并正文",
          manual: true,
        });
        await store.resolveConflict(merged.id, "merge", high[0].id);
        excluded.push(merged);
        for (const [scope, title] of [
          [projectScope(executionRoot), "执行目录诱饵"],
          [projectScope(join(root, "foreign")), "外项目诱饵"],
        ])
          excluded.push(
            await store.save({
              scope,
              type: "antibody",
              title,
              content: "任务抗体词 不得注入",
              importance: 10,
              manual: true,
            }),
          );
        assertWarm(db);
        const unread = denyBodies(
          db,
          excluded.filter((card) => card.scope !== current && card.scope !== "user"),
        );
        fixture.calls.length = 0;
        const searches = [],
          summaries = [],
          requests = [];
        const memory = {
          get readEnabled() {
            return store.readEnabled;
          },
          async summaryFor(workspaceRoot) {
            summaries.push(workspaceRoot);
            return undefined;
          }, // S4 hot-summary implementation is outside this test.
          search(...args) {
            searches.push(args);
            return store.search(...args);
          },
        };
        const worker = workerFor(executionRoot, memory, requests, "任务抗体词", logicalRoot);
        const result = await within(own(worker.runTask("fixture-task")));
        assert.equal(result.kind, "answer");
        assert.equal(result.hadToolActivity, false);
        assert.deepEqual(summaries, [logicalRoot]);
        assert.deepEqual(
          searches.map((args) => args.slice(1)).sort((a, b) => a[0].localeCompare(b[0])),
          [
            [current, 4, "antibody"],
            ["user", 4, "antibody"],
          ].sort((a, b) => a[0].localeCompare(b[0])),
        );
        assert.ok(searches.every((args) => args.length === 4 && args[0] === "任务抗体词"));
        assert.equal(requests.length, 1);
        const messages = JSON.stringify(requests[0].messages);
        assert.match(messages, /项目失败教训：/);
        assert.match(messages, /用户失败教训：/);
        assert.equal((messages.match(/正确正文/g) ?? []).length, 2);
        assert.doesNotMatch(
          messages,
          /低分|普通诱饵|普通正文|已合并失败教训|合并正文|执行目录诱饵|外项目诱饵|不得注入/,
        );
        assert.ok(unread.every((path) => !fixture.calls.includes("readFile:" + path)));
        assert.equal(workerFixture.constructions.length, 1);
        assert.equal(workerFixture.constructions[0].workspaceRoot, executionRoot);
        assert.equal(workerFixture.constructions[0].memoryWorkspaceRoot, logicalRoot);
        assert.equal(workerFixture.constructions[0].memory, memory);
        assert.equal(workerFixture.gitReads, 1); // The native Git boundary returns no context; no subprocess exists.
      }),
  );

  await t.test(
    "ordinary V1/V2 keep three arguments and all types; late read-off drops tool and Worker memory",
    () =>
      fresh(async ({ root, store, db, own, gate }) => {
        const current = projectScope(root);
        const calls = [];
        const memory = {
          get readEnabled() {
            return store.readEnabled;
          },
          search(...args) {
            calls.push(args);
            return store.search(...args);
          },
          async summaryFor() {
            return undefined;
          },
        };
        for (const [n, type] of MEMORY_TYPES.entries()) {
          const query = `默认类型词${n}`;
          const card = await store.save({
            scope: n % 2 === 0 ? current : "user",
            type,
            title: `${type}默认卡`,
            content: `${query} 默认正文`,
            manual: true,
          });
          for (const execute of [executeMemoryTool, executeMemoryToolV2]) {
            calls.length = 0;
            const result = await execute("memory_search", JSON.stringify({ query }), memory, root);
            assert.ok(result.includes(`[${type}] ${card.title}`));
            assert.ok(result.includes("默认正文"));
            assert.equal(calls.length, 2);
            assert.ok(
              calls.every((args) => args.length === 3 && args[0] === query && args[2] === 5),
            );
            assert.deepEqual(calls.map((args) => args[1]).sort(), [current, "user"].sort());
          }
        }
        const late = await store.save({
          scope: current,
          type: "antibody",
          title: "迟到抗体专用标记",
          content: "迟到检索词 迟到抗体正文标记",
          manual: true,
        });
        const path = pathFor(db, late);
        assertWarm(db);
        const toolReady = gate(),
          ready = gate(),
          release = gate();
        let reads = 0;
        fixture.faults.set("readFile:" + path, async (...args) => {
          // First refresh each caller's bucket; pause only its selected projection.
          reads += 1;
          if (reads === 2 || reads === 4) {
            (reads === 2 ? toolReady : ready).resolve();
            await within(release.promise);
          }
          return readFile(...args);
        });
        const requests = [],
          summaryRoots = [];
        const summaryMarker = "迟到通用摘要标记";
        const workerMemory = {
          get readEnabled() {
            return store.readEnabled;
          },
          search(...args) {
            return store.search(...args);
          },
          async summaryFor(workspaceRoot) {
            summaryRoots.push(workspaceRoot);
            return summaryMarker;
          }, // Only final request gate is tested, not S4 content generation.
        };
        const worker = workerFor(root, workerMemory, requests, "迟到检索词");
        const toolWork = own(
          executeMemoryToolV2("memory_search", '{"query":"迟到检索词"}', memory, root),
        );
        let workerWork;
        try {
          await entered(toolReady, toolWork);
          workerWork = own(worker.runTask("fixture-task"));
          await entered(ready, Promise.all([toolWork, workerWork]));
          await within(own(store.setEnabled(undefined, false)));
          assert.equal(store.readEnabled, false);
          assert.equal(requests.length, 0);
          release.resolve();
          const [toolResult, workerResult] = await within(Promise.all([toolWork, workerWork]));
          assert.match(toolResult, /读取已关闭/);
          assert.doesNotMatch(toolResult, /迟到抗体专用标记|迟到抗体正文标记/);
          assert.equal(workerResult.kind, "answer");
          assert.deepEqual(summaryRoots, [root]);
          assert.equal(requests.length, 1);
          assert.doesNotMatch(
            JSON.stringify(requests[0].messages),
            /迟到抗体专用标记|迟到抗体正文标记|迟到通用摘要标记/,
          );
          assert.equal(workerFixture.constructions[0].memoryWorkspaceRoot, root);
          assert.equal(workerFixture.executions, 0);
        } finally {
          release.resolve();
          await within(Promise.allSettled([toolWork, ...(workerWork ? [workerWork] : [])]));
        }
      }),
  );
});
