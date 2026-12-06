import { MCP_META, modernComplete, protocolRecord, immutableProtocolRecord } from "./protocol.js";
import type { McpProtocolEra } from "./protocol.js";

/** Shared actual tool completion contract for the client and physical request feedback. */
export function parseToolCompletion(value: unknown, era: McpProtocolEra): McpToolResult {
  if (era === "modern" && (!protocolRecord(value) || value.resultType !== "complete"))
    throw new Error(
      protocolRecord(value) && value.resultType === "input_required"
        ? "MCP tool requires interactive input unsupported by this host; do not replay"
        : "MCP tool resultType is invalid",
    );
  return parseToolResult(value);
}

export type McpSubscriptionCloseReason = "local" | "graceful" | "remote";
export interface McpToolSubscription {
  readonly honoredFilter: Readonly<{ toolsListChanged?: boolean }>;
  readonly closed: Promise<McpSubscriptionCloseReason>;
  readonly failure?: unknown;
  close(): Promise<void>;
}
/** Logical subscription lifetime; the transport retains its physical IO owner. */
export class McpSubscriptionState {
  readonly acknowledged: Promise<McpToolSubscription>;
  readonly closed: Promise<McpSubscriptionCloseReason>;
  #resolveAck!: (subscription: McpToolSubscription) => void;
  #rejectAck!: (error: unknown) => void;
  #resolveClosed!: (reason: McpSubscriptionCloseReason) => void;
  #ack = false;
  #ended = false;
  #closing: Promise<void> | undefined;
  #filter: Readonly<{ toolsListChanged?: boolean }> = Object.freeze({});
  #failure: unknown;
  constructor(
    readonly id: number,
    readonly cancel: () => Promise<void>,
  ) {
    this.acknowledged = new Promise((resolve, reject) => {
      this.#resolveAck = resolve;
      this.#rejectAck = reject;
    });
    this.closed = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });
  }
  get acknowledgedFilter(): Readonly<{ toolsListChanged?: boolean }> {
    return this.#filter;
  }
  get ended(): boolean {
    return this.#ended;
  }
  #belongs(params: unknown): params is Record<string, unknown> {
    return (
      protocolRecord(params) &&
      protocolRecord(params._meta) &&
      params._meta[MCP_META.subscriptionId] === this.id
    );
  }
  notification(method: string, params: unknown): "ack" | "changed" | "ignored" {
    if (this.#ended || !this.#belongs(params)) return "ignored";
    if (method === "notifications/subscriptions/acknowledged") {
      if (this.#ack || !protocolRecord(params.notifications))
        throw new Error("MCP subscription acknowledgment is invalid");
      const filter = params.notifications;
      if (
        Object.keys(filter).some((key) => key !== "toolsListChanged") ||
        (filter.toolsListChanged !== undefined && typeof filter.toolsListChanged !== "boolean")
      )
        throw new Error("MCP subscription acknowledgment exceeds requested filter");
      this.#filter = Object.freeze(
        filter.toolsListChanged === true ? { toolsListChanged: true } : {},
      );
      this.#ack = true;
      const owner = this;
      this.#resolveAck(
        Object.freeze({
          get honoredFilter() {
            return owner.#filter;
          },
          closed: this.closed,
          get failure() {
            return owner.#failure;
          },
          close: () => owner.close(),
        }),
      );
      return "ack";
    }
    if (!this.#ack) throw new Error("MCP subscription notification arrived before acknowledgment");
    if (method === "notifications/tools/list_changed") {
      if (this.#filter.toolsListChanged !== true)
        throw new Error("MCP subscription sent an unrequested notification");
      return "changed";
    }
    throw new Error("MCP subscription sent an unrequested notification type");
  }
  assertCompletion(value: unknown): void {
    const result = modernComplete(value);
    if (!this.#ack || !this.#belongs(result))
      throw new Error("MCP subscription completion does not match acknowledged ID");
  }
  complete(value: unknown): void {
    this.assertCompletion(value);
    this.#end("graceful");
  }
  fail(error: unknown): void {
    if (this.#ended) return;
    this.#failure = error;
    if (!this.#ack) this.#rejectAck(error);
    this.#end("remote");
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    if (this.#ended) return Promise.resolve();
    if (!this.#ack) {
      this.#failure = new Error("MCP subscription closed before acknowledgment");
      this.#rejectAck(this.#failure);
    }
    this.#end("local");
    this.#closing = Promise.resolve()
      .then(this.cancel)
      .catch((error: unknown) => {
        this.#failure = error;
        throw error;
      });
    return this.#closing;
  }
  #end(reason: McpSubscriptionCloseReason): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#resolveClosed(reason);
  }
}
/** Preserve a bounded complete result, including structures not advertised by this host. */
export interface McpToolResult {
  readonly requestId?: number;
  readonly content: unknown[];
  readonly isError: boolean;
  readonly structuredContent?: unknown;
  readonly rawResult: Readonly<Record<string, unknown>>;
}
export function parseToolResult(value: unknown): McpToolResult {
  if (
    !protocolRecord(value) ||
    !Array.isArray(value.content) ||
    (value.isError !== undefined && typeof value.isError !== "boolean")
  )
    throw new Error("MCP tool result is invalid");
  const raw = immutableProtocolRecord(value);
  for (const block of value.content) {
    if (!protocolRecord(block) || typeof block.type !== "string")
      throw new Error("MCP tool content block is invalid");
    if (block.type === "text" && typeof block.text !== "string")
      throw new Error("MCP text content is invalid");
    if (
      (block.type === "image" || block.type === "audio") &&
      (typeof block.data !== "string" || typeof block.mimeType !== "string")
    )
      throw new Error("MCP media content is invalid");
    if (
      block.type === "resource_link" &&
      (typeof block.uri !== "string" || typeof block.name !== "string")
    )
      throw new Error("MCP resource link is invalid");
    if (
      block.type === "resource" &&
      (!protocolRecord(block.resource) ||
        typeof block.resource.uri !== "string" ||
        (typeof block.resource.text !== "string" && typeof block.resource.blob !== "string"))
    )
      throw new Error("MCP embedded resource is invalid");
  }
  return Object.freeze({
    content: raw.content as unknown as unknown[],
    isError: value.isError === true,
    ...(Object.hasOwn(raw, "structuredContent")
      ? { structuredContent: raw.structuredContent }
      : {}),
    rawResult: raw,
  });
}
