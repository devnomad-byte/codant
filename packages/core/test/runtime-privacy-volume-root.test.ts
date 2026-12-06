/** Actual owner/DACL/volume-root checks; only Win32 FFI and canonical-path IO are RAM.
 * No native DLL, OS handles, disk writes, ACL changes, commands or cleanup are executed.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LinuxNativeCloseError } from "../src/sandbox/linux-network-artifact.js";
import { WindowsPrivateDirectory } from "../src/sandbox/windows-private-directory.js";
import { WINDOWS_NATIVE_SOURCE_SHA256 } from "../src/sandbox/windows-native-source.js";
import {
  CommandRulePath,
  commandRuleStartupFailureDepth,
} from "../src/sandbox/command-rule-path.js";
import * as privacy from "../src/runtime-privacy-win32.js";
import {
  assertWindowsInstallationIntegrity,
  assertWindowsRuntimePrivacy,
  isClosedWindowsPrivateRejection,
  isClosedWindowsPrivacyRejection,
} from "../src/runtime-privacy-win32.js";

const ram = vi.hoisted(() => {
  const refs = new WeakMap<Buffer, Buffer>();
  const addresses = new WeakMap<Buffer, bigint>();
  const allocations = new Set<Buffer>(),
    handles = new Set<Buffer>(),
    descriptors = new Set<Buffer>();
  const deny = vi.fn((): never => {
    throw new Error("Unexpected external IO in RAM privacy component");
  });
  const sid = (rid: number) => {
    const value = Buffer.alloc(16);
    value[0] = 1;
    value[1] = 2;
    value[7] = 5;
    value.writeUInt32LE(21, 8);
    value.writeUInt32LE(rid, 12);
    return value;
  };
  const wellKnownSid = (authority: number, ...subauthorities: number[]) => {
    const value = Buffer.alloc(8 + 4 * subauthorities.length);
    value[0] = 1;
    value[1] = subauthorities.length;
    value[7] = authority;
    subauthorities.forEach((item, index) => value.writeUInt32LE(item, 8 + 4 * index));
    return value;
  };
  return {
    refs,
    addresses,
    allocations,
    handles,
    descriptors,
    deny,
    sid,
    user: sid(1001),
    foreign: sid(2002),
    wellKnownSid,
    owner: undefined as Buffer | undefined,
    aces: undefined as
      | {
          readonly sid: Buffer;
          readonly rights: number;
          readonly flags: number;
          readonly type?: number;
        }[]
      | undefined,
    attributes: undefined as number | undefined,
    rights: 0x1301bf,
    fault: "",
    releaseFailure: "" as "" | "close" | "localFree",
    fakeFilesystem: false,
    inspectNative: false,
    inspectionReleaseFailure: "" as "" | "close" | "localFree",
    inspectionFailure: undefined as Error | undefined,
    helperCloseFailure: false,
    manifest: Buffer.alloc(0),
    fileOpens: [] as string[],
    fileCloses: [] as number[],
    fileCloseError: new Error("RAM original helper FD first-close failure"),
    missingNativeOutput: "" as "" | "token" | "descriptor",
    inspections: [] as string[],
    volumeCalls: 0,
    deviceCalls: [] as string[],
    closed: 0,
    freed: 0,
    realpath: vi.fn((path: string) => path),
    guid: "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\",
    target: "\\Device\\HarddiskVolume7",
  };
});
vi.mock("node:fs", () => {
  const realpathSync = Object.assign((path: string) => ram.realpath(path), {
    native: ram.realpath,
  });
  const callbackRealpath = Object.assign(() => ram.deny(), { native: ram.deny });
  const known = {
    realpathSync,
    realpath: callbackRealpath,
    lstatSync: (path: string) => {
      if (!ram.inspectNative) return ram.deny();
      ram.inspections.push(path);
      if (ram.inspectionFailure !== undefined) throw ram.inspectionFailure;
      if (ram.helperCloseFailure) {
        const file = /\.(?:json|exe)$/iu.test(path);
        return {
          dev: 1,
          ino: 11,
          nlink: 1,
          size: path.endsWith("manifest.json") ? ram.manifest.length : 64,
          mtimeMs: 1,
          ctimeMs: 1,
          isDirectory: () => !file,
          isFile: () => file,
          isSymbolicLink: () => false,
        };
      }
      // All data roots were private; the native installation entry is deliberately rejected.
      ram.rights = 0x1301bf;
      ram.releaseFailure = ram.inspectionReleaseFailure;
      return { isDirectory: () => true, isSymbolicLink: () => false };
    },
    openSync: (path: string, flag: string) => {
      if (!ram.helperCloseFailure || !path.endsWith("manifest.json") || flag !== "r")
        return ram.deny();
      ram.fileOpens.push(path);
      return 42; // An inert RAM identity, never an OS descriptor.
    },
    fstatSync: (fd: number) => {
      if (!ram.helperCloseFailure || fd !== 42) return ram.deny();
      return { dev: 1, ino: 11, nlink: 1, size: ram.manifest.length, mtimeMs: 1, ctimeMs: 1 };
    },
    readSync: (fd: number, target: Buffer, offset: number, length: number, position: number) => {
      if (!ram.helperCloseFailure || fd !== 42) return ram.deny();
      return ram.manifest.copy(target, offset, position, position + length);
    },
    closeSync: (fd: number) => {
      if (!ram.helperCloseFailure || fd !== 42) return ram.deny();
      ram.fileCloses.push(fd);
      throw ram.fileCloseError;
    },
  };
  return new Proxy(known, {
    get: (target, key) => {
      if (key === "then") return undefined; // A module mock is never a Promise-like value.
      return key in target ? Reflect.get(target, key) : ram.deny;
    },
    has: () => true,
  });
});
vi.mock("node:fs/promises", () => {
  const known = {
    lstat: async () => {
      if (!ram.fakeFilesystem) return ram.deny();
      return {
        dev: 1n,
        ino: 1n,
        uid: 1n,
        mode: 0o700n,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        isFile: () => false,
      };
    },
    realpath: async (path: string) => {
      if (!ram.fakeFilesystem) return ram.deny();
      return path;
    },
  };
  return new Proxy(known, {
    get: (target, key) => {
      if (key === "then") return undefined;
      return key in target ? Reflect.get(target, key) : ram.deny;
    },
    has: () => true,
  });
});
vi.mock(
  "node:child_process",
  () =>
    new Proxy(
      {},
      { get: (_target, key) => (key === "then" ? undefined : ram.deny), has: () => true },
    ),
);
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ram.deny }));
vi.mock("../src/sandbox/win32-ffi.js", () => {
  const allocate = (size: number) => {
    const value = Buffer.alloc(size);
    ram.allocations.add(value);
    return value;
  };
  const handle = () => {
    const value = Buffer.alloc(8);
    ram.handles.add(value);
    return value;
  };
  const api = {
    getFileAttributesW: (path: string) =>
      ram.helperCloseFailure && /\.(?:json|exe)$/iu.test(path) ? 0 : (ram.attributes ?? 0x10),
    getLastError: () => 122,
    openProcess: handle,
    openProcessToken: (_process: Buffer, _access: number, output: Buffer) => {
      if (ram.missingNativeOutput !== "token") ram.refs.set(output, handle());
      return 1;
    },
    getTokenInformation: (
      _token: Buffer,
      cls: number,
      output: Buffer | null,
      size: number,
      needed: Buffer,
    ) => {
      expect(cls).toBe(1);
      needed.writeUInt32LE(32);
      if (output === null) {
        expect(size).toBe(0);
        return 0;
      }
      expect(size).toBe(32);
      ram.user.copy(output, 16);
      const user = output.subarray(16);
      ram.refs.set(output, user);
      ram.addresses.set(output, 0x1000n);
      ram.addresses.set(user, 0x1010n);
      return 1;
    },
    isValidSid: () => 1,
    getNamedSecurityInfoW: (
      path: string,
      object: number,
      info: number,
      owner: Buffer,
      _group: Buffer,
      dacl: Buffer,
      _sacl: Buffer,
      output: Buffer,
    ) => {
      expect([object, info]).toEqual([1, 5]);
      const rights = ram.helperCloseFailure
        ? path.endsWith("codant-windows-sandbox.exe")
          ? 0x1301bf
          : 0
        : ram.rights;
      const entries = ram.aces ?? [{ sid: ram.foreign, rights, flags: 0, type: 0 }];
      const aclSize = 8 + entries.reduce((total, entry) => total + 8 + entry.sid.length, 0);
      const acl = Buffer.alloc(aclSize);
      acl[0] = 2;
      acl.writeUInt16LE(aclSize, 2);
      acl.writeUInt16LE(entries.length, 4);
      let at = 8;
      for (const entry of entries) {
        acl[at] = entry.type ?? 0;
        acl[at + 1] = entry.flags;
        acl.writeUInt16LE(8 + entry.sid.length, at + 2);
        acl.writeUInt32LE(entry.rights >>> 0, at + 4);
        entry.sid.copy(acl, at + 8);
        at += 8 + entry.sid.length;
      }
      const descriptor = Buffer.alloc(8);
      if (ram.missingNativeOutput !== "descriptor") ram.descriptors.add(descriptor);
      ram.refs.set(owner, ram.owner ?? ram.user);
      ram.refs.set(dacl, acl);
      if (ram.missingNativeOutput !== "descriptor") ram.refs.set(output, descriptor);
      return 0;
    },
    closeHandle: (value: Buffer) => {
      expect(ram.handles.delete(value)).toBe(true);
      ram.closed++;
      return ram.releaseFailure === "close" ? 0 : 1;
    },
    localFree: (value: Buffer) => {
      expect(ram.descriptors.delete(value)).toBe(true);
      ram.freed++;
      return ram.releaseFailure === "localFree" ? value : null;
    },
    getVolumeNameForVolumeMountPointW: (path: string, output: Buffer, length: number) => {
      ram.volumeCalls++;
      expect(path).toBe("D:\\");
      expect(output.length).toBe(length * 2);
      if (ram.fault === "volume-zero") return 0;
      const value = ram.guid + (ram.fault === "volume-no-nul" ? "" : "\0");
      output.write(value, "utf16le");
      return 1;
    },
    queryDosDeviceW: (device: string, output: Buffer, length: number) => {
      ram.deviceCalls.push(device);
      expect(output.length).toBe(length * 2);
      expect(["D:", ram.guid.slice(4, -1)]).toContain(device);
      if (ram.fault === "device-zero") return 0;
      if (ram.fault === "device-overflow") return length + 1;
      let current = ram.target,
        older = "\\Device\\HarddiskVolume99";
      if (device === "D:") {
        if (ram.fault === "mismatch" || ram.fault === "old-mapping")
          current = "\\Device\\HarddiskVolume8";
        if (ram.fault === "subst") current = "\\??\\C:\\a-subdirectory";
        if (ram.fault === "network") current = "\\Device\\Mup\\server\\share";
        if (ram.fault === "suffix") current += "\\subdirectory";
        if (ram.fault === "old-mapping") older = ram.target;
      }
      const text = current + "\0" + older + "\0\0";
      output.write(text, "utf16le");
      if (ram.fault === "device-no-nul") {
        output.fill(0xff);
        return text.length;
      }
      return text.length - (ram.fault === "device-truncated" ? 1 : 0);
    },
  };
  return {
    win32Ffi: () => api,
    allocPtrSlot: () => allocate(8),
    allocUint32: () => allocate(4),
    decodePtr: (value: Buffer) => ram.refs.get(value) ?? null,
    decodePtrAt: (value: Buffer, offset: number) => {
      expect(offset).toBe(0);
      return ram.refs.get(value) ?? null;
    },
    decodeUint8At: (value: Buffer, offset: number) => value.readUInt8(offset),
    decodeUint16At: (value: Buffer, offset: number) => value.readUInt16LE(offset),
    decodeUint32At: (value: Buffer, offset: number) => value.readUInt32LE(offset),
    decodeUint32: (value: Buffer) => value.readUInt32LE(0),
    isNullPtr: (value: Buffer | null) => value === null,
    ptrAddress: (value: Buffer) => {
      const at = ram.addresses.get(value);
      expect(at).toBeDefined();
      return at;
    },
    sameSidAt: (left: Buffer, l: number, right: Buffer, r: number) =>
      left.subarray(l, l + 16).equals(right.subarray(r, r + 16)),
    koffiFree: (value: Buffer) => {
      expect(ram.allocations.delete(value)).toBe(true);
    },
    Win32Error: class extends Error {},
  };
});

function settled() {
  expect(ram.allocations.size).toBe(0);
  expect(ram.handles.size).toBe(0);
  expect(ram.descriptors.size).toBe(0);
}
function check(operation: () => void, allowed: boolean) {
  const closed = ram.closed,
    freed = ram.freed;
  try {
    if (allowed) expect(operation).not.toThrow();
    else expect(operation).toThrow(/DACL grants sensitive access/);
  } finally {
    settled();
  }
  expect(ram.closed - closed).toBe(2);
  expect(ram.freed - freed).toBe(1);
}
beforeEach(() => {
  settled();
  ram.rights = 0x1301bf;
  ram.owner = undefined;
  ram.aces = undefined;
  ram.attributes = undefined;
  ram.fault = "";
  ram.releaseFailure = "";
  ram.fakeFilesystem = false;
  ram.inspectNative = false;
  ram.inspectionReleaseFailure = "";
  ram.inspectionFailure = undefined;
  ram.helperCloseFailure = false;
  ram.manifest = Buffer.alloc(0);
  ram.fileOpens.length = 0;
  ram.fileCloses.length = 0;
  ram.missingNativeOutput = "";
  ram.inspections.length = 0;
  ram.deny.mockClear();
  ram.volumeCalls = 0;
  ram.deviceCalls.length = 0;
  ram.closed = 0;
  ram.freed = 0;
  ram.realpath.mockReset().mockImplementation((path) => path);
});
afterEach(settled);

it.each(["current user", "SYSTEM"] as const)(
  "recognizes exact OWNER RIGHTS only for a verified %s installation ancestor",
  (owner) => {
    ram.owner = owner === "SYSTEM" ? ram.wellKnownSid(5, 18) : ram.user;
    ram.aces = [{ sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags: 0x03 }];
    check(() => assertWindowsInstallationIntegrity("D:\\private", true, true), true);
    // Entry and runtime-private checks protect newly created descendants too;
    // the ancestor-only exception must not authorize these paths.
    check(() => assertWindowsInstallationIntegrity("D:\\private", true), false);
    // Runtime-private objects require the current user as owner, even if SYSTEM
    // is otherwise a trusted installation owner.
    ram.owner = ram.user;
    check(() => assertWindowsRuntimePrivacy("D:\\private", true), false);
    ram.attributes = 0;
    check(() => assertWindowsInstallationIntegrity("D:\\private\\file", false, true), false);
    expect(ram.deny).not.toHaveBeenCalled();
  },
);

it("rejects OWNER RIGHTS when the very same descriptor has an untrusted owner", () => {
  ram.owner = ram.foreign;
  ram.aces = [{ sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags: 0x03 }];
  let original: unknown;
  try {
    assertWindowsInstallationIntegrity("D:\\private", true, true);
  } catch (error) {
    original = error;
  }
  expect(original).toBeInstanceOf(Error);
  expect((original as Error).message).toMatch(/original object belongs to another user/);
  expect(isClosedWindowsPrivacyRejection(original)).toBe(true);
  expect([ram.closed, ram.freed]).toEqual([2, 1]);
  expect(ram.deny).not.toHaveBeenCalled();
  settled();
});

it.each(["Everyone", "other user"] as const)(
  "does not let OWNER RIGHTS hide a second write grant to %s",
  (foreign) => {
    const other = foreign === "Everyone" ? ram.wellKnownSid(1, 0) : ram.foreign;
    ram.aces = [
      { sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags: 0x03 },
      { sid: other, rights: 0x40, flags: 0 },
    ];
    check(() => assertWindowsInstallationIntegrity("D:\\private", true, true), false);
    // A genuinely read-only second ACE remains allowed by the existing policy.
    ram.aces[1] = { sid: other, rights: 0x120089, flags: 0 };
    check(() => assertWindowsInstallationIntegrity("D:\\private", true, true), true);
    expect(ram.deny).not.toHaveBeenCalled();
  },
);

it.each([
  ["CREATOR OWNER", 3, [0]],
  ["other creator authority RID", 3, [5]],
  ["same RID under another authority", 5, [4]],
  ["same prefix with an extra RID", 3, [4, 1]],
] as const)("does not confuse %s with OWNER RIGHTS", (_name, authority, subauthorities) => {
  ram.aces = [{ sid: ram.wellKnownSid(authority, ...subauthorities), rights: 0x1f01ff, flags: 0 }];
  check(() => assertWindowsInstallationIntegrity("D:\\private", true, true), false);
  expect(ram.deny).not.toHaveBeenCalled();
});

it.each([0, 0x01, 0x02, 0x03, 0x04, 0x10, 0x13])(
  "accepts OWNER RIGHTS on a verified ancestor with inheritance flags %i",
  (flags) => {
    ram.aces = [{ sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags }];
    check(() => assertWindowsInstallationIntegrity("D:\\private", true, true), true);
    expect(ram.deny).not.toHaveBeenCalled();
  },
);

it("keeps existing inherit-only handling distinct for ancestor and runtime-private checks", () => {
  ram.aces = [
    { sid: ram.wellKnownSid(3, 4), rights: 0, flags: 0 },
    // INHERIT_ONLY | OBJECT_INHERIT | CONTAINER_INHERIT
    { sid: ram.foreign, rights: 0x1f01ff, flags: 0x0b },
  ];
  check(() => assertWindowsInstallationIntegrity("D:\\private", true, true), true);
  check(() => assertWindowsRuntimePrivacy("D:\\private", true), false);
  expect(ram.deny).not.toHaveBeenCalled();
});

it.each(["close", "localFree"] as const)(
  "does not treat OWNER RIGHTS ancestor as settled when original %s fails",
  (releaseFailure) => {
    ram.aces = [{ sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags: 0x03 }];
    ram.releaseFailure = releaseFailure;
    let original: unknown;
    try {
      assertWindowsInstallationIntegrity("D:\\private", true, true);
    } catch (error) {
      original = error;
    }
    expect(original).toBeInstanceOf(Error);
    expect(isClosedWindowsPrivacyRejection(original)).toBe(false);
    expect([ram.closed, ram.freed]).toEqual([2, 1]);
    expect(ram.deny).not.toHaveBeenCalled();
    settled();
  },
);

it.runIf(process.platform === "win32")(
  "command rule private parent refusal preserves its own closed error and exact depth",
  () => {
    ram.inspectNative = true;
    // The same descriptor must pass ancestor integrity but fail private-entry privacy.
    ram.aces = [{ sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags: 0x03 }];
    const originalInstallation = privacy.assertWindowsInstallationIntegrity;
    const originalPrivate = privacy.assertWindowsRuntimePrivacy;
    let original: unknown;
    let originalMessage = "";
    let originalCause: unknown;
    const installation = vi
      .spyOn(privacy, "assertWindowsInstallationIntegrity")
      .mockImplementation((...args) => originalInstallation(...args));
    const privateEntry = vi
      .spyOn(privacy, "assertWindowsRuntimePrivacy")
      .mockImplementation((...args) => {
        try {
          originalPrivate(...args);
        } catch (error) {
          original = error;
          if (error instanceof Error) {
            originalMessage = error.message;
            originalCause = error.cause;
          }
          throw error;
        }
      });
    try {
      const special =
        "D:\\diagnostic\t\u001b\u0085\u061c\u200b\u200e\u202e\u2067\ufeff\u2028\u2029\u{e0001}";
      for (const [base, escaped] of [
        ["D:\\日常目录-🐜", false],
        [special, true],
      ] as const) {
        const directory = `${base}\\permissions`;
        const path = `${directory}\\command-rules.sqlite`;
        installation.mockClear();
        privateEntry.mockClear();
        original = undefined;
        let received: unknown;
        try {
          new CommandRulePath(path);
        } catch (error) {
          received = error;
        }
        expect(installation.mock.calls).toEqual([
          ["D:\\", true, true],
          [base, true, true],
          [directory, true, true],
        ]);
        expect(privateEntry).toHaveBeenCalledExactlyOnceWith(directory, true);
        expect(received).toBe(original);
        expect(received).toBeInstanceOf(Error);
        const error = received as Error;
        expect(originalMessage).toMatch(/DACL grants sensitive access/);
        expect(error.cause).toBe(originalCause);
        expect(isClosedWindowsPrivateRejection(error)).toBe(true);
        expect(isClosedWindowsPrivacyRejection(error)).toBe(false);
        expect(commandRuleStartupFailureDepth(error, path)).toBe(0);
        expect(commandRuleStartupFailureDepth(error, `${path}.other`)).toBeUndefined();
        const forged = new Error(error.message);
        expect(isClosedWindowsPrivateRejection(forged)).toBe(false);
        expect(commandRuleStartupFailureDepth(forged, path)).toBeUndefined();
        expect(commandRuleStartupFailureDepth({ message: error.message }, path)).toBeUndefined();
        const prefix = `${originalMessage}；命令规则存储目录：`;
        expect(error.message.startsWith(prefix)).toBe(true);
        const displayed = error.message.slice(prefix.length);
        if (escaped) {
          expect(displayed.startsWith("JSON 转义 ")).toBe(true);
          const encoded = displayed.slice("JSON 转义 ".length);
          expect(JSON.parse(encoded)).toBe(directory);
          expect(encoded).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u);
        } else expect(displayed).toBe(directory);
        settled();
      }
      // A branded private rejection outside the constructor has no registered path.
      let unrelated: unknown;
      try {
        originalPrivate("D:\\elsewhere", true);
      } catch (error) {
        unrelated = error;
      }
      expect(isClosedWindowsPrivateRejection(unrelated)).toBe(true);
      expect(
        commandRuleStartupFailureDepth(unrelated, "D:\\elsewhere\\command-rules.sqlite"),
      ).toBeUndefined();
      expect(ram.deny).not.toHaveBeenCalled();
    } finally {
      privateEntry.mockRestore();
      installation.mockRestore();
    }
  },
);

it.runIf(process.platform === "win32").each(["close", "localFree"] as const)(
  "command rule private parent keeps the original aggregate when %s is unconfirmed",
  (releaseFailure) => {
    ram.inspectNative = true;
    ram.aces = [{ sid: ram.wellKnownSid(3, 4), rights: 0x1f01ff, flags: 0x03 }];
    const originalInstallation = privacy.assertWindowsInstallationIntegrity;
    const originalPrivate = privacy.assertWindowsRuntimePrivacy;
    let original: unknown;
    let originalMessage = "";
    let originalCause: unknown;
    let originalErrors: unknown[] = [];
    const installation = vi
      .spyOn(privacy, "assertWindowsInstallationIntegrity")
      .mockImplementation((...args) => originalInstallation(...args));
    const privateEntry = vi
      .spyOn(privacy, "assertWindowsRuntimePrivacy")
      .mockImplementation((...args) => {
        // Ancestor checks have succeeded; only this check loses a release receipt.
        ram.releaseFailure = releaseFailure;
        try {
          originalPrivate(...args);
        } catch (error) {
          original = error;
          if (error instanceof AggregateError) {
            originalMessage = error.message;
            originalCause = error.cause;
            originalErrors = [...error.errors];
          }
          throw error;
        }
      });
    try {
      const directory = "D:\\private\\permissions";
      const path = `${directory}\\command-rules.sqlite`;
      let received: unknown;
      try {
        new CommandRulePath(path);
      } catch (error) {
        received = error;
      }
      expect(installation.mock.calls).toEqual([
        ["D:\\", true, true],
        ["D:\\private", true, true],
        [directory, true, true],
      ]);
      expect(privateEntry).toHaveBeenCalledExactlyOnceWith(directory, true);
      expect(received).toBe(original);
      expect(received).toBeInstanceOf(AggregateError);
      const error = received as AggregateError;
      expect(error.message).toBe(originalMessage);
      expect(error.message).toBe("Runtime privacy check or resource release failed");
      expect(error.cause).toBe(originalCause);
      expect(error.cause).toBe(originalErrors[0]);
      expect(error.errors).toEqual(originalErrors);
      originalErrors.forEach((item, index) => expect(error.errors[index]).toBe(item));
      expect((originalErrors[0] as Error).message).toMatch(/DACL grants sensitive access/);
      const failureName = releaseFailure === "close" ? "CloseHandle" : "LocalFree";
      expect(originalErrors.slice(1).map((item) => (item as Error).message)).toEqual(
        Array(releaseFailure === "close" ? 2 : 1).fill(failureName),
      );
      expect(isClosedWindowsPrivateRejection(error)).toBe(false);
      expect(isClosedWindowsPrivateRejection(originalErrors[0])).toBe(false);
      expect(isClosedWindowsPrivacyRejection(error)).toBe(false);
      expect(isClosedWindowsPrivacyRejection(originalErrors[0])).toBe(false);
      expect(commandRuleStartupFailureDepth(error, path)).toBeUndefined();
      expect(commandRuleStartupFailureDepth(originalErrors[0], path)).toBeUndefined();
      expect([ram.closed, ram.freed]).toEqual([8, 4]);
      expect(ram.deny).not.toHaveBeenCalled();
      settled();
    } finally {
      privateEntry.mockRestore();
      installation.mockRestore();
    }
  },
);

it.runIf(process.platform === "win32")(
  "command rule ancestor diagnostic preserves the original closed rejection and exact display path",
  () => {
    ram.inspectNative = true;
    const originalCheck = privacy.assertWindowsInstallationIntegrity;
    let original: unknown;
    let originalMessage = "";
    let originalCause: unknown;
    const spy = vi
      .spyOn(privacy, "assertWindowsInstallationIntegrity")
      .mockImplementation((...args) => {
        try {
          originalCheck(...args);
        } catch (error) {
          original = error;
          if (error instanceof Error) {
            originalMessage = error.message;
            originalCause = error.cause;
          }
          throw error;
        }
      });
    try {
      // Fictional names exercise terminal controls that Windows would normally reject.
      const special =
        "D:\\diagnostic\t\u001b\u0085\u061c\u200b\u200e\u202e\u2067\ufeff\u2028\u2029\u{e0001}";
      const ordinary = "D:\\日常目录-🐜";
      const isolated = "D:\\孤立代理-\ud800-\udc00";
      for (const [directory, path, kind, escaped] of [
        [ordinary, `${ordinary}\\command-rules.sqlite`, "存储目录", false],
        [isolated, `${isolated}\\command-rules.sqlite`, "存储目录", true],
        [special, `${special}\\command-rules.sqlite`, "存储目录", true],
        [special, `${special}\\permissions\\command-rules.sqlite`, "存储目录的上级目录", true],
      ] as const) {
        original = undefined;
        let received: unknown;
        try {
          new CommandRulePath(path);
        } catch (error) {
          received = error;
        }
        expect(received).toBe(original);
        expect(received).toBeInstanceOf(Error);
        expect(isClosedWindowsPrivacyRejection(received)).toBe(true);
        const error = received as Error;
        expect(error.cause).toBe(originalCause);
        expect(commandRuleStartupFailureDepth(error, path)).toBe(kind === "存储目录" ? 0 : 1);
        expect(commandRuleStartupFailureDepth(error, path + ".other")).toBeUndefined();
        expect(commandRuleStartupFailureDepth(new Error(error.message), path)).toBeUndefined();
        const prefix = `${originalMessage}；命令规则${kind}：`;
        expect(error.message.startsWith(prefix)).toBe(true);
        const displayed = error.message.slice(prefix.length);
        if (escaped) {
          expect(displayed.startsWith("JSON 转义 ")).toBe(true);
          const encoded = displayed.slice("JSON 转义 ".length);
          expect(JSON.parse(encoded)).toBe(directory);
          expect(encoded).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u);
        } else expect(displayed).toBe(directory);
        expect(isClosedWindowsPrivacyRejection(new Error(error.message))).toBe(false);
        settled();
      }
      expect(ram.deny).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  },
);

it.runIf(process.platform === "win32")(
  "command rule ancestor diagnostic leaves an unconfirmed native release aggregate unchanged",
  () => {
    ram.inspectNative = true;
    ram.fault = "mismatch";
    ram.inspectionReleaseFailure = "close";
    const originalCheck = privacy.assertWindowsInstallationIntegrity;
    let original: unknown;
    const spy = vi
      .spyOn(privacy, "assertWindowsInstallationIntegrity")
      .mockImplementation((...args) => {
        try {
          originalCheck(...args);
        } catch (error) {
          original = error;
          throw error;
        }
      });
    try {
      let received: unknown;
      try {
        new CommandRulePath("D:\\private\\permissions\\command-rules.sqlite");
      } catch (error) {
        received = error;
      }
      expect(received).toBe(original);
      expect(received).toBeInstanceOf(AggregateError);
      const error = received as AggregateError;
      expect(error.message).toBe("Runtime privacy check or resource release failed");
      expect(error.cause).toBe(error.errors[0]);
      expect((error.errors[0] as Error).message).toBe(
        "Runtime privacy: DACL grants sensitive access to another identity",
      );
      expect(isClosedWindowsPrivacyRejection(error)).toBe(false);
      expect(isClosedWindowsPrivacyRejection(error.errors[0])).toBe(false);
      expect(
        commandRuleStartupFailureDepth(error, "D:\\private\\permissions\\command-rules.sqlite"),
      ).toBeUndefined();
      expect(ram.deny).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  },
);

it("volume root installation ancestor exempts only DELETE after a full current local volume proof", () => {
  check(() => assertWindowsInstallationIntegrity("D:\\", true, true), true);
  expect(ram.volumeCalls).toBe(1);
  expect(ram.deviceCalls).toEqual(["D:", ram.guid.slice(4, -1)]);
  // A secondary old mapping exists even in the successful response; only the first is authoritative.
  for (const operation of [
    () => assertWindowsInstallationIntegrity("D:\\private", true, true),
    () => assertWindowsInstallationIntegrity("D:/", true, true),
    () => assertWindowsInstallationIntegrity("D:\\", true),
    () => assertWindowsRuntimePrivacy("D:\\", true),
  ]) {
    const queries = ram.volumeCalls;
    check(operation, false);
    expect(ram.volumeCalls).toBe(queries);
  }
  for (const extra of [0x40, 0x40000, 0x80000, 0x40000000, 0x10000000]) {
    ram.rights = 0x1301bf | extra;
    check(() => assertWindowsInstallationIntegrity("D:\\", true, true), false);
  }
});

it("volume root installation proof fails closed on incomplete or redirected Win32 mappings", () => {
  for (const fault of [
    "volume-zero",
    "volume-no-nul",
    "device-zero",
    "device-no-nul",
    "device-truncated",
    "device-overflow",
    "mismatch",
    "subst",
    "network",
    "suffix",
    "old-mapping",
  ]) {
    ram.fault = fault;
    check(() => assertWindowsInstallationIntegrity("D:\\", true, true), false);
  }
  ram.fault = "";
  ram.realpath.mockReturnValueOnce("D:\\redirected");
  const queries = ram.volumeCalls;
  check(() => assertWindowsInstallationIntegrity("D:\\", true, true), false);
  expect(ram.volumeCalls).toBe(queries);
});

it("records only the exact privacy rejection after every original native resource is released", () => {
  const rejected = (() => {
    try {
      assertWindowsInstallationIntegrity("D:\\private", true, true);
      throw new Error("expected DACL rejection");
    } catch (error) {
      return error;
    }
  })();
  expect(rejected).toBeInstanceOf(Error);
  expect((rejected as Error).message).toMatch(/DACL grants sensitive access/);
  expect(isClosedWindowsPrivacyRejection(rejected)).toBe(true);
  expect(isClosedWindowsPrivacyRejection(new Error((rejected as Error).message))).toBe(false);
  expect(isClosedWindowsPrivacyRejection(undefined)).toBe(false);
  expect([ram.closed, ram.freed]).toEqual([2, 1]);
  settled();
});

it("does not prove privacy rejection when original native resource release fails", () => {
  for (const fault of ["close", "localFree"] as const) {
    ram.releaseFailure = fault;
    const aggregate = (() => {
      try {
        assertWindowsInstallationIntegrity("D:\\private", true, true);
        throw new Error("expected native release failure");
      } catch (error) {
        return error;
      }
    })();
    expect(aggregate).toBeInstanceOf(AggregateError);
    const original = (aggregate as AggregateError).errors[0] as unknown;
    expect(original).toBeInstanceOf(Error);
    expect((original as Error).message).toMatch(/DACL grants sensitive access/);
    expect(isClosedWindowsPrivacyRejection(aggregate)).toBe(false);
    expect(isClosedWindowsPrivacyRejection(original)).toBe(false);
    // Faults only affect RAM observations; no OS handles or allocations exist in this fixture.
    settled();
  }
});

it("does not infer resource closure from successful native calls with missing output", () => {
  for (const missing of ["token", "descriptor"] as const) {
    ram.missingNativeOutput = missing;
    const error = (() => {
      try {
        assertWindowsInstallationIntegrity("D:\\private", true, true);
        throw new Error("expected missing native output");
      } catch (cause) {
        return cause;
      }
    })();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(
      missing === "token" ? /missing current user token/ : /missing original security descriptor/,
    );
    expect(isClosedWindowsPrivacyRejection(error)).toBe(false);
    settled();
  }
});

it("retains the outer native FD close failure even when its inner privacy rejection is proven", async () => {
  if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) return;
  ram.inspectNative = true;
  ram.helperCloseFailure = true;
  const binary = { bytes: 64, sha256: "0".repeat(64) };
  ram.manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      version: "1.0.0",
      arch: process.arch,
      target: process.arch === "x64" ? "x86_64-pc-windows-msvc" : "aarch64-pc-windows-msvc",
      sourceSha256: WINDOWS_NATIVE_SOURCE_SHA256,
      binaries: {
        "codant-windows-sandbox.exe": binary,
        "codant-windows-sandbox-setup.exe": binary,
        "codant-command-runner.exe": binary,
      },
    }),
  );
  const owner = new WindowsPrivateDirectory(
    "D:\\codant-test-fixtures\\RAM-only\\new-directory",
    () => {},
  );
  const outer: unknown = await owner.ready.catch((error: unknown) => error);
  expect(outer).toBeInstanceOf(LinuxNativeCloseError);
  const failures = (outer as LinuxNativeCloseError).errors as unknown[];
  expect(failures).toHaveLength(2);
  const [privacy, closing] = failures;
  expect(privacy).toBeInstanceOf(Error);
  expect((privacy as Error).message).toMatch(/DACL grants sensitive access/);
  expect(isClosedWindowsPrivacyRejection(privacy)).toBe(true);
  expect(isClosedWindowsPrivacyRejection(outer)).toBe(false);
  expect(closing).toBeInstanceOf(LinuxNativeCloseError);
  const firstClose = (closing as LinuxNativeCloseError).errors[0] as LinuxNativeCloseError;
  expect(firstClose).toBeInstanceOf(LinuxNativeCloseError);
  expect(firstClose.errors[0]).toBe(ram.fileCloseError);
  expect(owner.hasClosedInstallationRejection(privacy)).toBe(false);
  expect(owner.hasClosedInstallationRejection(outer)).toBe(false);
  const observation = (() => {
    try {
      owner.assertSettled();
      throw new Error("expected unconfirmed helper FD");
    } catch (error) {
      return error;
    }
  })();
  expect(observation).toBeInstanceOf(Error);
  expect((observation as Error).cause).toBe(outer);
  const drained: unknown = await owner.drain().catch((error: unknown) => error);
  expect(drained).toBeInstanceOf(Error);
  expect((drained as Error).cause).toBe(outer);
  expect(ram.fileOpens).toHaveLength(1);
  expect(ram.fileOpens[0]).toMatch(/manifest\.json$/u);
  expect(ram.fileCloses).toEqual([42]);
  expect(ram.deny).not.toHaveBeenCalled(); // Includes spawn and every unmodeled OS/disk port.
  settled();
});
