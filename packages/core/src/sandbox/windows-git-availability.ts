import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, resolve, toNamespacedPath } from "node:path";

import {
  assertWindowsInstallationIntegrity,
  isClosedWindowsPrivacyRejection,
} from "../runtime-privacy-win32.js";
import { Win32Error, win32Ffi } from "./win32-ffi.js";

/** A definite refusal to use the fixed helper, never an authorization to use another Git. */
export class WindowsGitArtifactUnavailable extends Error {
  constructor(
    readonly reason: "missing" | "location" | "version",
    options?: ErrorOptions,
  ) {
    super("Windows Git辅助组件不可用或未通过核验", options);
  }
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function attributes(path: string, absent: boolean): void {
  const api = win32Ffi();
  const value = api.getFileAttributesW(toNamespacedPath(path));
  if (value === 0xffff_ffff) {
    const code = api.getLastError();
    if (absent && (code === 2 || code === 3)) return;
    throw new Error("Windows Git安装目录属性未确认", {
      cause: new Win32Error("GetFileAttributesW", code),
    });
  }
  if (absent || (value & 0x400) !== 0 || (value & 0x10) === 0)
    throw new Error("Windows Git安装目录已变化、含重解析点或不是目录");
}

export function sameWindowsGitDirectory(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.birthtimeNs === right.birthtimeNs
  );
}

/** Verify a resolved root as a directory without granting it helper trust. */
export function windowsGitDirectoryIdentity(path: string): BigIntStats {
  const info = lstatSync(path, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || info.ino === 0n)
    throw new Error("Windows Git目录身份未确认");
  attributes(path, false);
  return info;
}

function trustedDirectory(path: string, info: BigIntStats, ancestor: boolean): void {
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.ino === 0n ||
    realpathSync.native(path) !== path
  )
    throw new Error("Windows Git安装祖先身份未确认");
  attributes(path, false);
  try {
    assertWindowsInstallationIntegrity(path, true, ancestor);
  } catch (cause) {
    // Do not let the caller's existing privacy-rejection fallback swallow a
    // failed attempt to prove that an absent installation is safe to skip.
    if (isClosedWindowsPrivacyRejection(cause))
      throw new Error("Windows Git安装祖先未通过核验", { cause });
    throw cause;
  }
}

/** Inspect only the visible fixed path; unsupported namespaces remain unconfirmed. */
export function windowsGitDirectoryState(directory: string): "missing" | "present" | "unknown" {
  if (
    process.platform !== "win32" ||
    !isAbsolute(directory) ||
    resolve(directory) !== directory ||
    !/^[a-z]:\\/iu.test(directory) ||
    directory.includes("\0") ||
    directory
      .slice(3)
      .split("\\")
      .some((part) => part.includes(":") || /[. ]$/u.test(part))
  )
    return "unknown";
  const paths: string[] = [];
  for (let path = directory; ; path = dirname(path)) {
    paths.push(path);
    if (dirname(path) === path) break;
  }
  const verified: { path: string; info: BigIntStats; ancestor: boolean }[] = [];
  const recheck = (): void => {
    for (const previous of verified) {
      const current = lstatSync(previous.path, { bigint: true });
      trustedDirectory(previous.path, current, previous.ancestor);
      if (
        !sameWindowsGitDirectory(previous.info, current) ||
        previous.info.mtimeNs !== current.mtimeNs ||
        previous.info.ctimeNs !== current.ctimeNs
      )
        throw new Error("Windows Git安装祖先已变化");
    }
  };
  for (const path of paths.reverse()) {
    let info: BigIntStats;
    try {
      info = lstatSync(path, { bigint: true });
    } catch (cause) {
      // Only lstat's first absent component may be considered. Permission,
      // reparse, canonical-path and DACL failures are never absence evidence.
      if (!missing(cause)) throw cause;
      if (verified.length === 0) return "unknown";
      attributes(path, true);
      recheck();
      try {
        lstatSync(path, { bigint: true });
      } catch (again) {
        if (!missing(again)) throw again;
        attributes(path, true);
        return "missing";
      }
      throw new Error("Windows Git安装目录在检查期间出现");
    }
    const ancestor = path !== directory;
    trustedDirectory(path, info, ancestor);
    verified.push({ path, info, ancestor });
  }
  recheck();
  return "present";
}
