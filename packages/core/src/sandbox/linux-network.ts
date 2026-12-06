/** Fixed installed sidecar resolution; native-launch owns the versioned lifecycle gate. */
import { realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { linuxInstalledHomePin } from "./linux-installed-home.js";
import {
  inspectLinuxNativeArtifact,
  LinuxInstallationOverlapError,
  requireLinuxNetworkArch,
  requireNativeDirectory,
  type LinuxNativeArtifact,
} from "./linux-network-artifact.js";

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/** Fixed installation location; no helper file is read or started. */
export function installedLinuxNetworkDirectory(): string {
  if (process.platform !== "linux") throw new Error("Linux网络helper不能在此平台启用");
  const arch = requireLinuxNetworkArch(process.arch);
  const modulePath = fileURLToPath(import.meta.url);
  const bundled = process.versions["bun"] !== undefined && modulePath.startsWith("/$bunfs/");
  const installation = bundled
    ? dirname(realpathSync.native(process.execPath))
    : realpathSync.native(join(dirname(modulePath), ".."));
  return join(installation, "native", "linux-" + arch);
}
/** The separately licensed bubblewrap executable is next to the native helper. */
export function installedLinuxBwrapPath(): string {
  const arch = requireLinuxNetworkArch(process.arch);
  return join(dirname(installedLinuxNetworkDirectory()), `bubblewrap-linux-${arch}`, "bwrap");
}
/** No caller path, environment override, PATH lookup, cargo or replacement. */
export function openInstalledLinuxNetwork(
  workspaceRoot: string,
  executionPaths: readonly string[] = [],
): LinuxNativeArtifact {
  const arch = requireLinuxNetworkArch(process.arch);
  const directory = requireNativeDirectory(installedLinuxNetworkDirectory());
  const workspace = realpathSync.native(workspaceRoot);
  const cwd = realpathSync.native(process.cwd());
  if (inside(workspace, directory)) throw new LinuxInstallationOverlapError("workspace", "helper");
  if (!inside(cwd, directory)) return inspectLinuxNativeArtifact(directory, arch);
  const pin = linuxInstalledHomePin(cwd, directory, "helper", workspace, executionPaths);
  if (!pin) throw new LinuxInstallationOverlapError("process", "helper");
  return inspectLinuxNativeArtifact(directory, arch, pin);
}
