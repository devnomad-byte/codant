import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface ReadBoundary {
  readonly logicalRoot: string;
  readonly realRoot: string;
}

export async function readBoundary(root: string): Promise<ReadBoundary> {
  const logicalRoot = resolve(root);
  return { logicalRoot, realRoot: await realpath(logicalRoot) };
}

export function contains(root: string, path: string, allowRoot: boolean): boolean {
  const rel = relative(root, path);
  if (rel === "") return allowRoot;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Keep one authorized root per operation; canonical targets prevent link traversal (N03). */
export async function safeResolve(
  boundary: ReadBoundary,
  path: string,
  allowRoot = false,
): Promise<string | undefined> {
  const abs = resolve(boundary.logicalRoot, path);
  if (!contains(boundary.logicalRoot, abs, allowRoot)) return undefined;
  const target = await realpath(abs);
  return contains(boundary.realRoot, target, allowRoot) ? target : undefined;
}
