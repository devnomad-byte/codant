import {
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_LEGACY_VERSIONS,
  protocolRecord,
  assertBoundedJson,
  modernParams,
} from "./protocol.js";
import type { McpProtocolConfiguration } from "./protocol.js";
import type { McpToolInfo } from "./catalog.js";
import type {
  JsonRpcMessage,
  McpTransport,
  FetchLike,
  McpPreparedCatalog,
  McpNotificationStream,
  McpCapacityResolver,
  McpSendOptions,
} from "./contracts.js";
import { McpRequestError, McpHttpResponseError } from "./request-error.js";
import { McpHttpHeaders, mcpHttpUrl } from "./http-headers.js";
import { readMcpHttpBody } from "./http-stream.js";
import type { McpHttpBodyOwner } from "./http-stream.js";
import { McpCapacityRequest } from "./capacity-request.js";
import { ModelFailure } from "../model/types.js";
interface HttpOwner extends McpHttpBodyOwner {
  capacity?: McpCapacityRequest;
  fetch?: Promise<Response>;
  response?: Response;
  settled: boolean;
  failed: boolean;
  failure: unknown;
  done: Promise<void>;
}
const IO_CLOSE_TIMEOUT_MS = 2_000;
const TERMINATION_TIMEOUT_MS = 750;
const TERMINATION_SETTLEMENT_MS = 200;
export class HttpTransport implements McpTransport {
  readonly kind = "http" as const;
  readonly confirmsSend = true;
  readonly #capacity: McpCapacityResolver | undefined;
  get capacityControlled(): boolean {
    return this.#capacity !== undefined;
  }
  readonly #url: string;
  readonly #headers: McpHttpHeaders;
  readonly #fetch: FetchLike;
  readonly #messages: ((message: unknown) => void)[] = [];
  readonly #closes: ((cause?: unknown) => void)[] = [];
  readonly #owned = new Map<AbortController, HttpOwner>();
  readonly #closeFailures: unknown[] = [];
  #configuration: McpProtocolConfiguration | undefined;
  #fallback = false;
  #session: string | undefined;
  #candidateSession: string | undefined;
  #sessionUnavailable = false;
  #closed = false;
  #lastError = "";
  #sessionTerminationWarning: string | undefined;
  #getStream: McpNotificationStream | undefined;
  #openingStream: Promise<McpNotificationStream> | undefined;
  #closeCause: unknown;
  #retiringSession:
    Readonly<{ protocol: McpProtocolConfiguration; id: string; deadline: number }> | undefined;
  #draining: Promise<void> | undefined;
  constructor(input: {
    url: string;
    bearerToken?: string;
    headers?: Readonly<Record<string, string>>;
    fetchImpl?: FetchLike;
    capacity?: McpCapacityResolver;
  }) {
    this.#url = mcpHttpUrl(input.url);
    this.#headers = new McpHttpHeaders(input);
    this.#fetch = input.fetchImpl ?? globalThis.fetch;
    this.#capacity = input.capacity;
  }
  get diagnostics(): string {
    return this.#lastError;
  }
  get sessionTerminationWarning(): string | undefined {
    return this.#sessionTerminationWarning;
  }
  configureProtocol(next: McpProtocolConfiguration): void {
    if (
      this.#closed ||
      !["modern", "legacy"].includes(next.era) ||
      (next.era === "modern"
        ? next.version !== MCP_MODERN_PROTOCOL_VERSION
        : !MCP_LEGACY_VERSIONS.includes(next.version)) ||
      !["probe", "selected"].includes(next.phase)
    )
      throw new McpRequestError("MCP HTTP protocol configuration is invalid", "failed");
    const current = this.#configuration;
    if (current?.phase === "selected") {
      if (next.phase === "selected" && next.era === current.era && next.version === current.version)
        return;
      throw new McpRequestError("MCP HTTP selected protocol epoch cannot change", "failed");
    }
    if (current && next.phase === "probe") {
      if (current.era !== "modern" || next.era !== "legacy" || this.#fallback)
        throw new McpRequestError("MCP HTTP protocol probe may fallback only once", "failed");
      this.#fallback = true;
      this.#candidateSession = undefined;
    }
    if (next.phase === "selected" && (!current || current.era !== next.era))
      throw new McpRequestError("MCP HTTP protocol was not probed in this epoch", "failed");
    this.#configuration = Object.freeze({ ...next });
    if (next.phase === "selected" && next.era === "legacy") this.#session = this.#candidateSession;
  }
  #config(): McpProtocolConfiguration {
    if (this.#closed || this.#configuration === undefined)
      throw new McpRequestError("MCP HTTP protocol is unavailable", "failed");
    return this.#configuration;
  }
  prepareCatalog(tools: readonly McpToolInfo[]): McpPreparedCatalog {
    return this.#headers.prepare(tools, this.#config());
  }
  checkToolCall(name: string, args: Record<string, unknown>): void {
    const configuration = this.#config();
    if (configuration.era === "modern")
      this.#headers.build(
        { jsonrpc: "2.0", method: "tools/call", params: modernParams({ name, arguments: args }) },
        configuration,
        this.#session,
      );
  }
  onMessage(callback: (message: unknown) => void): void {
    if (this.#messages.length >= 64) throw new Error("MCP HTTP message observers exceed limit");
    this.#messages.push(callback);
  }
  onClose(callback: (cause?: unknown) => void): void {
    if (this.#closed) {
      callback(this.#closeCause);
      return;
    }
    if (this.#closes.length >= 64) throw new Error("MCP HTTP close observers exceed limit");
    this.#closes.push(callback);
  }
  #emit(message: unknown): void {
    if (this.#closed) return;
    for (const callback of [...this.#messages]) {
      if (this.#closed) return;
      callback(message);
    }
  }
  close(options?: Readonly<{ terminateSession: boolean }>): void {
    const protocol = this.#configuration;
    if (
      !this.#closed &&
      options?.terminateSession === true &&
      protocol?.era === "legacy" &&
      protocol.phase === "selected" &&
      this.#session !== undefined
    )
      this.#retiringSession = {
        protocol,
        id: this.#session,
        deadline: performance.now() + IO_CLOSE_TIMEOUT_MS - TERMINATION_SETTLEMENT_MS,
      };
    this.#close();
  }
  #close(cause?: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#closeCause = cause;
    for (const controller of this.#owned.keys()) controller.abort(cause);
    for (const callback of this.#closes) {
      try {
        callback(cause);
      } catch (error) {
        this.#lastError = "MCP HTTP close observer failed";
        this.#closeFailures.push(error);
      }
    }
  }
  #operation(
    controller: AbortController,
    work: (owner: HttpOwner) => Promise<void>,
  ): Promise<void> {
    if (this.#owned.size >= 128)
      return Promise.reject(new McpRequestError("MCP HTTP owned IO exceeds limit", "failed"));
    let settled!: () => void;
    const owner: HttpOwner = {
      confirmed: true,
      settled: false,
      failed: false,
      failure: undefined,
      done: new Promise((resolve) => {
        settled = resolve;
      }),
    };
    this.#owned.set(controller, owner);
    return work(owner)
      .catch((error: unknown) => {
        if (owner.readFailure !== undefined)
          owner.capacity?.failure(new ModelFailure("TRANSPORT", "MCP原正文读取失败"));
        owner.failed = true;
        owner.failure = error;
        if (!owner.confirmed) controller.abort(error);
        this.#lastError =
          error instanceof McpHttpResponseError
            ? "MCP HTTP " + error.status
            : "MCP HTTP request or settlement failed";
        throw error;
      })
      .finally(() => {
        owner.capacity?.finish(owner.confirmed, !owner.failed);
        owner.settled = true;
        settled();
        if (owner.confirmed) this.#owned.delete(controller);
      });
  }
  send(message: JsonRpcMessage, options: McpSendOptions = {}): Promise<void> {
    let configuration: McpProtocolConfiguration, headers: Record<string, string>, body: string;
    try {
      configuration = this.#config();
      assertBoundedJson(message);
      headers = this.#headers.build(message, configuration, this.#session);
      body = this.#capacity && message.method === "tools/call" ? "" : JSON.stringify(message);
      if (options.signal?.aborted)
        throw new McpRequestError(
          "MCP HTTP request was cancelled before IO",
          "failed",
          options.signal.reason,
        );
    } catch (error) {
      return Promise.reject(error);
    }
    const controller = new AbortController();
    const abort = (): void => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const request = typeof message.method === "string" && Object.hasOwn(message, "id");
    return this.#operation(controller, async (owner) => {
      if (this.#capacity && message.method === "tools/call") {
        const reference = await this.#capacity(options.capacityContext);
        controller.signal.throwIfAborted();
        owner.capacity = new McpCapacityRequest(reference, message, controller.signal);
        message = owner.capacity.wire;
      }
      const signal = owner.capacity?.signal ?? controller.signal;
      const check = (): void => {
        this.#config();
        signal.throwIfAborted();
        if (this.#configuration !== configuration)
          throw new McpRequestError("MCP HTTP protocol epoch changed before IO", "failed");
      };
      check();
      const beforeSend = (): void => {
        options.beforeSend?.();
        check();
        assertBoundedJson(message);
        headers = this.#headers.build(message, configuration, this.#session);
        body = owner.capacity?.body ?? JSON.stringify(message);
      };
      if (owner.capacity) {
        do {
          await owner.capacity.acquire();
        } while (!owner.capacity.markSent(owner, beforeSend));
      } else beforeSend();
      let response: Response;
      try {
        options.onSent?.();
        owner.fetch = this.#fetch(this.#url, {
          method: "POST",
          headers,
          body,
          signal,
          redirect: "error",
        });
        response = owner.response = await owner.fetch;
      } catch (error) {
        owner.confirmed = true;
        owner.capacity?.failure(new ModelFailure("TRANSPORT", "MCP原网络请求失败"));
        throw error;
      }
      owner.confirmed = response.body === null;
      const connectionLost =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 404 && configuration.era === "legacy");
      if (connectionLost) this.#sessionUnavailable = true;
      if (!response.ok) owner.capacity?.httpFailure(response, this.#url);
      if (configuration.era === "legacy" && message.method === "initialize" && response.ok) {
        const session = response.headers.get("mcp-session-id");
        if (session !== null) {
          if (!session || session.length > 4096 || !/^[!-~]+$/.test(session)) {
            await readMcpHttpBody({
              response,
              signal,
              owner,
              era: configuration.era,
              errorResponse: true,
              dispatch: () => undefined,
            });
            throw new Error("MCP legacy session header is invalid");
          }
          this.#candidateSession = session;
        }
      }
      if (!response.ok) {
        let rpcCode: number | undefined, rpcData: unknown;
        await readMcpHttpBody({
          response,
          signal,
          owner,
          era: configuration.era,
          errorResponse: true,
          ...(owner.capacity === undefined
            ? {}
            : {
                onErrorBody: (payload: unknown) =>
                  owner.capacity?.httpFailure(response, this.#url, payload),
              }),
          dispatch: (value) => {
            if (protocolRecord(value) && protocolRecord(value.error)) {
              rpcCode = value.error.code as number;
              rpcData = value.error.data;
            }
          },
        });
        const failure = new McpHttpResponseError(response.status, rpcCode, rpcData);
        if (connectionLost) this.#close(failure);
        throw failure;
      }
      if (!request) {
        await readMcpHttpBody({
          response,
          signal,
          owner,
          era: configuration.era,
          empty: true,
          dispatch: () => undefined,
        });
        if (response.status !== 202)
          throw new Error("MCP notification or server response requires HTTP 202");
        return;
      }
      if (response.status === 202) {
        await readMcpHttpBody({
          response,
          signal,
          owner,
          era: configuration.era,
          empty: true,
          dispatch: () => undefined,
        });
        throw new Error("MCP request cannot complete with HTTP 202");
      }
      await readMcpHttpBody({
        response,
        signal,
        owner,
        era: configuration.era,
        requestId: message.id,
        subscription: message.method === "subscriptions/listen",
        dispatch: (value) => {
          owner.capacity?.terminal(value, configuration.era);
          this.#emit(value);
        },
      });
    }).finally(() => options.signal?.removeEventListener("abort", abort));
  }
  async openNotificationStream(): Promise<McpNotificationStream> {
    const configuration = this.#config();
    if (configuration.era !== "legacy" || configuration.phase !== "selected")
      throw new McpRequestError(
        "Standalone GET notification streams require selected legacy protocol",
        "failed",
      );
    if (this.#getStream) return this.#getStream;
    if (this.#openingStream) return this.#openingStream;
    const controller = new AbortController();
    let accept!: (value: McpNotificationStream) => void, refuse!: (error: unknown) => void;
    const ready = new Promise<McpNotificationStream>((resolve, reject) => {
      accept = resolve;
      refuse = reject;
    });
    this.#openingStream = ready;
    const closed: Promise<void> = this.#operation(controller, async (owner) => {
      let response: Response;
      try {
        this.#config();
        controller.signal.throwIfAborted();
        if (this.#configuration !== configuration)
          throw new McpRequestError("MCP GET stream epoch changed", "failed");
        response = await this.#fetch(this.#url, {
          method: "GET",
          headers: this.#headers.build(
            { jsonrpc: "2.0", method: "__legacy_stream" },
            configuration,
            this.#session,
          ),
          signal: controller.signal,
          redirect: "error",
        });
      } catch (error) {
        owner.confirmed = true;
        throw error;
      }
      owner.confirmed = response.body === null;
      if (!response.ok) {
        const connectionLost = [401, 403, 404].includes(response.status);
        if (connectionLost) this.#sessionUnavailable = true;
        await readMcpHttpBody({
          response,
          signal: controller.signal,
          owner,
          era: "legacy",
          errorResponse: true,
          dispatch: () => undefined,
        });
        const failure = new McpHttpResponseError(response.status);
        if (connectionLost) this.#close(failure);
        throw failure;
      }
      if (
        (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase() !==
        "text/event-stream"
      ) {
        await readMcpHttpBody({
          response,
          signal: controller.signal,
          owner,
          era: "legacy",
          errorResponse: true,
          dispatch: () => undefined,
        });
        throw new Error("MCP GET notification endpoint requires SSE");
      }
      const handle: McpNotificationStream = Object.freeze({
        closed,
        close: async () => {
          controller.abort(new Error("MCP local GET stream closed"));
          await closed;
        },
      });
      this.#getStream = handle;
      accept(handle);
      try {
        await readMcpHttpBody({
          response,
          signal: controller.signal,
          owner,
          era: "legacy",
          notificationsOnly: true,
          dispatch: (value) => this.#emit(value),
        });
      } catch (error) {
        if (!(controller.signal.aborted && owner.confirmed && error === controller.signal.reason))
          throw error;
      }
    });
    void closed.catch(refuse);
    void closed
      .finally(() => {
        this.#getStream = undefined;
        this.#openingStream = undefined;
      })
      .catch(() => undefined);
    return ready;
  }
  #terminateSession(protocol: McpProtocolConfiguration, id: string, timeoutMs: number): void {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    void this.#operation(controller, async (owner) => {
      let response: Response;
      try {
        owner.fetch = this.#fetch(this.#url, {
          method: "DELETE",
          headers: this.#headers.build({ jsonrpc: "2.0" }, protocol, id),
          signal: controller.signal,
          redirect: "error",
        });
        response = owner.response = await owner.fetch;
      } catch {
        this.#warnSessionTermination("MCP legacy session termination is unconfirmed");
        return;
      }
      if (response.body !== null) {
        owner.confirmed = false;
        owner.cancel = response.body.cancel();
        await owner.cancel;
        owner.confirmed = true;
      }
      if (response.status === 404)
        this.#warnSessionTermination("MCP legacy session is unavailable");
      else if (response.status === 405)
        this.#warnSessionTermination("MCP server does not support legacy session termination");
      else if (response.status !== 200 && response.status !== 204)
        this.#warnSessionTermination("MCP legacy session termination is unconfirmed");
    })
      .catch(() => {
        this.#warnSessionTermination("MCP legacy session termination is unconfirmed");
      })
      .finally(() => clearTimeout(timer));
  }
  #warnSessionTermination(warning: string): void {
    this.#sessionTerminationWarning = warning;
    this.#lastError = warning;
  }
  drain(): Promise<void> {
    if (!this.#closed) return this.#drainOwned(IO_CLOSE_TIMEOUT_MS);
    if (this.#draining) return this.#draining;
    const operation = this.#drainClosed();
    this.#draining = operation;
    const clear = (): void => {
      this.#draining = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }
  async #drainClosed(): Promise<void> {
    await this.#drainOwned(IO_CLOSE_TIMEOUT_MS);
    const retiring = this.#retiringSession;
    this.#retiringSession = undefined;
    if (retiring === undefined || this.#sessionUnavailable) return;
    const remaining = Math.floor(retiring.deadline - performance.now());
    if (remaining <= 0) {
      this.#warnSessionTermination("MCP legacy session termination is unconfirmed");
      return;
    }
    this.#terminateSession(
      retiring.protocol,
      retiring.id,
      Math.min(TERMINATION_TIMEOUT_MS, remaining),
    );
    await this.#drainOwned(remaining + TERMINATION_SETTLEMENT_MS);
  }
  async #drainOwned(timeoutMs: number): Promise<void> {
    const snapshot = [...this.#owned.values()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(snapshot.map((owner) => owner.done)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("MCP HTTP actual IO close remains unconfirmed")),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const failures = [...this.#owned.values()]
      .filter((owner) => !owner.confirmed)
      .map((owner) =>
        owner.failed ? owner.failure : new Error("MCP HTTP body owner remains unconfirmed"),
      );
    failures.push(...this.#closeFailures);
    if (failures.length)
      throw new AggregateError(failures, "MCP HTTP close_failed: original IO owner retained", {
        cause: failures[0],
      });
  }
}
