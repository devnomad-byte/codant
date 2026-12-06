/** Fixed host capability sidecar; never selected from a workspace, config or PATH. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

declare const __CODANT_STANDALONE__: boolean;
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: z.literal("1.0.0"),
  platform: z.enum(["win32", "linux", "darwin"]),
  arch: z.enum(["x64", "arm64"]),
  target: z.string().min(1),
  name: z.enum(["codant-clipboard", "codant-clipboard.exe"]),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z
    .number()
    .int()
    .min(64)
    .max(32 * 1024 * 1024),
});

export function clipboardTarget(platform = process.platform, arch = process.arch): string {
  if (arch !== "x64" && arch !== "arm64") throw new Error("剪贴板 helper 不支持此架构。");
  const cpu = arch === "x64" ? "x86_64" : "aarch64";
  if (platform === "win32") return `${cpu}-pc-windows-msvc`;
  if (platform === "linux") return `${cpu}-unknown-linux-gnu`;
  if (platform === "darwin") return `${cpu}-apple-darwin`;
  throw new Error("剪贴板 helper 不支持此平台。");
}

export function clipboardDirectory(): string {
  clipboardTarget();
  const name = `clipboard-${process.platform}-${process.arch}`;
  return typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__
    ? join(dirname(process.execPath), "native", name)
    : fileURLToPath(new URL(`./native/${name}/`, import.meta.url));
}

function regular(path: string, maximum: number): Buffer {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > maximum)
    throw new Error("剪贴板 helper 文件不完整；请重新构建或安装。");
  const bytes = readFileSync(path);
  const after = lstatSync(path);
  if (
    bytes.length !== before.size ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  )
    throw new Error("剪贴板 helper 在读取时改变；请重新安装。");
  return bytes;
}

/** Integrity check of the installed host artifact, not a privilege or signature claim. */
export function inspectClipboardArtifact(
  directory = clipboardDirectory(),
  platform = process.platform,
  arch = process.arch,
): { binary: string; manifest: z.infer<typeof manifestSchema> } {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("剪贴板 helper 目录无效。");
  const original = realpathSync.native(directory);
  const manifest = manifestSchema.parse(
    JSON.parse(regular(join(original, "manifest.json"), 16 * 1024).toString("utf8")) as unknown,
  );
  if (
    manifest.platform !== platform ||
    manifest.arch !== arch ||
    manifest.target !== clipboardTarget(platform, arch) ||
    manifest.name !== (platform === "win32" ? "codant-clipboard.exe" : "codant-clipboard")
  )
    throw new Error("剪贴板 helper 与当前平台不匹配。");
  const binary = join(original, manifest.name);
  const bytes = regular(binary, 32 * 1024 * 1024);
  if (
    bytes.length !== manifest.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== manifest.sha256
  )
    throw new Error("剪贴板 helper 校验失败；请重新构建或安装。");
  if (platform !== "win32" && (lstatSync(binary).mode & 0o111) === 0)
    throw new Error("剪贴板 helper 缺执行权限；请重新安装。");
  return { binary, manifest };
}
