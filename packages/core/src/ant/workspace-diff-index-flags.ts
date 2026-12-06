import { createHash } from "node:crypto";

import { gitStagePathText, parseCapturedGitIndex } from "./hunt-git-index.js";
import type { CapturedGitIndexFlagsEntry } from "./hunt-git-index.js";
import type { GitObjectInputs, GitSparseOrigin, GitStageInput } from "./hunt-git-objects-types.js";

export interface WorkspaceDiffStageFlags {
  readonly stage: GitStageInput;
  readonly skipWorktree: boolean;
  readonly assumeUnchanged: boolean;
  readonly intentToAdd: boolean;
  readonly sparseInherited: boolean;
}
export interface WorkspaceDiffIndexFlags {
  readonly stages: readonly WorkspaceDiffStageFlags[];
  readonly sparse: readonly Readonly<{ origin: GitSparseOrigin; assumeUnchanged: boolean }>[];
}

/** Serialized EWAH is bounded by the same captured shared-index entries, never by caller text. */
function bitmap(
  raw: Buffer,
  start: number,
  limit: number,
): Readonly<{ bits: Set<number>; next: number }> {
  if (start + 8 > raw.length) throw new Error("原split-index bitmap头截断。");
  const bitSize = raw.readUInt32BE(start),
    count = raw.readUInt32BE(start + 4);
  const end = start + 8 + count * 8;
  if (
    bitSize > limit ||
    count === 0 ||
    count > 2 * Math.ceil(limit / 64) + 1 ||
    end + 4 > raw.length
  )
    throw new Error("原split-index bitmap越过同shared entries或原字节边界。");
  const bits = new Set<number>();
  let word = 0,
    position = 0,
    lastHeader = -1;
  const append = (value: bigint): void => {
    const available = Math.min(64, bitSize - position);
    if (available <= 0 || (available < 64 && value >> BigInt(available) !== 0n))
      throw new Error("原split-index bitmap超过声明位数。");
    for (let bit = 0; bit < available; bit++)
      if ((value & (1n << BigInt(bit))) !== 0n) bits.add(position + bit);
    position += 64;
  };
  while (word < count) {
    lastHeader = word;
    const header = raw.readBigUInt64BE(start + 8 + word++ * 8);
    const run = Number((header >> 1n) & 0xffffffffn),
      literals = Number(header >> 33n);
    if (word + literals > count || position / 64 + run + literals > Math.ceil(bitSize / 64))
      throw new Error("原split-index bitmap run/literals越界。");
    if ((header & 1n) === 0n) position += run * 64;
    else for (let index = 0; index < run; index++) append(0xffffffffffffffffn);
    for (let index = 0; index < literals; index++)
      append(raw.readBigUInt64BE(start + 8 + word++ * 8));
  }
  if (position / 64 !== Math.ceil(bitSize / 64) || raw.readUInt32BE(end) !== lastHeader)
    throw new Error("原split-index bitmap位数或当前RLW位置无效。");
  return { bits, next: end + 4 };
}

function entries(objects: GitObjectInputs): readonly CapturedGitIndexFlagsEntry[] {
  const format = objects.context.format.objectFormat,
    width = format === "sha1" ? 20 : 32;
  objects.index.assert();
  const main = parseCapturedGitIndex(objects.index.bytes, format, true);
  if (main.entryFlags === undefined || main.splitLink === undefined)
    throw new Error("同原index未发行完整标志。");
  if (main.checksum !== objects.indexChecksum) throw new Error("同index checksum事实发生变化。");
  const link = main.splitLink;
  if (link === null) {
    if (objects.sharedIndex !== null) throw new Error("同index缺link却带shared来源。");
    return main.entryFlags;
  }
  let shared: readonly CapturedGitIndexFlagsEntry[] = [];
  if (main.sharedOID !== null) {
    const capture = objects.sharedIndex;
    if (capture === null || capture.proof.state !== "file")
      throw new Error("同split-index缺原shared文件。");
    capture.assert();
    const parsed = parseCapturedGitIndex(capture.bytes, format, true);
    if (
      parsed.checksum !== "verified" ||
      parsed.splitLink !== null ||
      parsed.entryFlags === undefined ||
      createHash(format).update(capture.bytes.subarray(0, -width)).digest("hex") !== main.sharedOID
    )
      throw new Error("原shared checksum/OID/link身份未确认。");
    shared = parsed.entryFlags;
  } else if (objects.sharedIndex !== null) throw new Error("原零sharedOID不能引用shared文件。");
  if (link.length === width) return [...shared, ...main.entryFlags];
  const deleted = bitmap(link, width, shared.length),
    replaced = bitmap(link, deleted.next, shared.length);
  if (replaced.next !== link.length || replaced.bits.size > main.entryFlags.length)
    throw new Error("原split-index bitmap尾部或replacement数量无效。");
  const positions = [...replaced.bits].sort((left, right) => left - right);
  const substitutions = new Map<number, CapturedGitIndexFlagsEntry>();
  for (const [offset, position] of positions.entries()) {
    const original = shared[position],
      replacement = main.entryFlags[offset];
    if (
      deleted.bits.has(position) ||
      original === undefined ||
      replacement === undefined ||
      replacement.rawPath.length !== 0
    )
      throw new Error("原split-index replacement缺原名字或与delete冲突。");
    substitutions.set(
      position,
      Object.freeze({ ...replacement, rawPath: Buffer.from(original.rawPath) }),
    );
  }
  return [
    ...shared.flatMap((entry, index) =>
      deleted.bits.has(index) ? [] : [substitutions.get(index) ?? entry],
    ),
    ...main.entryFlags.slice(positions.length),
  ];
}

/** Flags are joined to the original native complete graph; parser bytes never mint read permission. */
export function workspaceDiffIndexFlags(objects: GitObjectInputs): WorkspaceDiffIndexFlags {
  objects.assert();
  if (objects.index.proof.state === "absent") {
    if (
      objects.stages.length !== 0 ||
      objects.sparseOrigins.length !== 0 ||
      objects.sharedIndex !== null
    )
      throw new Error("原缺失index与实际stage来源矛盾。");
    return Object.freeze({ stages: Object.freeze([]), sparse: Object.freeze([]) });
  }
  if (objects.index.proof.state !== "file") throw new Error("原index不是完整已捕获普通文件。");
  const found = new Map<string, CapturedGitIndexFlagsEntry>(),
    used = new Set<string>();
  for (const entry of entries(objects)) {
    const sparse = entry.mode === 0o040000,
      path = gitStagePathText(entry.rawPath, sparse);
    if (
      ![0o040000, 0o100644, 0o100755, 0o120000, 0o160000].includes(entry.mode) ||
      (sparse && (entry.stage !== 0 || !entry.skipWorktree || entry.intentToAdd)) ||
      (entry.intentToAdd && entry.stage !== 0)
    )
      throw new Error("原index mode/stage/intent/sparse标志矛盾。");
    const key = path + ":" + entry.stage;
    if (found.has(key)) throw new Error("同二进制index重复路径stage。");
    found.set(key, entry);
  }
  const sparse = objects.sparseOrigins.map((origin) => {
    const key = origin.path + ":0",
      entry = found.get(key);
    if (
      entry === undefined ||
      entry.mode !== 0o040000 ||
      entry.oid !== origin.oid ||
      !entry.skipWorktree
    )
      throw new Error("原稀疏目录native tuple与同index标志不符。");
    used.add(key);
    return Object.freeze({ origin, assumeUnchanged: entry.assumeUnchanged });
  });
  const stages = objects.stages.map((stage) => {
    const origin = stage.sparseOrigin,
      key = origin === null ? stage.path + ":" + stage.stage : origin.path + ":0";
    const entry = found.get(key);
    if (
      entry === undefined ||
      entry.skipWorktree !== stage.skipWorktree ||
      (origin === null &&
        (entry.oid !== stage.oid || entry.mode !== Number.parseInt(stage.mode, 8))) ||
      (origin !== null && (entry.mode !== 0o040000 || entry.oid !== origin.oid))
    )
      throw new Error("原native完整stage与二进制index来源标志不符。");
    used.add(key);
    return Object.freeze({
      stage,
      skipWorktree: entry.skipWorktree,
      assumeUnchanged: entry.assumeUnchanged,
      intentToAdd: origin === null && entry.intentToAdd,
      sparseInherited: origin !== null,
    });
  });
  if (used.size !== found.size) throw new Error("原二进制index存在未在原完整native图确认的条目。");
  objects.assert();
  return Object.freeze({ stages: Object.freeze(stages), sparse: Object.freeze(sparse) });
}
