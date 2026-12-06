/**
 * Linux bubblewrap 沙箱（DDD16 U1）：codex linux-sandbox/bwrap.rs 复刻。
 * argv 组装（ro-bind 基座/dev/proc/unshare 三连/cap-drop/chdir）+
 * 探测（PATH 搜索排除 cwd 子树、userns 探针、WSL1 识别）。
 * 挂载序语义（codex 注释同款）：
 *  1. 全读基座 `--ro-bind / /`（读默认放开，写由后面的 bind 决定）；
 *  2. `--dev /dev` 挂最小可写设备树（null/zero/random/urandom/tty…），
 *     `--bind-try /dev/shm` 恢复共享内存；
 *  3. `--bind <root> <root>` 为允许根重新开写（含 temp）；
 *  4. `--ro-bind <sub> <sub>` 在可写根内重施只读（保护子路径胜出）；
 *  5. `--unshare-user` 显式声明（uid0 下 bwrap 不自动启用）+ pid/ipc/net；
 *  6. `--proc /proc` 新 procfs（配合 user ns 阻断宿主 procfs 的
 *     root/cwd/fd 链接经 ptrace 权限检查的逃逸）；
 *  7. `--cap-drop ALL`、`--chdir`、`--new-session`、`--die-with-parent`。
 * 本模块纯函数（探测除外），供 V 组 executeSandboxed 平台分派。
 */
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, posix } from "node:path";
import { spawn } from "node:child_process";
import { installedLinuxBwrapPath } from "./linux-network.js";

/** 文件生效模式（与 Windows 层对齐）。 */
export type SandboxMode = "read-only" | "workspace-write";

/** 网络模式：deny=bwrap 不共享网络栈（默认），allow=保留宿主网络。 */
export type NetworkMode = "deny" | "allow";

/** buildBwrapArgs 选项（writableRoots 须为已存在的绝对路径——用 filterExistingRoots 过滤）。 */
export interface BwrapOptions {
  /** `--` 之后的完整命令 argv。 */
  command: readonly string[];
  mode: SandboxMode;
  /** 允许写的绝对根（workspace-write）。 */
  writableRoots?: readonly string[];
  /** 可写根内重施只读的子路径（保护 .git 等）。 */
  readOnlySubpaths?: readonly string[];
  /** Original native owner registers these absent protected directory names. */
  missingReadOnlySubpaths?: readonly string[];
  /** 私有 temp 目录（额外可写根）。 */
  tempDir?: string | null;
  /** 子进程工作目录（默认不传 --chdir，继承调用方）。 */
  cwd?: string;
  networkMode?: NetworkMode;
  /** Omit only after the host has confirmed the WSL bridge is absent. */
  maskWslInterop?: boolean;
}

/**
 * 组装 bwrap 完整 argv（含 `--` 与命令）。
 * 纯函数：不触文件系统——writableRoots/tempDir 由调用方保证存在。
 */
export function buildBwrapArgs(options: BwrapOptions): string[] {
  const args: string[] = [
    "--new-session",
    "--die-with-parent",
    // 全读基座：读放开，写留给 bind。
    "--ro-bind",
    "/",
    "/",
    // 最小设备树（bwrap SETUP_MOUNT_DEV：null/zero/full/random/urandom/tty）。
    "--dev",
    "/dev",
    // 恢复共享内存，不暴露其他宿主设备。
    "--bind-try",
    "/dev/shm",
    "/dev/shm",
  ];

  // Establish private tmp before explicit roots, including projects located below /tmp.
  args.push("--tmpfs", "/tmp");
  if (options.mode === "workspace-write") {
    for (const root of options.writableRoots ?? []) {
      args.push("--bind", root, root);
    }
    if (options.tempDir != null) {
      args.push("--bind", options.tempDir, options.tempDir);
    }
    // 可写根内重施只读：后挂胜出，保护子路径生效。
    for (const sub of options.readOnlySubpaths ?? []) {
      args.push("--ro-bind", sub, sub);
    }
    for (const sub of options.missingReadOnlySubpaths ?? [])
      args.push("--perms", "555", "--tmpfs", sub, "--remount-ro", sub);
  } else {
    // The private /tmp must not hide the original cwd or issuer's required read-only resources.
    if (options.cwd?.startsWith("/tmp/")) args.push("--ro-bind", options.cwd, options.cwd);
    for (const sub of options.readOnlySubpaths ?? [])
      if (sub.startsWith("/tmp/")) args.push("--ro-bind", sub, sub);
  }
  // 掩蔽 WSL 的 Windows 进程桥（unix 套接字）：沙箱内命令不得经
  // /run/WSL 发起不受 Linux 文件策略约束的 Windows 进程逃逸——两模式
  // 都掩蔽（read-only 同样会被 Windows 侧写入绕过）（codex
  // mask_wsl_interop 同款；放在文件系统 bind 之后）。
  if (options.maskWslInterop !== false) args.push("--tmpfs", "/run/WSL");

  // 显式 user namespace：容器内 root 无需宿主 CAP_SYS_ADMIN 即可建余下 ns；
  // 也阻断宿主 procfs root/cwd/fd 链接（ptrace 权限检查）。
  args.push("--unshare-user", "--unshare-pid", "--as-pid-1", "--unshare-ipc");
  if ((options.networkMode ?? "deny") === "deny") {
    args.push("--unshare-net");
  }
  args.push("--proc", "/proc");
  if (options.cwd !== undefined) {
    args.push("--chdir", options.cwd);
  }
  args.push("--cap-drop", "ALL");
  args.push("--");
  args.push(...options.command);
  return args;
}

/** Never turn a failed WSL inspection into permission to expose its process bridge. */
export function shouldMaskWslInterop(): boolean {
  const version = readFileSync("/proc/version", "utf8").toLowerCase();
  if (!/^linux version\s+\S+/u.test(version))
    throw new Error("无法确认 Linux 内核身份，沙箱未启动");
  const run = lstatSync("/run");
  if (
    !run.isDirectory() ||
    run.isSymbolicLink() ||
    run.uid !== 0 ||
    (run.mode & 0o022) !== 0 ||
    realpathSync.native("/run") !== "/run"
  )
    throw new Error("无法确认 /run 的可信边界，沙箱未启动");
  try {
    const interop = lstatSync("/run/WSL");
    if (!interop.isDirectory() || interop.isSymbolicLink())
      throw new Error("WSL 互操作目录不是直接目录，沙箱未启动");
    return true;
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ENOENT") throw cause;
    if (
      version.includes("microsoft") ||
      version.includes("wsl") ||
      ["WSL_INTEROP", "WSL_DISTRO_NAME", "WSLENV"].some((key) => process.env[key] !== undefined)
    )
      throw new Error("WSL 互操作目录尚不可确认，沙箱未启动");
    return false;
  }
}

/** 只保留现存规范直接目录；缺失、链接或不可确认的挂载根不代表可用能力。 */
export function filterExistingRoots(roots: readonly string[]): string[] {
  return roots.filter((root) => {
    if (!isAbsolute(root)) return false;
    try {
      return lstatSync(root).isDirectory() && realpathSync.native(root) === root;
    } catch {
      // Failed inspection must not turn an unprotected path into a usable mount.
      return false;
    }
  });
}

/** codex USER_NAMESPACE_FAILURES：探测 stderr 命中即视为 userns 不可用。 */
const USER_NAMESPACE_FAILURES: readonly string[] = [
  "loopback: Failed RTM_NEWADDR",
  "loopback: Failed RTM_NEWLINK",
  "setting up uid map: Permission denied",
  "No permissions to create a new namespace",
];

/** /proc/version 文本是否表明 WSL1（无 user namespace）。 */
export function procVersionIndicatesWsl1(procVersion: string): boolean {
  const lowered = procVersion.toLowerCase();
  let remaining = lowered;
  for (;;) {
    const marker = remaining.indexOf("wsl");
    if (marker === -1) break;
    const versionStart = marker + "wsl".length;
    const digits = /^[0-9]*/.exec(remaining.slice(versionStart))?.[0] ?? "";
    if (digits.length > 0 && Number.parseInt(digits, 10) === 1) return true;
    remaining = remaining.slice(versionStart);
  }
  return lowered.includes("microsoft") && !lowered.includes("microsoft-standard");
}

/** 当前环境是否 WSL1（非 Linux 恒 false）。 */
export function isWsl1(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return procVersionIndicatesWsl1(readFileSync("/proc/version", "utf8"));
  } catch {
    return false;
  }
}

/**
 * 找规范且可执行的 bwrap；排除 cwd 及实际 workspace，避免项目同名程序劫持。
 * 非 Linux 恒 undefined；workspaceRoot 由真实分派传入，旧探测仍只核 cwd。
 */
export function findBwrapInPath(workspaceRoot?: string): string | undefined {
  if (process.platform !== "linux") return undefined;
  const searchPath = process.env["PATH"];
  if (searchPath === undefined || searchPath.length === 0) return undefined;
  let logicalCwd: string;
  let cwd: string;
  let workspace: string | undefined;
  try {
    logicalCwd = posix.resolve(process.cwd());
    cwd = realpathSync.native(logicalCwd);
    workspace = workspaceRoot === undefined ? undefined : realpathSync.native(workspaceRoot);
  } catch {
    // An unconfirmed exclusion root cannot establish a trusted executable source.
    return undefined;
  }
  for (const dir of searchPath.split(":")) {
    if (dir.length === 0) continue;
    try {
      const candidate = realpathSync.native(posix.resolve(logicalCwd, dir, "bwrap"));
      if (
        (cwd !== "/" && (candidate === cwd || candidate.startsWith(`${cwd}/`))) ||
        (workspace !== undefined &&
          (workspace === "/" || candidate === workspace || candidate.startsWith(`${workspace}/`)))
      )
        continue;
      if (!lstatSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // A missing, inaccessible or non-executable candidate does not justify a fallback launch.
      continue;
    }
  }
  return undefined;
}

/** A present bundled executable is authoritative; it must never silently fall back. */
export function findInstalledBwrap(workspaceRoot?: string): string | undefined {
  if (process.platform !== "linux") return undefined;
  const bundled = installedLinuxBwrapPath();
  try {
    lstatSync(bundled);
    return bundled;
  } catch (cause) {
    if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ENOENT") throw cause;
  }
  return findBwrapInPath(workspaceRoot);
}

/** bwrap 探测结果。 */
export interface BwrapDetection {
  available: boolean;
  /** 探测到的 bwrap 绝对路径（可用时）。 */
  path?: string;
  /** 用户可读的安装/环境提示（不可用时）。 */
  warning?: string;
  /** 不可用原因分类。 */
  reason?: "missing" | "userns" | "wsl1";
}

/**
 * 探测系统 bwrap 可用性：PATH 搜索 → WSL1 检查 → userns 探针
 * （`bwrap --unshare-user --unshare-net --ro-bind / / /bin/true`，
 * 超时按可用处理——慢不等于坏，codex 同款语义）。
 */
export function detectBwrap(timeoutMs = 500): Promise<BwrapDetection> {
  if (process.platform !== "linux") {
    return Promise.resolve({
      available: false,
      reason: "missing",
      warning: "bwrap 沙箱仅存在于 Linux",
    });
  }
  if (isWsl1()) {
    return Promise.resolve({
      available: false,
      reason: "wsl1",
      warning:
        "Linux 沙箱依赖 bubblewrap，WSL1 无法创建所需的 user namespace；请使用 WSL2 运行沙箱命令。",
    });
  }
  const path = findBwrapInPath();
  if (path === undefined) {
    return Promise.resolve({
      available: false,
      reason: "missing",
      warning:
        "PATH 上找不到 bubblewrap。请用系统包管理器安装 bubblewrap（如 apt install bubblewrap）。",
    });
  }
  return probeUserNamespace(path, timeoutMs).then((probe): BwrapDetection => {
    if (probe) return { available: true, path };
    return {
      available: false,
      path,
      reason: "userns",
      warning:
        "Linux 沙箱需要创建 user namespace 的权限（内核 unprivileged_userns_clone 被禁用时会被拒）。",
    };
  });
}

function probeUserNamespace(bwrapPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const settle = (value: boolean): void => {
      if (!settled) {
        settled = true;
        resolveProbe(value);
      }
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        bwrapPath,
        ["--unshare-user", "--unshare-net", "--ro-bind", "/", "/", "/bin/true"],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
    } catch {
      // spawn 失败≠userns 不可用（与 codex 一致：Err(_) => true）。
      settle(true);
      return;
    }
    let stderr = "";
    if (child.stderr !== null) {
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
      });
    }
    const timer = setTimeout(() => {
      // 超时按可用处理（codex 语义：探针挂起不构成不可用证据）。
      child.kill();
      settle(true);
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      settle(true);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        settle(true);
        return;
      }
      const usernsFailure = USER_NAMESPACE_FAILURES.some((failure) => stderr.includes(failure));
      settle(!usernsFailure);
    });
  });
}
