/** The original GET entities stay owned until their own close/lookup settlement facts. */
import type { ClientRequest, IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { LookupAddress } from "node:dns";
import type { Readable } from "node:stream";

export class NetworkGetCloseFailure extends Error {
  constructor(
    cause: unknown,
    readonly confirmClose: () => Promise<void>,
  ) {
    super("工具 GET 原资源关闭未确认", { cause });
    this.name = "NetworkGetCloseFailure";
  }
}

export class NetworkGetEntry {
  readonly #released: () => void;
  readonly #lookups = new Set<Promise<LookupAddress[]>>();
  readonly #bodies = new Map<Readable, boolean>();
  readonly #settlements = new Set<Promise<void>>();
  #confirmationRequested = false;
  #originalCancellation: Promise<void> | undefined;
  readonly #closed: Promise<void>;
  #resolveClosed: () => void = () => undefined;
  #opening = true;
  #confirmed = false;
  #stopping = false;
  #request: ClientRequest | undefined;
  #socket: Socket | undefined;
  #response: IncomingMessage | undefined;
  #requestClosed = true;
  #socketClosed = true;
  #responseClosed = true;
  #failure: unknown;
  #confirming: Promise<void> | undefined;

  constructor(released: () => void) {
    this.#released = released;
    this.#closed = new Promise<void>((resolve) => {
      this.#resolveClosed = resolve;
    });
  }
  get stopping(): boolean {
    return this.#stopping;
  }
  get closed(): Promise<void> {
    return this.#closed;
  }
  get unconfirmed(): boolean {
    return this.#stopping && !this.#confirmed;
  }
  get failure(): unknown {
    return this.#failure;
  }
  note(cause: unknown): void {
    this.#failure ??= cause;
  }
  assertOpen(): void {
    if (this.#stopping || this.#confirmed) throw new Error("原 GET 已停止，不能派发后续 IO");
  }
  ownLookup(original: Promise<LookupAddress[]>): void {
    this.assertOpen();
    this.#lookups.add(original);
    const settled = (): void => {
      this.#lookups.delete(original);
      this.#checkClosed();
    };
    void original.then(settled, settled);
  }
  ownSocket(socket: Socket): Socket {
    if (this.#socket !== undefined) throw new Error("原 GET 不能更换 socket");
    this.#socket = socket;
    this.#socketClosed = false;
    socket.on("error", (cause: Error) => {
      this.note(cause);
      this.stop();
    });
    socket.once("close", () => {
      this.#socketClosed = true;
      this.#checkClosed();
    });
    if (this.#stopping) this.stop();
    return socket;
  }
  ownRequest(request: ClientRequest): void {
    if (this.#request !== undefined) throw new Error("原 GET 不能更换 request");
    this.#request = request;
    this.#requestClosed = false;
    request.on("error", (cause: Error) => {
      this.note(cause);
      this.stop();
    });
    request.once("close", () => {
      this.#requestClosed = true;
      this.#checkClosed();
    });
    if (this.#stopping) this.stop();
  }
  ownResponse(response: IncomingMessage): void {
    if (this.#response !== undefined) throw new Error("原 GET 不能更换 response");
    this.#response = response;
    this.#responseClosed = false;
    response.on("error", (cause: Error) => {
      this.note(cause);
      this.stop();
    });
    response.once("close", () => {
      this.#responseClosed = true;
      this.#checkClosed();
    });
    if (this.#stopping) this.stop();
  }
  ownBody(stream: Readable): void {
    this.#bodies.set(stream, false);
    stream.on("error", (cause: Error) => {
      this.note(cause);
      this.stop();
    });
    stream.once("close", () => {
      this.#bodies.set(stream, true);
      this.#checkClosed();
    });
    if (this.#stopping) this.stop();
  }
  finishOpening(): void {
    this.#opening = false;
    this.#checkClosed();
  }
  #checkClosed(): void {
    if (
      this.#confirmed ||
      !this.#confirmationRequested ||
      this.#opening ||
      this.#lookups.size !== 0 ||
      this.#settlements.size !== 0 ||
      !this.#requestClosed ||
      !this.#socketClosed ||
      !this.#responseClosed ||
      [...this.#bodies.values()].some((closed) => !closed)
    )
      return;
    this.#confirmed = true;
    this.#resolveClosed();
    this.#released();
  }
  stop(): void {
    if (this.#confirmed) return;
    this.#stopping = true;
    for (const original of [this.#response, this.#request, this.#socket, ...this.#bodies.keys()]) {
      try {
        original?.destroy();
      } catch (cause) {
        this.note(cause);
      }
    }
    this.#checkClosed();
  }
  /** Stable capability: retries only these same original entities, never a new request. */
  readonly confirmClose = (originalCancellation?: Promise<void>): Promise<void> => {
    if (originalCancellation !== undefined) {
      if (
        this.#originalCancellation !== undefined &&
        this.#originalCancellation !== originalCancellation
      )
        throw new Error("原 GET 不能替换正文取消 Promise");
      this.#originalCancellation = originalCancellation;
    }
    if (originalCancellation !== undefined && !this.#confirmed) {
      this.#settlements.add(originalCancellation);
      const settled = (): void => {
        this.#settlements.delete(originalCancellation);
        this.#checkClosed();
      };
      void originalCancellation.then(settled, (cause: unknown) => {
        this.note(cause);
        settled();
      });
    }
    this.#confirmationRequested = true;
    this.stop();
    if (this.#confirming !== undefined) return this.#confirming;
    const original = this.#confirm();
    this.#confirming = original;
    const settled = (): void => {
      if (this.#confirming === original) this.#confirming = undefined;
    };
    void original.then(settled, settled);
    return original;
  };
  async #confirm(): Promise<void> {
    if (this.#confirmed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new NetworkGetCloseFailure(
              this.#failure ?? new Error("GET close/lookup 尚未确认"),
              this.confirmClose,
            ),
          ),
        2000,
      );
      timer.unref();
    });
    try {
      await Promise.race([this.#closed, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

export class NetworkGetResources {
  readonly #entries = new Set<NetworkGetEntry>();
  #closing = false;
  #failure: unknown;
  #draining: Promise<void> | undefined;
  get active(): number {
    return this.#entries.size;
  }
  get unconfirmedResources(): boolean {
    for (const entry of this.#entries) if (entry.unconfirmed) return true;
    return false;
  }
  get failure(): unknown {
    return this.#failure;
  }
  begin(): NetworkGetEntry {
    if (this.#closing || this.unconfirmedResources) throw new Error("GET 原出口关闭或资源未确认");
    if (this.#entries.size >= 128) throw new Error("GET 原资源容量已满");
    const entry = new NetworkGetEntry(() => {
      this.#failure ??= entry.failure;
      this.#entries.delete(entry);
    });
    this.#entries.add(entry);
    return entry;
  }
  close(): void {
    this.#closing = true;
    for (const original of this.#entries) original.stop();
  }
  drain(): Promise<void> {
    this.close();
    if (this.#draining !== undefined) return this.#draining;
    const original = Promise.allSettled(
      [...this.#entries].map((entry) => entry.confirmClose()),
    ).then((results) => {
      const failures = results
        .filter((r) => r.status === "rejected")
        .map((r) => r.reason as unknown);
      if (failures.length > 0) {
        const cause = new AggregateError(failures, "原 GET 资源关闭未确认");
        this.#failure ??= cause;
        throw cause;
      }
    });
    this.#draining = original;
    const settled = (): void => {
      if (this.#draining === original) this.#draining = undefined;
    };
    void original.then(settled, settled);
    return original;
  }
}
