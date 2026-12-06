import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

const { faults, calls } = await import("./fixtures/session-read-fixture-loader.mjs");
const { SessionManager } = await import("../../packages/core/src/ant/session.ts");
const { ConfigError } = await import("../../packages/core/src/model/types.ts");
const raw = '{"role":"user","content":"保存的问题"}\n{"role":"assistant","content":"保存的答案"}\n';
function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function waitFor(ready) {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "Controlled read was not entered");
    await tick();
  }
}
async function fixture(t, run) {
  const root = await mkdtemp(join(tmpdir(), "codant-ddd11-read-"));
  const dir = join(root, "sessions");
  const previous = process.env.CODANT_DATA_DIR;
  const managers = [];
  let configReads = 0;
  const make = () => {
    const manager = new SessionManager({
      bus: {},
      hooks: { emit: async () => undefined },
      modelClient: {
        readProjectDocConfig: async () => {
          configReads++;
          return {};
        },
      },
    });
    managers.push(manager);
    return manager;
  };
  const save = async (id, content = raw) => {
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${id}.jsonl`);
    await writeFile(path, content, { flag: "wx" });
    return path;
  };
  faults.clear();
  calls.length = 0;
  process.env.CODANT_DATA_DIR = root;
  try {
    await run({ root, dir, save, make, configReads: () => configReads });
  } finally {
    try {
      await Promise.all(managers.map((manager) => manager.drain()));
    } finally {
      faults.clear();
      if (previous === undefined) delete process.env.CODANT_DATA_DIR;
      else process.env.CODANT_DATA_DIR = previous;
      t.diagnostic(`Preserved fixture: ${root}`);
    }
  }
}
function failure(code) {
  return Object.assign(new Error(`fixture ${code}`), { code });
}
async function rejected(operation, pattern, cause) {
  await assert.rejects(operation, (error) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, pattern);
    if (cause !== undefined) assert.equal(error.cause, cause);
    return true;
  });
}

test("list and default resume agree on activity order, stable ties and ordinary files", async (t) => {
  await fixture(t, async ({ root, dir, save, make }) => {
    const a = await save("chat-a"),
      z = await save("chat-z");
    await save("chat.arc-1");
    await mkdir(join(dir, "chat-directory.jsonl"));
    await utimes(a, 2000, 2000);
    await utimes(z, 1000, 1000);
    const manager = make();
    assert.deepEqual(
      (await manager.listSaved()).map((row) => row.id),
      ["chat-a", "chat-z"],
    );
    assert.equal((await manager.resume(undefined, root)).id, "chat-a");
    await utimes(z, 2000, 2000);
    const tied = make();
    assert.deepEqual(
      (await tied.listSaved()).map((row) => row.id),
      ["chat-z", "chat-a"],
    );
    assert.equal((await tied.resume(undefined, root)).id, "chat-z");
    assert.equal(await readFile(a, "utf8"), raw);
    assert.equal(await readFile(z, "utf8"), raw);
  });
});
test("missing directory is empty but a directory path occupied by a file is an IO failure", async (t) => {
  await fixture(t, async ({ root, dir, make, configReads }) => {
    const manager = make();
    assert.deepEqual(await manager.listSaved(), []);
    await rejected(manager.resume(undefined, root), /没有可恢复|尚无保存/);
    await writeFile(dir, "fixture directory conflict", { flag: "wx" });
    await rejected(manager.listSaved(), /ENOTDIR/);
    await rejected(manager.resume(undefined, root), /ENOTDIR/);
    assert.equal(configReads(), 0);
    assert.deepEqual(manager.list(), []);
    assert.equal(await readFile(dir, "utf8"), "fixture directory conflict");
  });
});
for (const method of ["opendir", "lstat", "readFile"]) {
  test(`${method} IO failure retains cause and never becomes empty history or another resume`, async (t) => {
    await fixture(t, async ({ root, dir, save, make, configReads }) => {
      const path = await save("chat-a");
      const older = await save("chat-b");
      await utimes(path, 2000, 2000);
      await utimes(older, 1000, 1000);
      const target = method === "opendir" ? dir : path;
      const cause = failure(method === "readFile" ? "EACCES" : "EIO");
      const key = `${method}:${target}`;
      faults.set(key, cause);
      if (method === "readFile") faults.set(`readChunk:${target}`, cause);
      const manager = make();
      await rejected(manager.listSaved(), new RegExp(cause.code), cause);
      if (method === "opendir") {
        // A selected ID owns direct preparation; unrelated directory listing is unnecessary.
        assert.equal((await manager.resume("chat-a", root)).id, "chat-a");
        await manager.exit("chat-a");
      } else await rejected(manager.resume("chat-a", root), new RegExp(cause.code), cause);
      await rejected(manager.resume(undefined, root), new RegExp(cause.code), cause);
      assert.ok(calls.includes(key));
      assert.equal(configReads(), method === "opendir" ? 1 : 0);
      assert.deepEqual(manager.list(), []);
      assert.equal(await readFile(path, "utf8"), raw);
    });
  });
}
for (const method of ["lstat", "readFile"]) {
  test(`${method} ENOENT skips only that list row and explicit resume reports missing`, async (t) => {
    await fixture(t, async ({ root, save, make, configReads }) => {
      const path = await save("chat-a");
      await save("chat-b");
      faults.set(`${method}:${path}`, failure("ENOENT"));
      if (method === "readFile") faults.set(`readChunk:${path}`, failure("ENOENT"));
      const manager = make();
      assert.deepEqual(
        (await manager.listSaved()).map((row) => row.id),
        ["chat-b"],
      );
      await rejected(manager.resume("chat-a", root), /会话不存在/);
      assert.ok(calls.includes(`${method}:${path}`));
      assert.equal(configReads(), 0);
      assert.deepEqual(manager.list(), []);
      assert.equal(await readFile(path, "utf8"), raw); // Disappearance is injected, never performed.
    });
  });
}
for (const [name, content, pattern] of [
  ["empty", "", /没有可恢复|会话为空/],
  ["blank", "\n  \n", /没有可恢复|会话为空/],
  ["invalid JSON", "{broken\n", /损坏|不受支持/],
  ["unknown role", '{"role":"unknown","content":"bad"}\n', /损坏|不受支持/],
  ["invalid content", '{"role":"user","content":12}\n', /损坏|不受支持/],
]) {
  test(`${name} is classified before session setup and does not change original bytes`, async (t) => {
    await fixture(t, async ({ root, save, make, configReads }) => {
      const path = await save("chat-a", content),
        before = await readFile(path);
      const manager = make();
      await rejected(manager.resume("chat-a", root), pattern);
      assert.equal(configReads(), 0);
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(await readFile(path), before);
    });
  });
}
test("valid records mixed with bad lines restore without repairing the raw file", async (t) => {
  await fixture(t, async ({ root, save, make }) => {
    const path = await save("chat-a", `{broken\n${raw}{"role":"user","content":"torn`);
    const before = await readFile(path),
      manager = make();
    assert.deepEqual(
      (await manager.resume("chat-a", root)).history.map((item) => item.content),
      ["保存的问题", "保存的答案"],
    );
    assert.deepEqual(await readFile(path), before);
  });
});
test("exit waits for an accepted explicit restore's actual file preparation", async (t) => {
  await fixture(t, async ({ root, save, make }) => {
    const path = await save("chat-a"),
      before = await readFile(path);
    const entered = gate(),
      release = gate(),
      manager = make();
    faults.set(`lstat:${path}`, async (...args) => {
      entered.resolve();
      await release.promise;
      return lstat(...args);
    });
    const restoring = manager.resume("chat-a", root);
    let done = false;
    let exiting;
    try {
      await waitFor(() => calls.includes(`lstat:${path}`));
      await entered.promise;
      exiting = manager.exit("chat-a").then(() => {
        done = true;
      });
      await tick();
      assert.equal(done, false);
    } finally {
      release.resolve();
      await Promise.allSettled([restoring, exiting]);
    }
    await restoring;
    await exiting;
    assert.deepEqual(manager.list(), []);
    assert.equal(manager.activeTurns, 0);
    assert.deepEqual(await readFile(path), before);
  });
});
test("drain waits for serial catalog IO and no session revives after stop", async (t) => {
  await fixture(t, async ({ root, save, make, configReads }) => {
    const a = await save("chat-a"),
      b = await save("chat-b"),
      before = await readFile(a);
    const entered = gate(),
      release = gate(),
      manager = make();
    const hold = async (...args) => {
      entered.resolve();
      await release.promise;
      return lstat(...args);
    };
    faults.set(`lstat:${a}`, hold);
    faults.set(`stat:${a}`, hold);
    const restoring = manager.resume(undefined, root).catch((error) => error);
    let done = false;
    let draining;
    try {
      await waitFor(() => calls.includes(`lstat:${a}`) || calls.includes(`stat:${a}`));
      await entered.promise;
      draining = manager.drain().then(() => {
        done = true;
      });
      await tick();
      assert.equal(done, false);
      assert.ok(!calls.includes(`lstat:${b}`) && !calls.includes(`stat:${b}`));
    } finally {
      release.resolve();
      await Promise.allSettled([restoring, draining]);
    }
    assert.match((await restoring).message, /stopped/);
    await draining;
    assert.equal(configReads(), 0);
    assert.deepEqual(manager.list(), []);
    assert.equal(manager.activeTurns, 0);
    assert.deepEqual(await readFile(a), before);
  });
});
