import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { LinuxInstallationOverlapError } from "./linux-network-artifact.js";

declare const __CODANT_LINUX_NETWORK_SHA256__: string | null;
declare const __CODANT_STANDALONE__: boolean;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function overlap(a: string, b: string): boolean {
  return inside(a, b) || inside(b, a);
}

function mountPath(field: string): string {
  const path = field.replace(/\\(040|011|012|134)/gu, (_, value: string) =>
    String.fromCharCode(Number.parseInt(value, 8)),
  );
  if (!isAbsolute(path)) throw new Error("Linux 安装目录挂载视图不明确");
  return path;
}

function assertNoMountAlias(
  version: string,
  paths: readonly string[],
  artifact: "bubblewrap" | "helper",
): void {
  const mounts = readFileSync("/proc/self/mountinfo", "utf8")
    .trimEnd()
    .split("\n")
    .map((row) => {
      const fields = row.split(" ");
      const device = fields[2];
      const root = fields[3];
      const point = fields[4];
      const boundary = fields.indexOf("-", 6);
      const type = fields[boundary + 1];
      if (boundary === -1 || !device || !/^\d+:\d+$/u.test(device) || !root || !point || !type)
        throw new Error("Linux 安装目录挂载视图不明确");
      return { device, root: mountPath(root), point: mountPath(point), type };
    });
  const project = (path: string) => {
    const ancestors = mounts.filter((m) => inside(m.point, path));
    const points = new Set(ancestors.map((m) => m.point));
    // A stacked ancestor can hide a deeper mount from pathname lookup.
    if (points.size !== ancestors.length) throw new Error("Linux 安装目录挂载视图不明确");
    const mount = ancestors.sort((a, b) => b.point.length - a.point.length)[0];
    if (!mount) throw new Error("Linux 安装目录挂载视图不明确");
    return { ...mount, root: join(mount.root, relative(mount.point, path)) };
  };
  const known = /^(ext[234]|xfs|btrfs|f2fs|tmpfs|ramfs)$/u;
  const installed = project(version);
  if (!known.test(installed.type) || mounts.some((m) => inside(version, m.point)))
    throw new Error("Linux 安装目录挂载边界不能确认");
  for (const path of paths) {
    for (const mapping of [project(path), ...mounts.filter((m) => inside(path, m.point))]) {
      if (!known.test(mapping.type)) throw new Error("Linux 工作区挂载边界不能确认");
      if (mapping.device === installed.device && overlap(mapping.root, installed.root))
        throw new LinuxInstallationOverlapError("workspace", artifact);
    }
  }
}

/** Only the original installed release may resolve its own sidecar below daemon HOME. */
export function linuxInstalledHomePin(
  cwd: string,
  candidate: string,
  artifact: "bubblewrap" | "helper",
  workspace: string,
  executionPaths: readonly string[],
): string | undefined {
  if (
    typeof __CODANT_STANDALONE__ === "undefined" ||
    !__CODANT_STANDALONE__ ||
    process.versions["bun"] === undefined ||
    typeof __CODANT_LINUX_NETWORK_SHA256__ !== "string" ||
    !/^[a-f0-9]{64}$/u.test(__CODANT_LINUX_NETWORK_SHA256__)
  )
    return undefined;
  const configuredHome = process.env["HOME"];
  const uid = process.getuid?.();
  if (!configuredHome || !isAbsolute(configuredHome) || uid === undefined) return undefined;
  const home = realpathSync.native(configuredHome);
  if (cwd !== home || home === "/" || lstatSync(home).uid !== uid) return undefined;
  const executable = process.execPath;
  const version = dirname(executable);
  if (
    basename(executable) !== "codant" ||
    dirname(version) !== join(home, ".local", "share", "codant", "versions") ||
    !/^[a-f0-9]{32}$/u.test(basename(version)) ||
    realpathSync.native(executable) !== executable
  )
    return undefined;
  const expected =
    artifact === "bubblewrap"
      ? join(version, "native", `bubblewrap-linux-${process.arch}`, "bwrap")
      : join(version, "native", `linux-${process.arch}`);
  if (candidate !== expected || realpathSync.native(candidate) !== candidate) return undefined;
  for (const original of [executable, candidate]) {
    for (let at = original; at !== dirname(home); at = dirname(at)) {
      const stat = lstatSync(at);
      if (
        (stat.mode & 0o022) !== 0 ||
        (stat.uid !== 0 && stat.uid !== uid) ||
        (at === original && (original === executable || artifact === "bubblewrap")
          ? !stat.isFile() || stat.nlink !== 1
          : !stat.isDirectory())
      )
        return undefined;
    }
  }
  const paths = [workspace, ...executionPaths.map((path) => realpathSync.native(path))];
  try {
    paths.push(realpathSync.native("/dev/shm"));
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ENOENT") throw cause;
  }
  if (paths.some((path) => overlap(path, version)))
    throw new LinuxInstallationOverlapError("workspace", artifact);
  assertNoMountAlias(version, [...new Set(paths)], artifact);
  return __CODANT_LINUX_NETWORK_SHA256__;
}
