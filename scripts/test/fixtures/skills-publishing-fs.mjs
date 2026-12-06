// S5 finite binary business filesystem; no native filesystem mutation exists in this module.
import assert from "node:assert/strict";
import * as path from "node:path";
export const workspaceRoot = path.resolve("/.codant-virtual-ddd22-runtime-project");
export const dataRoot = path.resolve("/.codant-virtual-ddd22-runtime-data");
export const worktreeRoot = path.resolve("/.codant-virtual-ddd22-runtime-worktree");
export const projectRoot = path.join(workspaceRoot, ".codant", "skills");
export const userRoot = path.join(dataRoot, "skills");
export function finitePublishingFiles(deny, errorOf, { nativeExecutable = true } = {}) {
  const nodes = new Map(),
    handles = new Set(),
    events = [],
    failures = new Map();
  let inode = 20n,
    clock = 2n,
    operations = 0,
    readBytes = 0,
    writtenBytes = 0,
    hook;
  const normal = (value) => path.resolve(String(value));
  const allowed = (value) =>
    [workspaceRoot, dataRoot, worktreeRoot].some(
      (root) => value === root || value.startsWith(root + path.sep),
    );
  const check = (value) => {
    const target = normal(value);
    if (!allowed(target)) return deny("business path outside finite roots");
    return target;
  };
  const bounds = () => {
    assert.ok(nodes.size <= 4096 && handles.size <= 24 && operations <= 1500000);
    assert.ok(
      [...nodes.values()].reduce((n, value) => n + (value.bytes?.length ?? 0), 0) <=
        32 * 1024 * 1024,
    );
    assert.ok(readBytes <= 256 * 1024 * 1024 && writtenBytes <= 32 * 1024 * 1024);
  };
  const info = (node) => ({
    dev: 1n,
    ino: node.ino,
    size: BigInt(node.bytes?.length ?? 0),
    mode: BigInt(nativeExecutable ? node.mode : node.mode & ~0o111),
    mtimeNs: node.mtime,
    ctimeNs: node.ctime,
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "directory",
    isSymbolicLink: () => node.kind === "link",
  });
  const get = (target) => {
    const value = nodes.get(target);
    if (!value) throw errorOf("ENOENT");
    return value;
  };
  const parent = (target) => {
    const value = get(path.dirname(target));
    if (value.kind !== "directory") throw errorOf("ENOTDIR");
    return value;
  };
  const changed = (value) => {
    value.mtime = ++clock;
    value.ctime = clock;
  };
  const fresh = (kind, bytes, mode = kind === "directory" ? 0o700 : 0o600) => ({
    kind,
    ino: inode++,
    mtime: ++clock,
    ctime: clock,
    mode,
    ...(bytes === undefined ? {} : { bytes: Buffer.from(bytes) }),
  });
  const event = (kind, target, extra = {}) => {
    bounds();
    operations++;
    const row = { kind, path: check(target), ...extra };
    events.push(row);
    const key = kind + ":" + row.path,
      queue = failures.get(key);
    if (queue?.length) {
      const failure = queue.shift();
      if (!queue.length) failures.delete(key);
      throw failure;
    }
    return row;
  };
  const tick = async (kind, target, extra) => {
    const row = event(kind, target, extra);
    await hook?.(row);
    return row;
  };
  const directory = (target) => {
    target = check(target);
    if (nodes.has(target)) {
      assert.equal(get(target).kind, "directory");
      return target;
    }
    const up = path.dirname(target);
    if (allowed(up)) directory(up);
    nodes.set(target, fresh("directory"));
    if (nodes.has(up)) changed(get(up));
    bounds();
    return target;
  };
  for (const root of [workspaceRoot, dataRoot, worktreeRoot]) directory(root);
  const put = (target, content, executable = false) => {
    target = check(target);
    const bytes = Buffer.from(content);
    assert.ok(bytes.length <= 2 * 1024 * 1024);
    directory(path.dirname(target));
    const prior = nodes.get(target);
    nodes.set(target, fresh("file", bytes, executable ? 0o700 : 0o600));
    if (!prior) changed(parent(target));
    bounds();
    return target;
  };
  const children = (root) =>
    [...nodes.keys()].filter((key) => path.dirname(key) === root && key !== root).sort();
  const canonical = (target) => {
    target = check(target);
    const parts = [];
    for (let value = target; allowed(value); value = path.dirname(value)) parts.unshift(value);
    for (const value of parts) {
      const node = get(value);
      if (node.kind === "link") return node.to + target.slice(value.length);
    }
    get(target);
    return target;
  };
  const fs = {
    async lstat(target, options) {
      target = check(target);
      assert.ok(options === undefined || options.bigint === true);
      await tick("lstat", target);
      const result = info(get(target));
      return options?.bigint
        ? result
        : Object.fromEntries(
            Object.entries(result).map(([key, value]) => [
              key,
              typeof value === "bigint" ? Number(value) : value,
            ]),
          );
    },
    async stat(target, options) {
      target = check(target);
      assert.equal(options?.bigint, true);
      await tick("stat", target);
      return info(get(canonical(target)));
    },
    async realpath(target) {
      target = check(target);
      await tick("realpath", target);
      return canonical(target);
    },
    async mkdir(target, options) {
      target = check(target);
      assert.ok(options?.recursive === undefined || options.recursive === false);
      await tick("mkdir", target);
      if (nodes.has(target)) throw errorOf("EEXIST");
      const owner = parent(target);
      nodes.set(target, fresh("directory", undefined, options?.mode ?? 0o777));
      changed(owner);
      bounds();
    },
    async rename(from, to) {
      from = check(from);
      to = check(to);
      await tick("rename", from, { to });
      const source = get(from),
        existing = nodes.get(to);
      parent(to);
      // POSIX rename may replace an existing empty directory; never pretend this is no-replace.
      if (existing) {
        if (source.kind === "directory" && existing.kind !== "directory") throw errorOf("ENOTDIR");
        if (source.kind !== "directory" && existing.kind === "directory") throw errorOf("EISDIR");
        if (existing.kind === "directory" && children(to).length) throw errorOf("ENOTEMPTY");
      }
      const moves = [...nodes].filter(([key]) => key === from || key.startsWith(from + path.sep));
      for (const [key] of moves) nodes.delete(key);
      if (existing) nodes.delete(to);
      for (const [key, value] of moves) nodes.set(to + key.slice(from.length), value);
      source.ctime = ++clock;
      changed(parent(from));
      changed(parent(to));
      bounds();
    },
    async opendir(target, options) {
      target = check(target);
      assert.ok([16, 32].includes(options?.bufferSize));
      await tick("opendir", target);
      if (get(target).kind !== "directory") throw errorOf("ENOTDIR");
      const names = children(target);
      let index = 0,
        closed = false;
      const handle = {
        async read() {
          assert.ok(!closed);
          await tick("dir.read", target);
          if (index === names.length) return null;
          const key = names[index++],
            node = get(key);
          return { name: path.basename(key), ...info(node) };
        },
        async close() {
          assert.ok(!closed);
          await tick("dir.close", target);
          closed = true;
          handles.delete(handle);
        },
      };
      handles.add(handle);
      bounds();
      return handle;
    },
    async open(target, flags, mode) {
      target = check(target);
      assert.ok(flags === "r" || flags === "wx");
      await tick("open", target, { flags });
      if (flags === "wx") {
        if (nodes.has(target)) throw errorOf("EEXIST");
        const owner = parent(target);
        nodes.set(target, fresh("file", Buffer.alloc(0), mode));
        changed(owner);
      }
      const node = get(target);
      if (node.kind !== "file") throw errorOf("EISDIR");
      let position = 0,
        closed = false;
      const handle = {
        async stat(options) {
          assert.ok(!closed);
          assert.equal(options?.bigint, true);
          await tick("fd.stat", target);
          return info(node);
        },
        async read(buffer, offset, length, at) {
          assert.ok(!closed && flags === "r");
          await tick("fd.read", target);
          assert.ok(length <= 8192 && offset >= 0 && length >= 0);
          const pos = at === null ? position : at;
          const bytesRead = Math.max(0, Math.min(length, node.bytes.length - pos));
          node.bytes.copy(buffer, offset, pos, pos + bytesRead);
          if (at === null) position += bytesRead;
          readBytes += bytesRead;
          bounds();
          return { bytesRead, buffer };
        },
        async write(buffer, offset, length, at) {
          assert.ok(!closed && flags === "wx");
          await tick("fd.write", target);
          assert.ok(length <= 8192 && length > 0 && at >= 0);
          const out = Buffer.alloc(Math.max(node.bytes.length, at + length));
          node.bytes.copy(out);
          buffer.copy(out, at, offset, offset + length);
          node.bytes = out;
          changed(node);
          writtenBytes += length;
          bounds();
          return { bytesWritten: length, buffer };
        },
        async sync() {
          assert.ok(!closed);
          await tick("fd.sync", target);
        },
        async close() {
          assert.ok(!closed);
          await tick("fd.close", target);
          closed = true;
          handles.delete(handle);
        },
      };
      handles.add(handle);
      bounds();
      return handle;
    },
  };
  const sync = {
    lstatSync(target, options) {
      target = check(target);
      assert.equal(options?.bigint, true);
      event("lstatSync", target);
      return info(get(target));
    },
    statSync(target, options) {
      target = check(target);
      assert.equal(options?.bigint, true);
      event("statSync", target);
      return info(get(canonical(target)));
    },
    realpathSync(target) {
      target = check(target);
      event("realpathSync", target);
      return canonical(target);
    },
  };
  sync.realpathSync.native = sync.realpathSync;
  return {
    nodes,
    events,
    fs,
    sync,
    put,
    directory,
    bytes: (target) => Buffer.from(get(check(target)).bytes),
    exists: (target) => nodes.has(check(target)),
    link(from, to) {
      from = check(from);
      directory(path.dirname(from));
      nodes.set(from, { ...fresh("link"), to: check(to) });
      changed(parent(from));
    },
    onIO(value) {
      hook = value;
    },
    fail(kind, target, failure, count = 1) {
      assert.ok(count > 0 && count <= 4);
      failures.set(kind + ":" + check(target), Array(count).fill(failure));
    },
    clearCloseFaults() {
      for (const key of failures.keys())
        if (key.startsWith("fd.close:") || key.startsWith("dir.close:")) failures.delete(key);
    },
    assertSettled() {
      bounds();
      assert.equal(handles.size, 0);
      assert.equal(failures.size, 0);
    },
  };
}
