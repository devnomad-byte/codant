/** Prepare a missing Windows data root without triggering privileged sandbox setup. */
import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { inspectWindowsNativeArtifact, windowsNativeDirectory } from "./windows-native-artifact.js";

declare const __CODANT_STANDALONE__: boolean;

const receiptSchema = z.discriminatedUnion("state", [
  z.strictObject({
    version: z.literal(1),
    type: z.literal("data-root-result"),
    state: z.literal("ready"),
    root: z.string().min(1).max(4096),
    created: z.boolean(),
    volume: z.string().regex(/^\d{1,20}$/u),
    fileId: z.string().regex(/^[a-f0-9]{32}$/u),
  }),
  z.strictObject({
    version: z.literal(1),
    type: z.literal("data-root-result"),
    state: z.literal("failed"),
    reason: z.enum([
      "root_owner_mismatch",
      "root_owner_query_failed",
      "identity_query_failed",
      "root_unavailable",
      "root_pin_failed",
      "root_guard_failed",
      "root_verification_failed",
    ]),
  }),
]);

/** Prepare a missing root. The receipt does not bind later IO; callers still validate their target. */
export async function prepareWindowsDataRootForWrite(root: string, target = root): Promise<void> {
  if (process.platform !== "win32") return;
  const absolute = resolve(root);
  // Native setup rejects UNC path syntax. Preserve existing direct daemon and
  // model writes on those paths; setup still performs its own checks.
  if (!/^(?:[a-z]:\\|\\\\\?\\[a-z]:\\)$/iu.test(parse(absolute).root)) return;
  const part = relative(absolute, resolve(target));
  if (part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part)) return;
  try {
    await lstat(absolute);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const nativeDirectory = windowsNativeDirectory();
  try {
    await lstat(nativeDirectory);
  } catch (error) {
    // Source checkouts can run without built native helpers. Preserve their existing
    // behaviour; sandbox setup will still perform its own strict owner validation.
    const standalone = typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__;
    if (!standalone && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const artifact = inspectWindowsNativeArtifact(nativeDirectory);
  try {
    const bytes = await new Promise<Buffer>((done, reject) => {
      const child = spawn(artifact.broker, ["prepare-data-root", absolute], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      });
      let output = Buffer.alloc(0);
      let failure: Error | undefined;
      let diagnostic = "";
      let reportedUnconfirmed = false;
      child.stdout.on("data", (chunk: Buffer) => {
        if (!Buffer.isBuffer(chunk) || output.length + chunk.length > 4096) {
          failure ??= new Error("数据目录准备回执超过上限");
          return;
        }
        output = Buffer.concat([output, chunk]);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        diagnostic = (diagnostic + chunk.toString("utf8")).slice(-256);
        if (!reportedUnconfirmed && diagnostic.includes("setup_root_close_unconfirmed")) {
          reportedUnconfirmed = true;
          try {
            process.stderr.write(
              "[codant-setup-unconfirmed] 数据目录准备尚未确认，原操作可能仍在运行，请勿重试。\n",
            );
          } catch {
            // Keep waiting for the original operation if diagnostics cannot be written.
          }
        }
      });
      child.on("error", (error) => {
        failure ??= error;
      });
      child.stdout.on("error", (error) => {
        failure ??= error;
      });
      child.stderr.on("error", (error) => {
        failure ??= error;
      });
      child.once("close", (code, signal) => {
        if (failure !== undefined || code !== 0 || signal !== null)
          reject(
            new Error("数据目录准备结果未确认；请保留原目录并检查 sandbox status", {
              cause: failure,
            }),
          );
        else done(output);
      });
    });
    const receipt = receiptSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    if (receipt.state === "failed")
      throw new Error(
        receipt.reason === "root_guard_failed"
          ? "无法独占保护数据目录；请检查是否已有初始化或同名保护文件，原文件已保留（root_guard_failed）"
          : `数据目录安全准备失败（${receipt.reason}）；原目录及历史已保留`,
      );
    if (resolve(receipt.root).toLowerCase() !== absolute.toLowerCase())
      throw new Error("数据目录准备回执路径不匹配；请保留原目录");
  } finally {
    artifact.close();
  }
}
