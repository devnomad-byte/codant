import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";

export interface CapturedGitIndexFlagsEntry {
  readonly rawPath: Buffer;
  readonly oid: string;
  readonly mode: number;
  readonly stage: number;
  readonly skipWorktree: boolean;
  readonly assumeUnchanged: boolean;
  readonly intentToAdd: boolean;
}

export function parseCapturedGitIndex(
  raw: Buffer,
  format: "sha1" | "sha256",
  includeEntryFlags = false,
): {
  entryFlags?: readonly CapturedGitIndexFlagsEntry[];
  splitLink?: Buffer | null;
  sharedOID: string | null;
  checksum: "verified" | "omitted";
  sparseEntries: readonly {
    rawPath: Buffer;
    oid: string;
    stage: number;
    skipWorktree: boolean;
  }[];
} {
  const width = format === "sha1" ? 20 : 32,
    end = raw.length - width;
  if (end < 12 || raw.toString("latin1", 0, 4) !== "DIRC")
    throw new Error("原index头截断或签名无效");
  const version = raw.readUInt32BE(4),
    count = raw.readUInt32BE(8);
  if (version < 2 || version > 4 || count > Math.floor((end - 12) / (43 + width)))
    throw new Error("原index版本或条目边界无效");
  if (includeEntryFlags && count > 30_000)
    throw new RangeError("只读差异index超过1万路径的三stage预算，未截断。");
  const entryFlags: CapturedGitIndexFlagsEntry[] = [];
  let splitLink: Buffer | null = null;
  const tail = raw.subarray(end),
    checksum = tail.some((byte) => byte !== 0) ? "verified" : "omitted";
  if (
    checksum === "verified" &&
    !createHash(format).update(raw.subarray(0, end)).digest().equals(tail)
  )
    throw new Error("原index checksum不匹配");
  const sparseEntries: {
    rawPath: Buffer;
    oid: string;
    stage: number;
    skipWorktree: boolean;
  }[] = [];
  let previousPath: Buffer = Buffer.alloc(0);
  let offset = 12,
    previousLength = 0;
  for (let entry = 0; entry < count; entry++) {
    const start = offset,
      flagsAt = start + 40 + width;
    if (flagsAt + 2 > end) throw new Error("原index条目截断");
    const flags = raw.readUInt16BE(flagsAt);
    offset = flagsAt + 2;
    let extended = 0;
    if (flags & 0x4000) {
      if (version === 2 || offset + 2 > end || (raw.readUInt16BE(offset) & ~0x6000) !== 0)
        throw new Error("原index extended flags无效");
      extended = raw.readUInt16BE(offset);
      offset += 2;
    }
    let copy = 0;
    if (version === 4) {
      let strip = 0,
        byte = 0,
        size = 0;
      do {
        if (offset >= end || ++size > 10) throw new Error("原index v4 varint截断或溢出");
        byte = raw[offset++] as number;
        strip = strip * 128 + (byte & 127);
        if (!Number.isSafeInteger(strip)) throw new Error("原index v4 varint溢出");
        if (byte & 128) strip++;
      } while (byte & 128);
      if (includeEntryFlags && entry === 0 && strip !== 0)
        throw new Error("原index v4首路径前缀越界");
      if (entry !== 0 && strip > previousLength) throw new Error("原index v4前缀越界");
      copy = entry === 0 ? 0 : previousLength - strip;
    }
    const nul = raw.indexOf(0, offset);
    if (nul < offset || nul >= end) throw new Error("原index路径缺NUL");
    previousPath = Buffer.concat([previousPath.subarray(0, copy), raw.subarray(offset, nul)]);
    if (raw.readUInt32BE(start + 24) === 0o040000)
      sparseEntries.push(
        Object.freeze({
          rawPath: Buffer.from(previousPath),
          oid: raw.subarray(start + 40, start + 40 + width).toString("hex"),
          stage: (flags >> 12) & 3,
          skipWorktree: (extended & 0x4000) !== 0,
        }),
      );
    if (includeEntryFlags)
      entryFlags.push(
        Object.freeze({
          rawPath: Buffer.from(previousPath),
          oid: raw.subarray(start + 40, start + 40 + width).toString("hex"),
          mode: raw.readUInt32BE(start + 24),
          stage: (flags >> 12) & 3,
          skipWorktree: (extended & 0x4000) !== 0,
          assumeUnchanged: (flags & 0x8000) !== 0,
          intentToAdd: (extended & 0x2000) !== 0,
        }),
      );
    previousLength = copy + nul - offset;
    if ((flags & 0x0fff) !== 0x0fff && (flags & 0x0fff) !== previousLength)
      throw new Error("原index路径长度字段不匹配");
    offset = nul + 1;
    if (version !== 4) {
      const aligned = start + Math.ceil((offset - start) / 8) * 8;
      if (aligned > end || raw.subarray(offset, aligned).some((byte) => byte !== 0))
        throw new Error("原index padding越界或非零");
      offset = aligned;
    }
  }
  let sharedOID: string | null = null,
    linked = false;
  while (offset < end) {
    if (offset + 8 > end) throw new Error("原index extension头截断");
    const signature = raw.toString("latin1", offset, offset + 4),
      size = raw.readUInt32BE(offset + 4);
    offset += 8;
    if (size > end - offset) throw new Error("原index extension越界");
    if (signature === "link") {
      if (linked || size < width) throw new Error("原index重复或截断link");
      linked = true;
      if (includeEntryFlags) splitLink = Buffer.from(raw.subarray(offset, offset + size));
      const oid = raw.subarray(offset, offset + width);
      if (oid.some((byte) => byte !== 0)) sharedOID = oid.toString("hex");
    } else if (signature !== "sdir" && !/^[A-Z]/.test(signature))
      throw new Error("原index未知mandatory extension：" + signature);
    offset += size;
  }
  return {
    sharedOID,
    checksum,
    sparseEntries: Object.freeze(sparseEntries),
    ...(includeEntryFlags ? { entryFlags: Object.freeze(entryFlags), splitLink } : {}),
  };
}

import type { GitRepositoryContext } from "./hunt-git-context.js";
import type { GitStageMode } from "./hunt-git-objects-types.js";

export type GitNativeIndexRecord = {
  raw: Buffer;
  rawPath: Buffer;
  path: string;
  mode: "040000" | GitStageMode;
  oid: string;
  stage: 0 | 1 | 2 | 3;
  skipWorktree: boolean;
};
const oidPattern = (context: GitRepositoryContext): RegExp =>
  new RegExp("^[0-9a-f]{" + (context.format.objectFormat === "sha1" ? 40 : 64) + "}$", "u");

export function gitStagePathText(raw: Buffer, sparse: boolean): string {
  if (raw.length === 0 || raw.length > 4096 || raw.includes(0))
    throw new Error("原stage/tree路径为空或超预算");
  const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(raw),
    value = sparse && text.endsWith("/") ? text.slice(0, -1) : text;
  const hostRoot = resolve(".");
  const hostProjection = relative(hostRoot, resolve(hostRoot, ...value.split("/")))
    .split(sep)
    .join("/");
  if (
    !Buffer.from(text).equals(raw) ||
    value === "" ||
    value.startsWith("/") ||
    isAbsolute(value) ||
    hostProjection !== value ||
    value
      .split("/")
      .some(
        (part) =>
          part === "" ||
          part === "." ||
          part === ".." ||
          part.includes(sep) ||
          filesystemPathKey(part) === filesystemPathKey(".git"),
      ) ||
    (sparse ? !text.endsWith("/") : text.endsWith("/"))
  )
    throw new Error("原stage/tree路径不在实际仓库坐标");
  return text;
}
export function parseCapturedGitStageRecords(
  raw: Buffer,
  context: GitRepositoryContext,
  allowSparse: boolean,
): GitNativeIndexRecord[] {
  const result: GitNativeIndexRecord[] = [],
    unique = new Set<string>(),
    stages = new Map<string, number>();
  for (let offset = 0; offset < raw.length;) {
    const end = raw.indexOf(0, offset);
    if (end < 0 || end - offset > 4192) throw new Error("原stage记录缺完整NUL或超预算");
    const item = raw.subarray(offset, end),
      tab = item.indexOf(9),
      header = item.subarray(0, tab).toString("latin1");
    const match = /^([HSM]) (040000|100644|100755|120000|160000) ([0-9a-f]+) ([0-3])$/u.exec(
      header,
    );
    if (tab < 0 || match === null) throw new Error("原stage模式/OID/tag/stage无效");
    const oid = match[3];
    if (oid === undefined || !oidPattern(context).test(oid))
      throw new Error("原stage模式/OID/tag/stage无效");
    const mode = match[2] as GitNativeIndexRecord["mode"],
      stage = Number(match[4]) as GitNativeIndexRecord["stage"],
      skipWorktree = match[1] === "S";
    if (
      (stage === 0 && match[1] === "M") ||
      (stage !== 0 && match[1] === "H") ||
      (mode === "040000" && (!allowSparse || stage !== 0 || !skipWorktree))
    )
      throw new Error("原stage/skip/040000语义未确认");
    const rawPath = Buffer.from(item.subarray(tab + 1)),
      path = gitStagePathText(rawPath, mode === "040000"),
      key = rawPath.toString("hex") + ":" + stage;
    if (unique.has(key)) throw new Error("原stage重复元组");
    unique.add(key);
    const prior = stages.get(path) ?? 0,
      next = prior | (1 << stage);
    if ((next & 1) !== 0 && (next & 14) !== 0) throw new Error("原stage0与冲突stage同路径并存");
    stages.set(path, next);
    if (stages.size > 100000 || result.length >= 300000)
      throw new RangeError("原完整stage图超10万路径预算");
    result.push({
      raw: Buffer.from(raw.subarray(offset, end + 1)),
      rawPath,
      path,
      mode,
      oid,
      stage,
      skipWorktree,
    });
    offset = end + 1;
  }
  return result;
}
