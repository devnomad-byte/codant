import { createHash, randomUUID } from "node:crypto";

import {
  WORKSPACE_DIFF_CHUNK_BYTES,
  WORKSPACE_DIFF_PAGE_BYTES,
  workspaceDiffFileMetadataSchema,
  workspaceDiffConversionHintsSchema,
  workspaceDiffPageSchema,
  workspaceDiffScopeSchema,
  workspaceDiffSummarySchema,
} from "../context/workspace-diff-schema.js";
import type {
  WorkspaceDiffChunk,
  WorkspaceDiffFileMetadata,
  WorkspaceDiffPage,
  WorkspaceDiffScope,
  WorkspaceDiffSummary,
} from "../context/workspace-diff-schema.js";
import type {
  WorkspaceDiffFile,
  WorkspaceDiffManifest,
  WorkspaceDiffView,
} from "./workspace-diff-types.js";

interface PageIdentity {
  readonly sessionId: string;
  readonly queryId: string;
  readonly version: string;
  readonly capturedAt: number;
}
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
function originalBytes(output: NonNullable<WorkspaceDiffFile["comparison"]>["patch"]): Buffer {
  const bytes = Buffer.from(output.body, output.encoding);
  if (
    bytes.length !== output.bytes ||
    (output.encoding === "base64" && bytes.toString("base64") !== output.body) ||
    (output.encoding === "utf8" && bytes.toString("utf8") !== output.body)
  )
    throw new Error("原差异输出声明与完整字节不符。");
  return bytes;
}
function* fragments(
  kind: WorkspaceDiffChunk["kind"],
  record: number,
  bytes: Buffer,
): Generator<WorkspaceDiffChunk, void, unknown> {
  const sha256 = digest(bytes);
  for (let offset = 0; offset < bytes.length; offset += WORKSPACE_DIFF_CHUNK_BYTES) {
    const part = bytes.subarray(offset, offset + WORKSPACE_DIFF_CHUNK_BYTES);
    yield Object.freeze({
      kind,
      record,
      offset,
      bytes: part.length,
      totalBytes: bytes.length,
      sha256,
      body: part.toString("base64"),
    });
  }
}
function* records(
  scope: WorkspaceDiffScope,
  manifest: WorkspaceDiffManifest,
): Generator<WorkspaceDiffChunk, void, unknown> {
  yield* fragments("scope", 0, Buffer.from(JSON.stringify(workspaceDiffScopeSchema.parse(scope))));
  if (manifest.conversionHints !== undefined)
    yield* fragments(
      "hints",
      0,
      Buffer.from(
        JSON.stringify(workspaceDiffConversionHintsSchema.parse(manifest.conversionHints)),
      ),
    );
  for (let index = 0; index < manifest.files.length; index++) {
    const file = manifest.files[index];
    if (file === undefined) throw new Error("原差异完整记录缺项。");
    const { comparison, ...original } = file;
    let patch: Buffer | undefined, stderr: Buffer | undefined;
    let metadata: WorkspaceDiffFileMetadata;
    if (comparison === undefined) metadata = workspaceDiffFileMetadataSchema.parse(original);
    else {
      patch = originalBytes(comparison.patch);
      stderr = originalBytes(comparison.stderr);
      metadata = workspaceDiffFileMetadataSchema.parse({
        ...original,
        comparison: {
          kind: comparison.kind,
          equal: comparison.equal,
          patch: {
            encoding: comparison.patch.encoding,
            bytes: comparison.patch.bytes,
            sha256: digest(patch),
          },
          stderr: {
            encoding: comparison.stderr.encoding,
            bytes: comparison.stderr.bytes,
            sha256: digest(stderr),
          },
        },
      });
    }
    yield* fragments("file", index, Buffer.from(JSON.stringify(metadata)));
    if (patch !== undefined) yield* fragments("patch", index, patch);
    if (stderr !== undefined) yield* fragments("stderr", index, stderr);
  }
}
function summary(manifest: WorkspaceDiffManifest) {
  const views: Record<
    WorkspaceDiffView,
    { records: number; compared: number; equal: number; changed: number; partial: number }
  > = {
    staged: { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
    worktree: { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
    untracked: { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 },
  };
  for (const file of manifest.files) {
    const view = views[file.view];
    view.records++;
    if (file.comparison !== undefined) view.compared++;
    if (!file.complete) view.partial++;
    else if (file.status === "equal") view.equal++;
    else if (file.status !== "sparse-absent") view.changed++;
  }
  const { files, conversionHints, ...header } = manifest;
  if (header.counts.records !== files.length) throw new Error("原差异计数与完整已知清单不符。");
  return workspaceDiffSummarySchema.parse({
    ...header,
    views,
    ...(conversionHints === undefined ? {} : { conversionHints: "captured" }),
  });
}

/** Pages stream the captured original manifest; no workspace IO, truncation or refreshed budgets. */
export class WorkspaceDiffPages {
  readonly #records: Generator<WorkspaceDiffChunk, void, unknown>;
  readonly #header: WorkspaceDiffSummary;
  #pending: WorkspaceDiffChunk | undefined;
  #finished = false;
  constructor(
    manifest: WorkspaceDiffManifest,
    private readonly identity: PageIdentity,
    scope: WorkspaceDiffScope,
  ) {
    this.#header = summary(manifest);
    this.#records = records(scope, manifest);
    this.#advance();
  }
  #advance(): void {
    const next = this.#records.next();
    this.#pending = next.done ? undefined : next.value;
  }
  next(): WorkspaceDiffPage {
    if (this.#finished) throw new Error("原差异快照已读完，刷新需要新查询。");
    const chunks: WorkspaceDiffChunk[] = [];
    const nextCursor = randomUUID();
    const base = { kind: "page" as const, ...this.identity, summary: this.#header };
    while (this.#pending !== undefined) {
      const candidate = { ...base, chunks: [...chunks, this.#pending], nextCursor };
      if (
        Buffer.byteLength(JSON.stringify(candidate)) > WORKSPACE_DIFF_PAGE_BYTES ||
        chunks.length === 64
      )
        break;
      chunks.push(this.#pending);
      this.#advance();
    }
    if (chunks.length === 0 && this.#pending !== undefined)
      throw new Error("原差异单字节分段无法进入32KiB页。");
    this.#finished = this.#pending === undefined;
    return workspaceDiffPageSchema.parse({
      ...base,
      chunks,
      ...(this.#finished ? {} : { nextCursor }),
    });
  }
  close(): void {
    this.#records.return(undefined);
    this.#pending = undefined;
    this.#finished = true;
  }
}
