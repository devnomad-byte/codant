import type {
  MemoryCatalogParams,
  MemoryCatalogResponse,
  MemoryReadParams,
  MemoryReadResponse,
} from "@codant/api/protocol";

export interface MemoryTransport {
  catalog(params: MemoryCatalogParams): Promise<MemoryCatalogResponse>;
  read(params: MemoryReadParams): Promise<MemoryReadResponse>;
  captureDeleteOwner?(): MemoryDeleteOwner | undefined;
}
export interface MemoryDeleteOwner {
  current(): boolean;
  remove(id: string): Promise<boolean>;
}
export interface MemoryForgetFrame {
  readonly token: object;
  readonly layoutKey: string;
  readonly start: number;
  readonly end: number;
  readonly total: number;
  readonly canDelete: boolean;
}
export interface MemoryDeleteConfirmation {
  readonly token: object;
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly originSession?: string | undefined;
  readonly scroll: number;
  readonly seenThrough: number;
  readonly layoutKey?: string | undefined;
}
type Scope = NonNullable<MemoryCatalogParams["scope"]>;
type Page = NonNullable<MemoryReadResponse>;
type Target = {
  scope: Scope;
  cursor?: string | undefined;
  previous: (string | undefined)[];
  offset: number;
};
export interface MemoryBrowserState {
  mode: "catalog" | "detail";
  catalog: MemoryCatalogResponse &
    Target & {
      selected: number;
      loading: boolean;
      notice?: string | undefined;
      noticeAscii?: string | undefined;
    };
  detail?: {
    id: string;
    metadata?: Page["metadata"];
    pages: Page[];
    index: number;
    scroll: number;
    loading: boolean;
    error?: string | undefined;
    terminal: boolean;
  };
  deleting: boolean;
  confirmation?: MemoryDeleteConfirmation | undefined;
}
const failure = (error: unknown): string =>
  error instanceof Error && error.message.trim() ? error.message : "记忆读取失败，请重试";

type DeleteCapture = {
  readonly token: object;
  readonly owner: MemoryDeleteOwner;
  readonly revision: number;
  readonly catalogScope: Scope;
  readonly cursor: string | undefined;
  readonly currentScope: string;
  readonly selected: number;
  readonly data: MemoryCatalogResponse["data"];
  readonly row: string;
};

function sameForgetFrame(a: MemoryForgetFrame, b: MemoryForgetFrame): boolean {
  return (
    a.token === b.token &&
    a.layoutKey === b.layoutKey &&
    a.start === b.start &&
    a.end === b.end &&
    a.total === b.total &&
    a.canDelete === b.canDelete
  );
}

/** Match the confirmation page's reversible ASCII JSON representation. */
function escapedForgetId(id: string): string {
  return JSON.stringify(id).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** Human browsing only: bounded pages, with no model context or filesystem access. */
export class MemoryBrowser {
  state: MemoryBrowserState = {
    mode: "catalog",
    catalog: {
      scope: "project",
      currentScope: "project",
      data: [],
      previous: [],
      offset: 0,
      selected: 0,
      loading: false,
    },
    deleting: false,
  };
  #revision = 0;
  #visible = false;
  #catalogTarget: Target | undefined;
  #readTarget: MemoryReadParams | undefined;
  #deleteOwner: MemoryDeleteOwner | undefined;
  #deleteCapture: DeleteCapture | undefined;
  #forgetFrame: MemoryForgetFrame | undefined;
  #forgetTotal: number | undefined;
  #deleteEpoch = 0;
  #lastForget:
    | {
        readonly token: object;
        readonly id: string;
        readonly status: "pending" | "confirmed" | "unconfirmed";
      }
    | undefined;
  constructor(
    private readonly transport: MemoryTransport,
    private readonly changed: () => void,
    private readonly reportForget?: (message: string) => void,
  ) {}
  #publish(next: MemoryBrowserState): void {
    this.state = next;
    if (this.#visible) this.changed();
  }
  #clearConfirmation(): void {
    this.#deleteCapture = undefined;
    this.#forgetFrame = undefined;
    this.#forgetTotal = undefined;
    if (this.state.confirmation !== undefined)
      this.state = { ...this.state, confirmation: undefined };
  }
  #ownerCurrent(owner: MemoryDeleteOwner): boolean {
    try {
      return owner.current();
    } catch {
      return false;
    }
  }
  #confirmationCurrent(): boolean {
    const captured = this.#deleteCapture;
    const confirmation = this.state.confirmation;
    const catalog = this.state.catalog;
    const row = this.selected;
    return (
      captured !== undefined &&
      confirmation?.token === captured.token &&
      this.#visible &&
      this.state.mode === "catalog" &&
      !this.state.deleting &&
      !catalog.loading &&
      captured.revision === this.#revision &&
      this.#deleteOwner === captured.owner &&
      this.#ownerCurrent(captured.owner) &&
      catalog.scope === captured.catalogScope &&
      catalog.cursor === captured.cursor &&
      catalog.currentScope === captured.currentScope &&
      catalog.selected === captured.selected &&
      catalog.data === captured.data &&
      row !== undefined &&
      JSON.stringify(row) === captured.row &&
      row.id === confirmation.id &&
      row.title === confirmation.title &&
      row.scope === confirmation.scope &&
      row.originSession === confirmation.originSession
    );
  }
  #invalidateConfirmation(): void {
    this.#deleteOwner = undefined;
    this.#clearConfirmation();
    this.notice("记忆目录或连接已变化，请按 r 刷新后重新选择");
  }
  get selected(): MemoryCatalogResponse["data"][number] | undefined {
    return this.state.catalog.data[this.state.catalog.selected];
  }
  forgetExitNotice(): string | undefined {
    const last = this.#lastForget;
    if (last === undefined) return undefined;
    if (last.status === "confirmed") return `记忆 ${last.id} 已确认删除。`;
    return last.status === "pending"
      ? `记忆 ${last.id}：退出时删除结果未确认，请重新打开 /memory 刷新核实，勿盲目重试。`
      : `记忆 ${last.id} 删除结果未确认，请重新打开 /memory 刷新核实，勿盲目重试。`;
  }
  move(delta: number): void {
    const catalog = this.state.catalog;
    const selected = Math.max(0, Math.min(catalog.data.length - 1, catalog.selected + delta));
    if (selected !== catalog.selected) this.#clearConfirmation();
    this.#publish({
      ...this.state,
      catalog: {
        ...catalog,
        selected,
      },
    });
  }
  showCatalog(): void {
    const owner = this.#deleteOwner;
    this.cancel();
    this.#visible = true;
    if (owner && this.#ownerCurrent(owner)) this.#deleteOwner = owner;
    this.#publish({ ...this.state, mode: "catalog" });
  }
  async load(scope: Scope = this.state.catalog.scope, direction: -1 | 0 | 1 = 0): Promise<void> {
    const old = this.state.catalog;
    if ((direction === 1 && !old.nextCursor) || (direction === -1 && !old.previous.length)) {
      this.notice(
        direction === 1
          ? "已到目录末尾"
          : old.offset
            ? "前页已离开缓存，Home从头读取"
            : "已到目录开头",
      );
      return;
    }
    const previous =
      direction === 1
        ? [...old.previous, old.cursor].slice(-32)
        : direction === -1
          ? old.previous.slice(0, -1)
          : [];
    await this.#catalog({
      scope,
      cursor: direction === 1 ? old.nextCursor : direction === -1 ? old.previous.at(-1) : undefined,
      previous,
      offset:
        direction === 0 ? 0 : old.offset + (direction === 1 && old.previous.length === 32 ? 1 : 0),
    });
  }
  async #catalog(target: Target): Promise<void> {
    this.#deleteOwner = undefined;
    this.#clearConfirmation();
    const deleteEpoch = this.#deleteEpoch;
    let owner: MemoryDeleteOwner | undefined;
    try {
      owner = this.transport.captureDeleteOwner?.();
    } catch {
      // A read-only transport or unavailable owner can still show the catalog.
    }
    const revision = ++this.#revision;
    this.#catalogTarget = target;
    this.#publish({
      ...this.state,
      mode: "catalog",
      catalog: {
        ...this.state.catalog,
        loading: true,
        notice: "读取目录中…，原页保留",
        noticeAscii: undefined,
      },
    });
    try {
      const result = await this.transport.catalog({
        scope: target.scope,
        ...(target.cursor ? { cursor: target.cursor } : {}),
        limit: 20,
      });
      if (revision !== this.#revision) return;
      const selected = result.data.findIndex((row) => row.id === this.selected?.id);
      this.#catalogTarget = undefined;
      if (
        owner &&
        !this.state.deleting &&
        deleteEpoch === this.#deleteEpoch &&
        this.#ownerCurrent(owner)
      )
        this.#deleteOwner = owner;
      this.#publish({
        ...this.state,
        catalog: {
          ...result,
          ...target,
          selected: Math.max(0, selected),
          loading: false,
          ...(owner && this.#deleteOwner === undefined
            ? { notice: "目录连接或删除状态已变化，请在删除结束后按 r 刷新" }
            : {}),
        },
      });
    } catch (error) {
      if (revision === this.#revision) this.notice(failure(error));
    }
  }
  notice(notice: string): void {
    this.#publish({
      ...this.state,
      catalog: { ...this.state.catalog, loading: false, notice, noticeAscii: undefined },
    });
  }
  async open(): Promise<void> {
    const row = this.selected;
    if (!row || this.state.catalog.loading || this.state.deleting) return;
    this.#clearConfirmation();
    if (this.state.detail?.id === row.id) {
      if (this.#readTarget?.id !== row.id) this.#readTarget = undefined;
      this.#publish({ ...this.state, mode: "detail" });
      return;
    }
    await this.#read({ id: row.id, cursor: 0 });
  }
  async home(): Promise<void> {
    if (this.state.mode === "catalog") await this.load();
    else if (this.state.detail)
      await this.#read({ id: this.#readTarget?.id ?? this.state.detail.id, cursor: 0 });
  }
  async retry(): Promise<void> {
    if (this.state.catalog.loading || this.state.detail?.loading) return;
    if (this.state.mode === "catalog" && this.#catalogTarget)
      await this.#catalog(this.#catalogTarget);
    else if (this.state.mode === "catalog") await this.load();
    else if (!this.state.detail?.terminal && this.#readTarget) await this.#read(this.#readTarget);
  }
  async #read(target: MemoryReadParams): Promise<void> {
    const revision = ++this.#revision;
    this.#readTarget = target;
    const prior = this.state.detail;
    this.#publish({
      ...this.state,
      mode: "detail",
      detail: {
        ...(prior ?? { id: target.id, pages: [], index: 0, scroll: 0, terminal: false }),
        loading: true,
        terminal: false,
        error: `正在读取：${target.id}，原页保留`,
      },
    });
    try {
      const page = await this.transport.read(target);
      if (revision !== this.#revision) return;
      if (!page) throw new Error("记忆已不存在，已读内容保留，请按Home重新打开");
      const cursor = target.cursor ?? 0,
        end = page.cursor + page.content.length;
      if (
        page.id !== target.id ||
        page.cursor !== cursor ||
        (target.version && page.version !== target.version) ||
        (cursor > 0 && prior?.pages[0]?.totalCharacters !== page.totalCharacters) ||
        end > page.totalCharacters ||
        (page.nextCursor !== undefined
          ? page.nextCursor !== end || end <= cursor || end >= page.totalCharacters
          : end !== page.totalCharacters) ||
        (cursor === 0 && page.metadata?.id !== target.id)
      )
        throw new Error("记忆分段或来源已变化，请按Home重新打开");
      const pages = cursor === 0 ? [page] : [...(prior?.pages ?? []), page].slice(-32);
      this.#readTarget = undefined;
      this.#publish({
        ...this.state,
        detail: {
          id: page.id,
          metadata: cursor === 0 ? page.metadata : prior?.metadata,
          pages,
          index: pages.length - 1,
          scroll: 0,
          loading: false,
          terminal: false,
        },
      });
    } catch (error) {
      const detail = this.state.detail;
      if (revision !== this.#revision || !detail) return;
      const message = failure(error),
        terminal = /变化|不存在|重新打开/.test(message);
      this.#publish({
        ...this.state,
        detail: { ...detail, loading: false, error: message, terminal },
      });
    }
  }
  scroll(delta: number, total: number, capacity: number): void {
    const detail = this.state.detail;
    if (detail)
      this.#publish({
        ...this.state,
        detail: {
          ...detail,
          scroll: Math.max(
            0,
            Math.min(
              Math.max(0, total - capacity),
              Math.min(detail.scroll, Math.max(0, total - capacity)) + delta,
            ),
          ),
        },
      });
  }
  async page(delta: -1 | 1, total: number, capacity: number): Promise<void> {
    const detail = this.state.detail;
    if (!detail || detail.loading) return;
    const max = Math.max(0, total - capacity),
      visible = Math.min(max, detail.scroll);
    if ((delta > 0 && visible < max) || (delta < 0 && visible > 0)) {
      this.scroll(delta * capacity, total, capacity);
      return;
    }
    const index = detail.index + delta;
    if (index >= 0 && index < detail.pages.length)
      this.#publish({
        ...this.state,
        detail: { ...detail, index, scroll: delta < 0 ? Number.MAX_SAFE_INTEGER : 0 },
      });
    else if (delta > 0 && !detail.terminal) {
      const last = detail.pages.at(-1);
      if (last?.nextCursor !== undefined)
        await this.#read({ id: detail.id, cursor: last.nextCursor, version: last.version });
    } else if (delta < 0 && detail.pages[0]?.cursor !== 0)
      this.#publish({
        ...this.state,
        detail: { ...detail, error: "前文已离开缓存，Home从头读取" },
      });
  }
  beginForget(id: string): boolean {
    const catalog = this.state.catalog;
    const row = this.selected;
    const owner = this.#deleteOwner;
    if (
      !this.#visible ||
      this.state.mode !== "catalog" ||
      this.state.deleting ||
      catalog.loading ||
      this.state.confirmation !== undefined ||
      row?.id !== id ||
      owner === undefined ||
      !this.#ownerCurrent(owner)
    ) {
      this.#invalidateConfirmation();
      return false;
    }
    const token = Object.freeze({});
    this.#deleteCapture = {
      token,
      owner,
      revision: this.#revision,
      catalogScope: catalog.scope,
      cursor: catalog.cursor,
      currentScope: catalog.currentScope,
      selected: catalog.selected,
      data: catalog.data,
      row: JSON.stringify(row),
    };
    this.#forgetFrame = undefined;
    this.#forgetTotal = undefined;
    this.#publish({
      ...this.state,
      confirmation: Object.freeze({
        token,
        id: row.id,
        title: row.title,
        scope: row.scope,
        originSession: row.originSession,
        scroll: 0,
        seenThrough: 0,
      }),
    });
    return true;
  }
  ackForgetFrame(frame: MemoryForgetFrame): void {
    const confirmation = this.state.confirmation;
    if (!confirmation || frame.token !== confirmation.token) return;
    if (!this.#confirmationCurrent()) {
      this.#invalidateConfirmation();
      return;
    }
    if (
      !frame.layoutKey ||
      !Number.isSafeInteger(frame.start) ||
      !Number.isSafeInteger(frame.end) ||
      !Number.isSafeInteger(frame.total) ||
      typeof frame.canDelete !== "boolean" ||
      frame.start < 0 ||
      frame.end <= frame.start ||
      frame.end > frame.total
    ) {
      this.#forgetFrame = undefined;
      return;
    }
    let current = confirmation;
    if (confirmation.layoutKey !== frame.layoutKey) {
      this.#forgetFrame = undefined;
      this.#forgetTotal = frame.total;
      current = { ...confirmation, layoutKey: frame.layoutKey, scroll: 0, seenThrough: 0 };
      if (frame.start !== 0) {
        this.#publish({ ...this.state, confirmation: Object.freeze(current) });
        return;
      }
    } else if (this.#forgetTotal !== frame.total) {
      this.#forgetFrame = undefined;
      this.#forgetTotal = undefined;
      this.#publish({
        ...this.state,
        confirmation: Object.freeze({
          ...confirmation,
          layoutKey: undefined,
          scroll: 0,
          seenThrough: 0,
        }),
      });
      return;
    }
    if (frame.start !== current.scroll || frame.start > current.seenThrough) return;
    this.#forgetFrame = Object.freeze({ ...frame });
    const seenThrough = Math.max(current.seenThrough, frame.end);
    if (current !== confirmation || seenThrough !== confirmation.seenThrough)
      this.#publish({
        ...this.state,
        confirmation: Object.freeze({ ...current, seenThrough }),
      });
  }
  scrollForget(frame: MemoryForgetFrame, delta: number): void {
    const confirmation = this.state.confirmation;
    if (!confirmation || frame.token !== confirmation.token) return;
    if (!this.#confirmationCurrent()) {
      this.#invalidateConfirmation();
      return;
    }
    if (
      !this.#forgetFrame ||
      !sameForgetFrame(frame, this.#forgetFrame) ||
      confirmation.layoutKey !== frame.layoutKey ||
      confirmation.scroll !== frame.start ||
      frame.start > confirmation.seenThrough ||
      !Number.isSafeInteger(delta) ||
      delta === 0
    )
      return;
    const capacity = frame.end - frame.start;
    const step = Math.sign(delta) * Math.min(Math.abs(delta), capacity);
    const scroll = Math.max(0, Math.min(Math.max(0, frame.total - capacity), frame.start + step));
    if (scroll === confirmation.scroll) return;
    this.#forgetFrame = undefined;
    this.#publish({ ...this.state, confirmation: Object.freeze({ ...confirmation, scroll }) });
  }
  dismissForget(): void {
    if (this.state.confirmation === undefined) return;
    this.#clearConfirmation();
    this.#publish({ ...this.state });
  }
  async confirmForget(token: object, frame: MemoryForgetFrame): Promise<void> {
    const confirmation = this.state.confirmation;
    if (!confirmation || confirmation.token !== token || frame.token !== token) return;
    if (!this.#confirmationCurrent()) {
      this.#invalidateConfirmation();
      return;
    }
    if (
      !this.#forgetFrame ||
      !sameForgetFrame(frame, this.#forgetFrame) ||
      !frame.canDelete ||
      confirmation.layoutKey !== frame.layoutKey ||
      confirmation.scroll !== frame.start ||
      frame.end !== frame.total ||
      this.#forgetTotal !== frame.total ||
      confirmation.seenThrough < frame.total
    )
      return;
    const captured = this.#deleteCapture;
    if (!captured) return;
    const escapedId = escapedForgetId(confirmation.id);
    const label = `转义:${escapedId}`;
    this.#lastForget = { token, id: label, status: "pending" };
    this.#clearConfirmation();
    this.#deleteOwner = undefined;
    this.#deleteEpoch += 1;
    this.#publish({ ...this.state, deleting: true });
    let ok = false;
    try {
      ok = await captured.owner.remove(confirmation.id);
    } catch {
      // A missing acknowledgement is not proof that the card was preserved.
    }
    if (this.#lastForget?.token === token)
      this.#lastForget = { token, id: label, status: ok ? "confirmed" : "unconfirmed" };
    // A catalog requested before or during this operation cannot authorize another deletion.
    this.#deleteOwner = undefined;
    this.#deleteEpoch += 1;
    const current = this.state.catalog;
    const notice = ok
      ? `记忆 ${label} 已确认删除；再次删除请先刷新目录`
      : `记忆 ${label} 删除结果未确认，请先刷新核实，再决定是否重试`;
    const noticeAscii = ok
      ? `Deletion confirmed. Refresh before deleting again. Escaped ID: ${escapedId}.`
      : `Deletion unconfirmed. Refresh to check before retrying. Escaped ID: ${escapedId}.`;
    if (
      captured.revision === this.#revision &&
      current.scope === captured.catalogScope &&
      current.cursor === captured.cursor &&
      current.currentScope === captured.currentScope &&
      current.data === captured.data
    ) {
      const connected = this.#ownerCurrent(captured.owner);
      const original = current.data.find((row) => row.id === confirmation.id);
      const sameRow = original !== undefined && JSON.stringify(original) === captured.row;
      const data =
        ok && connected && sameRow
          ? current.data.filter((row) => row.id !== confirmation.id)
          : current.data;
      const selectedId = current.data[current.selected]?.id;
      const selected = data.findIndex((row) => row.id === selectedId);
      this.#publish({
        ...this.state,
        deleting: false,
        catalog: {
          ...current,
          data,
          selected:
            selected >= 0 ? selected : Math.max(0, Math.min(current.selected, data.length - 1)),
          notice,
          noticeAscii,
        },
      });
    } else {
      // Preserve a newer page exactly; its owner has been retired above.
      this.#publish({
        ...this.state,
        deleting: false,
        catalog: { ...current, notice, noticeAscii },
      });
    }
    try {
      this.reportForget?.(notice);
    } catch {
      // The catalog notice remains available if the optional observer fails.
    }
  }
  cancel(disconnected = false): void {
    this.#revision++;
    this.#deleteOwner = undefined;
    this.#clearConfirmation();
    if (!disconnected) this.#visible = false;
    const detail = this.state.detail;
    this.state = {
      ...this.state,
      catalog: { ...this.state.catalog, loading: false },
      ...(detail
        ? {
            detail: {
              ...detail,
              loading: false,
              ...(disconnected
                ? { terminal: true, error: "连接已变化，已读内容保留，请按Home重新打开" }
                : {}),
            },
          }
        : {}),
    };
    if (disconnected) this.notice("daemon 已断开，目录保留，重连后按r刷新");
  }
}
