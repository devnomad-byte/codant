/** Product-owned Windows sidecars. Inspection never starts a helper or changes Windows. */
import { createHash } from "node:crypto";
import {
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { OriginalNativeFd, LinuxNativeCloseError } from "./linux-network-artifact.js";
import { assertWindowsInstallationIntegrity } from "../runtime-privacy-win32.js";
import { WINDOWS_NATIVE_SOURCE_SHA256 } from "./windows-native-source.js";

declare const __CODANT_STANDALONE__: boolean;

export const WINDOWS_NATIVE_VERSION = "1.0.0";
export const WINDOWS_NATIVE_BINARIES = [
  "codant-windows-sandbox.exe",
  "codant-windows-sandbox-setup.exe",
  "codant-command-runner.exe",
] as const;
export const WINDOWS_NATIVE_TARGETS = {
  x64: "x86_64-pc-windows-msvc",
  arm64: "aarch64-pc-windows-msvc",
} as const;
const binarySchema = z
  .object({
    bytes: z
      .number()
      .int()
      .positive()
      .max(128 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export const windowsNativeManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: z.literal(WINDOWS_NATIVE_VERSION),
    arch: z.enum(["x64", "arm64"]),
    target: z.string(),
    sourceSha256: z.literal(WINDOWS_NATIVE_SOURCE_SHA256),
    binaries: z
      .object({
        "codant-windows-sandbox.exe": binarySchema,
        "codant-windows-sandbox-setup.exe": binarySchema,
        "codant-command-runner.exe": binarySchema,
      })
      .strict(),
  })
  .strict();
export type WindowsNativeManifest = z.infer<typeof windowsNativeManifestSchema>;
export interface WindowsNativeArtifact {
  readonly directory: string;
  readonly manifest: WindowsNativeManifest;
  readonly broker: string;
  close(): void;
}

class WindowsWorkspaceOverlapError extends Error {
  constructor() {
    super("Windows helper 安装目录与工作区重叠");
  }
}

function outside(root: string, candidate: string): boolean {
  const part = relative(root, candidate);
  return part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part);
}
export function windowsNativeDirectory(): string {
  const arch = process.arch;
  if (arch !== "x64" && arch !== "arm64") throw new Error("Windows helper 不支持此架构");
  // The release build declares its layout; Bun's virtual paths differ across platforms.
  const bundled = typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__ === true;
  return bundled
    ? join(dirname(process.execPath), "native", `windows-${arch}`)
    : fileURLToPath(new URL(`../native/windows-${arch}/`, import.meta.url));
}

export function inspectWindowsNativeArtifact(
  directory: string,
  workspaceRoot?: string,
  arch: string = process.arch,
): WindowsNativeArtifact {
  const real = realpathSync.native(directory);
  if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory())
    throw new Error("Windows helper 目录不是原安装目录");
  if (
    workspaceRoot !== undefined &&
    (!outside(realpathSync.native(workspaceRoot), real) ||
      !outside(real, realpathSync.native(workspaceRoot)))
  )
    throw new WindowsWorkspaceOverlapError();
  const held: OriginalNativeFd[] = [];
  const close = (): void => {
    const failures: unknown[] = [];
    for (const original of held) {
      try {
        original.close();
      } catch (cause) {
        failures.push(original.error([cause]));
      }
    }
    if (failures.length) throw new LinuxNativeCloseError(failures, close);
  };
  const same = (before: Stats, after: Stats): boolean =>
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    after.nlink === 1;
  const openOriginal = (
    name: string,
    maximum: number,
  ): { fd: number; stat: Stats; path: string } => {
    const path = join(real, name),
      stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size < 1 ||
      stat.size > maximum ||
      realpathSync.native(path) !== path
    )
      throw new Error("Windows helper 文件身份或预算非法");
    assertWindowsInstallationIntegrity(path, false);
    const fd = openSync(path, "r");
    held.push(new OriginalNativeFd(fd, stat));
    if (!same(stat, fstatSync(fd))) throw new Error("Windows helper 原文件身份变化");
    return { fd, stat, path };
  };
  const unchanged = (original: { fd: number; stat: Stats; path: string }): void => {
    if (
      !same(original.stat, fstatSync(original.fd)) ||
      !same(original.stat, lstatSync(original.path)) ||
      realpathSync.native(original.path) !== original.path
    )
      throw new Error("Windows helper 核验期间变化");
  };
  let manifest: WindowsNativeManifest;
  try {
    let ancestor = real;
    for (;;) {
      const info = lstatSync(ancestor);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Windows 安装祖先非法");
      assertWindowsInstallationIntegrity(ancestor, true, ancestor !== real);
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    const description = openOriginal("manifest.json", 16384);
    const raw = Buffer.alloc(description.stat.size);
    let read = 0;
    while (read < raw.length) {
      const count = readSync(description.fd, raw, read, raw.length - read, read);
      if (count === 0) throw new Error("Windows manifest 原文件被截断");
      read += count;
    }
    unchanged(description);
    manifest = windowsNativeManifestSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
    if (manifest.arch !== arch || manifest.target !== WINDOWS_NATIVE_TARGETS[manifest.arch])
      throw new Error("Windows helper 平台不匹配");
    for (const name of WINDOWS_NATIVE_BINARIES) {
      const original = openOriginal(name, 128 * 1024 * 1024),
        { fd, stat } = original;
      if (stat.size !== manifest.binaries[name].bytes) throw new Error("Windows helper 大小不匹配");
      const hash = createHash("sha256"),
        buffer = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < stat.size) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
        if (count === 0) throw new Error("Windows helper 原文件被截断");
        hash.update(buffer.subarray(0, count));
        offset += count;
      }
      if (hash.digest("hex") !== manifest.binaries[name].sha256)
        throw new Error("Windows helper hash 不匹配");
      const header = Buffer.alloc(64);
      if (readSync(fd, header, 0, 64, 0) !== 64 || header.readUInt16LE(0) !== 0x5a4d)
        throw new Error("Windows helper 不是 PE");
      const pe = Buffer.alloc(6),
        start = header.readUInt32LE(60);
      if (
        start > stat.size - 6 ||
        readSync(fd, pe, 0, 6, start) !== 6 ||
        pe.readUInt32LE(0) !== 0x4550 ||
        pe.readUInt16LE(4) !== (manifest.arch === "x64" ? 0x8664 : 0xaa64)
      )
        throw new Error("Windows helper PE target 不匹配");
      unchanged(original);
    }
  } catch (cause) {
    try {
      close();
    } catch (failure) {
      throw new LinuxNativeCloseError([cause, failure], close);
    }
    throw cause;
  }
  return { directory: real, manifest, broker: join(real, WINDOWS_NATIVE_BINARIES[0]), close };
}

export function inspectWindowsSandbox(
  dataDirectory: string,
  workspaceRoot?: string,
): {
  helper: "verified" | "missing" | "invalid";
  setup: "configured" | "missing" | "invalid";
  native: "unverified";
  detail: string;
  workspaceOverlap?: true;
} {
  let helper: "verified" | "missing" | "invalid" = "missing",
    setup: "configured" | "missing" | "invalid" = "missing";
  let workspaceOverlap = false;
  try {
    const artifact = inspectWindowsNativeArtifact(windowsNativeDirectory(), workspaceRoot);
    artifact.close();
    helper = "verified";
  } catch (cause) {
    if (cause instanceof LinuxNativeCloseError) throw cause;
    workspaceOverlap = cause instanceof WindowsWorkspaceOverlapError;
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) helper = "invalid";
  }
  try {
    const file = join(dataDirectory, "sandbox/state/setup-v2.json");
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096)
      throw new Error("invalid setup state");
    const state: unknown = JSON.parse(readFileSync(file, "utf8"));
    const checked = z
      .object({
        version: z.literal(2),
        dataDirectory: z.string(),
        userSid: z.string(),
        configured: z.literal(true),
        port: z.number().int().min(1).max(65535),
      })
      .strict()
      .parse(state);
    if (realpathSync.native(checked.dataDirectory) !== realpathSync.native(dataDirectory))
      throw new Error("setup data root mismatch");
    setup = "configured";
  } catch (cause) {
    if (cause instanceof LinuxNativeCloseError) throw cause;
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) setup = "invalid";
  }
  return {
    helper,
    setup,
    native: "unverified",
    ...(workspaceOverlap ? { workspaceOverlap: true } : {}),
    detail:
      "只读 v2 安装记录；旧 v1 安装需显式运行 codant sandbox setup，旧记录保留。账户、组、DACL、网络及 Job 在派发前核验。Windows 使用 ACL 兼容隔离：已有 Everyone 可写对象、账户自有对象和硬链接存在边界，不提供容器级全域写隔离。",
  };
}

export function inspectWindowsNativeInstallation(
  workspaceRoot: string,
  dataDirectory?: string,
): ReturnType<typeof inspectWindowsSandbox> {
  return inspectWindowsSandbox(dataDirectory ?? "", workspaceRoot);
}
