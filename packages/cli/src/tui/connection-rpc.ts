import type { Socket } from "node:net";
import { JsonLineDecoder } from "@codant/api/framing";
import { responseSchema } from "@codant/api/protocol";
import { SessionOutputReader } from "@codant/api/session-output-client";
import { sessionOutputEnableResponseSchema } from "@codant/api/session-output-protocol";
import { encodeTuiFrame, tuiRequestId, TuiNotSentError, TuiRpcError } from "./connection-frame.js";
import type { JsonRpcResponse } from "./connection-types.js";

function parseDaemonMessage(message: unknown): JsonRpcResponse {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new Error("invalid message");
  }
  const error = (message as { error?: unknown }).error;
  if (
    error !== undefined &&
    (error === null ||
      typeof error !== "object" ||
      !("code" in error) ||
      typeof error.code !== "number" ||
      !("message" in error) ||
      typeof error.message !== "string")
  ) {
    throw new Error("invalid RPC error");
  }
  return message as JsonRpcResponse;
}

interface TuiRpcOwner {
  connectedSocket(): Socket | undefined;
  dropSocket(socket: Socket, error: Error): void;
  handleNotification(message: JsonRpcResponse): boolean;
}

/** Owns the messages and pending requests on the current TUI socket. */
export class TuiRpcChannel {
  #outputReader: SessionOutputReader | undefined;
  #outputEnableId: string | undefined;
  #nextId = 0;
  #pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(private readonly owner: TuiRpcOwner) {}

  attach(socket: Socket): void {
    const decoder = new JsonLineDecoder();
    const invalid = (reason: string): void => this.owner.dropSocket(socket, new Error(reason));
    const output = new SessionOutputReader({
      write: (frame) => {
        socket.write(frame, (error) => {
          if (error) invalid("connection write failed; request outcome unknown");
        });
      },
      deliver: (value) => {
        if (this.owner.connectedSocket() !== socket) return;
        this.#handleMessage(parseDaemonMessage(value));
      },
      invalid,
    });
    this.#outputReader = output;
    socket.on("data", (chunk: Buffer) => {
      if (this.owner.connectedSocket() !== socket) return;
      let messages: { message: JsonRpcResponse; wireBytes: number }[];
      try {
        messages = decoder
          .push(chunk)
          .filter((frame) => frame.trim().length > 0)
          .map((frame) => ({
            message: parseDaemonMessage(JSON.parse(frame)),
            wireBytes: Buffer.byteLength(frame) + 1,
          }));
      } catch {
        invalid("invalid daemon frame; request outcome unknown");
        return;
      }
      for (const { message, wireBytes } of messages) {
        if (this.owner.connectedSocket() !== socket) return;
        output.receive(message, wireBytes);
      }
    });
    socket.once("close", () => {
      this.owner.dropSocket(socket, new Error("connection closed; request outcome unknown"));
    });
    socket.on("error", () => {
      this.owner.dropSocket(socket, new Error("connection failed; request outcome unknown"));
    });
  }

  disposeOutput(): void {
    this.#outputReader?.dispose();
    this.#outputReader = undefined;
    this.#outputEnableId = undefined;
  }

  rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }

  #handleMessage(message: JsonRpcResponse): void {
    if (this.#outputEnableId !== undefined && message.id === this.#outputEnableId) {
      this.#outputEnableId = undefined;
      const ack = responseSchema.safeParse(message);
      if (
        ack.success &&
        "result" in ack.data &&
        sessionOutputEnableResponseSchema.safeParse(ack.data.result).success
      )
        this.#outputReader?.enable();
    }
    if (this.owner.handleNotification(message)) return;
    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (pending !== undefined) {
        this.#pending.delete(message.id);
        if (message.error !== undefined) {
          pending.reject(
            new TuiRpcError(message.error.code, message.error.message, message.error.data),
          );
        } else {
          pending.resolve(message.result);
        }
      }
    }
  }

  async call<T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null = 30_000,
    readResult?: (value: unknown) => T,
  ): Promise<T> {
    const socket = this.owner.connectedSocket();
    if (!socket) {
      throw new TuiNotSentError("daemon not connected");
    }
    const id = tuiRequestId(this.#nextId++);
    if (method === "session/outputEnable") this.#outputEnableId = id;
    const frame = encodeTuiFrame(id, method, params);
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.#pending.delete(id);
              reject(new Error(`request ${method} timeout (${Math.round(timeoutMs / 1000)}s)`));
            }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          try {
            resolve(readResult ? readResult(v) : (v as T));
          } catch (error) {
            reject(error instanceof Error ? error : new Error("invalid daemon response"));
          }
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        socket.write(frame, (error) => {
          if (error)
            this.owner.dropSocket(
              socket,
              new Error("connection write failed; request outcome unknown"),
            );
        });
      } catch {
        this.owner.dropSocket(
          socket,
          new Error("connection write failed; request outcome unknown"),
        );
      }
    });
  }
}
