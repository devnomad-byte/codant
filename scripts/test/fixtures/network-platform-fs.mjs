// S3 artifact bytes and original descriptor identities exist only in this bounded Map.
import assert from "node:assert/strict";
import path from "node:path";

export function createNetworkPlatformFs(deny, image = []) {
  const nodes = new Map(),
    handles = new Map(),
    history = [],
    calls = [],
    closeFailures = new Map();
  let inode = 0,
    descriptor = 100;
  const trace = (row) => {
    if (calls.length >= 2048) deny("S3 Map operation budget");
    calls.push(row);
  };
  const allowed = (name) =>
    typeof name === "string" &&
    path.posix.isAbsolute(name) &&
    (name === "/product" ||
      name.startsWith("/product/") ||
      name === "/workspace" ||
      name.startsWith("/workspace/") ||
      [
        "/",
        "/run",
        "/run/WSL",
        "/usr",
        "/usr/bin",
        "/proc/version",
        "/usr/bin/sandbox-exec",
        "/usr/bin/bwrap",
      ].includes(name));
  const check = (name) => {
    if (!allowed(name) || path.posix.normalize(name) !== name) deny("unmapped S3 filesystem path");
  };
  const missing = () => Object.assign(new Error("Finite Map path missing"), { code: "ENOENT" });
  const get = (name) => {
    check(name);
    const node = nodes.get(name);
    if (!node) throw missing();
    return node;
  };
  const add = (name, bytes, mode = 0o600) => {
    check(name);
    if (nodes.size >= 96 && !nodes.has(name)) deny("S3 Map capacity");
    if (bytes !== undefined && (!Buffer.isBuffer(bytes) || bytes.length > 65536))
      deny("S3 Map byte budget");
    const node = {
      name,
      bytes: bytes === undefined ? undefined : Buffer.from(bytes),
      mode,
      ino: ++inode,
    };
    nodes.set(name, node);
    return node;
  };
  const stats = (node) => ({
    dev: 1,
    ino: node.ino,
    size: node.bytes?.length ?? 0,
    mode: node.mode,
    nlink: 1,
    uid: 0,
    mtimeMs: 1,
    ctimeMs: 1,
    isFile: () => node.bytes !== undefined,
    isDirectory: () => node.bytes === undefined,
    isSymbolicLink: () => false,
  });
  const fd = (number) => {
    const original = handles.get(number);
    if (!original) throw Object.assign(new Error("Original Map FD closed"), { code: "EBADF" });
    return original;
  };
  const lstatSync = (name) => {
    trace(["lstat", name]);
    return stats(get(name));
  };
  const real = (name) => {
    const canonical = path.posix.resolve(name);
    get(canonical);
    return canonical;
  };
  const realpathSync = Object.assign(real, { native: real });
  const openSync = (name, flags) => {
    const node = get(name);
    if (
      flags !== (0x20000 | 0x800) ||
      node.bytes === undefined ||
      handles.size >= 16 ||
      history.length >= 256
    )
      return deny("unknown Map open or descriptor capacity");
    const original = { fd: ++descriptor, node, closed: false };
    handles.set(original.fd, original);
    history.push(original);
    trace(["open", name, original.fd]);
    return original.fd;
  };
  const fstatSync = (number) => {
    trace(["fstat", number]);
    return stats(fd(number).node);
  };
  const readSync = (number, bytes, offset, length, position) => {
    trace(["read", number, position, length]);
    const original = fd(number);
    assert.ok(
      Buffer.isBuffer(bytes) &&
        Number.isInteger(offset) &&
        Number.isInteger(length) &&
        Number.isInteger(position) &&
        offset >= 0 &&
        length >= 0 &&
        position >= 0 &&
        offset + length <= bytes.length,
    );
    return original.node.bytes.copy(bytes, offset, position, position + length);
  };
  const closeSync = (number) => {
    trace(["close-attempt", number]);
    const original = fd(number),
      remaining = closeFailures.get(original.node.name) ?? 0;
    if (remaining > 0) {
      closeFailures.set(original.node.name, remaining - 1);
      original.failedClose = true;
      throw new Error("Finite original descriptor close unconfirmed");
    }
    original.closed = true;
    handles.delete(number);
    trace(["close", original.node.name, number]);
  };
  for (const [name, bytes, mode] of image)
    add(name, bytes === null ? undefined : Buffer.from(bytes), mode);
  for (const name of [
    "/",
    "/run",
    "/usr",
    "/usr/bin",
    "/product",
    "/product/dist",
    "/product/dist/codant-binary-2",
    "/product/packages/core/dist",
    "/workspace",
  ])
    if (!nodes.has(name)) add(name, undefined, 0o700);
  for (const name of [
    "/product/dist/codant-binary-2/codant",
    "/usr/bin/bwrap",
    "/usr/bin/sandbox-exec",
  ])
    if (!nodes.has(name)) add(name, Buffer.from("Finite regular file\n"), 0o700);
  if (!nodes.has("/proc/version"))
    add("/proc/version", Buffer.from("Linux version 6.12-fixture\n"));
  return {
    nodes,
    handles,
    history,
    calls,
    add,
    native: {
      constants: Object.freeze({ O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800, X_OK: 1 }),
      lstatSync,
      realpathSync,
      openSync,
      fstatSync,
      readSync,
      closeSync,
      existsSync: (name) => {
        check(name);
        return nodes.has(name);
      },
      accessSync: (name, mode) => {
        assert.equal(mode, 1);
        get(name);
      },
      readFileSync: (name, encoding) => {
        assert.equal(encoding, "utf8");
        return get(name).bytes.toString("utf8");
      },
    },
    failClose(name, count = 1) {
      get(name);
      assert.ok(Number.isInteger(count) && count > 0 && count <= 2);
      closeFailures.set(name, count);
    },
    confirmGone(number) {
      const original = fd(number);
      assert.equal(original.failedClose, true);
      original.closed = true;
      handles.delete(number);
      trace(["original-gone", original.node.name, number]);
    },
    image() {
      return [...nodes].map(([name, node]) => [
        name,
        node.bytes === undefined ? null : [...node.bytes],
        node.mode,
      ]);
    },
    finish() {
      assert.equal(handles.size, 0, "original Map descriptors remain unconfirmed");
    },
  };
}
