/** One persistent identity connection to the original daemon; never carries client business. */
import { randomUUID } from "node:crypto";
import { Socket } from "node:net";

import { JsonLineDecoder } from "./framing.js";
import {
  NETWORK_PROTOCOL_VERSION,
  initializeParamsSchema,
  initializeV11ResponseSchema,
  pingParamsSchema,
  pingResponseSchema,
  requestSchema,
  responseSchema,
} from "./protocol.js";

export class IdeControl {
  readonly #socket = new Socket({ allowHalfOpen: true });
  readonly #decoder = new JsonLineDecoder();
  readonly #initializeId = randomUUID();
  readonly #pingId = randomUUID();
  readonly #ready: Promise<string>;
  readonly #resolveReady: (instanceId: string) => void;
  readonly #rejectReady: (error: Error) => void;
  #deadline: ReturnType<typeof setTimeout> | undefined;
  #started = false;
  #stopped = false;
  #closed = false;
  #readySettled = false;
  #pendingWrites = 0;
  #stage: "initialize" | "ping" | "ready" = "initialize";
  #instanceId: string | undefined;
  #failure: Error | undefined;

  constructor(
    readonly endpoint: string,
    private readonly onFailure: (error: Error) => void,
    private readonly onStateChange: () => void,
  ) {
    let resolveReady!: (instanceId: string) => void;
    let rejectReady!: (error: Error) => void;
    this.#ready = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    this.#resolveReady = resolveReady;
    this.#rejectReady = rejectReady;
    // The owner may stop before it starts awaiting readiness; retain the original rejected promise.
    void this.#ready.catch(() => undefined);
    this.#socket.once("connect", () => {
      if (!this.#stopped)
        this.#send(
          this.#initializeId,
          "daemon/initialize",
          initializeParamsSchema.parse({ protocolVersion: NETWORK_PROTOCOL_VERSION }),
        );
    });
    this.#socket.on("data", (chunk: Buffer) => {
      if (this.#stopped) return;
      try {
        for (const line of this.#decoder.push(chunk)) {
          if (this.#stopped) break;
          this.#receive(line);
        }
      } catch (error) {
        this.#fail(new Error("IDE daemon control received an invalid frame", { cause: error }));
      }
    });
    this.#socket.on("error", (error) => this.#fail(error));
    this.#socket.once("end", () => {
      if (!this.#stopped) this.#fail(new Error("IDE daemon control reached EOF"));
    });
    this.#socket.once("close", () => {
      this.#closed = true;
      if (!this.#stopped) this.#fail(new Error("IDE daemon control closed unexpectedly"));
      this.onStateChange();
    });
  }

  get physicallyClosed(): boolean {
    return this.#closed && this.#pendingWrites === 0;
  }

  start(): Promise<string> {
    if (this.#started || this.#stopped) throw new Error("IDE daemon control cannot start again");
    this.#started = true;
    this.#deadline = setTimeout(
      () => this.#fail(new Error("IDE daemon control handshake exceeded 5 seconds")),
      5000,
    );
    try {
      this.#socket.connect({ path: this.endpoint });
    } catch (error) {
      this.#fail(
        error instanceof Error
          ? error
          : new Error("IDE daemon control connection failed", { cause: error }),
      );
    }
    return this.#ready;
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    clearTimeout(this.#deadline);
    if (!this.#readySettled) {
      this.#readySettled = true;
      this.#rejectReady(this.#failure ?? new Error("IDE daemon control stopped before readiness"));
    }
    try {
      this.#socket.destroy();
    } catch (error) {
      this.#fail(
        error instanceof Error
          ? error
          : new Error("IDE daemon control stop failed", { cause: error }),
      );
    }
    this.onStateChange();
  }

  #send(id: string, method: string, params: unknown): void {
    if (this.#stopped) return;
    this.#pendingWrites++;
    let settled = false;
    const finish = (error?: Error | null): void => {
      if (settled) return;
      settled = true;
      this.#pendingWrites--;
      if (error != null) this.#fail(error);
      else this.#checkReady();
      this.onStateChange();
    };
    try {
      this.#socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", finish);
    } catch (error) {
      finish(
        error instanceof Error
          ? error
          : new Error("IDE daemon control write failed", { cause: error }),
      );
    }
  }

  #receive(line: string): void {
    const value: unknown = JSON.parse(line);
    const notification = requestSchema.safeParse(value);
    if (notification.success && notification.data.id === undefined) return;
    const response = responseSchema.safeParse(value);
    if (!response.success || "error" in response.data || this.#stage === "ready") {
      throw new Error("IDE daemon control received an unexpected RPC response");
    }
    if (this.#stage === "initialize") {
      if (response.data.id !== this.#initializeId)
        throw new Error("IDE daemon control initialization id does not match");
      const initialized = initializeV11ResponseSchema.safeParse(response.data.result);
      if (!initialized.success || !initialized.data.capabilities.includes("daemon/ping"))
        throw new Error("IDE daemon control initialization is incompatible");
      this.#instanceId = initialized.data.instanceId;
      this.#stage = "ping";
      this.#send(this.#pingId, "daemon/ping", pingParamsSchema.parse({}));
      return;
    }
    if (response.data.id !== this.#pingId)
      throw new Error("IDE daemon control ping id does not match");
    const pong = pingResponseSchema.safeParse(response.data.result);
    if (!pong.success || pong.data.instanceId !== this.#instanceId)
      throw new Error("IDE daemon control instance changed during handshake");
    this.#stage = "ready";
    this.#checkReady();
  }

  #checkReady(): void {
    if (
      this.#stopped ||
      this.#readySettled ||
      this.#stage !== "ready" ||
      this.#pendingWrites !== 0 ||
      this.#instanceId === undefined
    )
      return;
    this.#readySettled = true;
    clearTimeout(this.#deadline);
    this.#resolveReady(this.#instanceId);
  }

  #fail(error: Error): void {
    if (this.#failure !== undefined) return;
    this.#failure = error;
    this.onFailure(error);
    this.stop();
  }
}
