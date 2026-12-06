// DDD24 B/C3 finite IPC pair. The real acceptConnection owns all RPC decisions.
import assert from "node:assert/strict";

export function createIntegrationPeer(ports) {
  const { guard } = ports;
  const pairs = [],
    plans = [],
    frames = [];
  let accept,
    connections = 0,
    writes = 0,
    bytes = 0,
    callbacks = 0,
    refs = 0;
  const endpoint = "/exec-integration/state/run/daemon.sock";
  const later = guard((operation, label) => {
    const job = ports.ownJob(Promise.resolve().then(guard(operation)), label);
    void job.catch((error) => {
      ports.state.failures.push(error);
    });
    return job;
  });
  const setAccept = guard((operation) => {
    assert.equal(accept, undefined);
    assert.equal(typeof operation, "function");
    accept = guard(operation);
  });
  const plan = guard((value) => {
    assert.ok(plans.length < 32);
    assert.ok(["write", "close"].includes(value.op));
    assert.ok(["client", "server"].includes(value.side));
    assert.ok(
      Object.keys(value).every((key) =>
        ["op", "side", "method", "gate", "error", "drop", "rewrite"].includes(key),
      ),
    );
    if (value.method !== undefined)
      assert.ok(typeof value.method === "string" && value.method.length <= 64);
    if (value.gate !== undefined) assert.ok(ports.state.gates.has(value.gate));
    if (value.rewrite !== undefined) assert.equal(typeof value.rewrite, "function");
    plans.push({ ...value });
  });
  const takePlan = guard((op, side, frame) => {
    const method =
      frame?.method ??
      (side === "server"
        ? frames.findLast((row) => row.side === "client" && row.value.id === frame?.id)?.value
            .method
        : undefined);
    const index = plans.findIndex(
      (row) =>
        row.op === op && row.side === side && (row.method === undefined || row.method === method),
    );
    return index < 0 ? {} : plans.splice(index, 1)[0];
  });
  const createConnection = guard((requested) => {
    assert.equal(requested, endpoint);
    assert.equal(typeof accept, "function");
    assert.ok(++connections <= 12);
    const sockets = {};
    for (const side of ["client", "server"]) {
      const socket = new ports.FiniteEmitter();
      let destroyed = false,
        writableEnded = false,
        readableEnded = false,
        closed = false,
        writableLength = 0,
        ending = false;
      Object.defineProperties(socket, {
        destroyed: { get: () => destroyed },
        writableEnded: { get: () => writableEnded },
        writableLength: { get: () => writableLength },
        readableEnded: { get: () => readableEnded },
        closed: { get: () => closed },
      });
      socket.write = guard((value, encodingOrCallback, callback) => {
        assert.equal(destroyed, false);
        assert.equal(writableEnded, false);
        assert.ok(++writes <= 1024);
        const complete = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        assert.ok(
          encodingOrCallback === undefined ||
            encodingOrCallback === "utf8" ||
            typeof encodingOrCallback === "function",
        );
        assert.ok(complete === undefined || typeof complete === "function");
        const raw = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value, "utf8");
        assert.ok(raw.length > 0 && raw.length <= 65536);
        assert.ok((bytes += raw.length) <= 16 * 1024 * 1024);
        assert.ok(writableLength + raw.length <= 65536);
        assert.equal(raw[raw.length - 1], 10);
        assert.equal(
          raw.subarray(0, raw.length - 1).includes(10),
          false,
          "one complete JSON frame per write",
        );
        const frame = JSON.parse(raw.toString("utf8")),
          remote = sockets[side === "client" ? "server" : "client"];
        assert.ok(frames.length < 1024);
        frames.push({ side, value: frame, bytes: raw.length });
        const options = takePlan("write", side, frame);
        writableLength += raw.length;
        later(async () => {
          let delivered = raw;
          if (options.rewrite !== undefined) {
            const replacement = guard(options.rewrite)(frame);
            delivered = Buffer.from(JSON.stringify(replacement) + "\n");
            assert.ok(delivered.length <= 65536);
          }
          if (!options.drop && !remote.destroyed) remote.emit("data", delivered);
          if (options.gate !== undefined) {
            assert.ok(ports.state.gates.has(options.gate));
            await options.gate.promise;
          }
          writableLength -= raw.length;
          if (complete !== undefined) {
            assert.ok(++callbacks <= 1024);
            guard(complete)(options.error);
          }
          if (ending && writableLength === 0) socket.destroy();
          if (!destroyed) socket.emit("drain");
        }, "finite original socket write");
        return true;
      });
      socket.destroy = guard((error) => {
        if (destroyed) return socket;
        destroyed = true;
        writableEnded = true;
        const options = takePlan("close", side);
        later(async () => {
          if (options.gate !== undefined) {
            assert.ok(ports.state.gates.has(options.gate));
            await options.gate.promise;
          }
          if (options.error !== undefined) throw options.error;
          if (error !== undefined && socket.listenerCount("error") > 0) socket.emit("error", error);
          closed = true;
          socket.emit("close", error !== undefined);
          const remote = sockets[side === "client" ? "server" : "client"];
          if (!remote.destroyed) {
            readableEnded = true;
            remote.emit("end");
            remote.destroy();
          }
        }, "finite original socket close");
        return socket;
      });
      socket.end = guard(() => {
        if (writableEnded) return socket;
        writableEnded = true;
        ending = true;
        const remote = sockets[side === "client" ? "server" : "client"];
        if (!remote.destroyed) remote.emit("end");
        if (writableLength === 0) socket.destroy();
        return socket;
      });
      socket.setNoDelay = guard(() => socket);
      socket.setEncoding = guard((encoding) => {
        assert.equal(encoding, "utf8");
        return socket;
      });
      socket.pause = guard(() => socket);
      socket.resume = guard(() => socket);
      socket.ref = socket.unref = guard(() => {
        assert.ok(++refs <= 64);
        return socket;
      });
      sockets[side] = socket;
    }
    pairs.push(sockets);
    accept(sockets.server);
    later(() => {
      if (!sockets.client.destroyed) sockets.client.emit("connect");
    }, "finite IPC connect");
    return sockets.client;
  });
  const close = guard(async () => {
    for (const pair of pairs) {
      pair.client.destroy();
      pair.server.destroy();
    }
  });
  const assertClosed = guard(() => {
    for (const pair of pairs)
      for (const side of ["client", "server"]) {
        assert.equal(pair[side].destroyed, true);
        assert.equal(pair[side].closed, true);
        assert.equal(pair[side].writableLength, 0);
      }
    assert.equal(plans.length, 0, "unused planned IPC fault");
  });
  return { endpoint, setAccept, plan, pairs, frames, createConnection, close, assertClosed };
}
