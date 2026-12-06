import { McpClientError, McpRpcError } from "@codant/api/mcp-client";
import type {
  McpServerSummary,
  McpToolSummary,
  McpViewIdentity,
  McpOperationResponse,
  McpReloadResponse,
} from "@codant/api/mcp-protocol";
import type { DaemonMcp } from "./daemon-mcp.js";
import { McpDetail } from "./mcp-detail.js";
import {
  MCP_ACTIONS,
  MCP_ACTION_LABELS,
  type McpAction,
  type McpMenu,
  type McpVisibleSelection,
} from "./mcp-actions.js";

export interface McpPage<T> {
  readonly data: readonly T[];
  readonly cursor: string | undefined;
  readonly previous: readonly (string | undefined)[];
  readonly evicted: boolean;
  readonly nextCursor: string | undefined;
  readonly total: number | undefined;
  readonly viewHash: string | undefined;
  readonly selected: number;
}
export interface McpBrowserState {
  readonly layer: "servers" | "server" | "tools" | "tool";
  readonly servers: McpPage<McpServerSummary>;
  readonly tools: McpPage<McpToolSummary>;
  readonly server: McpServerSummary | undefined;
  readonly tool: McpToolSummary | undefined;
  readonly detail: McpDetail | undefined;
  readonly loading: boolean;
  readonly stale: boolean;
  readonly notice: string | undefined;
  /** Only a complete fixed reload diagnostic is eligible for multi-line priority rendering. */
  readonly reloadConfigNotice: string | undefined;
  readonly operating: boolean;
  readonly unknown: boolean;
  readonly menu: McpMenu | undefined;
  readonly receipt: McpOperationResponse | McpReloadResponse | undefined;
}
function emptyPage<T>(): McpPage<T> {
  return {
    data: [],
    cursor: undefined,
    previous: [],
    evicted: false,
    nextCursor: undefined,
    total: undefined,
    viewHash: undefined,
    selected: 0,
  };
}
export function mcpFailure(error: unknown, transport: DaemonMcp): string {
  if (transport.availability === "unsupported")
    return "完整MCP管理需要协议0.8，请升级daemon/client";
  if (transport.availability === "disconnected") return "daemon未就绪，请连接后重新读取";
  if (error instanceof McpClientError) {
    if (error.kind === "not_sent") return "当前连接或现场已变化，请重新读取；请求尚未发送";
    if (error.kind === "unknown") return "操作结果未确认；先按r或Home只读核实，不自动重发";
    return "MCP视图或响应已变化；按Home重新取得完整当前视图";
  }
  if (error instanceof McpRpcError) {
    if (McpRpcError.isReloadConfigNotice(error.reloadConfigNotice)) return error.reloadConfigNotice;
    return "daemon返回MCP管理错误；按r核实当前状态、配置和原连接，不自动重发";
  }
  return "MCP安全视图读取失败；按r或Home重新核实";
}
type Bookmark = { fragment: number; scroll: number };
type Target = {
  cursor: string | undefined;
  previous: readonly (string | undefined)[];
  evicted: boolean;
};

export class McpBrowser {
  state: McpBrowserState = {
    layer: "servers",
    servers: emptyPage(),
    tools: emptyPage(),
    server: undefined,
    tool: undefined,
    detail: undefined,
    loading: false,
    stale: true,
    notice: undefined,
    reloadConfigNotice: undefined,
    operating: false,
    unknown: false,
    menu: undefined,
    receipt: undefined,
  };
  #revision = 0;
  #visible = false;
  #reading: object | undefined;
  #operation:
    | {
        transport: DaemonMcp;
        action: McpAction;
        serverId: string | undefined;
        promise: Promise<unknown> | undefined;
      }
    | undefined;
  #serverBookmark: Bookmark | undefined;
  #toolBookmark: Bookmark | undefined;
  #toolsIdentity: McpViewIdentity | undefined;
  constructor(
    private transport: DaemonMcp,
    private readonly changed: () => void,
  ) {}
  #publish(next: McpBrowserState): void {
    this.state = {
      ...next,
      reloadConfigNotice: McpRpcError.isReloadConfigNotice(next.notice) ? next.notice : undefined,
    };
    if (this.#visible) this.changed();
  }
  get selectedServer(): McpServerSummary | undefined {
    return this.state.layer === "servers"
      ? this.state.servers.data[this.state.servers.selected]
      : this.state.server;
  }
  get selectedTool(): McpToolSummary | undefined {
    return this.state.layer === "tool"
      ? this.state.tool
      : this.state.tools.data[this.state.tools.selected];
  }
  isCurrent(): boolean {
    return this.transport.isCurrent();
  }
  get owner(): object {
    return this.transport.owner;
  }
  show(): void {
    this.#visible = true;
    this.changed();
  }
  bind(transport: DaemonMcp): void {
    if (transport.owner === this.transport.owner) return;
    this.transport = transport;
    this.cancel(true);
  }
  cancel(disconnected = false): void {
    ++this.#revision;
    if (!disconnected) this.#visible = false;
    this.#publish({
      ...this.state,
      loading: false,
      stale: true,
      menu: undefined,
      notice: disconnected ? "连接或现场已变化；原页仅供查看，按Home重读" : this.state.notice,
    });
  }
  notice(notice: string): void {
    this.#publish({ ...this.state, notice });
  }
  #current(revision: number, transport: DaemonMcp): boolean {
    return revision === this.#revision && transport === this.transport && transport.isCurrent();
  }
  async #read<T>(
    run: (transport: DaemonMcp) => Promise<T>,
    accept: (value: T) => void,
  ): Promise<boolean> {
    if (this.#reading) {
      this.notice("原读取仍在等待回执，请稍后按r重查");
      return false;
    }
    const reading = {},
      transport = this.transport,
      revision = ++this.#revision,
      operationAtStart = this.#operation;
    this.#reading = reading;
    this.#publish({ ...this.state, loading: true, notice: "读取当前MCP安全视图…" });
    try {
      if (!transport.isCurrent() || transport.availability !== "ready")
        throw new McpClientError("not_sent");
      const value = await run(transport);
      if (!this.#current(revision, transport)) return false;
      accept(value);
      this.#publish({
        ...this.state,
        loading: false,
        stale: operationAtStart !== undefined,
        unknown: operationAtStart !== undefined,
        notice:
          operationAtStart === undefined
            ? undefined
            : "此读取开始于原操作未结算时；等待原回执后按r重新核实",
      });
      return true;
    } catch (error) {
      if (revision === this.#revision && transport === this.transport)
        this.#publish({
          ...this.state,
          loading: false,
          stale: true,
          notice: mcpFailure(error, transport),
        });
      return false;
    } finally {
      if (this.#reading === reading) this.#reading = undefined;
      if (revision === this.#revision && transport === this.transport && this.state.loading)
        this.#publish({
          ...this.state,
          loading: false,
          stale: true,
          notice: "当前连接或现场未确认，按r或Home重读",
        });
    }
  }
  move(delta: number): void {
    const key = this.state.layer === "servers" ? "servers" : "tools",
      page = this.state[key];
    this.#publish({
      ...this.state,
      [key]: {
        ...page,
        selected: Math.max(0, Math.min(page.data.length - 1, page.selected + delta)),
      },
    });
  }
  #target(page: McpPage<unknown>, delta: number): Target | undefined {
    if (delta > 0) {
      if (!page.nextCursor) return undefined;
      const previous = [...page.previous, page.cursor];
      const evicted = page.evicted || previous.length > 32;
      if (previous.length > 32) previous.shift();
      return { cursor: page.nextCursor, previous, evicted };
    }
    if (!page.previous.length) {
      if (page.evicted) this.notice("较早游标已淘汰；按Home回到开头");
      return undefined;
    }
    return {
      cursor: page.previous[page.previous.length - 1],
      previous: page.previous.slice(0, -1),
      evicted: page.evicted,
    };
  }
  async #servers(target: Target, compare: boolean): Promise<boolean> {
    const old = this.state.servers;
    return this.#read(
      (transport) =>
        transport.list({ limit: 20, ...(target.cursor ? { cursor: target.cursor } : {}) }),
      (value) => {
        if (
          compare &&
          old.viewHash &&
          (old.viewHash !== value.viewHash || old.total !== value.total)
        )
          throw new McpClientError("invalid_response");
        this.state = {
          ...this.state,
          layer: "servers",
          servers: {
            ...target,
            data: value.data,
            nextCursor: value.nextCursor,
            total: value.total,
            viewHash: value.viewHash,
            selected: 0,
          },
        };
      },
    );
  }
  async #tools(target: Target, compare: boolean): Promise<boolean> {
    const server = this.state.server,
      old = this.state.tools,
      oldIdentity = this.#toolsIdentity;
    if (!server) return false;
    return this.#read(
      (transport) =>
        transport.tools({
          serverId: server.serverId,
          limit: 20,
          ...(target.cursor ? { cursor: target.cursor } : {}),
        }),
      (value) => {
        if (
          compare &&
          old.viewHash &&
          (old.viewHash !== value.viewHash ||
            old.total !== value.total ||
            JSON.stringify(oldIdentity) !== JSON.stringify(value.identity))
        )
          throw new McpClientError("invalid_response");
        this.#toolsIdentity = value.identity;
        this.state = {
          ...this.state,
          layer: "tools",
          tools: {
            ...target,
            data: value.data,
            nextCursor: value.nextCursor,
            total: value.total,
            viewHash: value.viewHash,
            selected: 0,
          },
        };
      },
    );
  }
  async home(): Promise<boolean> {
    if (this.state.layer === "server" || this.state.layer === "tool") {
      this.state.detail?.home();
      this.changed();
      return true;
    }
    const target = { cursor: undefined, previous: [], evicted: false };
    return this.state.layer === "tools" ? this.#tools(target, false) : this.#servers(target, false);
  }
  async page(delta: number): Promise<boolean> {
    if (this.state.layer === "server" || this.state.layer === "tool") {
      this.state.detail?.page(delta);
      this.changed();
      return true;
    }
    const page = this.state.layer === "servers" ? this.state.servers : this.state.tools;
    const target = this.#target(page, delta);
    if (!target) return false;
    return this.state.layer === "servers" ? this.#servers(target, true) : this.#tools(target, true);
  }
  scroll(delta: number, total: number, capacity: number): void {
    this.state.detail?.scrollBy(delta, total, capacity);
    this.changed();
  }
  #remember(): void {
    const detail = this.state.detail;
    if (!detail) return;
    const bookmark = { fragment: detail.fragment, scroll: detail.scroll };
    if (this.state.layer === "server") this.#serverBookmark = bookmark;
    else if (this.state.layer === "tool") this.#toolBookmark = bookmark;
  }
  async openServer(serverId = this.selectedServer?.serverId): Promise<boolean> {
    if (!serverId) return false;
    this.#remember();
    return this.#read(
      async (transport) => {
        const row = (await transport.listAll()).find((item) => item.serverId === serverId);
        if (!row) throw new McpClientError("invalid_response");
        const detail = new McpDetail(
          await transport.show(serverId),
          this.state.server?.serverId === serverId ? this.#serverBookmark : undefined,
        );
        return { row, detail };
      },
      ({ row, detail }) => {
        const same = this.state.server?.serverId === row.serverId;
        if (!same) {
          this.#serverBookmark = undefined;
          this.#toolBookmark = undefined;
        }
        this.state = {
          ...this.state,
          layer: "server",
          server: row,
          tool: undefined,
          detail,
          tools: same ? this.state.tools : emptyPage(),
        };
      },
    );
  }
  async openTools(serverId = this.selectedServer?.serverId): Promise<boolean> {
    if (!serverId) return false;
    this.#remember();
    if (this.state.server?.serverId === serverId && this.state.tools.viewHash) {
      this.#publish({
        ...this.state,
        layer: "tools",
        detail: undefined,
        stale: true,
        notice: "保留原工具页与选择；按r核实当前视图",
      });
      return true;
    }
    const found = await this.#read(
      async (transport) => {
        const row = (await transport.listAll()).find((item) => item.serverId === serverId);
        if (!row) throw new McpClientError("invalid_response");
        return row;
      },
      (row) => {
        if (this.state.server?.serverId !== row.serverId) {
          this.#serverBookmark = undefined;
          this.#toolBookmark = undefined;
        }
        this.state = {
          ...this.state,
          server: row,
          tool: undefined,
          detail: undefined,
          layer: "tools",
          tools: emptyPage(),
        };
      },
    );
    return found && this.#tools({ cursor: undefined, previous: [], evicted: false }, false);
  }
  async openTool(toolId = this.selectedTool?.toolId): Promise<boolean> {
    const server = this.state.server;
    if (!server || !toolId) return false;
    this.#remember();
    return this.#read(
      async (transport) => {
        const row = (await transport.allTools(server.serverId)).find(
          (item) => item.toolId === toolId,
        );
        if (!row) throw new McpClientError("invalid_response");
        return {
          row,
          detail: new McpDetail(
            await transport.tool(server.serverId, toolId),
            this.state.tool?.toolId === toolId ? this.#toolBookmark : undefined,
          ),
        };
      },
      ({ row, detail }) => {
        this.state = { ...this.state, layer: "tool", tool: row, detail };
      },
    );
  }
  async back(): Promise<void> {
    this.#remember();
    if (this.state.layer === "tool")
      this.#publish({ ...this.state, layer: "tools", detail: undefined });
    else if (this.state.layer === "tools") await this.openServer(this.state.server?.serverId);
    else if (this.state.layer === "server")
      this.#publish({
        ...this.state,
        layer: "servers",
        detail: undefined,
        stale: true,
        notice: "保留原服务器页与选择；按r核实当前视图",
      });
  }
  async retry(): Promise<boolean> {
    if (this.state.layer === "server") return this.openServer(this.state.server?.serverId);
    if (this.state.layer === "tool") return this.openTool(this.state.tool?.toolId);
    const page = this.state.layer === "servers" ? this.state.servers : this.state.tools;
    const target = { cursor: page.cursor, previous: page.previous, evicted: page.evicted };
    return this.state.layer === "tools" ? this.#tools(target, false) : this.#servers(target, false);
  }
  async list(): Promise<boolean> {
    this.#remember();
    this.#publish({ ...this.state, layer: "servers", detail: undefined, menu: undefined });
    return this.#servers({ cursor: undefined, previous: [], evicted: false }, false);
  }
  openMenu(action: McpAction = "enable"): void {
    if (
      this.state.loading ||
      this.state.operating ||
      this.state.unknown ||
      this.state.stale ||
      !this.isCurrent()
    ) {
      this.notice("当前视图或原操作未确认；先按r只读核实，等待原回执");
      return;
    }
    const serverId = this.selectedServer?.serverId;
    this.#publish({
      ...this.state,
      menu: {
        token: {},
        owner: this.owner,
        serverId,
        selected: serverId ? MCP_ACTIONS.indexOf(action) : MCP_ACTIONS.indexOf("reload"),
      },
    });
  }
  moveMenu(delta: number): void {
    const menu = this.state.menu;
    if (menu)
      this.#publish({
        ...this.state,
        menu: {
          ...menu,
          selected: Math.max(0, Math.min(MCP_ACTIONS.length - 1, menu.selected + delta)),
        },
      });
  }
  closeMenu(): void {
    this.#publish({ ...this.state, menu: undefined });
  }
  async confirmAction(proof: McpVisibleSelection): Promise<void> {
    const menu = this.state.menu,
      action = menu && MCP_ACTIONS[menu.selected];
    if (
      !menu ||
      !action ||
      this.#operation ||
      this.state.loading ||
      this.state.stale ||
      this.state.unknown ||
      !this.isCurrent() ||
      menu.owner !== this.owner ||
      proof.owner !== this.owner ||
      proof.kind !== "action" ||
      proof.menuToken !== menu.token ||
      proof.action !== action ||
      proof.serverId !== menu.serverId ||
      (action !== "reload" && menu.serverId === undefined)
    )
      return;
    const transport = this.transport,
      revision = this.#revision;
    const operation = {
      transport,
      action,
      serverId: menu.serverId,
      promise: undefined as Promise<unknown> | undefined,
    };
    this.#operation = operation;
    this.#publish({
      ...this.state,
      operating: true,
      receipt: undefined,
      notice: MCP_ACTION_LABELS[action] + "：等待原daemon回执…",
    });
    try {
      if (!transport.isCurrent()) throw new McpClientError("not_sent");
      const promise =
        action === "reload"
          ? transport.reload()
          : menu.serverId === undefined
            ? Promise.reject(new McpClientError("not_sent"))
            : transport[action](menu.serverId);
      operation.promise = promise;
      const result = await promise;
      if (this.#operation !== operation || !this.#current(revision, transport)) return;
      const server = "server" in result ? result.server : undefined;
      this.#publish({
        ...this.state,
        stale: true,
        menu: undefined,
        receipt: result,
        ...(server ? { server } : {}),
        notice: result.ok
          ? MCP_ACTION_LABELS[action] + "回执已确认；按r核实完整当前视图"
          : MCP_ACTION_LABELS[action] + "未完成；保留真实状态，按r核实关闭/认证和配置",
      });
    } catch (error) {
      if (this.#operation === operation && transport === this.transport) {
        const unknown = !(error instanceof McpClientError && error.kind === "not_sent");
        this.#publish({
          ...this.state,
          stale: true,
          unknown,
          menu: undefined,
          notice: mcpFailure(error, transport),
        });
      }
    } finally {
      if (this.#operation === operation) {
        this.#operation = undefined;
        this.#publish({
          ...this.state,
          operating: false,
          ...(!this.#current(revision, transport)
            ? {
                stale: true,
                unknown: true,
                notice: "原操作已结算但显示现场已变化；按r只读核实，不自动重发",
              }
            : {}),
        });
      }
    }
  }
}
