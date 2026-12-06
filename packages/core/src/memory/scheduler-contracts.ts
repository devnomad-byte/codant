import { isAbsolute } from "node:path";

import type { MemoryTaskSource } from "../context/memory-task-source-schema.js";
import type { MemoryAntibodySource } from "./antibody-source.js";
import type { JobQueue } from "./jobs.js";
import type { MemoryModelResponseError } from "./model-response-error.js";
import type { MemoryExtractionCheckpoint } from "./pipeline-extract.js";
import type { MemoryStore } from "./store.js";
import type { MemoryUsageRun } from "./usage-ledger.js";

/** 单文件处理单元（MemoryPipeline.processOne 的窄接口——测试可注入）。 */
export interface MemoryProcessor {
  processOne(
    name: string,
    sessionsDir: string,
    owner?: string,
    job?: MemoryJobControl,
  ): Promise<number>;
  /** 未处理文件发现面（MemoryPipeline 委托 store.listUnprocessed）。 */
  listPending(sessionsDir: string): Promise<string[]>;
  /** Host-owned explicit exit, including resumed legacy sources. */
  runForSession?(
    sessionJsonlPath: string,
    workspaceRoot: string,
    job?: MemoryJobControl,
  ): Promise<void>;
  /** Host-bound failed tasks use their own immutable content generation. */
  runAntibody?(source: MemoryAntibodySource, job: MemoryJobControl): Promise<void>;
  runTask?(source: MemoryTaskSource, job: MemoryJobControl): Promise<void>;
  drain?(): Promise<void>;
}

export interface MemoryJobControl {
  readonly signal: AbortSignal;
  readonly expectedWatermark?: string;
  readonly taskContext?: Readonly<{ taskId: string; rootTaskId: string }>;
  readonly usage?: MemoryUsageRun;
  readonly extractionCheckpoint?: MemoryExtractionCheckpoint;
  recordWatermark?(watermark: string): void;
  assertCurrent(): void;
}

export interface MemorySchedulerDeps {
  readonly queue: JobQueue;
  readonly processor: MemoryProcessor;
  readonly store: MemoryStore;
  /** 单 tick 最多执行的作业数（防长 tick 卡 daemon；缺省 20）。 */
  readonly maxJobsPerTick?: number;
  readonly signal?: AbortSignal;
  /** The original registry owns the visible nurse; without admission no model job runs. */
  readonly registry?: {
    register(caste: string): { id: string };
    setStatus(id: string, status: string): void;
    setDetail(id: string, detail: string): void;
    unregister(id: string, reason?: string): void;
    capacityOf?(caste: string): MemoryNurseCapacity;
  };
  readonly onDegraded?: (notice: MemorySchedulerNotice) => void;
  /** Wake the host through its existing owned sweep; this timer never keeps the daemon alive. */
  readonly onRetryReady?: (sessionsDir: string) => void;
  /** The host owns the original write gate and awaits this one-shot continuation. */
  readonly onBatchReady?: (sessionsDir: string, run: () => Promise<void>) => Promise<void>;
  readonly onRetryScheduleFailure?: (error: unknown) => void;
  readonly onBatchScheduleFailure?: (error: unknown) => void;
}

export interface MemoryNurseCapacity {
  readonly slotsFree: boolean;
  readonly totalFree: boolean;
  readonly depthOk: boolean;
}

export interface MemorySchedulerNotice {
  readonly reason:
    | "registry_unavailable"
    | "registration_failed"
    | "cleanup_unconfirmed"
    | "archive_failed"
    | "job_failed";
  readonly message: string;
  readonly cause?: unknown;
  readonly report?: TickReport;
  readonly capacity?: MemoryNurseCapacity;
  readonly failure?: Pick<MemoryJobFailure, "kind" | "jobId" | "runId" | "reason"> & {
    readonly modelDetail?: Readonly<{
      phase: "extract" | "consolidate";
      finishReason: MemoryModelResponseError["finishReason"] | null;
      observedToolCalls: boolean | null;
    }>;
  };
}

interface ExitSource {
  version: 1;
  requestId: string;
  name: string;
  workspaceRoot: string;
}

export function exitSource(input: unknown): ExitSource {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new Error("记忆退出作业来源无效");
  const source = input as Record<string, unknown>;
  if (
    source.version !== 1 ||
    typeof source.requestId !== "string" ||
    source.requestId.trim().length === 0 ||
    typeof source.name !== "string" ||
    source.name === ".jsonl" ||
    !source.name.endsWith(".jsonl") ||
    /[\0/\\:]/u.test(source.name) ||
    typeof source.workspaceRoot !== "string" ||
    !isAbsolute(source.workspaceRoot) ||
    source.workspaceRoot.includes("\0")
  )
    throw new Error("记忆退出作业来源无效");
  return source as unknown as ExitSource;
}

/** Keep internal processing causes out of reports passed to host notifications. */
export function notificationReport(report: TickReport): TickReport {
  if (report.failures === undefined) return report;
  return Object.freeze({
    ...report,
    failures: Object.freeze(
      report.failures.map((failure) =>
        Object.freeze({
          kind: failure.kind,
          jobId: failure.jobId,
          runId: failure.runId,
          reason: failure.reason,
          cause: undefined,
        }),
      ),
    ),
  });
}

export interface MemoryJobCounts {
  readonly done: number;
  /** Confirmed failed processing attempts; the original queue may still retry. */
  readonly failed: number;
  readonly deferred: number;
}
export interface MemoryJobFailure {
  readonly kind: string;
  readonly jobId: string;
  readonly runId: string;
  readonly reason: MemoryModelResponseError["code"] | "processing_failed";
  /** Internal only: notices print controlled metadata, never this original cause. */
  readonly cause: unknown;
}

export interface TickReport {
  /** Discovery submissions, including already-present durable jobs. */
  readonly enqueued: number;
  readonly done: number;
  readonly failed: number;
  readonly deferred: number;
  /** Only original archiveWeak success confirmations, including a partial failed sweep. */
  readonly pruned: number;
  readonly failures?: readonly MemoryJobFailure[];
  readonly failuresOmitted?: number;
  readonly jobs: {
    readonly phase1: MemoryJobCounts;
    readonly sessionExit: MemoryJobCounts;
    readonly antibody: MemoryJobCounts;
    readonly task: MemoryJobCounts;
  };
  readonly archive: {
    readonly state: "confirmed" | "failed" | "not_attempted";
    readonly confirmed: number;
    readonly failure?: unknown;
  };
}
