import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import type {
  TaskChangeListParams,
  TaskChangeReadParams,
  TaskChangeListResponse,
  TaskChangeReadResponse,
  TaskChangeEntry,
} from "@codant/api/task-change-protocol";
import type { TaskChangeCommand } from "../task-change-args.js";

export interface TaskChangeTransport {
  changeList?(params: TaskChangeListParams): Promise<TaskChangeListResponse>;
  changeRead?(params: TaskChangeReadParams): Promise<TaskChangeReadResponse>;
}
export type TaskChangePage =
  | {
      readonly method: "task/changeList";
      readonly params: TaskChangeListParams;
      readonly result?: TaskChangeListResponse;
    }
  | {
      readonly method: "task/changeRead";
      readonly params: TaskChangeReadParams;
      readonly result?: TaskChangeReadResponse;
    };
export interface TaskChangeBrowserState {
  readonly open: boolean;
  readonly phase: "loading" | "ready" | "failed" | "disconnected";
  readonly page: TaskChangePage;
  readonly selection: number;
  /** null follows the selected file; a number is the user's viewport, including the top row. */
  readonly scroll: number | null;
  readonly error: string | undefined;
  readonly scopeHint?: string | undefined;
}
type Saved = Pick<TaskChangeBrowserState, "page" | "selection" | "scroll">;
type Frame = { saved: Saved; previous: Saved[] };

/** Saved pages carry original identities; late reads never replace a different selection. */
export class TaskChangeBrowser {
  state: TaskChangeBrowserState = {
    open: false,
    phase: "ready",
    page: { method: "task/changeList", params: { taskId: "" } },
    selection: 0,
    scroll: null,
    error: undefined,
  };
  #token = 0;
  #pendingEntry:
    { token: number; previous: Pick<TaskChangeBrowserState, "phase" | "error"> } | undefined;
  #frames: Frame[] = [];
  #previous: Saved[] = [];
  #filter: TaskChangeListParams = { taskId: "" };
  constructor(
    private readonly transport: TaskChangeTransport,
    private readonly changed: () => void,
    private readonly ascii = false,
  ) {}
  #set(patch: Partial<TaskChangeBrowserState>): void {
    this.state = { ...this.state, ...patch };
    this.changed();
  }
  #save(): Saved {
    const { page, selection, scroll } = this.state;
    return { page, selection, scroll };
  }
  async #load(command: TaskChangeCommand): Promise<boolean> {
    const token = ++this.#token;
    this.#set({ phase: "loading", error: undefined, scopeHint: undefined });
    try {
      let page: TaskChangePage;
      if (command.method === "task/changeList") {
        if (this.transport.changeList === undefined)
          throw new Error(
            this.ascii
              ? "The client does not support file results. Upgrade Codant."
              : "客户端未接通文件成果查询，请升级。",
          );
        page = { ...command, result: await this.transport.changeList(command.params) };
      } else {
        if (this.transport.changeRead === undefined)
          throw new Error(
            this.ascii
              ? "The client does not support saved file content. Upgrade Codant."
              : "客户端未接通文件成果正文，请升级。",
          );
        page = { ...command, result: await this.transport.changeRead(command.params) };
      }
      if (token !== this.#token) return false;
      this.#set({ page, phase: "ready", selection: 0, scroll: null });
      return true;
    } catch (error) {
      if (token === this.#token)
        this.#set({
          phase: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      return false;
    }
  }
  async open(command: TaskChangeCommand): Promise<void> {
    this.#frames = [];
    this.#previous = [];
    this.#filter =
      command.method === "task/changeList" ? command.params : { taskId: command.params.taskId };
    this.#set({ open: true, page: command, selection: 0, scroll: null });
    await this.#load(command);
  }
  close(): void {
    this.#token++;
    this.#set({ open: false });
  }
  disconnected(): void {
    if (!this.state.open) return;
    this.#token++;
    this.#set({
      phase: "disconnected",
      error: this.ascii
        ? "Connection lost. Reconnect to refresh the original source."
        : "连接已断开，保留原成果页；重连后可刷新原来源。",
      scopeHint: undefined,
    });
  }
  selected(): TaskChangeEntry | undefined {
    const page = this.state.page;
    return page.method === "task/changeList"
      ? page.result?.data[this.state.selection]
      : page.result?.row;
  }
  async enter(part: TaskChangeReadParams["part"] = "diff"): Promise<void> {
    const row = this.selected();
    if (row === undefined) return;
    const frame = { saved: this.#save(), previous: this.#previous };
    const { phase, error } = this.state;
    const pending = {
      token: this.#token + 1,
      previous:
        this.#pendingEntry?.token === this.#token
          ? this.#pendingEntry.previous
          : { phase: phase === "loading" ? ("ready" as const) : phase, error },
    };
    this.#pendingEntry = pending;
    const loaded = await this.#load({
      method: "task/changeRead",
      params: { taskId: row.identity.taskId, entryId: row.entryId, part },
    });
    if (this.#pendingEntry === pending) this.#pendingEntry = undefined;
    if (pending.token !== this.#token) return;
    if (loaded) {
      this.#frames.push(frame);
      if (this.#frames.length > 16) this.#frames.shift();
      this.#previous = [];
    } else this.#set(frame.saved);
  }
  #cancelPendingEntry(): Pick<TaskChangeBrowserState, "phase" | "error"> | undefined {
    const pending = this.#pendingEntry;
    if (pending?.token !== this.#token || this.state.phase !== "loading") return;
    this.#token++;
    this.#pendingEntry = undefined;
    return pending.previous;
  }
  back(): void {
    const previous = this.#cancelPendingEntry();
    if (previous !== undefined) {
      this.#set(previous);
      return;
    }
    this.#token++;
    const frame = this.#frames.pop();
    if (frame === undefined) {
      this.close();
      return;
    }
    this.#previous = frame.previous;
    this.#set({
      ...frame.saved,
      phase: this.state.phase === "disconnected" ? "disconnected" : "ready",
      error: this.state.phase === "disconnected" ? this.state.error : undefined,
    });
  }
  async next(): Promise<void> {
    const cursor = this.state.page.result?.nextCursor;
    if (
      cursor === undefined ||
      this.state.phase === "loading" ||
      this.state.phase === "disconnected"
    )
      return;
    const saved = this.#save(),
      page = this.state.page;
    if (
      await this.#load({
        method: page.method,
        params: { ...page.params, cursor },
      } as TaskChangeCommand)
    ) {
      this.#previous.push(saved);
      if (this.#previous.length > 16) this.#previous.shift();
    }
  }
  previous(): void {
    const saved = this.#previous.pop();
    if (saved === undefined) return;
    this.#token++;
    this.#set({
      ...saved,
      phase: this.state.phase === "disconnected" ? "disconnected" : "ready",
      error: this.state.phase === "disconnected" ? this.state.error : undefined,
    });
  }
  async refresh(): Promise<void> {
    const page = this.state.page,
      params = { ...page.params };
    delete params.cursor;
    if (await this.#load({ method: page.method, params } as TaskChangeCommand)) this.#previous = [];
  }
  async filter(
    source?: TaskChangeListParams["source"],
    only?: "turn" | "generation" | "all",
  ): Promise<void> {
    const params = { ...this.#filter };
    delete params.cursor;
    if (source !== undefined) params.source = source;
    const row = this.selected();
    if (only === "all") {
      delete params.turnId;
      delete params.generation;
    } else if (only === "turn") {
      if (row?.identity.turnId == null) {
        this.#set({
          scopeHint:
            row === undefined
              ? this.ascii
                ? "Select a file result first."
                : "请先选择可查看的文件成果。"
              : this.ascii
                ? "Selected result has no saved turn. Turn filtering is unavailable."
                : "所选成果未记录轮次，无法按本轮筛选。",
        });
        return;
      }
      params.generation = row.identity.generation;
      params.turnId = row.identity.turnId;
    } else if (only === "generation") {
      if (row === undefined) return;
      params.generation = row.identity.generation;
      delete params.turnId;
    }
    if (await this.#load({ method: "task/changeList", params })) {
      this.#filter = params;
      this.#frames = [];
      this.#previous = [];
    }
  }
  handleKey(
    input: string,
    key: Key,
    viewport?: { start?: number; capacity: number; maxStart: number },
  ): void {
    if (key.escape) {
      this.back();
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
    if (input === "r") {
      void this.refresh();
      return;
    }
    if (input === "1" || input === "2" || input === "3") {
      void this.filter(input === "1" ? "writes" : input === "2" ? "candidate" : "delivered");
      return;
    }
    if (input === "t" || input === "g" || input === "u") {
      void this.filter(undefined, input === "t" ? "turn" : input === "g" ? "generation" : "all");
      return;
    }
    if (key.return || input === "d" || input === "b" || input === "a") {
      void this.enter(input === "b" ? "before" : input === "a" ? "after" : "diff");
      return;
    }
    const page = this.state.page;
    if (
      page.method === "task/changeList" &&
      (key.upArrow || key.downArrow || key.home || key.end)
    ) {
      const last = Math.max(0, (page.result?.data.length ?? 0) - 1);
      const selection = key.home
        ? 0
        : key.end
          ? last
          : Math.max(0, Math.min(last, this.state.selection + (key.upArrow ? -1 : 1)));
      const previous = selection === this.state.selection ? undefined : this.#cancelPendingEntry();
      this.#set({
        ...previous,
        selection,
        scroll: null,
        ...(selection === this.state.selection ? {} : { scopeHint: undefined }),
      });
      return;
    }
    if (!viewport || viewport.capacity <= 0) return;
    const { capacity, maxStart } = viewport;
    const start = Math.min(this.state.scroll ?? viewport.start ?? 0, maxStart);
    const delta = key.upArrow
      ? -1
      : key.downArrow
        ? 1
        : key.pageUp
          ? -capacity
          : key.pageDown
            ? capacity
            : 0;
    if (delta || key.home || key.end)
      this.#set({
        scroll: key.home ? 0 : key.end ? maxStart : Math.max(0, Math.min(maxStart, start + delta)),
      });
  }
}

export function useTaskChangeBrowser(
  transport: TaskChangeTransport,
  ascii = false,
): TaskChangeBrowser {
  const [, render] = useState(0),
    ref = useRef<TaskChangeBrowser | undefined>(undefined);
  const browser = (ref.current ??= new TaskChangeBrowser(
    transport,
    () => render((n) => n + 1),
    ascii,
  ));
  useEffect(() => () => browser.close(), [browser]);
  return browser;
}
