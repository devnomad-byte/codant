import type { SessionEventWire } from "@codant/api/protocol";
import type { TaskPlanResponse } from "@codant/api/task-plan-protocol";
import { PlanProjection, type PlanDisplay } from "./plan-projection.js";

export interface TaskPlanSource {
  readonly supported: boolean;
  readonly supportsSearchStatusEvents?: boolean;
  current(): boolean;
  read(cursor?: string): Promise<TaskPlanResponse>;
  observe(
    receive: (event: SessionEventWire) => void,
    disconnected: () => void,
    taskEnded?: () => void,
  ): Promise<boolean>;
  close(): Promise<void>;
}
type TaskPlanDiagnostic = string | { readonly zh: string; readonly en: string };
export interface TaskPlanState {
  readonly taskId: string;
  readonly phase: "loading" | "ready" | "pending" | "failed" | "unsupported" | "disconnected";
  readonly observation: "connecting" | "observing" | "unavailable" | "closed";
  readonly display?: PlanDisplay | undefined;
  readonly confirmed?: PlanDisplay | undefined;
  readonly error?: TaskPlanDiagnostic | undefined;
  readonly cause?: unknown;
  readonly observationError?: TaskPlanDiagnostic | undefined;
  readonly observationCause?: unknown;
  readonly compact?:
    | {
        readonly phase: "running" | "completed" | "failed" | "unconfirmed";
        readonly text: string;
        readonly asciiText: string;
      }
    | undefined;
}
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const unconfirmedCompaction = {
  phase: "unconfirmed",
  text: "任务已标记结束，压缩结果未确认。",
  asciiText: "Task ended. Compaction outcome is unconfirmed.",
} as const;

/** Real Task details own their query and observation, separately from the attached Session. */
export class TaskPlanBrowser {
  state: TaskPlanState | undefined;
  #token = 0;
  #source: TaskPlanSource | undefined;
  #projection: PlanProjection | undefined;
  #closing: Promise<void> = Promise.resolve();
  #generation = -1;
  #eventSeq = 0;
  #taskEnded = false;
  constructor(
    private readonly sourceFor: ((taskId: string) => TaskPlanSource) | undefined,
    private readonly changed: () => void,
  ) {}
  #set(value: Partial<TaskPlanState>): void {
    if (this.state === undefined) return;
    this.state = { ...this.state, ...value };
    this.changed();
  }
  #release(): Promise<void> {
    const source = this.#source;
    const token = this.#token,
      taskId = this.state?.taskId;
    this.#source = undefined;
    this.#projection?.dispose();
    this.#projection = undefined;
    this.#generation = -1;
    this.#eventSeq = 0;
    this.#taskEnded = false;
    if (source !== undefined)
      this.#closing = source.close().catch((error) => {
        if (token === this.#token && this.state?.taskId === taskId)
          this.#set({
            observation: "closed",
            observationError: reason(error),
            observationCause: error,
          });
      });
    return this.#closing;
  }
  close(): void {
    this.#token++;
    this.#release();
    this.state = undefined;
    this.changed();
  }
  settle(): Promise<void> {
    return this.#closing;
  }
  disconnected(): void {
    this.#projection?.disconnected();
    this.#token++;
    this.#release();
    this.#set({
      phase: "disconnected",
      observation: "closed",
      error: undefined,
    });
  }
  async open(taskId: string): Promise<void> {
    if (this.state?.taskId === taskId) this.#projection?.disconnected();
    const previous = this.state?.taskId === taskId ? this.state : undefined;
    const token = ++this.#token;
    const closed = this.#release();
    this.state = {
      taskId,
      phase: "loading",
      observation: "connecting",
      ...(previous?.confirmed === undefined ? {} : { confirmed: previous.confirmed }),
    };
    this.changed();
    await closed;
    if (token !== this.#token) return;
    if (this.sourceFor === undefined) {
      this.#set({
        phase: "unsupported",
        observation: "unavailable",
        error: {
          zh: "该客户端未接通 Task 计划查询；请升级 daemon/client。",
          en: "This client does not support task plan queries. Upgrade the client and daemon.",
        },
      });
      return;
    }
    let source: TaskPlanSource;
    try {
      source = this.sourceFor(taskId);
    } catch (error) {
      this.#set({
        phase: "failed",
        observation: "unavailable",
        error: reason(error),
        cause: error,
      });
      return;
    }
    this.#source = source;
    if (!source.supported) {
      this.#set({
        phase: "unsupported",
        observation: "unavailable",
        error: {
          zh: "Task 计划需要新版 daemon；原任务内容仍保留。",
          en: "This task plan needs a newer daemon. The original task content is retained.",
        },
      });
      return;
    }
    const current = (): boolean =>
      token === this.#token && this.#source === source && source.current();
    const projection = new PlanProjection(
      { kind: "task", id: taskId },
      source,
      (value) => {
        if (token !== this.#token || this.#source !== source || this.state?.taskId !== taskId)
          return;
        this.#set({
          display: value,
          ...(value.proof === "confirmed" ? { confirmed: value } : {}),
          phase:
            value.cause !== undefined
              ? "failed"
              : value.proof === "notification"
                ? "pending"
                : "ready",
          error: value.cause === undefined ? undefined : reason(value.cause),
          cause: value.cause,
        });
      },
      (key) => {
        if (current() && this.state?.display?.key === key && this.state.display.proof === "notice")
          this.#set({ display: undefined, error: undefined, cause: undefined });
      },
    );
    this.#projection = projection;
    try {
      const observing = await source.observe(
        (event) => {
          if (current()) {
            this.#receiveCompaction(event);
            projection.receive(event);
          }
        },
        () => {
          if (token === this.#token) this.disconnected();
        },
        () => {
          if (!current()) return;
          this.#taskEnded = true;
          if (this.state?.compact?.phase === "running")
            this.#set({ compact: unconfirmedCompaction });
        },
      );
      if (!current()) return;
      this.#set({
        observation: observing ? "observing" : "unavailable",
        observationError: observing
          ? undefined
          : {
              zh: "此连接未提供实时 Task 观察；可按 r 显式读取历史计划。",
              en: "This connection lacks live task observation. Press r to read the historical plan.",
            },
      });
    } catch (error) {
      if (!current()) return;
      this.#set({
        observation: "unavailable",
        observationError: reason(error),
        observationCause: error,
      });
    }
    if (!current()) return;
    await projection.restore();
    if (current()) this.#finish();
  }
  #receiveCompaction(event: SessionEventWire): void {
    if (event.sessionId !== this.state?.taskId) return;
    const match = /^task-(\d+)$/u.exec(event.turnId);
    if (match === null) return;
    const generation = Number(match[1]);
    if (
      !Number.isSafeInteger(generation) ||
      generation < this.#generation ||
      !Number.isSafeInteger(event.seq) ||
      event.seq < 1 ||
      (generation === this.#generation && event.seq <= this.#eventSeq)
    )
      return;
    if (generation > this.#generation) {
      this.#generation = generation;
      this.#set({ compact: undefined });
    }
    this.#eventSeq = event.seq;
    if (event.type === "compact/started")
      this.#set({
        compact: this.#taskEnded
          ? unconfirmedCompaction
          : {
              phase: "running",
              text: "已观察到子任务压缩开始，等待压缩结果。原始历史保留。",
              asciiText:
                "Task compaction started. Awaiting the outcome. Original history is retained.",
            },
      });
    else if (event.type === "compact/completed")
      this.#set({
        compact: {
          phase: "completed",
          text:
            "压缩视图已采用：" +
            (event.beforeMessages ?? "未知") +
            " → " +
            (event.keptMessages ?? "未知") +
            " 条模型消息；原始历史保留。",
          asciiText: `Compacted view adopted: ${event.beforeMessages ?? "unknown"} -> ${event.keptMessages ?? "unknown"} model messages. Original history is retained.`,
        },
      });
    else if (event.type === "compact/failed")
      this.#set({
        compact: {
          phase: "failed",
          text:
            "上下文压缩失败：" +
            (event.error ?? "原因未提供，请查看任务原事实。") +
            (event.circuitOpen === true ? " 后续自动压缩已停止重试。" : ""),
          asciiText:
            "Compaction failed: " +
            (event.error ?? "See task evidence for details.") +
            (event.circuitOpen === true ? " Automatic retries stopped." : ""),
        },
      });
  }
  #finish(): void {
    const display = this.state?.display;
    this.#set({
      phase:
        display?.cause !== undefined
          ? "failed"
          : display?.proof === "notification"
            ? "pending"
            : "ready",
    });
  }
  async refresh(): Promise<void> {
    const state = this.state,
      source = this.#source,
      projection = this.#projection;
    if (state === undefined) return;
    if (source === undefined || projection === undefined || !source.current()) {
      await this.open(state.taskId);
      return;
    }
    const token = this.#token;
    this.#set({ phase: "loading", error: undefined, cause: undefined });
    await projection.restore();
    if (token === this.#token && this.#source === source && source.current()) this.#finish();
  }
}
