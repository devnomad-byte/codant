import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { resolve } from "node:path";

import {
  SESSION_FILE_PREFIX_BYTES,
  SESSION_FILE_READ_BYTES,
  SESSION_FILE_TOTAL_READ_BYTES,
  sessionFileReferencesSchema,
} from "../context/file-attachment-schema.js";
import type {
  FileAttachmentFact,
  SessionFileReference,
} from "../context/file-attachment-schema.js";
import { fileVersion, FileVersionConflict, sameFileMetadata } from "./file-version.js";
import type { FileVersion } from "./file-version.js";
import { readBoundary, safeResolve } from "./read-boundary.js";
import type { ReadBoundary } from "./read-boundary.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { SessionTurnSupervisor } from "./session-turn-supervisor.js";
import { ToolReadFailure } from "./tool-read.js";
import type { ToolReadBudget, ToolReadOwner } from "./tool-read.js";

type Identity =
  | "kind"
  | "version"
  | "recordId"
  | "userRecordId"
  | "sessionId"
  | "taskId"
  | "rootTaskId"
  | "submissionId";
type WithoutIdentity<T> = T extends unknown ? Omit<T, Identity> : never;
/** The producer must anchor this evidence to the already persisted original user record. */
export type SessionFileReadEvidence = WithoutIdentity<FileAttachmentFact>;
type ObservedRead = Pick<
  Extract<
    SessionFileReadEvidence,
    {
      status: "included" | "truncated";
    }
  >,
  "source" | "read"
>;

export interface SessionFileReadContext {
  readonly assertAuthorized?: () => void;
  readonly turn: NonNullable<ReturnType<SessionTurnSupervisor["captureTask"]>>;
  readonly execution: ExecutionLease;
  readonly readOwner: ToolReadOwner;
  readonly scope: object;
}

/** Failed stat/read observations are never a stable included/current FileVersion. */
export class SessionFileReadFailure extends ToolReadFailure {
  constructor(
    cause: unknown,
    readonly observed?: ObservedRead,
  ) {
    super(cause);
    this.name = "SessionFileReadFailure";
  }
}

function current(context: SessionFileReadContext): void {
  context.assertAuthorized?.();
  if (
    context.turn.execution !== context.execution ||
    context.turn.returned ||
    context.turn.sourceExecutionRoot === undefined
  )
    throw new Error("文件引用缺原会话执行来源。");
  context.execution.assertCurrent();
  context.turn.assertSourceCurrent();
  context.turn.controller.signal.throwIfAborted();
  context.readOwner.assertSettled(context.scope);
}

async function io<T>(context: SessionFileReadContext, operation: () => Promise<T>): Promise<T> {
  current(context);
  const value = await operation();
  current(context);
  return value;
}

function serialized(version: FileVersion) {
  return Object.freeze({
    dev: version.dev.toString(),
    ino: version.ino.toString(),
    size: version.size.toString(),
    mtimeNs: version.mtimeNs.toString(),
    ctimeNs: version.ctimeNs.toString(),
    bytes: version.bytes,
    digest: version.digest,
  });
}

async function assertNamedSource(
  context: SessionFileReadContext,
  boundary: ReadBoundary,
  root: BigIntStats,
  reference: SessionFileReference,
  target: string,
  expected: BigIntStats,
): Promise<void> {
  const fresh = await io(context, () => readBoundary(boundary.logicalRoot));
  const nowRoot = await io(context, () => stat(boundary.realRoot, { bigint: true }));
  if (
    fresh.logicalRoot !== boundary.logicalRoot ||
    fresh.realRoot !== boundary.realRoot ||
    !nowRoot.isDirectory() ||
    root.dev !== nowRoot.dev ||
    root.ino !== nowRoot.ino
  )
    throw new Error("文件引用原工作区根实体已变化。");
  if ((await io(context, () => safeResolve(boundary, reference.path))) !== target)
    throw new Error("文件引用原逻辑路径的真实目标已变化。");
  const named = await io(context, () => lstat(target, { bigint: true }));
  const logical = await io(context, () =>
    stat(resolve(boundary.logicalRoot, reference.path), {
      bigint: true,
    }),
  );
  if (
    !named.isFile() ||
    named.isSymbolicLink() ||
    !logical.isFile() ||
    !sameFileMetadata(expected, named) ||
    !sameFileMetadata(expected, logical)
  )
    throw new FileVersionConflict();
}

async function readReference(
  reference: SessionFileReference,
  context: SessionFileReadContext,
  budget: ToolReadBudget,
): Promise<SessionFileReadEvidence> {
  const boundary = await io(context, () => readBoundary(context.turn.workspaceRoot));
  if (boundary.logicalRoot !== context.turn.sourceExecutionRoot)
    throw new Error("文件引用不属于原会话执行根。");
  const root = await io(context, () => stat(boundary.realRoot, { bigint: true }));
  if (!root.isDirectory() || root.dev < 0n || root.ino <= 0n)
    throw new Error("文件引用工作区根身份不可确认。");
  const target = await io(context, () => safeResolve(boundary, reference.path));
  if (target === undefined) throw new Error("文件引用越出原逻辑或真实工作区。");
  const expected = await io(context, () => lstat(target, { bigint: true }));
  if (
    !expected.isFile() ||
    expected.isSymbolicLink() ||
    expected.dev < 0n ||
    expected.ino <= 0n ||
    expected.size < 0n
  )
    throw new Error("文件引用须为身份可确认的普通文件。");
  const logicalPath = resolve(boundary.logicalRoot, reference.path);
  for (const path of [boundary.logicalRoot, logicalPath, target]) {
    const raw = Buffer.from(path, "utf8");
    if (raw.length > 32 * 1024 || raw.includes(0) || raw.toString("utf8") !== path)
      throw new Error("文件引用来源路径无法在合法Unicode与32KiB内完整保存。");
  }
  await assertNamedSource(context, boundary, root, reference, target, expected);
  let primary: unknown;
  let before: BigIntStats | undefined;
  let used = 0;
  const hash = createHash("sha256");
  const observed = (): ObservedRead | undefined =>
    before === undefined
      ? undefined
      : Object.freeze({
          source: Object.freeze({
            workspaceRoot: boundary.logicalRoot,
            logicalPath: resolve(boundary.logicalRoot, reference.path),
            realPath: target,
            version: serialized(fileVersion(before, used, hash.copy().digest("hex"))),
          }),
          read: Object.freeze({ startByte: 0, endByte: used, sha256: hash.copy().digest("hex") }),
        });
  current(context);
  // Capture the original acquired FD before the first post-open authority check can fail.
  const file = await open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    current(context);
    before = await io(context, () => file.stat({ bigint: true }));
    if (!before.isFile() || !sameFileMetadata(expected, before)) throw new FileVersionConflict();
    // Root, logical target and expected FD stat are all checked before reading the first byte.
    await assertNamedSource(context, boundary, root, reference, target, before);
    const maximum =
      before.size > BigInt(SESSION_FILE_READ_BYTES) ? SESSION_FILE_READ_BYTES : Number(before.size);
    const raw = Buffer.alloc(SESSION_FILE_READ_BYTES);
    while (used < maximum && budget.remainingBytes > 0) {
      current(context);
      const length = Math.min(8192, maximum - used, budget.remainingBytes);
      // Reserve first; a rejected/unknown read retains its reservation and cannot overspend.
      budget.remainingBytes -= length;
      const { bytesRead } = await file.read(raw, used, length, used);
      if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > length)
        throw new Error("文件引用原FD返回了无效读取长度。");
      budget.remainingBytes += length - bytesRead;
      hash.update(raw.subarray(used, used + bytesRead));
      used += bytesRead;
      current(context);
      if (bytesRead === 0) throw new FileVersionConflict();
    }
    const after = await io(context, () => file.stat({ bigint: true }));
    if (!sameFileMetadata(before, after)) throw new FileVersionConflict();
    await assertNamedSource(context, boundary, root, reference, target, before);
    const readComplete = BigInt(used) === before.size;
    // Three charged probe bytes suffice for a UTF-8 sequence crossing the retained prefix.
    const prefixBytes = readComplete
      ? Math.min(SESSION_FILE_PREFIX_BYTES, used)
      : Math.min(SESSION_FILE_PREFIX_BYTES, Math.max(0, used - 3));
    const prefix = raw.subarray(0, prefixBytes);
    const input = raw.subarray(0, used);
    // C0 controls other than TAB/LF/CR and DEL are treated as binary data.
    if (
      input.some(
        (byte) => (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 13) || byte === 0x7f,
      )
    )
      throw new Error("文件引用是二进制数据，未形成文本附件。");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const text = decoder.decode(prefix, { stream: !readComplete || prefixBytes < used });
    decoder.decode(raw.subarray(prefixBytes, used), { stream: !readComplete });
    const projected = Buffer.from(text, "utf8");
    if (!prefix.subarray(0, projected.length).equals(projected))
      throw new Error("文件引用UTF-8投影与原字节不符。");
    const evidence: SessionFileReadEvidence = {
      requestedPath: reference.path,
      status: BigInt(projected.length) === before.size ? "included" : "truncated",
      source: Object.freeze({
        workspaceRoot: boundary.logicalRoot,
        logicalPath,
        realPath: target,
        version: serialized(fileVersion(before, used, hash.copy().digest("hex"))),
      }),
      read: Object.freeze({ startByte: 0, endByte: used, sha256: hash.copy().digest("hex") }),
      prefix: Object.freeze({
        startByte: 0,
        endByte: prefixBytes,
        complete: BigInt(prefixBytes) === before.size,
        sha256: createHash("sha256").update(prefix).digest("hex"),
      }),
      projection: Object.freeze({
        startByte: 0,
        endByte: projected.length,
        sha256: createHash("sha256").update(projected).digest("hex"),
      }),
      text,
      ...(BigInt(projected.length) === before.size
        ? {}
        : {
            reason:
              budget.remainingBytes === 0
                ? "总读取预算已用尽，仅保留已验证的UTF-8前缀。"
                : "附件仅保留24KiB以内的完整UTF-8前缀，原文件未完整投影。",
          }),
    };
    return Object.freeze(evidence);
  } catch (cause) {
    primary = new SessionFileReadFailure(cause, observed());
    throw primary;
  } finally {
    try {
      await file.close();
    } catch (close) {
      const cause = new AggregateError(
        primary === undefined ? [close] : [primary, close],
        primary === undefined
          ? "文件引用读取已结束，但原FD关闭未确认。"
          : "文件引用读取及原FD关闭均未确认。",
        { cause: primary ?? close },
      );
      // Transfer only this original FD immediately; the existing Session resource gate owns it.
      context.readOwner.capture(context.scope, { cause, confirmClose: () => file.close() });
    }
  }
}

function failureReason(cause: unknown): string {
  const raw = Buffer.from(String(cause).replace(/\0/gu, "�"), "utf8").subarray(0, 4 * 1024);
  return new TextDecoder().decode(raw, { stream: true }) || "文件引用读取未确认。";
}

/** One original accepted turn awaits one ordered batch; this grants no additional read authority. */
export async function readSessionFileReferences(
  references: readonly SessionFileReference[],
  context: SessionFileReadContext,
): Promise<readonly SessionFileReadEvidence[]> {
  const refs = sessionFileReferencesSchema.parse(references);
  current(context);
  const budget: ToolReadBudget = { remainingBytes: SESSION_FILE_TOTAL_READ_BYTES };
  const evidence: SessionFileReadEvidence[] = [];
  for (const reference of refs) {
    current(context);
    if (budget.remainingBytes === 0) {
      const omitted: SessionFileReadEvidence = {
        requestedPath: reference.path,
        status: "omitted",
        text: "",
        reason: "总读取预算96KiB已用尽，此文件未读取。",
      };
      evidence.push(Object.freeze(omitted));
      continue;
    }
    try {
      const acquired = await readReference(reference, context, budget);
      current(context);
      evidence.push(acquired);
    } catch (cause) {
      if (cause instanceof ToolReadFailure && cause.confirmClose !== undefined) throw cause;
      current(context);
      const failed: SessionFileReadEvidence = {
        requestedPath: reference.path,
        status: "failed",
        text: "",
        reason: failureReason(cause),
        ...(cause instanceof SessionFileReadFailure ? cause.observed : {}),
      };
      evidence.push(Object.freeze(failed));
    }
  }
  current(context);
  return Object.freeze(evidence);
}
