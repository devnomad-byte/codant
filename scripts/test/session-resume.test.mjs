import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

// Register the audited dependency substitutions before loading production code.
await import("./fixtures/session-fixture-loader.mjs");
const { SessionManager } = await import("../../packages/core/src/ant/session.ts");
const row = (role, content, extra = {}) => JSON.stringify({ ts: 1, role, content, ...extra });
const original = `${row("user", "前序问题")}\n${row("assistant", "前序答案")}\n`;
const id = "chat-history";

function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Controlled operation was not admitted");
    await tick();
  }
}
async function fixture(t, raw, run) {
  const root = await mkdtemp(join(tmpdir(), "codant-ddd11-resume-"));
  const sessions = join(root, "sessions");
  await mkdir(sessions);
  const path = join(sessions, `${id}.jsonl`);
  await writeFile(path, raw, { flag: "wx" });
  const previous = process.env.CODANT_DATA_DIR;
  const managers = [];
  const make = (readProjectDocConfig = async () => ({})) => {
    const manager = new SessionManager({
      bus: {},
      modelClient: { readProjectDocConfig },
      hooks: { emit: async () => undefined },
    });
    managers.push(manager);
    return manager;
  };
  process.env.CODANT_DATA_DIR = root;
  try {
    await run({ root, make, path, sessions });
  } finally {
    try {
      await Promise.all(managers.map((manager) => manager.drain()));
    } finally {
      if (previous === undefined) delete process.env.CODANT_DATA_DIR;
      else process.env.CODANT_DATA_DIR = previous;
      t.diagnostic(`Preserved fixture: ${root}`);
    }
  }
}

for (const [name, raw] of [
  ["complete JSONL", original],
  ["valid final line without LF", original.trimEnd()],
  ["interrupted final line", original + '{"role":"user","content":'],
]) {
  test(`resume/send/restart preserves identity and ${name}`, async (t) => {
    await fixture(t, raw, async ({ root, make, path, sessions }) => {
      const manager = make();
      const session = await manager.resume(id, root);
      assert.equal(session.id, id);
      assert.deepEqual(
        session.history.map((message) => message.content),
        ["前序问题", "前序答案"],
      );
      assert.deepEqual(await readFile(path), Buffer.from(raw)); // Restore does not write.
      manager.retainedContextOf(id).recordApproval("read_file", "test-only", id);
      await manager.send(id, "后续问题");
      const after = await readFile(path);
      assert.deepEqual(after.subarray(0, Buffer.byteLength(raw)), Buffer.from(raw));
      const appended = after.subarray(Buffer.byteLength(raw)).toString("utf8");
      assert.equal(appended.startsWith("\n"), !raw.endsWith("\n"));
      assert.deepEqual(await readdir(sessions), [`${id}.jsonl`]);
      await manager.drain();
      const next = make();
      const resumed = await next.resume(id, root);
      assert.equal(resumed.id, id);
      assert.equal(next.getPermissionMode(id), "confirm");
      assert.equal(next.retainedContextOf(id).size, 0);
      assert.deepEqual(
        resumed.history.map((message) => message.content),
        ["前序问题", "前序答案", "后续问题", "测试回复"],
      );
      assert.equal(next.get(id).scout.readFileState.size, 0);
    });
  });
}

test("new sessions still get new identities and append to an empty file", async (t) => {
  await fixture(t, original, async ({ make, path, sessions }) => {
    const manager = make();
    const session = await manager.start(process.cwd());
    assert.notEqual(session.id, id);
    await manager.send(session.id, "新问题");
    assert.deepEqual(await readFile(path), Buffer.from(original));
    const raw = await readFile(join(sessions, `${session.id}.jsonl`), "utf8");
    assert.ok(raw.startsWith("{"));
    assert.deepEqual(
      raw
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).content),
      ["新问题", "测试回复"],
    );
  });
});

test("latest compact view restores without rewriting the raw prefix", async (t) => {
  const raw =
    original + row("user", "摘要", { compacted: true }) + "\n" + row("user", "压缩后问题") + "\n";
  await fixture(t, raw, async ({ root, make, path }) => {
    const manager = make();
    const session = await manager.resume(id, root);
    assert.equal(session.id, id);
    assert.equal(session.history.length, 2);
    assert.ok(session.history[0].content.includes("摘要"));
    assert.equal(session.history[1].content, "压缩后问题");
    assert.deepEqual(await readFile(path), Buffer.from(raw));
    await manager.send(id, "继续");
    assert.deepEqual((await readFile(path)).subarray(0, Buffer.byteLength(raw)), Buffer.from(raw));
    await manager.drain();
    const restored = await make().resume(id, root);
    assert.equal(restored.history.length, 4);
    assert.equal(restored.history.at(-2).content, "继续");
  });
});

test("concurrent restore admits one and does not replace the active entry", async (t) => {
  await fixture(t, original, async ({ root, make }) => {
    const entered = gate(),
      config = gate();
    const manager = make(() => {
      entered.resolve();
      return config.promise;
    });
    const first = manager.resume(id, root);
    await entered.promise;
    const second = manager.resume(id, root);
    try {
      await until(() => manager.activeTurns === 4);
    } finally {
      config.resolve({});
    }
    const results = await Promise.allSettled([first, second]);
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");
    assert.match(results[1].reason.message, /已在当前 daemon 中打开/);
    const entry = manager.get(id);
    await assert.rejects(manager.resume(id, root), /已在当前 daemon 中打开/);
    assert.equal(manager.get(id).session, entry.session);
    assert.equal(manager.get(id).scout, entry.scout);
    assert.equal(manager.activeTurns, 0);
  });
});

test("exit waits for a pending restore and leaves no active entry", async (t) => {
  await fixture(t, original, async ({ root, make }) => {
    const entered = gate(),
      config = gate();
    const manager = make(() => {
      entered.resolve();
      return config.promise;
    });
    const restoring = manager.resume(id, root);
    await entered.promise;
    const exiting = manager.exit(id);
    let done = false;
    void exiting.then(() => {
      done = true;
    });
    try {
      await tick();
      assert.equal(done, false);
    } finally {
      config.resolve({});
    }
    await Promise.all([restoring, exiting]);
    assert.equal(manager.get(id), undefined);
    assert.equal(manager.activeTurns, 0);
    assert.deepEqual(manager.list(), []);
  });
});

test("drain waits for the actual pending restore configuration read", async (t) => {
  await fixture(t, original, async ({ root, make }) => {
    const entered = gate(),
      config = gate();
    const manager = make(() => {
      entered.resolve();
      return config.promise;
    });
    const outcome = manager.resume(id, root).catch((error) => error);
    await entered.promise;
    let done = false;
    const draining = manager.drain().then(() => {
      done = true;
    });
    try {
      await tick();
      assert.equal(done, false);
    } finally {
      config.resolve({});
    }
    assert.match((await outcome).message, /stopped/);
    await draining;
    assert.equal(manager.activeTurns, 0);
    assert.deepEqual(manager.list(), []);
  });
});
