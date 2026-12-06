import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";

import { parsePatch } from "./patch-format.js";
import type { PatchHunk, UpdateChunk } from "./patch-format.js";
import { seekSequence } from "./patch-seek.js";
import type { SequenceWork } from "./patch-seek.js";
import { FileVersionCloseFailure, readFileSnapshot, snapshotMatches } from "./file-version.js";
import type { FileSnapshot } from "./file-version.js";
import type { WriteToolContext } from "./edit-tools.js";
import { capturePatchAncestor, captureWriteRoot, captureWritableTargets } from "./write-domain.js";
import type { PatchAncestorWitness, WriteRoot, WriteTarget } from "./write-domain.js";
import type { ToolResult } from "./tools.js";

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_PLAN_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_LINES = 262144;
const MAX_MATCH_WORK = 64 * 1024 * 1024;

export interface PatchFailure {
  readonly file: string;
  readonly hunkIndex: number;
  readonly line?: number;
  readonly reason: string;
  /** Host-only original cause; never an alternative permission or commit identity. */
  readonly cause?: unknown;
}

interface OperationBase {
  readonly hunkIndex: number;
  readonly ancestors: readonly PatchAncestorWitness[];
}
export type PlannedPatchOperation =
  | (OperationBase & {
      readonly kind: "add";
      readonly hunk: PatchHunk & { kind: "add" };
      readonly target: WriteTarget;
      readonly content: Buffer;
      readonly digest: string;
    })
  | (OperationBase & {
      readonly kind: "delete";
      readonly hunk: PatchHunk & { kind: "delete" };
      readonly source: WriteTarget;
      readonly snapshot: FileSnapshot;
    })
  | (OperationBase & {
      readonly kind: "update" | "move";
      readonly hunk: PatchHunk & { kind: "update" };
      readonly source: WriteTarget;
      readonly target: WriteTarget;
      readonly snapshot: FileSnapshot;
      readonly content: Buffer;
      readonly digest: string;
    });

export interface PatchPlan {
  readonly root: WriteRoot;
  readonly operations: readonly PlannedPatchOperation[];
  readonly sourceBytes: number;
  readonly contentBytes: number;
  readonly matchWork: number;
}
export type PatchPlanningResult =
  | { readonly ok: true; readonly plan: PatchPlan }
  | {
      readonly ok: false;
      readonly summary: readonly string[];
      readonly failures: readonly PatchFailure[];
      readonly readFailure?: ToolResult["readFailure"];
    };

function within(root: string, target: string): boolean {
  const child = relative(root, target);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function collides(left: WriteTarget, right: WriteTarget): boolean {
  return (
    left.key === right.key ||
    left.entities.some((entity) => right.entities.includes(entity)) ||
    left.candidates.some((candidate) => right.candidates.includes(candidate)) ||
    within(left.path, right.path) ||
    within(right.path, left.path) ||
    within(left.physical, right.physical) ||
    within(right.physical, left.physical)
  );
}

function freezeHunk(hunk: PatchHunk): void {
  if (hunk.kind === "update") {
    for (const chunk of hunk.chunks) {
      for (const context of chunk.contextLines) Object.freeze(context);
      Object.freeze(chunk.contextLines);
      Object.freeze(chunk.oldLines);
      Object.freeze(chunk.newLines);
      Object.freeze(chunk);
    }
    Object.freeze(hunk.chunks);
  }
  Object.freeze(hunk);
}

/** All business targets and contents are captured before approval; no plan performs writes. */
export async function planPatch(
  patchText: string,
  ctx: WriteToolContext,
): Promise<PatchPlanningResult> {
  const parsed = parsePatch(patchText);
  if ("error" in parsed)
    return {
      ok: false,
      summary: [],
      failures: [
        { file: "-", hunkIndex: 0, line: parsed.error.line, reason: parsed.error.message },
      ],
    };
  const failures: PatchFailure[] = [];
  const fail = (file: string, hunkIndex: number, error: unknown): void => {
    const reason = error instanceof Error ? error.message : String(error);
    failures.push(Object.freeze({ file, hunkIndex, reason, cause: error }));
  };
  let root: WriteRoot;
  try {
    root = captureWriteRoot(ctx.workspaceRoot);
  } catch (error) {
    fail("-", 0, error);
    return { ok: false, summary: [], failures };
  }
  const scoped: {
    hunk: PatchHunk;
    hunkIndex: number;
    source: WriteTarget;
    target: WriteTarget;
    ancestors: readonly PatchAncestorWitness[];
  }[] = [];
  const seen: { target: WriteTarget; hunkIndex: number }[] = [];
  const resourceKeys = new Set<string>();
  for (let hunkIndex = 0; hunkIndex < parsed.hunks.length; hunkIndex += 1) {
    const hunk = parsed.hunks[hunkIndex];
    if (hunk === undefined) continue;
    freezeHunk(hunk);
    try {
      const paths = [
        hunk.path,
        ...(hunk.kind === "update" && hunk.movePath !== undefined ? [hunk.movePath] : []),
      ];
      const targets = captureWritableTargets(root, paths);
      const source = targets[0],
        target = targets[1] ?? source;
      if (source === undefined || target === undefined) throw new Error("补丁缺少原目标身份");
      let conflict = false;
      for (const captured of targets) {
        for (const previous of seen) {
          if (collides(captured, previous.target)) {
            fail(
              hunk.path,
              hunkIndex,
              new Error(
                `补丁目标与原第 ${previous.hunkIndex + 1} 个操作重复、别名、同实体或祖先/后代冲突`,
              ),
            );
            conflict = true;
            break;
          }
        }
        seen.push({ target: captured, hunkIndex });
        resourceKeys.add(captured.path.replaceAll(sep, "/").toLowerCase());
        resourceKeys.add(captured.physical.replaceAll(sep, "/").toLowerCase());
      }
      if (conflict) continue;
      if (hunk.kind === "add" && !target.missing)
        throw new Error("Add File 只接受原缺失目标，现有文件不能覆盖");
      if (hunk.kind !== "add" && source.missing) throw new Error("补丁源文件原本不存在");
      if (hunk.kind === "update" && hunk.movePath !== undefined && !target.missing)
        throw new Error("Move 只接受原缺失目标");
      const ancestors = Object.freeze(targets.map((item) => capturePatchAncestor(root, item)));
      scoped.push({ hunk, hunkIndex, source, target, ancestors });
    } catch (error) {
      fail(hunk.path, hunkIndex, error);
    }
  }
  if (resourceKeys.size > 256) {
    fail("-", 0, new Error("单次补丁超过原 256 个资源 key 上限"));
    return { ok: false, summary: [], failures: Object.freeze(failures) };
  }
  const operations: PlannedPatchOperation[] = [];
  const work: SequenceWork = { remaining: MAX_MATCH_WORK };
  let sourceBytes = 0,
    contentBytes = 0;
  for (const { hunk, hunkIndex, source, target, ancestors } of scoped) {
    try {
      if (hunk.kind === "add") {
        const bytes = Buffer.byteLength(hunk.contents, "utf8");
        if (sourceBytes + contentBytes + bytes > MAX_PLAN_BYTES)
          throw new RangeError("补丁源与规划内容超过 32MiB 聚合上限");
        const content = Buffer.from(hunk.contents, "utf8");
        contentBytes += content.length;
        operations.push(
          Object.freeze({
            kind: "add",
            hunk,
            hunkIndex,
            ancestors,
            target,
            content,
            digest: createHash("sha256").update(content).digest("hex"),
          }),
        );
        continue;
      }
      const observed = ctx.readFileState.getEntry(source.path)?.version;
      if (observed === undefined) throw new Error("须先 read_file 再修改（read-before-edit 纪律）");
      const snapshot = await readFileSnapshot(
        source.path,
        Math.min(MAX_SOURCE_BYTES, MAX_PLAN_BYTES - sourceBytes - contentBytes),
      );
      sourceBytes += snapshot.content.length;
      if (!snapshotMatches(snapshot, observed))
        throw new Error("文件自读取后被外部修改（stale），请重新 read_file");
      Object.freeze(snapshot);
      if (hunk.kind === "delete") {
        operations.push(
          Object.freeze({ kind: "delete", hunk, hunkIndex, ancestors, source, snapshot }),
        );
        continue;
      }
      let content: Buffer;
      if (hunk.movePath !== undefined && hunk.chunks.length === 0) content = snapshot.content;
      else {
        const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          snapshot.content,
        );
        const applied = applyChunks(original, hunk.chunks, work);
        if ("error" in applied) throw new Error(applied.error.message);
        const bytes = Buffer.byteLength(applied.text, "utf8");
        if (sourceBytes + contentBytes + bytes > MAX_PLAN_BYTES)
          throw new RangeError("补丁源与规划内容超过 32MiB 聚合上限");
        content = Buffer.from(applied.text, "utf8");
      }
      if (sourceBytes + contentBytes + content.length > MAX_PLAN_BYTES)
        throw new RangeError("补丁源与规划内容超过 32MiB 聚合上限");
      contentBytes += content.length;
      operations.push(
        Object.freeze({
          kind: hunk.movePath === undefined ? "update" : "move",
          hunk,
          hunkIndex,
          ancestors,
          source,
          target,
          snapshot,
          content,
          digest: createHash("sha256").update(content).digest("hex"),
        }),
      );
    } catch (error) {
      fail(hunk.path, hunkIndex, error);
      if (error instanceof FileVersionCloseFailure)
        return {
          ok: false,
          summary: [],
          failures: Object.freeze(failures),
          readFailure: {
            kind: "unconfirmed",
            cause: error.cause,
            confirmClose: error.confirmClose,
          },
        };
    }
  }
  if (failures.length > 0) return { ok: false, summary: [], failures: Object.freeze(failures) };
  return {
    ok: true,
    plan: Object.freeze({
      root,
      operations: Object.freeze(operations),
      sourceBytes,
      contentBytes,
      matchWork: MAX_MATCH_WORK - work.remaining,
    }),
  };
}

/** 逐 chunk 定位+替换（顺序约束：后一 chunk 在前一之后）。 */
function applyChunks(
  original: string,
  chunks: readonly UpdateChunk[],
  work: SequenceWork,
): { text: string } | { error: { line?: number; message: string } } {
  const lines = original.split(/\r\n|\n|\r/, MAX_SOURCE_LINES + 2);
  if (original === "" || /[\r\n]$/.test(original)) lines.pop();
  if (lines.length > MAX_SOURCE_LINES)
    return { error: { message: "Update 原文件超过 262144 行上限" } };
  const offsets = new Uint32Array(lines.length + 1);
  const newline = original.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    offset += (lines[i] ?? "").length;
    if (original[offset] === "\r" && original[offset + 1] === "\n") offset += 2;
    else if (original[offset] === "\r" || original[offset] === "\n") offset += 1;
    offsets[i + 1] = offset;
  }
  // 全定位于原正文；组装直接复制原字节片段，容差匹配不改写上下文。
  const located: { chunk: UpdateChunk; index: number }[] = [];
  let searchStart = 0;
  for (const chunk of chunks) {
    let effectiveStart = searchStart;
    if (chunk.anchor !== undefined && chunk.anchor.length > 0) {
      const anchorIndex = seekSequence(lines, [chunk.anchor], searchStart, false, work);
      if (anchorIndex === undefined) {
        return { error: { message: `找不到锚行 '@@ ${chunk.anchor}'` } };
      }
      effectiveStart = anchorIndex + 1;
    }
    const pattern = chunk.oldLines;
    const index =
      pattern.length === 0
        ? chunk.anchor !== undefined && chunk.anchor.length > 0
          ? effectiveStart
          : lines.length
        : seekSequence(lines, pattern, effectiveStart, chunk.endOfFile, work);
    if (index === undefined) {
      return {
        error: {
          message: `找不到待替换行块（${pattern.length} 行；${chunk.anchor !== undefined ? `锚 '@@ ${chunk.anchor}' 之后、` : ""}自第 ${effectiveStart + 1} 行起）`,
        },
      };
    }
    if (index < searchStart) {
      return { error: { message: "变更块乱序（后一块出现在前一块之前）" } };
    }
    if (chunk.endOfFile && index + pattern.length !== lines.length)
      return { error: { message: "EOF 变更块必须位于真正文件尾部" } };
    located.push({ chunk, index });
    searchStart = index + pattern.length;
  }
  const parts: string[] = [];
  const append = (part: string): void => {
    if (part.length === 0) return;
    const previous = parts.at(-1);
    if (previous?.endsWith("\r") && part.startsWith("\n")) {
      // Preserve two logical line endings where this new join would fuse CR and LF.
      parts.push("\n");
    } else if (previous !== undefined && !/[\r\n]$/.test(previous)) parts.push(newline);
    parts.push(part);
  };
  let copiedThrough = 0;
  for (const { chunk, index } of located) {
    append(original.slice(copiedThrough, offsets[index]));
    const contexts = new Map(chunk.contextLines.map((line) => [line.newIndex, line.oldIndex]));
    for (let i = 0; i < chunk.newLines.length; i += 1) {
      const oldIndex = contexts.get(i);
      append(
        oldIndex === undefined
          ? `${chunk.newLines[i] ?? ""}${newline}`
          : original.slice(offsets[index + oldIndex], offsets[index + oldIndex + 1]),
      );
    }
    copiedThrough = offsets[index + chunk.oldLines.length] ?? original.length;
  }
  append(original.slice(copiedThrough));
  return { text: parts.join("") };
}
