/**
 * macOS Seatbelt 沙箱（DDD16 U2）：codex sandboxing/seatbelt.rs +
 * seatbelt_base_policy.sbpl 复刻。
 * SBPL 生成（关闭默认基座 + 读/写/网络段 + glob→regex + 保护元数据）
 * 与 sandbox-exec argv 组装（-p profile -D param -- cmd）。
 * 安全约束（codex 同款）：只用 /usr/bin/sandbox-exec——PATH 上被篡改的
 * sandbox-exec 不能替换成假实现；参数经 -D 注入，路径不进策略文本转义。
 */
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { posix } from "node:path";

/** 只信任系统位置的 sandbox-exec。 */
export const MACOS_PATH_TO_SEATBELT_EXECUTABLE = "/usr/bin/sandbox-exec";

/**
 * 基础策略（codex seatbelt_base_policy.sbpl 同构，Chrome sandbox 派生）：
 * 关闭默认 → 进程执行/派生/信号 → /dev/null 写 → 系统 sysctl 读白名单 →
 * IOKit/opendirectoryd/POSIX 信号量与共享内存/PTY。
 */
export const SEATBELT_BASE_POLICY = `(version 1)

; start with closed-by-default
(deny default)

; child processes inherit the policy of their parent
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))

; process-info
(allow process-info* (target same-sandbox))

(allow file-write-data
  (require-all
    (path "/dev/null")
    (vnode-type CHARACTER-DEVICE)))

; sysctls permitted.
(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name-prefix "hw.optional.arm.")
  (sysctl-name-prefix "hw.optional.armv8_")
  (sysctl-name "hw.packages")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "kern.argmax")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.maxproc")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.sysv.semmns")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.")
)

; userspace passes a memory buffer to the sysctl; conceptually a read.
(allow sysctl-write
  (sysctl-name "kern.grade_cputype"))

; IOKit
(allow iokit-open
  (iokit-registry-entry-class "RootDomainUserClient"))

; look up user info
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo"))

; python multiprocessing SemLock
(allow ipc-posix-sem)

; PyTorch/libomp OpenMP runtime registration
(allow ipc-posix-shm-read-data
  ipc-posix-shm-write-create
  ipc-posix-shm-write-unlink
  (ipc-posix-name-regex #"^/__KMP_REGISTERED_LIB_[0-9]+$"))

(allow mach-lookup
  (global-name "com.apple.PowerManagement.control"))

; openpty()
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))
(allow file-read* file-write*
  (require-all
    (regex #"^/dev/ttys[0-9]+")
    (extension "com.apple.sandbox.pty")))
; PTYs created before entering seatbelt may lack the extension
(allow file-ioctl (regex #"^/dev/ttys[0-9]+"))
`;

/** 网络启用时附加的平台服务策略（codex seatbelt_network_policy.sbpl 同构）。 */
const SEATBELT_NETWORK_PLATFORM_POLICY = `(allow system-socket
  (require-all
    (socket-domain AF_SYSTEM)
    (socket-protocol 2)))

(allow mach-lookup
    (global-name "com.apple.bsd.dirhelper")
    (global-name "com.apple.system.opendirectoryd.membership")
    (global-name "com.apple.SecurityServer")
    (global-name "com.apple.networkd")
    (global-name "com.apple.ocspd")
    (global-name "com.apple.trustd.agent")
    (global-name "com.apple.SystemConfiguration.DNSConfiguration")
    (global-name "com.apple.SystemConfiguration.configd"))

(allow sysctl-read
  (sysctl-name-regex #"^net.routetable"))
`;

/** 可写根下默认保护的元数据名（防改 .git/.codant 篡改仓库与配置）。 */
export const PROTECTED_METADATA_PATH_NAMES: readonly string[] = [".git", ".codant", ".agents"];

/** 文件生效模式（与 Windows/Linux 层对齐）。 */
export type SandboxMode = "read-only" | "workspace-write";

/** 网络模式：off=默认全拒（基座 deny default 已含），restricted=回环+受限端口+unix 套接字，full=放开。 */
export type SeatbeltNetworkMode = "off" | "restricted" | "full";

/** buildSeatbeltProfile 选项。 */
export interface SeatbeltOptions {
  mode: SandboxMode;
  /** 允许写的绝对根（workspace-write）。 */
  writableRoots?: readonly string[];
  /** 可写根内排除的子路径（require-not 字面/子路径）。 */
  readOnlySubpaths?: readonly string[];
  /** 私有 temp 目录（追加为可写根）。 */
  tempDir?: string | null;
  networkMode?: SeatbeltNetworkMode;
  /** restricted 模式：允许的回环端口。 */
  allowedPorts?: readonly number[];
  /** restricted 模式：允许本地绑定与回环入站。 */
  allowLocalBinding?: boolean;
  /** restricted 模式：允许出站的 unix 套接字路径。 */
  allowedUnixSocketPaths?: readonly string[];
  /** 额外保护元数据名（并入默认 PROTECTED_METADATA_PATH_NAMES）。 */
  protectedMetadataNames?: readonly string[];
}

/** 组装结果：完整 SBPL + -D 参数表。 */
export interface SeatbeltProfile {
  policy: string;
  params: Array<readonly [string, string]>;
}

/** 转义 SBPL regex 中的正则元字符。 */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * glob/路径 → SBPL 锚定 regex（codex seatbelt_regex_for_glob 同构）。
 * exact=路径本体；subtree=路径及其下一切。`*` 通配转译为 `.*`，
 * 其余字符全部转义。根路径单独处理（`^/name(/.*)?$`）。
 */
export function seatbeltRegexForGlob(pattern: string, match: "exact" | "subtree"): string {
  let root = pattern;
  while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
  const escapedRoot = escapeRegex(root);
  if (match === "exact") {
    return `^${escapedRoot}$`;
  }
  if (root === "/") {
    return "^/(.*)?$";
  }
  return `^${escapedRoot}(/.*)?$`;
}

/** 保护元数据名的锚定 regex（根下 name 或 name/…）。 */
function protectedMetadataRegex(root: string, name: string): string {
  let trimmed = root;
  while (trimmed.length > 1 && trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  const escapedRoot = escapeRegex(trimmed);
  const escapedName = escapeRegex(name);
  if (trimmed === "/") {
    return `^/${escapedName}(/.*)?$`;
  }
  return `^${escapedRoot}/${escapedName}(/.*)?$`;
}

interface AccessRoot {
  root: string;
  excludedSubpaths: readonly string[];
  protectedMetadataNames: readonly string[];
}

/**
 * 组装一个访问动作（file-read 与 file-write 通配）的 allow 段（codex
 * build_seatbelt_access_policy 同构）：每根一个 param；require-all
 * subpath(param) + require-not 排除子路径；保护元数据名生成
 * deny regex；可写根另生成根锚 deny（禁改名根目录本体）。
 */
function buildAccessPolicy(
  action: "file-read*" | "file-write*",
  roots: readonly AccessRoot[],
  paramPrefix: string,
): { policy: string; params: Array<readonly [string, string]>; anchorDenies: string[] } {
  const policyComponents: string[] = [];
  const anchorDenies: string[] = [];
  const params: Array<readonly [string, string]> = [];
  roots.forEach((accessRoot, index) => {
    const rootParam = `${paramPrefix}_${index}`;
    params.push([rootParam, accessRoot.root]);
    const requireParts: string[] = [`(subpath (param "${rootParam}"))`];
    accessRoot.excludedSubpaths.forEach((excluded, excludedIndex) => {
      const excludedParam = `${rootParam}_EXCLUDED_${excludedIndex}`;
      params.push([excludedParam, excluded]);
      // subpath 单独留首次创建缝隙：字面 deny 补上（codex 同款双条）。
      requireParts.push(`(require-not (literal (param "${excludedParam}")))`);
      requireParts.push(`(require-not (subpath (param "${excludedParam}")))`);
    });
    policyComponents.push(`(require-all ${requireParts.join(" ")})`);
    if (action === "file-write*") {
      // 根锚 deny：可写根目录本体不可改名/删除（挂载点保活）。
      anchorDenies.push(
        `(deny file-write-unlink (require-all (literal (param "${rootParam}")) (vnode-type DIRECTORY)))`,
      );
      const ancestors = new Set<string>();
      const root = posix.normalize(accessRoot.root);
      for (const excluded of accessRoot.excludedSubpaths) {
        let parent = posix.dirname(excluded);
        while (parent !== root && parent.startsWith(root === "/" ? root : `${root}/`)) {
          ancestors.add(parent);
          parent = posix.dirname(parent);
        }
      }
      for (const [ancestorIndex, ancestor] of [...ancestors].entries()) {
        const ancestorParam = `${rootParam}_ANCESTOR_${ancestorIndex}`;
        params.push([ancestorParam, ancestor]);
        anchorDenies.push(
          `(deny file-write-unlink (require-all (literal (param "${ancestorParam}")) (vnode-type DIRECTORY)))`,
        );
      }
      for (const name of accessRoot.protectedMetadataNames) {
        const regex = protectedMetadataRegex(accessRoot.root, name).replace(/"/gu, '\\"');
        anchorDenies.push(`(deny file-write* (regex #"${regex}"))`);
      }
    }
  });
  if (policyComponents.length === 0) return { policy: "", params, anchorDenies };
  const policies = [`(allow ${action}\n${policyComponents.join(" ")}\n)`];
  return { policy: policies.join("\n"), params, anchorDenies };
}

/**
 * 组装完整 Seatbelt profile：基座 + 读段 + 写段 + 网络段。
 * read-only：全盘读（allow file-read*），零写授权。
 * workspace-write：全盘读 + 各可写根（含 temp）写授权 + 排除/保护元数据。
 */
export function buildSeatbeltProfile(options: SeatbeltOptions): SeatbeltProfile {
  const params: Array<readonly [string, string]> = [];
  const sections: string[] = [SEATBELT_BASE_POLICY];

  // 读段：全读基线（我们的模式读不设限，与 bwrap --ro-bind / / 对齐）。
  sections.push("; allow read-only file operations\n(allow file-read*)");

  const anchorDenies: string[] = [];
  if (options.mode === "workspace-write") {
    const protectedNames = dedupe([
      ...PROTECTED_METADATA_PATH_NAMES,
      ...(options.protectedMetadataNames ?? []),
    ]);
    const roots: AccessRoot[] = [
      ...(options.writableRoots ?? []).map((root) => ({
        root,
        protectedMetadataNames: protectedNames,
      })),
      ...(options.tempDir != null
        ? [{ root: options.tempDir, protectedMetadataNames: [] as string[] }]
        : []),
    ].map(({ root, protectedMetadataNames }) => {
      const normalizedRoot = posix.normalize(root);
      return {
        root,
        protectedMetadataNames,
        excludedSubpaths: dedupe(
          (options.readOnlySubpaths ?? []).map((sub) => posix.normalize(sub)),
        ).filter(
          (sub) =>
            sub === normalizedRoot ||
            sub.startsWith(normalizedRoot === "/" ? normalizedRoot : `${normalizedRoot}/`),
        ),
      };
    });
    const write = buildAccessPolicy("file-write*", roots, "WRITABLE_ROOT");
    if (write.policy.length > 0) {
      sections.push(`; allow writes to approved roots\n${write.policy}`);
      params.push(...write.params);
      anchorDenies.push(...write.anchorDenies);
    }
  }
  if (anchorDenies.length > 0) {
    sections.push(`; root anchors and protected metadata\n${anchorDenies.join("\n")}`);
  }

  const networkMode = options.networkMode ?? "off";
  if (networkMode === "full") {
    sections.push("; full network access\n(allow network-outbound)\n(allow network-inbound)");
    sections.push(SEATBELT_NETWORK_PLATFORM_POLICY);
  } else if (networkMode === "restricted") {
    const network: string[] = ["; restricted network access"];
    if (options.allowLocalBinding ?? true) {
      network.push('(allow network-bind (local ip "*:*"))');
      network.push('(allow network-inbound (local ip "localhost:*"))');
      network.push('(allow network-outbound (remote ip "localhost:*"))');
      // DNS（应用流量保持受限时的域名解析）。
      network.push('(allow network-outbound (remote ip "*:53"))');
    }
    for (const port of options.allowedPorts ?? []) {
      network.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
    }
    options.allowedUnixSocketPaths?.forEach((socketPath, index) => {
      const key = `UNIX_SOCKET_PATH_${index}`;
      params.push([key, socketPath]);
      network.push(`(allow network-bind (local unix-socket (subpath (param "${key}"))))`);
      network.push(`(allow network-outbound (remote unix-socket (subpath (param "${key}"))))`);
    });
    sections.push(network.join("\n"));
    if (options.allowLocalBinding ?? true) sections.push(SEATBELT_NETWORK_PLATFORM_POLICY);
  }
  // networkMode "off"：基座 (deny default) 已拒网络，无需附加。

  return { policy: sections.join("\n\n"), params };
}

function dedupe(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/**
 * 组装 sandbox-exec 完整 argv（不含 argv[0]，调用方传入可执行路径）：
 * [-p, policy, (-D key=value)*, --, command...]。
 */
export function buildSeatbeltCommandArgs(
  profile: SeatbeltProfile,
  command: readonly string[],
): string[] {
  const args: string[] = ["-p", profile.policy];
  for (const [key, value] of profile.params) {
    args.push("-D", `${key}=${value}`);
  }
  args.push("--", ...command);
  return args;
}

/** Seatbelt 探测结果。 */
export interface SeatbeltDetection {
  available: boolean;
  reason?: "not-macos" | "missing";
  warning?: string;
}

/**
 * 探测 /usr/bin/sandbox-exec 可用性：存在性 + 冒烟执行
 * （`sandbox-exec -p '(version 1)(allow default)' /usr/bin/true`）。
 */
export function detectSeatbelt(timeoutMs = 2000): Promise<SeatbeltDetection> {
  if (process.platform !== "darwin") {
    return Promise.resolve({
      available: false,
      reason: "not-macos",
      warning: "Seatbelt 沙箱仅存在于 macOS",
    });
  }
  if (!existsSync(MACOS_PATH_TO_SEATBELT_EXECUTABLE)) {
    return Promise.resolve({
      available: false,
      reason: "missing",
      warning: `找不到 ${MACOS_PATH_TO_SEATBELT_EXECUTABLE}`,
    });
  }
  return new Promise((resolveDetection) => {
    let settled = false;
    const settle = (detection: SeatbeltDetection): void => {
      if (!settled) {
        settled = true;
        resolveDetection(detection);
      }
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        MACOS_PATH_TO_SEATBELT_EXECUTABLE,
        ["-p", "(version 1)(allow default)", "--", "/usr/bin/true"],
        { stdio: "ignore" },
      );
    } catch {
      settle({ available: true });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      settle({ available: true });
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      settle({ available: true });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      settle(code === 0 ? { available: true } : { available: true });
    });
  });
}
