// In-memory filesystem for the original history writer/consumers. Native IO is absent.
import assert from "node:assert/strict";
import path from "node:path";

export function createMcpRuntimeFiles(ports) {
  const { guard } = ports;
  const nodes = new Map(),
    handles = new Set(),
    plans = [],
    trace = [],
    faults = [];
  let inode = 1,
    stamp = 1,
    operations = 0;
  const fault = (code) => Object.assign(new Error("finite file " + code), { code });
  const boundedPath = guard((value) => {
    assert.equal(typeof value, "string");
    assert.ok(value.length <= 512 && !value.includes("\0"));
    assert.ok(value === "/mcp-fixture" || value.startsWith("/mcp-fixture/"));
    assert.equal(path.posix.normalize(value), value);
    return value;
  });
  const account = guard((operation, value, bytes = 0) => {
    const target = boundedPath(value);
    assert.ok(++operations <= 4096 && bytes <= 2 * 1024 * 1024);
    trace.push({ operation, path: target, bytes });
    return target;
  });
  const node = (value) => {
    const found = nodes.get(value);
    if (!found) throw fault("ENOENT");
    return found;
  };
  const stats = (row, bigint = false) => ({
    dev: bigint ? 1n : 1,
    ino: bigint ? BigInt(row.ino) : row.ino,
    size: bigint ? BigInt(row.bytes.length) : row.bytes.length,
    mtimeNs: BigInt(row.stamp),
    ctimeNs: BigInt(row.stamp),
    mtimeMs: row.stamp,
    ctimeMs: row.stamp,
    isFile: () => !row.directory,
    isDirectory: () => row.directory,
    isSymbolicLink: () => false,
  });
  const make = guard((value, directory = false, bytes = Buffer.alloc(0)) => {
    const target = boundedPath(value);
    assert.ok(nodes.size < 128 && bytes.length <= 2 * 1024 * 1024);
    const row = {
      path: target,
      directory,
      bytes: Buffer.from(bytes),
      ino: inode++,
      stamp: stamp++,
    };
    nodes.set(target, row);
    return row;
  });
  make("/mcp-fixture", true);
  const planned = guard(async (operation, target, attempt) => {
    const index = plans.findIndex(
      (plan) =>
        plan.operation === operation &&
        target.endsWith(plan.suffix) &&
        (plan.contains === undefined || node(target).bytes.includes(Buffer.from(plan.contains))),
    );
    if (index < 0) return;
    const [plan] = plans.splice(index, 1);
    if (plan.gate) await plan.gate.promise;
    if (plan.error) {
      if (operation === "close") {
        assert.ok(attempt && attempt.held.row === node(target));
        faults.push({
          plan,
          attempt,
          held: attempt.held,
          row: node(target),
          originalBytes: Buffer.from(node(target).bytes),
        });
      }
      throw plan.error;
    }
  });
  const checkTotal = guard(() => {
    assert.ok(
      [...nodes.values()].reduce((sum, row) => sum + row.bytes.length, 0) <= 8 * 1024 * 1024,
    );
  });
  const api = {
    stat: guard(async (value, options = {}) =>
      stats(node(account("stat-path", value)), options.bigint === true),
    ),
    lstat: guard(async (value, options = {}) =>
      stats(node(account("lstat", value)), options.bigint === true),
    ),
    realpath: guard(async (value) => {
      const target = account("realpath", value);
      node(target);
      return target;
    }),
    mkdir: guard(async (value, options = {}) => {
      const target = account("mkdir", value);
      const parts = target.split("/");
      for (let index = 2; index <= parts.length; index++) {
        const current = parts.slice(0, index).join("/");
        if (!nodes.has(current)) {
          if (!options.recursive && current !== target) throw fault("ENOENT");
          make(current, true);
        } else if (!node(current).directory) throw fault("ENOTDIR");
      }
    }),
    readdir: guard(async (value, options = {}) => {
      const target = account("readdir", value);
      assert.ok(node(target).directory);
      const rows = [...nodes.values()].filter(
        (row) => path.posix.dirname(row.path) === target && row.path !== target,
      );
      assert.ok(rows.length <= 128);
      return rows.map((row) =>
        options.withFileTypes
          ? {
              name: path.posix.basename(row.path),
              isFile: () => !row.directory,
              isDirectory: () => row.directory,
              isSymbolicLink: () => false,
            }
          : path.posix.basename(row.path),
      );
    }),
    readFile: guard(async (value, encoding) => {
      const target = account("readFile", value),
        row = node(target);
      assert.ok(!row.directory && row.bytes.length <= 256 * 1024);
      return encoding === "utf8" ? row.bytes.toString("utf8") : Buffer.from(row.bytes);
    }),
    open: guard(async (value, flags) => {
      const target = account("open", value);
      assert.ok(handles.size < 256);
      assert.ok(["r", "a", "a+", "wx", "wx+", "ax+", 1026].includes(flags));
      await planned("open", target);
      let row = nodes.get(target);
      if ((flags === "wx" || flags === "wx+" || flags === "ax+") && row) throw fault("EEXIST");
      if (
        !row &&
        (flags === "a" || flags === "a+" || flags === "wx" || flags === "wx+" || flags === "ax+")
      ) {
        if (!node(path.posix.dirname(target)).directory) throw fault("ENOTDIR");
        row = make(target);
      }
      if (!row) throw fault("ENOENT");
      assert.ok(!row.directory);
      const held = { row, closed: false, closeAttempts: [] };
      handles.add(held);
      const live = guard(() => {
        assert.ok(!held.closed && handles.has(held) && nodes.get(target) === row);
      });
      return {
        stat: guard(async (options = {}) => {
          live();
          account("stat", target);
          return stats(row, options.bigint === true);
        }),
        read: guard(async (buffer, offset, length, position) => {
          live();
          account("read", target, length);
          assert.ok(Buffer.isBuffer(buffer) && Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(Number.isSafeInteger(length) && length >= 0 && length <= 64 * 1024);
          assert.ok(
            offset + length <= buffer.length && Number.isSafeInteger(position) && position >= 0,
          );
          const bytesRead = Math.min(length, Math.max(0, row.bytes.length - position));
          row.bytes.copy(buffer, offset, position, position + bytesRead);
          return { bytesRead, buffer };
        }),
        write: guard(async (buffer, offset, length, position) => {
          live();
          account("write", target, length);
          assert.equal(flags, "wx");
          assert.ok(buffer instanceof Uint8Array);
          assert.ok(Number.isSafeInteger(offset) && offset >= 0);
          assert.ok(Number.isSafeInteger(length) && length > 0 && length <= 64 * 1024);
          assert.ok(offset + length <= buffer.byteLength);
          assert.ok(Number.isSafeInteger(position) && position >= 0);
          const size = Math.max(row.bytes.length, position + length);
          assert.ok(size <= 2 * 1024 * 1024);
          const next = Buffer.alloc(size);
          row.bytes.copy(next);
          next.set(buffer.subarray(offset, offset + length), position);
          row.bytes = next;
          row.stamp = stamp++;
          checkTotal();
          return { bytesWritten: length, buffer };
        }),
        appendFile: guard(async (value) => {
          live();
          const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
          account("appendFile", target, bytes.length);
          assert.ok(flags !== "r" && row.bytes.length + bytes.length <= 2 * 1024 * 1024);
          await planned("appendFile", target);
          row.bytes = Buffer.concat([row.bytes, bytes]);
          row.stamp = stamp++;
          checkTotal();
        }),
        sync: guard(async () => {
          live();
          account("sync", target);
          await planned("sync", target);
        }),
        close: guard(() => {
          if (held.closed) return Promise.resolve();
          live();
          const attempt = { held, row, settled: false, number: held.closeAttempts.length + 1 };
          held.closeAttempts.push(attempt);
          const original = (async () => {
            account("close", target);
            await planned("close", target, attempt);
            held.closed = true;
            handles.delete(held);
          })();
          attempt.original = original;
          attempt.observer = original.then(
            () => {
              attempt.settled = true;
            },
            (error) => {
              attempt.settled = true;
              attempt.error = error;
            },
          );
          return original;
        }),
      };
    }),
    writeFile: () => ports.deny("unapproved history writeFile"),
    rename: () => ports.deny("unapproved history rename"),
  };
  const files = {
    api: Object.freeze(api),
    constants: Object.freeze({ O_RDWR: 2, O_APPEND: 1024 }),
    trace,
    nodes,
    handles,
    faults,
    put: guard((value, text) => {
      const target = boundedPath(value);
      assert.equal(typeof text, "string");
      assert.ok(!nodes.has(target) && Buffer.byteLength(text) <= 256 * 1024);
      const parts = path.posix.dirname(target).split("/");
      for (let index = 2; index <= parts.length; index++) {
        const current = parts.slice(0, index).join("/");
        if (!nodes.has(current)) make(current, true);
      }
      make(target, false, Buffer.from(text));
      checkTotal();
    }),
    text: guard((value) => node(boundedPath(value)).bytes.toString("utf8")),
    plan: guard((plan) => {
      assert.ok(
        plans.length < 16 && ["open", "appendFile", "sync", "close"].includes(plan.operation),
      );
      assert.equal(typeof plan.suffix, "string");
      assert.ok(plan.suffix.length <= 128);
      assert.ok(!plan.gate || ports.runtimeGates.has(plan.gate));
      assert.ok(
        plan.contains === undefined ||
          (typeof plan.contains === "string" && plan.contains.length <= 256),
      );
      plans.push(plan);
    }),
    assertRecovered: guard((cause) => {
      const fault = faults.find((row) => row.plan.error === cause);
      assert.ok(fault && fault.attempt.error === cause && fault.attempt.settled);
      assert.equal(fault.attempt.held, fault.held);
      assert.equal(fault.held.row, fault.row);
      assert.equal(nodes.get(fault.row.path), fault.row);
      assert.ok(fault.originalBytes.includes(Buffer.from(fault.plan.contains)));
      assert.equal(fault.held.closeAttempts.length, 2);
      assert.ok(fault.held.closeAttempts[1].settled && !fault.held.closeAttempts[1].error);
      assert.ok(fault.held.closed && !handles.has(fault.held));
    }),
    assertSettled: guard(() => {
      assert.equal(plans.length, 0);
      assert.equal(handles.size, 0);
      checkTotal();
    }),
  };
  return files;
}
