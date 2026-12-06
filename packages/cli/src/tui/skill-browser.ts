import type {
  SkillCatalogItem,
  SkillsCatalogParams,
  SkillsCatalogResponse,
  SkillsSetParams,
  SkillsSetResponse,
} from "@codant/api/skills-protocol";

export interface SkillTransport {
  readonly owner: object;
  isCurrent(): boolean;
  catalog(params: SkillsCatalogParams): Promise<SkillsCatalogResponse>;
  set(params: SkillsSetParams): Promise<SkillsSetResponse>;
}

export interface SkillBrowserState {
  mode: "catalog" | "detail";
  catalog: SkillsCatalogResponse | undefined;
  selected: number;
  cursor: string | undefined;
  previous: (string | undefined)[];
  evicted: boolean;
  loading: boolean;
  stale: boolean;
  operating: boolean;
  notice: string | undefined;
  detail: SkillCatalogItem | undefined;
  scroll: number;
}

type Target = Pick<SkillBrowserState, "cursor" | "previous" | "evicted">;
export const skillItemId = (item: SkillCatalogItem): string =>
  item.kind === "skill"
    ? item.recordId
    : JSON.stringify([item.scope, item.phase, item.path, item.code, item.name]);

/** One real catalog page and bounded cursor history; no filesystem or model access. */
export class SkillBrowser {
  state: SkillBrowserState = {
    mode: "catalog",
    catalog: undefined,
    selected: 0,
    cursor: undefined,
    previous: [],
    evicted: false,
    loading: false,
    stale: true,
    operating: false,
    notice: undefined,
    detail: undefined,
    scroll: 0,
  };
  #revision = 0;
  #visible = true;
  #retry: { target: Target; compareVersion: boolean; prefix: string } | undefined;
  #operation: object | undefined;
  constructor(
    private transport: SkillTransport,
    readonly workspaceRoot: string,
    private readonly changed: () => void,
    private readonly ascii = false,
  ) {}
  #label(plain: string, rich: string): string {
    return this.ascii ? plain : rich;
  }
  #failure(error: unknown): string {
    return error instanceof Error
      ? error.message
      : this.#label("Skill request failed. Refresh to check.", "技能请求失败，请刷新核实");
  }
  #publish(next: SkillBrowserState): void {
    this.state = next;
    if (this.#visible) this.changed();
  }
  get selected(): SkillCatalogItem | undefined {
    return this.state.catalog?.data[this.state.selected];
  }
  bind(transport: SkillTransport): void {
    if (transport.owner === this.transport.owner) return;
    this.transport = transport;
    this.#operation = undefined;
    this.#retry = undefined;
    this.cancel(true);
  }
  #current(revision: number, transport: SkillTransport): boolean {
    return revision === this.#revision && transport === this.transport && transport.isCurrent();
  }
  move(delta: number): void {
    this.#publish({
      ...this.state,
      selected: Math.max(
        0,
        Math.min((this.state.catalog?.data.length ?? 0) - 1, this.state.selected + delta),
      ),
    });
  }
  open(): void {
    if (!this.selected || this.state.loading) return;
    this.#publish({ ...this.state, mode: "detail", detail: this.selected, scroll: 0 });
  }
  back(): void {
    this.#publish({ ...this.state, mode: "catalog" });
  }
  show(): void {
    this.#visible = true;
    this.#publish({ ...this.state, mode: "catalog" });
  }
  async load(direction: -1 | 0 | 1 = 0): Promise<void> {
    if (this.state.loading || this.state.operating) return;
    const old = this.state;
    if (direction === 1 && !old.catalog?.nextCursor) {
      this.notice(this.#label("End of catalog", "已到目录末尾"));
      return;
    }
    if (direction === -1 && old.previous.length === 0) {
      this.notice(
        old.evicted
          ? this.#label(
              "Earlier page expired. Home opens the first page.",
              "前页已离开缓存，Home从头读取",
            )
          : this.#label("Start of catalog", "已到目录开头"),
      );
      return;
    }
    const target: Target =
      direction === 0
        ? { cursor: old.cursor, previous: old.previous, evicted: old.evicted }
        : direction === 1
          ? {
              cursor: old.catalog?.nextCursor,
              previous: [...old.previous, old.cursor].slice(-32),
              evicted: old.evicted || old.previous.length === 32,
            }
          : {
              cursor: old.previous.at(-1),
              previous: old.previous.slice(0, -1),
              evicted: old.evicted,
            };
    await this.#read(target, direction !== 0);
  }
  async home(): Promise<void> {
    if (!this.state.loading && !this.state.operating)
      await this.#read({ cursor: undefined, previous: [], evicted: false }, false);
  }
  async retry(): Promise<void> {
    if (this.state.loading || this.state.operating) return;
    if (this.#retry) {
      const { target, compareVersion, prefix } = this.#retry;
      await this.#read(target, compareVersion, prefix);
    } else await this.load();
  }
  async #read(target: Target, compareVersion: boolean, prefix = ""): Promise<void> {
    this.#visible = true;
    const transport = this.transport,
      revision = ++this.#revision;
    const old = this.state.catalog,
      selectedId = this.selected && skillItemId(this.selected);
    this.#retry = { target, compareVersion, prefix };
    try {
      if (!transport.isCurrent()) {
        this.#publish({
          ...this.state,
          loading: false,
          stale: true,
          notice:
            prefix +
            this.#label(
              "Daemon unavailable. Home retries.",
              "后台未连接或技能现场已变化，按Home重试",
            ),
        });
        return;
      }
      this.#publish({
        ...this.state,
        loading: true,
        stale: true,
        notice: prefix + this.#label("Reading catalog...", "读取技能目录中…，原页保留"),
      });
      const result = await transport.catalog({
        workspaceRoot: this.workspaceRoot,
        ...(target.cursor === undefined ? {} : { cursor: target.cursor }),
        limit: 20,
      });
      if (!this.#current(revision, transport)) return;
      if (
        compareVersion &&
        old &&
        (result.version !== old.version || result.configVersion !== old.configVersion)
      )
        throw new Error(
          this.#label(
            "Skills changed. Press Home for the latest catalog.",
            "技能来源或配置版本已变化，原页保留；按Home重新读取",
          ),
        );
      const selected = Math.max(
        0,
        result.data.findIndex((row) => skillItemId(row) === selectedId),
      );
      const detailId = this.state.detail && skillItemId(this.state.detail);
      const detail = result.data.find((row) => skillItemId(row) === detailId);
      this.#retry = undefined;
      this.#publish({
        ...this.state,
        ...target,
        catalog: result,
        selected,
        loading: false,
        stale: false,
        detail,
        mode: detail ? this.state.mode : "catalog",
        scroll: 0,
        notice:
          prefix ||
          (result.complete
            ? undefined
            : this.#label(
                "Partial catalog. See diagnostics.",
                "目录读取不完整，请查看诊断；未确认项不可启停",
              )),
      });
    } catch (error) {
      if (this.#current(revision, transport))
        this.#publish({
          ...this.state,
          loading: false,
          stale: true,
          notice: prefix + this.#failure(error),
        });
    }
  }
  notice(notice: string): void {
    this.#publish({ ...this.state, notice });
  }
  async toggle(): Promise<void> {
    const row = this.state.mode === "detail" ? this.state.detail : this.selected;
    const catalog = this.state.catalog;
    if (this.state.loading || this.state.operating || this.state.stale) {
      this.notice(
        this.#label("Catalog unconfirmed. Refresh first.", "当前目录未确认，请先刷新核实"),
      );
      return;
    }
    if (!catalog?.globalEnabled) {
      this.notice(
        this.#label(
          "Skills are off in global settings.",
          "技能全局已关闭；当前操作不会更改全局配置",
        ),
      );
      return;
    }
    if (!row || row.kind !== "skill" || !["active", "disabled"].includes(row.status)) {
      this.notice(
        this.#label(
          "Toggle applies to the confirmed source. See diagnostics.",
          "只有已确认的当前来源可以启停，请查看来源和诊断",
        ),
      );
      return;
    }
    const transport = this.transport,
      operation = {},
      revision = this.#revision;
    this.#operation = operation;
    this.#publish({
      ...this.state,
      operating: true,
      notice: this.#label(
        "Applying setting. Waiting for reply...",
        "正在设置当前技能…，等待原回执",
      ),
    });
    try {
      if (!transport.isCurrent())
        throw new Error(
          this.#label(
            "Skills view changed before the toggle was sent.",
            "技能现场已变化，尚未发送设置",
          ),
        );
      await transport.set({
        workspaceRoot: this.workspaceRoot,
        name: row.name,
        recordId: row.recordId,
        version: catalog.version,
        enabled: !row.enabled,
      });
      if (this.#operation !== operation || !this.#current(revision, transport)) return;
      this.#publish({ ...this.state, operating: false, stale: true });
      await this.#read(
        { cursor: undefined, previous: [], evicted: false },
        false,
        this.#label("Toggle confirmed. ", "设置已确认；目录刷新："),
      );
    } catch (error) {
      if (this.#operation === operation && this.#current(revision, transport))
        this.#publish({
          ...this.state,
          stale: true,
          notice:
            this.#label(
              "Toggle outcome unknown. Refresh before retrying. ",
              "设置结果未确认，请先刷新核实，不自动重试：",
            ) + this.#failure(error),
        });
    } finally {
      if (this.#operation === operation) {
        this.#operation = undefined;
        this.#publish({ ...this.state, operating: false });
      }
    }
  }
  scroll(delta: number, total: number, capacity: number): void {
    const max = Math.max(0, total - capacity);
    this.#publish({
      ...this.state,
      scroll: Math.max(0, Math.min(max, Math.min(max, this.state.scroll) + delta)),
    });
  }
  cancel(disconnected = false): void {
    ++this.#revision;
    if (!disconnected) this.#visible = false;
    this.state = {
      ...this.state,
      loading: false,
      stale: true,
      operating: this.#operation !== undefined,
      notice:
        this.#operation !== undefined
          ? this.#label(
              "Toggle outcome unknown. Refresh after it settles.",
              "原设置结果尚未确认，等待收尾后请刷新核实；不会自动重试",
            )
          : disconnected
            ? this.#label(
                "Skills connection changed. Home retries.",
                "技能连接或会话已变化，原页保留；按Home重新读取",
              )
            : this.state.notice,
    };
    if (disconnected && this.#visible) this.changed();
  }
}
