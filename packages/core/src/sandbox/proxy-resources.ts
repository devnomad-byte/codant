/** Original HTTP server/socket ownership and quotas; destroy is never close confirmation. */
import type { ClientRequest, Server } from "node:http";
import type { Socket } from "node:net";

type Handle = Socket | ClientRequest;
interface ClientEntry {
  readonly closed: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  activity?: object;
}
interface UpstreamEntry {
  readonly handles: Map<Handle, Promise<void>>;
  readonly seen: WeakSet<Handle>;
  opening: boolean;
}
export class ProxyCloseFailure extends Error {
  constructor(cause?: unknown) {
    super("代理原资源关闭尚未确认；请重新确认同一出口", { cause });
    this.name = "ProxyCloseFailure";
  }
}
export class ProxyResources {
  readonly #server: Server;
  readonly #serverClosed: Promise<void>;
  readonly #clients = new Map<Socket, ClientEntry>();
  readonly #upstreams = new Set<UpstreamEntry>();
  #serverConfirmed = false;
  #serverClosePending = false;
  #listenPending = false;
  #closing = false;
  #failure: unknown;
  #draining: Promise<void> | undefined;

  constructor(server: Server) {
    this.#server = server;
    server.maxConnections = 128;
    this.#serverClosed = new Promise<void>((resolve) => {
      server.once("close", () => {
        this.#serverConfirmed = true;
        resolve();
      });
      this.#confirmServer = resolve;
    });
  }
  #confirmServer: () => void = () => undefined;
  get clients(): number {
    return this.#clients.size;
  }
  get upstreams(): number {
    return this.#upstreams.size;
  }
  get failure(): unknown {
    return this.#failure;
  }
  get closing(): boolean {
    return this.#closing;
  }
  get state(): "open" | "closing" | "close_failed" | "closed" {
    if (!this.#closing) return "open";
    if (this.#serverConfirmed && !this.#listenPending && this.clients === 0 && this.upstreams === 0)
      return "closed";
    return this.#failure === undefined ? "closing" : "close_failed";
  }
  listening(original: Promise<number>): void {
    this.#listenPending = true;
    const settled = (): void => {
      this.#listenPending = false;
      if (this.#closing) this.#closeServer();
    };
    void original.then(settled, settled);
  }
  ownClient(socket: Socket): void {
    const entry: ClientEntry = {
      closed: new Promise<void>((resolve) => {
        socket.once("close", () => {
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          this.#clients.delete(socket);
          resolve();
        });
      }),
    };
    this.#clients.set(socket, entry);
    socket.on("error", () => this.destroy(socket));
    if (this.#closing || this.#clients.size > 128) {
      if (this.#clients.size > 128) {
        this.#failure ??= new Error("代理客户端容量不足");
        this.close();
      }
      this.destroy(socket);
    } else this.#headerDeadline(socket, entry);
  }
  #headerDeadline(socket: Socket, entry: ClientEntry): void {
    entry.timer = setTimeout(() => this.destroy(socket), 5000);
    entry.timer.unref();
  }
  begin(socket: Socket): (() => void) | undefined {
    const entry = this.#clients.get(socket);
    if (!entry || entry.activity !== undefined || this.#closing || socket.destroyed)
      return undefined;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    delete entry.timer;
    const activity = {};
    entry.activity = activity;
    return () => {
      if (entry.activity !== activity) return;
      delete entry.activity;
      if (!this.#closing && !socket.destroyed && this.#clients.get(socket) === entry)
        this.#headerDeadline(socket, entry);
    };
  }
  openSocket(open: () => Socket): Socket {
    const entry = this.#reserve();
    try {
      const socket = open();
      this.#track(entry, socket);
      entry.opening = false;
      this.#release(entry);
      return socket;
    } catch (error) {
      entry.opening = false;
      for (const handle of entry.handles.keys()) this.destroy(handle);
      this.#release(entry);
      throw error;
    }
  }
  openRequest(open: (ownSocket: (socket: Socket) => Socket) => ClientRequest): ClientRequest {
    const entry = this.#reserve();
    try {
      const request = open((socket) => {
        this.#track(entry, socket);
        return socket;
      });
      this.#track(entry, request);
      request.on("socket", (socket: Socket) => this.#track(entry, socket));
      if (request.socket) this.#track(entry, request.socket);
      entry.opening = false;
      this.#release(entry);
      return request;
    } catch (error) {
      entry.opening = false;
      for (const handle of entry.handles.keys()) this.destroy(handle);
      this.#release(entry);
      throw error;
    }
  }
  #reserve(): UpstreamEntry {
    if (this.#closing || this.upstreams >= 128) throw new Error("代理上游不可用或容量不足");
    const entry: UpstreamEntry = { handles: new Map(), seen: new WeakSet(), opening: true };
    this.#upstreams.add(entry);
    return entry;
  }
  #track(entry: UpstreamEntry, handle: Handle): void {
    if (entry.seen.has(handle)) return;
    entry.seen.add(handle);
    this.#upstreams.add(entry);
    entry.handles.set(
      handle,
      new Promise<void>((resolve) => {
        handle.once("close", () => {
          entry.handles.delete(handle);
          resolve();
          this.#release(entry);
        });
      }),
    );
    handle.on("error", () => this.destroy(handle));
    if (this.#closing) this.destroy(handle);
  }
  #release(entry: UpstreamEntry): void {
    if (entry.opening || entry.handles.size !== 0) return;
    this.#upstreams.delete(entry);
  }
  destroy(handle: Handle): void {
    try {
      handle.destroy();
    } catch (error) {
      this.#failure ??= error;
    }
  }
  close(): void {
    this.#closing = true;
    for (const [socket, entry] of this.#clients) {
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      delete entry.timer;
      this.destroy(socket);
    }
    for (const entry of this.#upstreams)
      for (const handle of entry.handles.keys()) this.destroy(handle);
    this.#closeServer();
  }
  #closeServer(): void {
    if (this.#listenPending || this.#serverConfirmed || this.#serverClosePending) return;
    this.#serverClosePending = true;
    try {
      this.#server.close((error?: Error) => {
        this.#serverClosePending = false;
        if (
          !error ||
          ("code" in error && error.code === "ERR_SERVER_NOT_RUNNING" && !this.#server.listening)
        ) {
          this.#serverConfirmed = true;
          this.#confirmServer();
        } else this.#failure ??= error;
      });
    } catch (error) {
      this.#serverClosePending = false;
      this.#failure ??= error;
    }
  }
  drain(): Promise<void> {
    this.close();
    if (this.#draining) return this.#draining;
    const original = this.#confirm();
    this.#draining = original;
    const settled = (): void => {
      if (this.#draining === original) this.#draining = undefined;
    };
    void original.then(settled, settled);
    return original;
  }
  async #confirm(): Promise<void> {
    if (this.state === "closed") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const failure = new ProxyCloseFailure(this.#failure);
        this.#failure ??= failure;
        reject(failure);
      }, 2000);
      timer.unref();
    });
    try {
      await Promise.race([
        Promise.all([
          this.#serverClosed,
          ...[...this.#clients.values()].map((entry) => entry.closed),
          ...[...this.#upstreams].flatMap((entry) => [...entry.handles.values()]),
        ]),
        deadline,
      ]);
      // Re-read the original close facts after await; a prior state read is not a current snapshot.
      if (
        !this.#serverConfirmed ||
        this.#listenPending ||
        this.clients !== 0 ||
        this.upstreams !== 0
      )
        throw new ProxyCloseFailure(this.#failure);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
