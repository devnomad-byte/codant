import { randomUUID } from "node:crypto";
import { SessionModelClientError } from "@codant/api/session-model-client";
import type { ModelListItem } from "@codant/api/model-list-protocol";
import type {
  SessionModelQueryResponse,
  SessionModelSelectParams,
  SessionModelTargetResponse,
} from "@codant/api/session-model-protocol";
import type { ModelSelectionTransport } from "./daemon-model-selection.js";
import { TuiRpcError } from "./connection.js";

export interface ModelAttempt {
  readonly input: SessionModelSelectParams;
  status: "queued" | "applied" | "failed" | "unknown";
  cause: unknown;
}
export interface ModelBrowserState {
  mode: "catalog" | "detail" | "inherit";
  models: readonly ModelListItem[];
  selected: number;
  detail: SessionModelTargetResponse | undefined;
  loading: boolean;
  operating: boolean;
  stale: boolean;
  notice: string | undefined;
  scroll: number;
}
export interface ModelVisibleSelection {
  readonly owner: object;
  readonly kind: "row" | "confirm";
  readonly alias: string | undefined;
  readonly fingerprint: string | undefined;
}
export type ModelEntry =
  { kind: "catalog" } | { kind: "alias"; alias: string } | { kind: "inherit" };
const failure = (error: unknown): string =>
  error instanceof Error ? error.message : "模型操作失败，请查询原会话。";

/** UI state only. All model facts, acceptance and persistence remain on the original daemon. */
export class ModelBrowser {
  state: ModelBrowserState = {
    mode: "catalog",
    models: [],
    selected: 0,
    detail: undefined,
    loading: false,
    operating: false,
    stale: true,
    notice: undefined,
    scroll: 0,
  };
  readonly #attempts = new Map<string, ModelAttempt>();
  #visible = false;
  #revision = 0;
  #owner: object = {};
  constructor(
    private source: ModelSelectionTransport,
    private readonly changed: () => void,
  ) {}
  get transport(): ModelSelectionTransport {
    return this.source;
  }
  get owner(): object {
    return this.#owner;
  }
  get selected(): ModelListItem | undefined {
    return this.state.models[this.state.selected];
  }
  get attempt(): ModelAttempt | undefined {
    return this.source.sessionId === undefined
      ? undefined
      : this.#attempts.get(this.source.sessionId);
  }
  get blocked(): boolean {
    return (
      this.state.operating ||
      this.attempt?.status === "queued" ||
      this.attempt?.status === "unknown" ||
      this.source.state?.pending != null
    );
  }
  #publish(next: ModelBrowserState): void {
    this.state = next;
    this.#owner = {};
    if (this.#visible) this.changed();
  }
  bind(next: ModelSelectionTransport): void {
    const previous = this.source;
    const originalAttempt = this.attempt,
      originalStatus = originalAttempt?.status;
    this.source = next;
    if (previous.owner !== next.owner) {
      ++this.#revision;
      const attempt = this.attempt;
      if (attempt?.status === "queued") attempt.status = "unknown";
      this.#publish({
        ...this.state,
        detail: undefined,
        loading: false,
        operating: false,
        stale: true,
        mode: "catalog",
        notice: "连接或会话已变化；原选择ID保留，按r只读核实。",
      });
    }
    this.#adopt(next.state);
    const receiptChanged =
      originalAttempt !== this.attempt || originalStatus !== this.attempt?.status;
    if (
      receiptChanged ||
      previous.state !== next.state ||
      previous.current !== next.current ||
      previous.status !== next.status ||
      previous.error !== next.error
    )
      this.#publish({
        ...this.state,
        notice:
          receiptChanged && this.attempt !== undefined
            ? this.#receiptText(this.attempt)
            : this.state.notice,
      });
  }
  #adopt(receipt: SessionModelQueryResponse | undefined): void {
    if (receipt === undefined || receipt.sessionId !== this.source.sessionId) return;
    const pending = receipt.pending?.record;
    let attempt = this.#attempts.get(receipt.sessionId);
    if (
      pending !== undefined &&
      attempt?.input.selectionId !== pending.selectionId &&
      this.#makeRoom(receipt.sessionId)
    ) {
      attempt = {
        input: {
          sessionId: receipt.sessionId,
          selectionId: pending.selectionId,
          expectedCurrentId: pending.previousSelectionId,
          choice: pending.choice,
        },
        status: receipt.pending?.status === "unconfirmed" ? "unknown" : "queued",
        cause: undefined,
      };
      this.#attempts.set(receipt.sessionId, attempt);
    }
    if (attempt === undefined) return;
    const id = attempt.input.selectionId;
    if (receipt.selection?.record.selectionId === id) {
      const status = receipt.selection.status;
      attempt.status = status === "unconfirmed" ? "unknown" : status;
    } else if (receipt.current?.selectionId === id) attempt.status = "applied";
    else if (receipt.failure?.selectionId === id) attempt.status = "failed";
  }
  #makeRoom(sessionId: string): boolean {
    if (this.#attempts.has(sessionId) || this.#attempts.size < 32) return true;
    for (const [id, attempt] of this.#attempts)
      if (attempt.status === "applied" || attempt.status === "failed") this.#attempts.delete(id);
    return this.#attempts.size < 32;
  }
  #current(revision: number, source: ModelSelectionTransport): boolean {
    return (
      revision === this.#revision &&
      source.owner === this.source.owner &&
      source.sessionId === this.source.sessionId &&
      source.isCurrent() &&
      this.source.isCurrent()
    );
  }
  show(): void {
    this.#visible = true;
    this.#publish({ ...this.state });
  }
  cancel(): void {
    this.#visible = false;
    ++this.#revision;
    this.state = { ...this.state, loading: false };
  }
  back(): void {
    this.#publish({ ...this.state, mode: "catalog", scroll: 0 });
  }
  move(delta: number): void {
    this.#publish({
      ...this.state,
      selected: Math.max(0, Math.min(this.state.models.length - 1, this.state.selected + delta)),
    });
  }
  scroll(delta: number, total: number, capacity: number): void {
    this.#publish({
      ...this.state,
      scroll: Math.max(0, Math.min(Math.max(0, total - capacity), this.state.scroll + delta)),
    });
  }
  notice(text: string): void {
    this.#publish({ ...this.state, notice: text });
  }
  async load(entry: ModelEntry = { kind: "catalog" }): Promise<void> {
    if (this.state.operating || this.state.loading) return;
    if (this.blocked) {
      await this.recheck();
      return;
    }
    const source = this.source,
      sessionId = source.sessionId,
      revision = ++this.#revision;
    this.#publish({
      ...this.state,
      loading: true,
      stale: true,
      notice: "读取当前会话与完整模型目录…",
    });
    try {
      if (!source.isCurrent() || !source.supported || sessionId === undefined)
        throw new Error("会话选模未就绪，请连接支持此能力的daemon。草稿及附件保留。");
      const receipt = await source.query({ sessionId });
      if (!this.#current(revision, source)) return;
      this.#adopt(receipt);
      const catalog = await source.models.list();
      if (!this.#current(revision, source)) return;
      const models = [...catalog.models].sort((a, b) =>
        a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0,
      );
      this.#publish({
        ...this.state,
        mode: "catalog",
        models,
        selected: 0,
        detail: undefined,
        scroll: 0,
        loading: false,
        stale: false,
        notice: undefined,
      });
      if (entry.kind === "alias") await this.openAlias(entry.alias);
      else if (entry.kind === "inherit") this.inherit();
    } catch (error) {
      if (revision === this.#revision && source.owner === this.source.owner)
        this.#publish({ ...this.state, loading: false, stale: true, notice: failure(error) });
    }
  }
  async openAlias(alias: string): Promise<void> {
    if (this.state.loading || this.state.operating) return;
    const source = this.source,
      sessionId = source.sessionId,
      revision = ++this.#revision;
    this.#publish({
      ...this.state,
      mode: "detail",
      loading: true,
      detail: undefined,
      scroll: 0,
      notice: "读取目标身份；尚未选择…",
    });
    try {
      if (!source.isCurrent() || sessionId === undefined)
        throw new Error("原会话连接已变化，请重新读取目录。");
      const detail = await source.target({ sessionId, alias });
      if (!this.#current(revision, source)) return;
      this.#publish({
        ...this.state,
        detail,
        loading: false,
        stale: false,
        notice: "请核对目的端点与范围；Enter仅改变当前会话。",
      });
    } catch (error) {
      if (revision === this.#revision && source.owner === this.source.owner)
        this.#publish({ ...this.state, loading: false, stale: true, notice: failure(error) });
    }
  }
  inherit(): void {
    this.#publish({
      ...this.state,
      mode: "inherit",
      detail: undefined,
      scroll: 0,
      notice: "恢复项目worker映射；项目未指定时继承全局默认。确认后由daemon解析真实目标。",
    });
  }
  async recheck(): Promise<void> {
    if (this.state.loading || this.state.operating) return;
    const pending = this.source.state?.pending;
    const attempt =
      this.attempt?.status === "queued" || this.attempt?.status === "unknown"
        ? this.attempt
        : pending === null || pending === undefined
          ? this.attempt
          : {
              input: {
                sessionId: pending.record.sessionId,
                selectionId: pending.record.selectionId,
                expectedCurrentId: pending.record.previousSelectionId,
                choice: pending.record.choice,
              },
              status: pending.status === "unconfirmed" ? ("unknown" as const) : ("queued" as const),
              cause: undefined,
            };
    if (attempt === undefined || attempt.status === "applied" || attempt.status === "failed") {
      await this.load();
      return;
    }
    const source = this.source,
      revision = ++this.#revision;
    this.#publish({ ...this.state, loading: true, notice: "仅查询原选择ID，不重发选择或任务…" });
    try {
      if (!source.isCurrent() || source.sessionId !== attempt.input.sessionId)
        throw new Error("请回到原会话后查询此选择ID。");
      const result = await source.query({
        sessionId: attempt.input.sessionId,
        selectionId: attempt.input.selectionId,
      });
      if (!this.#current(revision, source)) return;
      this.#adopt(result);
      if (result.selection !== undefined)
        attempt.status =
          result.selection.status === "unconfirmed" ? "unknown" : result.selection.status;
      this.#publish({ ...this.state, loading: false, notice: this.#receiptText(attempt) });
    } catch (error) {
      if (revision === this.#revision && source.owner === this.source.owner)
        this.#publish({
          ...this.state,
          loading: false,
          notice: "原选择结果仍待确认：" + failure(error),
        });
    }
  }
  #receiptText(attempt: ModelAttempt): string {
    return attempt.status === "applied"
      ? "会话选择已应用；其它会话及全局默认不变。"
      : attempt.status === "failed"
        ? "会话选择失败，原模型保留；可查看失败原因并重新选择。"
        : attempt.status === "queued"
          ? "已受理，等待原轮次物理收束；当前模型继续有效。"
          : "原选择结果未确认；按r查询原ID，不重复选择。";
  }
  async confirm(proof: ModelVisibleSelection): Promise<void> {
    if (
      proof.owner !== this.owner ||
      proof.kind !== "confirm" ||
      this.state.loading ||
      this.state.stale ||
      this.blocked
    )
      return;
    const source = this.source,
      sessionId = source.sessionId,
      detail = this.state.detail;
    if (
      !source.isCurrent() ||
      !source.supported ||
      sessionId === undefined ||
      source.state === undefined
    ) {
      this.notice("原会话未确认，请先读取当前模型。");
      return;
    }
    if (
      this.state.mode === "detail" &&
      (detail === undefined ||
        proof.alias !== detail.target.alias ||
        proof.fingerprint !== detail.target.fingerprint)
    )
      return;
    if (this.state.mode !== "inherit" && this.state.mode !== "detail") return;
    if (!this.#makeRoom(sessionId)) {
      this.notice("待确认会话记录已达32项；请先查询原ID，记录未丢弃。");
      return;
    }
    let choice: SessionModelSelectParams["choice"];
    if (this.state.mode === "inherit") choice = { kind: "inherit" };
    else {
      if (detail === undefined) return;
      choice = { kind: "alias", alias: detail.target.alias, sourceIdentity: detail.target };
    }
    const attempt: ModelAttempt = {
      input: {
        sessionId,
        selectionId: randomUUID(),
        expectedCurrentId: source.state.current?.selectionId ?? null,
        choice,
      },
      status: "queued",
      cause: undefined,
    };
    this.#attempts.set(sessionId, attempt);
    this.#publish({
      ...this.state,
      operating: true,
      notice: "正在提交原选择ID；草稿、附件和任务保留…",
    });
    try {
      const receipt = await source.select(attempt.input);
      if (source.owner === this.source.owner && sessionId === this.source.sessionId)
        this.#adopt(receipt);
      if (this.#visible && source.owner === this.source.owner)
        this.notice(this.#receiptText(attempt));
    } catch (cause) {
      attempt.cause = cause;
      attempt.status =
        cause instanceof TuiRpcError ||
        (cause instanceof SessionModelClientError && cause.kind === "not_sent")
          ? "failed"
          : "unknown";
      if (source.owner === this.source.owner)
        this.notice(this.#receiptText(attempt) + " " + failure(cause));
    } finally {
      if (source.owner === this.source.owner) this.#publish({ ...this.state, operating: false });
    }
  }
}
