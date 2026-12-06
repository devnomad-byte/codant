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
        timer = setTimeout(() => reject(new Error("Catalogue CLI fixture timed out")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function metadata() {
  return {
    id: "-historical-card",
    scope: "fixture-project",
    topic: "fixture",
    type: "reference",
    title: "用户可读记忆🙂",
    importance: 7.5,
    strength: 3.125,
    created: "2026-10-03T00:00:00.000Z",
    modified: "2026-10-03T00:00:00.000Z",
    originSession: "original-session.jsonl",
    manual: true,
    status: "active",
  };
}

test("DDD12 S15b1: bounded CLI browsing and explicit protocol negotiation", async (t) => {
  const api = new URL("../../packages/api/src/", import.meta.url);
  const cli = new URL("../../packages/cli/src/", import.meta.url);
  const { cliFixture } = await import("./fixtures/memory-cli-fixture-loader.mjs");
  const { runMemoryCommand } = await import(new URL("memory.ts", cli));
  const { negotiateSessionProtocol } = await import(new URL("session-handshake.ts", api));
  const protocol = await import(new URL("protocol.ts", api));
  const methods = ["memory/catalog", "memory/read"];
  const initialization = (version = "0.5") => ({
    protocolVersion: version,
    serverVersion: "fixture",
    instanceId: "fixture",
    capabilities: [
      ...(["0.5", "0.11"].includes(version)
        ? protocol.MEMORY_CAPABILITIES
        : protocol.HISTORY_CAPABILITIES),
    ],
  });

  async function fresh(body) {
    const root = await mkdtemp(join(tmpdir(), "codant-ddd12-catalog-cli-"));
    const accepted = new Set(),
      releases = new Set(),
      sockets = [],
      outputs = [],
      frames = [],
      faults = [];
    cliFixture.cwd = root;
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
    class Socket extends EventEmitter {
      destroyed = false;
      closed = false;
      constructor(handler) {
        super();
        this.handler = handler;
      }
      write(line) {
        if (this.destroyed) throw new Error("Controlled socket closed");
        const frame = JSON.parse(String(line));
        assert.ok(
          ["daemon/initialize", ...methods].includes(frame.method),
          "No legacy or mutation RPC",
        );
        frames.push(frame);
        const operation = own(Promise.resolve().then(() => this.handler(frame, this)));
        void operation.then(undefined, (error) => {
          faults.push(error);
          if (this.listenerCount("error") > 0) this.emit("error", error);
          else this.destroy();
        });
        return true;
      }
      send(value) {
        if (this.destroyed) return;
        const bytes = Buffer.from(JSON.stringify(value) + "\n");
        const emoji = bytes.indexOf(Buffer.from("🙂"));
        const split = emoji < 0 ? Math.floor(bytes.length / 2) : emoji + 1;
        this.emit("data", bytes.subarray(0, split));
        this.emit("data", bytes.subarray(split));
      }
      reply(frame, result) {
        this.send({ jsonrpc: "2.0", id: frame.id, result });
      }
      reject(frame, code, message) {
        this.send({ jsonrpc: "2.0", id: frame.id, error: { code, message } });
      }
      destroy() {
        if (this.destroyed) return this;
        this.destroyed = true;
        queueMicrotask(() => {
          this.closed = true;
          this.emit("close");
        });
        return this;
      }
    }
    function serve(handler, initialize = (frame, peer) => peer.reply(frame, initialization())) {
      frames.length = 0;
      cliFixture.starts = 0;
      cliFixture.endpoints.length = 0;
      const stream = new Output();
      outputs.push(stream);
      cliFixture.stdout = stream;
      cliFixture.connect = () => {
        const socket = new Socket((frame, peer) =>
          frame.method === "daemon/initialize" ? initialize(frame, peer) : handler(frame, peer),
        );
        sockets.push(socket);
        queueMicrotask(() => {
          if (!socket.destroyed) socket.emit("connect");
        });
        return socket;
      };
      return stream;
    }
    const count = (method) => frames.filter((frame) => frame.method === method).length;
    async function snapshot(name, stream = cliFixture.stdout) {
      assert.match(name, /^[a-z0-9-]+$/);
      const text = stream.chunks.join("");
      await writeFile(join(root, name + ".txt"), text, { flag: "wx" });
      return text;
    }
    let failure;
    const closing = [];
    try {
      await body({ root, own, gate, serve, frames, count, snapshot });
      assert.deepEqual(faults, []);
    } catch (error) {
      failure = error;
    } finally {
      for (const release of releases) release();
      for (const output of outputs) output.close();
      for (const socket of sockets) socket.destroy();
      try {
        await within(Promise.allSettled([...accepted]));
        await new Promise((done) => setImmediate(done));
        for (const socket of sockets) {
          assert.equal(socket.closed, true);
          for (const event of ["data", "connect", "error"])
            assert.equal(socket.listenerCount(event), 0);
        }
        for (const output of outputs) {
          assert.equal(output.callbacks.size, 0);
          for (const event of ["error", "close"]) assert.equal(output.listenerCount(event), 0);
        }
      } catch (error) {
        closing.push(error);
      }
      cliFixture.stdout = undefined;
      cliFixture.connect = undefined;
      cliFixture.startup = undefined;
      cliFixture.cwd = "";
      t.diagnostic("Retained catalogue CLI fixture: " + root);
    }
    if (closing.length)
      throw new AggregateError(
        [...(failure ? [failure] : []), ...closing],
        "Catalogue CLI closing failed",
      );
    if (failure) throw failure;
  }

  await t.test("list validates before startup and returns exactly one explicit-scope page", () =>
    fresh(async ({ root, own, serve, frames, count, snapshot }) => {
      serve(() => {
        throw new Error("Invalid arguments must not reach IPC");
      });
      for (const args of [
        ["list", "--unknown", "x"],
        ["list", "--scope"],
        ["list", "--scope", "foreign"],
        ["list", "--scope", "user", "--scope", "all"],
        ["list", "--cursor", ""],
        ["list", "--limit", "0"],
        ["list", "--limit", "21"],
        ["list", "--limit", "1.5"],
        ["list", "--limit", "01"],
        ["list", "--limit", "1e1"],
        ["list", "--cursor", "--limit"],
        ["show", ""],
        ["show", "id", "extra"],
      ])
        await assert.rejects(own(runMemoryCommand(args)));
      assert.equal(cliFixture.starts, 0);
      assert.deepEqual(frames, []);
      assert.deepEqual(cliFixture.endpoints, []);
      const value = metadata();
      for (const [name, args, params] of [
        ["project", ["list"], { cwd: root, scope: "project", limit: 20 }],
        [
          "user",
          ["list", "--scope", "user", "--limit", "1"],
          { cwd: root, scope: "user", limit: 1 },
        ],
        [
          "all",
          ["list", "--scope", "all", "--cursor", "opaque-next", "--limit", "2"],
          { cwd: root, scope: "all", cursor: "opaque-next", limit: 2 },
        ],
      ]) {
        const result = {
          data: [value],
          currentScope: params.scope === "project" ? value.scope : params.scope,
          nextCursor: "another-page",
        };
        serve((frame, peer) => peer.reply(frame, result));
        await within(own(runMemoryCommand(args)));
        assert.equal(cliFixture.starts, 1);
        assert.equal(count("memory/catalog"), 1, "list never auto-loads the continuation");
        assert.deepEqual(frames.find((frame) => frame.method === "memory/catalog").params, params);
        assert.deepEqual(JSON.parse(await snapshot("catalog-" + name)), result);
        assert.equal(frames[0].params.protocolVersion, "0.5");
      }
      const help = await readFile(new URL("index.ts", cli), "utf8");
      for (const flag of ["--scope", "--cursor", "--limit"]) assert.ok(help.includes(flag));
    }),
  );

  await t.test(
    "show writes one complete JSON with callback backpressure and stops on late failures",
    () =>
      fresh(async ({ own, gate, serve, frames, count, snapshot }) => {
        const value = metadata(),
          version = "a".repeat(64);
        const parts = ['第一段🙂\n"\\\u0000'.repeat(120), "第二段🙂\n完整结尾"];
        const totalCharacters = parts.join("").length;
        const first = {
          id: value.id,
          cursor: 0,
          content: parts[0],
          version,
          totalCharacters,
          metadata: value,
          nextCursor: parts[0].length,
        };
        const last = {
          id: value.id,
          cursor: parts[0].length,
          content: parts[1],
          version,
          totalCharacters,
        };
        const ready = gate(),
          release = gate();
        const stream = serve((frame, peer) =>
          peer.reply(frame, frame.params.cursor === 0 ? first : last),
        );
        stream.handler = (done, output) => {
          if (output.chunks.length === 2) {
            ready.resolve();
            own(release.promise.then(() => done()));
          } else queueMicrotask(() => done());
          return false;
        };
        const work = own(runMemoryCommand(["show", value.id]));
        try {
          await within(
            Promise.race([
              ready.promise,
              work.then(() => {
                throw new Error("Output callback gate not reached");
              }),
            ]),
          );
          assert.equal(count("memory/read"), 1);
          const partial = await snapshot("show-waiting-for-output", stream);
          assert.throws(() => JSON.parse(partial));
          release.resolve();
          await within(work);
          assert.deepEqual(JSON.parse(await snapshot("show-complete", stream)), {
            ...value,
            content: parts.join(""),
          });
          assert.deepEqual(
            frames.filter((frame) => frame.method === "memory/read").map((frame) => frame.params),
            [
              { id: value.id, cursor: 0 },
              { id: value.id, cursor: first.nextCursor, version },
            ],
          );
          assert.equal(cliFixture.starts, 1);
        } finally {
          release.resolve();
          await within(Promise.allSettled([work]));
        }

        for (const [name, change] of [
          ["id", { id: "other-card" }],
          ["cursor", { cursor: last.cursor + 1 }],
          ["version", { version: "b".repeat(64) }],
          ["total", { totalCharacters: totalCharacters + 1 }],
          ["next", { nextCursor: last.cursor }],
          ["short", { content: "" }],
          ["rpc", null],
        ]) {
          serve((frame, peer) => {
            if (frame.params.cursor === 0) peer.reply(frame, first);
            else if (change === null) peer.reject(frame, -32000, "fixture late read failure");
            else peer.reply(frame, { ...last, ...change });
          });
          await assert.rejects(
            own(runMemoryCommand(["show", value.id])),
            /输出未完整，请勿作为完整JSON使用/,
          );
          assert.equal(
            count("memory/read"),
            2,
            "a failed continuation is never retried or followed",
          );
          const partial = await snapshot("show-late-" + name);
          assert.throws(() => JSON.parse(partial));
          assert.ok(!partial.endsWith('"}\n'));
        }
        for (const [name, badMetadata] of [
          ["missing", undefined],
          ["mismatch", { ...value, id: "other-card" }],
        ]) {
          serve((frame, peer) => peer.reply(frame, { ...first, metadata: badMetadata }));
          await assert.rejects(own(runMemoryCommand(["show", value.id])), /元数据/);
          assert.equal(count("memory/read"), 1);
          assert.equal(await snapshot("show-metadata-" + name), "");
        }
        const failing = serve((frame, peer) => peer.reply(frame, first));
        const io = Object.assign(new Error("fixture stdout EPIPE"), { code: "EPIPE" });
        failing.handler = (done, output) => {
          if (output.chunks.length === 2)
            queueMicrotask(() => {
              done(io);
              output.emit("error", io);
            });
          else queueMicrotask(() => done());
          return false;
        };
        await assert.rejects(
          own(runMemoryCommand(["show", value.id])),
          (error) => /输出未完整/.test(error.message) && error.cause === io,
        );
        assert.equal(
          count("memory/read"),
          1,
          "stdout failure stops before requesting the next page",
        );
        assert.throws(() => JSON.parse(failing.chunks.join("")));
        await snapshot("show-stdout-failure", failing);
      }),
  );

  await t.test("session handshake prefers 0.11 and only explicit rejection permits fallback", () =>
    fresh(async ({ own, serve, frames, count, snapshot }) => {
      for (const kind of ["current", "unsupported", "io", "bad-reply"]) {
        const attempts = [],
          failure = Object.assign(new Error("fixture transport closed"), { code: "EIO" });
        const client = {
          async call(method, params) {
            assert.equal(method, "daemon/initialize");
            attempts.push(params.protocolVersion);
            if (kind === "unsupported" && params.protocolVersion !== "0.4")
              throw Object.assign(new Error("unsupported"), { code: -32001 });
            if (kind === "io") throw failure;
            return initialization(kind === "bad-reply" ? "0.4" : params.protocolVersion);
          },
        };
        const work = own(
          negotiateSessionProtocol(
            client,
            () => true,
            (error) => error?.code === -32001,
          ),
        );
        if (kind === "current" || kind === "unsupported") {
          const result = await within(work);
          assert.equal(result.instanceId, "fixture");
          assert.equal(result.capabilities.includes("memory/read"), kind === "current");
        } else
          await assert.rejects(work, kind === "io" ? (error) => error === failure : /响应无效/);
        assert.deepEqual(
          attempts,
          kind === "unsupported"
            ? ["0.11", "0.10", "0.9", "0.8", "0.7", "0.6", "0.5", "0.4"]
            : ["0.11"],
        );
      }
      for (const [name, initialize] of [
        [
          "old-version",
          (frame, peer) => peer.reject(frame, -32001, "unsupported protocol 0.5; upgrade daemon"),
        ],
        [
          "missing-capability",
          (frame, peer) =>
            peer.reply(frame, {
              ...initialization(),
              capabilities: [...protocol.HISTORY_CAPABILITIES],
            }),
        ],
      ]) {
        serve(() => {
          throw new Error("Unavailable browsing must not submit memory RPC");
        }, initialize);
        await assert.rejects(
          own(runMemoryCommand(["list"])),
          name === "old-version" ? /请升级daemon后重试/ : /不支持/,
        );
        assert.equal(count("daemon/initialize"), 1);
        assert.equal(count("memory/catalog"), 0);
        assert.deepEqual(
          frames.map((frame) => frame.params.protocolVersion),
          ["0.5"],
        );
        assert.equal(await snapshot("catalog-" + name), "");
      }
    }),
  );
});
