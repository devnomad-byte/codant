import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

const BUDGET = 32 * 1024;
async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Memory catalogue fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("DDD12 S15a: bounded memory catalogue and versioned body RPC", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const api = new URL("../../packages/api/src/", import.meta.url);
  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(new URL("memory/store.ts", core));
  const { handleMemoryRequest } = await import(new URL("memory-rpc.ts", api));
  const protocol = await import(new URL("protocol.ts", api));

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-catalog-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root),
      pending = new Set(),
      originals = new Map();
    const scope = projectScope(root),
      foreign = projectScope(join(root, "foreign"));
    let forbiddenCalls = 0;
    for (const name of ["forget", "ratchet", "pruneByUsage", "resolveConflict"]) {
      store[name] = () => {
        forbiddenCalls += 1;
        throw new Error("No dangerous memory operation is allowed in catalogue fixtures");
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
    async function rpc(method, params, context = { id: "test", protocolVersion: "0.5" }) {
      let result,
        replies = 0;
      await own(
        handleMemoryRequest(
          method,
          params,
          store,
          (value) => {
            replies += 1;
            result = value;
            if (method === "memory/catalog" || method === "memory/read") {
              assert.ok(Buffer.byteLength(JSON.stringify(value)) <= BUDGET);
              assert.ok(
                Buffer.byteLength(
                  JSON.stringify({ jsonrpc: "2.0", id: context?.id, result: value }) + "\n",
                ) <
                  64 * 1024,
              );
            }
          },
          (code, message, idOverride) => {
            throw Object.assign(new Error(message), { code, idOverride });
          },
          undefined,
          context,
        ),
      );
      assert.equal(replies, 1);
      return result;
    }
    async function seed(id, bucket = scope, title = id, content = "保留的知识正文", fields = {}) {
      const topics = join(
        store.root,
        ...(bucket === "user" ? ["user"] : ["projects", bucket]),
        "topics",
      );
      await mkdir(topics, { recursive: true });
      const path = join(topics, id + ".md");
      const values = {
        id,
        type: "reference",
        title,
        importance: 5,
        strength: 3,
        created: "2026-10-03T00:00:00.000Z",
        modified: "2026-10-03T00:00:00.000Z",
        origin_session: "retained-source.jsonl",
        ...fields,
      };
      const raw = Buffer.from(
        "---\n" +
          Object.entries(values)
            .map(([key, value]) => `${key}: ${value}`)
            .join("\n") +
          "\n---\n\n" +
          content +
          "\n",
      );
      await writeFile(path, raw, { flag: "wx" });
      originals.set(path, raw);
      return { id, path, content, raw };
    }
    const db = () => [...fixture.databases].at(-1);
    let failure;
    const cleanupErrors = [];
    try {
      await body({ root, scope, foreign, store, rpc, seed, db, originals });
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
        for (const [path, raw] of originals) assert.deepEqual(await readFile(path), raw);
      } catch (error) {
        cleanupErrors.push(error);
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
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      t.diagnostic("Retained catalogue fixture: " + root);
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "Catalogue fixture closing failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }

  await t.test(
    "metadata keysets preserve scope, complete-title filtering and byte-budget continuations",
    () =>
      fresh(async ({ root, scope, foreign, store, rpc, seed, db }) => {
        const cards = [];
        for (let i = 0; i < 23; i += 1)
          cards.push(
            await seed(
              `mem-${String(i).padStart(3, "0")}`,
              scope,
              i === 9 || i === 22 ? "完整同名%_目标" : `目录条目${i}🙂`,
              i === 0 ? "超大正文🙂".repeat(15000) : `正文${i}`,
            ),
          );
        const user = await seed("user-card", "user", "用户记忆");
        const other = await seed("foreign-card", foreign, "其他项目记忆");
        fixture.calls.length = 0;
        const first = await rpc("memory/catalog", { cwd: root, limit: 20 });
        assert.equal(first.currentScope, scope);
        assert.equal(first.data.length, 20);
        assert.ok(first.nextCursor);
        assert.deepEqual(
          first.data.map((card) => card.id),
          cards.slice(0, 20).map((card) => card.id),
        );
        for (const card of first.data) assert.equal(Object.hasOwn(card, "content"), false);
        for (const card of cards)
          assert.equal(
            fixture.calls.filter((call) => call === "readFile:" + card.path).length,
            1,
            "catalogue refresh has no second full-body projection",
          );
        assert.ok(!fixture.calls.includes("readFile:" + user.path));
        assert.ok(!fixture.calls.includes("readFile:" + other.path));
        const second = await rpc("memory/catalog", {
          cwd: root,
          limit: 20,
          cursor: first.nextCursor,
        });
        assert.deepEqual(
          second.data.map((card) => card.id),
          cards.slice(20).map((card) => card.id),
        );
        assert.equal(second.nextCursor, undefined);
        const personal = await rpc("memory/catalog", { scope: "user" });
        assert.deepEqual(
          personal.data.map((card) => card.id),
          [user.id],
        );
        const all = [];
        let cursor;
        for (let page = 0; page < 5; page += 1) {
          const result = await rpc("memory/catalog", {
            scope: "all",
            limit: 20,
            ...(cursor ? { cursor } : {}),
          });
          all.push(...result.data.map((card) => card.id));
          if (!result.nextCursor) break;
          assert.notEqual(result.nextCursor, cursor);
          cursor = result.nextCursor;
        }
        assert.deepEqual(all, [...cards.map((card) => card.id), user.id, other.id].sort());
        await assert.rejects(rpc("memory/catalog", { scope: "user", cursor: first.nextCursor }));
        await assert.rejects(
          rpc("memory/catalog", { cwd: join(root, "foreign"), cursor: first.nextCursor }),
        );

        const match = await rpc("memory/catalog", { cwd: root, limit: 1, titleQuery: "同名%_" });
        assert.deepEqual(
          match.data.map((card) => card.id),
          [cards[9].id],
        );
        assert.ok(match.nextCursor, "one visible match is not proof of uniqueness");
        const nextMatch = await rpc("memory/catalog", {
          cwd: root,
          limit: 1,
          titleQuery: "同名%_",
          cursor: match.nextCursor,
        });
        assert.deepEqual(
          nextMatch.data.map((card) => card.id),
          [cards[22].id],
        );
        assert.equal(nextMatch.nextCursor, undefined);
        await assert.rejects(
          rpc("memory/catalog", { cwd: root, titleQuery: "另一个词", cursor: match.nextCursor }),
        );

        const missing = Object.assign(new Error("catalogue missing-source view"), {
          code: "ENOENT",
        });
        fixture.faults.set("readdir:" + dirname(cards[0].path), async (...args) =>
          (await readdir(...args)).filter((name) => name !== basename(cards[0].path)),
        );
        fixture.faults.set("lstat:" + cards[0].path, missing);
        const withoutMissing = await rpc("memory/catalog", { cwd: root, limit: 1 });
        assert.equal(withoutMissing.data[0].id, cards[1].id);
        assert.ok(db().prepare("SELECT id FROM cards WHERE id = ?").get(cards[0].id));
        fixture.faults.clear();

        const wide = [];
        for (let i = 0; i < 10; i += 1)
          wide.push(await seed(`wide-${i}`, scope, "字节预算" + "长标题🙂".repeat(900) + i));
        const seen = [];
        cursor = undefined;
        for (let page = 0; page < 12; page += 1) {
          const result = await rpc("memory/catalog", {
            cwd: root,
            titleQuery: "字节预算",
            limit: 20,
            ...(cursor ? { cursor } : {}),
          });
          assert.ok(result.data.length > 0 && result.data.length < 10);
          seen.push(...result.data.map((card) => card.id));
          if (!result.nextCursor) break;
          assert.notEqual(result.nextCursor, cursor);
          cursor = result.nextCursor;
        }
        assert.deepEqual(
          seen,
          wide.map((card) => card.id),
        );
        await seed("too-wide", scope, "单卡超界", "仍保留的正文", {
          origin_session: "过长来源".repeat(12000),
        });
        await assert.rejects(
          rpc("memory/catalog", { cwd: root, titleQuery: "单卡超界" }),
          /预算|过大|超限|large|32/i,
        );
        assert.equal(typeof store.catalog, "function");
      }),
  );

  await t.test(
    "body fragments preserve UTF16 boundaries, version checks, IO causes and original bytes",
    () =>
      fresh(async ({ root, scope, rpc, seed, db, originals }) => {
        const content = "a".repeat(4095) + "🙂" + '\u0000"\\'.repeat(8000) + "正文末尾";
        const item = await seed("body-card", scope, "长正文卡", content);
        await rpc("memory/catalog", { cwd: root });
        const before = { ...db().prepare("SELECT * FROM cards WHERE id = ?").get(item.id) };
        const first = await rpc("memory/read", { id: item.id });
        assert.equal(first.cursor, 0);
        assert.equal(first.content.length, 4095);
        assert.equal(first.totalCharacters, content.length);
        assert.match(first.version, /^[a-f0-9]{64}$/);
        const fragments = [first.content];
        let cursor = first.nextCursor;
        for (let page = 0; cursor !== undefined && page < 20; page += 1) {
          const result = await rpc("memory/read", { id: item.id, cursor, version: first.version });
          assert.equal(result.cursor, cursor);
          assert.equal(result.version, first.version);
          assert.ok(result.content.length <= 4096);
          assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(result.content));
          fragments.push(result.content);
          if (result.nextCursor !== undefined)
            assert.equal(result.nextCursor, cursor + result.content.length);
          cursor = result.nextCursor;
        }
        assert.equal(cursor, undefined);
        assert.equal(fragments.join(""), content);
        assert.deepEqual(
          { ...db().prepare("SELECT * FROM cards WHERE id = ?").get(item.id) },
          before,
        );
        const eof = await rpc("memory/read", {
          id: item.id,
          cursor: content.length,
          version: first.version,
        });
        assert.equal(eof.content, "");
        assert.equal(eof.nextCursor, undefined);
        for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, content.length + 1, 4096])
          await assert.rejects(
            rpc("memory/read", { id: item.id, cursor: invalid, version: first.version }),
          );
        await assert.rejects(rpc("memory/read", { id: item.id, cursor: 1 }));
        await assert.rejects(
          rpc("memory/read", { id: item.id, cursor: 1, version: "0".repeat(64) }),
        );

        const changed = Buffer.from(
          item.raw.toString("utf8").replace("正文末尾", "正文末尾已手编"),
        );
        await writeFile(item.path, changed);
        originals.set(item.path, changed);
        await assert.rejects(
          rpc("memory/read", { id: item.id, cursor: first.nextCursor, version: first.version }),
        );
        const reopened = await rpc("memory/read", { id: item.id });
        assert.notEqual(reopened.version, first.version);
        assert.equal(reopened.totalCharacters, content.length + 3);
        const failure = Object.assign(new Error("fixture memory body EACCES"), { code: "EACCES" });
        fixture.faults.set("readFile:" + item.path, failure);
        await assert.rejects(
          rpc("memory/read", { id: item.id }),
          (error) => error === failure || error.cause === failure,
        );
        fixture.faults.clear();
        assert.equal((await rpc("memory/read", { id: item.id })).version, reopened.version);
        assert.equal(await rpc("memory/read", { id: "missing-id" }), null);
      }),
  );

  await t.test(
    "v0.5 schema and client wiring preserve old protocol capabilities and reject invalid requests",
    () =>
      fresh(async ({ root, rpc, seed }) => {
        const card = await seed("schema-card");
        assert.equal(protocol.memoryCatalogParamsSchema.safeParse({ cwd: root }).success, true);
        for (const value of [
          { scope: "foreign" },
          { cwd: root, limit: 0 },
          { cwd: root, limit: 21 },
          { cwd: root, extra: true },
        ])
          assert.equal(protocol.memoryCatalogParamsSchema.safeParse(value).success, false);
        for (const value of [
          { id: "" },
          { id: card.id, cursor: -1 },
          { id: card.id, cursor: 0.1 },
          { id: card.id, cursor: Number.MAX_SAFE_INTEGER + 1 },
        ])
          assert.equal(protocol.memoryReadParamsSchema.safeParse(value).success, false);
        fixture.calls.length = 0;
        await assert.rejects(rpc("memory/catalog", { scope: "project" }));
        await assert.rejects(
          rpc("memory/read", { id: card.id }, { id: "old-version", protocolVersion: "0.4" }),
        );
        await assert.rejects(
          rpc("memory/catalog", { cwd: root }, { id: "🙂".repeat(1024), protocolVersion: "0.5" }),
          (error) => error.code === -32602 && error.idOverride === undefined,
        );
        await assert.rejects(
          rpc("memory/catalog", { cwd: root }, { id: "🙂".repeat(20000), protocolVersion: "0.5" }),
          (error) => error.idOverride === null,
        );
        assert.deepEqual(fixture.calls, []);
        const result = await rpc("memory/catalog", { cwd: root });
        assert.equal(protocol.memoryCatalogResponseSchema.safeParse(result).success, true);
        const body = await rpc("memory/read", { id: card.id });
        assert.equal(protocol.memoryReadResponseSchema.safeParse(body).success, true);
        assert.equal(protocol.memoryReadResponseSchema.safeParse(null).success, true);
        const old = {
          protocolVersion: "0.4",
          serverVersion: "fixture",
          instanceId: "fixture",
          capabilities: [...protocol.HISTORY_CAPABILITIES],
        };
        assert.equal(protocol.initializeV4ResponseSchema.safeParse(old).success, true);
        assert.equal(
          protocol.initializeV4ResponseSchema.safeParse({
            ...old,
            capabilities: [...old.capabilities, "memory/catalog"],
          }).success,
          false,
        );
        for (const capabilities of [
          protocol.CAPABILITIES,
          protocol.ATTACH_CAPABILITIES,
          protocol.SHUTDOWN_CAPABILITIES,
          protocol.HISTORY_CAPABILITIES,
        ]) {
          assert.ok(
            !capabilities.includes("memory/catalog") && !capabilities.includes("memory/read"),
          );
        }
        assert.equal(
          protocol.initializeV5ResponseSchema.safeParse({
            ...old,
            protocolVersion: "0.5",
            capabilities: [...protocol.MEMORY_CAPABILITIES],
          }).success,
          true,
        );
        assert.ok(
          protocol.MEMORY_CAPABILITIES.includes("memory/catalog") &&
            protocol.MEMORY_CAPABILITIES.includes("memory/read"),
        );
        const [clientSource, connectionSource, sdkSource, uiSource] = await Promise.all([
          readFile(new URL("client.ts", api), "utf8"),
          readFile(new URL("connection.ts", api), "utf8"),
          readFile(new URL("../../packages/sdk/src/index.ts", import.meta.url), "utf8"),
          readFile(new URL("../../packages/ui/src/index.ts", import.meta.url), "utf8"),
        ]);
        for (const name of ["memory/catalog", "memory/read"])
          assert.ok(clientSource.includes(name));
        assert.match(clientSource, /initializeV5ResponseSchema/);
        assert.match(clientSource, /MEMORY_PROTOCOL_VERSION/);
        assert.match(connectionSource, /MEMORY_PROTOCOL_VERSION/);
        assert.match(connectionSource, /initializeV5ResponseSchema|MEMORY_CAPABILITIES/);
        assert.match(sdkSource, /^\s*export\s*\{\s*\};?\s*$/);
        assert.match(uiSource, /^\s*export\s*\{\s*\};?\s*$/);
      }),
  );
});
