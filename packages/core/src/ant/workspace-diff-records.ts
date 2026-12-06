import { createHash } from "node:crypto";

import { gitStagePathText } from "./hunt-git-index.js";
import { GitReadError } from "./git-read.js";
import type { GitByteReadOutput, GitRawReadRequest } from "./git-read.js";

export interface WorkspaceDiffReader {
  assertCurrent(): void;
  readBytes(request: GitRawReadRequest): Promise<GitByteReadOutput>;
}

export type WorkspaceDiffObjectFormat = "sha1" | "sha256";
export type WorkspaceDiffMode = "040000" | "100644" | "100755" | "120000" | "160000";
export interface WorkspaceDiffIndexRecord {
  readonly path: string;
  readonly rawPath: Buffer;
  readonly mode: WorkspaceDiffMode;
  readonly oid: string;
  readonly stage: 0 | 1 | 2 | 3;
  readonly skipWorktree: boolean;
}
export interface WorkspaceDiffTreeRecord {
  readonly path: string;
  readonly rawPath: Buffer;
  readonly mode: Exclude<WorkspaceDiffMode, "040000">;
  readonly oid: string;
  readonly kind: "blob" | "commit";
}

/** Iterate the bounded original bytes without newline splitting, trimming or eager path expansion. */
export function* workspaceDiffRecords(raw: Buffer): Generator<Buffer> {
  if (!Buffer.isBuffer(raw) || raw.length > 4 * 1024 * 1024)
    throw new RangeError("原差异元数据超过同Git操作4MiB预算。");
  for (let start = 0; start < raw.length;) {
    const end = raw.indexOf(0, start);
    if (end < start || end - start > 4192) throw new Error("原Git记录缺完整NUL或超路径预算。");
    yield raw.subarray(start, end);
    start = end + 1;
  }
}

export function workspaceDiffOID(value: string, format: WorkspaceDiffObjectFormat): string {
  if (format !== "sha1" && format !== "sha256") throw new Error("原Git对象格式未确认。");
  if (
    typeof value !== "string" ||
    !new RegExp("^[0-9a-f]{" + (format === "sha1" ? 40 : 64) + "}$", "u").test(value)
  )
    throw new Error("原Git对象ID与实际storage格式不符。");
  return value;
}

/** The original DDD29 validator preserves BOM/Unicode and rejects host aliases or escaped coordinates. */
export function workspaceDiffPath(raw: Buffer, sparse = false): string {
  return gitStagePathText(raw, sparse);
}

export function workspaceDiffIndexRecord(
  raw: Buffer,
  format: WorkspaceDiffObjectFormat,
): WorkspaceDiffIndexRecord {
  const tab = raw.indexOf(9);
  const header = raw.subarray(0, tab).toString("latin1");
  const match = /^([HSM]) (040000|100644|100755|120000|160000) ([0-9a-f]+) ([0-3])$/u.exec(header);
  if (tab < 0 || match === null) throw new Error("原index stage/tag/模式记录无效。");
  const mode = match[2] as WorkspaceDiffMode;
  const stage = Number(match[4]) as WorkspaceDiffIndexRecord["stage"];
  const skipWorktree = match[1] === "S";
  if (
    (stage === 0 && match[1] === "M") ||
    (stage !== 0 && match[1] !== "M") ||
    (mode === "040000" && (!skipWorktree || stage !== 0))
  )
    throw new Error("原index冲突stage或稀疏目录语义未确认。");
  const rawPath = Buffer.from(raw.subarray(tab + 1));
  return Object.freeze({
    rawPath,
    path: workspaceDiffPath(rawPath, mode === "040000"),
    mode,
    oid: workspaceDiffOID(match[3] ?? "", format),
    stage,
    skipWorktree,
  });
}

export function workspaceDiffFlagsRecord(raw: Buffer): Readonly<{
  path: string;
  rawPath: Buffer;
  skipWorktree: boolean;
  assumeUnchanged: boolean;
  conflicted: boolean;
}> {
  const tag = String.fromCharCode(raw[0] ?? 0);
  if (raw[1] !== 32 || !/^[HSMhsm]$/u.test(tag)) throw new Error("原index flags tag无效。");
  const rawPath = Buffer.from(raw.subarray(2));
  const sparse = rawPath[rawPath.length - 1] === 47;
  const upper = tag.toUpperCase();
  if (sparse && upper !== "S") throw new Error("原稀疏目录缺skip-worktree标志。");
  return Object.freeze({
    rawPath,
    path: workspaceDiffPath(rawPath, sparse),
    skipWorktree: upper === "S",
    assumeUnchanged: tag !== upper,
    conflicted: upper === "M",
  });
}

export function workspaceDiffTreeRecord(
  raw: Buffer,
  format: WorkspaceDiffObjectFormat,
): WorkspaceDiffTreeRecord {
  const tab = raw.indexOf(9);
  const header = raw.subarray(0, tab).toString("latin1");
  const match = /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]+)$/u.exec(header);
  if (tab < 0 || match === null || (match[1] === "160000") !== (match[2] === "commit"))
    throw new Error("原HEAD tree模式、对象类型或记录无效。");
  const rawPath = Buffer.from(raw.subarray(tab + 1));
  return Object.freeze({
    rawPath,
    path: workspaceDiffPath(rawPath),
    mode: match[1] as WorkspaceDiffTreeRecord["mode"],
    kind: match[2] as WorkspaceDiffTreeRecord["kind"],
    oid: workspaceDiffOID(match[3] ?? "", format),
  });
}

function completed(output: GitByteReadOutput, operation: string): Buffer {
  if (output.exitCode !== 0)
    throw new GitReadError("object", {
      kind: "unavailable",
      cause: Object.freeze({
        operation,
        exitCode: output.exitCode,
        stdout: Buffer.from(output.stdout),
        stderr: Buffer.from(output.stderr),
      }),
    });
  return output.stdout;
}

/** Native typed blob reads retain original size, complete bytes and requested OID proof. */
export async function readWorkspaceDiffBlob(
  git: WorkspaceDiffReader,
  value: string,
  format: WorkspaceDiffObjectFormat,
  remainingBytes: number,
): Promise<Readonly<{ bytes: Buffer; oid: string; size: number }>> {
  const oid = workspaceDiffOID(value, format);
  if (/^0+$/u.test(oid)) throw new Error("原index条目没有可读取对象，不能当作空blob。");
  if (
    !Number.isSafeInteger(remainingBytes) ||
    remainingBytes < 0 ||
    remainingBytes > 32 * 1024 * 1024
  )
    throw new RangeError("原Session完整捕获剩余预算无效。");
  const sizeBytes = completed(
    await git.readBytes({ kind: "object", oid, view: "size" }),
    "cat-file size",
  );
  const sizeText = sizeBytes.toString("latin1");
  if (!/^(?:0|[1-9][0-9]*)\n$/u.test(sizeText)) throw new Error("原blob size记录无效。");
  const size = Number(sizeText.slice(0, -1));
  if (!Number.isSafeInteger(size) || size > 8 * 1024 * 1024 || size > remainingBytes)
    throw new RangeError("原blob超单文件8MiB或Session累计32MiB，未读取/截断正文。");
  const bytes = completed(
    await git.readBytes({ kind: "object", oid, view: "blob" }),
    "cat-file blob",
  );
  if (
    bytes.length !== size ||
    createHash(format)
      .update("blob " + size + "\0")
      .update(bytes)
      .digest("hex") !== oid
  )
    throw new Error("原blob完整size与实际对象ID不匹配。");
  git.assertCurrent();
  return Object.freeze({ bytes, oid, size });
}
