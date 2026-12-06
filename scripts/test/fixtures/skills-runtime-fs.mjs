// DDD22 S3 NEW: only finite in-memory readonly business filesystem ports.
import assert from "node:assert/strict";
import * as path from "node:path";

export const workspaceRoot = path.resolve("/.codant-virtual-ddd22-runtime-project");
export const dataRoot = path.resolve("/.codant-virtual-ddd22-runtime-data");
export const worktreeRoot = path.resolve("/.codant-virtual-ddd22-runtime-worktree");
export const projectRoot = path.join(workspaceRoot, ".codant", "skills");
export const userRoot = path.join(dataRoot, "skills");

export function finiteSkillFiles(deny, errorOf) {
  const files = new Map(),
    directories = new Map(),
    handles = new Set();
  const events = [],
    failures = new Map(),
    pending = new Set();
  let inode = 10n,
    nextHandle = 0,
    hook,
    operations = 0,
    readBytes = 0;
  const normalize = (value) => path.resolve(String(value));
  const stats = (node) => ({
    dev: 1n,
    ino: node.ino,
    size: BigInt(node.bytes?.length ?? 0),
    mtimeNs: node.time,
    ctimeNs: node.time,
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "directory",
    isSymbolicLink: () => false,
  });
  const bounds = () => {
    assert.ok(files.size <= 32 && directories.size <= 100);
    assert.ok(
      [...files.values()].reduce((sum, node) => sum + node.bytes.length, 0) <= 4 * 1024 * 1024,
    );
    assert.ok([...directories.values()].reduce((sum, node) => sum + node.entries.length, 0) <= 512);
    assert.ok(operations <= 20_000 && readBytes <= 16 * 1024 * 1024);
    assert.ok(handles.size <= 4);
  };
  const directory = (target) => {
    target = normalize(target);
    if (!directories.has(target))
      directories.set(target, { kind: "directory", ino: inode++, time: 1n, entries: [] });
    bounds();
    return target;
  };
  for (const target of [
    path.parse(workspaceRoot).root,
    workspaceRoot,
    dataRoot,
    worktreeRoot,
    path.dirname(projectRoot),
    projectRoot,
    userRoot,
  ])
    directory(target);
  const addSkill = (scope, name, raw) => {
    assert.ok(["project", "user", "worktree"].includes(scope));
    assert.match(name, /^[a-z0-9-]+$/);
    const root =
      scope === "project"
        ? projectRoot
        : scope === "user"
          ? userRoot
          : path.join(worktreeRoot, ".codant", "skills");
    directory(path.dirname(root));
    directory(root);
    if (!directories.get(root).entries.includes(name)) directories.get(root).entries.push(name);
    directory(path.join(root, name));
    const target = path.join(root, name, "SKILL.md"),
      prior = files.get(target),
      bytes = Buffer.from(raw);
    assert.ok(bytes.length <= 256 * 1024);
    files.set(target, {
      kind: "file",
      ino: prior?.ino ?? inode++,
      time: (prior?.time ?? 1n) + 1n,
      bytes,
    });
    bounds();
    return target;
  };
  const visit = async (op, target, extra = {}) => {
    target = normalize(target);
    operations++;
    bounds();
    const event = { op, path: target, ...extra };
    events.push(event);
    const promise = Promise.resolve().then(() => hook?.(event));
    pending.add(promise);
    try {
      await promise;
    } finally {
      pending.delete(promise);
    }
    const failure = failures.get(`${op}:${target}`);
    if (failure !== undefined) throw errorOf(failure);
    return event;
  };
  const nodeAt = (target) => {
    const node = files.get(target) ?? directories.get(target);
    if (!node) throw errorOf("ENOENT");
    return node;
  };
  const handle = (kind, target, node) => {
    assert.ok(handles.size < 4);
    const record = { id: ++nextHandle, kind, target, node, cursor: 0, closed: false };
    handles.add(record);
    return record;
  };
  const close = async (record) => {
    assert.equal(record.closed, false);
    await visit(`${record.kind}.close`, record.target, { id: record.id });
    record.closed = true;
    handles.delete(record); // Only fixture bookkeeping; never a filesystem delete.
  };
  const fs = {
    async realpath(target) {
      target = normalize(target);
      await visit("realpath", target);
      nodeAt(target);
      return target;
    },
    async stat(target, options) {
      target = normalize(target);
      await visit("stat", target);
      assert.equal(options?.bigint, true);
      return stats(nodeAt(target));
    },
    async lstat(target, options) {
      target = normalize(target);
      await visit("lstat", target);
      const value = stats(nodeAt(target));
      if (options?.bigint) return value;
      return {
        ...value,
        dev: Number(value.dev),
        ino: Number(value.ino),
        size: Number(value.size),
        mtimeMs: Number(value.mtimeNs) / 1e6,
      };
    },
    async opendir(target, options) {
      target = normalize(target);
      await visit("opendir", target);
      assert.equal(options?.bufferSize, 32);
      const node = nodeAt(target);
      assert.equal(node.kind, "directory");
      const record = handle("dir", target, node);
      return {
        async read() {
          assert.equal(record.closed, false);
          await visit("dir.read", target, { id: record.id });
          const name = node.entries[record.cursor++];
          return name === undefined
            ? null
            : { name, isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
        },
        close: () => close(record),
      };
    },
    async open(target, flag) {
      target = normalize(target);
      await visit("open", target);
      assert.equal(flag, "r");
      const node = nodeAt(target);
      assert.equal(node.kind, "file");
      const record = handle("file", target, node);
      return {
        async stat(options) {
          assert.equal(record.closed, false);
          assert.equal(options?.bigint, true);
          await visit("file.stat", target, { id: record.id });
          return stats(node);
        },
        async read(buffer, offset, length, position) {
          assert.equal(record.closed, false);
          assert.equal(offset, 0);
          assert.equal(position, null);
          assert.ok(Buffer.isBuffer(buffer) && length > 0 && length <= 8192);
          const event = await visit("file.read", target, { id: record.id });
          const bytesRead = Math.min(length, node.bytes.length - record.cursor);
          node.bytes.copy(buffer, 0, record.cursor, record.cursor + bytesRead);
          record.cursor += bytesRead;
          readBytes += bytesRead;
          event.bytes = bytesRead;
          bounds();
          return { bytesRead, buffer };
        },
        close: () => close(record),
      };
    },
    readFile: () => deny("unbounded business read"),
    writeFile: () => deny("business write"),
    mkdir: () => deny("business mkdir"),
    unlink: () => deny("business unlink"),
    rm: () => deny("business rm"),
    rename: () => deny("business rename"),
    copyFile: () => deny("business copy"),
  };
  return {
    fs,
    files,
    directories,
    handles,
    events,
    addSkill,
    directory,
    onIO(value) {
      hook = value;
    },
    fail(op, target, value) {
      const key = `${op}:${normalize(target)}`;
      if (value === undefined) failures.delete(key);
      else failures.set(key, value);
    },
    clearCloseFaults() {
      for (const key of failures.keys())
        if (key.startsWith("file.close:") || key.startsWith("dir.close:")) failures.delete(key);
    },
    assertSettled() {
      bounds();
      assert.equal(handles.size, 0);
      assert.equal(pending.size, 0);
    },
  };
}
