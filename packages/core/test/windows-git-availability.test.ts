/** Windows directory classification with all filesystem, ACL and Win32 calls in memory. */
import type { BigIntStats } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({
  lstat: vi.fn<(path: string, options: { bigint: true }) => BigIntStats>(),
  realpath: vi.fn<(path: string) => string>(),
  attributes: vi.fn<(path: string) => number>(),
  lastError: vi.fn<() => number>(),
  privacy: vi.fn<(path: string, directory: boolean, ancestor: boolean) => void>(),
  isClosedPrivacyRejection: vi.fn<(error: unknown) => boolean>(),
}));

vi.mock("node:fs", () => ({
  lstatSync: ports.lstat,
  realpathSync: { native: ports.realpath },
}));
vi.mock("../src/runtime-privacy-win32.js", () => ({
  assertWindowsInstallationIntegrity: ports.privacy,
  isClosedWindowsPrivacyRejection: ports.isClosedPrivacyRejection,
}));
vi.mock("../src/sandbox/win32-ffi.js", () => ({
  Win32Error: class extends Error {
    constructor(api: string, code: number) {
      super(`${api} failed (Win32 ${code})`);
    }
  },
  win32Ffi: () => ({ getFileAttributesW: ports.attributes, getLastError: ports.lastError }),
}));

import { windowsGitDirectoryState } from "../src/sandbox/windows-git-availability.js";

const root = "Q:\\";
const project = join(root, "fixture");
const native = join(project, "native");
const helper = join(native, "windows-git-win32-x64");
const paths = [root, project, native, helper];
const attributesByPath = new Map(paths.map((path) => [toNamespacedPath(path), path]));
const directories = new Map<string, BigIntStats>();
const attributeOverrides = new Map<string, number>();

function directory(ino: bigint): BigIntStats {
  return {
    dev: 42n,
    ino,
    mode: 0o40700n,
    nlink: 1n,
    birthtimeNs: 10n,
    mtimeNs: 20n,
    ctimeNs: 30n,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  } as unknown as BigIntStats;
}

function missing(): NodeJS.ErrnoException {
  return Object.assign(new Error("fixture path missing"), { code: "ENOENT" });
}

function lstatFromMemory(path: string): BigIntStats {
  const info = directories.get(path);
  if (info === undefined) throw missing();
  return info;
}

function thrownBy(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the RAM fixture operation to fail");
}

describe.skipIf(process.platform !== "win32")("Windows Git helper directory availability", () => {
  beforeEach(() => {
    directories.clear();
    attributeOverrides.clear();
    paths.forEach((path, index) => directories.set(path, directory(BigInt(index + 1))));
    ports.lstat.mockReset().mockImplementation(lstatFromMemory);
    ports.realpath.mockReset().mockImplementation((path) => path);
    ports.privacy.mockReset();
    ports.isClosedPrivacyRejection.mockReset().mockReturnValue(false);
    ports.lastError.mockReset().mockReturnValue(2);
    ports.attributes.mockReset().mockImplementation((name) => {
      const path = attributesByPath.get(name);
      if (path === undefined) throw new Error("Unexpected Win32 path in RAM fixture");
      return attributeOverrides.get(path) ?? (directories.has(path) ? 0x10 : 0xffff_ffff);
    });
  });

  it("confirms a missing helper only after checking the same absent name twice", () => {
    directories.delete(helper);
    expect(windowsGitDirectoryState(helper)).toBe("missing");
    expect(ports.lstat.mock.calls.filter(([path]) => path === helper)).toHaveLength(2);
    expect(
      ports.attributes.mock.calls.filter(([path]) => path === toNamespacedPath(helper)),
    ).toHaveLength(2);
    expect(
      ports.privacy.mock.calls.every(([, directoryFlag, ancestor]) => directoryFlag && ancestor),
    ).toBe(true);
  });

  it("uses the entry ACL gate for the present helper and ancestor gates for parents", () => {
    expect(windowsGitDirectoryState(helper)).toBe("present");
    expect(ports.privacy.mock.calls.filter(([path]) => path === helper)).toEqual([
      [helper, true, false],
      [helper, true, false],
    ]);
    for (const parent of paths.slice(0, -1))
      expect(ports.privacy.mock.calls.filter(([path]) => path === parent)).toEqual([
        [parent, true, true],
        [parent, true, true],
      ]);
  });

  it("rejects an existing reparse point before checking its ACL", () => {
    attributeOverrides.set(native, 0x410);
    expect(() => windowsGitDirectoryState(helper)).toThrow("含重解析点");
    expect(ports.privacy.mock.calls.some(([path]) => path === native)).toBe(false);
  });

  it("rejects a dangling reparse point even when lstat reports ENOENT", () => {
    directories.delete(helper);
    attributeOverrides.set(helper, 0x410);
    expect(() => windowsGitDirectoryState(helper)).toThrow("含重解析点");
  });

  it("propagates a filesystem permission failure instead of declaring a missing helper", () => {
    const denied = Object.assign(new Error("fixture permission denied"), { code: "EACCES" });
    ports.lstat.mockImplementation((path) => {
      if (path === native) throw denied;
      return lstatFromMemory(path);
    });
    expect(thrownBy(() => windowsGitDirectoryState(helper))).toBe(denied);
    expect(ports.attributes.mock.calls.some(([path]) => path === toNamespacedPath(helper))).toBe(
      false,
    );
  });

  it("does not turn Win32 access denied on the missing candidate into absence", () => {
    directories.delete(helper);
    ports.lastError.mockReturnValue(5);
    expect(() => windowsGitDirectoryState(helper)).toThrow("目录属性未确认");
  });

  it("keeps a confirmed ACL refusal distinct from a missing-helper result", () => {
    const denied = new Error("fixture ACL refusal");
    ports.privacy.mockImplementation((path) => {
      if (path === native) throw denied;
    });
    ports.isClosedPrivacyRejection.mockImplementation((error) => error === denied);
    const failure = thrownBy(() => windowsGitDirectoryState(helper));
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBe(denied);
    expect(failure).toMatchObject({ cause: denied });
  });

  it("preserves an ACL failure whose resource closure is unknown", () => {
    const unknownClose = new Error("fixture ACL close is unknown");
    ports.privacy.mockImplementation((path) => {
      if (path === native) throw unknownClose;
    });
    expect(thrownBy(() => windowsGitDirectoryState(helper))).toBe(unknownClose);
  });

  it("detects a changed ancestor whose file IDs differ beyond number precision", () => {
    directories.delete(helper);
    directories.set(project, directory(9007199254740992n));
    let observations = 0;
    ports.lstat.mockImplementation((path) => {
      if (path === project && ++observations === 2) return directory(9007199254740993n);
      return lstatFromMemory(path);
    });
    expect(() => windowsGitDirectoryState(helper)).toThrow("安装祖先已变化");
  });

  it("rejects an absent helper that appears during the second check", () => {
    directories.delete(helper);
    let observations = 0;
    ports.lstat.mockImplementation((path) => {
      if (path === helper && ++observations === 2) return directory(99n);
      return lstatFromMemory(path);
    });
    expect(() => windowsGitDirectoryState(helper)).toThrow("检查期间出现");
  });
});
