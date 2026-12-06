import { io, calls, faults } from "./fixtures/history-rpc-ports.js";
import { SessionManager } from "../../core/src/ant/session.js";
// Six original contracts through real loopback TCP and native private-D history files.
import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { it } from "vitest";
import { acceptConnection } from "../src/connection.js";
import { JsonLineDecoder } from "../src/framing.js";
import * as protocol from "../src/protocol.js";

interface WireReply {
  value: { id: string; result?: unknown; error?: { code: number; message: string } };
  bytes: number;
}
interface RpcResults {
  "daemon/initialize": { protocolVersion: string; capabilities: string[] };
  "session/catalog": ReturnType<typeof protocol.sessionCatalogResponseSchema.parse>;
  "session/historyOpen": ReturnType<typeof protocol.sessionHistoryOpenResponseSchema.parse>;
  "session/historyRead": ReturnType<typeof protocol.sessionHistoryReadResponseSchema.parse>;
  "session/historyClose": ReturnType<typeof protocol.sessionHistoryCloseResponseSchema.parse>;
}
interface Fixture {
  root: string;
  dir: string;
  manager: SessionManager;
  peers: Peer[];
  serverPeers: Socket[];
  connect(): Promise<Peer>;
  save(id: string, raw: string): Promise<string>;
}
const record = (role: string, content: string) => JSON.stringify({ role, content }) + "\n";
const error = (code: string) => Object.assign(new Error("fixture " + code), { code });
async function waitFor(predicate: () => boolean): Promise<void> {
  const until = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < until, "Fixture condition exceeded 3 seconds");
    await tick();
  }
}
class Peer {
  pending = new Map<
    string,
    {
      resolve: (reply: WireReply) => void;
      reject: (reason: unknown) => void;
      timer: NodeJS.Timeout;
    }
  >();
  nextId = 0;
  constructor(readonly socket: Socket) {
    const decoder = new JsonLineDecoder();
    const reject = (failure: unknown) => {
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(failure);
      }
      this.pending.clear();
    };
    socket.on("error", reject);
    socket.once("close", () => reject(new Error("Fixture closed")));
    socket.on("data", (chunk) => {
      try {
        for (const frame of decoder.push(chunk)) {
          const value = JSON.parse(frame) as WireReply["value"],
            item = this.pending.get(value.id);
          if (!item) continue;
          this.pending.delete(value.id);
          clearTimeout(item.timer);
          item.resolve({ value, bytes: Buffer.byteLength(frame + "\n") });
        }
      } catch (failure) {
        reject(failure);
        socket.destroy();
      }
    });
  }
  call(method: string, params: unknown = {}, id = "fixture-" + this.nextId++): Promise<WireReply> {
    return new Promise<WireReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Fixture RPC timed out: " + method));
      }, 3000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        (failure) => {
          if (!failure || !this.pending.has(id)) return;
          this.pending.delete(id);
          clearTimeout(timer);
          reject(failure);
        },
      );
    });
  }
  async ok<M extends keyof RpcResults>(
    method: M,
    params: unknown = {},
    id?: string,
  ): Promise<RpcResults[M]> {
    const { value, bytes } = await this.call(method, params, id);
    assert.equal(value.error, undefined, JSON.stringify(value.error));
    if (method.startsWith("session/history") || method === "session/catalog") {
      assert.ok(bytes <= 16 * 1024);
      assert.ok(Buffer.byteLength(JSON.stringify(value.result)) <= 14 * 1024);
    }
    return value.result as RpcResults[M];
  }
  async initialize(version = "0.4") {
    return this.ok("daemon/initialize", { protocolVersion: version });
  }
}
async function fixture(run: (value: Fixture) => Promise<void>, enabled = true): Promise<void> {
  assert.equal(io.files.size, 0);
  assert.equal(io.directories.size, 0);
  assert.equal(io.denied, 0);
  const previous = process.env.CODANT_DATA_DIR;
  const sockets = new Map<Socket, Promise<void>>(),
    peers: Peer[] = [],
    serverPeers: Socket[] = [],
    paths = new Map<string, Buffer>();
  let manager: SessionManager | undefined, server: ReturnType<typeof createServer> | undefined;
  let primary: { reason: unknown } | undefined;
  const own = (socket: Socket): void => {
    sockets.set(socket, new Promise<void>((done) => socket.once("close", () => done())));
  };
  try {
    io.preparing = true;
    const root = await fs.mkdtemp(join(tmpdir(), "codant-ddd11-history-rpc-"));
    const dir = join(root, "sessions");
    await fs.mkdir(dir);
    io.preparing = false;
    process.env.CODANT_DATA_DIR = root;
    // Explicit external model/bus/hooks substitutes. No session, Worker or task starts.
    const currentManager = (manager = new SessionManager({
      bus: {},
      hooks: { emit: async () => undefined },
      modelClient: {},
      createSink: () => ({ emit() {} }),
    } as unknown as ConstructorParameters<typeof SessionManager>[0]));
    const currentServer = (server = createServer({ allowHalfOpen: true }, (socket) => {
      own(socket);
      serverPeers.push(socket);
      acceptConnection(
        socket,
        "fixture",
        {
          bus: {
            subscribe: () => ({ replay: [], lastSeq: 0, unsubscribe() {} }),
            lastSeq: () => 0,
          },
          modelClient: {},
          ...(enabled
            ? {
                scoutRuntime: {
                  sessions: currentManager,
                  memory: undefined,
                  runHunt() {
                    io.denied++;
                    throw new Error("Hunt forbidden");
                  },
                },
              }
            : {}),
        } as unknown as Parameters<typeof acceptConnection>[2],
        { drainTimeoutMs: 1000 },
      );
    }));
    faults.clear();
    calls.length = 0;
    await new Promise<void>((done, fail) => {
      currentServer.once("error", fail);
      currentServer.listen(0, "127.0.0.1", done);
    });
    const address = currentServer.address();
    assert.ok(address && typeof address === "object");
    io.port = address.port;
    const connect = async (): Promise<Peer> => {
      const socket = createConnection({ port: address.port, host: "127.0.0.1" });
      own(socket);
      const peer = new Peer(socket);
      peers.push(peer);
      await new Promise<void>((done, fail) => {
        socket.once("connect", done);
        socket.once("error", fail);
      });
      return peer;
    };
    const save = async (id: string, raw: string): Promise<string> => {
      const path = join(dir, id + ".jsonl");
      io.preparing = true;
      try {
        await fs.writeFile(path, raw, { flag: "wx" });
      } finally {
        io.preparing = false;
      }
      paths.set(path, Buffer.from(raw));
      return path;
    };
    await run({ root, dir, manager: currentManager, connect, peers, serverPeers, save });
  } catch (reason) {
    primary = { reason };
    throw reason;
  } finally {
    io.preparing = false;
    try {
      faults.clear();
      for (const socket of sockets.keys()) socket.destroy();
      const cleanup = await Promise.allSettled([
        Promise.all(sockets.values()),
        server?.listening
          ? new Promise<void>((done, fail) => {
              server?.close((reason) => (reason ? fail(reason) : done()));
            })
          : Promise.resolve(),
        manager?.drain(),
      ]);
      const failures: unknown[] = cleanup
        .filter((x) => x.status === "rejected")
        .map((x) => x.reason);
      try {
        io.verifying = true;
        for (const [path, raw] of paths) assert.deepEqual(await fs.readFile(path), raw);
        assert.equal(
          calls.filter((c) => c.startsWith("openR:")).length,
          calls.filter((c) => c.startsWith("closeR:")).length,
        );
        assert.equal(io.files.size, 0, "Original native file handles closed");
        if (paths.size > 0)
          assert.ok(
            calls.some((call) => call.startsWith("openR:")),
            "Actual history IO observed",
          );
        assert.equal(io.directories.size, 0, "Original native directory handles closed");
        assert.ok(
          peers.every((peer) => peer.pending.size === 0),
          "Original RPC timers settled",
        );
        assert.equal(io.denied, 0, "No unreviewed IO, native or model execution attempted");
      } catch (reason) {
        failures.push(reason);
      }
      if (failures.length)
        throw new AggregateError(
          primary ? [primary.reason, ...failures] : failures,
          "Fixture cleanup/check failed",
          primary ? { cause: primary.reason } : undefined,
        );
    } finally {
      io.verifying = false;
      io.root = undefined;
      io.port = undefined;
      io.listening = false;
      io.gatedFiles.clear();
      io.failedCloses.clear();
      if (previous === undefined) delete process.env.CODANT_DATA_DIR;
      else process.env.CODANT_DATA_DIR = previous;
    }
  }
}
it("strict history schemas accept input defaults and reject widened fields", () => {
  assert.deepEqual(protocol.sessionCatalogParamsSchema.parse({}), {
    source: "sessions",
    direction: "older",
    limit: 20,
  });
  assert.deepEqual(protocol.sessionHistoryOpenParamsSchema.parse({ id: "旧 会话" }), {
    id: "旧 会话",
    source: "sessions",
  });
  for (const params of [
    { limit: 21 },
    { cwd: "C:/" },
    { cursor: { source: "sessions", id: "safe", mtimeMs: Infinity } },
  ])
    assert.equal(protocol.sessionCatalogParamsSchema.safeParse(params).success, false);
  for (const id of ["../x", "x:y", "NUL.txt", "CON", "\0"])
    assert.equal(protocol.sessionHistoryOpenParamsSchema.safeParse({ id }).success, false);
  assert.equal(
    protocol.sessionHistoryReadParamsSchema.safeParse({
      handle: "h",
      cursor: Number.MAX_SAFE_INTEGER + 1,
    }).success,
    false,
  );
});
it(
  "real catalog packet budget preserves all older and newer boundaries",
  async () =>
    fixture(async ({ save, connect, manager }) => {
      const expected = new Set<string>();
      for (let i = 0; i < 25; i++) {
        const id = "汉".repeat(190) + String(i).padStart(2, "0");
        expected.add(id);
        await save(id, record("user", "🙂".repeat(60)));
      }
      await save("archived.arc-7", record("user", "归档"));
      const peer = await connect(),
        init = await peer.initialize();
      assert.ok(init.capabilities.includes("session/history"));
      const seen: string[] = [],
        older: RpcResults["session/catalog"][] = [];
      let cursor: RpcResults["session/catalog"]["nextCursor"];
      for (let n = 0; n < 10; n++) {
        const before = calls.filter((c) => c.startsWith("opendir:")).length;
        const page = await peer.ok("session/catalog", { ...(cursor ? { cursor } : {}) });
        assert.equal(calls.filter((c) => c.startsWith("opendir:")).length - before, 1);
        assert.equal(protocol.sessionCatalogResponseSchema.safeParse(page).success, true);
        assert.equal("rowCursors" in page, false);
        assert.ok(page.data.length > 0 && page.data.length < 20);
        seen.push(...page.data.map((row) => row.id));
        older.push(page);
        assert.ok(page.data.every((row) => row.updatedAt < 1e11));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assert.equal(seen.length, 25);
      assert.deepEqual(new Set(seen), expected);
      const backwards: string[] = [];
      const last = older.at(-1);
      assert.ok(last);
      cursor = last.previousCursor;
      for (let n = 0; cursor && n < 10; n++) {
        const page = await peer.ok("session/catalog", { direction: "newer", cursor });
        backwards.unshift(...page.data.map((row) => row.id));
        cursor = page.previousCursor;
      }
      assert.deepEqual(backwards, seen.slice(0, seen.length - last.data.length));
      const archive = await peer.ok("session/catalog", { source: "archives" });
      assert.ok(archive.data[0]);
      assert.equal(archive.data[0].id, "archived.arc-7");
      assert.equal(manager.list().length, 0);
    }),
  60000,
);
it(
  "real reader frames preserve full text and same cursor across legal request ids",
  async () =>
    fixture(async ({ save, connect, manager }) => {
      const text = '中文🙂\\"\n'.repeat(9000);
      await save("full", record("assistant", text));
      const peer = await connect();
      await peer.initialize();
      const opened = await peer.ok("session/historyOpen", { id: "full" });
      const first = await peer.ok("session/historyRead", { handle: opened.handle, cursor: 0 });
      assert.equal(first.done, false);
      assert.deepEqual(
        await peer.ok(
          "session/historyRead",
          { handle: opened.handle, cursor: 0 },
          "汉".repeat(340),
        ),
        first,
      );
      const tooLong = await peer.call(
        "session/historyRead",
        { handle: opened.handle, cursor: 0 },
        "汉".repeat(341),
      );
      assert.equal(tooLong.value.error?.code, -32602);
      const pages = [first];
      let cursor = first.nextCursor;
      for (let n = 0; !pages.at(-1)?.done && n < 100; n++) {
        const page = await peer.ok("session/historyRead", { handle: opened.handle, cursor });
        assert.equal(protocol.sessionHistoryReadResponseSchema.safeParse(page).success, true);
        pages.push(page);
        cursor = page.nextCursor;
      }
      assert.equal(pages.at(-1)?.done, true);
      assert.equal(
        pages
          .flatMap((p) => p.fragments)
          .filter(
            (
              f,
            ): f is Extract<
              RpcResults["session/historyRead"]["fragments"][number],
              { kind: "text" }
            > => f.kind === "text" && f.field === "content",
          )
          .map((f) => f.text)
          .join(""),
        text,
      );
      assert.deepEqual(await peer.ok("session/historyClose", { handle: opened.handle }), {
        ok: true,
      });
      assert.equal(manager.list().length, 0);
    }),
  60000,
);
it("reader handle is connection bound and close waits physically pending IO", async () =>
  fixture(async ({ save, connect }) => {
    const path = await save("owned", record("user", "owner"));
    const peer = await connect(),
      other = await connect();
    await peer.initialize();
    await other.initialize();
    const opened = await peer.ok("session/historyOpen", { id: "owned" });
    assert.ok(
      (await other.call("session/historyRead", { handle: opened.handle, cursor: 0 })).value.error,
    );
    let release: (() => void) | undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    assert.ok(release);
    let entered = false;
    faults.set("readChunk:" + path, async (fd, ...args) => {
      entered = true;
      await gate;
      return fd.read(...args);
    });
    let read: Promise<WireReply> | undefined,
      closing: Promise<WireReply> | undefined,
      settled = false;
    try {
      read = peer.call("session/historyRead", { handle: opened.handle, cursor: 0 });
      void read.catch(() => undefined); // Observe rejection now; assert the original promise below.
      await waitFor(() => entered);
      closing = peer.call("session/historyClose", { handle: opened.handle }).then((result) => {
        settled = true;
        return result;
      });
      void closing.catch(() => undefined);
      await tick();
      await tick();
      assert.equal(settled, false);
    } finally {
      release();
      await Promise.allSettled([read, closing].filter(Boolean));
      faults.clear();
    }
    assert.ok(read);
    assert.ok(closing);
    assert.ok((await read).value.error);
    assert.deepEqual((await closing).value.result, { ok: true });
    const fresh = await peer.ok("session/historyOpen", { id: "owned" });
    assert.notEqual(fresh.handle, opened.handle);
    peer.socket.end();
    await waitFor(() => peer.socket.destroyed);
  }));
it.each(["end", "close"] as const)("settles an accepted history page at input %s", (ending) =>
  fixture(async ({ save, connect, serverPeers }) => {
    const text = "fixture history page";
    const path = await save("finite-read", record("user", text));
    const peer = await connect();
    await peer.initialize();
    const opened = await peer.ok("session/historyOpen", { id: "finite-read" });
    const receiver = serverPeers[0];
    assert.ok(receiver);
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    faults.set("readChunk:" + path, async (fd, ...args) => {
      entered.resolve(undefined);
      await release.promise;
      return fd.read(...args);
    });
    const reading = peer.call(
      "session/historyRead",
      { handle: opened.handle, cursor: 0 },
      "finite-page",
    );
    void reading.catch(() => undefined);
    try {
      const activeRead = await Promise.race([
        entered.promise.then(() => true),
        reading.then(() => false),
      ]);
      assert.equal(activeRead, true, "the original read entered before input closed");
      const receivedEnding = once(receiver, ending);
      if (ending === "end") peer.socket.end();
      else receiver.destroy();
      await receivedEnding;
      release.resolve(undefined);

      if (ending === "end") {
        const reply = await reading;
        assert.equal(reply.value.id, "finite-page");
        assert.equal(reply.value.error, undefined);
        const page = protocol.sessionHistoryReadResponseSchema.parse(reply.value.result);
        assert.equal(page.done, true);
        const fragments = page.fragments.filter(
          (fragment) => fragment.kind === "text" && fragment.field === "content",
        );
        assert.equal(fragments.map((fragment) => fragment.text).join(""), text);
      } else {
        await assert.rejects(reading, /Fixture closed/u);
      }
      await waitFor(() => peer.socket.destroyed && receiver.destroyed && io.files.size === 0);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([reading]);
      faults.clear();
    }
  }),
);

it("keeps an in-flight history page on its own connection when another client exits", async () =>
  fixture(async ({ save, connect, serverPeers }) => {
    const content = "shared history record\n".repeat(1000);
    const id = "independent-readers";
    const path = await save(id, record("user", content));
    const reader = await connect();
    const leaving = await connect();
    await reader.initialize();
    await leaving.initialize();
    const opened = await reader.ok("session/historyOpen", { id });
    const leavingOpened = await leaving.ok("session/historyOpen", { id });
    assert.notEqual(opened.handle, leavingOpened.handle);
    const leavingPage = await leaving.ok("session/historyRead", {
      handle: leavingOpened.handle,
      cursor: 0,
    });
    assert.equal(leavingPage.done, false);
    assert.equal(io.files.size, 0, "Idle snapshots retain cursors without open files");
    const leavingReceiver = serverPeers[1];
    assert.ok(leavingReceiver);

    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const faultKey = "readChunk:" + path;
    faults.set(faultKey, async (file, ...args) => {
      entered.resolve(undefined);
      await release.promise;
      return file.read(...args);
    });
    const reading = reader.ok("session/historyRead", { handle: opened.handle, cursor: 0 });
    void reading.catch(() => undefined);
    try {
      assert.equal(
        await Promise.race([entered.promise.then(() => true), reading.then(() => false)]),
        true,
      );
      leaving.socket.end();
      await waitFor(
        () => leaving.socket.destroyed && leavingReceiver.destroyed && io.files.size === 1,
      );
      const [survivingFile] = io.gatedFiles;
      assert.ok(survivingFile && io.files.has(survivingFile));
      assert.equal(reader.socket.destroyed, false);
    } finally {
      release.resolve(undefined);
      await Promise.allSettled([reading]);
      faults.delete(faultKey);
    }

    let page = await reading;
    assert.equal(page.done, false);
    let body = "";
    for (let index = 0; index < 12; index++) {
      body += page.fragments
        .flatMap((fragment) =>
          fragment.kind === "text" && fragment.field === "content" ? [fragment.text] : [],
        )
        .join("");
      if (page.done) break;
      page = await reader.ok("session/historyRead", {
        handle: opened.handle,
        cursor: page.nextCursor,
      });
    }
    assert.equal(page.done, true);
    assert.equal(body, content);
    assert.deepEqual(await reader.ok("session/historyClose", { handle: opened.handle }), {
      ok: true,
    });
    assert.equal(io.files.size, 0);
  }));

it("closed connection release failure remains owned by Manager drain and can retry", async () =>
  fixture(async ({ save, connect, manager }) => {
    const path = await save("release", record("user", "保留资源归属"));
    const peer = await connect();
    await peer.initialize();
    const opened = await peer.ok("session/historyOpen", { id: "release" });
    let entered = false;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    assert.ok(release);
    faults.set("readChunk:" + path, async (fd, ...args) => {
      entered = true;
      await gate;
      return fd.read(...args);
    });
    faults.set("closeR:" + path, error("EIO")); // Proxy always performs actual close before injecting EIO.
    const reading = peer.call("session/historyRead", { handle: opened.handle, cursor: 0 });
    void reading.catch(() => undefined);
    try {
      await waitFor(() => entered);
      peer.socket.end();
      await tick();
      await tick();
    } finally {
      release();
      await Promise.allSettled([reading]);
    }
    await waitFor(() => peer.socket.destroyed);
    await assert.rejects(
      manager.drain(),
      (failure) =>
        failure instanceof AggregateError &&
        failure.errors.some((item) => /EIO/u.test(item.message)),
    );
    const before = calls.filter((call) => call === "closeRetry:" + path).length;
    faults.delete("closeR:" + path);
    await manager.drain();
    assert.ok(calls.filter((call) => call === "closeRetry:" + path).length > before);
  }));
it("history capability and RPC stay absent on legacy or missing runtime", async () => {
  await fixture(async ({ connect }) => {
    const peer = await connect();
    const init = await peer.initialize("0.2");
    assert.equal(init.capabilities.includes("session/history"), false);
    assert.equal((await peer.call("session/catalog")).value.error?.code, -32601);
  });
  await fixture(async ({ connect }) => {
    const peer = await connect();
    const init = await peer.initialize();
    assert.equal(init.capabilities.includes("session/history"), false);
    assert.equal((await peer.call("session/catalog")).value.error?.code, -32601);
  }, false);
});
