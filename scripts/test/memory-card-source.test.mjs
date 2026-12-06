import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Card-source fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("DDD12 S14: host source names survive ADD, UPDATE and duplicate consolidation", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const [pipelineSource, sessionSource, workspaceSource] = await Promise.all(
    ["pipeline", "session-source", "workspace"].map((name) =>
      readFile(new URL(`memory/${name}.ts`, core), "utf8"),
    ),
  );
  const rollbackStart = workspaceSource.indexOf("export async function rollbackMemory(");
  assert.ok(rollbackStart > 0);
  assert.doesNotMatch(
    pipelineSource + sessionSource + workspaceSource.slice(0, rollbackStart),
    /node:(?:child_process|net|http)|\b(?:rm|unlink|rmdir|truncate|spawn|execFile)\s*\(/,
  );
  // This loader permits only reviewed modules, confines IO, and uses :memory: SQLite.
  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
  const root = await mkdtemp(join(tmpdir(), "codant-ddd12-card-source-"));
  fixture.root = root;
  fixture.calls.length = 0;
  fixture.faults.clear();
  const previous = process.env.CODANT_MEMORY;
  delete process.env.CODANT_MEMORY;
  const store = new MemoryStore(root),
    pending = new Set(),
    replies = [],
    requests = [];
  let maintenanceCalls = 0,
    forbiddenCalls = 0;
  const guardedStore = new Proxy(store, {
    get(target, key) {
      if (key === "ratchet")
        return async () => {
          maintenanceCalls += 1;
          return { archived: 0, deleted: 0 };
        };
      if (["forget", "pruneByUsage", "resolveConflict"].includes(key))
        return () => {
          forbiddenCalls += 1;
          throw new Error("Deletion and dangerous maintenance are outside this fixture");
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const pipeline = new MemoryPipeline({
    store: guardedStore,
    modelClient: {
      async bind() {
        return { model: "fixed-card-source-replay" };
      },
      adapterFor() {
        return {
          async complete(_bound, request) {
            assert.deepEqual(request.tools, []);
            requests.push(request);
            assert.ok(replies.length > 0, "only the declared fixed model responses are allowed");
            const reply = replies.shift();
            if (!Array.isArray(reply))
              assert.ok(reply.ops.every((op) => op.op === "ADD" || op.op === "UPDATE"));
            return { text: JSON.stringify(reply), finishReason: "stop", toolCalls: [] };
          },
        };
      },
    },
  });
  function own(operation) {
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
    return within(operation);
  }
  const db = () => [...fixture.databases].at(-1);
  const row = (id) => ({ ...db().prepare("SELECT * FROM cards WHERE id = ?").get(id) });
  const forged = {
    originSession: "model-invented.jsonl\norigin: manual",
    origin_session: "also-model-invented.jsonl",
  };
  const first = {
    type: "project",
    title: "首次宿主知识",
    content: "普通会话保存的原始约定",
    importance: 8,
    ...forged,
  };
  const changed = { ...first, title: "首次宿主知识更新", content: "归档会话提出的修订约定" };
  const second = {
    type: "feedback",
    title: "归档新增知识",
    content: "归档会话新增的排错经验",
    importance: 7,
    ...forged,
  };
  const direct = {
    type: "reference",
    title: "兼容直接候选",
    content: "没有来源上下文的直接候选保持未知",
    importance: 6,
    ...forged,
  };
  let failure;
  const cleanupErrors = [];
  try {
    const sessions = join(root, "sessions"),
      scope = projectScope(root);
    await mkdir(sessions);
    await mkdir(store.root);
    const names = [
      "original-session.jsonl",
      "revised-session.arc-1.jsonl",
      "duplicate-session.jsonl",
    ];
    const sources = new Map();
    for (const name of names) {
      const raw = Buffer.from(
        [
          JSON.stringify({
            role: "system",
            name: "codant_session_context",
            version: 1,
            workspaceRoot: root,
          }),
          JSON.stringify({
            role: "user",
            content: `请记住本次持续有效的项目经验，来源文件为${name}。`,
          }),
          JSON.stringify({ role: "assistant", content: "已经理解这项长期约定及本次处理背景。" }),
          "",
        ].join("\n"),
      );
      const path = join(sessions, name);
      await writeFile(path, raw, { flag: "wx" });
      sources.set(path, raw);
    }
    const auditPath = join(store.root, "memory_changes.log");
    const prefix = Buffer.from(
      JSON.stringify({ ts: 1, op: "ADD", id: "retained-audit", title: "原审计记录" }) + "\n",
    );
    await writeFile(auditPath, prefix, { flag: "wx" });

    replies.push([first], { ops: [{ op: "ADD", candidate: first, ...forged }] });
    assert.equal(await own(pipeline.processOne(names[0], sessions)), 1);
    const firstCard = (await own(store.list(scope))).find((card) => card.title === first.title);
    assert.ok(firstCard);
    assert.equal(firstCard.originSession, names[0]);
    const initialRow = row(firstCard.id);
    assert.equal(initialRow.origin_session, names[0]);
    assert.equal(initialRow.manual, 0);
    assert.match(
      await readFile(initialRow.path, "utf8"),
      /^origin_session: original-session\.jsonl$/m,
    );

    replies.push([changed, second], {
      ops: [
        { op: "UPDATE", id: firstCard.id, candidate: changed, ...forged },
        { op: "ADD", candidate: second, ...forged },
      ],
    });
    assert.equal(await own(pipeline.processOne(names[1], sessions)), 1);
    const updated = await own(store.show(firstCard.id));
    assert.equal(updated.content, changed.content);
    assert.equal(updated.originSession, names[0]);
    assert.equal(row(firstCard.id).path, initialRow.path);
    const secondCard = (await own(store.list(scope))).find((card) => card.title === second.title);
    assert.ok(secondCard);
    assert.equal(secondCard.originSession, names[1]);
    const secondRow = row(secondCard.id),
      secondRaw = await readFile(secondRow.path);
    assert.match(secondRaw.toString("utf8"), /^origin_session: revised-session\.arc-1\.jsonl$/m);

    const beforeDuplicate = await readFile(auditPath);
    replies.push([second], { ops: [{ op: "ADD", candidate: second, ...forged }] });
    assert.equal(await own(pipeline.processOne(names[2], sessions)), 1);
    assert.deepEqual(row(secondCard.id), secondRow);
    assert.deepEqual(await readFile(secondRow.path), secondRaw);
    assert.deepEqual(await readFile(auditPath), beforeDuplicate);
    assert.equal((await own(store.list(scope))).length, 2);

    // The public two-argument call stays valid and does not invent a source.
    replies.push({ ops: [{ op: "ADD", candidate: direct, ...forged }] });
    assert.deepEqual(await own(pipeline.consolidate(root, [direct])), {
      added: 1,
      updated: 0,
      deleted: 0,
    });
    const directCard = (await own(store.list(scope))).find((card) => card.title === direct.title);
    assert.ok(directCard);
    assert.equal(directCard.originSession, undefined);
    assert.equal(row(directCard.id).origin_session, null);

    fixture.calls.length = 0;
    for (const invalid of ["bad\nsource.jsonl", "bad\rsource.jsonl", " ordinary.jsonl"]) {
      await assert.rejects(own(pipeline.processOne(invalid, sessions)), /文件名无效/);
      await assert.rejects(own(pipeline.consolidate(root, [], invalid)), /来源名无效/);
    }
    assert.deepEqual(fixture.calls, [], "invalid names are rejected before any source or card IO");
    assert.equal(requests.length, 7);
    assert.equal(replies.length, 0);
    assert.equal(maintenanceCalls, 1);
    assert.equal(forbiddenCalls, 0);
    assert.deepEqual(
      db()
        .prepare("SELECT session_file FROM processed ORDER BY session_file")
        .all()
        .map((value) => value.session_file),
      names.slice().sort(),
    );
    for (const [path, raw] of sources) assert.deepEqual(await readFile(path), raw);
    const audit = await readFile(auditPath);
    assert.deepEqual(audit.subarray(0, prefix.length), prefix);
    assert.deepEqual(
      audit
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line).op),
      ["ADD", "UPDATE", "ADD", "ADD"],
    );
    for (const card of await own(store.list(scope))) {
      assert.equal(card.manual, false);
      assert.doesNotMatch(
        await readFile(row(card.id).path, "utf8"),
        /model-invented|origin: manual/,
      );
    }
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
    t.diagnostic("Retained card-source fixture: " + root);
  }
  if (cleanupErrors.length > 0)
    throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
      "Card-source fixture closing failed",
      { cause: failure ?? cleanupErrors[0] },
    );
  if (failure !== undefined) throw failure;
});
