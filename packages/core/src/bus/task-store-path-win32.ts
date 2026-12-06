/** Inspect the original Windows task-store path without following static reparse points. */
import { lstatSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, normalize, parse, toNamespacedPath } from "node:path";
import { Win32Error, win32Ffi } from "../sandbox/win32-ffi.js";

function nativePath(path: string): string {
  // Node's toNamespacedPath removes the trailing slash from an already
  // namespaced drive root; preserve explicitly namespaced input verbatim.
  return /^\\\\\?\\/u.test(path) ? path : toNamespacedPath(path);
}

function checkedAttributes(path: string, directory: boolean): void {
  const api = win32Ffi();
  const attributes = api.getFileAttributesW(nativePath(path));
  if (attributes === 0xffff_ffff)
    throw new Error("Task store cannot verify Windows path attributes", {
      cause: new Win32Error("GetFileAttributesW", api.getLastError()),
    });
  if ((attributes & 0x400) !== 0 || ((attributes & 0x10) !== 0) !== directory)
    throw new Error("Task store path contains a reparse point or changed object type");
}

function assertUnambiguousPath(path: string): void {
  const spelling = (value: string): string => value.replaceAll("/", "\\").toLowerCase();
  if (path.includes("\0") || spelling(normalize(path)) !== spelling(path))
    throw new Error("Task store requires a normalized absolute Windows path");
  if (/^\\\\\.\\/u.test(path)) throw new Error("Task store does not support device paths");
  if (!/^\\\\\?\\/u.test(path)) {
    // The Win32 and extended namespaces interpret these names differently.
    // Never inspect one object while SQLite opens another.
    const components = path.slice(parse(path).root.length).split(/[\\/]/u);
    if (
      components.some(
        (part) =>
          part.includes(":") ||
          /[. ]$/u.test(part) ||
          /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:[. ]|$)/iu.test(part),
      )
    )
      throw new Error("Task store path contains an ambiguous Windows file name");
  }
}

function inspectDirectories(path: string, allowMissing: boolean): void {
  const spelling = (value: string): string => value.replaceAll("/", "\\").toLowerCase();
  // GetFileAttributesW cannot inspect an SMB share root. Treat the share selected
  // by the caller as the boundary, and inspect every component below that root.
  const uncRoot = /^(?:\\\\\?\\UNC\\|\\\\(?![?.]\\))[^\\]+\\[^\\]+(?:\\|$)/iu.exec(
    path.replaceAll("/", "\\"),
  )?.[0];
  const directoryKey = (value: string): string => spelling(value).replace(/\\+$/u, "");
  const directories: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    if (uncRoot !== undefined && directoryKey(at) === directoryKey(uncRoot)) break;
    directories.push(at);
    if (at === dirname(at)) break;
  }
  for (const at of directories.reverse()) {
    let facts: BigIntStats;
    try {
      facts = lstatSync(at, { bigint: true });
    } catch (cause) {
      if (allowMissing && cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
        // Confirm the missing name natively: an existing dangling reparse point
        // must never be mistaken for a first-install directory.
        const api = win32Ffi();
        const attributes = api.getFileAttributesW(nativePath(at));
        if (attributes === 0xffff_ffff) {
          const code = api.getLastError();
          if (code === 2 || code === 3) return;
          throw new Error("Windows directory attributes cannot be verified", {
            cause: new Win32Error("GetFileAttributesW", code),
          });
        }
        throw new Error("Windows directory changed or is a reparse point", { cause });
      }
      throw new Error("Task store parent directory cannot be inspected", { cause });
    }
    if (!facts.isDirectory() || facts.isSymbolicLink())
      throw new Error("Task store parent contains a link or is not a directory");
    checkedAttributes(at, true);
  }
}

/** Check existing components including the intended directory before creating it. */
export function inspectWindowsStartupDirectory(path: string): void {
  assertUnambiguousPath(path);
  inspectDirectories(path, true);
}

export function inspectExistingWindowsDirectory(path: string): void {
  assertUnambiguousPath(path);
  inspectDirectories(path, false);
}

/** Returns the current file, if any. It does not open a SQLite connection. */
export function inspectWindowsTaskStorePath(path: string): BigIntStats | undefined {
  assertUnambiguousPath(path);
  inspectDirectories(dirname(path), false);
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (file !== undefined) {
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n)
      throw new Error("Task store database must be an ordinary file without other hard links");
    checkedAttributes(path, false);
  }
  return file;
}
