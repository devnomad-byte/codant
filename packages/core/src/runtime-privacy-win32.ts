/** Read-only runtime privacy; no sandbox token, ACL grant or permission mutation. */
import { realpathSync } from "node:fs";
import {
  allocPtrSlot,
  allocUint32,
  decodePtr,
  decodePtrAt,
  decodeUint8At,
  decodeUint16At,
  decodeUint32,
  decodeUint32At,
  isNullPtr,
  koffiFree,
  ptrAddress,
  sameSidAt,
  Win32Error,
  win32Ffi,
} from "./sandbox/win32-ffi.js";
import type { NativePtr, Win32Ffi } from "./sandbox/win32-ffi.js";
import type { GitSourceOwnerRules } from "./platform.js";

// This private identity is never an authorization result: it only records that
// this module's own logical refusal released every original native resource.
class RuntimePrivacyRejection extends Error {}
const closedRejections = new WeakSet<Error>();
const closedPrivateRejections = new WeakSet<Error>();
export function isClosedWindowsPrivacyRejection(error: unknown): boolean {
  return error instanceof Error && closedRejections.has(error);
}
export function isClosedWindowsPrivateRejection(error: unknown): error is Error {
  return error instanceof Error && closedPrivateRejections.has(error);
}

function sidLength(pointer: NativePtr, offset: number, available: number): number {
  if (available < 8 || decodeUint8At(pointer, offset) !== 1) {
    throw new RuntimePrivacyRejection("Runtime privacy: invalid SID header");
  }
  const count = decodeUint8At(pointer, offset + 1);
  const length = 8 + 4 * count;
  if (count > 15 || length > available)
    throw new RuntimePrivacyRejection("Runtime privacy: truncated SID");
  return length;
}

function systemOrAdministrators(pointer: NativePtr, offset: number): boolean {
  for (let index = 0; index < 5; index += 1) {
    if (decodeUint8At(pointer, offset + 2 + index) !== 0) return false;
  }
  if (decodeUint8At(pointer, offset + 7) !== 5) return false;
  const count = decodeUint8At(pointer, offset + 1);
  return (
    (count === 1 && decodeUint32At(pointer, offset + 8) === 18) ||
    (count === 2 &&
      decodeUint32At(pointer, offset + 8) === 32 &&
      decodeUint32At(pointer, offset + 12) === 544)
  );
}

function ownerRights(pointer: NativePtr, offset: number): boolean {
  if (decodeUint8At(pointer, offset + 1) !== 1) return false;
  for (let index = 0; index < 5; index += 1)
    if (decodeUint8At(pointer, offset + 2 + index) !== 0) return false;
  return decodeUint8At(pointer, offset + 7) === 3 && decodeUint32At(pointer, offset + 8) === 4;
}

function trustedInstaller(pointer: NativePtr, offset: number): boolean {
  // Windows Resource Protection service SID, documented by Microsoft.
  const words = [80, 956008885, 3418522649, 1831038044, 1853292631, 2271478464];
  if (decodeUint8At(pointer, offset + 1) !== words.length) return false;
  for (let index = 0; index < 5; index += 1)
    if (decodeUint8At(pointer, offset + 2 + index) !== 0) return false;
  return (
    decodeUint8At(pointer, offset + 7) === 5 &&
    words.every((word, index) => decodeUint32At(pointer, offset + 8 + index * 4) === word)
  );
}

export function localVolumeRoot(path: string, api: Win32Ffi): boolean {
  if (path.length !== 3 || !/^[a-z]:\\$/iu.test(path)) return false;
  // A DOS drive letter alone may be SUBST or a network mapping. Require its
  // current device target to equal the actual volume GUID's local root target.
  const currentDevice = (device: string): string | undefined => {
    const output = Buffer.alloc(2048 * 2, 0xff);
    const length = api.queryDosDeviceW(device, output, 2048);
    if (!Number.isInteger(length) || length < 3 || length > 2048) return undefined;
    const mappings = output.subarray(0, length * 2).toString("utf16le");
    if (!mappings.endsWith("\0\0")) return undefined;
    // Later strings are undeleted prior mappings, never evidence of the current root.
    const current = mappings.slice(0, mappings.indexOf("\0"));
    return /^\\Device\\HarddiskVolume[0-9]+/u.exec(current)?.[0] === current ? current : undefined;
  };
  const drive = currentDevice(path.slice(0, 2));
  if (drive === undefined) return false;
  const volume = Buffer.alloc(50 * 2, 0xff);
  if (api.getVolumeNameForVolumeMountPointW(path, volume, 50) === 0) return false;
  const name = volume.toString("utf16le");
  if (
    !/^\\\\\?\\Volume\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}\\\0$/iu.test(
      name,
    ) ||
    drive !== currentDevice(name.slice(4, -2))
  )
    return false;
  try {
    return realpathSync.native(path) === path && drive === currentDevice(path.slice(0, 2));
  } catch {
    return false;
  }
}

function checkDacl(
  acl: NativePtr,
  user: NativePtr,
  directory: boolean,
  integrity?: "entry" | "ancestor",
  volumeRoot = false,
): void {
  const revision = decodeUint8At(acl, 0);
  const size = decodeUint16At(acl, 2);
  const count = decodeUint16At(acl, 4);
  if (
    (revision !== 2 && revision !== 4) ||
    decodeUint8At(acl, 1) !== 0 ||
    decodeUint16At(acl, 6) !== 0 ||
    size < 8 ||
    count === 0 ||
    count > 128
  )
    throw new RuntimePrivacyRejection("Runtime privacy: missing or invalid DACL");
  let offset = 8;
  for (let index = 0; index < count; index += 1) {
    if (offset + 4 > size)
      throw new RuntimePrivacyRejection("Runtime privacy: truncated ACE header");
    const type = decodeUint8At(acl, offset);
    const flags = decodeUint8At(acl, offset + 1);
    const length = decodeUint16At(acl, offset + 2);
    if (
      (type !== 0 && type !== 1) ||
      (flags & ~0x1f) !== 0 ||
      length < 16 ||
      length % 4 !== 0 ||
      offset + length > size
    )
      throw new RuntimePrivacyRejection("Runtime privacy: unsupported or malformed ACE");
    if (sidLength(acl, offset + 8, length - 8) !== length - 8) {
      throw new RuntimePrivacyRejection("Runtime privacy: unexpected ACE body");
    }
    const rights = decodeUint32At(acl, offset + 4);
    if ((rights & ~0xf01f01ff) !== 0)
      throw new RuntimePrivacyRejection("Runtime privacy: unknown ACE rights");
    const trusted =
      sameSidAt(acl, offset + 8, user, 0) ||
      systemOrAdministrators(acl, offset + 8) ||
      // checkWindowsOwner already verified this object's owner in the same descriptor.
      // Inheritance does not prove who will own a future private child.
      (directory && integrity === "ancestor" && ownerRights(acl, offset + 8)) ||
      (integrity !== undefined && trustedInstaller(acl, offset + 8));
    const applies =
      (flags & 8) === 0 || (integrity === undefined && directory && (flags & 3) !== 0);
    // Each installed object is checked separately. Ancestors must prevent replacing
    // existing children; creating an unrelated sibling is not an integrity grant.
    let forbidden =
      integrity === "ancestor" ? 0x500d0040 : integrity === "entry" ? 0x500d0156 : 0xd00d0157;
    // The actual volume root cannot itself be unlinked or renamed. Its child
    // deletion, ACL/owner mutation and generic write/all grants remain forbidden.
    if (integrity === "ancestor" && volumeRoot) forbidden &= ~0x10000;
    // Denies never subtract another Allow; inheritance can expose a future secret file.
    if (type === 0 && applies && !trusted && (rights & forbidden) !== 0) {
      throw new RuntimePrivacyRejection(
        "Runtime privacy: DACL grants sensitive access to another identity",
      );
    }
    offset += length;
  }
  if (offset > size) throw new RuntimePrivacyRejection("Runtime privacy: invalid DACL extent");
}

export function assertWindowsRuntimePrivacy(path: string, directory: boolean): void {
  checkWindowsOwner(path, directory, true);
}

/** Read-only: allow sandbox RX without allowing it to replace the trusted helper. */
export function assertWindowsInstallationIntegrity(
  path: string,
  directory: boolean,
  ancestor = false,
): void {
  checkWindowsOwner(path, directory, true, undefined, ancestor ? "ancestor" : "entry");
}

export function assertWindowsSourceOwnership(
  path: string,
  directory: boolean,
  rules: GitSourceOwnerRules,
): void {
  checkWindowsOwner(path, directory, false, rules);
}

function checkWindowsOwner(
  path: string,
  directory: boolean,
  privacy: boolean,
  rules?: GitSourceOwnerRules,
  integrity?: "entry" | "ancestor",
): void {
  if (
    !privacy &&
    rules?.windows &&
    rules.home !== undefined &&
    path.length < 260 &&
    rules.home.length < 260 &&
    path.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) ===
      rules.home.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  )
    return;
  const api = win32Ffi();
  const failures: unknown[] = [];
  let primaryFailure = false;
  const releases: Array<() => void> = [];
  const slot = (integer = false): NativePtr => {
    const pointer = integer ? allocUint32() : allocPtrSlot();
    if (isNullPtr(pointer)) throw new Error("Runtime privacy: native allocation failed");
    releases.push(() => koffiFree(pointer));
    return pointer;
  };
  const ownHandle = (handle: NativePtr, label: string): void => {
    releases.push(() => {
      if (api.closeHandle(handle) === 0)
        throw new Win32Error("CloseHandle", api.getLastError(), label);
    });
  };
  try {
    const attributes = api.getFileAttributesW(path);
    if (attributes === 0xffff_ffff) throw new Win32Error("GetFileAttributesW", api.getLastError());
    if ((attributes & 0x400) !== 0 || ((attributes & 0x10) !== 0) !== directory) {
      throw new RuntimePrivacyRejection("Runtime privacy: reparse point or changed object type");
    }
    const processHandle = api.openProcess(0x0400, 0, process.pid);
    if (isNullPtr(processHandle)) throw new Win32Error("OpenProcess", api.getLastError());
    ownHandle(processHandle, "runtime privacy process");
    const tokenSlot = slot();
    const opened = api.openProcessToken(processHandle, 8, tokenSlot);
    const openError = opened === 0 ? api.getLastError() : 0;
    const token = decodePtr(tokenSlot);
    if (token !== null) ownHandle(token, "runtime privacy token");
    if (opened === 0) throw new Win32Error("OpenProcessToken", openError);
    if (token === null) throw new Error("Runtime privacy: missing current user token");
    const needed = slot(true);
    const sized = api.getTokenInformation(token, 1, null, 0, needed);
    const sizeError = api.getLastError();
    const length = decodeUint32(needed);
    if (sized !== 0 || sizeError !== 122 || length < 24 || length > 84) {
      throw new RuntimePrivacyRejection("Runtime privacy: invalid TokenUser size response");
    }
    const information = Buffer.alloc(length);
    if (api.getTokenInformation(token, 1, information, length, needed) === 0) {
      throw new Win32Error("GetTokenInformation", api.getLastError());
    }
    const returned = decodeUint32(needed);
    if (returned < 24 || returned > length)
      throw new RuntimePrivacyRejection("Runtime privacy: truncated TokenUser");
    const user = decodePtrAt(information, 0);
    if (user === null) throw new RuntimePrivacyRejection("Runtime privacy: missing TokenUser SID");
    const displacement = ptrAddress(user) - ptrAddress(information);
    if (displacement < 16n || displacement > BigInt(returned - 8)) {
      throw new RuntimePrivacyRejection(
        "Runtime privacy: TokenUser SID outside its original buffer",
      );
    }
    sidLength(user, 0, returned - Number(displacement));
    if (api.isValidSid(user) === 0)
      throw new RuntimePrivacyRejection("Runtime privacy: invalid TokenUser SID");
    const ownerSlot = slot();
    const groupSlot = slot();
    const daclSlot = slot();
    const saclSlot = slot();
    const descriptorSlot = slot();
    const code = api.getNamedSecurityInfoW(
      path,
      1,
      privacy ? 5 : 1,
      ownerSlot,
      groupSlot,
      daclSlot,
      saclSlot,
      descriptorSlot,
    );
    const descriptor = decodePtr(descriptorSlot);
    if (descriptor !== null)
      releases.push(() => {
        if (!isNullPtr(api.localFree(descriptor)))
          throw new Win32Error("LocalFree", api.getLastError(), "runtime privacy descriptor");
      });
    if (code !== 0) throw new Win32Error("GetNamedSecurityInfoW", code);
    const owner = decodePtr(ownerSlot);
    const acl = decodePtr(daclSlot);
    if (descriptor === null)
      throw new Error("Runtime privacy: missing original security descriptor");
    if (owner === null || (privacy && acl === null))
      throw new RuntimePrivacyRejection("Runtime privacy: missing original owner or required DACL");
    sidLength(owner, 0, 68);
    if (api.isValidSid(owner) === 0)
      throw new RuntimePrivacyRejection("Runtime privacy: invalid original owner SID");
    let owned =
      sameSidAt(owner, 0, user, 0) ||
      (integrity !== undefined && (systemOrAdministrators(owner, 0) || trustedInstaller(owner, 0)));
    if (
      !owned &&
      !privacy &&
      rules?.windows &&
      decodeUint8At(owner, 1) === 2 &&
      decodeUint8At(owner, 2) === 0 &&
      decodeUint8At(owner, 3) === 0 &&
      decodeUint8At(owner, 4) === 0 &&
      decodeUint8At(owner, 5) === 0 &&
      decodeUint8At(owner, 6) === 0 &&
      decodeUint8At(owner, 7) === 5 &&
      decodeUint32At(owner, 8) === 32 &&
      decodeUint32At(owner, 12) === 544
    ) {
      const membership = slot(true);
      owned =
        api.checkTokenMembership(null, owner, membership) !== 0 && decodeUint32(membership) !== 0;
      if (!owned && rules.windows === "linked") {
        const elevation = Buffer.alloc(4);
        if (
          api.getTokenInformation(token, 18, elevation, 4, needed) !== 0 &&
          decodeUint32(needed) === 4 &&
          elevation.readUInt32LE(0) === 3
        ) {
          const linkedInfo = Buffer.alloc(8);
          const linkedRead = api.getTokenInformation(token, 19, linkedInfo, 8, needed);
          const linked = decodePtrAt(linkedInfo, 0);
          if (linked !== null) ownHandle(linked, "git source linked token");
          if (linkedRead !== 0 && decodeUint32(needed) === 8 && linked !== null)
            owned =
              api.checkTokenMembership(linked, owner, membership) !== 0 &&
              decodeUint32(membership) !== 0;
        }
      }
    }
    if (!owned)
      throw new RuntimePrivacyRejection(
        privacy
          ? "Runtime privacy: original object belongs to another user"
          : "Git source ownership: original object belongs to another identity",
      );
    if (privacy && acl !== null)
      checkDacl(
        acl,
        user,
        directory,
        integrity,
        directory && integrity === "ancestor" && localVolumeRoot(path, api),
      );
    // The borrowed SID points into this Buffer; consume it after all native comparisons.
    if (decodePtrAt(information, 0) !== user)
      throw new RuntimePrivacyRejection("Runtime privacy: TokenUser changed");
  } catch (error) {
    primaryFailure = true;
    failures.push(error);
  } finally {
    for (const release of releases.reverse()) {
      try {
        release();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) {
    const failure = failures[0];
    if (primaryFailure && privacy && failure instanceof RuntimePrivacyRejection) {
      if (integrity === undefined) closedPrivateRejections.add(failure);
      else closedRejections.add(failure);
    }
    throw failure;
  }
  if (failures.length > 1)
    throw new AggregateError(failures, "Runtime privacy check or resource release failed", {
      cause: failures[0],
    });
}
