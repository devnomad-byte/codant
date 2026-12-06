import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

export interface MemoryAntibodyFailure {
  readonly title: string;
  readonly failure: string;
}

export interface MemoryAntibodySource {
  readonly version: 1;
  readonly taskId: string;
  readonly workspaceRoot: string;
  readonly watermark: string;
}

/** A source/root conflict cannot be treated as an ordinary optional-memory IO failure. */
export class MemoryAntibodyBindingError extends Error {
  constructor(message = "抗体任务项目绑定冲突，未受理") {
    super(message);
    this.name = "MemoryAntibodyBindingError";
  }
}

export function memoryAntibodyTask(
  taskId: string,
  workspaceRoot: string,
): Readonly<{ taskId: string; workspaceRoot: string }> {
  if (
    taskId.length === 0 ||
    taskId !== taskId.trim() ||
    /[\0\r\n]/u.test(taskId) ||
    !isAbsolute(workspaceRoot) ||
    workspaceRoot.includes("\0")
  )
    throw new MemoryAntibodyBindingError("抗体任务来源或项目根无效，未受理");
  return Object.freeze({ taskId, workspaceRoot: resolve(workspaceRoot) });
}

/** Full host evidence identifies a generation; prompt previews never define the fingerprint. */
export function memoryAntibodyWatermark(value: MemoryAntibodyFailure): string {
  if (
    typeof value.title !== "string" ||
    typeof value.failure !== "string" ||
    value.failure.trim().length === 0
  )
    throw new MemoryAntibodyBindingError("抗体任务失败事实无效，未受理");
  return (
    "sha256-v1:" +
    createHash("sha256")
      .update(JSON.stringify({ version: 1, title: value.title, failure: value.failure }))
      .digest("hex")
  );
}

export function parseMemoryAntibodySource(input: unknown): MemoryAntibodySource {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new MemoryAntibodyBindingError("抗体作业来源无效，未受理");
  const source = input as Record<string, unknown>;
  if (
    source.version !== 1 ||
    typeof source.taskId !== "string" ||
    typeof source.workspaceRoot !== "string" ||
    typeof source.watermark !== "string" ||
    !/^sha256-v1:[a-f0-9]{64}$/u.test(source.watermark)
  )
    throw new MemoryAntibodyBindingError("抗体作业来源内容代次无效，未受理");
  return Object.freeze({
    version: 1,
    ...memoryAntibodyTask(source.taskId, source.workspaceRoot),
    watermark: source.watermark,
  });
}
