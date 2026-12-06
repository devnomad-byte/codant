// Original virtual FileHandles only; this provider never accesses native files.
import assert from "node:assert/strict";

export function createExecIoFiles(ports) {
  const records = new Map(),
    plans = new Map(),
    descriptors = [],
    attempts = [],
    directories = [];
  const { guard } = ports;
  let operations = 0,
    storedBytes = 0;
  const step = guard(() => assert.ok(++operations <= 2048, "finite FileHandle operations"));
  const pathOf = guard((path) => {
    assert.equal(typeof path, "string");
    assert.match(path, /^\/exec-io-fixture\/(?:images|output)\/[A-Za-z0-9_.-]{1,64}$/);
    return path;
  });
  const replace = guard((row, bytes) => {
    assert.ok(Buffer.isBuffer(bytes) && bytes.length <= 16 * 1024 * 1024);
    const total = storedBytes - row.bytes.length + bytes.length;
    assert.ok(total <= 64 * 1024 * 1024);
    row.bytes = Buffer.from(bytes);
    storedBytes = total;
  });
  const seed = guard((path, bytes) => {
    step();
    pathOf(path);
    assert.ok(!records.has(path) && records.size < 24);
    assert.ok(Buffer.isBuffer(bytes));
    const row = {
      path,
      bytes: Buffer.alloc(0),
      dev: 1n,
      ino: BigInt(records.size + 1),
      mtimeNs: 100n,
      ctimeNs: 100n,
    };
    replace(row, bytes);
    records.set(path, row);
    return row;
  });
  const planOpen = guard((path, plan = {}) => {
    step();
    pathOf(path);
    assert.ok(!plans.has(path) && plans.size < 32);
    assert.ok(
      plan &&
        typeof plan === "object" &&
        Object.keys(plan).every((key) =>
          [
            "openError",
            "openGate",
            "statError",
            "readError",
            "readGate",
            "writeError",
            "writeGate",
            "closeErrors",
            "closeGates",
            "maxRead",
            "maxWrite",
            "statAfter",
            "regular",
            "reportedSize",
            "readReceipt",
            "writeReceipt",
          ].includes(key),
        ),
    );
    for (const name of ["openGate", "readGate", "writeGate"]) {
      if (plan[name] !== undefined) assert.ok(ports.state.gates.has(plan[name]));
    }
    for (const name of ["closeErrors", "closeGates"]) {
      if (plan[name] !== undefined) assert.ok(Array.isArray(plan[name]) && plan[name].length <= 4);
    }
    for (const gate of plan.closeGates ?? [])
      if (gate !== undefined) assert.ok(ports.state.gates.has(gate));
    for (const name of ["maxRead", "maxWrite"]) {
      if (plan[name] !== undefined)
        assert.ok(Number.isInteger(plan[name]) && plan[name] > 0 && plan[name] <= 65536);
    }
    for (const name of ["readReceipt", "writeReceipt"]) {
      if (plan[name] !== undefined)
        assert.ok(Number.isInteger(plan[name]) && plan[name] >= -1 && plan[name] <= 65537);
    }
    if (plan.regular !== undefined) assert.equal(typeof plan.regular, "boolean");
    if (plan.statAfter !== undefined) {
      assert.ok(
        plan.statAfter &&
          Object.keys(plan.statAfter).every((name) =>
            ["dev", "ino", "size", "mtimeNs", "ctimeNs"].includes(name),
          ),
      );
      assert.ok(Object.values(plan.statAfter).every((value) => typeof value === "bigint"));
    }
    if (plan.reportedSize !== undefined)
      assert.ok(
        typeof plan.reportedSize === "bigint" &&
          plan.reportedSize >= 0n &&
          plan.reportedSize <= 4n * 1024n * 1024n,
      );
    plans.set(path, plan);
  });
  const wait = guard(async (gate) => {
    if (gate === undefined) return;
    assert.ok(ports.state.gates.has(gate), "only registered original file gate");
    await gate.promise;
  });
  const fileError = (code) => Object.assign(new Error("finite file " + code), { code });
  const open = guard(async (path, flags) => {
    step();
    pathOf(path);
    assert.ok(["r", "r+", "wx"].includes(flags) && attempts.length < 64);
    attempts.push({ path, flags });
    const present = records.get(path);
    if (flags !== "wx" && !present) throw fileError("ENOENT");
    if (flags === "wx" && present) throw fileError("EEXIST");
    const plan = plans.get(path) ?? {};
    plans.delete(path);
    await wait(plan.openGate);
    if (plan.openError !== undefined) throw plan.openError;
    assert.ok(descriptors.length < 32);
    const row = present ?? seed(path, Buffer.alloc(0));
    const descriptor = {
      id: descriptors.length + 1,
      path,
      flags,
      plan,
      row,
      closed: false,
      stats: 0,
      reads: [],
      writes: [],
      truncations: [],
      closeAttempts: [],
      closePending: undefined,
    };
    const active = guard(() => {
      step();
      assert.equal(descriptor.closed, false, "original FD already closed");
    });
    descriptor.stat = guard(async (options) => {
      active();
      assert.ok(options === undefined || options.bigint === true);
      if (plan.statError !== undefined) throw plan.statError;
      const metadata = {
        dev: row.dev,
        ino: row.ino,
        size: plan.reportedSize ?? BigInt(row.bytes.length),
        mtimeNs: row.mtimeNs,
        ctimeNs: row.ctimeNs,
      };
      if (descriptor.stats++ > 0 && plan.statAfter !== undefined)
        Object.assign(metadata, plan.statAfter);
      return { ...metadata, isFile: guard(() => plan.regular !== false) };
    });
    descriptor.read = guard(async (buffer, offset, length, position) => {
      active();
      assert.equal(flags, "r");
      assert.ok(Buffer.isBuffer(buffer) && buffer.length <= 4 * 1024 * 1024 + 1);
      assert.ok([offset, length, position].every(Number.isInteger));
      assert.ok(
        offset >= 0 &&
          length > 0 &&
          length <= 65536 &&
          offset + length <= buffer.length &&
          position >= 0,
      );
      assert.ok(descriptor.reads.length < 128);
      const receipt = { offset, length, position };
      descriptor.reads.push(receipt);
      if (descriptor.reads.length === 1) await wait(plan.readGate);
      if (plan.readError !== undefined) throw plan.readError;
      const count = Math.min(
        length,
        plan.maxRead ?? length,
        Math.max(0, row.bytes.length - position),
      );
      row.bytes.copy(buffer, offset, position, position + count);
      receipt.bytesRead = plan.readReceipt ?? count;
      return { bytesRead: receipt.bytesRead, buffer };
    });
    descriptor.truncate = guard(async (length) => {
      active();
      assert.ok(flags === "r+" || flags === "wx");
      assert.equal(length, 0);
      assert.ok(descriptor.truncations.length < 2);
      descriptor.truncations.push({ length, previousBytes: row.bytes.length });
      replace(row, Buffer.alloc(0));
    });
    descriptor.write = guard(async (buffer, offset, length, position) => {
      active();
      assert.ok(flags === "r+" || flags === "wx");
      assert.ok(Buffer.isBuffer(buffer) && buffer.length <= 32768);
      assert.ok([offset, length, position].every(Number.isInteger));
      assert.ok(
        offset >= 0 &&
          length > 0 &&
          length <= 32768 &&
          offset + length <= buffer.length &&
          position >= 0 &&
          position <= 8 * 1024 * 1024,
      );
      assert.ok(descriptor.writes.length < 512);
      const receipt = { offset, length, position };
      descriptor.writes.push(receipt);
      if (descriptor.writes.length === 1) await wait(plan.writeGate);
      if (plan.writeError !== undefined) throw plan.writeError;
      const count = plan.writeReceipt === 0 ? 0 : Math.min(length, plan.maxWrite ?? length);
      const next = Buffer.alloc(Math.max(row.bytes.length, position + count));
      row.bytes.copy(next);
      buffer.copy(next, position, offset, offset + count);
      replace(row, next);
      receipt.bytesWritten = plan.writeReceipt ?? count;
      return { bytesWritten: receipt.bytesWritten, buffer };
    });
    descriptor.close = guard(() => {
      step();
      if (descriptor.closed) return Promise.resolve();
      if (descriptor.closePending !== undefined) return descriptor.closePending;
      assert.ok(descriptor.closeAttempts.length < 4, "bounded same-FD close attempts");
      const index = descriptor.closeAttempts.length,
        original = { index, confirmed: false };
      descriptor.closeAttempts.push(original);
      const pending = guard(async () => {
        await wait(plan.closeGates?.[index]);
        if (plan.closeErrors?.[index] !== undefined) throw plan.closeErrors[index];
        descriptor.closed = true;
        original.confirmed = true;
      })();
      descriptor.closePending = ports.ownPromise(pending, "original FileHandle close");
      pending.then(
        guard(() => {
          descriptor.closePending = undefined;
        }),
        guard((error) => {
          original.error = error;
          descriptor.closePending = undefined;
        }),
      );
      return descriptor.closePending;
    });
    descriptors.push(descriptor);
    return descriptor;
  });
  const mkdir = guard(async (path, options) => {
    step();
    assert.equal(path, "/exec-io-fixture/output");
    assert.ok(options && options.recursive === true && Object.keys(options).length === 1);
    assert.ok(directories.length < 32);
    directories.push(path);
  });
  const readStored = guard((path) => {
    pathOf(path);
    const row = records.get(path);
    assert.ok(row);
    return Buffer.from(row.bytes);
  });
  const close = guard(async () => {
    const errors = [];
    for (const descriptor of descriptors)
      if (!descriptor.closed) {
        try {
          await descriptor.close();
        } catch (error) {
          errors.push(error);
        }
      }
    if (errors.length)
      throw new AggregateError(errors, "original finite FDs remain unconfirmed", {
        cause: errors[0],
      });
  });
  const prove = guard(() => {
    for (const descriptor of descriptors) {
      assert.equal(descriptor.closed, true, "original FD close has not confirmed");
      assert.equal(descriptor.closePending, undefined);
      assert.ok(descriptor.closeAttempts.some((row) => row.confirmed));
    }
    assert.equal(plans.size, 0, "unused finite file plan");
  });
  return {
    api: { open, mkdir },
    seed,
    planOpen,
    readStored,
    records,
    descriptors,
    attempts,
    directories,
    get storedBytes() {
      return storedBytes;
    },
    close,
    prove,
  };
}
