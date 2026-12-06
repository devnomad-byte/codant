/** Read-only inventory. No setup, native probe, directory creation or command execution. */
import { existsSync, realpathSync } from "node:fs";
import { dataRoot } from "../platform.js";
import type { SandboxMode } from "./linux-sandbox.js";
import { findInstalledBwrap, isWsl1 } from "./linux-sandbox.js";
import { SandboxMetadataLayout } from "./metadata-layout.js";
import { inspectBwrapPath } from "./linux-native-launch.js";
import { installedLinuxNetworkDirectory, openInstalledLinuxNetwork } from "./linux-network.js";
import {
  LINUX_NETWORK_VERSION,
  LinuxInstallationOverlapError,
  LinuxNativeCloseError,
} from "./linux-network-artifact.js";
import { MACOS_PATH_TO_SEATBELT_EXECUTABLE } from "./macos-sandbox.js";
import { hasMacosTreeInstallation } from "./macos-tree-launch.js";
import { macosTreeDirectory, openInstalledMacosTree } from "./macos-tree-artifact.js";
import {
  inspectWindowsNativeInstallation,
  windowsNativeDirectory,
  WINDOWS_NATIVE_VERSION,
} from "./windows-native-artifact.js";

export interface SandboxInstallation {
  platform: NodeJS.Platform;
  available: boolean;
  detail: string;
  installationDirectory: string | null;
  helper: {
    state: "verified" | "missing" | "unavailable" | "unknown";
    version: string | null;
    reason: string;
  };
  layout: { state: "inspected" | "rejected" | "unknown"; reason: string };
  setup: { state: "required" | "configured" | "not_required" | "unknown"; reason: string };
  treeClosure: "native_required" | "unavailable" | "unknown";
  nativeVerification: "not_verified";
  /** Internal diagnosis, deliberately excluded from the public RPC response. */
  linuxOverlap?: "workspace" | "process";
  windowsWorkspaceOverlap?: true;
}
/** Fixed location only. Listing this directory never verifies binaries or executes a probe. */
export function sandboxInstallationDirectory(): string | null {
  if (process.platform === "linux") return installedLinuxNetworkDirectory();
  if (process.platform === "win32") return windowsNativeDirectory();
  return process.platform === "darwin"
    ? hasMacosTreeInstallation()
      ? macosTreeDirectory()
      : "/usr/bin"
    : null;
}
export function inspectSandboxInstallation(options: {
  workspaceRoot: string;
  mode: SandboxMode;
  dataDirectory?: string;
}): SandboxInstallation {
  const result: SandboxInstallation = {
    platform: process.platform,
    available: false,
    detail: "只读安装与布局信息；未执行原生验收。",
    installationDirectory: null,
    helper: { state: "unknown", version: null, reason: "platform_unavailable" },
    layout: { state: "unknown", reason: "not_inspected" },
    setup: { state: "not_required", reason: "no_privileged_setup" },
    treeClosure: "unknown",
    nativeVerification: "not_verified",
  };
  try {
    const root = realpathSync.native(options.workspaceRoot);
    const layout = new SandboxMetadataLayout(root);
    layout.assertCurrent();
    if (
      process.platform === "linux" &&
      options.mode === "workspace-write" &&
      layout.linkedProtectedNames.length
    )
      throw new Error("Protected Linux symlink names cannot establish a writable layout");
    result.layout = { state: "inspected", reason: "canonical_metadata_inspected" };
    if (process.platform === "win32") {
      const inspection = inspectWindowsNativeInstallation(root, dataRoot(options.dataDirectory));
      result.detail = inspection.detail;
      result.helper = {
        state: inspection.helper === "invalid" ? "unavailable" : inspection.helper,
        version: WINDOWS_NATIVE_VERSION,
        reason: inspection.detail,
      };
      result.setup = {
        state:
          inspection.setup === "missing"
            ? "required"
            : inspection.setup === "invalid"
              ? "unknown"
              : "configured",
        reason: inspection.detail,
      };
      result.treeClosure = "native_required";
      if (inspection.workspaceOverlap) result.windowsWorkspaceOverlap = true;
      if (inspection.helper === "verified") result.installationDirectory = windowsNativeDirectory();
      result.available = inspection.helper === "verified" && inspection.setup === "configured";
    } else if (process.platform === "linux") {
      result.treeClosure = "native_required";
      if (isWsl1()) {
        result.helper = { state: "unavailable", version: LINUX_NETWORK_VERSION, reason: "wsl1" };
        return result;
      }
      const bwrap = findInstalledBwrap(root);
      if (!bwrap) {
        result.helper = {
          state: "missing",
          version: LINUX_NETWORK_VERSION,
          reason: "bwrap_missing",
        };
        return result;
      }
      try {
        inspectBwrapPath(bwrap, root);
      } catch (cause) {
        if (cause instanceof LinuxNativeCloseError) throw cause;
        if (cause instanceof LinuxInstallationOverlapError) result.linuxOverlap = cause.scope;
        result.helper = {
          state: "unavailable",
          version: LINUX_NETWORK_VERSION,
          reason:
            cause instanceof Error
              ? cause.message.replace(/[\u0000-\u001f]/gu, " ").slice(0, 512)
              : "bubblewrap 身份不可确认",
        };
        return result;
      }
      const artifact = openInstalledLinuxNetwork(root);
      result.installationDirectory = artifact.directory;
      artifact.close();
      result.helper = {
        state: "verified",
        version: artifact.manifest.version,
        reason: "original_artifact_verified",
      };
      result.available = true;
    } else if (process.platform === "darwin") {
      result.treeClosure = "unavailable";
      const present = existsSync(MACOS_PATH_TO_SEATBELT_EXECUTABLE);
      result.helper = {
        state: present ? "verified" : "missing",
        version: null,
        reason: present ? "system_seatbelt_present_tree_unavailable" : "seatbelt_missing",
      };
      result.installationDirectory = present ? "/usr/bin" : null;
      result.available = present;
      if (present && hasMacosTreeInstallation()) {
        result.available = false;
        const artifact = openInstalledMacosTree(root);
        result.installationDirectory = macosTreeDirectory();
        artifact.close();
        result.treeClosure = "native_required";
        result.helper = {
          state: "verified",
          version: artifact.manifest.version,
          reason: "signed_macos_tree_installed_runtime_authorization_unverified",
        };
        result.detail =
          "增强助手文件与签名已核验；运行仍需macOS 27、ES系统授权和原身份接口。非root后代不支持setuid/setgid程序，原生能力尚未验证。";
        // Static installation inspection cannot grant an Endpoint Security client.
        result.setup = { state: "unknown", reason: "endpoint_security_runtime_not_probed" };
      }
    }
  } catch (cause) {
    // The caller receives the exact retry/retention capability on an uncertain close.
    if (cause instanceof LinuxNativeCloseError) throw cause;
    if (cause instanceof LinuxInstallationOverlapError) result.linuxOverlap = cause.scope;
    const absent = cause instanceof Error && "code" in cause && cause.code === "ENOENT";
    if (result.layout.state !== "inspected")
      result.layout = { state: "rejected", reason: "metadata_inspection_failed" };
    else
      result.helper = {
        state: absent ? "missing" : "unavailable",
        version: result.helper.version,
        reason: "artifact_inspection_failed",
      };
  }
  return result;
}
