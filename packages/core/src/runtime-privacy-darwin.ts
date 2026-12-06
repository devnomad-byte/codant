/** Darwin private discovery checks use read-only attributes, never chmod/ACL mutation. */
import { loadKoffi } from "./native-koffi.js";

interface DarwinAttributes {
  path(path: string, list: Buffer, output: Buffer, length: number, options: number): number;
  fd(fd: number, list: Buffer, output: Buffer, length: number, options: number): number;
}

let cached: DarwinAttributes | undefined;

function attributes(): DarwinAttributes {
  if (cached !== undefined) return cached;
  if (process.platform !== "darwin" || (process.arch !== "x64" && process.arch !== "arm64")) {
    throw new Error("Runtime privacy: unsupported Darwin attribute ABI");
  }
  const koffi = loadKoffi();
  const library = koffi.load("/usr/lib/libSystem.B.dylib");
  const pointer = koffi.pointer("void");
  cached = {
    path: library.func("getattrlist", "int", [
      "str",
      pointer,
      pointer,
      "size_t",
      "uint32",
    ]) as DarwinAttributes["path"],
    fd: library.func("fgetattrlist", "int", [
      "int",
      pointer,
      pointer,
      "size_t",
      "uint32",
    ]) as DarwinAttributes["fd"],
  };
  return cached;
}

function readAttributes(
  path: string,
  fd: number | undefined,
  common: number,
  volume: number,
  size: number,
): Buffer {
  const list = Buffer.alloc(24);
  list.writeUInt16LE(5, 0);
  list.writeUInt32LE(common, 4);
  list.writeUInt32LE(volume, 8);
  const output = Buffer.alloc(size);
  const api = attributes();
  // Modern LP64 options are uint32. REPORT_FULLSIZE refuses a truncated attribute reply.
  const result =
    fd === undefined ? api.path(path, list, output, size, 13) : api.fd(fd, list, output, size, 12);
  if (result !== 0) throw new Error("Runtime privacy: Darwin attribute query failed");
  const reported = output.readUInt32LE(0);
  if (reported < 24 || reported > size)
    throw new Error("Runtime privacy: truncated Darwin attributes");
  return output.subarray(0, reported);
}

function checkVolume(buffer: Buffer): void {
  if (
    buffer.length !== 100 ||
    buffer.readUInt32LE(4) !== 0x8000_0000 ||
    buffer.readUInt32LE(8) !== 0x4002_4000 ||
    buffer.readUInt32LE(12) !== 0 ||
    buffer.readUInt32LE(16) !== 0 ||
    buffer.readUInt32LE(20) !== 0
  )
    throw new Error("Runtime privacy: unsupported volume attribute response");
  const flags = buffer.readUInt32LE(24);
  const format = buffer.readUInt32LE(28);
  const interfaces = buffer.readUInt32LE(32);
  const validFormat = buffer.readUInt32LE(44);
  const validInterfaces = buffer.readUInt32LE(48);
  if (
    (flags & 0x1000) === 0 ||
    (flags & 0x20_0000) !== 0 ||
    (validFormat & 0x40_0000) === 0 ||
    (format & 0x40_0000) !== 0 ||
    (validInterfaces & 0x400) === 0 ||
    (interfaces & 0x400) === 0 ||
    (buffer.readUInt32LE(60) & 0x40_0000) === 0
  )
    throw new Error("Runtime privacy: volume ownership or ACL support cannot be confirmed");
  // nativeattrs need not advertise VFS-provided ACL support; validattrs is authoritative.
}

function checkAcl(buffer: Buffer): void {
  if (buffer.length < 32) throw new Error("Runtime privacy: truncated ACL attributes");
  const common = buffer.readUInt32LE(4);
  if (
    (common !== 0x8000_0000 && common !== 0x8040_0000) ||
    buffer.readUInt32LE(8) !== 0 ||
    buffer.readUInt32LE(12) !== 0 ||
    buffer.readUInt32LE(16) !== 0 ||
    buffer.readUInt32LE(20) !== 0
  )
    throw new Error("Runtime privacy: unsupported ACL attribute response");
  const offset = buffer.readInt32LE(24);
  const length = buffer.readUInt32LE(28);
  const start = 24 + offset;
  if (offset < 0 || start > buffer.length || length > buffer.length - start) {
    throw new Error("Runtime privacy: invalid ACL reference");
  }
  if (length === 0) {
    // VFS clears EXTENDED_SECURITY for ordinary no-ACL objects. Volume support was proved first.
    if (buffer.length !== 32 || common !== 0x8000_0000)
      throw new Error("Runtime privacy: inconsistent empty ACL");
    return;
  }
  if (common !== 0x8040_0000 || start < 32 || start + length !== buffer.length || length < 44) {
    throw new Error("Runtime privacy: truncated file security");
  }
  const security = buffer.subarray(start);
  const count = security.readUInt32LE(36);
  const flags = security.readUInt32LE(40);
  const entries = count === 0xffff_ffff ? 0 : count;
  if (
    security.readUInt32LE(0) !== 0x012c_c16d ||
    (flags !== 0 && flags !== 0x2_0000) ||
    entries > 128 ||
    length !== 44 + 24 * entries
  )
    throw new Error("Runtime privacy: unsupported file security");
  for (let index = 0; index < entries; index += 1) {
    const aceFlags = security.readUInt32LE(44 + 24 * index + 16);
    if ((aceFlags & 15) !== 2 || (aceFlags & ~0x1ff) !== 0) {
      throw new Error("Runtime privacy: ACL may grant access to another identity");
    }
  }
}

export function assertDarwinRuntimePrivacy(path: string, fd?: number): void {
  checkVolume(readAttributes(path, fd, 0x8000_0000, 0xc002_4000, 100));
  checkAcl(readAttributes(path, fd, 0x8040_0000, 0, 8192));
}
