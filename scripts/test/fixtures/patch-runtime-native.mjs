// Narrow pure native exports needed by actual patch planner/commit; all FS is virtual.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";

export function createPatchNatives(ports, files) {
  const { guard } = ports;
  let hashCount = 0,
    hashBytes = 0,
    uuidCount = 0,
    allocations = 0;
  const allocate = guard((size) => {
    assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 16 * 1024 * 1024 + 1);
    assert.ok(++allocations <= 8192);
  });
  const encoding = guard((value = "utf8") => {
    assert.ok(["utf8", "utf-8", "hex", "base64"].includes(value));
    return value;
  });
  const buffer = Object.freeze({
    alloc: guard((size, fill = 0) => {
      allocate(size);
      assert.ok(Number.isInteger(fill) && fill >= 0 && fill <= 255);
      return Buffer.alloc(size, fill);
    }),
    from: guard((value, code) => {
      assert.ok(typeof value === "string" || ArrayBuffer.isView(value) || Array.isArray(value));
      if (Array.isArray(value)) {
        assert.ok(value.length <= 16 * 1024 * 1024);
        assert.ok(value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255));
      } else ports.bytes(value, 32 * 1024 * 1024);
      const result =
        typeof value === "string"
          ? Buffer.from(value, encoding(code))
          : ArrayBuffer.isView(value)
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : Buffer.from(value);
      allocate(result.length);
      return Buffer.from(result);
    }),
    concat: guard((items, length) => {
      assert.ok(Array.isArray(items) && items.length <= 2048 && items.every(Buffer.isBuffer));
      const total = items.reduce((sum, row) => sum + row.length, 0);
      assert.ok(total <= 32 * 1024 * 1024);
      assert.ok(length === undefined || (Number.isSafeInteger(length) && length === total));
      assert.ok(++allocations <= 8192);
      return Buffer.concat(items, length);
    }),
    isBuffer: Buffer.isBuffer,
    byteLength: guard((value, code = "utf8") => {
      assert.equal(typeof value, "string");
      encoding(code);
      ports.bytes(value, 32 * 1024 * 1024);
      return Buffer.byteLength(value, code);
    }),
  });
  const hash = guard((algorithm, options) => {
    assert.equal(algorithm, "sha256");
    assert.equal(options, undefined);
    assert.ok(++hashCount <= 512);
    const original = createHash(algorithm);
    let used = 0,
      done = false;
    const unit = {
      update: guard((value, code) => {
        assert.equal(done, false);
        assert.ok(typeof value === "string" || ArrayBuffer.isView(value));
        if (code !== undefined) assert.ok(code === "utf8" || code === "utf-8");
        const length = ports.bytes(value, 64 * 1024 * 1024);
        assert.ok((used += length) <= 64 * 1024 * 1024);
        assert.ok((hashBytes += length) <= 256 * 1024 * 1024);
        original.update(value, code);
        return unit;
      }),
      digest: guard((code) => {
        assert.equal(done, false);
        assert.ok(code === undefined || code === "hex");
        done = true;
        return original.digest(code);
      }),
    };
    return Object.freeze(unit);
  });
  const randomUUID = guard(() => {
    assert.ok(++uuidCount <= 512);
    return "00000000-0000-4000-8000-" + uuidCount.toString(16).padStart(12, "0");
  });
  const purePath = (name) =>
    guard((...args) => {
      assert.ok(args.length > 0 && args.length <= 8);
      for (const value of args) {
        assert.equal(typeof value, "string");
        ports.bytes(value, 8192);
      }
      const value =
        name === "resolve" ? path.posix.resolve(files.root, ...args) : path.posix[name](...args);
      if (typeof value === "string") ports.bytes(value, 16 * 1024);
      return value;
    });
  class FiniteDecoder extends TextDecoder {
    constructor(code = "utf-8", options) {
      guard(() => {
        assert.ok(code === "utf-8" || code === "utf8");
        assert.ok(
          options === undefined ||
            Object.keys(options).every((name) => ["fatal", "ignoreBOM"].includes(name)),
        );
      })();
      super(code, options);
    }
    decode(value, options) {
      return guard(() => {
        if (value !== undefined) ports.bytes(value, 32 * 1024 * 1024);
        assert.ok(
          options === undefined ||
            (Object.keys(options).length === 1 && typeof options.stream === "boolean"),
        );
        return super.decode(value, options);
      })();
    }
  }
  const process = Object.freeze({
    platform: "linux",
    env: Object.freeze({}),
    pid: 1,
    cwd: () => files.root,
    exit: () => ports.deny("process.exit"),
    kill: () => ports.deny("process.kill"),
  });
  const bindings = {
    Buffer: buffer,
    Error,
    TypeError,
    RangeError,
    AggregateError,
    Uint8Array,
    TextDecoder: FiniteDecoder,
    process,
  };
  const units = Object.freeze({
    "node:fs": files.sync,
    "node:fs/promises": files.api,
    "node:path": Object.freeze({
      sep: "/",
      basename: purePath("basename"),
      dirname: purePath("dirname"),
      isAbsolute: purePath("isAbsolute"),
      join: purePath("join"),
      relative: purePath("relative"),
      resolve: purePath("resolve"),
      normalize: purePath("normalize"),
      extname: purePath("extname"),
    }),
    "node:crypto": Object.freeze({ createHash: hash, randomUUID }),
    "node:os": Object.freeze({ homedir: guard(() => files.root) }),
    "node:buffer": Object.freeze({ Buffer: buffer }),
    "node:util": Object.freeze({ TextDecoder: FiniteDecoder }),
  });
  return { bindings, units, counters: () => ({ hashCount, hashBytes, uuidCount, allocations }) };
}
