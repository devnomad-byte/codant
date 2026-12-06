import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type File = { bytes: Buffer; ino: number; directory?: boolean };
const ram = vi.hoisted(() => ({
  files: new Map<string, File>(),
  handles: new Map<number, { path: string; file: File; offset: number }>(),
  reads: [] as { path: string; capacity: number; bytes: number }[],
  closes: [] as number[],
  opened: [] as { path: string; flags: number }[],
  next: 1,
  onOpen: undefined as ((path: string) => void) | undefined,
  onRead: undefined as ((path: string, file: File) => void) | undefined,
  closeError: undefined as Error | undefined,
}));

// Exact RAM filesystem exports only; no fallback to real FS, process or OS clipboard APIs.
vi.mock("node:fs", () => {
  function file(path: string): File {
    const value = ram.files.get(path);
    if (!value) throw new Error("RAM path not registered");
    return value;
  }
  function stat(value: File) {
    return {
      dev: 7,
      ino: value.ino,
      size: value.bytes.length,
      mtimeMs: 10,
      ctimeMs: 10,
      mode: 0o700,
      isFile: () => !value.directory,
      isDirectory: () => value.directory === true,
      isSymbolicLink: () => false,
    };
  }
  function handle(fd: number) {
    const value = ram.handles.get(fd);
    if (!value) throw new Error("RAM descriptor not open");
    return value;
  }
  return {
    constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000, O_NONBLOCK: 0x800 },
    realpathSync: Object.assign((path: string) => path, { native: (path: string) => path }),
    lstatSync: (path: string) => stat(file(path)),
    fstatSync: (fd: number) => stat(handle(fd).file),
    openSync: (path: string, flags: number) => {
      ram.onOpen?.(path);
      const fd = ram.next++;
      ram.handles.set(fd, { path, file: file(path), offset: 0 });
      ram.opened.push({ path, flags });
      return fd;
    },
    readSync: (fd: number, output: Buffer, offset: number, length: number, position: null) => {
      if (position !== null) throw new Error("Unexpected RAM positional read");
      const value = handle(fd);
      ram.onRead?.(value.path, value.file);
      // Partial reads exercise the actual production loop and its cumulative size bound.
      const bytes = Math.min(13, length, value.file.bytes.length - value.offset);
      value.file.bytes.copy(output, offset, value.offset, value.offset + bytes);
      value.offset += bytes;
      ram.reads.push({ path: value.path, capacity: output.length, bytes });
      return bytes;
    },
    closeSync: (fd: number) => {
      handle(fd);
      ram.closes.push(fd);
      if (ram.closeError && handle(fd).path.endsWith(".exe")) throw ram.closeError;
      ram.handles.delete(fd);
    },
  };
});
import { inspectDesktopArtifact } from "../src/desktop/artifact.js";

const directory = join("ram-only", "desktop"),
  binary = join(directory, "codant-desktop.exe");
function reset() {
  ram.files.clear();
  ram.handles.clear();
  ram.reads.length = ram.closes.length = ram.opened.length = 0;
  ram.next = 1;
  ram.onOpen = ram.onRead = undefined;
  ram.closeError = undefined;
}
function fixture() {
  reset();
  const bytes = Buffer.alloc(64, 42);
  ram.files.set(directory, { bytes: Buffer.alloc(0), ino: 1, directory: true });
  ram.files.set(binary, { bytes, ino: 2 });
  ram.files.set(join(directory, "manifest.json"), {
    ino: 3,
    bytes: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        version: "1.0.0",
        platform: "win32",
        arch: "x64",
        target: "x86_64-pc-windows-msvc",
        name: "codant-desktop.exe",
        sourceSha256: "0".repeat(64),
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
      }),
    ),
  });
}
function inspect() {
  return inspectDesktopArtifact(directory, "win32", "x64");
}
afterEach(reset); // Clears RAM maps only, including the deliberately unconfirmed mock descriptor.

describe("DDD41 installed helper descriptor ownership", () => {
  it("bounds growing files and rejects swapped objects while preserving original close failures", () => {
    fixture();
    expect(inspect().binary).toBe(binary);
    expect(ram.handles.size).toBe(0);
    expect(ram.opened.every(({ flags }) => flags === (0x20000 | 0x800))).toBe(true);
    expect(ram.reads.filter(({ path, bytes }) => path === binary && bytes === 0)).toHaveLength(1);

    for (const closingFails of [false, true]) {
      fixture();
      const closeError = new Error("RAM original close failure");
      if (closingFails) ram.closeError = closeError;
      ram.onRead = (path, file) => {
        if (path === binary) file.bytes = Buffer.alloc(4096, 42);
      };
      let failure: unknown;
      try {
        inspect();
      } catch (error) {
        failure = error;
      }
      if (closingFails) {
        expect(failure).toBeInstanceOf(AggregateError);
        const errors = (failure as AggregateError).errors as unknown[];
        expect(errors[0]).toBeInstanceOf(Error);
        expect((errors[0] as Error).message).toContain("读取时改变");
        expect(errors[1]).toBe(closeError);
        expect(ram.handles.size).toBe(1); // Failed close is not simulated as physical confirmation.
      } else {
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain("读取时改变");
        expect(ram.handles.size).toBe(0);
      }
      const reads = ram.reads.filter(({ path }) => path === binary);
      expect(reads.reduce((sum, { bytes }) => sum + bytes, 0)).toBe(65);
      expect(reads.every(({ capacity }) => capacity === 65)).toBe(true);
      expect(ram.closes).toEqual([1, 2]); // No hidden retry of either original descriptor.
    }

    fixture();
    ram.onOpen = (path) => {
      if (path === binary) ram.files.set(path, { ino: 99, bytes: Buffer.alloc(64, 42) });
    };
    expect(inspect).toThrow("打开时改变");
    expect(ram.reads.some(({ path }) => path === binary)).toBe(false);
    expect(ram.handles.size).toBe(0);

    fixture();
    ram.onRead = (path) => {
      if (path === binary) ram.files.set(path, { ino: 100, bytes: Buffer.alloc(64, 99) });
    };
    expect(inspect).toThrow("读取时改变");
    expect(ram.reads.filter(({ path, bytes }) => path === binary && bytes === 0)).toHaveLength(1);
    expect(ram.handles.size).toBe(0);
    expect(ram.closes).toEqual([1, 2]);
  });
});
