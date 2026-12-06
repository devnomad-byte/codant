import type { WorkspaceDiffReader } from "./workspace-diff-records.js";
import type { WorkspaceDiffCapture } from "./workspace-diff-capture.js";
import type { WorkspaceDiffPayload } from "./workspace-diff-capture-types.js";

export interface WorkspaceDiffRawComparison {
  readonly kind: "raw-bytes";
  readonly equal: boolean;
  readonly patch: Readonly<{ encoding: "utf8" | "base64"; body: string; bytes: number }>;
  readonly stderr: Readonly<{ encoding: "base64"; body: string; bytes: number }>;
}

/** Original same-query Git child/stdio and budgets compare only issued private regular bytes. */
export async function compareWorkspaceDiffPayloads(
  git: WorkspaceDiffReader,
  capture: WorkspaceDiffCapture,
  left: WorkspaceDiffPayload,
  right: WorkspaceDiffPayload,
): Promise<WorkspaceDiffRawComparison> {
  const pair = await capture.comparison(left, right);
  git.assertCurrent();
  const result = await git.readBytes({ kind: "raw-compare", pair });
  git.assertCurrent();
  await capture.comparisonOwner().check(pair);
  if (result.exitCode !== 0 && result.exitCode !== 1)
    throw new Error("原始字节比较没有完成，保留原退出与 stderr cause。", {
      cause: { exitCode: result.exitCode, stderrBase64: result.stderr.toString("base64") },
    });
  if ((result.exitCode === 0) !== (left.bytes === right.bytes && left.sha256 === right.sha256))
    throw new Error("原Git比较退出事实与同capture完整字节证据不符，未报相等。");
  if (
    (result.exitCode === 0 && result.stdout.length !== 0) ||
    (result.exitCode === 1 && result.stdout.length === 0)
  )
    throw new Error("原Git退出和实际正文事实不符，比较结果未确认。");
  let encoding: "utf8" | "base64" = "utf8",
    body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
  } catch {
    encoding = "base64";
    body = result.stdout.toString("base64");
  }
  return Object.freeze({
    kind: "raw-bytes",
    equal: result.exitCode === 0,
    patch: Object.freeze({ encoding, body, bytes: result.stdout.length }),
    stderr: Object.freeze({
      encoding: "base64",
      body: result.stderr.toString("base64"),
      bytes: result.stderr.length,
    }),
  });
}
