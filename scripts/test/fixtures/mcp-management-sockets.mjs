// Finite in-memory sockets preserve actual Connection, framing, client and drain code.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function createMcpManagementSockets(ports) {
  const sockets = [],
    clients = [],
    queue = [],
    jobs = [],
    requests = [],
    callbacks = [];
  const checked = ports.guard;
  let bytes = 0,
    deliveries = 0;
  const later = (fn) => {
    assert.ok(jobs.length < 4096);
    const row = { original: fn, settled: false, rejected: false };
    jobs.push(row);
    queueMicrotask(
      checked(() => {
        try {
          const value = fn();
          row.value = value;
          row.settled = true;
        } catch (cause) {
          row.cause = cause;
          row.rejected = true;
          row.settled = true;
          throw cause;
        }
      }),
    );
  };
  const assertIdle = checked(() => {
    assert.equal(queue.length, 0);
    assert.ok(
      jobs.every((row) => row.settled && !row.rejected),
      "Original socket deliveries must finish before disconnect",
    );
    assert.ok(
      requests.every((row) => row.settled),
      "Original RPC promises must settle before disconnect",
    );
    assert.ok(
      callbacks.every((row) => row.settled),
      "Original write callbacks must complete before disconnect",
    );
    for (const original of sockets) {
      assert.equal(original.waiting.size, 0);
      assert.equal(original.writes.length, 0);
    }
  });
  class FiniteSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writable = true;
    writableLength = 0;
    frames = [];
    writes = [];
    waiting = new Map();
    nextId = 0;
    peer;
    holdCallbacks = false;
    backpressured = false;
    endCalls = 0;
    constructor() {
      super();
      assert.ok(sockets.length < 32);
      sockets.push(this);
    }
    write(raw, callback) {
      assert.ok(!this.destroyed && !this.writableEnded);
      assert.equal(typeof raw, "string");
      assert.ok(raw.endsWith("\n") && Buffer.byteLength(raw) <= 64 * 1024);
      assert.ok(this.frames.length < 1024);
      bytes += Buffer.byteLength(raw);
      assert.ok(bytes <= 64 * 1024 * 1024);
      const frame = JSON.parse(raw);
      this.frames.push(frame);
      if (this.peer)
        later(() => {
          assert.ok(++deliveries <= 4096);
          if (!this.peer.destroyed) this.peer.emit("data", Buffer.from(raw));
        });
      const waiter = this.waiting.get(frame.id);
      if (waiter) {
        this.waiting.delete(frame.id);
        waiter.resolve(frame);
      }
      assert.ok(callbacks.length < 8192);
      const row = { socket: this, callback, calls: 0, settled: callback === undefined };
      callbacks.push(row);
      const finish = (error) => {
        assert.equal(++row.calls, 1);
        row.error = error;
        row.settled = true;
        callback?.(error);
      };
      if (this.holdCallbacks) {
        assert.ok(this.writes.length < 64);
        this.writes.push(finish);
      } else if (callback) finish();
      return !this.backpressured;
    }
    flushWrites(error) {
      for (const callback of this.writes.splice(0)) callback?.(error);
    }
    request(method, params = {}, id = "r" + ++this.nextId) {
      assert.ok(!this.destroyed && this.waiting.size < 64 && !this.waiting.has(id));
      const promise = new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
      assert.ok(requests.length < 4096);
      const record = { socket: this, id, original: promise, settled: false, rejected: false };
      requests.push(record);
      record.observer = promise.then(
        (value) => {
          record.settled = true;
          record.value = value;
        },
        (cause) => {
          record.settled = true;
          record.rejected = true;
          record.cause = cause;
        },
      );
      const raw = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      assert.ok(Buffer.byteLength(raw) <= 64 * 1024);
      this.emit("data", Buffer.from(raw));
      return promise;
    }
    inputEnd() {
      assert.ok(!this.destroyed);
      this.emit("end");
    }
    end() {
      assert.ok(++this.endCalls <= 1);
      this.writableEnded = true;
      this.destroy();
    }
    destroy(error) {
      if (this.destroyed) return this;
      this.destroyed = true;
      this.writable = false;
      this.flushWrites(error ?? new Error("Finite transport closed"));
      for (const waiter of this.waiting.values())
        waiter.reject(error ?? new Error("Finite transport closed"));
      this.waiting.clear();
      this.emit("close");
      if (this.peer && !this.peer.destroyed) this.peer.destroy(error);
      return this;
    }
    setNoDelay() {
      return this;
    }
    setEncoding(encoding) {
      assert.equal(encoding, "utf8");
      return this;
    }
    ref() {
      return this;
    }
    unref() {
      return this;
    }
  }
  for (const name of [
    "write",
    "flushWrites",
    "request",
    "inputEnd",
    "end",
    "destroy",
    "setNoDelay",
    "setEncoding",
    "ref",
    "unref",
  ])
    FiniteSocket.prototype[name] = checked(FiniteSocket.prototype[name]);
  const Socket = new Proxy(FiniteSocket, {
    construct: checked((target, args) => Reflect.construct(target, args)),
  });
  return {
    state: { sockets, clients, queue, jobs, requests, callbacks },
    assertIdle,
    socket: checked(() => new Socket()),
    prepareClient: checked((server) => {
      assert.ok(sockets.includes(server) && !server.peer && queue.length < 16);
      const client = new Socket();
      server.peer = client;
      client.peer = server;
      queue.push(client);
      return client;
    }),
    trackClient: checked((client) => {
      assert.ok(clients.length < 16 && typeof client.disconnect === "function");
      clients.push(client);
      return client;
    }),
    net: {
      createConnection: checked((options, callback) => {
        const endpoint = typeof options === "string" ? options : options?.path;
        assert.ok(["fixture://mcp", "/mcp-fixture/.codant/run/daemon.sock"].includes(endpoint));
        const socket = queue.shift();
        assert.ok(socket && !socket.destroyed);
        later(() => {
          if (!socket.destroyed) {
            socket.emit("connect");
            callback?.();
          }
        });
        return socket;
      }),
    },
    close: checked(() => {
      assertIdle();
      for (const original of clients) original.disconnect();
      for (const original of sockets) original.destroy();
    }),
    assertSettled: checked(() => {
      assertIdle();
      assert.equal(queue.length, 0);
      for (const original of sockets) {
        assert.equal(original.destroyed, true);
        assert.equal(original.waiting.size, 0);
        assert.equal(original.writes.length, 0);
      }
    }),
  };
}
