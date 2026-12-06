// S2 business IO stays finite; exact unused GET imports deny during later source maintenance.
import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { Duplex, Readable, Transform } from "node:stream";
import { checkServerIdentity } from "node:tls";
import { createNetworkPolicyPorts } from "./network-policy-ports.mjs";

export function createNetworkTransportPorts() {
  const base = createNetworkPolicyPorts(),
    { state, deny } = base;
  const timers = new Map(),
    lookups = [],
    servers = [],
    sockets = [],
    connections = [],
    requests = [];
  let now = 0,
    nextTimer = 0;
  const setTimer = (callback, delay) => {
    assert.equal(state.closed, false);
    assert.equal(typeof callback, "function");
    assert.ok(Number.isInteger(delay) && delay >= 0 && delay <= 120000);
    assert.ok(timers.size < 64);
    const handle = Object.freeze({
      id: ++nextTimer,
      unref() {
        return this;
      },
    });
    timers.set(handle, { at: now + delay, callback });
    return handle;
  };
  const clearTimer = (handle) => timers.delete(handle);
  const lookup = (host, options) => {
    assert.equal(state.closed, false);
    assert.equal(typeof host, "string");
    assert.equal(options.all, true);
    assert.equal(options.verbatim, true);
    assert.deepEqual(Object.keys(options).sort(), ["all", "verbatim"]);
    assert.ok(lookups.length < 24);
    let resolve;
    const promise = new Promise((settle) => {
      resolve = settle;
    });
    lookups.push({ host, resolve, settled: false });
    return promise;
  };
  class MemoryDuplex extends Duplex {
    constructor(label) {
      super({ allowHalfOpen: true, autoDestroy: false, emitClose: true });
      this.record = {
        label,
        writes: [],
        bytes: 0,
        close: undefined,
        closed: false,
        timeout: undefined,
      };
      this.remoteAddress = "127.0.0.1";
      this.remotePort = 45000;
      this.localAddress = "127.0.0.1";
      this.localPort = 3000;
      sockets.push(this);
      assert.ok(sockets.length <= 32);
      this.once("close", () => {
        this.record.closed = true;
      });
    }
    _read() {}
    _write(chunk, _encoding, done) {
      this.record.bytes += chunk.length;
      assert.ok(this.record.bytes <= 256 * 1024);
      this.record.writes.push(Buffer.from(chunk));
      done();
    }
    _destroy(error, done) {
      clearTimer(this.record.timeout);
      this.record.timeout = undefined;
      this.record.close = done;
      this.record.closeError = error;
    }
    setTimeout(milliseconds, callback) {
      clearTimer(this.record.timeout);
      if (callback) this.once("timeout", callback);
      this.record.timeout =
        milliseconds === 0 ? undefined : setTimer(() => this.emit("timeout"), milliseconds);
      return this;
    }
    setNoDelay() {
      return this;
    }
    setKeepAlive() {
      return this;
    }
    ref() {
      return this;
    }
    unref() {
      return this;
    }
    destroySoon() {
      this.end(() => this.destroy());
      return this;
    }
    feed(chunk) {
      assert.equal(state.closed, false);
      if (chunk === null) return this.push(null);
      assert.ok(Buffer.isBuffer(chunk) && chunk.length <= 32 * 1024);
      return this.push(Buffer.from(chunk));
    }
  }
  const numericTarget = (host, family, port) => {
    if (
      base.native["node:net"].isIP(host) !== family ||
      ![4, 6].includes(family) ||
      ![80, 443].includes(port)
    )
      return deny("non-numeric or unbounded memory upstream");
  };
  const connect = (options) => {
    numericTarget(options.host, options.family, options.port);
    if (
      Object.keys(options).some(
        (key) => !["host", "family", "port", "allowHalfOpen"].includes(key),
      ) ||
      (Object.hasOwn(options, "allowHalfOpen") && options.allowHalfOpen !== true) ||
      connections.length >= 8
    )
      return deny("unknown memory connect options");
    const socket = new MemoryDuplex("numeric upstream " + connections.length);
    socket.connecting = true;
    connections.push({ options: { ...options }, socket });
    return socket;
  };
  const request = (options) => {
    numericTarget(options.hostname, options.family, options.port);
    if (
      typeof options.createConnection !== "function" ||
      Object.hasOwn(options, "agent") ||
      Object.keys(options).some(
        (key) =>
          ![
            "hostname",
            "family",
            "port",
            "method",
            "path",
            "headers",
            "maxHeaderSize",
            "createConnection",
          ].includes(key),
      ) ||
      options.method !== "GET" ||
      typeof options.path !== "string" ||
      !options.path.startsWith("/") ||
      options.path.length > 1024 ||
      options.maxHeaderSize !== 16384 ||
      !options.headers ||
      Object.keys(options.headers).length > 100 ||
      requests.length >= 8
    )
      return deny("HTTP request without bounded direct memory connection");
    for (const [name, value] of Object.entries(options.headers)) {
      if (!/^[a-z0-9-]+$/u.test(name) || typeof value !== "string" || value.length > 1024)
        return deny("unknown memory request header");
    }
    // Preserve the actual production options: custom createConnection bypasses Node's default Agent.
    const original = httpRequest(options),
      record = { request: original, options, closed: false };
    requests.push(record);
    original.once("close", () => {
      record.closed = true;
    });
    return original;
  };
  const serverRecord = (server) => {
    const original = servers.find((row) => row.server === server);
    assert.ok(original, "unknown memory server");
    return original;
  };
  const createServer = (...args) => {
    assert.ok(servers.length < 4);
    const server = createHttpServer(...args);
    const original = { server, listening: false, ready: undefined, closed: false, closeCalls: [] };
    servers.push(original);
    Object.defineProperty(server, "listening", { get: () => original.listening });
    server.listen = (port, host, ready) => {
      assert.ok(Number.isInteger(port) && port >= 0 && port <= 65535);
      assert.equal(host, "127.0.0.1");
      assert.equal(original.ready, undefined);
      original.ready = ready;
      original.port = port || 3000;
      return server;
    };
    server.address = () =>
      original.listening ? { address: "127.0.0.1", family: "IPv4", port: original.port } : null;
    server.close = (callback) => {
      assert.ok(original.closeCalls.length < 8);
      original.closeCalls.push({ callback, settled: false });
      return server;
    };
    return server;
  };
  return {
    ...base,
    state: Object.assign(state, { lookups, servers, sockets, connections, requests }),
    native: {
      "node:net": { ...base.native["node:net"], connect },
      "node:url": base.native["node:url"],
      "node:dns/promises": { lookup },
      "node:http": { createServer, request },
      "node:https": { request: () => deny("non-current HTTPS GET") },
      "node:tls": { connect: () => deny("non-current TLS GET"), checkServerIdentity },
      "node:stream": { Duplex, Readable, Transform },
      "node:zlib": {
        createGunzip: () => deny("non-current gzip body"),
        createInflate: () => deny("non-current deflate body"),
        createInflateRaw: () => deny("non-current raw-deflate body"),
        createBrotliDecompress: () => deny("non-current brotli body"),
      },
    },
    globals: { ...base.globals, setTimeout: setTimer, clearTimeout: clearTimer },
    clock: {
      advance(milliseconds) {
        assert.equal(state.closed, false);
        assert.ok(Number.isInteger(milliseconds) && milliseconds >= 0 && milliseconds <= 120000);
        const target = now + milliseconds;
        for (let count = 0; ; count++) {
          const due = [...timers]
            .filter(([, timer]) => timer.at <= target)
            .sort((a, b) => a[1].at - b[1].at || a[0].id - b[0].id)[0];
          if (!due) break;
          if (count >= 32) return deny("unbounded fake clock callbacks");
          timers.delete(due[0]);
          now = due[1].at;
          due[1].callback();
        }
        now = target;
      },
      get pending() {
        return timers.size;
      },
    },
    resolveLookup(index, candidates) {
      const original = lookups[index];
      assert.ok(original && !original.settled);
      assert.ok(Array.isArray(candidates) && candidates.length <= 17);
      original.settled = true;
      original.resolve(candidates.map((row) => ({ ...row })));
    },
    createServer,
    connect,
    request,
    socket(label) {
      return new MemoryDuplex(label);
    },
    accept(server, label) {
      assert.equal(serverRecord(server).listening, true);
      const socket = new MemoryDuplex(label);
      server.emit("connection", socket);
      return socket;
    },
    connectReady(index) {
      const original = connections[index];
      assert.ok(original && original.socket.connecting && !original.socket.destroyed);
      original.socket.connecting = false;
      original.socket.emit("connect");
    },
    readyServer(server) {
      const original = serverRecord(server);
      assert.equal(original.listening, false);
      assert.equal(typeof original.ready, "function");
      original.listening = true;
      original.ready();
    },
    completeServerClose(server, error) {
      const original = serverRecord(server),
        close = original.closeCalls.find((row) => !row.settled);
      assert.ok(close, "no original close operation");
      close.settled = true;
      if (!error) {
        original.listening = false;
        original.closed = true;
        server.emit("close");
      }
      close.callback?.(error);
    },
    confirmSocketClose(socket) {
      assert.ok(
        sockets.includes(socket) && socket.destroyed && typeof socket.record.close === "function",
      );
      const callback = socket.record.close;
      socket.record.close = undefined;
      callback(socket.record.closeError);
    },
    finish() {
      assert.ok(
        lookups.every((original) => original.settled),
        "original DNS remains unsettled",
      );
      assert.equal(timers.size, 0, "finite deadlines remain owned");
      assert.ok(
        servers.every((original) => original.closed),
        "original memory server remains unconfirmed",
      );
      assert.ok(
        sockets.every((socket) => socket.record.closed),
        "original memory socket remains unconfirmed",
      );
      assert.ok(
        requests.every((original) => original.closed),
        "original HTTP request remains unconfirmed",
      );
      assert.deepEqual(state.fs, []);
      base.finish();
    },
  };
}
