/**
 * MCP Connection（DDD23 §13）：legacy 2025-11-25/2025-06-18 与 modern
 * 2026-07-28；完整目录、结果和通知复用原请求 Map、派发守卫与实际 IO owner。
 */
import type {
  JsonRpcMessage,
  McpTransport,
  McpCatalogRejection,
  McpNotificationStream,
} from "./transport.js";

import {
  MCP_PROTOCOL_VERSION,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_META,
  MCP_PENDING_MAX,
  assertBoundedJson,
  immutableProtocolRecord,
  protocolRecord,
  modernParams,
  hasToolsCapability,
  toolsListChangedCapability,
} from "./protocol.js";
import type { McpProtocolMode, McpProtocolState, McpProtocolEra } from "./protocol.js";
import { McpCatalogWalk } from "./catalog.js";
import type { McpToolInfo, McpCatalogMetadata } from "./catalog.js";
import { McpSubscriptionState, parseToolCompletion } from "./notification.js";
import type { McpCapacityContext } from "./contracts.js";
import type { McpToolResult, McpToolSubscription } from "./notification.js";
export { MCP_PROTOCOL_VERSION, MCP_MODERN_PROTOCOL_VERSION } from "./protocol.js";
export type { McpToolInfo } from "./catalog.js";
import { McpRequestError, McpHttpResponseError } from "./request-error.js";
import { McpConnectionBackground } from "./background.js";
import { negotiateMcp, mcpDeadline, mcpRemaining } from "./negotiation.js";
export { McpRequestError, McpHttpResponseError } from "./request-error.js";
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

interface Pending {
  attempted: boolean;
  subscription?: McpSubscriptionState;
  acknowledge: () => void;
  resolve: (value: unknown) => void;
  rejectResponse: (error: unknown) => void;
  reject: (error: unknown) => void;
}

interface RequestHooks {
  allocated?: (id: number) => void;
  subscription?: (id: number, cancel: () => Promise<void>) => McpSubscriptionState;
}

export interface McpCallOptions {
  signal?: AbortSignal;
  beforeSend?: () => void;
  capacityContext?: McpCapacityContext;
}

/** 单台服务器连接（传输由调用方注入）。 */
export class McpConnection {
  readonly #transport: McpTransport;
  #nextId = 1;
  #pending = new Map<number, Pending>();
  #serverInfo: { name?: string; version?: string } = {};
  #negotiatedVersion = MCP_PROTOCOL_VERSION;
  #state: McpProtocolState | undefined;
  #initialization: Promise<void> | undefined;
  #catalogMetadata: McpCatalogMetadata | undefined;
  #lastCompleteRawCatalog: readonly McpToolInfo[] | undefined;
  #catalogRejections: readonly McpCatalogRejection[] = Object.freeze([]);
  #wireEra: McpProtocolEra = "legacy";
  #ready = false;
  #dead = false;
  #disconnectCause: unknown;
  readonly #closedObservers = new Set<(cause?: unknown) => void | Promise<void>>();
  readonly #toolsObservers = new Set<() => void | Promise<void>>();
  #transportCloseRequested = false;
  #transportCloseFailure: unknown;
  #transportCloseFailed = false;
  readonly #background = new McpConnectionBackground((error) => this.#retire(error));

  constructor(
    transport: McpTransport,
    readonly protocolMode: McpProtocolMode = "legacy",
  ) {
    this.#transport = transport;
    transport.onMessage((message) => this.#dispatch(message));
    transport.onClose?.((cause) => this.#disconnect(cause));
  }

  get serverName(): string {
    return this.#serverInfo.name ?? "unknown";
  }
  get capacityControlled(): boolean {
    return this.#transport.confirmsSend === true && this.#transport.capacityControlled === true;
  }
  get sessionTerminationWarning(): string | undefined {
    return this.#transport.sessionTerminationWarning;
  }

  get negotiatedVersion(): string {
    return this.#negotiatedVersion;
  }

  get protocolEra(): McpProtocolEra | undefined {
    return this.#state?.era;
  }
  get serverCapabilities(): Readonly<Record<string, unknown>> {
    return this.#state?.capabilities ?? Object.freeze({});
  }
  get serverInformation(): { readonly name?: string; readonly version?: string } {
    return this.#state?.serverInfo ?? Object.freeze({});
  }
  get serverInstructions(): string | undefined {
    return this.#state?.instructions;
  }
  get hasTools(): boolean {
    return this.#ready && !this.#dead && hasToolsCapability(this.#state);
  }
  get supportsToolsListChanged(): boolean {
    return this.#ready && !this.#dead && toolsListChangedCapability(this.#state);
  }
  get catalogRejections(): readonly McpCatalogRejection[] {
    return this.#catalogRejections;
  }
  get catalogMetadata(): McpCatalogMetadata | undefined {
    return this.#catalogMetadata;
  }
  /** Complete successful page walk before per-tool transport filtering; retained for inspection. */
  get lastCompleteRawCatalog(): readonly McpToolInfo[] | undefined {
    return this.#lastCompleteRawCatalog;
  }
  /** One original connection and one bounded negotiation, never a tool-call probe. */
  initialize(startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS): Promise<void> {
    this.#initialization ??= this.#initialize(startupTimeoutMs);
    return this.#initialization;
  }
  async #initialize(timeoutMs: number): Promise<void> {
    await negotiateMcp(
      {
        transport: this.#transport,
        mode: this.protocolMode,
        assertLive: () => this.#assertLive(),
        setWireEra: (era) => {
          this.#wireEra = era;
        },
        select: (state) => this.#select(state),
        request: (message, ms, text) => this.#request(message, ms, text),
        sendInitialized: (message, ms) => this.#sendInitialized(message, ms),
      },
      timeoutMs,
    );
    this.#assertLive();
    this.#ready = true;
  }
  async #sendInitialized(message: JsonRpcMessage, timeoutMs: number): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new McpRequestError("MCP initialized notification timed out", "unknown", undefined, {
            timedOut: true,
          }),
        );
      }, timeoutMs);
    });
    const actual = this.#background.run(() =>
      this.#transport.send(message, {
        signal: controller.signal,
        beforeSend: () => {
          this.#assertLive();
          if (controller.signal.aborted)
            throw new McpRequestError(
              "MCP initialized notification expired before dispatch",
              "failed",
            );
        },
      }),
    );
    try {
      await Promise.race([actual, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  #assertLive(): void {
    if (this.#dead) throw new McpRequestError("MCP connection is closed", "failed");
  }
  #select(state: McpProtocolState): void {
    this.#assertLive();
    if (this.#state !== undefined)
      throw new McpRequestError("MCP protocol is already selected", "failed");
    this.#transport.configureProtocol?.({
      era: state.era,
      version: state.version,
      phase: "selected",
    });
    this.#state = state;
    this.#negotiatedVersion = state.version;
    this.#serverInfo = state.serverInfo;
  }

  async listTools(timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS): Promise<McpToolInfo[]> {
    const deadline = mcpDeadline(timeoutMs);
    this.#requireReady();
    if (!this.hasTools) {
      this.#catalogRejections = Object.freeze([]);
      const now = Date.now();
      this.#catalogMetadata = Object.freeze({
        capturedAt: now,
        expiresAt: now,
        ttlMs: 0,
        cacheScope: "private",
        pages: 0,
        bytes: 0,
      });
      this.#lastCompleteRawCatalog = Object.freeze([]);
      return [];
    }
    const walk = new McpCatalogWalk(this.#state!.era);
    let cursor: string | undefined;
    do {
      const result = await this.#request(
        { jsonrpc: "2.0", method: "tools/list", params: cursor === undefined ? {} : { cursor } },
        mcpRemaining(deadline),
        "MCP tools/list timed out",
      );
      this.#requireReady();
      cursor = walk.consume(result, Date.now());
    } while (cursor !== undefined);
    const catalog = walk.complete(Date.now());
    const prepared = this.#transport.prepareCatalog?.(catalog.tools);
    this.#requireReady();
    this.#catalogRejections = prepared?.rejected ?? Object.freeze([]);
    this.#catalogMetadata = catalog.metadata;
    this.#lastCompleteRawCatalog = Object.freeze([...catalog.tools]);
    return prepared === undefined ? catalog.tools : [...prepared.tools];
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
    options: McpCallOptions = {},
  ): Promise<McpToolResult> {
    this.#requireReady();
    if (!this.hasTools || typeof name !== "string" || !name || !protocolRecord(args))
      throw new McpRequestError("MCP tool is unavailable or arguments are invalid", "failed");
    try {
      this.#transport.checkToolCall?.(name, args);
    } catch (error) {
      throw error instanceof McpRequestError
        ? error
        : new McpRequestError("MCP tool transport preflight failed", "failed", error);
    }
    let requestId: number | undefined;
    const result = await this.#request(
      { jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args } },
      timeoutMs,
      "MCP tool call timed out",
      options,
      {
        allocated: (id) => {
          requestId = id;
        },
      },
    );
    try {
      return Object.freeze({
        ...parseToolCompletion(result, this.#state!.era),
        ...(requestId === undefined ? {} : { requestId }),
      });
    } catch (error) {
      let rawResult: Readonly<Record<string, unknown>> | undefined;
      try {
        if (protocolRecord(result)) rawResult = immutableProtocolRecord(result);
      } catch {
        /* The bounded failure retains its original cause, never an unbounded object. */
      }
      throw new McpRequestError(
        "MCP tool result cannot be accepted; execution outcome requires inspection",
        "unknown",
        error,
        {
          ...(requestId === undefined ? {} : { requestId }),
          ...(rawResult === undefined ? {} : { rawResult }),
        },
      );
    }
  }
  #requireReady(): void {
    if (this.#dead || !this.#ready || this.#state === undefined)
      throw new McpRequestError("MCP connection is not initialized", "failed");
  }

  onClose(callback: (cause?: unknown) => void | Promise<void>): () => void {
    if (this.#closedObservers.size >= 64)
      throw new McpRequestError("MCP close observers exceed limit", "failed");
    this.#closedObservers.add(callback);
    if (this.#dead) void this.#background.run(() => callback(this.#disconnectCause));
    return () => this.#closedObservers.delete(callback);
  }
  onToolsChanged(callback: () => void | Promise<void>): () => void {
    this.#assertLive();
    if (this.#toolsObservers.size >= 64)
      throw new McpRequestError("MCP tools observers exceed limit", "failed");
    this.#toolsObservers.add(callback);
    return () => this.#toolsObservers.delete(callback);
  }
  close(options?: Readonly<{ terminateSession: boolean }>): void {
    const terminateSession = !this.#dead && this.#ready && options?.terminateSession === true;
    this.#disconnect();
    this.#closeTransport(terminateSession);
  }
  #retire(cause: unknown): void {
    this.#disconnect(cause);
    try {
      this.#closeTransport();
    } catch {
      /* The original close failure remains available to drain. */
    }
  }
  #closeTransport(terminateSession = false): void {
    if (this.#transportCloseRequested) return;
    this.#transportCloseRequested = true;
    try {
      if (terminateSession && this.#transport.kind === "http")
        this.#transport.close({ terminateSession: true });
      else this.#transport.close();
    } catch (error) {
      this.#transportCloseFailed = true;
      this.#transportCloseFailure = error;
      throw error;
    }
  }
  #disconnect(cause?: unknown): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#ready = false;
    this.#catalogMetadata = undefined;
    this.#catalogRejections = Object.freeze([]);
    this.#disconnectCause = cause;
    for (const [id, pending] of this.#pending)
      pending.reject(
        new McpRequestError(
          "MCP connection closed",
          pending.attempted ? "unknown" : "failed",
          cause,
          { requestId: id },
        ),
      );
    const observers = [...this.#closedObservers];
    this.#closedObservers.clear();
    this.#toolsObservers.clear();
    for (const callback of observers) void this.#background.run(() => callback(cause));
  }
  async drain(): Promise<void> {
    await this.#background.drain(async () => {
      let failure: unknown,
        drainFailed = false;
      try {
        await this.#transport.drain?.();
      } catch (error) {
        drainFailed = true;
        failure = error;
      }
      if (this.#transportCloseFailed && drainFailed)
        throw new AggregateError(
          [this.#transportCloseFailure, failure],
          "MCP close and drain failed",
          { cause: this.#transportCloseFailure },
        );
      if (this.#transportCloseFailed) throw this.#transportCloseFailure;
      if (drainFailed) throw failure;
    });
  }
  #toolsChanged(): void {
    this.#catalogMetadata = undefined;
    for (const callback of [...this.#toolsObservers]) void this.#background.run(callback);
  }
  async openNotificationStream(): Promise<McpNotificationStream> {
    this.#requireReady();
    if (this.#state!.era !== "legacy" || !this.#transport.openNotificationStream)
      throw new McpRequestError("MCP legacy HTTP notification stream is unavailable", "failed");
    const stream = await this.#transport.openNotificationStream();
    try {
      this.#requireReady();
    } catch (error) {
      try {
        await stream.close();
      } catch (closing) {
        throw new AggregateError([error, closing], "MCP stream became stale and close failed", {
          cause: error,
        });
      }
      throw error;
    }
    return stream;
  }
  async listenToolsChanged(
    timeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
    options: McpCallOptions = {},
  ): Promise<McpToolSubscription> {
    this.#requireReady();
    if (this.#state!.era !== "modern" || !this.supportsToolsListChanged)
      throw new McpRequestError("MCP tools notifications are not supported", "failed");
    let subscription: McpSubscriptionState | undefined;
    const request = this.#request(
      {
        jsonrpc: "2.0",
        method: "subscriptions/listen",
        params: { notifications: { toolsListChanged: true } },
      },
      timeoutMs,
      "MCP subscription acknowledgment timed out",
      options,
      {
        subscription: (id, cancel) => {
          subscription = new McpSubscriptionState(id, cancel);
          return subscription;
        },
      },
    );
    if (subscription === undefined) {
      await request;
      throw new McpRequestError("MCP subscription was not allocated", "failed");
    }
    const current = subscription;
    void this.#background.run(async () => {
      try {
        const result = await request;
        if (!current.ended) current.complete(result);
      } catch (error) {
        current.fail(error);
      }
    });
    return current.acknowledged;
  }
  #dispatch(message: unknown): void {
    if (this.#dead || !protocolRecord(message)) return;
    const msg = message;
    try {
      assertBoundedJson(msg);
    } catch (error) {
      const pending = typeof msg.id === "number" ? this.#pending.get(msg.id) : undefined;
      if (pending)
        pending.reject(
          new McpRequestError("MCP response exceeds limits", "unknown", error, {
            requestId: msg.id as number,
          }),
        );
      else this.#retire(error);
      return;
    }
    // A server request with a coinciding ID is never a response to our pending call.
    if (Object.hasOwn(msg, "method")) {
      this.#dispatchMethod(msg);
      return;
    }
    if (typeof msg.id !== "number") return;
    const id = msg.id,
      pending = this.#pending.get(id);
    if (pending === undefined || !pending.attempted) return;
    if (msg.jsonrpc !== "2.0" || Object.hasOwn(msg, "result") === Object.hasOwn(msg, "error")) {
      pending.reject(
        new McpRequestError("MCP response envelope is invalid", "unknown", undefined, {
          requestId: id,
        }),
      );
      return;
    }
    if (Object.hasOwn(msg, "error")) {
      const error = msg.error;
      const valid =
        protocolRecord(error) &&
        Number.isSafeInteger(error.code) &&
        typeof error.message === "string";
      const failure = new McpRequestError(
        valid
          ? "MCP error " +
              error.code +
              ": " +
              (error.message as string).slice(0, 1024) +
              "; execution outcome requires inspection"
          : "MCP error response is invalid",
        "unknown",
        undefined,
        {
          requestId: id,
          ...(valid
            ? {
                rpcCode: error.code as number,
                rpcError: immutableProtocolRecord(error),
                ...(Object.hasOwn(error, "data") ? { rpcData: error.data } : {}),
              }
            : {}),
        },
      );
      if (valid) pending.rejectResponse(failure);
      else pending.reject(failure);
      return;
    }
    try {
      pending.subscription?.assertCompletion(msg.result);
      pending.resolve(msg.result);
    } catch (error) {
      pending.reject(
        new McpRequestError("MCP subscription completion is invalid", "unknown", error, {
          requestId: id,
        }),
      );
    }
  }
  #dispatchMethod(msg: Record<string, unknown>): void {
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      this.#retire(new McpRequestError("MCP method envelope is invalid", "unknown"));
      return;
    }
    if (Object.hasOwn(msg, "id")) {
      const id = msg.id;
      if (
        this.#wireEra === "modern" ||
        (typeof id !== "string" && (typeof id !== "number" || !Number.isSafeInteger(id)))
      ) {
        this.#retire(
          new McpRequestError("MCP server request is unsupported on this channel", "unknown"),
        );
        return;
      }
      const validEnvelope = !Object.hasOwn(msg, "result") && !Object.hasOwn(msg, "error");
      const validParams = msg.params === undefined || protocolRecord(msg.params);
      const reply: JsonRpcMessage = !validEnvelope
        ? { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request" } }
        : !validParams
          ? { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params" } }
          : msg.method === "ping"
            ? { jsonrpc: "2.0", id, result: {} }
            : {
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: "Method not supported by this client" },
              };
      void this.#background.run(() =>
        this.#transport.send(reply, {
          signal: AbortSignal.timeout(DEFAULT_STARTUP_TIMEOUT_MS),
          beforeSend: () => this.#assertLive(),
        }),
      );
      return;
    }
    if (this.#wireEra === "legacy") {
      if (
        msg.method === "notifications/tools/list_changed" &&
        this.supportsToolsListChanged &&
        (msg.params === undefined || protocolRecord(msg.params))
      )
        this.#toolsChanged();
      return;
    }
    const metadata =
      protocolRecord(msg.params) && protocolRecord(msg.params._meta) ? msg.params._meta : undefined;
    const id = metadata?.[MCP_META.subscriptionId];
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending?.subscription || !pending.attempted) return;
    try {
      const event = pending.subscription.notification(msg.method, msg.params);
      if (event === "ack") pending.acknowledge();
      else if (event === "changed") this.#toolsChanged();
    } catch (error) {
      pending.reject(
        new McpRequestError("MCP subscription notification is invalid", "unknown", error, {
          requestId: id,
        }),
      );
    }
  }

  #request(
    message: JsonRpcMessage,
    timeoutMs: number,
    timeoutText: string,
    options: McpCallOptions = {},
    hooks: RequestHooks = {},
  ): Promise<unknown> {
    let wire: JsonRpcMessage;
    try {
      mcpDeadline(timeoutMs);
      if (
        this.#dead ||
        options.signal?.aborted ||
        !Number.isSafeInteger(this.#nextId) ||
        this.#pending.size >= MCP_PENDING_MAX
      )
        throw new McpRequestError(
          "MCP request was not sent: closed, cancelled, exhausted ID or pending limit",
          "failed",
        );
      wire =
        this.#state?.era === "modern"
          ? {
              ...message,
              params: modernParams(protocolRecord(message.params) ? message.params : {}),
            }
          : message;
      assertBoundedJson({ ...wire, id: this.#nextId });
    } catch (error) {
      return Promise.reject(
        error instanceof McpRequestError
          ? error
          : new McpRequestError("MCP request exceeds wire limits", "failed", error),
      );
    }
    const id = this.#nextId++;
    hooks.allocated?.(id);
    return new Promise<unknown>((resolve, reject) => {
      const controller = new AbortController();
      let guardFailed = false,
        guardCause: unknown;
      const finish = (): boolean => {
        if (this.#pending.get(id) !== pending) return false;
        this.#pending.delete(id);
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const pending: Pending = {
        attempted: false,
        acknowledge: () => clearTimeout(timer),
        resolve: (value) => {
          if (finish()) resolve(value);
        },
        rejectResponse: (error) => {
          // A complete server response ends the logical request; its transport still owns
          // reader cancellation and must be allowed to confirm that cleanup independently.
          if (finish()) reject(error);
        },
        reject: (error) => {
          if (finish()) {
            controller.abort();
            reject(error);
          }
        },
      };
      const cancel = (): Promise<void> => {
        controller.abort();
        if (
          !pending.attempted ||
          this.#dead ||
          (this.#wireEra === "modern" && this.#transport.kind === "http")
        )
          return Promise.resolve();
        return this.#background.run(() =>
          this.#transport.send(
            {
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params:
                this.#wireEra === "modern" ? modernParams({ requestId: id }) : { requestId: id },
            },
            {
              signal: AbortSignal.timeout(DEFAULT_STARTUP_TIMEOUT_MS),
              beforeSend: () => this.#assertLive(),
            },
          ),
        );
      };
      const stop = (text: string, timedOut = false, cause?: unknown): void => {
        if (!finish()) return;
        reject(
          new McpRequestError(text, pending.attempted ? "unknown" : "failed", cause, {
            requestId: id,
            timedOut,
          }),
        );
        controller.abort();
        if (
          pending.attempted &&
          (message.method === "tools/call" || message.method === "subscriptions/listen")
        )
          void cancel();
      };
      const onAbort = (): void =>
        stop(
          "MCP request cancelled; execution outcome requires inspection",
          false,
          options.signal?.reason,
        );
      const timer = setTimeout(() => stop(timeoutText, true), timeoutMs);
      if (hooks.subscription !== undefined)
        pending.subscription = hooks.subscription(id, async () => {
          if (finish()) resolve(undefined);
          await cancel();
        });
      this.#pending.set(id, pending);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const beforeSend = (): void => {
        try {
          if (this.#dead || this.#pending.get(id) !== pending || controller.signal.aborted)
            throw new McpRequestError("MCP request is stale and was not dispatched", "failed");
          options.beforeSend?.();
          if (
            message.method === "tools/call" &&
            protocolRecord(message.params) &&
            typeof message.params.name === "string" &&
            protocolRecord(message.params.arguments)
          ) {
            this.#transport.checkToolCall?.(message.params.name, message.params.arguments);
            assertBoundedJson({ ...wire, id });
          }
          if (this.#dead || this.#pending.get(id) !== pending || controller.signal.aborted)
            throw new McpRequestError("MCP request is stale and was not dispatched", "failed");
        } catch (error) {
          guardFailed = true;
          guardCause = error;
          throw error;
        }
      };
      const sendFailure = (error: unknown): unknown => {
        if (guardFailed && error === guardCause) return error;
        return new McpRequestError(
          "MCP send failed; execution outcome requires inspection",
          pending.attempted ? "unknown" : "failed",
          error,
          {
            requestId: id,
            ...(error instanceof McpHttpResponseError
              ? {
                  httpStatus: error.status,
                  ...(error.rpcCode === undefined ? {} : { rpcCode: error.rpcCode }),
                  ...(error.rpcData === undefined ? {} : { rpcData: error.rpcData }),
                }
              : {}),
          },
        );
      };
      try {
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        beforeSend();
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        if (this.#dead || this.#pending.get(id) !== pending) return;
        // Existing injected transports retain their original dispatch contract.
        if (this.#transport.confirmsSend !== true) pending.attempted = true;
        void this.#background.run(async () => {
          try {
            await this.#transport.send(
              { ...wire, id },
              {
                signal: controller.signal,
                beforeSend,
                onSent: () => {
                  pending.attempted = true;
                },
                ...(options.capacityContext === undefined
                  ? {}
                  : { capacityContext: options.capacityContext }),
              },
            );
          } catch (error) {
            pending.reject(sendFailure(error));
          }
        });
      } catch (error) {
        pending.reject(sendFailure(error));
      }
    });
  }
}
