/** Owns the original listener, control, peers and discovery through final closure. */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import { WebSocketServer } from "ws";

import type { IdeBridgeCloseResult, IdeBridgeClosing } from "./ide-bridge.js";
import { IdeControl } from "./ide-control.js";
import { IdeDiscovery } from "./ide-discovery.js";
import { IdeRelay } from "./ide-relay.js";

const MAX_CLIENTS = 32;
const MAX_BRIDGE_BYTES = 32 * 1024 * 1024;

export class IdeBridgeOwner implements IdeBridgeClosing {
  readonly #discovery: IdeDiscovery;
  readonly #server = createServer({ maxHeaderSize: 8192 });
  readonly #wss = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
    autoPong: false,
  });
  readonly #control: IdeControl;
  readonly #sockets = new Set<Socket>();
  readonly #rejected = new WeakSet<Socket>();
  readonly #peers = new Set<IdeRelay>();
  readonly #confirmWaiters = new Set<(result: IdeBridgeCloseResult) => void>();
  readonly closed: Promise<void>;
  readonly closeRequested: Promise<void>;
  readonly #resolveClosed: () => void;
  readonly #rejectClosed: (error: Error) => void;
  readonly #resolveCloseRequested: () => void;
  #rejectListen: ((error: Error) => void) | undefined;
  #starting = true;
  #ready = false;
  #closing = false;
  #settled = false;
  #httpClosed = false;
  #wssClosed = false;
  #releaseStarted = false;
  #releaseSettled = false;
  #pendingHttpWrites = 0;
  #upgrading = 0;
  #bytes = 0;
  #port = 0;
  #failure: Error | undefined;

  constructor(dataDirectory?: string) {
    this.#discovery = new IdeDiscovery(dataDirectory);
    let resolveClosed!: () => void, rejectClosed!: (error: Error) => void;
    this.closed = new Promise<void>((resolve, reject) => {
      resolveClosed = resolve;
      rejectClosed = reject;
    });
    this.#resolveClosed = resolveClosed;
    this.#rejectClosed = rejectClosed;
    let resolveCloseRequested!: () => void;
    this.closeRequested = new Promise<void>((resolve) => {
      resolveCloseRequested = resolve;
    });
    this.#resolveCloseRequested = resolveCloseRequested;
    void this.closed.catch(() => undefined);
    this.#control = new IdeControl(
      this.#discovery.endpoint,
      (error) => this.fail(error),
      () => this.#advance(),
    );
    this.#server.on("connection", (socket: Socket) => {
      this.#sockets.add(socket);
      socket.on("error", () => undefined);
      socket.once("close", () => {
        this.#sockets.delete(socket);
        this.#advance();
      });
      if (this.#closing || this.#sockets.size > MAX_CLIENTS) this.#stop(() => socket.destroy());
      else socket.setTimeout(5000, () => this.#rejectHttp(socket, 408));
    });
    this.#server.on("request", (request) => this.#rejectHttp(request.socket, 404));
    this.#server.on("clientError", (_error, socket: Socket) => this.#rejectHttp(socket, 400));
    this.#server.on("upgrade", (request, socket: Socket, head) =>
      this.#upgrade(request, socket, head),
    );
    this.#server.on("error", (error) => this.fail(error));
    this.#server.once("close", () => {
      this.#httpClosed = true;
      this.#rejectListen?.(new Error("IDE bridge listener closed before readiness"));
      if (!this.#closing) this.fail(new Error("IDE bridge listener closed unexpectedly"));
      this.#advance();
    });
    this.#wss.on("error", (error) => this.fail(error));
    this.#wss.once("close", () => {
      this.#wssClosed = true;
      if (!this.#closing) this.fail(new Error("IDE bridge WebSocket server closed unexpectedly"));
      this.#advance();
    });
  }

  async start(
    port: number,
    signal?: AbortSignal,
  ): Promise<{ port: number; instanceId: string; discoveryPath: string }> {
    const stop = (): void => this.#beginClose();
    signal?.addEventListener("abort", stop, { once: true });
    const detach = (): void => signal?.removeEventListener("abort", stop);
    void this.closed.then(detach, detach);
    try {
      if (signal?.aborted) this.#beginClose();
      this.#assertStarting();
      await this.#discovery.reserve();
      this.#assertStarting();
      const instanceId = await this.#control.start();
      this.#assertStarting();
      this.#port = await this.#listen(port);
      this.#assertStarting();
      await this.#discovery.publish(this.#port, instanceId);
      this.#assertStarting();
      this.#ready = true;
      return { port: this.#port, instanceId, discoveryPath: this.#discovery.path };
    } catch (error) {
      this.fail(error);
      throw this.#failure;
    } finally {
      this.#starting = false;
      this.#advance();
    }
  }

  #assertStarting(): void {
    if (this.#closing) throw this.#failure ?? new Error("IDE bridge startup was interrupted");
  }

  #listen(port: number): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      this.#rejectListen = (error) => {
        if (settled) return;
        settled = true;
        this.#rejectListen = undefined;
        reject(error);
      };
      try {
        this.#server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
          if (settled) return;
          const address = this.#server.address();
          if (this.#closing || address === null || typeof address === "string") {
            this.#rejectListen?.(new Error("IDE bridge listener did not become ready"));
            return;
          }
          settled = true;
          this.#rejectListen = undefined;
          resolve(address.port);
        });
      } catch (error) {
        this.fail(error);
      }
    });
  }

  #authorized(request: IncomingMessage): boolean {
    const auth: string[] = [],
      hosts: string[] = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      const name = request.rawHeaders[i]?.toLowerCase(),
        value = request.rawHeaders[i + 1];
      if (name === "origin") return false;
      if (value === undefined) return false;
      if (name === "authorization") auth.push(value);
      if (name === "host") hosts.push(value);
    }
    if (auth.length !== 1 || hosts.length !== 1 || hosts[0] !== `127.0.0.1:${this.#port}`)
      return false;
    const match = /^Bearer ([0-9a-f]{64})$/u.exec(auth[0] ?? "");
    if (match?.[1] === undefined) return false;
    return timingSafeEqual(Buffer.from(match[1], "hex"), Buffer.from(this.#discovery.token, "hex"));
  }

  #upgrade(request: IncomingMessage, socket: Socket, head: Buffer): void {
    if (
      !this.#ready ||
      this.#closing ||
      this.#peers.size >= MAX_CLIENTS ||
      !this.#authorized(request)
    ) {
      this.#rejectHttp(socket, 403);
      return;
    }
    this.#upgrading++;
    try {
      this.#wss.handleUpgrade(request, socket, head, (ws) => {
        socket.setTimeout(0);
        if (!this.#ready || this.#closing || this.#peers.size >= MAX_CLIENTS) {
          this.#stop(() => ws.terminate());
          return;
        }
        const peer = new IdeRelay(
          ws,
          this.#discovery.endpoint,
          {
            reserve: (bytes) => {
              if (
                !Number.isSafeInteger(bytes) ||
                bytes < 0 ||
                bytes > MAX_BRIDGE_BYTES - this.#bytes
              )
                return false;
              this.#bytes += bytes;
              return true;
            },
            release: (bytes) => {
              if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > this.#bytes) {
                this.fail(new Error("IDE bridge transfer budget ownership was lost"));
                return;
              }
              this.#bytes -= bytes;
            },
          },
          () => this.#advance(),
        );
        this.#peers.add(peer);
        try {
          peer.start();
        } catch {
          this.#stop(() => peer.close());
        }
      });
    } catch {
      // A malformed/duplicate upgrade affects this original socket, never a business retry.
      this.#stop(() => socket.destroy());
    } finally {
      this.#upgrading--;
      this.#advance();
    }
  }

  #rejectHttp(socket: Socket, status: 400 | 403 | 404 | 408): void {
    if (this.#rejected.has(socket) || socket.destroyed) return;
    this.#rejected.add(socket);
    socket.pause();
    this.#pendingHttpWrites++;
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      this.#pendingHttpWrites--;
      this.#stop(() => socket.destroy());
      this.#advance();
    };
    try {
      socket.write(
        `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        finish,
      );
    } catch {
      finish();
    }
  }

  fail(error: unknown): void {
    this.#failure ??=
      error instanceof Error ? error : new Error("IDE bridge failed", { cause: error });
    this.#beginClose();
  }

  #stop(action: () => unknown): void {
    try {
      action();
    } catch (error) {
      this.#failure ??=
        error instanceof Error ? error : new Error("IDE bridge stop failed", { cause: error });
    }
  }

  #beginClose(): void {
    if (this.#closing) return;
    this.#closing = true;
    this.#ready = false;
    this.#resolveCloseRequested();
    this.#discovery.stop();
    // Server.close invalidates pending listen; its DNS continuation may emit neither ready nor error.
    this.#rejectListen?.(
      this.#failure ?? new Error("IDE bridge listener stopped before readiness"),
    );
    this.#stop(() => this.#server.close());
    this.#stop(() => this.#wss.close());
    this.#stop(() => this.#control.stop());
    for (const peer of this.#peers) this.#stop(() => peer.close());
    for (const socket of this.#sockets) this.#stop(() => socket.destroy());
    this.#advance();
  }

  #advance(): void {
    for (const peer of this.#peers) if (peer.physicallyClosed) this.#peers.delete(peer);
    if (
      !this.#closing ||
      this.#starting ||
      this.#settled ||
      this.#upgrading !== 0 ||
      !this.#httpClosed ||
      !this.#wssClosed ||
      !this.#control.physicallyClosed ||
      this.#sockets.size !== 0 ||
      this.#peers.size !== 0 ||
      this.#pendingHttpWrites !== 0 ||
      this.#bytes !== 0
    )
      return;
    if (!this.#releaseStarted) {
      this.#releaseStarted = true;
      void this.#discovery.release().then(
        () => {
          this.#releaseSettled = true;
          this.#advance();
        },
        (error: unknown) => {
          this.#failure ??=
            error instanceof Error
              ? error
              : new Error("IDE discovery release failed", { cause: error });
          this.#releaseSettled = true;
          this.#advance();
        },
      );
      return;
    }
    if (!this.#releaseSettled || !this.#discovery.physicallyClosed) return;
    this.#settled = true;
    const result: IdeBridgeCloseResult =
      this.#failure === undefined ? { state: "closed" } : { state: "closed", error: this.#failure };
    for (const finish of this.#confirmWaiters) finish(result);
    this.#confirmWaiters.clear();
    if (this.#failure === undefined) this.#resolveClosed();
    else this.#rejectClosed(this.#failure);
  }

  close(): Promise<IdeBridgeCloseResult> {
    this.#beginClose();
    return this.confirmClose();
  }

  readonly confirmClose = (): Promise<IdeBridgeCloseResult> =>
    new Promise((resolve) => {
      const result = (): IdeBridgeCloseResult =>
        this.#failure === undefined
          ? { state: "closed" }
          : { state: "closed", error: this.#failure };
      if (this.#settled) {
        resolve(result());
        return;
      }
      const finish = (final: IdeBridgeCloseResult): void => {
        clearTimeout(timer);
        this.#confirmWaiters.delete(finish);
        resolve(final);
      };
      const timer = setTimeout(() => {
        this.#confirmWaiters.delete(finish);
        resolve(
          this.#failure === undefined
            ? { state: "unknown", confirmClose: this.confirmClose }
            : { state: "unknown", error: this.#failure, confirmClose: this.confirmClose },
        );
      }, 2000);
      this.#confirmWaiters.add(finish);
    });
}
