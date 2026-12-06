// Pure memory FileHandles and publication ports; no native FS actuator or cleanup.
import assert from "node:assert/strict";
import path from "node:path";

export function createPatchFiles(ports) {
  const { guard, step, ownPromise } = ports;
  const root = "/patch-runtime",
    records = new Map(),
    handles = new Set(),
    plans = [];
  const events = [];
  let serial = 0,
    stamp = 0,
    readBytes = 0,
    removalDispatch = 0;
  const key = guard((value) => {
    assert.equal(typeof value, "string");
    ports.bytes(value, 8192);
    assert.equal(value.includes("\0"), false);
    const result = path.posix.resolve(root, value);
    assert.ok(result === root || result.startsWith(root + "/"), "outside finite filesystem");
    assert.ok(result.split("/").length <= 32);
    return result;
  });
  const ioError = (code, value) => Object.assign(new Error(code + ": " + value), { code });
  const record = guard((value) => {
    const file = key(value),
      found = records.get(file);
    if (!found) throw ioError("ENOENT", file);
    return found;
  });
  const content = guard((value) => {
    assert.ok(typeof value === "string" || ArrayBuffer.isView(value));
    ports.bytes(value, 16 * 1024 * 1024);
    return typeof value === "string"
      ? Buffer.from(value, "utf8")
      : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  });
  const total = guard(() => {
    assert.ok(records.size <= 128, "finite path/alias records");
    const unique = new Set(records.values());
    assert.ok(unique.size <= 128);
    assert.ok([...unique].reduce((sum, row) => sum + row.data.length, 0) <= 64 * 1024 * 1024);
  });
  const make = guard((kind, data = Buffer.alloc(0)) => {
    assert.ok(++serial <= 512);
    return {
      kind,
      data: Buffer.from(data),
      ino: BigInt(serial),
      tick: BigInt(++stamp),
      target: undefined,
    };
  });
  records.set(root, make("directory"));
  const note = guard((method, value, bytes = 0) => {
    step("virtual FS " + method);
    assert.ok(events.length < 4096);
    events.push({ method, path: key(value), bytes });
  });
  const statOf = guard((row, options) => {
    assert.ok(
      options === undefined || (Object.keys(options).length === 1 && options.bigint === true),
    );
    const big = options?.bigint === true;
    return {
      dev: big ? 1n : 1,
      ino: big ? row.ino : Number(row.ino),
      size: big ? BigInt(row.data.length) : row.data.length,
      mtimeNs: row.tick,
      ctimeNs: row.tick,
      mtimeMs: Number(row.tick),
      ctimeMs: Number(row.tick),
      nlink: big ? BigInt([...records.values()].filter((value) => value === row).length) : 1,
      isFile: () => row.kind === "file",
      isDirectory: () => row.kind === "directory",
      isSymbolicLink: () => row.kind === "symlink",
    };
  });
  const physical = guard((value) => {
    let file = key(value);
    for (let count = 0; count < 8; count++) {
      const row = record(file);
      if (row.kind !== "symlink") return file;
      file = key(row.target);
    }
    throw ioError("ELOOP", file);
  });
  const plan = guard((value) => {
    assert.ok(value && typeof value === "object" && plans.length < 32);
    assert.ok(
      ["open", "stat", "read", "close", "writeFile", "mkdir", "rename", "link"].includes(
        value.method,
      ),
    );
    if (value.gate) assert.ok(ports.state.gates.has(value.gate));
    assert.ok(value.error === undefined || value.error instanceof Error);
    plans.push({ ...value, path: value.path === undefined ? undefined : key(value.path) });
  });
  const before = guard(async (method, file) => {
    const index = plans.findIndex(
      (row) => row.method === method && (row.path === undefined || row.path === file),
    );
    if (index < 0) return;
    const [row] = plans.splice(index, 1);
    if (row.gate) await row.gate.promise;
    if (row.error) throw row.error;
  });
  const call = (label, operation) =>
    guard((...args) => ownPromise(operation(...args), "original virtual FS " + label));
  const readOptions = guard((options) => {
    assert.ok(options === undefined || options === "utf8" || options === "utf-8");
    return options;
  });
  const writeOptions = guard((options) => {
    assert.ok(
      options === undefined ||
        (options &&
          typeof options === "object" &&
          Object.keys(options).every((name) => ["flag", "encoding", "mode"].includes(name))),
    );
    if (options?.flag !== undefined) assert.ok(options.flag === "wx" || options.flag === "w");
    if (options?.encoding !== undefined) assert.ok(options.encoding === "utf8");
    if (options?.mode !== undefined)
      assert.ok(Number.isInteger(options.mode) && options.mode >= 0 && options.mode <= 0o777);
  });
  const mutate = guard((row, data) => {
    row.data = Buffer.from(data);
    row.tick = BigInt(++stamp);
    total();
  });
  const open = call("open", async (value, flags) => {
    const file = key(value);
    assert.ok(flags === "r" || flags === "wx");
    await before("open", file);
    let row = records.get(file);
    if (flags === "wx") {
      if (row) throw ioError("EEXIST", file);
      assert.equal(record(path.posix.dirname(file)).kind, "directory");
      row = make("file");
      records.set(file, row);
    } else {
      row = record(physical(file));
      if (row.kind !== "file") throw ioError("EISDIR", file);
    }
    assert.ok(handles.size < 128);
    const handle = {
      file,
      row,
      closed: false,
      closeCalls: 0,
      position: 0,
      closePending: undefined,
    };
    handle.stat = call("FD stat", async (options) => {
      assert.equal(handle.closed, false);
      note("FD stat", file);
      await before("stat", file);
      return statOf(row, options);
    });
    handle.read = call("FD read", async (buffer, offset, length, position) => {
      assert.equal(handle.closed, false);
      assert.ok(ArrayBuffer.isView(buffer) && Number.isInteger(offset) && offset >= 0);
      assert.ok(Number.isInteger(length) && length >= 0 && length <= 64 * 1024);
      assert.ok(offset + length <= buffer.byteLength);
      assert.ok(position === null || (Number.isInteger(position) && position >= 0));
      await before("read", file);
      const start = position === null ? handle.position : position;
      const count = Math.max(0, Math.min(length, row.data.length - start));
      if (count > 0)
        row.data.copy(
          Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength),
          offset,
          start,
          start + count,
        );
      handle.position = start + count;
      assert.ok((readBytes += count) <= 128 * 1024 * 1024);
      note("FD read", file, count);
      return { bytesRead: count, buffer };
    });
    handle.readFile = call("FD readFile", async (options) => {
      assert.equal(handle.closed, false);
      readOptions(options);
      await before("read", file);
      ports.bytes(row.data, 8 * 1024 * 1024 + 1);
      assert.ok((readBytes += row.data.length) <= 128 * 1024 * 1024);
      note("FD readFile", file, row.data.length);
      return options ? row.data.toString("utf8") : Buffer.from(row.data);
    });
    handle.writeFile = call("FD writeFile", async (value, options) => {
      assert.equal(handle.closed, false);
      assert.equal(flags, "wx");
      writeOptions(options);
      await before("writeFile", file);
      const data = content(value);
      mutate(row, data);
      note("FD writeFile", file, data.length);
    });
    handle.close = guard(() => {
      assert.ok(++handle.closeCalls <= 8);
      if (handle.closed) return ownPromise(Promise.resolve(), "already confirmed same FD");
      if (handle.closePending) return handle.closePending;
      const original = (async () => {
        await before("close", file);
        handle.closed = true;
        note("FD close", file);
      })();
      handle.closePending = ownPromise(original, "original same FD close");
      void original.then(
        () => {
          handle.closePending = undefined;
        },
        () => {
          handle.closePending = undefined;
        },
      );
      return handle.closePending;
    });
    handles.add(handle);
    note("open", file);
    return handle;
  });
  const api = {
    open,
    stat: call("stat", async (value, options) => {
      const file = key(value);
      await before("stat", file);
      note("stat", file);
      return statOf(record(physical(file)), options);
    }),
    readFile: call("readFile", async (value, options) => {
      const file = key(value);
      readOptions(options);
      await before("read", file);
      const row = record(physical(file));
      if (row.kind !== "file") throw ioError("EISDIR", file);
      ports.bytes(row.data, 8 * 1024 * 1024 + 1);
      assert.ok((readBytes += row.data.length) <= 128 * 1024 * 1024);
      note("readFile", file, row.data.length);
      return options ? row.data.toString("utf8") : Buffer.from(row.data);
    }),
    writeFile: call("writeFile", async (value, input, options) => {
      const file = key(value);
      writeOptions(options);
      await before("writeFile", file);
      const found = records.get(file);
      if (options?.flag === "wx" && found) throw ioError("EEXIST", file);
      if (found && found.kind !== "file") throw ioError("EISDIR", file);
      assert.equal(record(path.posix.dirname(file)).kind, "directory");
      const data = content(input),
        row = found ?? make("file");
      records.set(file, row);
      mutate(row, data);
      note("writeFile", file, data.length);
    }),
    mkdir: call("mkdir", async (value, options) => {
      const file = key(value);
      assert.ok(options && options.recursive === true && Object.keys(options).length === 1);
      await before("mkdir", file);
      const relative = path.posix.relative(root, file);
      let parent = root;
      for (const part of relative ? relative.split("/") : []) {
        parent += "/" + part;
        const found = records.get(parent);
        if (found && found.kind !== "directory") throw ioError("ENOTDIR", parent);
        if (!found) records.set(parent, make("directory"));
      }
      total();
      note("mkdir", file);
    }),
    rename: call("rename", async (from, to) => {
      const source = key(from),
        target = key(to);
      await before("rename", target);
      const row = record(source);
      assert.equal(row.kind, "file");
      assert.equal(record(path.posix.dirname(target)).kind, "directory");
      if (records.get(target)?.kind === "directory") throw ioError("EISDIR", target);
      records.set(target, row);
      records.delete(source);
      total();
      note("rename", target);
    }),
    link: call("link", async (from, to) => {
      const source = key(from),
        target = key(to);
      await before("link", target);
      const row = record(source);
      assert.equal(row.kind, "file");
      if (records.has(target)) throw ioError("EEXIST", target);
      assert.equal(record(path.posix.dirname(target)).kind, "directory");
      records.set(target, row);
      row.tick = BigInt(++stamp);
      total();
      note("link", target);
    }),
    rm: (...args) => {
      removalDispatch++;
      step("unexpected removal dispatch");
      return ports.deny("rm " + String(args[0]));
    },
    unlink: (...args) => {
      removalDispatch++;
      step("unexpected removal dispatch");
      return ports.deny("unlink " + String(args[0]));
    },
  };
  const sync = {
    statSync: guard((value, options) => {
      note("statSync", value);
      return statOf(record(physical(value)), options);
    }),
    lstatSync: guard((value, options) => {
      note("lstatSync", value);
      return statOf(record(value), options);
    }),
    realpathSync: guard((value) => {
      note("realpathSync", value);
      return physical(value);
    }),
  };
  const seed = guard((value, input = "", kind = "file") => {
    const file = key(value);
    assert.equal(records.has(file), false);
    assert.ok(kind === "file" || kind === "directory");
    assert.equal(record(path.posix.dirname(file)).kind, "directory");
    records.set(file, make(kind, content(input)));
    total();
    return file;
  });
  const overwrite = guard((value, input) => {
    const row = record(physical(value));
    assert.equal(row.kind, "file");
    mutate(row, content(input));
  });
  const hardlink = guard((value, existing) => {
    const file = key(value);
    assert.equal(records.has(file), false);
    const row = record(physical(existing));
    assert.equal(row.kind, "file");
    records.set(file, row);
    total();
  });
  const close = guard(async () => {
    const failures = [];
    for (const handle of handles)
      if (!handle.closed) {
        try {
          await handle.close();
        } catch (error) {
          failures.push(error);
        }
      }
    if (failures.length) throw new AggregateError(failures, "original virtual FD close failed");
  });
  const prove = guard(() => {
    assert.equal([...handles].filter((row) => !row.closed).length, 0, "same FD closure");
    assert.equal(plans.length, 0, "unused finite IO plans");
    assert.equal(removalDispatch, 0, "source removal was never dispatched");
  });
  const text = guard((value) => record(physical(value)).data.toString("utf8"));
  return {
    root,
    api,
    sync,
    records,
    handles,
    plans,
    events,
    plan,
    seed,
    overwrite,
    hardlink,
    text,
    key,
    close,
    prove,
    get removalDispatch() {
      return removalDispatch;
    },
  };
}
