/** Fixed Windows Git host and guest. Inspection never starts either artifact. */
import { createHash } from "node:crypto";
import { fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { assertWindowsInstallationIntegrity } from "../runtime-privacy-win32.js";
import { LinuxNativeCloseError, OriginalNativeFd } from "./linux-network-artifact.js";
import {
  sameWindowsGitDirectory,
  windowsGitDirectoryIdentity,
  windowsGitDirectoryState,
  WindowsGitArtifactUnavailable,
} from "./windows-git-availability.js";
import {
  requireWindowsGitSourcePin,
  WINDOWS_GIT_ARCHIVES,
  WINDOWS_GIT_WASM_BYTES,
  WINDOWS_GIT_WASM_SHA256,
} from "./windows-git-source.js";

declare const __CODANT_STANDALONE__: boolean;
export const WINDOWS_GIT_NAME = "codant-windows-git-wasi.exe";
export const WINDOWS_GIT_METADATA = Object.freeze([
  "LICENSE",
  "NOTICE",
  "source-provenance.json",
  "source-files.json",
  "dependency-licenses.json",
  "THIRD_PARTY_LICENSES.txt",
]);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const pathSchema = z
  .string()
  .max(512)
  .refine((value) =>
    value
      .split("/")
      .every(
        (part) =>
          /^[a-zA-Z0-9_+.-]+$/.test(part) &&
          part !== "." &&
          part !== ".." &&
          !part.endsWith(".") &&
          !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      ),
  );
const fileSchema = z.strictObject({
  path: pathSchema,
  bytes: z
    .number()
    .int()
    .positive()
    .max(128 * 1024 * 1024),
  sha256: sha,
});
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.literal(WINDOWS_GIT_NAME),
  version: z.literal("1.0.0"),
  platform: z.literal("win32"),
  arch: z.enum(["x64", "arm64"]),
  target: z.string(),
  sourceSha256: sha,
  files: z.array(fileSchema).min(8).max(2048),
});
export interface WindowsGitArtifact {
  readonly directory: string;
  readonly binary: string;
  readonly manifest: Readonly<z.infer<typeof manifestSchema>>;
  assertCurrent(): void;
  close(): void;
}
export function windowsGitTarget(arch: string = process.arch): string {
  if (arch !== "x64" && arch !== "arm64") throw new Error("Windows Git helper 架构不受支持");
  return `${arch === "x64" ? "x86_64" : "aarch64"}-pc-windows-msvc`;
}
export function windowsGitDirectory(): string {
  windowsGitTarget();
  const name = `windows-git-win32-${process.arch}`;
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
    a.nlink === b.nlink &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function ancestors(directory: string): void {
  let path = directory;
  for (;;) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Windows Git 安装祖先非法");
    assertWindowsInstallationIntegrity(path, true, path !== directory);
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
}

/** Original manifest/module/binary FDs survive validation errors until close is confirmed. */
export function inspectWindowsGitArtifact(
  directory = windowsGitDirectory(),
  arch: string = process.arch,
): WindowsGitArtifact {
  const target = windowsGitTarget(arch),
    sourcePin = requireWindowsGitSourcePin();
  if (process.platform !== "win32") throw new Error("Windows Git helper 只能在 Windows 核验");
  const original = realpathSync.native(directory);
  if (resolve(directory) !== original) throw new Error("Windows Git helper 安装路径含重定向");
  ancestors(original);
  const rootIdentity = lstatSync(original);
  const files: { path: string; fd: number; owner: OriginalNativeFd; identity: Stats }[] = [];
  let closed = false,
    closeAttempted = false;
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
    if (closeAttempted) throw new Error("Windows Git helper 原产物已开始关闭");
    ancestors(original);
    const root = lstatSync(original);
    if (
      root.dev !== rootIdentity.dev ||
      root.ino !== rootIdentity.ino ||
      realpathSync.native(original) !== original
    )
      throw new Error("Windows Git helper 安装目录改变");
    for (const file of files) {
      if (
        !same(file.identity, fstatSync(file.fd)) ||
        !same(file.identity, lstatSync(file.path)) ||
        realpathSync.native(file.path) !== file.path
      )
        throw new Error("Windows Git helper 原文件改变");
      assertWindowsInstallationIntegrity(file.path, false);
    }
  };
  const read = (name: string, maximum: number, expected?: z.infer<typeof fileSchema>): Buffer => {
    const path = join(original, name),
      before = lstatSync(path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.size < 1 ||
      before.size > maximum ||
      realpathSync.native(path) !== path ||
      (expected !== undefined && before.size !== expected.bytes)
    )
      throw new Error("Windows Git helper 原文件或预算不匹配");
    assertWindowsInstallationIntegrity(path, false);
    const fd = openSync(path, "r");
    files.push({ path, fd, owner: new OriginalNativeFd(fd, before), identity: before });
    if (!same(before, fstatSync(fd))) throw new Error("Windows Git helper 原 FD 身份改变");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== before.size) throw new Error("Windows Git helper 读取长度改变");
    const result = bytes.subarray(0, offset);
    if (expected && createHash("sha256").update(result).digest("hex") !== expected.sha256)
      throw new Error("Windows Git helper 摘要不匹配");
    assertCurrent();
    return result;
  };
  try {
    const decode = (bytes: Buffer): unknown =>
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    const manifest = manifestSchema.parse(decode(read("manifest.json", 512 * 1024)));
    const wrongVersion =
      manifest.arch !== arch || manifest.target !== target || manifest.sourceSha256 !== sourcePin;
    const entries = new Map(manifest.files.map((file) => [file.path, file]));
    const names = new Set(manifest.files.map((file) => file.path.toLowerCase()));
    if (
      names.size !== manifest.files.length ||
      names.has("manifest.json") ||
      manifest.files.reduce((total, file) => total + file.bytes, 0) > 512 * 1024 * 1024
    )
      throw new Error("Windows Git helper 清单重复或超过预算");
    const required = (name: string): z.infer<typeof fileSchema> => {
      const found = entries.get(name);
      if (!found) throw new Error("Windows Git helper 缺少打包文件：" + name);
      return found;
    };
    const sourceBytes = read("source-files.json", 512 * 1024, required("source-files.json"));
    const sources = z
      .array(z.tuple([pathSchema, sha]))
      .min(1)
      .max(1024)
      .parse(decode(sourceBytes));
    if (
      createHash("sha256").update(JSON.stringify(sources)).digest("hex") !== manifest.sourceSha256
    )
      throw new Error("Windows Git helper 源清单与已审来源不符");
    for (const [name, digest] of sources) {
      if (required("sources/port/" + name).sha256 !== digest)
        throw new Error("Windows Git helper 对应源码缺失或摘要改变");
    }
    for (const [name, digest] of WINDOWS_GIT_ARCHIVES) {
      if (required("sources/archives/" + name).sha256 !== digest)
        throw new Error("Windows Git guest 原始源码归档缺失或摘要改变");
    }
    for (const name of [...WINDOWS_GIT_METADATA, "git.wasm", WINDOWS_GIT_NAME]) required(name);
    if (wrongVersion) {
      // A rejected version is optional only when the declared files still have
      // their expected type, size and path. Their contents are not authenticated here.
      for (const file of manifest.files) {
        const path = join(original, file.path);
        const info = lstatSync(path);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.nlink !== 1 ||
          info.size !== file.bytes ||
          realpathSync.native(path) !== path
        )
          throw new Error("Windows Git helper 原文件或预算不匹配");
      }
      assertCurrent();
      throw new WindowsGitArtifactUnavailable("version");
    }
    for (const name of WINDOWS_GIT_METADATA.filter((name) => name !== "source-files.json")) {
      const bytes = read(name, 8 * 1024 * 1024, required(name));
      if (
        ["LICENSE", "NOTICE", "source-provenance.json"].includes(name) &&
        createHash("sha256").update(bytes).digest("hex") !==
          sources.find(([file]) => file === "windows-git-wasi/" + name)?.[1]
      )
        throw new Error("Windows Git helper 来源或许可说明改变");
    }
    const moduleEntry = required("git.wasm");
    if (
      moduleEntry.sha256 !== WINDOWS_GIT_WASM_SHA256 ||
      moduleEntry.bytes !== WINDOWS_GIT_WASM_BYTES
    )
      throw new Error("Windows Git guest 与固定编译产物不符");
    const wasm = read("git.wasm", WINDOWS_GIT_WASM_BYTES, moduleEntry);
    if (wasm.readUInt32LE(0) !== 0x6d736100 || wasm.readUInt32LE(4) !== 1)
      throw new Error("Windows Git guest 不是固定 WASM 模块");
    const binary = read(WINDOWS_GIT_NAME, 128 * 1024 * 1024, required(WINDOWS_GIT_NAME));
    const pe = binary.length >= 64 ? binary.readUInt32LE(60) : binary.length;
    if (
      binary.length < 64 ||
      binary.readUInt16LE(0) !== 0x5a4d ||
      pe > binary.length - 6 ||
      binary.readUInt32LE(pe) !== 0x4550 ||
      binary.readUInt16LE(pe + 4) !== (arch === "x64" ? 0x8664 : 0xaa64)
    )
      throw new Error("Windows Git helper PE 架构不匹配");
    assertCurrent();
    for (const file of manifest.files) Object.freeze(file);
    Object.freeze(manifest.files);
    return Object.freeze({
      directory: original,
      binary: join(original, WINDOWS_GIT_NAME),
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

export function openInstalledWindowsGit(workspaceRoot: string): WindowsGitArtifact {
  const directory = resolve(windowsGitDirectory()),
    cwd = process.cwd(),
    roots = [workspaceRoot, cwd].map((root) => realpathSync.native(root)),
    identities = roots.map((root) => {
      const info = lstatSync(root, { bigint: true });
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error("Windows Git原工作区或当前目录身份未确认");
      // Some filesystems cannot supply an inode. Valid helper execution keeps
      // its existing checks; an optional fallback cannot rely on this identity.
      return info.ino === 0n ? undefined : info;
    });
  const assertRoots = (): void => {
    if (
      process.cwd() !== cwd ||
      realpathSync.native(workspaceRoot) !== roots[0] ||
      realpathSync.native(cwd) !== roots[1] ||
      roots.some((root, index) => {
        const original = identities[index];
        return (
          original === undefined ||
          !sameWindowsGitDirectory(original, windowsGitDirectoryIdentity(root))
        );
      })
    )
      throw new Error("Windows Git原工作区或当前目录已变化");
  };
  let actual: string;
  try {
    actual = realpathSync.native(directory);
  } catch (cause) {
    if (
      cause instanceof Error &&
      "code" in cause &&
      cause.code === "ENOENT" &&
      windowsGitDirectoryState(directory) === "missing"
    ) {
      assertRoots();
      throw new WindowsGitArtifactUnavailable("missing", { cause });
    }
    throw cause;
  }
  for (const root of roots) {
    const rel = relative(root, actual);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      if (directory !== actual || windowsGitDirectoryState(directory) !== "present")
        throw new Error("Windows Git安装路径含重定向或身份未确认");
      assertRoots();
      throw new WindowsGitArtifactUnavailable("location");
    }
  }
  try {
    return inspectWindowsGitArtifact(directory);
  } catch (cause) {
    // inspectWindowsGitArtifact throws a close error instead if any FD did not close.
    if (cause instanceof WindowsGitArtifactUnavailable) assertRoots();
    throw cause;
  }
}
