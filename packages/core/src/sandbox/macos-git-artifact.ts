/** Fixed, source-pinned macOS no-fork Git bootstrap. Inspection never executes it. */
import { createHash } from "node:crypto";
import {
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { LinuxNativeCloseError, OriginalNativeFd } from "./linux-network-artifact.js";
import { MACOS_GIT_SOURCES } from "./macos-git-source.js";

declare const __CODANT_STANDALONE__: boolean;
export const MACOS_GIT_NAME = "codant-macos-git-read";
export const MACOS_GIT_SIDECARS = Object.freeze([
  MACOS_GIT_NAME,
  "manifest.json",
  "LICENSE",
  "NOTICE",
  "source-provenance.json",
]);
export const MACOS_GIT_SOURCE_SHA256 = createHash("sha256")
  .update(JSON.stringify(MACOS_GIT_SOURCES))
  .digest("hex");
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.literal(MACOS_GIT_NAME),
  version: z.literal("1.0.0"),
  platform: z.literal("darwin"),
  arch: z.enum(["x64", "arm64"]),
  target: z.string(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z
    .number()
    .int()
    .min(32)
    .max(32 * 1024 * 1024),
});
export interface MacosGitArtifact {
  readonly binary: string;
  readonly manifest: Readonly<z.infer<typeof manifestSchema>>;
  assertCurrent(): void;
  close(): void;
}

export function macosGitTarget(arch: string = process.arch): string {
  if (arch !== "x64" && arch !== "arm64") throw new Error("macOS Git helper 架构不受支持");
  return `${arch === "x64" ? "x86_64" : "aarch64"}-apple-darwin`;
}
export function macosGitDirectory(): string {
  macosGitTarget();
  const name = `macos-git-darwin-${process.arch}`;
  return typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__
    ? join(dirname(process.execPath), "native", name)
    : fileURLToPath(new URL(`../native/${name}/`, import.meta.url));
}

function same(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.nlink === b.nlink &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function trusted(info: Stats): boolean {
  const uid = process.getuid?.();
  return uid !== undefined && (info.uid === 0 || info.uid === uid) && (info.mode & 0o022) === 0;
}
function ancestors(directory: string): void {
  let path = directory;
  for (;;) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || !trusted(info))
      throw new Error("macOS Git helper 安装祖先允许非可信身份修改");
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
}

/** Retains the original opened files even if validation and close both fail. */
export function inspectMacosGitArtifact(
  directory = macosGitDirectory(),
  arch: string = process.arch,
): MacosGitArtifact {
  const target = macosGitTarget(arch);
  if (process.platform !== "darwin") throw new Error("macOS Git helper 只能在 macOS 核验安装权限");
  const original = realpathSync.native(directory);
  if (resolve(directory) !== original) throw new Error("macOS Git helper 安装路径含重定向");
  ancestors(original);
  const rootIdentity = lstatSync(original);
  const files: { path: string; fd: number; owner: OriginalNativeFd; identity?: Stats }[] = [];
  let closed = false;
  let closeAttempted = false;
  const close = (): void => {
    if (closed) return;
    closeAttempted = true;
    const failures: unknown[] = [];
    for (const file of files) {
      try {
        file.owner.close();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length) throw new LinuxNativeCloseError(failures, close);
    closed = true;
  };
  const assertCurrent = (): void => {
    if (closeAttempted) throw new Error("macOS Git helper 原产物已经开始关闭");
    ancestors(original);
    const root = lstatSync(original);
    if (
      root.dev !== rootIdentity.dev ||
      root.ino !== rootIdentity.ino ||
      realpathSync.native(original) !== original
    )
      throw new Error("macOS Git helper 安装目录改变");
    for (const file of files) {
      if (
        !file.identity ||
        !same(file.identity, fstatSync(file.fd)) ||
        !same(file.identity, lstatSync(file.path)) ||
        realpathSync.native(file.path) !== file.path
      )
        throw new Error("macOS Git helper 原文件改变");
    }
  };
  const read = (name: string, maximum: number): Buffer => {
    const path = join(original, name);
    const before = lstatSync(path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      !trusted(before) ||
      before.size < 1 ||
      before.size > maximum
    )
      throw new Error("macOS Git helper 产物文件不可信或超过预算");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const held = { path, fd, owner: new OriginalNativeFd(fd, before), identity: before };
    files.push(held);
    if (!same(before, fstatSync(fd))) throw new Error("macOS Git helper 原 FD 身份改变");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== before.size) throw new Error("macOS Git helper 读取长度改变");
    assertCurrent();
    return bytes.subarray(0, offset);
  };
  try {
    const manifest = manifestSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(read("manifest.json", 16384)),
      ) as unknown,
    );
    if (
      manifest.arch !== arch ||
      manifest.target !== target ||
      manifest.sourceSha256 !== MACOS_GIT_SOURCE_SHA256
    )
      throw new Error("macOS Git helper 来源或架构不匹配");
    for (const name of ["LICENSE", "NOTICE", "source-provenance.json"]) {
      const pinned = MACOS_GIT_SOURCES.find(([source]) => source === name)?.[1];
      if (createHash("sha256").update(read(name, 32768)).digest("hex") !== pinned)
        throw new Error("macOS Git helper 来源说明改变");
    }
    const bytes = read(MACOS_GIT_NAME, 32 * 1024 * 1024);
    const binaryIdentity = files.at(-1)?.identity;
    const cpu = arch === "x64" ? 0x01000007 : 0x0100000c;
    if (
      bytes.length < 32 ||
      binaryIdentity === undefined ||
      bytes.length !== manifest.bytes ||
      bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== cpu ||
      bytes.readUInt32LE(12) !== 2 ||
      createHash("sha256").update(bytes).digest("hex") !== manifest.sha256 ||
      (binaryIdentity.mode & 0o111) === 0
    )
      throw new Error("macOS Git helper Mach-O 或摘要不匹配");
    assertCurrent();
    return Object.freeze({
      binary: join(original, MACOS_GIT_NAME),
      manifest: Object.freeze(manifest),
      assertCurrent,
      close,
    });
  } catch (cause) {
    try {
      close();
    } catch (closeCause) {
      throw new LinuxNativeCloseError([cause, closeCause], close);
    }
    throw cause;
  }
}

export function openInstalledMacosGit(workspaceRoot: string): MacosGitArtifact {
  const directory = macosGitDirectory();
  const actual = realpathSync.native(directory);
  for (const root of [workspaceRoot, process.cwd()]) {
    const rel = relative(realpathSync.native(root), actual);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
      throw new Error("拒绝从项目或当前工作目录加载 macOS Git helper");
  }
  return inspectMacosGitArtifact(directory);
}
