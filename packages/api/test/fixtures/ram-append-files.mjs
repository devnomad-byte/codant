// DDD39 bounded in-memory filesystem. No native file operations or cleanup are available.
import assert from "node:assert/strict";
import { constants } from "node:fs";
import * as path from "node:path";

export function ramAppendFiles(root) {
  const files = new Map(),
    directories = new Map(),
    active = new Set(),
    calls = [];
  const hidden = new Set();
  let serial = 1,
    stamp = 1,
    closeFailures = 0,
    syncFailures = 0,
    writeFailure,
    writeGate;
  const error = (code) => Object.assign(new Error(`RAM ${code}`), { code });
  const resolve = (name) => {
    const target = path.resolve(String(name));
    assert.ok(target === root || target.startsWith(root + path.sep), "bounded RAM namespace");
    return target;
  };
  const mkdir = (name) => {
    const target = resolve(name);
    if (target !== root && !directories.has(path.dirname(target))) mkdir(path.dirname(target));
    if (!directories.has(target)) directories.set(target, { ino: ++serial, stamp: ++stamp });
    return target;
  };
  mkdir(root);
  const put = (name, body) => {
    const target = resolve(name);
    mkdir(path.dirname(target));
    hidden.delete(target);
    const item = { ino: ++serial, stamp: ++stamp, bytes: Buffer.from(body) };
    files.set(target, item);
    return item;
  };
  const get = (name) => {
    const target = resolve(name),
      item = files.get(target);
    if (hidden.has(target) || item === undefined) throw error("ENOENT");
    return item;
  };
  const info = (item, directory, bigint = false) => {
    const number = (n) => (bigint ? BigInt(n) : n);
    return {
      dev: number(1),
      ino: number(item.ino),
      size: number(item.bytes?.length ?? 0),
      mtimeNs: BigInt(item.stamp),
      ctimeNs: BigInt(item.stamp),
      mtimeMs: number(item.stamp),
      ctimeMs: number(item.stamp),
      mtime: new Date(item.stamp),
      ctime: new Date(item.stamp),
      mode: number(directory ? 0o40700 : 0o100600),
      uid: number(1),
      gid: number(1),
      nlink: number(1),
      isFile: () => !directory,
      isDirectory: () => directory,
      isSymbolicLink: () => false,
    };
  };
  const entries = (name) => {
    const target = resolve(name);
    if (!directories.has(target)) throw error("ENOENT");
    return [...directories, ...files]
      .filter(([key]) => key !== target && path.dirname(key) === target && !hidden.has(key))
      .map(([key]) => ({
        name: path.basename(key),
        isFile: () => files.has(key),
        isDirectory: () => directories.has(key),
        isSymbolicLink: () => false,
      }));
  };
  const fs = {
    mkdir: async (name) => {
      mkdir(name);
    },
    realpath: async (name) => {
      const target = resolve(name);
      if (!directories.has(target)) get(target);
      return target;
    },
    lstat: async (name, options) => {
      const target = resolve(name),
        directory = directories.get(target);
      if (hidden.has(target)) throw error("ENOENT");
      return info(directory ?? get(target), directory !== undefined, options?.bigint);
    },
    readdir: async (name, options) =>
      entries(name).map((entry) => (options?.withFileTypes ? entry : entry.name)),
    opendir: async (name) => {
      const rows = entries(name);
      let index = 0;
      const handle = {
        read: async () => rows[index++] ?? null,
        close: async () => {
          active.delete(handle);
        },
        async *[Symbol.asyncIterator]() {
          try {
            for (const row of rows) yield row;
          } finally {
            active.delete(handle);
          }
        },
      };
      active.add(handle);
      return handle;
    },
    readFile: async (name, options) => {
      const bytes = Buffer.from(get(name).bytes);
      return typeof options === "string" || options?.encoding
        ? bytes.toString(typeof options === "string" ? options : options.encoding)
        : bytes;
    },
    open: async (name, flags) => {
      const target = resolve(name),
        numeric = typeof flags === "number";
      const exclusive = numeric ? (flags & constants.O_EXCL) !== 0 : flags.includes("x");
      const append = numeric ? (flags & constants.O_APPEND) !== 0 : flags.startsWith("a");
      const create = numeric ? (flags & constants.O_CREAT) !== 0 : /^[wa]/u.test(flags);
      const writable = numeric
        ? (flags & (constants.O_WRONLY | constants.O_RDWR)) !== 0
        : flags !== "r";
      assert.ok(
        numeric ? !(flags & constants.O_TRUNC) : !flags.startsWith("w") || exclusive,
        "truncation is not available",
      );
      if (exclusive && files.has(target) && !hidden.has(target)) throw error("EEXIST");
      if (!directories.has(path.dirname(target))) throw error("ENOENT");
      const item =
        create && (!files.has(target) || hidden.has(target))
          ? put(target, Buffer.alloc(0))
          : get(target);
      let position = 0;
      const write = async (body, at) => {
        assert.ok(writable && active.has(handle), "RAM writer owns open handle");
        if (writeGate !== undefined) await writeGate;
        const failure = writeFailure;
        writeFailure = undefined;
        const bytes = failure === undefined ? body : body.subarray(0, failure.afterBytes ?? 0);
        const length = Math.max(item.bytes.length, at + bytes.length);
        if (item.storage === undefined || item.storage.length < length) {
          const storage = Buffer.alloc(Math.max(8192, length, (item.storage?.length ?? 0) * 2));
          item.bytes.copy(storage);
          item.storage = storage;
        }
        bytes.copy(item.storage, at);
        item.bytes = item.storage.subarray(0, length);
        item.stamp = ++stamp;
        calls.push({ kind: "RAM-write", path: target, bytes: bytes.length });
        if (failure !== undefined) throw error("EIO");
        return bytes.length;
      };
      const handle = {
        fd: ++serial,
        stat: async (options) => info(item, false, options?.bigint),
        read: async (buffer, offset, length, explicit) => {
          assert.ok(active.has(handle));
          const at = explicit ?? position;
          const bytesRead = Math.min(length, Math.max(0, item.bytes.length - at));
          item.bytes.copy(buffer, offset, at, at + bytesRead);
          if (explicit == null) position += bytesRead;
          return { bytesRead, buffer };
        },
        readFile: async (options) => fs.readFile(target, options),
        write: async (buffer, offset, length, explicit) => {
          const bytes = Buffer.from(buffer).subarray(offset, offset + length),
            at = append ? item.bytes.length : (explicit ?? position);
          const bytesWritten = await write(bytes, at);
          if (explicit == null) position = at + bytesWritten;
          return { bytesWritten, buffer };
        },
        appendFile: async (body) => {
          await write(Buffer.from(body), item.bytes.length);
        },
        writeFile: async (body) => {
          const at = append ? item.bytes.length : position;
          position = at + (await write(Buffer.from(body), at));
        },
        sync: async () => {
          if (syncFailures > 0) {
            syncFailures--;
            throw error("EIO");
          }
        },
        close: async () => {
          if (closeFailures > 0) {
            closeFailures--;
            throw error("EBUSY");
          }
          active.delete(handle);
        },
      };
      active.add(handle);
      calls.push({ kind: "RAM-open", path: target, flags });
      return handle;
    },
  };
  fs.stat = fs.lstat;
  return {
    fs,
    root,
    files,
    directories,
    active,
    calls,
    put,
    get,
    hide: (name) => hidden.add(resolve(name)),
    failClose: () => {
      closeFailures++;
    },
    failSync: () => {
      syncFailures++;
    },
    failWrite: (afterBytes = 0) => {
      writeFailure = { afterBytes };
    },
    gateWrites: (promise) => {
      writeGate = promise;
    },
  };
}
