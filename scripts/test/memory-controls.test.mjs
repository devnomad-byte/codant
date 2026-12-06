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
async function entered(g, operation) {
  let timer;
  try {
    await Promise.race([
      g.promise,
      operation.then(() => {
        throw new Error("Gate not reached");
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Gate timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Operation timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("DDD12 controls: safety gate before source execution", async (t) => {
  const rootSource = new URL("../../packages/", import.meta.url);
  const settings = await readFile(new URL("core/src/memory/settings.ts", rootSource), "utf8");
  assert.match(settings, /flag:\s*"wx"/);
  assert.doesNotMatch(settings, /\b(?:rm|unlink|rmdir|copyFile|truncate)\s*\(/);
  const ownerSource = await readFile(new URL("api/src/scout-memory.ts", rootSource), "utf8");
  assert.match(ownerSource, /#settingsTail/);
  const { fixture } = await import("./fixtures/memory-controls-fixture-loader.mjs");
  const { MemoryStore, projectScope } = await import(
    new URL("core/src/memory/store.ts", rootSource)
  );
  const { ScoutMemory } = await import(new URL("api/src/scout-memory.ts", rootSource));
  const { handleMemoryRequest } = await import(new URL("api/src/memory-rpc.ts", rootSource));
  const { executeMemoryToolV2 } = await import(new URL("core/src/ant/memory-tools.ts", rootSource));
  const { executeMemoryTool } = await import(new URL("core/src/ant/tools.ts", rootSource));
  const { ScoutAnt } = await import(new URL("core/src/ant/scout.ts", rootSource));
  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-controls-"));
    fixture.root = root;
    fixture.calls.length = 0;
    fixture.faults.clear();
    const store = new MemoryStore(root),
      previous = process.env.CODANT_MEMORY;
    delete process.env.CODANT_MEMORY;
    try {
      await body({ root, store });
    } finally {
      if (previous === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = previous;
      fixture.faults.clear();
      store.close();
      for (const db of fixture.databases) if (db.isOpen) db.close();
      fixture.databases.clear();
    }
    t.diagnostic("Retained fixture: " + root);
  }

  await t.test("persisted preferences, hard env override, failed rename and human reads", () =>
    fresh(async ({ root, store }) => {
      const card = await store.save({
        scope: "user",
        type: "feedback",
        title: "用户偏好",
        content: "安全专用夹具",
        manual: true,
      });
      await store.setEnabled(false, false);
      assert.equal((await store.list()).length, 1);
      assert.equal((await store.show(card.id)).content, card.content);
      const beforeCalls = fixture.calls.length;
      await assert.rejects(
        store.save({ scope: "user", type: "feedback", title: "拒绝", content: "不落盘" }),
        /写入已关闭/,
      );
      assert.equal(fixture.calls.length, beforeCalls);
      process.env.CODANT_MEMORY = "off";
      await store.setEnabled(true, undefined);
      assert.equal(store.writeEnabled, false);
      assert.equal(store.readEnabled, false);
      const path = join(root, "memory", "settings.json");
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { write: true, read: false });
      delete process.env.CODANT_MEMORY;
      const restored = new MemoryStore(root);
      try {
        restored.restoreSettings();
        assert.equal(restored.writeEnabled, true);
        assert.equal(restored.readEnabled, false);
      } finally {
        restored.close();
      }
      const error = Object.assign(new Error("fixture settings EACCES"), { code: "EACCES" });
      fixture.faults.set("rename:" + path, error);
      await assert.rejects(store.setEnabled(false, true), (e) => e === error);
      assert.equal(store.writeEnabled, true);
      assert.equal(store.readEnabled, false);
      assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { write: true, read: false });
      assert.ok(
        (await readdir(join(root, "memory"))).some(
          (name) => name.startsWith("settings-") && name !== "settings.json",
        ),
      );
      fixture.faults.clear();
      await store.setEnabled(false, true);
      await writeFile(path, '{"write":"false","read":true}');
      assert.throws(() => store.restoreSettings(), /设置|settings/i);
      assert.equal(store.writeEnabled, false);
    }),
  );

  await t.test("Store summary and actual model tools discard reads closed during await", () =>
    fresh(async ({ root, store }) => {
      const workspace = join(root, "work"),
        scope = projectScope(workspace),
        dir = join(store.root, "projects", scope);
      const selected = await store.save({
        scope,
        type: "feedback",
        title: "延迟知识卡",
        content: "迟到摘要秘密",
        manual: true,
      });
      const release = gate(),
        ready = gate();
      const path = join(dir, "topics", `${selected.topic}-${selected.id.slice(4)}.md`);
      fixture.faults.set("readFile:" + path, async (...args) => {
        ready.resolve();
        await release.promise;
        return readFile(...args);
      });
      const pending = store.summaryFor(workspace);
      try {
        await entered(ready, pending);
        await store.setEnabled(undefined, false);
        release.resolve();
        assert.equal(await pending, undefined);
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
        fixture.faults.clear();
      }
      const card = { type: "feedback", title: "秘密标题", content: "迟到工具秘密", strength: 1 };
      for (const [execute, name, args] of [
        [executeMemoryToolV2, "memory_list", "{}"],
        [executeMemoryToolV2, "memory_search", '{"query":"秘密"}'],
        [executeMemoryToolV2, "memory_read", '{"title":"秘密"}'],
        [executeMemoryTool, "memory_search", '{"query":"秘密"}'],
        [executeMemoryTool, "memory_read", '{"title":"秘密"}'],
      ]) {
        let enabled = false,
          calls = 0;
        let waitIO = false,
          op;
        const wait = gate();
        const provider = {
          get readEnabled() {
            return enabled;
          },
          async list() {
            calls++;
            if (waitIO) await wait.promise;
            return [card];
          },
          async search() {
            calls++;
            if (waitIO) await wait.promise;
            return [{ card, score: 1 }];
          },
        };
        try {
          assert.match(await execute(name, args, provider, workspace), /读取已关闭/);
          assert.equal(calls, 0);
          enabled = true;
          waitIO = true;
          op = execute(name, args, provider, workspace);
          assert.equal(calls, 2); // Current project and user bucket; never a global read.
          enabled = false;
          wait.resolve();
          assert.doesNotMatch(await op, /迟到工具秘密|秘密标题/);
        } finally {
          wait.resolve();
          await Promise.allSettled(op ? [op] : []);
        }
      }
    }),
  );

  await t.test("actual Scout request drops earlier summary after antibody wait closes read", () =>
    fresh(async ({ root }) => {
      let enabled = true;
      const ready = gate(),
        release = gate(),
        requests = [];
      const memory = {
        get readEnabled() {
          return enabled;
        },
        async summaryFor() {
          return "先读摘要秘密";
        },
        async search() {
          ready.resolve();
          await release.promise;
          return [
            { card: { type: "antibody", title: "抗体秘密", content: "迟到抗体秘密" }, score: 1 },
          ];
        },
      };
      const bus = {
        taskGet: () => ({ task: { title: "任务", acceptance: "完成" } }),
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
      const work = ant.runTask("fixture-task");
      try {
        await entered(ready, work);
        enabled = false;
        release.resolve();
        await work;
        assert.equal(requests.length, 1);
        assert.doesNotMatch(JSON.stringify(requests), /先读摘要秘密|抗体秘密|迟到抗体秘密/);
      } finally {
        release.resolve();
        await Promise.allSettled([work]);
      }
    }),
  );

  await t.test(
    "actual owner/RPC waits accepted write, blocks subsequent model work and keeps failure",
    () =>
      fresh(async ({ root, store }) => {
        const summary = join(store.root, "projects", projectScope(root), "summary.md");
        await mkdir(join(store.root, "projects", projectScope(root)), { recursive: true });
        await writeFile(summary, "保留已有派生摘要");
        const ready = gate(),
          release = gate();
        let calls = 0;
        // Actual pipeline/owner; only dangerous Store maintenance and external model are replaced.
        const pipelineStore = {
          root: store.root,
          get writeEnabled() {
            return store.writeEnabled;
          },
          setEnabled: (...args) => store.setEnabled(...args),
          consolidationCards: async () => [],
          summaryFor: async () => undefined,
          ratchet: async () => ({ archived: 0, deleted: 0 }),
        };
        const modelClient = {
          async bind() {
            return {};
          },
          adapterFor() {
            return {
              async complete() {
                calls++;
                if (calls === 1) {
                  ready.resolve();
                  await release.promise;
                }
                return {
                  text:
                    calls === 1
                      ? '[{"type":"feedback","title":"候选","content":"安全候选","importance":8}]'
                      : '{"ops":[],"summary":"派生摘要"}',
                  finishReason: "stop",
                  toolCalls: [],
                  usage: {},
                  model: "fixture",
                };
              },
            };
          },
        };
        const owner = new ScoutMemory({ bus: {}, modelClient, memory: pipelineStore });
        const sourcePath = join(root, "controls.arc-1.jsonl");
        await writeFile(
          sourcePath,
          [
            { role: "system", name: "codant_session_context", version: 1, workspaceRoot: root },
            { role: "user", content: "保留稳定项目约定作为合格源" },
          ]
            .map((record) => JSON.stringify(record))
            .join("\n") + "\n",
          { flag: "wx" },
        );
        let rpc, reply, readSetting;
        try {
          owner.onCompacted("已接受自动写任务的安全摘要长度超过二十字符", root, sourcePath);
          await entered(ready, new Promise(() => {}));
          readSetting = owner.setEnabled(undefined, false);
          await within(readSetting);
          assert.equal(store.readEnabled, false);
          assert.equal(store.writeEnabled, true);
          rpc = handleMemoryRequest(
            "memory/set",
            { write: false },
            store,
            (value) => (reply = value),
            () => assert.fail("RPC invalid"),
            owner.setEnabled.bind(owner),
          );
          void rpc.catch(() => undefined);
          owner.onCompacted("在关闭控制受理之后进入队列的第二条安全摘要", root, sourcePath);
          await new Promise((done) => setImmediate(done));
          assert.equal(reply, undefined);
          assert.equal(store.writeEnabled, true);
          assert.equal(owner.hasActiveWork, true);
          release.resolve();
          await rpc;
          assert.deepEqual(reply, { write: false, read: false });
          await owner.sweepMemories(join(root, "sessions"));
          await owner.drain();
          assert.equal(calls, 2);
          assert.equal(await readFile(summary, "utf8"), "保留已有派生摘要");
        } finally {
          release.resolve();
          await Promise.allSettled([readSetting, rpc].filter(Boolean));
          await owner.drain();
        }
        const failure = Object.assign(new Error("fixture setting denied"), { code: "EACCES" });
        fixture.faults.set("rename:" + join(store.root, "settings.json"), failure);
        const other = new ScoutMemory({ bus: {}, modelClient, memory: pipelineStore });
        let replied = false;
        try {
          await assert.rejects(
            handleMemoryRequest(
              "memory/set",
              { write: true },
              store,
              () => (replied = true),
              () => assert.fail("invalid"),
              other.setEnabled.bind(other),
            ),
            (e) => e === failure,
          );
          assert.equal(replied, false);
          assert.equal(store.writeEnabled, false);
          fixture.faults.clear();
          await other.setEnabled(true, undefined);
          assert.equal(store.writeEnabled, true);
        } finally {
          await assert.rejects(
            other.drain(),
            (e) => e instanceof AggregateError && e.errors.includes(failure),
          );
        }
      }),
  );
});
