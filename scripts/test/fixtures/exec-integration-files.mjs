// DDD24 B/C3: original history/input/output modules use these virtual original handles.
import assert from "node:assert/strict";
import path from "node:path";

export function createIntegrationFiles(ports) {
  const { guard, deny } = ports;
  const records = new Map(),
    handles = new Set(),
    plans = [];
  const calls = [];
  let inode = 100,
    operations = 0,
    allocated = 0;
  const canonical = guard((value) => {
    assert.equal(typeof value, "string");
    assert.ok(value.length <= 1024 && !value.includes("\0") && !value.includes("\\"));
    const result = path.posix.resolve(value);
    assert.ok(
      result === "/" || result === "/exec-integration" || result.startsWith("/exec-integration/"),
    );
    assert.ok(!value.split("/").includes(".."));
    return result;
  });
  let failureFactory;
  const setFailureFactory = guard((factory) => {
    assert.equal(failureFactory, undefined);
    assert.equal(typeof factory, "function");
    failureFactory = factory;
  });
  const fail = guard((code, message = "virtual integration " + code) => {
    assert.ok(typeof code === "string" && code.length <= 64);
    return failureFactory === undefined
      ? Object.assign(new Error(message), { code })
      : failureFactory(message, code);
  });
  const invoke = guard(async (op, target) => {
    assert.ok(++operations <= 4096);
    calls.push({ op, path: target });
    const index = plans.findIndex(
      (plan) =>
        plan.op === op &&
        (plan.path === undefined || plan.path === target) &&
        (plan.suffix === undefined || target.endsWith(plan.suffix)),
    );
    if (index < 0) return {};
    const plan = plans.splice(index, 1)[0];
    if (plan.gate !== undefined) {
      assert.ok(ports.state.gates.has(plan.gate));
      await plan.gate.promise;
    }
    if (plan.error !== undefined) throw plan.error;
    return plan;
  });
  const plan = guard((value) => {
    assert.ok(plans.length < 64);
    assert.ok(
      [
        "open",
        "read",
        "write",
        "sync",
        "close",
        "stat",
        "mkdir",
        "opendir",
        "dirClose",
        "copyFile",
      ].includes(value.op),
    );
    assert.ok(
      Object.keys(value).every((key) =>
        ["op", "path", "suffix", "gate", "error", "partial"].includes(key),
      ),
    );
    if (value.path !== undefined) canonical(value.path);
    if (value.suffix !== undefined)
      assert.ok(typeof value.suffix === "string" && value.suffix.length <= 64);
    if (value.gate !== undefined) assert.ok(ports.state.gates.has(value.gate));
    if (value.partial !== undefined)
      assert.ok(Number.isInteger(value.partial) && value.partial >= 0 && value.partial <= 65536);
    plans.push({ ...value });
  });
  const newRecord = guard((target, directory, raw = Buffer.alloc(0)) => {
    assert.ok(records.size < 256);
    ports.bytes(raw, 32 * 1024 * 1024);
    assert.ok((allocated += raw.length) <= 64 * 1024 * 1024);
    const row = {
      path: target,
      directory,
      bytes: Buffer.from(raw),
      ino: ++inode,
      mtime: ports.state.now,
      revision: 0,
    };
    records.set(target, row);
    return row;
  });
  const directory = guard((target) => {
    target = canonical(target);
    const current = records.get(target);
    if (current !== undefined) {
      if (!current.directory) throw fail("ENOTDIR");
      return current;
    }
    if (target !== "/") directory(path.posix.dirname(target));
    return newRecord(target, true);
  });
  const seed = guard((target, value) => {
    target = canonical(target);
    assert.equal(records.has(target), false, "seed cannot overwrite an existing source");
    directory(path.posix.dirname(target));
    return newRecord(target, false, Buffer.isBuffer(value) ? value : Buffer.from(value));
  });
  const info = guard((row, options) => {
    assert.ok(options === undefined || options.bigint === true || options.bigint === false);
    const big = options?.bigint === true;
    return {
      dev: big ? 24n : 24,
      ino: big ? BigInt(row.ino) : row.ino,
      size: big ? BigInt(row.bytes.length) : row.bytes.length,
      mtimeMs: row.mtime,
      ctimeMs: row.mtime,
      mtimeNs: BigInt(row.mtime) * 1000000n + BigInt(row.revision),
      ctimeNs: BigInt(row.mtime) * 1000000n + BigInt(row.revision),
      mode: big ? 33152n : 33152,
      isFile: () => !row.directory,
      isDirectory: () => row.directory,
      isSymbolicLink: () => false,
    };
  });
  const lookup = guard((target) => {
    const row = records.get(canonical(target));
    if (row === undefined) throw fail("ENOENT");
    return row;
  });
  const stat = guard(async (target, options) => {
    if (target === "/.git") {
      await invoke("stat", target);
      throw fail("ENOENT");
    }
    target = canonical(target);
    await invoke("stat", target);
    return info(lookup(target), options);
  });
  const resize = guard((row, length) => {
    assert.ok(Number.isInteger(length) && length >= 0 && length <= 32 * 1024 * 1024);
    allocated += length - row.bytes.length;
    assert.ok(allocated >= 0 && allocated <= 64 * 1024 * 1024);
    if (length !== row.bytes.length) {
      const next = Buffer.alloc(length);
      row.bytes.copy(next);
      row.bytes = next;
    }
    row.revision++;
    row.mtime = ports.state.now;
  });
  const open = guard(async (target, flags) => {
    target = canonical(target);
    assert.ok(["r", "r+", "wx", "wx+", "ax+", "a+", 1026].includes(flags));
    await invoke("open", target);
    let row = records.get(target);
    const exclusive = flags === "wx" || flags === "wx+" || flags === "ax+";
    if (row !== undefined && exclusive) throw fail("EEXIST");
    if (row === undefined) {
      if (["r", "r+", 1026].includes(flags)) throw fail("ENOENT");
      lookup(path.posix.dirname(target));
      row = newRecord(target, false);
    }
    if (row.directory) throw fail("EISDIR");
    assert.ok(handles.size < 512);
    const original = row;
    let closed = false,
      position = 0,
      closePending,
      reads = 0,
      writes = 0,
      closes = 0;
    const ready = guard(() => assert.equal(closed, false, "original descriptor is closed"));
    const handle = {
      path: target,
      flags,
      get closed() {
        return closed;
      },
      stat: guard(async (options) => {
        ready();
        await invoke("stat", target);
        return info(original, options);
      }),
      read: guard(async (buffer, offset = 0, length = buffer.byteLength, at = null) => {
        ready();
        assert.ok(++reads <= 1024);
        assert.ok(ArrayBuffer.isView(buffer));
        assert.ok(
          Number.isInteger(offset) &&
            offset >= 0 &&
            Number.isInteger(length) &&
            length >= 0 &&
            length <= 65536 &&
            offset + length <= buffer.byteLength,
        );
        const receipt = await invoke("read", target),
          start = at === null ? position : at;
        assert.ok(Number.isInteger(start) && start >= 0);
        const count = Math.min(
          length,
          receipt.partial ?? length,
          Math.max(0, original.bytes.length - start),
        );
        original.bytes.copy(buffer, offset, start, start + count);
        if (at === null) position += count;
        return { bytesRead: count, buffer };
      }),
      write: guard(async (value, offset = 0, length, at = null) => {
        ready();
        assert.notEqual(flags, "r");
        assert.ok(++writes <= 1024);
        let raw;
        if (typeof value === "string") {
          assert.ok(offset === null || Number.isInteger(offset));
          assert.ok(length === undefined || length === "utf8");
          raw = Buffer.from(value);
          at = offset;
          offset = 0;
          length = raw.length;
        } else {
          assert.ok(ArrayBuffer.isView(value));
          raw = value;
          length ??= raw.byteLength - offset;
        }
        assert.ok(
          Number.isInteger(offset) &&
            offset >= 0 &&
            Number.isInteger(length) &&
            length >= 0 &&
            length <= 65536 &&
            offset + length <= raw.byteLength,
        );
        const receipt = await invoke("write", target),
          append = ["a+", "ax+", 1026].includes(flags);
        const start = append ? original.bytes.length : at === null ? position : at;
        assert.ok(Number.isInteger(start) && start >= 0);
        const count = Math.min(length, receipt.partial ?? length);
        resize(original, Math.max(original.bytes.length, start + count));
        Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).copy(
          original.bytes,
          start,
          offset,
          offset + count,
        );
        if (at === null) position = start + count;
        return { bytesWritten: count, buffer: value };
      }),
      writeFile: guard(async (value, encoding) => {
        ready();
        assert.notEqual(flags, "r");
        assert.ok(encoding === undefined || encoding === "utf8");
        const raw = Buffer.isBuffer(value) ? value : Buffer.from(value);
        ports.bytes(raw, 32 * 1024 * 1024);
        for (let start = 0; start < raw.length;) {
          const receipt = await handle.write(raw, start, Math.min(65536, raw.length - start), null);
          assert.ok(receipt.bytesWritten > 0);
          start += receipt.bytesWritten;
        }
      }),
      appendFile: guard((value, encoding) => handle.writeFile(value, encoding)),
      truncate: guard(async (length = 0) => {
        ready();
        assert.notEqual(flags, "r");
        resize(original, length);
      }),
      sync: guard(async () => {
        ready();
        await invoke("sync", target);
      }),
      close: guard(() => {
        if (closed) return Promise.resolve();
        if (closePending !== undefined) return closePending;
        assert.ok(++closes <= 8);
        const pending = (async () => {
          await invoke("close", target);
          closed = true;
        })();
        closePending = ports.ownJob(pending, "original virtual FD close");
        void closePending.then(
          () => {
            closePending = undefined;
          },
          () => {
            closePending = undefined;
          },
        );
        return closePending;
      }),
    };
    handles.add(handle);
    return handle;
  });
  const list = guard((target) => {
    target = canonical(target);
    if (!lookup(target).directory) throw fail("ENOTDIR");
    const result = [...records.values()].filter(
      (row) => row.path !== target && path.posix.dirname(row.path) === target,
    );
    assert.ok(result.length <= 256);
    return result;
  });
  const entry = (row) => ({
    name: path.posix.basename(row.path),
    isFile: () => !row.directory,
    isDirectory: () => row.directory,
    isSymbolicLink: () => false,
  });
  const readdir = guard(async (target, options) =>
    list(target).map((row) =>
      options?.withFileTypes ? entry(row) : path.posix.basename(row.path),
    ),
  );
  const opendir = guard(async (target) => {
    target = canonical(target);
    await invoke("opendir", target);
    const rows = list(target);
    assert.ok(handles.size < 512);
    let cursor = 0,
      closed = false;
    const handle = {
      path: target,
      get closed() {
        return closed;
      },
      read: guard(async () => {
        assert.equal(closed, false);
        return cursor < rows.length ? entry(rows[cursor++]) : null;
      }),
      close: guard(async () => {
        if (!closed) {
          await invoke("dirClose", target);
          closed = true;
        }
      }),
    };
    handles.add(handle);
    return handle;
  });
  const readFile = guard(async (target, encoding) => {
    const row = lookup(target);
    assert.equal(row.directory, false);
    ports.bytes(row.bytes, 32 * 1024 * 1024);
    assert.ok(encoding === undefined || encoding === "utf8");
    return encoding === "utf8" ? row.bytes.toString("utf8") : Buffer.from(row.bytes);
  });
  const mkdir = guard(async (target, options) => {
    target = canonical(target);
    assert.ok(options?.recursive === true || options === undefined);
    await invoke("mkdir", target);
    directory(target);
  });
  const copyFile = guard(async (source, target, flags) => {
    source = canonical(source);
    target = canonical(target);
    assert.equal(flags, 1);
    assert.ok(target.includes(".arc-"));
    await invoke("copyFile", target);
    assert.equal(records.has(target), false);
    const original = lookup(source);
    assert.equal(original.directory, false);
    directory(path.posix.dirname(target));
    newRecord(target, false, original.bytes);
  });
  const close = guard(async () => {
    const errors = [];
    for (const handle of handles) {
      try {
        await handle.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "original virtual handles did not close", {
        cause: errors[0],
      });
  });
  const assertClosed = guard(() => {
    for (const handle of handles)
      assert.equal(handle.closed, true, "original virtual handle remains owned");
    assert.equal(plans.length, 0, "unused planned virtual IO");
  });
  directory("/exec-integration/project");
  directory("/exec-integration/other-project");
  directory("/exec-integration/state");
  directory("/exec-integration/home");
  return {
    seed,
    directory,
    plan,
    calls,
    handles,
    records,
    close,
    assertClosed,
    setFailureFactory,
    failure: fail,
    get allocatedBytes() {
      return allocated;
    },
    api: {
      open,
      lstat: stat,
      stat,
      readFile,
      readdir,
      opendir,
      mkdir,
      realpath: guard(async (target) => {
        target = canonical(target);
        lookup(target);
        return target;
      }),
      writeFile: guard(async (target, value, encoding) => {
        const handle = await open(target, "wx");
        try {
          await handle.writeFile(value, encoding);
        } finally {
          await handle.close();
        }
      }),
      copyFile,
      rename: () => deny("virtual history rewrite not in B/C3 contract"),
      unlink: () => deny("unlink"),
      rm: () => deny("rm"),
      rmdir: () => deny("rmdir"),
      symlink: () => deny("symlink"),
      chmod: () => deny("chmod"),
      mkdtemp: () => deny("mkdtemp"),
    },
  };
}
