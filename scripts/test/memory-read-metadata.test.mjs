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
        timer = setTimeout(() => reject(new Error("Read metadata fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("DDD12 S15b1: first read metadata shares the bounded body response and preserves sources", async (t) => {
  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import("../../packages/core/src/memory/store.ts");
  const { handleMemoryRequest } = await import("../../packages/api/src/memory-rpc.ts");
  const { memoryReadResponseSchema } = await import("../../packages/api/src/protocol.ts");
  const root = await mkdtemp(join(tmpdir(), "codant-ddd12-read-metadata-"));
  fixture.root = root;
  fixture.calls.length = 0;
  fixture.faults.clear();
  const previous = process.env.CODANT_MEMORY;
  delete process.env.CODANT_MEMORY;
  const store = new MemoryStore(root),
    originals = new Map(),
    pending = new Set();
  const scope = projectScope(root),
    topics = join(store.root, "projects", scope, "topics");
  let forbidden = 0;
  for (const name of ["forget", "ratchet", "pruneByUsage", "resolveConflict"])
    store[name] = () => {
      forbidden += 1;
      throw new Error("Maintenance is forbidden in read metadata fixtures");
    };
  function own(operation) {
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
    return within(operation);
  }
  async function seed(id, title, content, originSession = "original-session.arc") {
    await mkdir(topics, { recursive: true });
    const path = join(topics, id + ".md");
    const raw = Buffer.from(
      "\uFEFF---\r\n" +
        Object.entries({
          id,
          type: "reference",
          title,
          importance: 7.5,
          strength: 3.125,
          created: "2026-10-03T00:00:00.000Z",
          modified: "2026-10-03T00:00:00.000Z",
          origin_session: originSession,
          origin: "manual",
        })
          .map(([key, value]) => `${key}: ${value}`)
          .join("\r\n") +
        "\r\n---\r\n\r\n" +
        content +
        "\r\n",
    );
    await writeFile(path, raw, { flag: "wx" });
    originals.set(path, raw);
    return id;
  }
  async function read(params) {
    let result,
      replies = 0;
    await own(
      handleMemoryRequest(
        "memory/read",
        params,
        store,
        (value) => {
          replies += 1;
          assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 32 * 1024);
          assert.equal(memoryReadResponseSchema.safeParse(value).success, true);
          result = value;
        },
        (code, message) => {
          throw Object.assign(new Error(message), { code });
        },
        undefined,
        { id: "fixture", protocolVersion: "0.5" },
      ),
    );
    assert.equal(replies, 1);
    return result;
  }
  let failure;
  const closing = [];
  try {
    const content = "\u0000🙂".repeat(2000) + "完整尾部";
    const id = await seed("wide-card", "m".repeat(30000), content);
    const first = await read({ id });
    const { content: sourceBody, ...expected } = await own(store.show(id));
    assert.equal(sourceBody, content);
    assert.deepEqual(first.metadata, expected);
    assert.equal(first.metadata.id, id);
    assert.equal(first.metadata.originSession, "original-session.arc");
    assert.equal(first.metadata.manual, true);
    assert.equal(first.metadata.importance, 7.5);
    assert.equal(first.metadata.strength, 3.125);
    assert.equal(Object.hasOwn(first.metadata, "content"), false);
    assert.equal(first.cursor, 0);
    assert.equal(first.totalCharacters, content.length);
    assert.ok(
      first.content.length > 0 && first.content.length < 4096,
      "metadata leaves less room for encoded controls and emoji",
    );
    assert.equal(first.nextCursor, first.content.length);
    const fragments = [first.content];
    let cursor = first.nextCursor;
    for (let page = 0; cursor !== undefined && page < 5; page += 1) {
      const next = await read({ id, cursor, version: first.version });
      assert.equal(Object.hasOwn(next, "metadata"), false);
      assert.equal(next.cursor, cursor);
      assert.equal(next.version, first.version);
      assert.ok(next.content.length <= 4096);
      fragments.push(next.content);
      if (next.nextCursor !== undefined)
        assert.equal(next.nextCursor, cursor + next.content.length);
      cursor = next.nextCursor;
    }
    assert.equal(cursor, undefined);
    for (const fragment of fragments)
      assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(fragment));
    assert.equal(fragments.join(""), content);
    const eof = await read({ id, cursor: content.length, version: first.version });
    assert.equal(eof.content, "");
    assert.equal(eof.nextCursor, undefined);
    assert.equal(Object.hasOwn(eof, "metadata"), false);
    const emptyId = await seed("empty-card", "空正文也可查看来源", "");
    const empty = await read({ id: emptyId });
    assert.equal(empty.content, "");
    assert.equal(empty.totalCharacters, 0);
    assert.equal(empty.nextCursor, undefined);
    assert.equal(empty.metadata.id, emptyId);
    const oversizedId = await seed("oversized-card", "元数据不截断", "🙂", "x".repeat(40000));
    await assert.rejects(read({ id: oversizedId }), /元数据|预算/);
    assert.equal(forbidden, 0);
  } catch (error) {
    failure = error;
  } finally {
    try {
      await within(Promise.allSettled([...pending]));
    } catch (error) {
      closing.push(error);
    }
    fixture.faults.clear();
    try {
      for (const [path, raw] of originals) assert.deepEqual(await readFile(path), raw);
    } catch (error) {
      closing.push(error);
    }
    try {
      store.close();
    } catch (error) {
      closing.push(error);
    }
    for (const database of fixture.databases) {
      try {
        if (database.isOpen) database.close();
      } catch (error) {
        closing.push(error);
      }
    }
    fixture.databases.clear();
    if (previous === undefined) delete process.env.CODANT_MEMORY;
    else process.env.CODANT_MEMORY = previous;
    t.diagnostic("Retained read metadata fixture: " + root);
  }
  if (closing.length)
    throw new AggregateError(
      [...(failure ? [failure] : []), ...closing],
      "Read metadata closing failed",
    );
  if (failure) throw failure;
});
