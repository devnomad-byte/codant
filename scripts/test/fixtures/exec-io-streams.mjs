// Finite byte-stream and signal ports; no native stdin/stdout or native EventTarget.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function createExecIoStreams(ports) {
  const streams = [],
    signals = [];
  let events = 0,
    writes = 0,
    acceptedBytes = 0;
  const { guard } = ports;
  function eventPort(allowed) {
    const emitter = new EventEmitter(),
      listeners = [];
    const add = guard((name, callback, once) => {
      assert.ok(allowed.includes(name));
      assert.equal(typeof callback, "function");
      assert.ok(listeners.length < 32);
      const row = { name, callback };
      row.wrapped = guard((...args) => {
        if (once) {
          emitter.removeListener(name, row.wrapped);
          listeners.splice(listeners.indexOf(row), 1);
        }
        const result = callback(...args);
        if (result && typeof result.then === "function")
          ports.ownPromise(result, "original stream event callback");
        return result;
      });
      listeners.push(row);
      emitter.on(name, row.wrapped);
      return api;
    });
    const api = {
      on: guard((name, callback) => add(name, callback, false)),
      once: guard((name, callback) => add(name, callback, true)),
      removeListener: guard((name, callback) => {
        assert.ok(allowed.includes(name));
        const index = listeners.findLastIndex(
          (row) => row.name === name && row.callback === callback,
        );
        if (index >= 0) {
          emitter.removeListener(name, listeners[index].wrapped);
          listeners.splice(index, 1);
        }
        return api;
      }),
      emit: guard((name, ...args) => {
        assert.ok(allowed.includes(name) && args.length <= 2 && ++events <= 1024);
        return emitter.emit(name, ...args);
      }),
      listenerCount: guard((name) => {
        assert.ok(allowed.includes(name));
        return emitter.listenerCount(name);
      }),
      listeners,
    };
    return api;
  }
  const readable = guard((options = {}) => {
    assert.ok(streams.length < 24);
    assert.ok(
      options &&
        Object.keys(options).every((key) => ["isTTY", "encoding", "objectMode"].includes(key)),
    );
    for (const key of ["isTTY", "objectMode"])
      if (options[key] !== undefined) assert.equal(typeof options[key], "boolean");
    if (options.encoding !== undefined)
      assert.ok(
        options.encoding === null ||
          (typeof options.encoding === "string" && options.encoding.length <= 16),
      );
    const stream = eventPort(["data", "end", "error", "close"]);
    Object.assign(stream, {
      kind: "readable",
      isTTY: options.isTTY ?? false,
      destroyed: false,
      closed: false,
      readableEnded: false,
      readableEncoding: options.encoding ?? null,
      readableObjectMode: options.objectMode ?? false,
      paused: 0,
      fedBytes: 0,
    });
    stream.pause = guard(() => {
      assert.ok(++stream.paused <= 8);
      return stream;
    });
    stream.feed = guard((value) => {
      assert.equal(stream.readableEnded, false);
      if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) {
        stream.fedBytes += ports.bytes(value, 2 * 1024 * 1024);
        assert.ok(stream.fedBytes <= 2 * 1024 * 1024);
      } else assert.ok(typeof value === "string" && value.length <= 64);
      stream.emit("data", value);
    });
    stream.end = guard(() => {
      assert.equal(stream.readableEnded, false);
      stream.readableEnded = true;
      stream.emit("end");
    });
    stream.closeBeforeEnd = guard(() => {
      stream.closed = true;
      stream.emit("close");
    });
    streams.push(stream);
    return stream;
  });
  const writable = guard((plans = []) => {
    assert.ok(streams.length < 24 && Array.isArray(plans) && plans.length <= 32);
    for (const plan of plans) {
      assert.ok(plan && typeof plan === "object");
      assert.ok(
        Object.keys(plan).every((key) =>
          ["manual", "backpressure", "error", "throw"].includes(key),
        ),
      );
      for (const key of ["manual", "backpressure"])
        if (plan[key] !== undefined) assert.equal(typeof plan[key], "boolean");
    }
    const stream = eventPort(["drain", "error", "close"]);
    Object.assign(stream, {
      kind: "writable",
      destroyed: false,
      closed: false,
      writableEnded: false,
      errored: null,
      writableObjectMode: false,
      accepted: [],
    });
    stream.ack = guard((index, error = null) => {
      assert.ok(Number.isInteger(index) && index >= 0 && index < stream.accepted.length);
      const row = stream.accepted[index];
      assert.equal(row.acknowledged, false);
      row.acknowledged = true;
      row.error = error;
      row.callback(error);
    });
    stream.drain = guard(() => {
      assert.ok(stream.accepted.some((row) => row.needsDrain));
      for (const row of stream.accepted) if (row.needsDrain) row.drained = true;
      stream.emit("drain");
    });
    stream.write = guard((chunk, callback) => {
      assert.ok(Buffer.isBuffer(chunk) && ++writes <= 256);
      assert.equal(typeof callback, "function");
      acceptedBytes += ports.bytes(chunk, 32768);
      assert.ok(acceptedBytes <= 8 * 1024 * 1024);
      const index = stream.accepted.length,
        plan = plans[index] ?? {};
      if (plan.throw !== undefined) throw plan.throw;
      const row = {
        bytes: Buffer.from(chunk),
        callback: guard(callback),
        acknowledged: false,
        error: null,
        needsDrain: plan.backpressure === true,
        drained: false,
      };
      stream.accepted.push(row);
      if (!plan.manual)
        ports.ownPromise(
          Promise.resolve().then(
            guard(() => {
              stream.ack(index, plan.error ?? null);
              if (plan.error !== undefined) stream.emit("error", plan.error);
              else if (row.needsDrain) stream.drain();
            }),
          ),
          "original stream callback",
        );
      return !row.needsDrain;
    });
    stream.confirmedText = guard(() => {
      assert.ok(
        stream.accepted.every(
          (row) => row.acknowledged && row.error === null && (!row.needsDrain || row.drained),
        ),
      );
      return new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(stream.accepted.map((row) => row.bytes)),
      );
    });
    stream.closeBeforeAck = guard(() => {
      stream.closed = true;
      stream.emit("close");
    });
    streams.push(stream);
    return stream;
  });
  const controller = guard(() => {
    assert.ok(signals.length < 16);
    const listeners = [];
    let aborted = false,
      reason;
    const signal = {
      get aborted() {
        return aborted;
      },
      get reason() {
        return reason;
      },
      throwIfAborted: guard(() => {
        if (aborted) throw reason;
      }),
      addEventListener: guard((type, callback, options) => {
        assert.equal(type, "abort");
        assert.equal(typeof callback, "function");
        assert.ok(options === undefined || options.once === true);
        assert.ok(listeners.length < 16);
        listeners.push({ callback, wrapped: guard(callback), once: options?.once === true });
      }),
      removeEventListener: guard((type, callback) => {
        assert.equal(type, "abort");
        const index = listeners.findIndex((row) => row.callback === callback);
        if (index >= 0) listeners.splice(index, 1);
      }),
    };
    const value = {
      signal,
      listeners,
      abort: guard((error = new Error("finite input cancelled")) => {
        if (aborted) return;
        aborted = true;
        reason = error;
        for (const row of [...listeners]) {
          if (row.once) listeners.splice(listeners.indexOf(row), 1);
          const result = row.wrapped({ type: "abort" });
          if (result && typeof result.then === "function")
            ports.ownPromise(result, "original abort callback");
        }
      }),
    };
    signals.push(value);
    return value;
  });
  const close = guard(async () => {
    for (const stream of streams)
      if (stream.kind === "readable" && stream.listeners.length && !stream.readableEnded) {
        stream.closeBeforeEnd();
      }
    for (const stream of streams)
      if (stream.kind === "writable") {
        for (let index = 0; index < stream.accepted.length; index++) {
          if (!stream.accepted[index].acknowledged) {
            const error = new Error("original finite write failed during fixture close");
            stream.ack(index, error);
            stream.emit("error", error);
          }
        }
      }
    for (let count = 0; count < 8; count++) await Promise.resolve();
  });
  const prove = guard(() => {
    for (const stream of streams) {
      assert.equal(stream.listeners.length, 0, "original stream listeners still retained");
      if (stream.kind === "writable") assert.ok(stream.accepted.every((row) => row.acknowledged));
    }
    for (const value of signals) assert.equal(value.listeners.length, 0);
  });
  return { readable, writable, controller, streams, signals, close, prove };
}
