import { createHash } from "node:crypto";
import type { TaskChangeContent, TaskChangeStats } from "../context/task-change-schema.js";
import type { ChangeContent, TaskChangeFiles } from "./task-change-files.js";

type Sink = (raw: Uint8Array) => Promise<void>;
const lines = (text: string): string[] =>
  text === "" ? [] : (text.match(/[^\n]*\n|[^\n]+$/gu) ?? []);
/** Bounded LCS for ordinary edits; larger input retains every byte as an explicit replacement. */
export async function saveTaskChangeDiff(
  files: TaskChangeFiles,
  taskId: string,
  entryId: string,
  path: string,
  before: TaskChangeContent | null,
  after: TaskChangeContent | null,
  guard: () => void,
): Promise<{ diff: TaskChangeContent | null; stats: TaskChangeStats }> {
  if (before?.text === false || after?.text === false)
    return {
      diff: null,
      stats: { kind: "binary", reason: "原内容为二进制或非UTF-8；可完整读取before/after原字节。" },
    };
  const equal = before?.sha256 === after?.sha256;
  let old: string[] | undefined, next: string[] | undefined;
  if (
    (before?.bytes ?? 0) + (after?.bytes ?? 0) <= 1024 * 1024 &&
    (before?.lines ?? 0) + (after?.lines ?? 0) <= 8192
  ) {
    const read = async (ref: TaskChangeContent | null): Promise<string[]> => {
      if (ref === null) return [];
      const chunks: Buffer[] = [];
      await files.pump(taskId, ref, async (raw) => {
        guard();
        chunks.push(raw);
      });
      return lines(Buffer.concat(chunks).toString("utf8"));
    };
    old = await read(before);
    next = await read(after);
  }
  const aligned =
    old !== undefined && next !== undefined && (old.length + 1) * (next.length + 1) <= 262144;
  let added = equal ? 0 : (after?.lines ?? 0),
    deleted = equal ? 0 : (before?.lines ?? 0);
  const blocks: string[] = [];
  if (aligned && !equal && old !== undefined && next !== undefined) {
    const width = next.length + 1,
      dp = new Uint32Array((old.length + 1) * width);
    for (let i = old.length - 1; i >= 0; i--)
      for (let j = next.length - 1; j >= 0; j--)
        dp[i * width + j] =
          old[i] === next[j]
            ? 1 + (dp[(i + 1) * width + j + 1] ?? 0)
            : Math.max(dp[(i + 1) * width + j] ?? 0, dp[i * width + j + 1] ?? 0);
    let i = 0,
      j = 0;
    added = 0;
    deleted = 0;
    const line = (prefix: string, value: string): string =>
      prefix + value + (value.endsWith("\n") ? "" : "\n\\ No newline at end of file\n");
    while (i < old.length || j < next.length) {
      if (i < old.length && j < next.length && old[i] === next[j]) {
        blocks.push(line(" ", old[i++] ?? ""));
        j++;
      } else if (
        j < next.length &&
        (i === old.length || (dp[i * width + j + 1] ?? 0) > (dp[(i + 1) * width + j] ?? 0))
      ) {
        blocks.push(line("+", next[j++] ?? ""));
        added++;
      } else {
        blocks.push(line("-", old[i++] ?? ""));
        deleted++;
      }
    }
  }
  const stream = async (
    ref: TaskChangeContent | null,
    prefix: string,
    accept: Sink,
  ): Promise<void> => {
    if (ref === null || ref.bytes === 0) return;
    let start = true,
      last = -1;
    await files.pump(taskId, ref, async (raw) => {
      guard();
      let begin = 0;
      for (let i = 0; i < raw.length; i++)
        if (raw[i] === 10) {
          if (start) await accept(Buffer.from(prefix));
          await accept(raw.subarray(begin, i + 1));
          begin = i + 1;
          start = true;
        }
      if (begin < raw.length) {
        if (start) await accept(Buffer.from(prefix));
        await accept(raw.subarray(begin));
        start = false;
      }
      if (raw.length > 0) last = raw[raw.length - 1] ?? -1;
    });
    if (last !== 10) await accept(Buffer.from("\n\\ No newline at end of file\n"));
  };
  const pump = async (accept: Sink): Promise<void> => {
    guard();
    await accept(
      Buffer.from(
        `--- ${before === null ? "/dev/null" : JSON.stringify("a/" + path)}\n+++ ${after === null ? "/dev/null" : JSON.stringify("b/" + path)}\n`,
      ),
    );
    if (equal) return;
    await accept(
      Buffer.from(
        `@@ -${(before?.lines ?? 0) === 0 ? 0 : 1},${before?.lines ?? 0} +${(after?.lines ?? 0) === 0 ? 0 : 1},${after?.lines ?? 0} @@\n`,
      ),
    );
    if (aligned) {
      for (const block of blocks) await accept(Buffer.from(block));
    } else {
      await stream(before, "-", accept);
      await stream(after, "+", accept);
    }
  };
  let bytes = 0;
  const hash = createHash("sha256");
  await pump(async (raw) => {
    bytes += raw.length;
    hash.update(raw);
  });
  const content: ChangeContent = { bytes, sha256: hash.digest("hex"), pump };
  const diff = await files.write(
    taskId,
    `${entryId}.diff`,
    content,
    guard,
    128 * 1024 * 1024 + 16384,
  );
  return {
    diff,
    stats: {
      kind: "text",
      added,
      deleted,
      algorithm: equal ? "equal" : aligned ? "line-alignment" : "full-replacement",
    },
  };
}
