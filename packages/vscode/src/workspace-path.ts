import { isAbsolute, parse, resolve, sep } from "node:path";

function workspacePathKey(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  if (sep === "\\" && parse(path).root.length === 1) return undefined;
  const absolute = resolve(path);
  // Windows can enable case sensitivity per directory. Only the drive letter is interchangeable.
  return sep === "\\"
    ? absolute.replace(/^[A-Z](?=:\\)/u, (drive) => drive.toLowerCase())
    : absolute;
}

export function matchesWorkspacePath(
  root: string,
  candidate: string,
  match: "exact" | "within",
): boolean {
  const base = workspacePathKey(root);
  const path = workspacePathKey(candidate);
  if (base === undefined || path === undefined) return false;
  return (
    base === path || (match === "within" && path.startsWith(base.endsWith(sep) ? base : base + sep))
  );
}
