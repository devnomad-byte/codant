import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export type HuntAdapterInput = Readonly<{
  path: string;
  version: string;
  bytes: number;
  sha256: string;
  firstCloseConfirmed: true;
}>;
/** Preserve the actual first read; later reads and report merges may only confirm it. */
export function recordHuntAdapterInput(
  inputs: Map<string, HuntAdapterInput>,
  input: HuntAdapterInput,
): HuntAdapterInput {
  const first = inputs.get(input.path);
  if (
    input.firstCloseConfirmed !== true ||
    (first !== undefined &&
      (first.version !== input.version ||
        first.bytes !== input.bytes ||
        first.sha256 !== input.sha256 ||
        first.firstCloseConfirmed !== true))
  )
    throw new Error("checker同路径读取事实冲突，保留原首次输入");
  if (first !== undefined) return first;
  if (inputs.size >= 100000) throw new Error("checker完整实际输入超过100000项预算");
  Object.freeze(input);
  inputs.set(input.path, input);
  return input;
}
export function huntAdapterPath(root: string, path: string): string {
  const absolute = resolve(root, path),
    rel = relative(root, absolute);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
    throw new Error("固定checker输入越出本次获准根");
  return absolute;
}
/** Shared by real compiler, linter and artifact readers: complete original FD bytes and one close. */
export function readHuntAdapterFile(
  path: string,
  allowedRoots: readonly string[],
): { bytes: Buffer; input: HuntAdapterInput } {
  if (
    !allowedRoots.some((root) => {
      const rel = relative(root, path);
      return (
        rel === "" ||
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
      );
    })
  )
    throw new Error(`checker读取未获准输入：${path}`);
  const version = (s: BigIntStats) =>
    JSON.stringify(
      [s.dev, s.ino, s.uid, s.gid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].map(String),
    );
  const first = lstatSync(path, { bigint: true });
  if (!first.isFile() || first.isSymbolicLink() || realpathSync.native(path) !== path)
    throw new Error("checker输入必须是原获准直接文件");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let failure: unknown, result: { bytes: Buffer; input: HuntAdapterInput } | undefined;
  try {
    const owned = fstatSync(fd, { bigint: true });
    if (
      version(owned) !== version(first) ||
      !Number.isSafeInteger(Number(owned.size)) ||
      owned.size < 0n ||
      owned.size > BigInt(32 * 1024 * 1024)
    )
      throw new Error("checker原FD版本或输入预算不匹配");
    const bytes = Buffer.alloc(Number(owned.size));
    let offset = 0;
    while (offset < bytes.length) {
      const size = Math.min(65536, bytes.length - offset),
        count = readSync(fd, bytes, offset, size, offset);
      if (!Number.isSafeInteger(count) || count < 1 || count > size)
        throw new Error("checker原输入完整读取未确认");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true }),
      named = lstatSync(path, { bigint: true });
    if (
      version(after) !== version(owned) ||
      version(named) !== version(after) ||
      named.isSymbolicLink()
    )
      throw new Error("checker原输入在读取期间变化");
    result = {
      bytes,
      input: Object.freeze({
        path,
        version: version(after),
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        firstCloseConfirmed: true,
      }),
    };
  } catch (error) {
    failure = error;
  }
  try {
    closeSync(fd);
  } catch (error) {
    throw failure === undefined
      ? error
      : new AggregateError([failure, error], "checker原读取及首次FD关闭均未确认", {
          cause: failure,
        });
  }
  if (failure !== undefined) throw failure;
  if (result === undefined) throw new Error("checker原完整输入未返回");
  return result;
}
export function huntCompilerText(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const copy = Buffer.from(bytes.subarray(2));
    if (copy.length % 2 !== 0) throw new Error("compiler UTF16输入不完整");
    return copy.swap16().toString("utf16le");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
