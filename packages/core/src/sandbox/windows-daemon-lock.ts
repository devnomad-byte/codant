import { randomUUID } from "node:crypto";
import { join, parse, toNamespacedPath } from "node:path";
import { inspectWindowsStartupDirectory } from "../bus/task-store-path-win32.js";
import { loadKoffi } from "../native-koffi.js";
import { assertWindowsRuntimePrivacy, localVolumeRoot } from "../runtime-privacy-win32.js";
import {
  allocUint32,
  decodeUint32,
  isInvalidHandle,
  isNullPtr,
  koffiFree,
  win32Ffi,
  Win32Error,
} from "./win32-ffi.js";
import type { NativePtr } from "./win32-ffi.js";

const CREATE_NEW = 1;
const OPEN_EXISTING = 3;
const SHARE_READ = 1;
const SHARE_READ_WRITE = 3;
const READ_WRITE_DELETE = 0xc0010000;
const OPEN_REPARSE_POINT = 0x00200000;
const BACKUP_SEMANTICS = 0x02000000;
const MAX_OWNER_BYTES = 1024;

export class WindowsDaemonLockRecoveryRequired extends Error {
  constructor() {
    super(
      "The daemon lock has no readable owner. Run codant serve --recover-lock to preserve it and start in the foreground.",
    );
  }
}

function bindLockOperations() {
  const koffi = loadKoffi();
  if (koffi.sizeof(koffi.pointer("void")) !== 8)
    throw new Error("The Windows daemon lock requires a 64-bit runtime.");
  const library = koffi.load("kernel32.dll");
  return {
    seek: library.func("int __stdcall SetFilePointerEx(void *, int64, void *, uint32)"),
    write: library.func("int __stdcall WriteFile(void *, void *, uint32, void *, void *)"),
    truncate: library.func("int __stdcall SetEndOfFile(void *)"),
    flush: library.func("int __stdcall FlushFileBuffers(void *)"),
    setInformation: library.func(
      "int __stdcall SetFileInformationByHandle(void *, int, void *, uint32)",
    ),
    finalPath: library.func(
      "uint32 __stdcall GetFinalPathNameByHandleW(void *, void *, uint32, uint32)",
    ),
    driveType: library.func("uint32 __stdcall GetDriveTypeW(str16)"),
  };
}
let operations: ReturnType<typeof bindLockOperations> | undefined;

function native() {
  return (operations ??= bindLockOperations());
}

function nativeError(operation: string): Win32Error {
  return new Win32Error(operation, win32Ffi().getLastError());
}

function check(result: number, operation: string): void {
  if (result === 0) throw nativeError(operation);
}

function close(handle: NativePtr): void {
  check(win32Ffi().closeHandle(handle), "CloseHandle");
}

function assertHandlePath(handle: NativePtr, original: string, directory: boolean): number {
  const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
  check(win32Ffi().getFileInformationByHandle(handle, info), "GetFileInformationByHandle");
  const attributes = info.readUInt32LE(0);
  const size = info.readUInt32LE(36);
  if (
    (attributes & 0x410) !== (directory ? 0x10 : 0) ||
    (!directory &&
      (info.readUInt32LE(40) !== 1 || info.readUInt32LE(32) !== 0 || size > MAX_OWNER_BYTES))
  )
    throw new Error("The daemon lock path is not the expected regular object.");
  const expected = toNamespacedPath(original);
  const finalPath = Buffer.alloc((expected.length + 2) * 2);
  const length: number = native().finalPath(handle, finalPath, finalPath.length / 2, 0);
  if (
    length !== expected.length ||
    finalPath.toString("utf16le", 0, length * 2).toLowerCase() !== expected.toLowerCase()
  )
    throw new Error("The daemon lock path changed or could not be verified.");
  assertWindowsRuntimePrivacy(original, directory);
  return size;
}

function readOwner(handle: NativePtr, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  if (length === 0) return bytes;
  check(native().seek(handle, 0n, null, 0), "SetFilePointerEx");
  const count = allocUint32();
  try {
    if (isNullPtr(count)) throw new Error("Could not allocate a daemon lock read count.");
    check(win32Ffi().readFile(handle, bytes, length, count, null), "ReadFile");
    if (decodeUint32(count) !== length) throw new Error("Incomplete daemon lock read.");
  } finally {
    if (!isNullPtr(count)) koffiFree(count);
  }
  return bytes;
}

function writeOwner(handle: NativePtr, bytes: Buffer): void {
  check(native().seek(handle, 0n, null, 0), "SetFilePointerEx");
  if (bytes.length) {
    const count = Buffer.alloc(4);
    check(native().write(handle, bytes, bytes.length, count, null), "WriteFile");
    if (count.readUInt32LE(0) !== bytes.length) throw new Error("Incomplete daemon lock write.");
  }
  check(native().truncate(handle), "SetEndOfFile");
  check(native().flush(handle), "FlushFileBuffers");
  if (!readOwner(handle, bytes.length).equals(bytes))
    throw new Error("The daemon lock write could not be confirmed.");
}

function openRecord(path: string, creation: number): NativePtr {
  return win32Ffi().createFileW(
    toNamespacedPath(path),
    READ_WRITE_DELETE,
    SHARE_READ,
    null,
    creation,
    OPEN_REPARSE_POINT,
    null,
  );
}

function publishRecord(handle: NativePtr, path: string): void {
  const name = Buffer.from(toNamespacedPath(path), "utf16le");
  // 64-bit FILE_RENAME_INFO. ReplaceIfExists and RootDirectory remain zero.
  const info = Buffer.alloc(24 + name.length);
  info.writeUInt32LE(name.length, 16);
  name.copy(info, 20);
  check(native().setInformation(handle, 3, info, info.length), "Publish daemon lock");
}

function markRecordForRemoval(handle: NativePtr): void {
  // FILE_DISPOSITION_INFO_EX with DELETE | POSIX_SEMANTICS. The name disappears
  // when this handle closes even if a concurrent read-only diagnostic remains open.
  const info = Buffer.alloc(4);
  info.writeUInt32LE(3);
  check(native().setInformation(handle, 21, info, info.length), "Release daemon lock");
}

function priorOwner(raw: Buffer): { pid?: number; complete: boolean } {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (
      typeof value === "object" &&
      value !== null &&
      "pid" in value &&
      typeof value.pid === "number" &&
      Number.isInteger(value.pid) &&
      value.pid > 0 &&
      value.pid <= 0xffffffff
    ) {
      const instanceId = "instanceId" in value ? value.instanceId : undefined;
      return {
        pid: value.pid,
        complete:
          typeof instanceId === "string" &&
          instanceId !== "" &&
          Buffer.from(JSON.stringify({ pid: value.pid, instanceId })).equals(raw),
      };
    }
  } catch {
    // A malformed original can only enter the explicit recovery path.
  }
  return { complete: false };
}

function confirmDeadPid(pid: number): boolean {
  const api = win32Ffi();
  const processHandle = api.openProcess(0x00100000, 0, pid); // SYNCHRONIZE only.
  if (isNullPtr(processHandle)) return api.getLastError() === 87; // Invalid local PID.
  try {
    return api.waitForSingleObject(processHandle, 0) === 0;
  } finally {
    close(processHandle);
  }
}

function preserveOwner(directory: string, raw: Buffer): void {
  const path = join(directory, "daemon.lock.stale-" + randomUUID());
  const archive = openRecord(path, CREATE_NEW);
  if (isInvalidHandle(archive)) throw nativeError("Create daemon lock archive");
  try {
    assertHandlePath(archive, path, false);
    writeOwner(archive, raw);
  } finally {
    close(archive);
  }
}

function retainedLock(handle: NativePtr) {
  let closed = false;
  let closeFailure: unknown;
  return {
    async release(): Promise<void> {
      if (closed) return;
      if (closeFailure !== undefined) throw closeFailure;
      markRecordForRemoval(handle);
      try {
        close(handle);
        closed = true;
      } catch (error) {
        // Never retry a raw handle value after an unconfirmed CloseHandle.
        closeFailure = error;
        throw error;
      }
    },
  };
}

/** Own the real lock object continuously, including a handoff from legacy Codant. */
export async function acquireWindowsDaemonLock(
  directory: string,
  ownerText: string,
  allowUnknownOwner: boolean,
  endpointAbsent: () => Promise<boolean>,
): Promise<{ release(): Promise<void> }> {
  const root = parse(directory).root;
  const api = win32Ffi();
  if (!localVolumeRoot(root, api) || native().driveType(root) !== 3)
    throw new Error("The daemon lock requires a local Windows drive path.");
  inspectWindowsStartupDirectory(directory);
  const parent = api.createFileW(
    toNamespacedPath(directory),
    0x81, // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES participates in share checks.
    SHARE_READ_WRITE,
    null,
    OPEN_EXISTING,
    BACKUP_SEMANTICS | OPEN_REPARSE_POINT,
    null,
  );
  if (isInvalidHandle(parent)) throw nativeError("Open daemon lock directory");
  let handle: NativePtr | undefined;
  let parentCloseAttempted = false;
  try {
    assertHandlePath(parent, directory, true);
    const path = join(directory, "daemon.lock");
    const current = openRecord(path, OPEN_EXISTING);
    const owner = Buffer.from(ownerText);
    if (isInvalidHandle(current)) {
      if (win32Ffi().getLastError() !== 2) throw nativeError("Open existing daemon lock");
      if (!(await endpointAbsent())) throw new Error("The daemon endpoint is not confirmed absent.");
      assertHandlePath(parent, directory, true);
      const stagedPath = join(directory, "daemon.lock.stage-" + randomUUID());
      const staged = openRecord(stagedPath, CREATE_NEW);
      if (isInvalidHandle(staged)) throw nativeError("Create staged daemon lock");
      handle = staged;
      assertHandlePath(staged, stagedPath, false);
      let publishing = false;
      try {
        writeOwner(staged, owner);
        assertHandlePath(parent, directory, true);
        publishing = true;
        publishRecord(staged, path);
      } catch (error) {
        if (
          !publishing ||
          (error instanceof Win32Error && (error.win32Code === 80 || error.win32Code === 183))
        ) {
          try {
            assertHandlePath(staged, stagedPath, false);
            markRecordForRemoval(staged);
          } catch (cleanup) {
            throw new AggregateError([error, cleanup], "Staged daemon lock cleanup unconfirmed");
          }
        }
        throw error;
      }
      assertHandlePath(parent, directory, true);
      if (assertHandlePath(staged, path, false) !== owner.length)
        throw new Error("The published daemon lock size changed.");
    } else {
      handle = current;
      const length = assertHandlePath(current, path, false);
      const raw = readOwner(current, length);
      const old = priorOwner(raw);
      if ((old.pid !== undefined && !confirmDeadPid(old.pid)) || !(await endpointAbsent()))
        throw new Error("The original daemon lock cannot be safely recovered.");
      assertHandlePath(parent, directory, true);
      const confirmed = assertHandlePath(current, path, false);
      if (confirmed !== length || !readOwner(current, confirmed).equals(raw))
        throw new Error("The original daemon lock changed during recovery.");
      if (!old.complete && !allowUnknownOwner) throw new WindowsDaemonLockRecoveryRequired();
      preserveOwner(directory, raw);
      writeOwner(current, owner);
      if (assertHandlePath(current, path, false) !== owner.length)
        throw new Error("The recovered daemon lock size changed.");
    }
    // This runs before returning the sole native lock owner, including on close failure.
    parentCloseAttempted = true;
    close(parent);
  } catch (error) {
    const failures = [error];
    for (const resource of [handle, parentCloseAttempted ? undefined : parent]) {
      if (resource === undefined) continue;
      try {
        close(resource);
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Daemon lock closure unconfirmed");
    throw error;
  }
  return retainedLock(handle);
}
