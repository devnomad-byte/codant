/** Exercises the original Windows path checks with RAM-only filesystem and Win32 ports. */
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  inspectWindowsStartupDirectory,
  inspectWindowsTaskStorePath,
} from "../src/bus/task-store-path-win32.js";
import { Win32Error } from "../src/sandbox/win32-ffi.js";

const ram = vi.hoisted(() => ({
  entries: new Map<string, unknown>(),
  attributeValues: new Map<string, number>(),
  lstat: vi.fn(),
  attributes: vi.fn(),
  lastError: vi.fn(),
  ffi: vi.fn(),
  errors: [] as Error[],
}));

vi.mock("node:fs", () => ({ lstatSync: ram.lstat }));
vi.mock("../src/sandbox/win32-ffi.js", () => ({
  win32Ffi: ram.ffi,
  Win32Error: class extends Error {
    constructor(
      readonly api: string,
      readonly win32Code: number,
    ) {
      super(api + ": " + win32Code);
      ram.errors.push(this);
    }
  },
}));

const directory = {
  isDirectory: () => true,
  isSymbolicLink: () => false,
  isFile: () => false,
  nlink: 1n,
};
const file = {
  isDirectory: () => false,
  isSymbolicLink: () => false,
  isFile: () => true,
  nlink: 1n,
};

beforeEach(() => {
  ram.entries.clear();
  ram.attributeValues.clear();
  ram.errors.length = 0;
  ram.lstat.mockReset().mockImplementation((path: string, options: { bigint: boolean }) => {
    expect(options.bigint).toBe(true);
    if (!ram.entries.has(path)) throw new Error("Unexpected RAM lstat: " + path);
    return ram.entries.get(path);
  });
  ram.attributes.mockReset().mockImplementation((path: string) => {
    if (!ram.attributeValues.has(path)) throw new Error("Unexpected RAM Win32 path: " + path);
    return ram.attributeValues.get(path);
  });
  ram.lastError.mockReset().mockReturnValue(5);
  ram.ffi.mockReset().mockImplementation(() => ({
    getFileAttributesW: ram.attributes,
    getLastError: ram.lastError,
  }));
});

const shares = [
  ["ordinary UNC", "\\\\server\\share", "\\\\?\\UNC\\server\\share"],
  ["extended UNC", "\\\\?\\UNC\\server\\share", "\\\\?\\UNC\\server\\share"],
] as const;

describe.runIf(process.platform === "win32")("startup directory Windows RAM ports", () => {
  const root = "D:\\";
  const parent = "D:\\fixture";
  const run = "D:\\fixture\\run";
  const nativeRun = "\\\\?\\D:\\fixture\\run";

  beforeEach(() => {
    ram.entries.set(root, directory);
    ram.entries.set(parent, directory);
    ram.attributeValues.set("\\\\?\\D:\\", 0x10);
    ram.attributeValues.set("\\\\?\\D:\\fixture", 0x10);
  });

  it.each([2, 3])(
    "accepts a first missing directory only after Win32 confirms error %s",
    (code) => {
      const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
      ram.lstat.mockImplementation((path: string) => {
        if (path === run) throw missing;
        return ram.entries.get(path);
      });
      ram.attributeValues.set(nativeRun, 0xffff_ffff);
      ram.lastError.mockReturnValue(code);
      expect(() => inspectWindowsStartupDirectory(run + "\\nested")).not.toThrow();
      expect(ram.lstat.mock.calls.map(([path]) => path)).toEqual([root, parent, run]);
    },
  );

  it("rejects a run reparse point even when lstat reports it missing", () => {
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    ram.lstat.mockImplementation((path: string) => {
      if (path === run) throw missing;
      return ram.entries.get(path);
    });
    ram.attributeValues.set(nativeRun, 0x410);
    expect(() => inspectWindowsStartupDirectory(run)).toThrow(/changed or is a reparse point/iu);
  });

  it("does not treat access denial during the missing check as first installation", () => {
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    ram.lstat.mockImplementation((path: string) => {
      if (path === run) throw missing;
      return ram.entries.get(path);
    });
    ram.attributeValues.set(nativeRun, 0xffff_ffff);
    ram.lastError.mockReturnValue(5);
    expect(() => inspectWindowsStartupDirectory(run)).toThrow(/cannot be verified/iu);
  });

  it("inspects the run directory itself and rejects its reparse attribute", () => {
    ram.entries.set(run, directory);
    ram.attributeValues.set(nativeRun, 0x410);
    expect(() => inspectWindowsStartupDirectory(run)).toThrow(/reparse/iu);
  });
});

describe.runIf(process.platform === "win32")("TaskStore Windows path RAM ports", () => {
  it.each([
    "D:\\folder.\\tasks.sqlite",
    "D:\\folder \\tasks.sqlite",
    "D:\\fixture\\tasks.sqlite.",
    "D:\\fixture\\tasks.sqlite ",
    "D:\\fixture\\NUL.txt",
    "D:\\fixture\\COM¹",
    "D:\\fixture\\COM0",
    "D:\\fixture\\LPT0",
    "D:\\fixture\\CONIN$",
    "D:\\fixture\\CONOUT$",
    "D:\\fixture\\tasks.sqlite:stream",
  ])("rejects ambiguous ordinary path %s before any inspection", (path) => {
    expect(() => inspectWindowsTaskStorePath(path)).toThrow(/ambiguous Windows file name/iu);
    expect(ram.lstat).not.toHaveBeenCalled();
    expect(ram.ffi).not.toHaveBeenCalled();
    expect(ram.attributes).not.toHaveBeenCalled();
    expect(ram.lastError).not.toHaveBeenCalled();
  });

  it("preserves an explicitly namespaced trailing-dot filename during inspection", () => {
    const root = "\\\\?\\D:\\";
    const parent = "\\\\?\\D:\\fixture";
    const path = "\\\\?\\D:\\fixture\\tasks.sqlite.";
    ram.entries.set(root, directory);
    ram.entries.set(parent, directory);
    ram.entries.set(path, file);
    ram.attributeValues.set(root, 0x10);
    ram.attributeValues.set(parent, 0x10);
    ram.attributeValues.set(path, 0);

    expect(inspectWindowsTaskStorePath(path)).toBe(file);
    expect(ram.lstat.mock.calls).toEqual([
      [root, { bigint: true }],
      [parent, { bigint: true }],
      [path, { bigint: true, throwIfNoEntry: false }],
    ]);
    expect(ram.attributes.mock.calls).toEqual([[root], [parent], [path]]);
    expect(ram.lastError).not.toHaveBeenCalled();
  });

  it.each(shares)(
    "checks every component below the %s share and never queries the share root",
    (_kind, root, nativeRoot) => {
      const first = root + "\\first";
      const second = first + "\\second";
      const path = second + "\\tasks.sqlite";
      const nativeFirst = nativeRoot + "\\first";
      const nativeSecond = nativeFirst + "\\second";
      const nativeFile = nativeSecond + "\\tasks.sqlite";
      for (const value of [first, second]) ram.entries.set(value, directory);
      ram.entries.set(path, file);
      ram.attributeValues.set(nativeFirst, 0x10);
      ram.attributeValues.set(nativeSecond, 0x10);
      ram.attributeValues.set(nativeFile, 0);

      expect(inspectWindowsTaskStorePath(path)).toBe(file);
      expect(ram.lstat.mock.calls).toEqual([
        [first, { bigint: true }],
        [second, { bigint: true }],
        [path, { bigint: true, throwIfNoEntry: false }],
      ]);
      expect(ram.attributes.mock.calls).toEqual([[nativeFirst], [nativeSecond], [nativeFile]]);
      expect(ram.attributes).not.toHaveBeenCalledWith(nativeRoot);

      // A database directly below the share must not make the share itself an inspected entry.
      ram.lstat.mockClear();
      ram.attributes.mockClear();
      const direct = root + "\\direct.sqlite";
      const nativeDirect = nativeRoot + "\\direct.sqlite";
      ram.entries.set(direct, file);
      ram.attributeValues.set(nativeDirect, 0);
      expect(inspectWindowsTaskStorePath(direct)).toBe(file);
      expect(ram.lstat.mock.calls).toEqual([[direct, { bigint: true, throwIfNoEntry: false }]]);
      expect(ram.attributes.mock.calls).toEqual([[nativeDirect]]);
      expect(ram.lastError).not.toHaveBeenCalled();
    },
  );

  it.each(shares)("rejects a reparse attribute below %s", (_kind, root, nativeRoot) => {
    const first = root + "\\first";
    const second = first + "\\second";
    const nativeFirst = nativeRoot + "\\first";
    const nativeSecond = nativeFirst + "\\second";
    ram.entries.set(first, directory);
    ram.entries.set(second, directory);
    ram.attributeValues.set(nativeFirst, 0x10);
    ram.attributeValues.set(nativeSecond, 0x10 | 0x400);

    expect(() => inspectWindowsTaskStorePath(second + "\\tasks.sqlite")).toThrow(/reparse/iu);
    expect(ram.lstat.mock.calls).toEqual([
      [first, { bigint: true }],
      [second, { bigint: true }],
    ]);
    expect(ram.attributes.mock.calls).toEqual([[nativeFirst], [nativeSecond]]);
    expect(ram.lastError).not.toHaveBeenCalled();
  });

  it.each(["symbolic link", "reparse attribute"] as const)(
    "rejects a database leaf with a %s during path inspection",
    (kind) => {
      const root = "D:\\";
      const parent = "D:\\fixture";
      const path = "D:\\fixture\\tasks.sqlite";
      const nativeRoot = "\\\\?\\D:\\";
      const nativeParent = "\\\\?\\D:\\fixture";
      const nativeFile = "\\\\?\\D:\\fixture\\tasks.sqlite";
      ram.entries.set(root, directory);
      ram.entries.set(parent, directory);
      ram.entries.set(
        path,
        kind === "symbolic link" ? { ...file, isSymbolicLink: () => true } : file,
      );
      ram.attributeValues.set(nativeRoot, 0x10);
      ram.attributeValues.set(nativeParent, 0x10);
      ram.attributeValues.set(nativeFile, 0x400);

      expect(() => inspectWindowsTaskStorePath(path)).toThrow(
        kind === "symbolic link" ? /ordinary file/iu : /reparse/iu,
      );
      expect(ram.lstat.mock.calls).toEqual([
        [root, { bigint: true }],
        [parent, { bigint: true }],
        [path, { bigint: true, throwIfNoEntry: false }],
      ]);
      expect(ram.attributes.mock.calls).toEqual(
        kind === "symbolic link"
          ? [[nativeRoot], [nativeParent]]
          : [[nativeRoot], [nativeParent], [nativeFile]],
      );
      expect(ram.lastError).not.toHaveBeenCalled();
    },
  );

  it("uses Win32 namespaced local paths for every component, including long paths", () => {
    let current = "D:\\";
    const directories = [current];
    for (let index = 0; index < 18; index += 1) {
      current = join(current, "segment-" + index + "-abcdefghijkl");
      directories.push(current);
    }
    const path = join(current, "tasks.sqlite");
    expect(path.length).toBeGreaterThan(260);
    for (const value of directories) {
      ram.entries.set(value, directory);
      ram.attributeValues.set("\\\\?\\" + value, 0x10);
    }
    ram.entries.set(path, file);
    ram.attributeValues.set("\\\\?\\" + path, 0);

    expect(inspectWindowsTaskStorePath(path)).toBe(file);
    expect(ram.lstat.mock.calls.map(([value]) => value)).toEqual([...directories, path]);
    expect(ram.attributes.mock.calls).toEqual(
      [...directories, path].map((value) => ["\\\\?\\" + value]),
    );
    expect(ram.lastError).not.toHaveBeenCalled();
  });

  it("retains the exact Win32 error as cause and stops before accessing the file", () => {
    const root = "D:\\";
    const parent = "D:\\fixture";
    const path = parent + "\\tasks.sqlite";
    ram.entries.set(root, directory);
    ram.entries.set(parent, directory);
    ram.attributeValues.set("\\\\?\\D:\\", 0x10);
    ram.attributeValues.set("\\\\?\\D:\\fixture", 0xffff_ffff);
    let failure: unknown;
    try {
      inspectWindowsTaskStorePath(path);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/cannot verify Windows path attributes/iu);
    const cause = (failure as Error).cause;
    expect(cause).toBeInstanceOf(Win32Error);
    expect(cause).toBe(ram.errors[0]);
    expect(cause).toMatchObject({ api: "GetFileAttributesW", win32Code: 5 });
    expect(ram.errors).toHaveLength(1);
    expect(ram.lastError).toHaveBeenCalledOnce();
    expect(ram.lstat.mock.calls.map(([value]) => value)).toEqual([root, parent]);
    expect(ram.attributes.mock.calls).toEqual([["\\\\?\\D:\\"], ["\\\\?\\D:\\fixture"]]);
  });
});
