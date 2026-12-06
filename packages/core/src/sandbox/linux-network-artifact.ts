/** Shared build/runtime identity for the original, installed Linux helper. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join, resolve } from "node:path";

import { PINNED_NATIVE_SOURCES } from "./linux-network-source.js";

export const LINUX_NETWORK_NAME = "codant-linux-network";
export const LINUX_NETWORK_VERSION = "2.0.0";
export const LINUX_NETWORK_SOURCE_SHA256 = createHash("sha256")
  .update(JSON.stringify(PINNED_NATIVE_SOURCES))
  .digest("hex");
export const LINUX_NETWORK_TARGETS = Object.freeze({
  x64: "x86_64-unknown-linux-gnu",
  arm64: "aarch64-unknown-linux-gnu",
});
export const LINUX_NETWORK_SIDECARS = Object.freeze([
  LINUX_NETWORK_NAME,
  "manifest.json",
  "source-provenance.json",
  "LICENSE",
  "NOTICE",
]);
export type LinuxNetworkArch = keyof typeof LINUX_NETWORK_TARGETS;
export interface LinuxNativeManifest {
  readonly schemaVersion: 1;
  readonly name: typeof LINUX_NETWORK_NAME;
  readonly version: typeof LINUX_NETWORK_VERSION;
  readonly arch: LinuxNetworkArch;
  readonly target: string;
  readonly sourceSha256: string;
  readonly binarySha256: string;
  readonly bytes: number;
}
export interface LinuxNativeArtifact {
  readonly directory: string;
  readonly manifest: LinuxNativeManifest;
  /** This original opened inode is passed as child FD4, never reopened for exec. */
  readonly fd: number;
  close(): void;
}

/** Internal diagnosis only; it does not authorize the installed executable. */
export class LinuxInstallationOverlapError extends Error {
  constructor(
    readonly scope: "workspace" | "process",
    component: "helper" | "bubblewrap",
  ) {
    const original =
      component === "helper"
        ? "项目或当前目录内的helper不能作为可信已安装产物"
        : "项目或当前目录内的 bubblewrap 不能作为可信安装";
    const hint =
      scope === "workspace"
        ? "工作区包含安装位置，请使用不包含安装位置的独立项目目录。"
        : "当前进程的工作目录包含安装位置；请先确认项目不包含沙箱安装目录。如果来自后台，请用户确认所有任务结束后在宿主终端手动停止并从独立项目目录重启；不要由当前任务自行停止后台。离线检查请先切换终端目录；若仍失败请查看沙箱状态。";
    super(`${original}；${hint}`);
  }
}

/** Failure keeps the exact original descriptor's confirmation capability. */
export class LinuxNativeCloseError extends AggregateError {
  readonly #confirm: () => void;
  constructor(causes: readonly unknown[], confirm: () => void) {
    super(causes, "Linux网络原产物FD关闭未确认");
    this.name = "LinuxNativeCloseError";
    this.#confirm = confirm;
  }
  confirmClose(): void {
    this.#confirm();
  }
}
export class OriginalNativeFd {
  readonly #fd: number;
  readonly #identity: Stats | undefined;
  #attempted = false;
  #closed = false;
  constructor(fd: number, identity?: Stats) {
    this.#fd = fd;
    this.#identity = identity;
  }
  close(): void {
    if (this.#closed) return;
    if (this.#attempted) {
      let current: Stats;
      try {
        current = fstatSync(this.#fd);
      } catch (cause) {
        if (
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          cause.code === "EBADF"
        ) {
          this.#closed = true;
          return;
        }
        throw cause;
      }
      if (this.#identity === undefined) throw new Error("原产物FD身份未知，不能盲重关数值FD");
      if (current.dev !== this.#identity.dev || current.ino !== this.#identity.ino) {
        // The original descriptor is gone; never close its numeric replacement.
        this.#closed = true;
        return;
      }
      // Linux releases the numeric FD before reporting a close error. Even
      // identical dev/ino could be a later open of the same file: never reclose.
      throw new Error("原close已返回错误，同数值FD不能安全重关；原状态待确认");
    }
    this.#attempted = true;
    closeSync(this.#fd);
    this.#closed = true;
  }
  error(causes: readonly unknown[]): LinuxNativeCloseError {
    return new LinuxNativeCloseError(causes, () => this.close());
  }
}

export function requireLinuxNetworkArch(value: string): LinuxNetworkArch {
  if (value !== "x64" && value !== "arm64") throw new Error("Linux网络helper不支持此架构");
  return value;
}
export function parseLinuxNativeManifest(
  bytes: Uint8Array,
  arch: LinuxNetworkArch,
): LinuxNativeManifest {
  if (bytes.byteLength > 2048) throw new Error("Linux网络产物清单超过预算");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Linux网络产物清单非法");
  const record = value as Record<string, unknown>;
  const keys = [
    "schemaVersion",
    "name",
    "version",
    "arch",
    "target",
    "sourceSha256",
    "binarySha256",
    "bytes",
  ];
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !(key in record)) ||
    record.schemaVersion !== 1 ||
    record.name !== LINUX_NETWORK_NAME ||
    record.version !== LINUX_NETWORK_VERSION ||
    record.arch !== arch ||
    record.target !== LINUX_NETWORK_TARGETS[arch] ||
    record.sourceSha256 !== LINUX_NETWORK_SOURCE_SHA256 ||
    typeof record.binarySha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(record.binarySha256) ||
    typeof record.bytes !== "number" ||
    !Number.isSafeInteger(record.bytes) ||
    record.bytes < 64 ||
    record.bytes > 64 * 1024 * 1024
  )
    throw new Error("Linux网络helper版本、源码或目标架构不匹配");
  return Object.freeze(record) as unknown as LinuxNativeManifest;
}
export function requireNativeDirectory(path: string): string {
  const absolute = resolve(path);
  if (!lstatSync(absolute).isDirectory() || realpathSync.native(absolute) !== absolute)
    throw new Error("Linux网络产物目录必须是规范的直接目录");
  return absolute;
}
function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function openRegular(
  path: string,
  maximum: number,
  executable = false,
): { fd: number; stat: Stats } {
  if (!lstatSync(path).isFile() || realpathSync.native(path) !== path)
    throw new Error("Linux网络产物必须是规范的直接文件");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let stat: Stats | undefined;
  try {
    stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !Number.isSafeInteger(stat.size) ||
      stat.size < 1 ||
      stat.size > maximum ||
      (stat.mode & 0o022) !== 0 ||
      (executable && (stat.mode & 0o111) === 0)
    )
      throw new Error("Linux网络产物类型、大小或写权限不可信");
    return { fd, stat };
  } catch (cause) {
    const original = new OriginalNativeFd(fd, stat);
    try {
      original.close();
    } catch (closeCause) {
      throw original.error([cause, closeCause]);
    }
    throw cause;
  }
}
function hashFd(fd: number, stat: Stats): string {
  const digest = createHash("sha256");
  const buffer = Buffer.alloc(65536);
  let offset = 0;
  while (offset < stat.size) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
    if (count === 0) throw new Error("Linux网络产物读取不完整");
    digest.update(buffer.subarray(0, count));
    offset += count;
  }
  if (!sameFile(stat, fstatSync(fd))) throw new Error("Linux网络产物校验时发生变化");
  return digest.digest("hex");
}
export function readNativeMetadata(path: string, maximum: number): Buffer {
  const { fd, stat } = openRegular(path, maximum);
  const original = new OriginalNativeFd(fd, stat);
  let cause: unknown;
  try {
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error("Linux网络元数据读取不完整");
      offset += count;
    }
    if (!sameFile(stat, fstatSync(fd))) throw new Error("Linux网络元数据校验时发生变化");
    return bytes;
  } catch (error) {
    cause = error;
    throw error;
  } finally {
    try {
      original.close();
    } catch (closeCause) {
      throw original.error(cause === undefined ? [closeCause] : [cause, closeCause]);
    }
  }
}
export function inspectLinuxNativeArtifact(
  path: string,
  arch: LinuxNetworkArch,
  expectedBinarySha256?: string,
): LinuxNativeArtifact {
  const directory = requireNativeDirectory(path);
  const manifest = parseLinuxNativeManifest(
    readNativeMetadata(join(directory, "manifest.json"), 2048),
    arch,
  );
  if (expectedBinarySha256 !== undefined && manifest.binarySha256 !== expectedBinarySha256)
    throw new Error("Linux网络helper与当前程序的内置SHA不匹配");
  for (const name of ["source-provenance.json", "LICENSE", "NOTICE"]) {
    const expected = PINNED_NATIVE_SOURCES.find((row) => row.name === name)?.sha256;
    const bytes = readNativeMetadata(join(directory, name), 16384);
    if (createHash("sha256").update(bytes).digest("hex") !== expected)
      throw new Error("Linux网络产物来源或许可不匹配");
  }
  const { fd, stat } = openRegular(join(directory, LINUX_NETWORK_NAME), 64 * 1024 * 1024, true);
  const original = new OriginalNativeFd(fd, stat);
  try {
    const header = Buffer.alloc(64);
    if (
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      !header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
      header[4] !== 2 ||
      header[5] !== 1 ||
      header[6] !== 1 ||
      ![2, 3].includes(header.readUInt16LE(16)) ||
      header.readUInt16LE(18) !== (arch === "x64" ? 62 : 183) ||
      stat.size !== manifest.bytes ||
      hashFd(fd, stat) !== manifest.binarySha256
    )
      throw new Error("Linux网络helper ELF、架构或原文件SHA不匹配");
    return Object.freeze({
      directory,
      manifest,
      fd,
      close(): void {
        try {
          original.close();
        } catch (closeCause) {
          throw original.error([closeCause]);
        }
      },
    });
  } catch (cause) {
    try {
      original.close();
    } catch (closeCause) {
      throw original.error([cause, closeCause]);
    }
    throw cause;
  }
}
