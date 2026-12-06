import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import type {
  SchedulerStatusResponse,
  TaskInspectParams,
  TaskInspectResponse,
  TaskEvidenceParams,
  TaskEvidenceResponse,
} from "@codant/api/protocol";

import { TaskPlanBrowser, type TaskPlanSource, type TaskPlanState } from "./task-plans.js";
import type { TaskHistoryTransport } from "./task-history-browser.js";
import type { TaskChangeTransport } from "./task-change-browser.js";

export interface TaskQueryTransport extends TaskHistoryTransport, TaskChangeTransport {
  status(): Promise<SchedulerStatusResponse>;
  inspect(params: TaskInspectParams): Promise<TaskInspectResponse>;
  evidence(params: TaskEvidenceParams): Promise<TaskEvidenceResponse>;
  captureEvidence?(): (params: TaskEvidenceParams) => Promise<TaskEvidenceResponse>;
  planSource?(taskId: string): TaskPlanSource;
}
export interface TaskBrowserState {
  readonly target: TaskInspectParams | undefined;
  readonly phase: "loading" | "ready" | "failed" | "unsupported" | "disconnected";
  readonly mode: "summary" | "fields" | "evidence" | "decision" | "plan" | "collaboration";
  readonly plan?: TaskPlanState | undefined;
  readonly inspection?: TaskInspectResponse | undefined;
  readonly evidence?: TaskEvidenceResponse | undefined;
  readonly scheduler?: SchedulerStatusResponse | undefined;
  readonly schedulerError?: string | undefined;
  readonly error?: string | undefined;
  readonly collaborationPages?: number | undefined;
  readonly collaborationEarlierEvicted?: boolean | undefined;
  readonly scroll: number;
}
type Viewport = { maxStart: number; capacity: number };
type CachedPage =
  | { kind: "summary"; response: TaskInspectResponse }
  | { kind: "evidence"; response: TaskEvidenceResponse; collaborationPages?: number | undefined };

const COLLABORATION_SCAN_PAGES = 4;
const COLLABORATION_CACHE_PAGES = 65;
type EvidenceIdentity = { taskId: string; rootId: string; throughSeq: number; fingerprint: string };

/** One explicit page at a time; stale responses never replace another task's view. */
export class TaskBrowser {
  state: TaskBrowserState = { target: undefined, phase: "ready", mode: "summary", scroll: 0 };
  #token = 0;
  #pages: (string | undefined)[] = [undefined];
  #page = 0;
  #cache = new Map<number, CachedPage>();
  #collaborationIdentity: EvidenceIdentity | undefined;
  #collaborationEvidence: TaskQueryTransport["evidence"] | undefined;
  #collaborationRunning: { token: number; done: Promise<void> } | undefined;
  readonly #plans: TaskPlanBrowser;
  constructor(
    private readonly transport: TaskQueryTransport,
    private readonly changed: () => void,
  ) {
    this.#plans = new TaskPlanBrowser(transport.planSource?.bind(transport), () => {
      if (this.state.target !== undefined) this.#set({ plan: this.#plans.state });
    });
  }
  #set(partial: Partial<TaskBrowserState>): void {
    this.state = { ...this.state, ...partial };
    this.changed();
  }
  #remember(index: number, value: CachedPage): void {
    this.#cache.set(index, value);
    if (this.#cache.size > 65) {
      const evict = [...this.#cache.keys()].find((key) => key !== 0);
      if (evict !== undefined) this.#cache.delete(evict);
    }
  }
  #restore(index: number): boolean {
    const cached = this.#cache.get(index);
    if (cached === undefined) return false;
    this.#token++;
    this.#page = index;
    const retainedFailure =
      this.state.phase === "failed" ||
      this.state.phase === "disconnected" ||
      this.state.phase === "unsupported";
    this.#set({
      ...(cached.kind === "summary"
        ? { inspection: cached.response, evidence: undefined }
        : { evidence: cached.response, collaborationPages: cached.collaborationPages }),
      phase: retainedFailure
        ? this.state.phase
        : cached.response.status === "unsupported"
          ? "unsupported"
          : "ready",
      error: retainedFailure ? this.state.error : undefined,
      scroll: 0,
    });
    return true;
  }
  cancel(): void {
    this.#token++;
    this.#plans.close();
    this.#set({ target: undefined });
  }
  closeObservation(): Promise<void> {
    this.cancel();
    return this.#plans.settle();
  }
  suspendObservation(): Promise<void> {
    this.#token++;
    this.#plans.close();
    if (this.state.phase === "loading")
      this.#set({ phase: "failed", error: "已切换到成果页；返回后可刷新原查询。" });
    return this.#plans.settle();
  }
  dispose(): void {
    this.#token++;
    this.#plans.close();
  }
  disconnected(): void {
    this.#token++;
    this.#plans.disconnected();
    if (this.state.target !== undefined)
      this.#set({ phase: "disconnected", error: "连接已变化；上次成功页保留。" });
  }
  async open(target: TaskInspectParams): Promise<void> {
    this.#token++;
    this.#plans.close();
    this.state = { target, phase: "loading", mode: "summary", scroll: 0 };
    this.#pages = [undefined];
    this.#page = 0;
    this.#cache.clear();
    this.changed();
    if ((await this.#inspect()) && this.state.inspection !== undefined)
      this.#remember(0, { kind: "summary", response: this.state.inspection });
  }
  async #inspect(cursor?: string): Promise<boolean> {
    const target = this.state.target;
    if (target === undefined) return false;
    const token = ++this.#token;
    this.#set({ phase: "loading", error: undefined });
    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        this.transport.inspect({ ...target, ...(cursor === undefined ? {} : { cursor }) }),
      ),
      Promise.resolve().then(() => this.transport.status()),
    ]);
    if (token !== this.#token || this.state.target !== target) return false;
    const [inspection, scheduler] = results;
    if (scheduler.status === "fulfilled")
      this.#set({ scheduler: scheduler.value, schedulerError: undefined });
    else
      this.#set({
        schedulerError:
          scheduler.reason instanceof Error ? scheduler.reason.message : "调度状态读取失败",
      });
    if (inspection.status === "rejected") {
      this.#failure(inspection.reason);
      return false;
    }
    this.#set({
      inspection: inspection.value,
      evidence: undefined,
      mode: "summary",
      scroll: 0,
      phase: inspection.value.status === "unsupported" ? "unsupported" : "ready",
    });
    if (inspection.value.status === "found") {
      if (this.#plans.state?.taskId !== inspection.value.task.id)
        void this.#plans.open(inspection.value.task.id);
    } else this.#plans.close();
    return true;
  }
  #failure(error: unknown): void {
    const reason = error instanceof Error ? error.message : "任务查询失败";
    this.#set({
      phase: reason.includes("升级") || reason.includes("不支持") ? "unsupported" : "failed",
      error: reason,
    });
  }
  async refresh(): Promise<void> {
    const priorTask = this.#plans.state?.taskId;
    if (await this.#inspect()) {
      if (this.state.inspection?.status === "found" && priorTask === this.state.inspection.task.id)
        void this.#plans.refresh();
      this.#pages = [undefined];
      this.#page = 0;
      this.#cache.clear();
      if (this.state.inspection !== undefined)
        this.#remember(0, { kind: "summary", response: this.state.inspection });
    }
  }
  async showEvidence(
    mode: "fields" | "evidence" | "decision" | "collaboration",
    cursor?: string,
  ): Promise<void> {
    const inspection = this.state.inspection;
    if (inspection?.status !== "found" || this.state.phase === "disconnected") return;
    if (this.#collaborationRunning?.token === this.#token) return;
    if (mode === "collaboration") {
      this.#collaborationIdentity = undefined;
      const token = ++this.#token;
      this.#pages = [undefined];
      this.#page = 0;
      this.#cache.clear();
      this.#set({
        mode,
        phase: "loading",
        error: undefined,
        evidence: undefined,
        collaborationEarlierEvicted: false,
        scroll: 0,
      });
      try {
        this.#collaborationEvidence = this.transport.captureEvidence?.();
        if (this.#collaborationEvidence === undefined)
          throw new Error("当前连接不支持固定通信查询来源，请升级并重连。");
      } catch (error) {
        this.#failure(error);
        return;
      }
      await this.#loadCollaboration(
        inspection.task.id,
        inspection.task.rootTaskId,
        undefined,
        token,
        0,
      );
      return;
    }
    const token = ++this.#token;
    this.#set({ phase: "loading", error: undefined, collaborationPages: undefined });
    try {
      const previous = this.#collaborationRunning;
      if (previous !== undefined) {
        this.#set({ error: "正在等待上一条通信查询结束。" });
        await previous.done;
        if (token !== this.#token) return;
        this.#set({ error: undefined });
      }
      const evidence = await this.transport.evidence({
        taskId: inspection.task.id,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (token !== this.#token) return;
      this.#pages = [cursor];
      this.#page = 0;
      this.#cache.clear();
      this.#remember(0, { kind: "evidence", response: evidence });
      this.#set({
        evidence,
        mode,
        scroll: 0,
        phase: evidence.status === "unsupported" ? "unsupported" : "ready",
      });
    } catch (error) {
      if (token === this.#token) this.#failure(error);
    }
  }

  async #loadCollaboration(
    taskId: string,
    expectedRootId: string,
    start: string | undefined,
    token: number,
    page: number,
  ): Promise<void> {
    const previous = this.#collaborationRunning;
    if (previous !== undefined) {
      this.#set({ error: "正在等待上一条通信查询结束。" });
      await previous.done;
      if (token !== this.#token) return;
      this.#set({ error: undefined });
    }
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    this.#collaborationRunning = { token, done };
    let cursor = start;
    const seen = new Set<string>();
    if (cursor !== undefined) seen.add(cursor);
    let progress: { response: TaskEvidenceResponse; count: number } | undefined;
    const retainProgress = (): void => {
      if (progress === undefined) return;
      this.#page = page;
      this.#pages[page] = start;
      this.#remember(page, {
        kind: "evidence",
        response: progress.response,
        collaborationPages: progress.count,
      });
      this.#set({ evidence: progress.response, collaborationPages: progress.count, scroll: 0 });
    };
    try {
      for (let count = 1; count <= COLLABORATION_SCAN_PAGES; count++) {
        const source = this.#collaborationEvidence;
        if (source === undefined) throw new Error("原通信查询来源不可用，请重新查询。");
        const response = await source({
          taskId,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (token !== this.#token) return;
        if (response.status !== "found") {
          if (this.#collaborationIdentity !== undefined) {
            retainProgress();
            this.#set({
              phase: response.status === "unsupported" ? "unsupported" : "failed",
              error:
                response.status === "unsupported"
                  ? "原通信查询暂不可用，保留已读取进度和原游标。"
                  : "原通信查询的固定水位前后不一致，保留已读取进度和原游标。",
            });
            return;
          }
          this.#set({
            evidence: response,
            phase: response.status === "unsupported" ? "unsupported" : "ready",
          });
          return;
        }
        const identity = {
          taskId: response.taskId,
          rootId: response.rootId,
          throughSeq: response.throughSeq,
          fingerprint: response.fingerprint,
        };
        if (
          identity.taskId !== taskId ||
          identity.rootId !== expectedRootId ||
          (this.#collaborationIdentity !== undefined &&
            (identity.taskId !== this.#collaborationIdentity.taskId ||
              identity.rootId !== this.#collaborationIdentity.rootId ||
              identity.throughSeq !== this.#collaborationIdentity.throughSeq ||
              identity.fingerprint !== this.#collaborationIdentity.fingerprint))
        )
          throw new Error("通信事实的任务身份或固定水位发生变化，已停止查询。");
        this.#collaborationIdentity ??= identity;
        const next = response.nextCursor;
        if (next !== undefined && (seen.has(next) || this.#pages.slice(0, page).includes(next)))
          throw new Error("通信事实游标未向前推进，已停止查询。");
        if (next !== undefined) seen.add(next);
        const data = response.data.filter(
          (record) =>
            record.source === "appendEvidence" &&
            record.command === "task.collaborationEvidence" &&
            (response.taskId !== response.rootId || record.ownerTaskId === response.rootId),
        );
        progress = { response: { ...response, data }, count };
        if (data.length > 0 || next === undefined || count === COLLABORATION_SCAN_PAGES) {
          retainProgress();
          this.#set({ phase: "ready" });
          return;
        }
        cursor = next;
      }
    } catch (error) {
      if (token === this.#token) {
        retainProgress();
        this.#failure(error);
      }
    } finally {
      if (this.#collaborationRunning?.token === token) this.#collaborationRunning = undefined;
      finish();
    }
  }

  async page(delta: -1 | 1): Promise<void> {
    if (
      this.state.phase === "loading" ||
      this.state.phase === "disconnected" ||
      this.state.mode === "plan"
    )
      return;
    const mode = this.state.mode;
    const data = mode === "summary" ? this.state.inspection : this.state.evidence;
    if (data?.status !== "found") return;
    if (delta === -1 && this.#page > 0 && this.#restore(this.#page - 1)) return;
    const next = delta === 1 ? data.nextCursor : this.#pages[this.#page - 1];
    if (next === undefined) return; // An implicit first page must never recapture a fresh prefix.
    if (mode === "collaboration") {
      if (!("data" in data)) return;
      const inspection = this.state.inspection;
      if (inspection?.status !== "found") return;
      if (delta === 1 && this.#page >= COLLABORATION_CACHE_PAGES - 1) {
        this.#pages.shift();
        this.#page--;
        this.#cache = new Map(
          [...this.#cache]
            .filter(([index]) => index > 0)
            .map(([index, value]) => [index - 1, value]),
        );
        this.#set({ collaborationEarlierEvicted: true });
      }
      const token = ++this.#token;
      this.#set({ phase: "loading", error: undefined });
      await this.#loadCollaboration(
        data.taskId,
        inspection.task.rootTaskId,
        next,
        token,
        this.#page + delta,
      );
      return;
    }
    if (mode === "summary") {
      if (!(await this.#inspect(next))) return;
    } else {
      if (!("data" in data)) return;
      const token = ++this.#token;
      this.#set({ phase: "loading", error: undefined });
      try {
        const result = await this.transport.evidence({
          taskId: data.taskId,
          ...(next === undefined ? {} : { cursor: next }),
        });
        if (token !== this.#token) return;
        this.#set({
          evidence: result,
          scroll: 0,
          phase: result.status === "unsupported" ? "unsupported" : "ready",
        });
      } catch (error) {
        if (token === this.#token) this.#failure(error);
        return;
      }
    }
    this.#page += delta;
    if (delta === 1) this.#pages[this.#page] = next;
    if (mode === "summary" && this.state.inspection !== undefined)
      this.#remember(this.#page, { kind: "summary", response: this.state.inspection });
    else if (mode !== "summary" && this.state.evidence !== undefined)
      this.#remember(this.#page, { kind: "evidence", response: this.state.evidence });
  }
  handleKey(input: string, key: Key, viewport?: Viewport): void {
    if (this.state.mode === "collaboration" && this.state.phase === "loading") return;
    if (this.state.phase === "disconnected" && /^(?:e|f|m|n|p|[1-4])$/u.test(input)) return;
    if (input === "r") {
      if (this.state.mode === "plan") void this.#plans.refresh();
      else void this.refresh();
      return;
    }
    if (input === "s") {
      void this.refresh();
      return;
    }
    const inspection = this.state.inspection;
    if (inspection?.status === "found") {
      if (input === "l") {
        this.#set({ mode: "plan", scroll: 0 });
        return;
      }
      if (input === "f") {
        void this.showEvidence("fields", inspection.fullTaskCursor);
        return;
      }
      if (input === "e") {
        void this.showEvidence("evidence");
        return;
      }
      if (input === "m") {
        void this.showEvidence("collaboration");
        return;
      }
      if (/^[1-4]$/u.test(input)) {
        const decision = inspection.latestDecisions[Number(input) - 1];
        if (decision?.state === "known") void this.showEvidence("decision", decision.cursor);
        return;
      }
    }
    if (input === "n" || input === "p") {
      void this.page(input === "n" ? 1 : -1);
      return;
    }
    if (key.home) {
      if (this.state.mode === "plan") this.#set({ scroll: 0 });
      else this.#restore(0);
      return;
    }
    if (viewport === undefined) return;
    const delta = key.upArrow
      ? -1
      : key.downArrow
        ? 1
        : key.pageUp
          ? -viewport.capacity
          : key.pageDown
            ? viewport.capacity
            : 0;
    if (delta !== 0 || key.end) {
      const start = Math.min(viewport.maxStart, Math.max(0, this.state.scroll));
      this.#set({
        scroll: key.end
          ? viewport.maxStart
          : Math.max(0, Math.min(viewport.maxStart, start + delta)),
      });
    }
  }
}

export function useTaskBrowser(transport: TaskQueryTransport): TaskBrowser {
  const [, bump] = useState(0),
    browserRef = useRef<TaskBrowser | undefined>(undefined);
  const browser = (browserRef.current ??= new TaskBrowser(transport, () =>
    bump((value) => value + 1),
  ));
  useEffect(
    () => () => {
      browser.dispose();
    },
    [browser],
  );
  return browser;
}
