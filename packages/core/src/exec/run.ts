/** Deprecated isolated execution entry. Accepted work must use the daemon's original owners. */
import { join } from "node:path";
import { dataRoot } from "../platform.js";
import { ConfigError } from "../model/types.js";
import type { ModelClient } from "../model/client.js";
import type { NeutralMessage } from "../model/types.js";
import type { PermissionMode } from "../ant/permission.js";
import type { HookEngine } from "../hooks.js";

export interface ExecOptions {
  readonly prompt: string;
  readonly stdin?: string;
  readonly mode: PermissionMode;
  readonly modelAlias?: string;
  readonly ephemeral: boolean;
  readonly workspaceRoot: string;
  /** 事件出口（JSONL 消费者/人读模式都从这接）。 */
  onEvent?: (line: string) => void;
  /** 中断信号（SIGINT 接入）。 */
  signal?: AbortSignal;
  /** 四注入点同款（daemon 与 exec 单源加载）。 */
  skillsConfig?: unknown;
  mcp?: unknown;
  delegate?: unknown;
  /** DDD26 D：图片（与 prompt 合成 UserContent 数组发模型）。 */
  images?: readonly { readonly mime: string; readonly dataB64: string }[];
  /** DDD30 F：resume——既有会话历史（exec resume 子命令注入）。 */
  initialHistory?: readonly NeutralMessage[];
}

export interface ExecResult {
  readonly exitCode: number;
  readonly reply: string;
  readonly taskId: string;
}

/** Existing callers can locate retained history without evaluating an execution engine. */
export function execSessionsDir(): string {
  return join(dataRoot(), "sessions");
}

/** @deprecated Use @codant/api/exec and an initialized protocol 0.9 daemon. */
export async function runExec(
  _deps: { modelClient: ModelClient; hooks?: HookEngine },
  _options: ExecOptions,
): Promise<ExecResult> {
  throw new ConfigError(
    "独立 core exec 已停止：请通过 @codant/api/exec 连接原 daemon；历史记录仍保留，任务未受理。",
  );
}
