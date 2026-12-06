import assert from "node:assert/strict";
import path from "node:path";

// This namespace contains only this fixture's in-memory files and original handle objects.
export function createImageFilesPort(ports) {
  const { guard, step, deny, ownPromise } = ports;
  const records = new Map(),
    handles = [],
    plans = [],
    calls = [];
  let serial = 0,
    operations = 0;
  const canonical = guard((value) => {
    assert.equal(typeof value, "string");
    assert.ok(value.length <= 4096 && !value.includes("\0"));
    const result = path.posix.resolve(value);
    assert.ok(result === "/image-session" || result.startsWith("/image-session/"), result);
    return result;
  });
  const check = guard((kind, file) => {
    step("image virtual " + kind);
    assert.ok(++operations <= 2048 && calls.length < 2048);
    calls.push({ kind, file });
  });
  let errorFactory = (code, file) => Object.assign(new Error(code + " " + file), { code });
  const ioError = (code, file) => errorFactory(code, file);
  const setErrorFactory = guard((factory) => {
    assert.equal(typeof factory, "function");
    errorFactory = factory;
  });
  const total = guard(() => {
    assert.ok(records.size <= 128);
    assert.ok(
      [...records.values()].reduce((sum, row) => sum + row.bytes.length, 0) <= 32 * 1024 * 1024,
    );
  });
  const seed = guard((file, bytes, kind = "file", target) => {
    file = canonical(file);
    assert.ok(["file", "directory", "symlink"].includes(kind));
    assert.equal(records.has(file), false, "seed does not replace an existing record");
    ports.bytes(bytes, 5 * 1024 * 1024 + 1);
    const row = { ino: ++serial, tick: 1, bytes: Buffer.from(bytes), kind, target };
    records.set(file, row);
    total();
    return row;
  });
  seed("/image-session", Buffer.alloc(0), "directory");
  const info = guard((row, options = {}) => {
    assert.ok(options.bigint === undefined || options.bigint === true);
    const scalar = (value) => (options.bigint ? BigInt(value) : value);
    return {
      dev: scalar(1),
      ino: scalar(row.ino),
      size: scalar(row.bytes.length),
      mtimeNs: BigInt(row.tick),
      ctimeNs: BigInt(row.tick),
      mtimeMs: row.tick / 1000000,
      isFile: () => row.kind === "file",
      isDirectory: () => row.kind === "directory",
      isSymbolicLink: () => row.kind === "symlink",
    };
  });
  const stat = guard(async (file, options = {}) => {
    file = canonical(file);
    check("lstat", file);
    const row = records.get(file);
    if (!row) throw ioError("ENOENT", file);
    return info(row, options);
  });
  const realpath = guard(async (file) => {
    file = canonical(file);
    check("realpath", file);
    const row = records.get(file);
    if (!row) throw ioError("ENOENT", file);
    // A fixed ordinary escape target remains data; no host lookup is performed.
    return row.kind === "symlink" ? row.target : file;
  });
  const mkdir = guard(async (file, options) => {
    file = canonical(file);
    check("mkdir", file);
    assert.ok(options?.recursive === undefined || options.recursive === true);
    assert.ok(options?.mode === undefined || options.mode === 0o700);
    if (options?.recursive !== true) {
      if (records.has(file)) throw ioError("EEXIST", file);
      const parent = records.get(path.posix.dirname(file));
      if (!parent) throw ioError("ENOENT", file);
      assert.equal(parent.kind, "directory", "mkdir cannot follow a virtual parent link");
      seed(file, Buffer.alloc(0), "directory");
      return;
    }
    const parts = file.split("/").filter(Boolean);
    for (let index = 1; index <= parts.length; index++) {
      const current = "/" + parts.slice(0, index).join("/");
      if (!records.has(current)) seed(current, Buffer.alloc(0), "directory");
      assert.equal(records.get(current).kind, "directory");
    }
  });
  const planOpen = guard((plan = {}) => {
    assert.ok(plans.length < 32);
    if (plan.gate) assert.ok(ports.state.gates.has(plan.gate));
    if (plan.closeGate) assert.ok(ports.state.gates.has(plan.closeGate));
    assert.ok(
      plan.readLimit === undefined ||
        (Number.isInteger(plan.readLimit) && plan.readLimit > 0 && plan.readLimit <= 65536),
    );
    assert.ok(
      plan.writeLimit === undefined ||
        (Number.isInteger(plan.writeLimit) && plan.writeLimit > 0 && plan.writeLimit <= 65536),
    );
    assert.ok(
      plan.closeErrors === undefined ||
        (Array.isArray(plan.closeErrors) && plan.closeErrors.length <= 4),
    );
    plans.push(plan);
  });
  const open = guard(async (file, mode, permission) => {
    file = canonical(file);
    check("open", file);
    assert.ok(
      handles.length < 64 && plans.length > 0,
      "every original FD has an explicit finite plan",
    );
    assert.ok(mode === "r" || mode === "wx");
    const plan = plans.shift();
    if (plan.openError) throw plan.openError;
    let row = records.get(file);
    if (mode === "wx") {
      assert.equal(permission, 0o600);
      if (row) throw ioError("EEXIST", file);
      row = seed(file, Buffer.alloc(0));
    } else if (!row) throw ioError("ENOENT", file);
    const handle = {
      file,
      row,
      mode,
      closed: false,
      closeCalls: 0,
      statCalls: 0,
      readCalls: 0,
      writeCalls: 0,
      syncCalls: 0,
      pendingClose: undefined,
    };
    handles.push(handle);
    const active = guard((kind) => {
      check(kind, file);
      assert.equal(handle.closed, false);
    });
    handle.stat = guard(async (options = {}) => {
      active("fd.stat");
      assert.ok(++handle.statCalls <= 8);
      if (plan.statError) throw plan.statError;
      return info(row, options);
    });
    handle.read = guard(async (buffer, offset, length, position) => {
      active("fd.read");
      assert.equal(mode, "r");
      assert.ok(++handle.readCalls <= 128 && Buffer.isBuffer(buffer));
      assert.ok(Number.isInteger(offset) && Number.isInteger(length) && Number.isInteger(position));
      assert.ok(
        offset >= 0 &&
          length > 0 &&
          length <= 65536 &&
          position >= 0 &&
          offset + length <= buffer.length,
      );
      if (plan.gate && handle.readCalls === 1) await plan.gate.promise;
      if (plan.readError) throw plan.readError;
      const bytesRead = Math.max(
        0,
        Math.min(length, plan.readLimit ?? length, row.bytes.length - position),
      );
      row.bytes.copy(buffer, offset, position, position + bytesRead);
      if (plan.afterRead) guard(plan.afterRead)(row, handle);
      return { bytesRead, buffer };
    });
    handle.write = guard(async (buffer, offset, length, position) => {
      active("fd.write");
      assert.equal(mode, "wx");
      assert.ok(++handle.writeCalls <= 128 && ArrayBuffer.isView(buffer));
      assert.ok(Number.isInteger(offset) && Number.isInteger(length) && Number.isInteger(position));
      assert.ok(
        offset >= 0 &&
          length > 0 &&
          length <= 65536 &&
          position >= 0 &&
          offset + length <= buffer.byteLength,
      );
      if (plan.writeError) throw plan.writeError;
      const bytesWritten = Math.min(length, plan.writeLimit ?? length);
      assert.ok(bytesWritten > 0);
      const next = Buffer.alloc(Math.max(row.bytes.length, position + bytesWritten));
      row.bytes.copy(next);
      Buffer.from(buffer.buffer, buffer.byteOffset + offset, bytesWritten).copy(next, position);
      row.bytes = next;
      row.tick++;
      total();
      return { bytesWritten, buffer };
    });
    handle.sync = guard(async () => {
      active("fd.sync");
      assert.ok(++handle.syncCalls <= 1);
      if (plan.syncError) throw plan.syncError;
    });
    handle.writeFile = guard(async (text, encoding) => {
      active("fd.writeFile");
      assert.equal(mode, "wx");
      assert.equal(encoding, "utf8");
      assert.equal(row.bytes.length, 0);
      ports.bytes(text, 64 * 1024);
      const bytes = Buffer.from(text, "utf8");
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.write(
          bytes,
          offset,
          Math.min(65536, bytes.length - offset),
          offset,
        );
        offset += result.bytesWritten;
      }
    });
    handle.close = guard(() => {
      check("fd.close", file);
      assert.ok(++handle.closeCalls <= 8);
      if (handle.closed) return Promise.resolve();
      if (handle.pendingClose) return handle.pendingClose;
      const pending = Promise.resolve().then(async () => {
        if (plan.closeGate && handle.closeCalls === 1) {
          assert.ok(ports.state.gates.has(plan.closeGate));
          await plan.closeGate.promise;
        }
        if (plan.closeErrors?.length) throw plan.closeErrors.shift();
        handle.closed = true;
      });
      handle.pendingClose = ownPromise(pending, "same original image FD close");
      void pending.then(
        () => {
          handle.pendingClose = undefined;
        },
        () => {
          handle.pendingClose = undefined;
        },
      );
      return handle.pendingClose;
    });
    return handle;
  });
  const replaceBytes = guard((file, bytes) => {
    file = canonical(file);
    assert.ok(records.has(file));
    ports.bytes(bytes, 5 * 1024 * 1024 + 1);
    records.get(file).bytes = Buffer.from(bytes);
    records.get(file).tick++;
    total();
  });
  const close = guard(async () => {
    for (const handle of handles) if (!handle.closed) await handle.close();
  });
  const readRawHistory = guard(async (file, encoding) => {
    file = canonical(file);
    check("readFile raw history", file);
    assert.match(file, /^\/image-session\/(?:history|data\/sessions)\/[a-z0-9-]+\.jsonl$/);
    assert.equal(encoding, "utf8");
    const row = records.get(file);
    if (!row) throw ioError("ENOENT", file);
    assert.equal(row.kind, "file");
    ports.bytes(row.bytes, 64 * 1024);
    return new TextDecoder("utf-8", { fatal: true }).decode(row.bytes);
  });
  const prove = guard(() => {
    assert.equal(plans.length, 0, "all original FD plans consumed");
    assert.ok(
      handles.every((handle) => handle.closed),
      "all original FDs confirmed closed",
    );
    assert.equal(calls.filter((call) => call.kind === "rm" || call.kind === "unlink").length, 0);
  });
  return {
    records,
    handles,
    calls,
    seed,
    planOpen,
    replaceBytes,
    close,
    prove,
    setErrorFactory,
    readRawHistory,
    fs: {
      lstat: stat,
      stat,
      realpath,
      mkdir,
      open,
      opendir: () => deny("image opendir"),
      rm: () => deny("image rm"),
      unlink: () => deny("image unlink"),
      rename: () => deny("image rename"),
      readFile: () => deny("unbounded image readFile"),
      writeFile: () => deny("unbounded image writeFile"),
    },
  };
}
