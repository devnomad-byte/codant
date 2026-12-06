import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

const { faults, calls } = await import("./fixtures/session-read-fixture-loader.mjs");
const { SessionManager } = await import("../../packages/core/src/ant/session.ts");
const { ConfigError } = await import("../../packages/core/src/model/types.ts");
async function waitFor(ready) {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "Controlled directory read was not entered");
    await tick();
  }
}
async function fixture(t, run) {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-ddd11-cwd-"));
  const workspace = join(root, "workspace"),
    dir = join(root, "sessions");
  await fs.mkdir(workspace);
  await fs.mkdir(dir);
  const path = join(dir, "saved.jsonl");
  const raw = Buffer.from(
    [
      JSON.stringify({ role: "user", content: "历史问题" }),
      JSON.stringify({
        role: "assistant",
        content: "历史答案",
        toolCalls: [
          {
            callId: "old-call",
            name: "read_file",
            arguments: JSON.stringify({ path: join(root, "historical-file.ts") }),
          },
        ],
      }),
      JSON.stringify({
        role: "tool",
        toolCallId: "old-call",
        name: "read_file",
        content: "旧结果",
      }),
      "",
    ].join("\n"),
  );
  await fs.writeFile(path, raw, { flag: "wx" });
  const previous = process.env.CODANT_DATA_DIR,
    managers = [];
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
  faults.clear();
  calls.length = 0;
  process.env.CODANT_DATA_DIR = root;
  try {
    await run({ root, workspace, path, raw, make, configReads: () => configReads });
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
async function rejected(operation, pattern, cause) {
  await assert.rejects(operation, (error) => {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, pattern);
    if (cause !== undefined) assert.equal(error.cause, cause);
    return true;
  });
}

for (const target of ["saved", undefined]) {
  test(`resume ${target ?? "latest"} uses canonical host directory and ignores history tool paths`, async (t) => {
    await fixture(t, async ({ workspace, path, raw, make }) => {
      const cwd = `${workspace}${sep}..${sep}workspace`;
      const session = await make().resume(target, cwd);
      assert.equal(session.workspaceRoot, await fs.realpath(workspace));
      assert.equal(session.id, "saved");
      assert.deepEqual(await fs.readFile(path), raw);
    });
  });
}
for (const cwd of [undefined, "", "relative-project"]) {
  test(`resume refuses missing or relative host directory: ${String(cwd)}`, async (t) => {
    await fixture(t, async ({ make, path, raw, configReads }) => {
      const manager = make();
      await rejected(manager.resume("saved", cwd), /工作目录.*绝对路径/);
      assert.equal(configReads(), 0);
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(await fs.readFile(path), raw);
    });
  });
}
for (const kind of ["file", "missing"]) {
  test(`resume rejects a ${kind} host directory`, async (t) => {
    await fixture(t, async ({ root, path, raw, make, configReads }) => {
      const manager = make(),
        cwd = kind === "file" ? path : join(root, "absent");
      await rejected(manager.resume("saved", cwd), kind === "file" ? /不是目录/ : /ENOENT/);
      assert.equal(configReads(), 0);
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(await fs.readFile(path), raw);
    });
  });
}
for (const method of ["realpath", "stat"]) {
  test(`${method} failure retains cause and does not load history or start`, async (t) => {
    await fixture(t, async ({ workspace, path, raw, make, configReads }) => {
      const cause = Object.assign(new Error("fixture EACCES"), { code: "EACCES" });
      const canonical = await fs.realpath(workspace);
      faults.set(`${method}:${method === "realpath" ? workspace : canonical}`, cause);
      const manager = make();
      await rejected(manager.resume("saved", workspace), /EACCES/, cause);
      assert.equal(configReads(), 0);
      assert.ok(!calls.includes(`readFile:${path}`));
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(await fs.readFile(path), raw);
    });
  });
  for (const action of ["exit", "drain"]) {
    test(`${action} waits for actual ${method} and prevents late revival after stop`, async (t) => {
      await fixture(t, async ({ workspace, path, raw, make, configReads }) => {
        const canonical = await fs.realpath(workspace);
        let entered = false,
          release;
        const pending = new Promise((resolve) => {
          release = resolve;
        });
        faults.set(
          `${method}:${method === "realpath" ? workspace : canonical}`,
          async (...args) => {
            entered = true;
            await pending;
            return fs[method](...args);
          },
        );
        const manager = make();
        const restoring = manager.resume("saved", workspace).catch((error) => error);
        let settled = false,
          ending;
        try {
          await waitFor(() => entered);
          ending = (action === "exit" ? manager.exit("saved") : manager.drain()).then(() => {
            settled = true;
          });
          await tick();
          assert.equal(settled, false);
        } finally {
          release();
          await Promise.allSettled([restoring, ending]);
        }
        const outcome = await restoring;
        if (action === "drain") {
          assert.match(outcome.message, /stopped/);
          assert.equal(configReads(), 0);
          assert.ok(!calls.includes(`readFile:${path}`));
        } else assert.equal(outcome.id, "saved");
        await ending;
        assert.deepEqual(manager.list(), []);
        assert.equal(manager.activeTurns, 0);
        assert.deepEqual(await fs.readFile(path), raw);
      });
    });
  }
}
