import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import type {
  TaskCatalogParams,
  TaskCatalogResponse,
  TaskHistoryBrowseParams,
  TaskHistoryBrowseResponse,
} from "@codant/api/task-history-protocol";
import type { TaskHistoryCommand } from "../task-history-args.js";
import type { TaskPlanSource } from "./task-plans.js";
import { TaskLiveHistory } from "./task-live-history.js";
import type { TaskLiveStep } from "./task-live-history.js";

export interface TaskHistoryTransport {
  catalog?(params: TaskCatalogParams): Promise<TaskCatalogResponse>;
  history?(params: TaskHistoryBrowseParams): Promise<TaskHistoryBrowseResponse>;
  planSource?(taskId: string): TaskPlanSource;
}
type Page =
  | {
      readonly method: "task/catalog";
      readonly params: TaskCatalogParams;
      readonly result?: TaskCatalogResponse;
    }
  | {
      readonly method: "task/history";
      readonly params: TaskHistoryBrowseParams;
      readonly result?: TaskHistoryBrowseResponse;
      readonly sourceMode?: "available" | "legacy";
    };
export interface TaskHistoryBrowserState {
  readonly open: boolean;
  readonly page: Page;
  readonly phase: "ready" | "loading" | "failed" | "disconnected";
  readonly error?: string | undefined;
  readonly selection: number;
  readonly scroll: number | undefined;
  readonly viewSelection: number;
  readonly live: readonly TaskLiveStep[];
  readonly liveOmitted: boolean;
  readonly liveMode: boolean;
  readonly observing: boolean;
  readonly observationError?: string | undefined;
}
type SavedPage = Pick<TaskHistoryBrowserState, "page" | "selection" | "scroll" | "viewSelection">;
type Frame = {
  saved: SavedPage;
  previous: SavedPage[];
  sourceMode: boolean | undefined;
  liveMode: boolean;
  pending: boolean;
};
const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const kinds = ["all", "model", "tool", "message", "compact"] as const;

/** Explicit page reads; bounded navigation retains user position without retaining whole histories. */
export class TaskHistoryBrowser {
  state: TaskHistoryBrowserState = {
    open: false,
    page: { method: "task/catalog", params: {} },
    phase: "ready",
    selection: 0,
    scroll: undefined,
    viewSelection: 0,
    live: [],
    liveOmitted: false,
    liveMode: false,
    observing: false,
  };
  #token = 0;
  #observationVersion = 0;
  #frames: Frame[] = [];
  #previous: SavedPage[] = [];
  #source: TaskPlanSource | undefined;
  #projection: TaskLiveHistory | undefined;
  #closing: Promise<void> = Promise.resolve();
  #sourceMode: boolean | undefined;
  constructor(
    private readonly transport: TaskHistoryTransport,
    private readonly changed: () => void,
    private readonly ascii = false,
  ) {}

  #set(value: Partial<TaskHistoryBrowserState>): void {
    this.state = { ...this.state, ...value };
    this.changed();
  }
  #save(): SavedPage {
    const { page, selection, scroll, viewSelection } = this.state;
    return { page, selection, scroll, viewSelection };
  }
  #release(): Promise<void> {
    const source = this.#source;
    this.#source = undefined;
    if (source !== undefined)
      this.#closing = source.close().catch((error: unknown) => {
        this.#set({ observationError: reason(error), observing: false });
      });
    return this.#closing;
  }
  async close(): Promise<void> {
    this.#token++;
    await this.suspend();
  }
  /** Another panel temporarily covers history; the original page read can still finish. */
  async suspend(): Promise<void> {
    this.#observationVersion++;
    this.#set({ open: false, observing: false });
    await this.#release();
  }
  async resume(): Promise<void> {
    this.#set({ open: true });
    if (this.state.phase === "disconnected") return;
    await this.#observe(
      this.state.page.method === "task/history" ? this.state.page.params.taskId : undefined,
      this.#token,
    );
  }
  disconnected(): void {
    this.#token++;
    this.#observationVersion++;
    this.#sourceMode = undefined;
    void this.#release();
    this.#set({
      phase: "disconnected",
      observing: false,
      error: this.ascii
        ? "Connection changed. After reconnecting, press r to reread the same task without resuming it."
        : "连接已变化；保留已读页。重连后 r 按原任务重新读取，不恢复执行。",
    });
  }
  async open(command: TaskHistoryCommand = { method: "task/catalog", params: {} }): Promise<void> {
    this.#frames = [];
    this.#previous = [];
    this.#sourceMode = undefined;
    await this.#load(command, true);
  }
  async #observe(taskId: string | undefined, token: number): Promise<void> {
    const version = ++this.#observationVersion;
    await this.#release();
    if (token !== this.#token || version !== this.#observationVersion || !this.state.open) return;
    this.#projection = undefined;
    this.#set({ live: [], liveOmitted: false, observing: false, observationError: undefined });
    if (taskId === undefined || this.transport.planSource === undefined) return;
    try {
      const source = this.transport.planSource(taskId);
      this.#projection = new TaskLiveHistory(taskId, source.supportsSearchStatusEvents === true);
      this.#source = source;
      const isCurrent = (): boolean =>
        version === this.#observationVersion && this.#source === source && this.state.open;
      const observing = await source.observe(
        (event) => {
          if (!isCurrent() || !source.current()) return;
          if (this.#projection?.receive(event))
            this.#set({
              live: [...this.#projection.rows],
              liveOmitted: this.#projection.omitted,
            });
        },
        () => {
          if (isCurrent()) this.disconnected();
        },
      );
      if (isCurrent()) this.#set({ observing });
    } catch (error) {
      if (version === this.#observationVersion && this.state.open)
        this.#set({ observing: false, observationError: reason(error) });
    }
  }
  async #load(command: TaskHistoryCommand, replace: boolean): Promise<boolean> {
    const token = ++this.#token;
    const frame = this.#frames.at(-1);
    const sameTask =
      command.method === "task/history" &&
      this.state.page.method === "task/history" &&
      command.params.taskId === this.state.page.params.taskId;
    this.#set({
      open: true,
      phase: "loading",
      error: undefined,
      ...(replace
        ? { page: command, selection: 0, scroll: undefined, viewSelection: 0, liveMode: false }
        : {}),
    });
    if (!sameTask || this.#source === undefined)
      void this.#observe(
        command.method === "task/history" ? command.params.taskId : undefined,
        token,
      );
    try {
      let page: Page;
      let sourceMode: boolean | undefined;
      if (command.method === "task/catalog") {
        if (this.transport.catalog === undefined)
          throw new Error(
            this.ascii
              ? "The client does not support the task history catalog. Upgrade Codant."
              : "客户端未接通任务历史目录，请升级。",
          );
        page = { ...command, result: await this.transport.catalog(command.params) };
      } else {
        if (this.transport.history === undefined)
          throw new Error(
            this.ascii
              ? "The client does not support saved task history. Upgrade Codant."
              : "客户端未接通任务正文历史，请升级。",
          );
        const useSources =
          "includeSearchSources" in command.params ||
          (this.#sourceMode !== false && command.params.cursor === undefined);
        const requested = useSources
          ? { ...command.params, includeSearchSources: true as const }
          : command.params;
        const result = await this.transport.history(requested);
        sourceMode = "sourceDetails" in result;
        const legacy = { ...requested } as TaskHistoryBrowseParams & {
          includeSearchSources?: true;
        };
        delete legacy.includeSearchSources;
        page = {
          method: "task/history",
          params: sourceMode ? requested : legacy,
          result,
          sourceMode: sourceMode ? "available" : "legacy",
        };
      }
      if (token !== this.#token) return false;
      if (sourceMode !== undefined) this.#sourceMode = sourceMode;
      if (frame?.pending) {
        frame.pending = false;
        if (this.#frames.length > 16) this.#frames.shift();
      }
      this.#set({ page, phase: "ready", selection: 0, scroll: undefined, viewSelection: 0 });
      return true;
    } catch (error) {
      if (token !== this.#token) return false;
      if (frame?.pending) {
        this.#frames.pop();
        await this.#restoreFrame(frame, token, reason(error));
      } else this.#set({ phase: "failed", error: reason(error) });
      return false;
    }
  }
  async refresh(): Promise<void> {
    const { method, params } = this.state.page;
    const first = { ...params };
    delete first.cursor;
    if (await this.#load({ method, params: first } as TaskHistoryCommand, false))
      this.#previous = [];
  }
  async enter(command: TaskHistoryCommand): Promise<void> {
    if (this.state.phase === "loading") return;
    this.#frames.push({
      saved: this.#save(),
      previous: this.#previous,
      sourceMode: this.#sourceMode,
      liveMode: this.state.liveMode,
      pending: true,
    });
    this.#previous = [];
    await this.#load(command, true);
  }
  async back(): Promise<void> {
    const frame = this.#frames.pop();
    if (frame === undefined) {
      await this.close();
      return;
    }
    await this.#restoreFrame(frame, ++this.#token);
  }
  async #restoreFrame(frame: Frame, token: number, error?: string): Promise<void> {
    const disconnected = this.state.phase === "disconnected";
    const original = frame.saved.page;
    const previousTaskId = original.method === "task/history" ? original.params.taskId : undefined;
    const sameObservation =
      this.state.page.method === "task/history" &&
      this.state.page.params.taskId === previousTaskId &&
      this.#source?.current() === true;
    this.#previous = frame.previous;
    if (!disconnected) this.#sourceMode = frame.sourceMode;
    this.#set({
      ...frame.saved,
      phase: disconnected ? "disconnected" : error === undefined ? "ready" : "failed",
      error: disconnected ? this.state.error : error,
      liveMode: frame.liveMode,
    });
    if (!disconnected && !sameObservation) await this.#observe(previousTaskId, token);
  }
  async next(): Promise<void> {
    if (this.state.phase !== "ready") return;
    const { page } = this.state;
    const cursor =
      page.method === "task/catalog"
        ? page.result?.status === "found"
          ? page.result.nextCursor
          : undefined
        : page.result?.status === "found"
          ? page.result.history.nextCursor
          : undefined;
    if (cursor === undefined) return;
    const previous = this.#save();
    if (
      await this.#load(
        { method: page.method, params: { ...page.params, cursor } } as TaskHistoryCommand,
        false,
      )
    ) {
      this.#previous.push(previous);
      if (this.#previous.length > 16) this.#previous.shift();
    }
  }
  previous(): void {
    const previous = this.#previous.pop();
    if (previous === undefined) return;
    this.#token++;
    if (previous.page.method === "task/history" && previous.page.sourceMode !== undefined)
      this.#sourceMode = previous.page.sourceMode === "available";
    this.#set({
      ...previous,
      phase: this.state.phase === "disconnected" ? "disconnected" : "ready",
      error: this.state.phase === "disconnected" ? this.state.error : undefined,
    });
  }
  selectedTask(): string | undefined {
    const { page, selection } = this.state;
    if (page.method === "task/history") return page.params.taskId;
    return page.result?.status === "found"
      ? (page.result.data[selection]?.id ?? page.params.parentTaskId)
      : undefined;
  }
  viewIds(): readonly string[] {
    const { page } = this.state;
    return page.method === "task/history" && page.result?.status === "found"
      ? [
          ...new Set(
            page.result.history.data.flatMap((part) =>
              part.viewId === undefined ? [] : [part.viewId],
            ),
          ),
        ]
      : [];
  }
  handleKey(
    input: string,
    key: Key,
    viewport?: { start?: number; maxStart: number; capacity: number },
  ): void {
    if (key.escape) {
      void this.back();
      return;
    }
    if (input === "r") {
      void this.refresh();
      return;
    }
    if (input === "n") {
      void this.next();
      return;
    }
    if (input === "p") {
      this.previous();
      return;
    }
    if (this.state.phase === "loading") return;
    const { page } = this.state;
    if (page.method === "task/catalog") {
      const rows = page.result?.status === "found" ? page.result.data : [];
      const selected = rows[this.state.selection];
      if (input === "h" && selected === undefined && page.params.parentTaskId !== undefined) {
        void this.enter({ method: "task/history", params: { taskId: page.params.parentTaskId } });
        return;
      }
      if ((key.return || input === "h") && selected !== undefined) {
        void this.enter({ method: "task/history", params: { taskId: selected.id } });
        return;
      }
      if (input === "c" && selected !== undefined) {
        void this.enter({
          method: "task/catalog",
          params: { rootTaskId: selected.rootTaskId, parentTaskId: selected.id },
        });
        return;
      }
      if (key.upArrow || key.downArrow || key.home || key.end) {
        const selection = key.home
          ? 0
          : key.end
            ? Math.max(0, rows.length - 1)
            : Math.max(
                0,
                Math.min(rows.length - 1, this.state.selection + (key.downArrow ? 1 : -1)),
              );
        this.#set({ selection, scroll: undefined });
      } else if (viewport && viewport.capacity > 0 && (key.pageDown || key.pageUp)) {
        const { capacity, maxStart } = viewport;
        const start = Math.min(this.state.scroll ?? viewport.start ?? 0, maxStart);
        this.#set({
          scroll: Math.max(0, Math.min(maxStart, start + (key.pageDown ? capacity : -capacity))),
        });
      }
    } else {
      if (input === "t") {
        this.#set({ liveMode: !this.state.liveMode, scroll: 0 });
        return;
      }
      if (input === "k") {
        const kind = kinds[(kinds.indexOf(page.params.kind ?? "all") + 1) % kinds.length];
        void this.enter({ method: "task/history", params: { taskId: page.params.taskId, kind } });
        return;
      }
      const views = this.viewIds();
      if (input === "[" || input === "]") {
        this.#set({
          viewSelection: Math.max(
            0,
            Math.min(views.length - 1, this.state.viewSelection + (input === "]" ? 1 : -1)),
          ),
        });
        return;
      }
      const viewId = views[this.state.viewSelection];
      if (input === "v" && viewId !== undefined) {
        void this.enter({
          method: "task/history",
          params: { taskId: page.params.taskId, source: "context-view", viewId },
        });
        return;
      }
      if (key.home) {
        this.#set({ scroll: 0 });
        return;
      }
      if (viewport !== undefined) {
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
          const start = Math.min(viewport.maxStart, Math.max(0, this.state.scroll ?? 0));
          this.#set({
            scroll: key.end
              ? viewport.maxStart
              : Math.max(0, Math.min(viewport.maxStart, start + delta)),
          });
        }
      }
    }
  }
}

export function useTaskHistoryBrowser(
  transport: TaskHistoryTransport,
  ascii = false,
): TaskHistoryBrowser {
  const [, bump] = useState(0),
    ref = useRef<TaskHistoryBrowser | undefined>(undefined);
  const browser = (ref.current ??= new TaskHistoryBrowser(
    transport,
    () => bump((value) => value + 1),
    ascii,
  ));
  useEffect(
    () => () => {
      void browser.close();
    },
    [browser],
  );
  return browser;
}
