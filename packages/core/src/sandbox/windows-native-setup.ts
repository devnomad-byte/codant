/** Explicit local setup command. This is deliberately absent from model tools and daemon RPC. */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { z } from "zod";
import { inspectWindowsNativeArtifact, windowsNativeDirectory } from "./windows-native-artifact.js";

export interface WindowsSandboxSetupResult {
  readonly state: "completed" | "not_required" | "failed" | "unknown";
  readonly message: string;
}
const receiptBase = {
  version: z.literal(1),
  type: z.literal("setup-result"),
};
const receiptSchema = z
  .discriminatedUnion("state", [
    z.strictObject({
      ...receiptBase,
      state: z.literal("configured"),
      stage: z.literal("verification"),
      reason: z.literal("complete"),
    }),
    z.strictObject({
      ...receiptBase,
      state: z.literal("cancelled"),
      stage: z.literal("elevation"),
      reason: z.literal("cancelled"),
    }),
    z.strictObject({
      ...receiptBase,
      state: z.literal("not-started"),
      stage: z.enum(["preflight", "elevation"]),
      reason: z.enum([
        "preflight_failed",
        "launch_failed",
        "root_unavailable",
        "root_owner_mismatch",
        "root_owner_query_failed",
        "root_guard_failed",
        "root_verification_failed",
        "identity_query_failed",
        "root_pin_failed",
        "credential_metadata_failed",
        "elevated_request_invalid",
      ]),
    }),
    z.strictObject({
      ...receiptBase,
      state: z.literal("partial"),
      stage: z.enum(["accounts", "network", "installation", "state"]),
      reason: z.enum([
        "stage_failed",
        "helper_precheck_failed",
        "helper_directory_grant_failed",
        "helper_final_verification_failed",
      ]),
    }),
    z.strictObject({
      ...receiptBase,
      state: z.literal("unknown"),
      stage: z.enum(["elevation", "verification"]),
      reason: z.literal("completion_unconfirmed"),
    }),
  ])
  .refine(
    (receipt) =>
      receipt.state !== "partial" ||
      receipt.reason === "stage_failed" ||
      receipt.stage === "installation",
    "helper diagnostics require the installation stage",
  );
const stageNames = {
  preflight: "前置检查",
  elevation: "权限提升",
  accounts: "专用账户与凭证",
  network: "WFP 网络规则",
  installation: "执行器访问权限",
  state: "安装状态保存",
  verification: "安装结果核对",
} as const;
const notStartedReasons = {
  preflight_failed: "前置检查失败",
  launch_failed: "权限提升失败",
  root_unavailable: "数据目录无法访问或无法解析规范路径（root_unavailable）",
  root_owner_mismatch:
    "数据目录不属于当前用户，已保留原目录及历史，未修改所有者或权限（root_owner_mismatch）",
  root_owner_query_failed: "无法安全核验数据目录所有者（root_owner_query_failed）",
  root_guard_failed:
    "无法独占保护数据目录；请检查是否已有初始化或同名保护文件，原文件已保留（root_guard_failed）",
  root_verification_failed: "数据目录身份校验失败（root_verification_failed）",
  identity_query_failed: "无法读取当前 Windows 用户身份（identity_query_failed）",
  root_pin_failed: "数据目录安全检查失败：无法固定原目录句柄（root_pin_failed）",
  credential_metadata_failed: "现有凭证文件元数据无法安全读取（credential_metadata_failed）",
  elevated_request_invalid: "提权初始化程序未接受安装请求（elevated_request_invalid）",
} as const;
function setupResult(receipt: z.infer<typeof receiptSchema>): WindowsSandboxSetupResult {
  switch (receipt.state) {
    case "configured":
      return {
        state: "completed",
        message:
          "v2 专用账户和组、受保护凭证及网络规则已初始化，旧安装记录保留。Windows ACL 隔离保留运行库兼容；已有 Everyone 可写对象、账户自有对象和硬链接存在边界，不提供容器级全域写隔离。",
      };
    case "cancelled":
      return {
        state: "failed",
        message: "用户取消权限提升，本次未开始受保护系统初始化；已有安装保持原状态。",
      };
    case "not-started":
      return {
        state: "failed",
        message: `${notStartedReasons[receipt.reason]}，本次未开始受保护系统初始化；请保留启动诊断中的原因码。`,
      };
    case "partial":
      return {
        state: "unknown",
        message: `${stageNames[receipt.stage]}阶段未完成${receipt.reason === "stage_failed" ? "" : `（${receipt.reason}）`}，系统可能已经部分修改；保留现状，未自动重试或回滚。请查看 sandbox status。`,
      };
    case "unknown":
      return {
        state: "unknown",
        message: `${stageNames[receipt.stage]}阶段的完成状态无法确认，系统可能已经部分修改；保留现状。请查看 sandbox status。`,
      };
  }
}
export async function setupWindowsSandbox(
  dataDirectory: string,
): Promise<WindowsSandboxSetupResult> {
  if (process.platform !== "win32")
    return { state: "not_required", message: "当前平台不使用 Windows 账户与 WFP 初始化。" };
  const root = resolve(dataDirectory);
  // The native broker creates and pins the root without following reparse
  // points, and validates its owner before requesting elevation.
  const artifact = inspectWindowsNativeArtifact(windowsNativeDirectory());
  try {
    return await new Promise<WindowsSandboxSetupResult>((done) => {
      const child = spawn(artifact.broker, ["setup", root], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      });
      let bytes = Buffer.alloc(0),
        failure = false,
        started = child.pid !== undefined,
        diagnostic = "",
        reportedUnconfirmed = false;
      child.once("spawn", () => {
        started = true;
      });
      child.stdout.on("data", (chunk: Buffer) => {
        if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > 4096) {
          failure = true;
          return;
        }
        bytes = Buffer.concat([bytes, chunk]);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        // Forward only the broker's fixed close diagnostic, never raw native output.
        diagnostic = (diagnostic + chunk.toString("utf8")).slice(-256);
        if (!reportedUnconfirmed && diagnostic.includes("setup_root_close_unconfirmed")) {
          reportedUnconfirmed = true;
          try {
            process.stderr.write(
              "[codant-setup-unconfirmed] 初始化结果尚未确认，原操作可能仍在运行，请勿重复启动或重试。\n",
            );
          } catch {
            // A broken diagnostic stream must not change the original operation.
          }
        }
      });
      child.on("error", () => {
        failure = true;
      });
      child.stdout.on("error", () => {
        failure = true;
      });
      child.stderr.on("error", () => {
        failure = true;
      });
      child.once("close", (code) => {
        if (failure || code !== 0) {
          done({
            state: started ? "unknown" : "failed",
            message: started
              ? "初始化进程未返回可确认的结果，系统可能已经部分修改；保留现状。请查看 sandbox status。"
              : "初始化执行器未启动，本次未开始受保护系统初始化；请查看 sandbox status。",
          });
          return;
        }
        try {
          const receipt = receiptSchema.parse(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
          );
          done(setupResult(receipt));
        } catch {
          done({
            state: "unknown",
            message:
              "初始化进程已退出，但原完成回执不完整，系统可能已经部分修改；保留现状。请查看 sandbox status。",
          });
        }
      });
    });
  } finally {
    artifact.close();
  }
}
