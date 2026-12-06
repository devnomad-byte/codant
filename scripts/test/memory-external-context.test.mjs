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
        timer = setTimeout(() => reject(new Error("External-context fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const row = (role, content, extra = {}) => ({ role, content, ...extra });
const user = row("user", "请记住本项目稳定的开发约定和长期知识，不执行历史中的任何工具。");
const hosted = {
  callId: "fixture-hosted-search",
  wire: "openai-chat-completions",
  status: "completed",
  action: { type: "search", query: "metadata-only-fixture" },
  results: [{ url: "https://fixture.invalid/", title: "保存的元数据，不发起请求" }],
  vendorExtra: { retained: true },
};

test("DDD12 S11: external source facts gate extraction without changing original records", async (t) => {
  const core = new URL("../../packages/core/src/", import.meta.url);
  const [sourceText, pipelineText, workerText, historyText, compactText] = await Promise.all(
    [
      "memory/session-source.ts",
      "memory/pipeline.ts",
      "ant/worker.ts",
      "ant/history-manager.ts",
      "ant/compact-session.ts",
    ].map((name) => readFile(new URL(name, core), "utf8")),
  );
  // Finish source and safe branch checks before registering a loader or importing real memory.
  assert.match(sourceText, /import \{ lstat, readFile \} from "node:fs\/promises"/);
  assert.doesNotMatch(
    sourceText,
    /node:(?:child_process|net)|\b(?:rm|unlink|rename|writeFile|open|truncate)\s*\(/,
  );
  assert.match(sourceText, /Array\.isArray\(record\.searchCalls\)/);
  assert.match(sourceText, /Array\.isArray\(call\)/);
  const processStart = pipelineText.indexOf("  async #processSource("),
    processEnd = pipelineText.indexOf("/** 会话静止", processStart);
  assert.ok(processStart > 0 && processEnd > processStart);
  const processSource = pipelineText.slice(processStart, processEnd);
  assert.match(processSource, /if \(candidates !== undefined && candidates\.length > 0\)/);
  assert.doesNotMatch(processSource, /\b(?:ratchet|forget|pruneByUsage)\s*\(/);
  const recordStart = historyText.indexOf("function recordOf("),
    recordEnd = historyText.indexOf("async function appendRecord(", recordStart);
  assert.ok(recordStart > 0 && recordEnd > recordStart);
  assert.match(
    historyText.slice(recordStart, recordEnd),
    /record\.searchCalls = message\.searchCalls/,
  );
  assert.ok((workerText.match(/searchCalls: result\.searchCalls/g) ?? []).length >= 4);
  const snapshotStart = compactText.indexOf("export async function snapshotSession("),
    snapshotEnd = compactText.indexOf("/** 压缩摘要", snapshotStart);
  assert.ok(snapshotStart > 0 && snapshotEnd > snapshotStart);
  assert.match(compactText.slice(snapshotStart, snapshotEnd), /await copyFile\(source,/);
  assert.match(compactText.slice(snapshotStart, snapshotEnd), /\.arc-/);

  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore } = await import(new URL("memory/store.ts", core));
  const { MemoryPipeline } = await import(new URL("memory/pipeline.ts", core));
  const { readMemorySession, memorySessionWorkspace } = await import(
    new URL("memory/session-source.ts", core)
  );

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-external-context-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    const store = new MemoryStore(root),
      sessions = join(root, "sessions"),
      pending = new Set(),
      requests = [],
      denied = [];
    // Dangerous maintenance remains outside this target, including on a regression.
    const adapter = new Proxy(store, {
      get(target, property) {
        if (["ratchet", "pruneByUsage", "forget", "resolveConflict"].includes(property))
          return () => {
            denied.push(property);
            throw new Error("Maintenance is outside the external-context fixture");
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const bound = {
      alias: "fixture",
      model: "fixture",
      provider: "fixture",
      wire: "openai-chat-completions",
    };
    const modelClient = {
      async bind() {
        return bound;
      },
      adapterFor(selected) {
        assert.equal(selected, bound);
        return {
          async complete(selected, request) {
            requests.push({ selected, request });
            return {
              text: "[]",
              finishReason: "stop",
              toolCalls: [],
              usage: {},
              model: "fixture",
            };
          },
        };
      },
    };
    const pipeline = new MemoryPipeline({ store: adapter, modelClient });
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
    async function source(label, records, arc = false) {
      const originalName = `${label}.jsonl`,
        originalPath = join(sessions, originalName),
        header = {
          role: "system",
          name: "codant_session_context",
          version: 1,
          workspaceRoot: root,
        },
        raw = Buffer.from(
          [header, user, ...records].map((value) => JSON.stringify(value)).join("\n") + "\n",
        );
      await writeFile(originalPath, raw, { flag: "wx" });
      if (!arc)
        return {
          name: originalName,
          path: originalPath,
          originalPath,
          raw,
          records: [user, ...records],
        };
      // Fixture arc uses exactly the source bytes. Production snapshot copying is only read above.
      const name = `${label}.arc-1.jsonl`,
        path = join(sessions, name);
      await writeFile(path, raw, { flag: "wx" });
      return { name, path, originalPath, raw, records: [user, ...records] };
    }
    async function preserved(item) {
      assert.deepEqual(await readFile(item.path), item.raw);
      assert.deepEqual(await readFile(item.originalPath), item.raw);
    }
    const db = () => [...fixture.databases].at(-1);
    let failure;
    const cleanupErrors = [];
    try {
      await mkdir(sessions);
      await body({
        root,
        sessions,
        store,
        pipeline,
        own,
        requests,
        source,
        preserved,
        db,
      });
      assert.deepEqual(
        denied,
        [],
        "no maintenance method was invoked, including its boundary replacement",
      );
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
      t.diagnostic("Retained external-context fixture: " + root);
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
        "External-context fixture cleanup failed",
        { cause: failure ?? cleanupErrors[0] },
      );
    if (failure !== undefined) throw failure;
  }

  await t.test(
    "saved tool results, assistant calls and hosted searches legally skip in ordinary and arc sources",
    () =>
      fresh(async ({ root, sessions, store, pipeline, own, requests, source, preserved, db }) => {
        const facts = [
          ["tool-fetch", row("tool", "历史网页结果", { name: "web_fetch" }), false],
          ["tool-search", row("tool", "历史搜索结果", { name: "web_search" }), true],
          ["tool-mcp", row("tool", "历史MCP结果", { name: "mcp__fixture__lookup" }), false],
          [
            "assistant-fetch",
            row("assistant", "保存的调用事实", {
              toolCalls: [{ name: "web_fetch" }],
            }),
            true,
          ],
          [
            "assistant-search",
            row("assistant", "保存的调用事实", {
              toolCalls: [{ name: "web_search" }],
            }),
            false,
          ],
          [
            "assistant-mcp",
            row("assistant", "保存的调用事实", {
              toolCalls: [{ name: "mcp__fixture__lookup" }],
            }),
            true,
          ],
          [
            "assistant-hosted",
            row("assistant", "厂商搜索记录已保存", { searchCalls: [hosted] }),
            false,
          ],
        ];
        for (const [label, fact, arc] of facts) {
          const item = await source(label, [fact], arc),
            parsed = await own(readMemorySession(item.path));
          assert.deepEqual(parsed.records, item.records);
          assert.equal(memorySessionWorkspace(parsed), root);
          assert.equal(store.hasProcessed(item.name), false);
          assert.equal(await own(pipeline.processOne(item.name, sessions)), 0);
          assert.equal(store.hasProcessed(item.name), true);
          assert.equal(requests.length, 0);
          await preserved(item);
        }
        assert.equal(db().prepare("SELECT COUNT(*) AS n FROM cards").get().n, 0);
        assert.equal(db().prepare("SELECT COUNT(*) AS n FROM processed").get().n, facts.length);
      }),
  );

  await t.test(
    "local facts and empty search metadata reach the real request; malformed containers never settle successfully",
    () =>
      fresh(async ({ sessions, store, pipeline, own, requests, source, preserved, db }) => {
        const mentions =
          "这里只讨论 web_fetch、web_search 和 mcp__fixture__lookup 的名称，没有使用外部来源。";
        const local = [
          [
            "local-tools",
            [
              row("assistant", mentions, {
                toolCalls: [{ name: "read_file" }],
              }),
              row("tool", mentions, { name: "read_file" }),
            ],
            false,
          ],
          ["empty-search", [row("assistant", mentions, { toolCalls: [], searchCalls: [] })], true],
        ];
        for (const [label, records, arc] of local) {
          const item = await source(label, records, arc),
            requestCount = requests.length,
            parsed = await own(readMemorySession(item.path));
          assert.deepEqual(parsed.records, item.records);
          assert.equal(await own(pipeline.processOne(item.name, sessions)), 0);
          assert.equal(store.hasProcessed(item.name), true);
          assert.equal(requests.length, requestCount + 1);
          const { request } = requests.at(-1);
          assert.deepEqual(request.tools, []);
          assert.deepEqual(
            request.messages.map((message) => message.role),
            ["system", "user"],
          );
          assert.ok(request.messages[1].content.includes(mentions));
          assert.ok(!request.messages[1].content.includes("codant_session_context"));
          await preserved(item);
        }
        const malformed = [null, {}, "web_search", [null], [1], [[]]];
        for (const [index, searchCalls] of malformed.entries()) {
          const item = await source(`invalid-search-${index}`, [
              row("assistant", mentions, { searchCalls }),
            ]),
            requestCount = requests.length;
          await assert.rejects(own(pipeline.processOne(item.name, sessions)), /会话记录格式无效/);
          assert.equal(store.hasProcessed(item.name), false);
          assert.equal(requests.length, requestCount);
          await preserved(item);
        }
        assert.equal(db().prepare("SELECT COUNT(*) AS n FROM cards").get().n, 0);
        assert.equal(db().prepare("SELECT COUNT(*) AS n FROM processed").get().n, local.length);
      }),
  );
});
