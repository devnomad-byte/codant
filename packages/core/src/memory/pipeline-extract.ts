import { createHash } from "node:crypto";

import type { ModelTargetIdentity } from "../model/client.js";
import type { MemoryCandidate } from "./pipeline.js";
import type { MemoryJobControl } from "./scheduler.js";
import type { MemoryModelCaller } from "./model-call.js";
import type { MemoryCommitSource } from "./commit-plan.js";
import { memoryCommitId } from "./commit-plan.js";
import { EXTRACT_SYSTEM, isCandidate, parseJsonBlock } from "./pipeline-candidates.js";
import { MemoryModelResponseError } from "./model-response-error.js";
import { redactSecrets } from "./store.js";

export interface MemoryExtractionCheckpoint {
  read(identityHash: string): Promise<string | undefined>;
  record(identityHash: string, payload: string): Promise<string>;
}

export interface MemoryExtractionSource {
  readonly source: MemoryCommitSource;
  verifySource(): Promise<void>;
}

/** A checkpoint is a completed extraction, never an accepted memory commit. */
export class MemoryExtractor {
  constructor(
    private readonly deps: {
      complete: MemoryModelCaller;
      guard(job?: MemoryJobControl): void;
      writeEnabled(): boolean;
    },
  ) {}

  async extract(
    text: string,
    job?: MemoryJobControl,
    target?: ModelTargetIdentity,
    source?: MemoryExtractionSource,
  ): Promise<MemoryCandidate[] | undefined> {
    this.deps.guard(job);
    if (!this.deps.writeEnabled() || text.trim().length < 20) return undefined;
    const input = text.slice(0, 12_000);
    const checkpoint = job?.extractionCheckpoint;
    const identity =
      checkpoint !== undefined && target !== undefined && source !== undefined
        ? createHash("sha256")
            .update(
              JSON.stringify([
                1,
                memoryCommitId(source.source),
                target.fingerprint,
                EXTRACT_SYSTEM,
                input,
              ]),
            )
            .digest("hex")
        : undefined;
    if (identity !== undefined && checkpoint !== undefined && source !== undefined) {
      await source.verifySource();
      this.assertActive(job);
      const saved = await checkpoint.read(identity);
      this.assertActive(job);
      if (saved !== undefined) return decode(saved);
    }
    const result = await this.deps.complete(
      EXTRACT_SYSTEM,
      `会话记录：\n${input}`,
      job,
      undefined,
      "extract",
      target,
    );
    const parsed = parseJsonBlock<unknown>(result);
    if (!Array.isArray(parsed) || !parsed.every(isCandidate))
      throw new MemoryModelResponseError("extract", "stop", false);
    if (identity === undefined || checkpoint === undefined || source === undefined) return parsed;
    this.assertActive(job);
    const candidates = parsed.map(({ title, type, importance, content }) => ({
      title: redactSecrets(title),
      type,
      importance,
      content: redactSecrets(content),
    }));
    if (!candidates.every(isCandidate))
      throw new MemoryModelResponseError("extract", "stop", false);
    const payload = JSON.stringify({ version: 1, candidates });
    if (Buffer.byteLength(payload, "utf8") > 128 * 1024) return candidates;
    await source.verifySource();
    this.assertActive(job);
    const accepted = await checkpoint.record(identity, payload);
    this.assertActive(job);
    return decode(accepted);
  }

  private assertActive(job?: MemoryJobControl): void {
    this.deps.guard(job);
    if (!this.deps.writeEnabled()) throw new Error("记忆写入已关闭，未继续抽取检查点");
  }
}

function decode(payload: string): MemoryCandidate[] {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch (cause) {
    throw new Error("已确认的记忆抽取检查点损坏", { cause });
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "candidates,version" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("candidates" in value) ||
    !Array.isArray(value.candidates) ||
    !value.candidates.every(
      (candidate: unknown) =>
        isCandidate(candidate) &&
        Object.keys(candidate).sort().join(",") === "content,importance,title,type" &&
        redactSecrets(candidate.title) === candidate.title &&
        redactSecrets(candidate.content) === candidate.content,
    )
  )
    throw new Error("已确认的记忆抽取检查点格式或隐私保护无效");
  return value.candidates;
}
