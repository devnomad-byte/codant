import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { parse, resolve } from "node:path";
import { inspectExistingWindowsDirectory } from "../bus/task-store-path-win32.js";
import { localVolumeRoot } from "../runtime-privacy-win32.js";
import { win32Ffi } from "../sandbox/win32-ffi.js";

function identity(path: string): string | undefined {
  const dir = lstatSync(path, { bigint: true });
  if (
    !dir.isDirectory() ||
    dir.isSymbolicLink() ||
    dir.dev <= 0n ||
    dir.ino <= 0n ||
    dir.birthtimeNs <= 0n
  )
    return undefined;
  return [dir.dev, dir.ino, dir.birthtimeNs].join(":");
}

function shareableDirectory(path: string): string | undefined {
  if (!localVolumeRoot(parse(path).root.toUpperCase(), win32Ffi())) return undefined;
  inspectExistingWindowsDirectory(path);
  const before = identity(path);
  if (before === undefined) return undefined;
  const resolved = realpathSync.native(path);
  const folded = resolved.toLowerCase();
  if (folded !== path.toLowerCase() || identity(resolved) !== before) return undefined;
  inspectExistingWindowsDirectory(path);
  if (identity(path) !== before) return undefined;
  return JSON.stringify([folded, before]);
}

function bucket(version: "v2" | "v3", path: string, identity = path): string {
  const base = path.toLowerCase().split(/[\\/]/).filter(Boolean).at(-1) ?? "project";
  const slug = base.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 24) || "project";
  return version + "-" + slug + "-" + createHash("sha256").update(identity).digest("hex");
}

export function exactProjectScope(workspaceRoot: string): string {
  return bucket("v2", resolve(workspaceRoot));
}

/** Explicit saves use the verified bucket. Reads also retain this exact spelling's v2 bucket. */
export function projectMemoryScopes(
  workspaceRoot: string,
): readonly [current: string, exactV2?: string] {
  const path = resolve(workspaceRoot);
  const exact = bucket("v2", path);
  // Other hosts have no persistent directory identity proof here.
  if (process.platform !== "win32" || !/^[a-z]:[\\/]/iu.test(workspaceRoot)) return [exact];
  try {
    const verified = shareableDirectory(path);
    if (verified !== undefined) return [bucket("v3", path, verified), exact];
  } catch {
    // The old exact path remains available when the filesystem cannot prove a shared identity.
  }
  return [exact];
}
