import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function within(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Memory CLI fixture gate timed out")), 5000);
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
        throw new Error("Memory CLI fixture gate was not reached");
      }),
    ]),
  );
}

function card(id = "-legacy") {
  return {
    id,
    scope: "current-fixture-scope",
    topic: "fixture",
    type: "project",
    title: "当前记忆🙂",
    importance: 7.5,
    strength: 3.125,
    created: "2026-10-02T00:00:00.000Z",
    modified: "2026-10-02T00:00:00.000Z",
    originSession: "source-session",
    manual: true,
    content: "实际命令输出的受控正文🙂；没有连接任何真实记忆存储。",
    status: "superseded",
    evidence: { version: 1 },
  };
}

function readPage(value) {
  const { content, evidence, ...metadata } = value;
  return {
    id: value.id,
    cursor: 0,
    content,
    version: "a".repeat(64),
    totalCharacters: content.length,
    metadata,
  };
}

test("DDD12 memory CLI uses actual command/client/schema with closed IPC and retained snapshots", async (t) => {
  const cli = new URL("../../packages/cli/src/", import.meta.url);
  const api = new URL("../../packages/api/src/", import.meta.url);
  const indexSource = await readFile(new URL("index.ts", cli), "utf8");
  assert.match(indexSource, /command !== "memory"/);
  assert.match(
    indexSource,
    /command === "memory"[\s\S]*?import\("\.\/memory\.js"\)[\s\S]*?runMemoryCommand\(args\.slice\(1\)\)/,
  );
  for (const action of ["list", "show", "forget"])
    assert.ok(indexSource.includes("memory " + action));
  const commandSource = await readFile(new URL("memory.ts", cli), "utf8");
  assert.doesNotMatch(
    commandSource,
    /node:fs|node:net|child_process|@codant\/core|process\.exit\(|id\.startsWith\(/,
  );
  const clientSource = await readFile(new URL("client.ts", api), "utf8");
  const memoryStart = clientSource.indexOf("export async function requestMemory(");
  const memoryEnd = clientSource.indexOf("export function daemonEndpoint(", memoryStart);
  assert.ok(memoryStart > 0 && memoryEnd > memoryStart);
  const requestSource = clientSource.slice(memoryStart, memoryEnd);
  assert.match(requestSource, /5_000/);
  assert.doesNotMatch(requestSource, /rejected|\.retry\(|setInterval\(|while\s*\(/);
  const loaderSource = await readFile(
    new URL("fixtures/memory-cli-fixture-loader.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(loaderSource, /child_process|createServer\(|spawn\(|execFile\(/);
  assert.match(loaderSource, /No native IPC fallback/);
  assert.match(loaderSource, /Unaudited memory CLI import/);
  const { cliFixture } = await import("./fixtures/memory-cli-fixture-loader.mjs");
  const { runMemoryCommand } = await import(new URL("memory.ts", cli));
  const { requestMemory } = await import(new URL("client.ts", api));
  const methods = ["memory/list", "memory/show", "memory/forget", "memory/catalog", "memory/read"];

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-memory-cli-"));
    const accepted = new Set(),
      releases = new Set(),
      sockets = [],
      outputs = [],
      frames = [],
      faults = [];
    cliFixture.cwd = root;
    cliFixture.starts = 0;
    cliFixture.endpoints.length = 0;
    cliFixture.pathCalls.length = 0;
    cliFixture.startup = async () => "already-running";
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
    class Output extends EventEmitter {
      chunks = [];
      callbacks = new Set();
      handler;
      write(text, callback) {
        this.chunks.push(String(text));
        let pending = true;
        const done = (error) => {
          if (!pending) return;
          pending = false;
          this.callbacks.delete(done);
          callback(error);
        };
        this.callbacks.add(done);
        if (this.handler) return this.handler(done, this);
        queueMicrotask(() => done());
        return true;
      }
      close() {
        this.emit("close");
        for (const callback of [...this.callbacks]) callback();
      }
    }
    function output(handler) {
      const stream = new Output();
      stream.handler = handler;
      outputs.push(stream);
      cliFixture.stdout = stream;
      return stream;
    }
    class Socket extends EventEmitter {
      destroyed = false;
      closed = false;
      writes = [];
      constructor(handler) {
        super();
        this.handler = handler;
      }
      write(line) {
        if (this.destroyed) throw new Error("Controlled socket is closed");
        const frame = JSON.parse(String(line));
        assert.ok(["daemon/initialize", ...methods].includes(frame.method));
        this.writes.push(frame);
        frames.push(frame);
        const operation = own(Promise.resolve().then(() => this.handler(frame, this)));
        void operation.then(undefined, (error) => {
          faults.push(error);
          if (this.listenerCount("error") > 0) this.emit("error", error);
          else this.destroy();
        });
        return true;
      }
      reply(frame, result, fragmented = false) {
        this.send({ jsonrpc: "2.0", id: frame.id, result }, fragmented);
      }
      send(value, fragmented = false) {
        if (this.destroyed) return;
        const bytes = Buffer.from(JSON.stringify(value) + "\n");
        if (!fragmented) this.emit("data", bytes);
        else {
          const emoji = bytes.indexOf(Buffer.from("🙂"));
          const split = emoji < 0 ? Math.floor(bytes.length / 2) : emoji + 1;
          this.emit("data", bytes.subarray(0, split));
          this.emit("data", bytes.subarray(split));
        }
      }
      destroy() {
        if (this.destroyed) return this;
        this.destroyed = true;
        queueMicrotask(() => {
          if (this.closed) return;
          this.closed = true;
          this.emit("close");
        });
        return this;
      }
    }
    function serve(handler, capabilities = methods) {
      frames.length = 0;
      cliFixture.starts = 0;
      cliFixture.endpoints.length = 0;
      output();
      cliFixture.connect = () => {
        const socket = new Socket((frame, peer) => {
          if (frame.method === "daemon/initialize") {
            peer.reply(
              frame,
              {
                protocolVersion: frame.params.protocolVersion,
                serverVersion: "fixture",
                instanceId: "fixture",
                capabilities:
                  frame.params.protocolVersion === "0.5"
                    ? capabilities
                    : capabilities.filter(
                        (name) => !["memory/catalog", "memory/read"].includes(name),
                      ),
              },
              true,
            );
            return;
          }
          return handler(frame, peer);
        });
        sockets.push(socket);
        queueMicrotask(() => {
          if (!socket.destroyed) socket.emit("connect");
        });
        return socket;
      };
    }
    async function snapshot(name, stream = cliFixture.stdout) {
      assert.match(name, /^[a-z0-9-]+$/);
      const text = stream.chunks.join("");
      await writeFile(join(root, name + ".txt"), text, { flag: "wx" });
      return text;
    }
    function count(method) {
      return frames.filter((frame) => frame.method === method).length;
    }
    try {
      await body({
        root,
        own,
        gate,
        serve,
        output,
        snapshot,
        frames,
        sockets,
        count,
      });
      assert.deepEqual(faults, []);
    } finally {
      for (const release of releases) release();
      for (const stream of outputs) stream.close();
      for (const socket of sockets) socket.destroy();
      try {
        await within(Promise.allSettled([...accepted]));
        await new Promise((done) => setImmediate(done));
        for (const socket of sockets) {
          assert.equal(socket.closed, true);
          assert.equal(socket.listenerCount("data"), 0);
          assert.equal(socket.listenerCount("connect"), 0);
          assert.equal(socket.listenerCount("error"), 0);
        }
        for (const stream of outputs) {
          assert.equal(stream.callbacks.size, 0);
          assert.equal(stream.listenerCount("error"), 0);
          assert.equal(stream.listenerCount("close"), 0);
        }
      } finally {
        cliFixture.stdout = undefined;
        cliFixture.connect = undefined;
        cliFixture.startup = undefined;
        cliFixture.cwd = "";
      }
    }
    t.diagnostic("Retained memory CLI fixture: " + root);
  }

  await t.test("invalid CLI counts and existing input schemas cause zero startup or IPC", () =>
    fresh(async ({ serve, count }) => {
      serve(() => {
        throw new Error("Invalid input must never submit RPC");
      });
      for (const args of [
        [],
        ["unknown"],
        ["list", "--json"],
        ["list", "extra"],
        ["show"],
        ["show", ""],
        ["show", "id", "extra"],
        ["forget"],
        ["forget", ""],
        ["forget", "id", "extra"],
      ])
        await assert.rejects(runMemoryCommand(args));
      for (const [method, params] of [
        ["memory/list", { cwd: "" }],
        ["memory/show", { id: "" }],
        ["memory/forget", { id: "" }],
      ])
        await assert.rejects(requestMemory(method, params));
      assert.equal(cliFixture.starts, 0);
      assert.equal(cliFixture.endpoints.length, 0);
      assert.equal(count("daemon/initialize"), 0);
    }),
  );

  await t.test(
    "actual list/show preserve cwd, source, finite decimals and metadata; null or bad replies fail",
    () =>
      fresh(async ({ root, serve, snapshot, frames, count, own }) => {
        const value = card();
        const page = readPage(value);
        serve((frame, socket) =>
          socket.reply(frame, { data: [page.metadata], currentScope: value.scope }, true),
        );
        await within(own(runMemoryCommand(["list"])));
        assert.deepEqual(frames.find((frame) => frame.method === "memory/catalog").params, {
          cwd: root,
          scope: "project",
          limit: 20,
        });
        assert.deepEqual(JSON.parse(await snapshot("list-current-project")), {
          data: [page.metadata],
          currentScope: value.scope,
        });
        serve((frame, socket) => socket.reply(frame, page, true));
        await within(own(runMemoryCommand(["show", "-legacy"])));
        assert.deepEqual(frames.find((frame) => frame.method === "memory/read").params, {
          id: "-legacy",
          cursor: 0,
        });
        assert.deepEqual(JSON.parse(await snapshot("show-historical-id")), {
          ...page.metadata,
          content: value.content,
        });
        // Existing direct RPCs still accept legacy full-card metadata.
        serve((frame, socket) => socket.reply(frame, value, true));
        assert.deepEqual(await own(requestMemory("memory/show", { id: value.id })), value);
        serve((frame, socket) =>
          socket.reply(frame, { cards: [value], currentScope: value.scope }, true),
        );
        assert.deepEqual(await own(requestMemory("memory/list", { cwd: root })), {
          cards: [value],
          currentScope: value.scope,
        });
        serve((frame, socket) => socket.reply(frame, null));
        await assert.rejects(own(runMemoryCommand(["show", "missing"])), /未找到/);
        assert.equal(await snapshot("show-missing-no-success"), "");
        serve(() => {
          throw new Error("Missing capability must not submit the memory method");
        }, ["memory/list"]);
        await assert.rejects(own(requestMemory("memory/show", { id: "-legacy" })), /不支持/);
        assert.equal(count("memory/show"), 0);
        for (const invalid of [
          { data: null, currentScope: value.scope },
          {
            data: [{ ...page.metadata, importance: "high" }],
            currentScope: value.scope,
          },
        ]) {
          serve((frame, socket) => socket.reply(frame, invalid));
          await assert.rejects(own(runMemoryCommand(["list"])));
          assert.equal(cliFixture.stdout.chunks.length, 0);
          assert.equal(count("memory/catalog"), 1);
        }
        serve((frame, socket) =>
          socket.reply(frame, {
            ...page,
            metadata: { ...page.metadata, importance: "high" },
          }),
        );
        await assert.rejects(own(runMemoryCommand(["show", "-legacy"])));
        assert.equal(cliFixture.stdout.chunks.length, 0);
      }),
  );

  await t.test(
    "forget waits for true ACK, preserves unknown/cause on failures and never replays",
    () =>
      fresh(async ({ serve, own, gate, snapshot, count, frames, sockets }) => {
        const ready = gate(),
          release = gate();
        serve(async (frame, socket) => {
          ready.resolve();
          await within(release.promise);
          socket.reply(frame, { ok: true });
          socket.errorListenersAfterAck = socket.listenerCount("error");
          socket.emit("error", new Error("late socket error after confirmed ACK"));
        });
        const work = own(runMemoryCommand(["forget", "-legacy"]));
        let settled = false;
        void work.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        try {
          await entered(ready, work);
          assert.equal(settled, false);
          assert.equal(await snapshot("forget-waiting-no-success"), "");
          assert.equal(count("memory/forget"), 1);
          release.resolve();
          await within(work);
          assert.deepEqual(JSON.parse(await snapshot("forget-confirmed")), {
            ok: true,
            id: "-legacy",
          });
          assert.deepEqual(frames.find((frame) => frame.method === "memory/forget").params, {
            id: "-legacy",
          });
          assert.equal(sockets.at(-1).errorListenersAfterAck, 1);
          assert.equal(count("memory/forget"), 1);
        } finally {
          release.resolve();
          await within(Promise.allSettled([work]));
        }
        serve((frame, socket) => socket.reply(frame, { ok: false }));
        await assert.rejects(
          own(runMemoryCommand(["forget", "-legacy"])),
          /未确认.*codant memory show -legacy/,
        );
        assert.equal(await snapshot("forget-false-no-success"), "");
        assert.equal(count("memory/forget"), 1);
        const broken = new Error("controlled transport failure");
        for (const scenario of ["error", "close", "negative", "invalid"]) {
          serve((frame, socket) => {
            if (scenario === "error") socket.emit("error", broken);
            else if (scenario === "close") socket.destroy();
            else if (scenario === "negative")
              socket.send({
                jsonrpc: "2.0",
                id: frame.id,
                error: { code: -32001, message: "派生索引写失败" },
              });
            else socket.reply(frame, { ok: "true" });
          });
          await assert.rejects(own(runMemoryCommand(["forget", "-legacy"])), (error) => {
            assert.match(error.message, /未确认.*codant memory show -legacy/);
            assert.ok(error.cause instanceof Error);
            if (scenario === "error") assert.equal(error.cause, broken);
            if (scenario === "negative") assert.match(error.cause.message, /派生索引写失败/);
            return true;
          });
          assert.equal(count("memory/forget"), 1);
          assert.equal(cliFixture.stdout.chunks.length, 0);
        }
        const connectError = new Error("controlled connect construction failure");
        serve(() => undefined);
        cliFixture.connect = () => {
          throw connectError;
        };
        await assert.rejects(
          own(requestMemory("memory/forget", { id: "-legacy" })),
          (error) => error.cause === connectError && !/未确认/.test(error.message),
        );
        assert.equal(count("memory/forget"), 0);
        assert.equal(cliFixture.endpoints.length, 1);
      }),
  );

  await t.test(
    "stdout callback is awaited; output failures preserve an already confirmed deletion",
    () =>
      fresh(async ({ serve, output, own, gate, snapshot, count }) => {
        const value = card();
        const page = readPage(value);
        const ready = gate(),
          release = gate();
        serve((frame, socket) => socket.reply(frame, page));
        const delayed = output((callback) => {
          ready.resolve();
          own(within(release.promise).then(() => callback()));
          return false;
        });
        const work = own(runMemoryCommand(["show", "-legacy"]));
        let settled = false;
        void work.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        try {
          await entered(ready, work);
          assert.equal(settled, false);
          const partial = await snapshot("stdout-waiting-callback", delayed);
          assert.throws(() => JSON.parse(partial));
          assert.ok(partial.endsWith(',"content":"'));
          release.resolve();
          await within(work);
          assert.deepEqual(JSON.parse(await snapshot("stdout-callback-complete", delayed)), {
            ...page.metadata,
            content: value.content,
          });
        } finally {
          release.resolve();
          await within(Promise.allSettled([work]));
        }
        for (const scenario of ["callback-error", "event-error", "close", "throw"]) {
          const cause = new Error("controlled stdout " + scenario);
          serve((frame, socket) => socket.reply(frame, { ok: true }));
          output((callback, stream) => {
            if (scenario === "throw") throw cause;
            queueMicrotask(() => {
              if (scenario === "callback-error") {
                callback(cause);
                stream.emit("error", cause);
              } else if (scenario === "event-error") {
                stream.emit("error", cause);
                callback();
              } else {
                stream.emit("close");
                callback();
              }
            });
            return false;
          });
          await assert.rejects(own(runMemoryCommand(["forget", "-legacy"])), (error) => {
            assert.match(error.message, /删除已确认.*输出失败/);
            assert.doesNotMatch(error.message, /未确认/);
            assert.ok(error.cause instanceof Error);
            if (scenario !== "close") assert.equal(error.cause, cause);
            else assert.match(error.cause.message, /stdout.*关闭/);
            return true;
          });
          assert.equal(count("memory/forget"), 1);
          assert.deepEqual(JSON.parse(await snapshot("stdout-confirmed-" + scenario)), {
            ok: true,
            id: "-legacy",
          });
        }
      }),
  );
});
