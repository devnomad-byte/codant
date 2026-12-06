import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";

import { DIFF_MAX_LINES_PER_FILE, DIFF_MAX_TOTAL_CHARS, diffLines } from "@codant/core/ant";
import type { HuntMergeCandidate, HuntMergeNode, HuntTreeEntry } from "@codant/core/ant";
import { nativeExecutableBits } from "@codant/core/platform";

export interface ScoutCandidateDiff {
  readonly text: string;
  readonly sha256: string;
  readonly changedPaths: readonly string[];
}

/** Complete signed trees supply the review, including effects absent from the tool change ledger. */
export async function buildScoutCandidateDiff(
  candidate: HuntMergeCandidate,
  guard: () => void,
): Promise<ScoutCandidateDiff> {
  const assert = (): void => {
    guard();
    candidate.assertCurrent();
  };
  assert();
  if (!candidate.complete || candidate.status !== "clean" || candidate.conflicts.length !== 0)
    throw new Error("兵蚁审查需要同原producer完成的完整无冲突候选");
  await candidate.check();
  assert();
  const ours = new Map(candidate.ours.entries.map((entry) => [entry.path, entry]));
  const nodes = new Map(candidate.nodes.map((node) => [node.path, node]));
  if (ours.size !== candidate.ours.entries.length || nodes.size !== candidate.nodes.length)
    throw new Error("完整审查树包含重复原路径，不能采用覆盖后的Map");
  const paths = [...new Set([...ours.keys(), ...nodes.keys()])].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  const sections: string[] = [];
  let total = 0;
  const add = (section: string): void => {
    total += section.length + (sections.length === 0 ? 0 : 2);
    if (total > DIFF_MAX_TOTAL_CHARS)
      throw new Error(`完整候选审查超过 ${DIFF_MAX_TOTAL_CHARS} 字符；保留全部成果，未裁剪验收`);
    sections.push(section);
  };
  add(
    JSON.stringify({
      version: 1,
      source: "complete-host-candidate-diff",
      identity: candidate.identity,
      artifactId: candidate.artifactId,
      candidateSHA256: candidate.sha256,
      baseSHA256: candidate.baseSHA256,
      oursSHA256: candidate.oursSHA256,
      theirsSHA256: candidate.theirsSHA256,
      graph: candidate.graph,
      mode: candidate.mode,
      complete: true,
      totalBeforeEntries: ours.size,
      totalCandidateEntries: nodes.size,
      exclusions: candidate.exclusions,
    }),
  );
  const mode = (entry: HuntTreeEntry | HuntMergeNode | undefined): string | undefined =>
    entry === undefined
      ? undefined
      : nativeExecutableBits()
        ? String(BigInt(entry.mode) & 0o777n)
        : entry.type;
  const facts = (entry: HuntTreeEntry | HuntMergeNode | undefined): unknown =>
    entry === undefined
      ? { type: "absent" }
      : {
          type: entry.type,
          mode: entry.mode,
          bytes: entry.bytes,
          sha256: entry.sha256,
          comparisonSHA256: entry.comparisonSHA256,
          linkTargetBase64: entry.targetBytes,
          ...(entry.type === "symlink" && "materializedTargetBytes" in entry
            ? { materializedLinkTargetBase64: entry.materializedTargetBytes }
            : {}),
        };
  const read = async (
    entry: HuntTreeEntry | HuntMergeNode,
    pump: (accept: (bytes: Buffer) => Promise<void>) => Promise<void>,
  ): Promise<Buffer> => {
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > 32 * 1024 * 1024)
      throw new Error(`完整审查原文件超出32MiB读取预算：${JSON.stringify(entry.path)}`);
    if (entry.sha256 === null) throw new Error("完整审查原文件缺真实hash");
    let count = 0;
    const chunks: Buffer[] = [],
      hash = createHash("sha256");
    await pump(async (raw) => {
      assert();
      count += raw.length;
      if (count > entry.bytes) throw new Error("完整审查原文件超过signed长度");
      const copy = Buffer.from(raw);
      hash.update(copy);
      chunks.push(copy);
    });
    assert();
    if (count !== entry.bytes || hash.digest("hex") !== entry.sha256)
      throw new Error("完整审查原文件字节/hash与同producer签发事实不符");
    return Buffer.concat(chunks);
  };
  const changedPaths: string[] = [];
  for (const path of paths) {
    assert();
    const before = ours.get(path),
      after = nodes.get(path);
    if (
      before?.type === after?.type &&
      before?.comparisonSHA256 === after?.comparisonSHA256 &&
      mode(before) === mode(after)
    )
      continue;
    changedPaths.push(path);
    add(JSON.stringify({ path, before: facts(before), after: facts(after) }));
    const unchangedFile =
      before?.type === "file" && after?.type === "file" && before.sha256 === after.sha256;
    if (unchangedFile || (before?.type !== "file" && after?.type !== "file")) continue;
    const oldBytes =
      before?.type === "file"
        ? await read(before, (accept) => candidate.ours.pump(before, accept))
        : Buffer.alloc(0);
    const newBytes =
      after?.type === "file"
        ? await read(after, (accept) => candidate.pump(after, accept))
        : Buffer.alloc(0);
    if (isUtf8(oldBytes) && isUtf8(newBytes) && !oldBytes.includes(0) && !newBytes.includes(0)) {
      const lines = diffLines(oldBytes.toString("utf8"), newBytes.toString("utf8"), {
        includeLineEndings: true,
      });
      if (lines.length > DIFF_MAX_LINES_PER_FILE)
        throw new Error(
          `完整候选审查超过单文件 ${DIFF_MAX_LINES_PER_FILE} 行：${JSON.stringify(path)}`,
        );
      add(JSON.stringify({ path, encoding: "utf8-line-diff", lineEndings: "included", lines }));
    } else {
      if (
        4 * Math.ceil(oldBytes.length / 3) + 4 * Math.ceil(newBytes.length / 3) >
        DIFF_MAX_TOTAL_CHARS - total
      )
        throw new Error(`完整二进制审查超过剩余预算：${JSON.stringify(path)}；未仅凭摘要签发通过`);
      add(
        JSON.stringify({
          path,
          encoding: "base64-full-bytes",
          before: oldBytes.toString("base64"),
          after: newBytes.toString("base64"),
        }),
      );
    }
  }
  const signed = new Set(candidate.changedPaths);
  if (
    signed.size !== candidate.changedPaths.length ||
    signed.size !== changedPaths.length ||
    changedPaths.some((path) => !signed.has(path))
  )
    throw new Error("完整枚举变化与原candidate签发变化集不一致");
  add(
    JSON.stringify({
      changedPaths,
      complete: true,
      truncated: false,
      absenceAndMoveRepresentedByFullBeforeAfter: true,
    }),
  );
  await candidate.check();
  assert();
  const text = sections.join("\n\n");
  return Object.freeze({
    text,
    sha256: createHash("sha256").update(text).digest("hex"),
    changedPaths: Object.freeze(changedPaths),
  });
}
