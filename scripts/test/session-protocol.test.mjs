import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";

const { fixtureState } = await import("./fixtures/session-protocol-fixture-loader.mjs");
const { SessionManager } = await import("../../packages/core/src/ant/session.ts");
const { acceptConnection } = await import("../../packages/api/src/connection.ts");
const { SessionEventRouter } = await import("../../packages/api/src/session-events.ts");
const { JsonLineDecoder } = await import("../../packages/api/src/framing.ts");
const protocol = await import("../../packages/api/src/protocol.ts");
async function bounded(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Fixture wait exceeded 3 seconds")), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function waitFor(ready) {
  const deadline = Date.now() + 3000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, "Expected notification was not received");
    await tick();
  }
}
class Peer {
  pending = new Map();
  notifications = [];
  nextId = 0;
  constructor(socket) {
    this.socket = socket;
    const decoder = new JsonLineDecoder();
    const failed = (error) => {
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      this.pending.clear();
    };
    socket.on("error", failed);
    socket.once("close", () => failed(new Error("Fixture connection closed")));
    socket.on("data", (chunk) => {
      try {
        for (const frame of decoder.push(chunk)) {
          const value = JSON.parse(frame),
            item = this.pending.get(value.id);
          if (item) {
            this.pending.delete(value.id);
            clearTimeout(item.timer);
            item.resolve(value);
          } else this.notifications.push(value);
        }
      } catch (error) {
        failed(error);
        socket.destroy();
      }
    });
  }
  call(method, params = {}) {
    const id = `fixture-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Fixture request timed out: ${method}`));
      }, 3000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
          (error) => {
            if (!error || !this.pending.has(id)) return;
            this.pending.delete(id);
            clearTimeout(timer);
            reject(error);
          },
        );
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
}
async function fixture(t, run, { runtime = true, shutdown = true } = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-ddd11-protocol-"));
  t.diagnostic(`Preserved fixture: ${root}`);
  const workspace = join(root, "workspace"),
    dir = join(root, "sessions");
  await fs.mkdir(workspace);
  await fs.mkdir(dir);
  const path = join(dir, "saved.jsonl");
  const raw = Buffer.from(
    '{"role":"user","content":"原始问题"}\n{"role":"assistant","content":"原始答案"}\n',
  );
  await fs.writeFile(path, raw, { flag: "wx" });
  const previous = process.env.CODANT_DATA_DIR,
    previousState = { ...fixtureState };
  process.env.CODANT_DATA_DIR = root;
  fixtureState.root = root;
  fixtureState.endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\codant-ddd11-protocol-${randomUUID()}`
      : join(root, "wire.sock");
  const owned = new Map(),
    resumes = [],
    router = new SessionEventRouter();
  const own = (socket) =>
    owned.set(socket, new Promise((resolve) => socket.once("close", resolve)));
  let shutdownCalls = 0,
    manager,
    server;
  try {
    manager = new SessionManager({
      bus: {},
      hooks: { emit: async () => undefined },
      modelClient: { readProjectDocConfig: async () => ({}) },
      createSink: (id) => router.sinkFor(id),
    });
    const sessions = new Proxy(manager, {
      get(target, key) {
        if (key === "resume")
          return (...args) => {
            resumes.push(args);
            return target.resume(...args);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const bus = {
      subscribe: () => ({ replay: [], lastSeq: 0, unsubscribe() {} }),
      lastSeq: () => 0,
    };
    const scoutRuntime = {
      sessions,
      memory: undefined,
      runHunt() {
        throw new Error("Hunt is outside this fixture");
      },
      setPermissionMode: (mode, id) => manager.setPermissionMode(id, mode),
    };
    server = createServer({ allowHalfOpen: true }, (socket) => {
      own(socket);
      acceptConnection(
        socket,
        "fixture-daemon",
        {
          bus,
          modelClient: {},
          sessionEvents: router,
          ...(runtime ? { scoutRuntime } : {}),
        },
        {
          ...(shutdown
            ? {
                requestShutdown: async () => {
                  shutdownCalls++;
                },
              }
            : {}),
          drainTimeoutMs: 1000,
        },
      );
    });
    const connect = async () => {
      const socket = createConnection(fixtureState.endpoint);
      own(socket);
      const peer = new Peer(socket);
      await bounded(
        new Promise((resolve, reject) => {
          socket.once("connect", resolve);
          socket.once("error", reject);
        }),
      );
      return peer;
    };
    await bounded(
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(fixtureState.endpoint, resolve);
      }),
    );
    await run({
      manager,
      router,
      resumes,
      connect,
      workspace,
      root,
      path,
      raw,
      shutdownCalls: () => shutdownCalls,
    });
  } finally {
    const draining = manager?.drain();
    for (const socket of owned.keys()) socket.destroy();
    await bounded(
      Promise.all([
        draining,
        ...owned.values(),
        new Promise((resolve, reject) => {
          if (!server?.listening) return resolve();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
      ]),
    );
    // Restore shared state only after accepted work and every owned socket have settled.
    if (previous === undefined) delete process.env.CODANT_DATA_DIR;
    else process.env.CODANT_DATA_DIR = previous;
    Object.assign(fixtureState, previousState);
  }
}
function success(reply) {
  assert.equal(reply.error, undefined);
  return reply.result;
}
function failure(reply, code) {
  assert.equal(reply.error?.code, code);
  return reply.error;
}
async function initialize(peer, version) {
  return success(await peer.call("daemon/initialize", { protocolVersion: version }));
}
const legacy = [
  ["0.1", "initializeResponseSchema", "CAPABILITIES"],
  ["0.2", "initializeV2ResponseSchema", "ATTACH_CAPABILITIES"],
  ["0.3", "initializeV3ResponseSchema", "SHUTDOWN_CAPABILITIES"],
];
for (const [version, schema, caps] of legacy) {
  test(`protocol ${version} retains response contract and refuses directory-less resume`, async (t) => {
    await fixture(t, async ({ connect, resumes, manager, workspace, path, raw }) => {
      const peer = await connect(),
        result = await initialize(peer, version);
      assert.equal(protocol[schema].parse(result).protocolVersion, version);
      assert.deepEqual(result.capabilities, [...protocol[caps]]);
      assert.ok(!result.capabilities.includes("session/resume-cwd"));
      const error = failure(await peer.call("session/resume", { sessionId: "saved" }), -32022);
      assert.match(error.message, /升级/);
      failure(await peer.call("session/resume", { sessionId: "saved", cwd: workspace }), -32022);
      assert.deepEqual(resumes, []);
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(await fs.readFile(path), raw);
    });
  });
}
test("protocol 0.3 retains attach-only capabilities without a shutdown callback", async (t) => {
  await fixture(
    t,
    async ({ connect }) => {
      const result = await initialize(await connect(), "0.3");
      protocol.initializeV3ResponseSchema.parse(result);
      assert.deepEqual(result.capabilities, [...protocol.ATTACH_CAPABILITIES]);
    },
    { shutdown: false },
  );
});
test("protocol 0.4 advertises cwd support without inheriting shutdown", async (t) => {
  await fixture(t, async ({ connect, shutdownCalls }) => {
    const peer = await connect(),
      result = await initialize(peer, protocol.HISTORY_PROTOCOL_VERSION);
    protocol.initializeV4ResponseSchema.parse(result);
    assert.equal(result.protocolVersion, "0.4");
    assert.deepEqual(result.capabilities, [...protocol.HISTORY_CAPABILITIES]);
    assert.ok(result.capabilities.includes("session/resume-cwd"));
    assert.ok(!result.capabilities.includes("daemon/shutdown"));
    assert.equal(shutdownCalls(), 0);
  });
});
for (const kind of ["missing cwd", "unknown field"]) {
  test(`protocol 0.4 rejects ${kind} before invoking Manager`, async (t) => {
    await fixture(t, async ({ connect, workspace, resumes, manager, path, raw }) => {
      const peer = await connect();
      await initialize(peer, "0.4");
      const params =
        kind === "missing cwd"
          ? { sessionId: "saved" }
          : { sessionId: "saved", cwd: workspace, unexpected: true };
      assert.equal(protocol.sessionResumeV4ParamsSchema.safeParse(params).success, false);
      failure(await peer.call("session/resume", params), -32602);
      assert.deepEqual(resumes, []);
      assert.deepEqual(manager.list(), []);
      assert.deepEqual(await fs.readFile(path), raw);
    });
  });
}
test("protocol 0.4 forwards host cwd to real Manager and retains the saved ID and bytes", async (t) => {
  await fixture(t, async ({ connect, workspace, resumes, manager, path, raw }) => {
    const peer = await connect();
    await initialize(peer, "0.4");
    const result = success(
      await peer.call("session/resume", { sessionId: "saved", cwd: workspace }),
    );
    protocol.sessionResumeResponseSchema.parse(result);
    assert.equal(result.sessionId, "saved");
    assert.equal(result.restored, 2);
    assert.deepEqual(result.preview, [
      { role: "user", text: "原始问题" },
      { role: "assistant", text: "原始答案" },
    ]);
    assert.deepEqual(resumes, [["saved", workspace]]);
    assert.equal(manager.get("saved").session.workspaceRoot, await fs.realpath(workspace));
    assert.equal(manager.status("saved").permissionMode, "confirm");
    assert.deepEqual(await fs.readFile(path), raw);
  });
});
test("directory failure preserves the current writer, mode, session and original history", async (t) => {
  await fixture(t, async ({ connect, workspace, router, manager, path, raw }) => {
    const peer = await connect();
    await initialize(peer, "0.4");
    const current = success(await peer.call("session/start", { cwd: workspace })).sessionId;
    success(await peer.call("mode/set", { mode: "plan" }));
    const error = failure(
      await peer.call("session/resume", { sessionId: "saved", cwd: path }),
      -32022,
    );
    assert.match(error.message, /不是目录/);
    assert.equal(manager.get("saved"), undefined);
    assert.deepEqual(
      manager.list().map((session) => session.id),
      [current],
    );
    assert.equal(manager.status(current).permissionMode, "plan");
    assert.deepEqual(await fs.readFile(path), raw);
    for (const sessionId of [current, "saved"])
      router.sinkFor(sessionId).emit({
        sessionId,
        turnId: "binding-proof",
        seq: 1,
        type: "model/text-delta",
        at: 1,
        delta: "旧绑定仍有效",
      });
    await waitFor(() => peer.notifications.some((item) => item.params?.turnId === "binding-proof"));
    assert.deepEqual(
      peer.notifications
        .filter((item) => item.params?.turnId === "binding-proof")
        .map((item) => item.params.sessionId),
      [current],
    );
    success(await peer.call("mode/set", { mode: "auto" }));
    assert.equal(manager.status(current).permissionMode, "auto");
  });
});
test("protocol 0.4 does not advertise cwd capability without a session runtime", async (t) => {
  await fixture(
    t,
    async ({ connect, resumes, workspace }) => {
      const peer = await connect(),
        result = await initialize(peer, "0.4");
      protocol.initializeV4ResponseSchema.parse(result);
      assert.deepEqual(result.capabilities, [...protocol.ATTACH_CAPABILITIES]);
      assert.ok(!result.capabilities.includes("session/resume-cwd"));
      failure(await peer.call("session/resume", { sessionId: "saved", cwd: workspace }), -32601);
      assert.deepEqual(resumes, []);
    },
    { runtime: false },
  );
});
