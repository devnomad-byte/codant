import {
  WindowsNativeFailure,
  windowsNativeFailureSchema,
} from "../sandbox/windows-native-failure.js";
import type { ToolResult } from "./tools.js";
import { WindowsGitArtifactUnavailable } from "../sandbox/windows-git-availability.js";
import { GitReadBudgetError } from "./workspace-diff-git-budget.js";

/** The original layout discovery positively identified a non-Git workspace. */
export class GitReadNoRepository extends Error {}

const gitVersionMessage =
  "当前 Git 缺少安全读取所需的参数。请将支持该参数的 Git（如上游 Git 2.45 或更新版本）置于宿主 PATH 前面，并重启 Codant。";

export class GitReadError extends Error {
  constructor(
    readonly code: string,
    readonly readFailure: NonNullable<ToolResult["readFailure"]>,
  ) {
    super(code === "version-capability" ? gitVersionMessage : "Git读取未完成（" + code + "）", {
      cause: readFailure.cause,
    });
  }
}

/** Git's C-locale top-level option parser rejects these flags before dispatch. */
export function assertGitReadOptions(exitCode: number | null, stderr: string): void {
  if (exitCode !== 129) return;
  const option = /^unknown option: (--(?:no-lazy-fetch|no-optional-locks))(?:\r?\n|$)/u.exec(
    stderr,
  )?.[1];
  if (option !== undefined)
    throw new GitReadError("version-capability", {
      kind: "unavailable",
      cause: { code: exitCode, option },
    });
}

const messages = {
  overflow: "Git读取输出超过本次4MiB预算，未采用不完整结果",
  timeout: "Git读取超过本次10秒预算，未完成读取",
  cancelled: "Git读取已取消，未完成读取",
  unsupported: "Git沙箱读取能力不可用，未降级执行",
  sandbox: "Git沙箱读取失败，未完成读取",
  missing: "找不到可信Git；请安装Git并检查宿主PATH",
  "version-capability": gitVersionMessage,
  arguments: "Git读取未完成（arguments）",
  encoding: "Git读取未完成（encoding）",
  source: "Git读取未完成（source）",
  process: "Git读取未完成（process）",
  spawn: "Git读取未完成（spawn）",
  stream: "Git读取未完成（stream）",
  terminated: "Git读取未完成（terminated）",
  close: "Git读取未完成（close）",
} as const;

type Code = keyof typeof messages;
type Facts = {
  readonly aborted?: boolean;
  readonly reason?: unknown;
  readonly timedOut?: boolean;
  readonly unavailable?: boolean;
};

function data(value: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  return property && "value" in property ? property.value : undefined;
}

/** Follow only the original primary: cause, or the first aggregate entry, never cleanup peers. */
export function gitReadFailureCode(original: unknown, facts: Facts = {}): Code {
  const seen = new Set<unknown>();
  let value = original;
  let fallback: Code = "sandbox";
  let preserved = false;
  let relatedCancellation = false;
  for (let count = 0; count < 32 && !seen.has(value); count++) {
    seen.add(value);
    if (facts.aborted && value === facts.reason) relatedCancellation = true;
    if ((typeof value !== "object" || value === null) && typeof value !== "function") break;
    try {
      if (value instanceof GitReadBudgetError) {
        const category = data(value, "category");
        if (category === "timeout" || category === "overflow") return category;
      }
      if (value instanceof GitReadError) {
        const code = data(value, "code");
        if (typeof code === "string" && Object.hasOwn(messages, code)) {
          if (code !== "source" && code !== "sandbox" && code !== "close") return code as Code;
          if (!preserved) {
            fallback = code;
            preserved = true;
          }
        }
      }
      if (value instanceof WindowsNativeFailure) {
        const native = windowsNativeFailureSchema.safeParse({
          type: "failure",
          stage: data(value, "stage"),
          code: data(value, "code"),
        });
        if (native.success) {
          if (native.data.code === "budget_output_limit") return "overflow";
          if (native.data.code === "budget_deadline") return "timeout";
          if (native.data.code === "budget_cancelled") return "cancelled";
        }
      }
      const cause = data(value, "cause");
      if (cause !== undefined) value = cause;
      else {
        const errors = data(value, "errors");
        if (!Array.isArray(errors)) break;
        value = data(errors, "0");
      }
    } catch {
      // Diagnostic inspection cannot call a getter or replace the original business cause.
      break;
    }
  }
  if (relatedCancellation) return "cancelled";
  if (facts.timedOut) return "timeout";
  if (facts.unavailable) return "unsupported";
  return fallback;
}

/** Close uncertainty has priority over any definite explanation; no cause text is rendered. */
export function gitReadFailureMessage(error: GitReadError): string {
  if (error.readFailure.kind === "unconfirmed") return "Git读取未完成，原进程/输出关闭仍未确认";
  if (error.readFailure.cause instanceof WindowsGitArtifactUnavailable)
    return "Windows Git辅助组件不可用，请检查或修复与当前版本匹配的安装；Git命令未执行";
  return messages[gitReadFailureCode(error)];
}
