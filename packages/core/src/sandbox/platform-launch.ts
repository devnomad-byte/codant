import { WindowsGitReadScope } from "./windows-git-read-scope.js";
/** Read-only platform assembly. A ready description is not a native execution test. */
import { existsSync } from "node:fs";
import {
  buildBwrapArgs,
  findInstalledBwrap,
  isWsl1,
  shouldMaskWslInterop,
} from "./linux-sandbox.js";
import {
  buildSeatbeltCommandArgs,
  buildSeatbeltProfile,
  MACOS_PATH_TO_SEATBELT_EXECUTABLE,
} from "./macos-sandbox.js";
import type { SandboxedExecOptions, PlatformArgv } from "./execute.js";
import { SandboxNetworkBinding } from "./sandbox-network.js";
import { SandboxMetadataLayout } from "./metadata-layout.js";
import { inspectBwrapPath } from "./linux-native-launch.js";
import { LinuxNativeCloseError } from "./linux-network-artifact.js";
import { LinuxReadScope } from "./linux-read-scope.js";
import { MacosReadScope } from "./macos-read-scope.js";
import { hasMacosTreeInstallation } from "./macos-tree-launch.js";

export function resolvePlatformArgv(options: SandboxedExecOptions): PlatformArgv {
  const platform = options.platform ?? process.platform;
  const network = options.network;
  const readScope = options.readScope;
  if (readScope !== undefined) {
    if (
      !(
        (readScope instanceof LinuxReadScope && platform === "linux") ||
        (readScope instanceof MacosReadScope && platform === "darwin") ||
        (readScope instanceof WindowsGitReadScope && platform === "win32")
      ) ||
      options.mode !== "read-only" ||
      network !== undefined ||
      options.hookInput !== undefined ||
      typeof options.command === "string"
    )
      return {
        kind: "unavailable",
        reason: "metadata-isolation-unavailable",
        detail: "Git读取域必须来自当前平台原只读执行主体，不能附带网络或hook。",
      };
    readScope.assertCurrent();
  }
  if (
    options.proxyEnv !== undefined ||
    (network !== undefined && !(network instanceof SandboxNetworkBinding))
  )
    return {
      kind: "unavailable",
      reason: "network-isolation-unavailable",
      detail: "网络必须来自原可信运行时，环境变量不能授权。",
    };
  network?.assertCurrent();
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32")
    return {
      kind: "unavailable",
      reason: "unknown-platform",
      detail: `平台 ${platform} 无沙箱实现`,
    };
  let layout: SandboxMetadataLayout;
  try {
    layout =
      options.layout ?? new SandboxMetadataLayout(options.workspaceRoot, options.executionScope);
    layout.assertCurrent();
  } catch (cause) {
    if (cause instanceof LinuxNativeCloseError) throw cause;
    return {
      kind: "unavailable",
      reason: "metadata-isolation-unavailable",
      detail: `元数据布局不可确认：${cause instanceof Error ? cause.message : "unknown"}`,
    };
  }
  if (readScope instanceof WindowsGitReadScope)
    return { kind: "ready", file: "", args: [], native: "windows-git", layout };
  if (platform === "win32") return { kind: "ready", file: "", args: [], native: "win32", layout };
  const command =
    typeof options.command === "string" ? ["/bin/sh", "-c", options.command] : [...options.command];
  if (platform === "linux") {
    if (options.mode === "workspace-write" && layout.linkedProtectedNames.length)
      return {
        kind: "unavailable",
        reason: "metadata-isolation-unavailable",
        detail: "Linux 可写工作区的受保护元数据名称是符号链接，无法证明链接名称本身不可替换。",
      };
    if (isWsl1())
      return { kind: "unavailable", reason: "wsl1", detail: "WSL1 无法创建所需 namespace。" };
    let found: string | undefined;
    try {
      found = options.bwrapPath ?? findInstalledBwrap(options.workspaceRoot);
    } catch (cause) {
      return {
        kind: "unavailable",
        reason: "bwrap-missing",
        detail: cause instanceof Error ? cause.message : "bubblewrap 安装不可确认",
      };
    }
    if (!found)
      return {
        kind: "unavailable",
        reason: "bwrap-missing",
        detail: "未找到可信 bubblewrap 安装。",
      };
    let bwrap: string;
    try {
      bwrap = inspectBwrapPath(found, options.workspaceRoot, [
        options.cwd ?? options.workspaceRoot,
        ...(options.mode === "workspace-write"
          ? [...layout.writableRoots, ...(options.tempDir === undefined ? [] : [options.tempDir])]
          : []),
      ]);
    } catch (cause) {
      if (cause instanceof LinuxNativeCloseError) throw cause;
      return {
        kind: "unavailable",
        reason: "bwrap-missing",
        detail: cause instanceof Error ? cause.message : "bubblewrap 身份不可确认",
      };
    }
    let maskWslInterop = true;
    if (!(readScope instanceof LinuxReadScope)) {
      try {
        maskWslInterop = shouldMaskWslInterop();
      } catch (cause) {
        return {
          kind: "unavailable",
          reason: "metadata-isolation-unavailable",
          detail: cause instanceof Error ? cause.message : "WSL 互操作边界不可确认",
        };
      }
    }
    return {
      kind: "ready",
      file: bwrap,
      native: "linux",
      layout,
      args:
        readScope instanceof LinuxReadScope
          ? readScope.bwrapArgs(command, options.cwd ?? options.workspaceRoot)
          : buildBwrapArgs({
              command,
              mode: options.mode,
              writableRoots: layout.writableRoots,
              readOnlySubpaths: layout.readOnlyRoots,
              missingReadOnlySubpaths: layout.missingRoots,
              ...(options.tempDir === undefined ? {} : { tempDir: options.tempDir }),
              cwd: options.cwd ?? options.workspaceRoot,
              networkMode: network?.policy.mode === "full" ? "allow" : "deny",
              maskWslInterop,
            }),
    };
  }
  if (readScope instanceof MacosReadScope)
    return { kind: "ready", file: "", args: [], native: "macos-git", layout };
  if (!existsSync(MACOS_PATH_TO_SEATBELT_EXECUTABLE))
    return {
      kind: "unavailable",
      reason: "seatbelt-missing",
      detail: "找不到 /usr/bin/sandbox-exec",
    };
  const profile = buildSeatbeltProfile({
    mode: options.mode,
    writableRoots: layout.writableRoots,
    readOnlySubpaths: layout.readOnlyRoots,
    ...(options.mode === "workspace-write" && options.tempDir !== undefined
      ? { tempDir: options.tempDir }
      : {}),
    networkMode:
      network?.policy.mode === "full"
        ? "full"
        : network?.policy.mode === "proxy"
          ? "restricted"
          : "off",
    ...(network?.policy.mode === "proxy"
      ? { allowedPorts: [network.proxyPort], allowLocalBinding: false }
      : {}),
  });
  return {
    kind: "ready",
    file: MACOS_PATH_TO_SEATBELT_EXECUTABLE,
    args: buildSeatbeltCommandArgs(profile, command),
    ...(hasMacosTreeInstallation() ? { native: "macos-tree" as const } : {}),
    layout,
  };
}
