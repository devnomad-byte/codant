import { createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { runtimePaths } from "@codant/core/platform";
import { assertBoundedJson } from "@codant/core/mcp/protocol";
import { JsonLineDecoder, MAX_FRAME_BYTES } from "./framing.js";
import {
  responseSchema,
  approvalRespondResponseSchema,
  busEventNotificationSchema,
  sessionStateNotificationSchema,
  sessionStartResponseSchema,
  sessionResumeResponseSchema,
  sessionAttachResponseSchema,
  sessionExitResponseSchema,
} from "./protocol.js";
import {
  sessionEventNotificationSchema,
  sessionEventV13NotificationSchema,
} from "./session-event-protocol.js";
import { taskEventNotificationSchema } from "./task-observe-protocol.js";
import { sessionTaskAcceptedNotificationSchema } from "./submission-protocol.js";
import { execEventNotificationSchema, execEventV13NotificationSchema } from "./exec-protocol.js";
import type { ExecMode } from "./exec-protocol.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { negotiateSessionProtocol } from "./session-handshake.js";
import { initializeCeilingResponseSchema } from "./protocol-initialization.js";
import { INPUT_QUEUE_PROTOCOL_VERSION } from "./session-queue-protocol.js";
import { approvalNoticeSchema, approvalNoticeLegacySchema } from "./approval-notice-protocol.js";
import { modelCapacityChangedSchema } from "./model-capacity-protocol.js";
import {
  hookDiagnosticNotificationSchema,
  isHookConfigurationWarning,
} from "./hook-diagnostic-protocol.js";

type Negotiated = Awaited<ReturnType<typeof negotiateSessionProtocol>>;
type Listener = (method: string, params: unknown) => void;
export class McpDaemonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}
export class McpDaemonTransportError extends Error {
  constructor(
    readonly kind: "not_sent" | "unknown",
    cause: unknown,
    readonly received?: unknown,
  ) {
    super(
      kind === "not_sent"
        ? "MCP daemon request was not sent"
        : "MCP daemon outcome is unknown; query the original task/submission ID",
      { cause },
    );
  }
}
/** Initialization may fail before a client can be returned; retain its exact acquired close owner. */
export class McpDaemonInitializationError extends AggregateError {
  constructor(
    initializationCause: unknown,
    closeCause: unknown,
    readonly closeOriginal: () => Promise<void>,
    readonly originalCloseFailure: () => unknown,
  ) {
    super(
      [initializationCause, closeCause],
      "MCP daemon initialization failed and close is unconfirmed",
    );
  }
  get firstCloseFailure(): unknown {
    return this.originalCloseFailure();
  }
}
export interface McpDaemonOwner {
  readonly negotiated: Negotiated;
  readonly initialization: unknown;
  readonly hookConfigWarnings?: {
    readonly messages: readonly string[];
    readonly truncated: boolean;
  };
  readonly supported: boolean;
  readonly supportsImageInput: boolean;
  readonly supportsFileInput: boolean;
  readonly supportsInit: boolean;
  /** Immutable marker from this original opt-in initialization, not a capability-name inference. */
  readonly supportsPermissionCeiling: boolean;
  readonly firstCloseFailure: unknown;
  readonly selectedSessionId: string | undefined;
  readonly sessionScene: object;
  openSelection?(signal: AbortSignal): Promise<McpDaemonOwner>;
  call(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  observe(listener: Listener): () => void;
  observeAccepted(listener: (params: unknown) => void): () => void;
  isCurrent(): boolean;
  isNotSent(error: unknown): boolean;
  close(): Promise<void>;
}
/** Mutations require all real root-ceiling producers on this exact initialized connection. */
export function assertMcpPermissionCeiling(owner: McpDaemonOwner): void {
  if (!owner.isCurrent() || owner.supportsPermissionCeiling !== true)
    throw new McpDaemonTransportError(
      "not_sent",
      new Error(
        "Original daemon execution ceiling unavailable; read-only observation remains available",
      ),
    );
}
const hostModeRank: Record<ExecMode, number> = { plan: 0, confirm: 1, auto: 2, full: 3 };
class McpHostModeCeilingError extends Error {
  constructor(
    readonly requested: ExecMode,
    readonly ceiling: ExecMode,
  ) {
    super("Trusted MCP host mode exceeded");
  }
}
export function selectMcpHostMode(requested: ExecMode | undefined, ceiling: ExecMode): ExecMode {
  const selected = requested ?? (ceiling === "plan" ? "plan" : "confirm");
  if (hostModeRank[selected] > hostModeRank[ceiling])
    throw new McpHostModeCeilingError(selected, ceiling);
  return selected;
}
export function mcpHostModeRejection(
  error: unknown,
  operation: "Session" | "Exec",
): string | undefined {
  if (!(error instanceof McpHostModeCeilingError)) return undefined;
  return `${operation} mode "${error.requested}" exceeds the trusted MCP host limit "${error.ceiling}". Choose "${error.ceiling}" or a less permissive mode.`;
}
interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timeoutMs: number;
  readonly denial: boolean;
  timer: NodeJS.Timeout | undefined;
  returned: boolean;
  callbackDone: boolean;
  drainSeen: boolean;
  drained: boolean;
  waitingResponse: boolean;
  response?: { result: unknown } | { error: McpDaemonRpcError };
}
const notificationSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  method: z.string().min(1),
  params: z.unknown(),
});
const IO_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 5_000;

/** One stdio process owns this client connection, never the daemon or its accepted tasks. */
export async function connectMcpDaemon(
  options: { dataDirectory?: string; signal?: AbortSignal } = {},
): Promise<McpDaemonOwner> {
  options.signal?.throwIfAborted();
  return connectMcpDaemonAt(runtimePaths(options.dataDirectory).endpoint, options.signal);
}

async function connectMcpDaemonAt(endpoint: string, signal?: AbortSignal): Promise<McpDaemonOwner> {
  signal?.throwIfAborted();
  const prefix = randomUUID();
  const socket = createConnection(endpoint);
  const decoder = new JsonLineDecoder();
  const pending = new Map<string, Pending>();
  const observers = new Set<Listener>();
  const hookConfigWarnings = new Set<string>();
  let hookConfigWarningsTruncated = false;
  let nextId = 0,
    tailBytes = 0;
  let connected = false,
    closed = false,
    ready = false,
    physicalClosed = false;
  let negotiated: Negotiated | undefined;
  let selectedSessionId: string | undefined;
  let sessionScene: object = Object.freeze({});
  const selectOriginalSession = (sessionId: string | undefined): void => {
    if (selectedSessionId === sessionId) return;
    selectedSessionId = sessionId;
    sessionScene = Object.freeze({});
  };
  let connectReject: ((cause: unknown) => void) | undefined;
  let connectTimer: NodeJS.Timeout | undefined;
  let firstCloseFailure: unknown;
  let destroyFailure: unknown;
  let closing: Promise<void> | undefined;
  let confirmPhysicalClose: (() => void) | undefined;
  const physicalClose = new Promise<void>((resolve) => {
    confirmPhysicalClose = resolve;
  });

  const seal = (cause: unknown): void => {
    if (closed) return;
    closed = true;
    ready = false;
    if (connectTimer !== undefined) clearTimeout(connectTimer);
    connectTimer = undefined;
    connectReject?.(cause);
    connectReject = undefined;
    for (const item of pending.values()) {
      if (item.timer !== undefined) clearTimeout(item.timer);
      item.reject(new McpDaemonTransportError("unknown", cause, item.response));
    }
    pending.clear();
    observers.clear();
    try {
      socket.destroy();
    } catch (error) {
      destroyFailure = error;
      firstCloseFailure ??= error;
    }
  };
  const onAbort = (): void => seal(signal?.reason);
  const finish = (id: string, item: Pending): void => {
    if (closed || pending.get(id) !== item || !item.returned || !item.callbackDone || !item.drained)
      return;
    if (!item.waitingResponse) {
      item.waitingResponse = true;
      if (item.timer !== undefined) clearTimeout(item.timer);
      item.timer = setTimeout(
        () => seal(new Error("MCP daemon response timed out")),
        item.timeoutMs,
      );
    }
    if (item.response === undefined) return;
    pending.delete(id);
    if (item.timer !== undefined) clearTimeout(item.timer);
    if ("error" in item.response) item.reject(item.response.error);
    else item.resolve(item.response.result);
  };
  const wireCall: McpDaemonOwner["call"] = (method, params, timeoutMs = 30_000) => {
    const denial = method === "approval/respond";
    const capability = [
      "session/historyOpen",
      "session/historyRead",
      "session/historyClose",
    ].includes(method)
      ? "session/history"
      : method;
    let id: string, frame: string;
    try {
      if (
        !connected ||
        closed ||
        (ready && method === "daemon/initialize") ||
        (!ready && method !== "daemon/initialize" && !denial) ||
        (ready && method !== "daemon/initialize" && !negotiated?.capabilities.includes(capability))
      )
        throw new Error("MCP daemon connection or method is unavailable");
      // Four slots remain reserved for original approval denials even during long business calls.
      if (
        pending.size >= 16 ||
        (!denial && [...pending.values()].filter((item) => !item.denial).length >= 12)
      )
        throw new Error("MCP daemon request capacity exceeded");
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 600_000 ||
        !Number.isSafeInteger(nextId + 1)
      )
        throw new Error("Invalid MCP RPC deadline or ID");
      assertBoundedJson(params, MAX_FRAME_BYTES);
      id = "mcp-" + prefix + "-" + ++nextId;
      frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      const bytes = Buffer.byteLength(frame, "utf8");
      if (bytes > MAX_FRAME_BYTES || socket.writableLength + bytes > MAX_FRAME_BYTES)
        throw new Error("MCP daemon frame or write budget exceeded");
    } catch (error) {
      return Promise.reject(new McpDaemonTransportError("not_sent", error));
    }
    return new Promise((resolve, reject) => {
      const item: Pending = {
        resolve,
        reject,
        timeoutMs,
        denial,
        returned: false,
        callbackDone: false,
        drainSeen: false,
        drained: false,
        waitingResponse: false,
        timer: setTimeout(
          () => seal(new Error("MCP daemon write confirmation timed out")),
          IO_TIMEOUT_MS,
        ),
      };
      pending.set(id, item);
      try {
        const writable = socket.write(frame, (error) => {
          if (closed || pending.get(id) !== item) return;
          if (error) {
            seal(error);
            return;
          }
          item.callbackDone = true;
          finish(id, item);
        });
        item.returned = true;
        item.drained = writable || item.drainSeen;
        finish(id, item);
      } catch (error) {
        seal(error);
      }
    });
  };
  const call: McpDaemonOwner["call"] = async (method, params, timeoutMs) => {
    const requestedSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const value = await wireCall(method, params, timeoutMs);
    if (method === "session/start" || method === "session/resume" || method === "session/attach") {
      const schema =
        method === "session/start"
          ? sessionStartResponseSchema
          : method === "session/resume"
            ? sessionResumeResponseSchema
            : sessionAttachResponseSchema;
      const receipt = schema.parse(value);
      if (
        method !== "session/start" &&
        requestedSessionId !== undefined &&
        receipt.sessionId !== requestedSessionId
      )
        throw new McpDaemonTransportError(
          "unknown",
          new Error("Original selected session receipt changed"),
          { result: value },
        );
      selectOriginalSession(receipt.sessionId);
    } else if (method === "session/exit") {
      sessionExitResponseSchema.parse(value);
      if (selectedSessionId === requestedSessionId) selectOriginalSession(undefined);
    }
    return value;
  };
  const deny = (params: unknown): void => {
    const notice = (
      negotiated?.protocolVersion === DAILY_PROTOCOL_VERSION ||
      negotiated?.protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION
        ? approvalNoticeSchema
        : approvalNoticeLegacySchema
    ).parse(params);
    void call(
      "approval/respond",
      { approvalId: notice.approvalId, decision: "denied" },
      IO_TIMEOUT_MS,
    )
      .then((result) => {
        approvalRespondResponseSchema.parse(result);
      })
      .catch((error: unknown) => {
        // The same original owner may already have durably settled the noninteractive denial.
        if (!(error instanceof McpDaemonRpcError) || error.code !== -32012) seal(error);
      });
  };
  socket.on("drain", () => {
    if (closed) return;
    for (const [id, item] of pending) {
      item.drainSeen = true;
      item.drained = true;
      finish(id, item);
    }
  });
  socket.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      const lastNewline = chunk.lastIndexOf(10);
      tailBytes = lastNewline < 0 ? tailBytes + chunk.length : chunk.length - lastNewline - 1;
      for (const frame of decoder.push(chunk)) {
        if (closed) return;
        const value: unknown = JSON.parse(frame);
        assertBoundedJson(value, MAX_FRAME_BYTES);
        if (value !== null && typeof value === "object" && "method" in value) {
          const notice = notificationSchema.parse(value);
          if (notice.method === "approval/request") {
            deny(notice.params);
            continue;
          }
          // The negotiated capacity observer can notify even before initialization resolves.
          // MCP tools do not consume capacity status, but a valid notification is not a failure.
          if (notice.method === "model/capacityChanged") {
            modelCapacityChangedSchema.parse(value);
            continue;
          }
          // Configuration diagnostics can arrive before the initialize reply.
          if (notice.method === "hook/diagnostic") {
            const diagnostic = hookDiagnosticNotificationSchema.parse(notice.params);
            if (
              !ready &&
              isHookConfigurationWarning(diagnostic) &&
              !hookConfigWarnings.has(diagnostic.message)
            ) {
              if (hookConfigWarnings.size < 16) hookConfigWarnings.add(diagnostic.message);
              else hookConfigWarningsTruncated = true;
            }
            continue;
          }
          const schema =
            notice.method === "session/taskAccepted" || notice.method === "exec/taskAccepted"
              ? sessionTaskAcceptedNotificationSchema
              : notice.method === "bus/event"
                ? busEventNotificationSchema
                : notice.method === "task/event"
                  ? taskEventNotificationSchema
                  : notice.method === "session/state"
                    ? sessionStateNotificationSchema
                    : notice.method === "exec/event"
                      ? negotiated?.protocolVersion === DAILY_PROTOCOL_VERSION ||
                        negotiated?.protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION
                        ? execEventV13NotificationSchema
                        : execEventNotificationSchema
                      : notice.method === "session/event"
                        ? negotiated?.protocolVersion === DAILY_PROTOCOL_VERSION ||
                          negotiated?.protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION
                          ? sessionEventV13NotificationSchema
                          : sessionEventNotificationSchema
                        : undefined;
          if (schema === undefined) throw new Error("Unexpected MCP daemon notification");
          const params = schema.parse(notice.params);
          if (notice.method === "session/state") {
            const state = sessionStateNotificationSchema.parse(params);
            if (state.status !== "unavailable") selectOriginalSession(state.sessionId);
            else if (selectedSessionId === state.sessionId) selectOriginalSession(undefined);
          }
          for (const observer of [...observers]) {
            if (closed) break;
            if (observers.has(observer)) observer(notice.method, params);
          }
          continue;
        }
        const response = responseSchema.parse(value);
        if (response.id === null) throw new Error("Uncorrelated MCP daemon response");
        const item = pending.get(response.id);
        if (item === undefined || item.response !== undefined)
          throw new Error("Duplicate or unknown MCP daemon response");
        item.response =
          "error" in response
            ? {
                error: new McpDaemonRpcError(
                  response.error.code,
                  response.error.message,
                  response.error.data,
                ),
              }
            : { result: response.result };
        finish(response.id, item);
      }
    } catch (error) {
      seal(error);
    }
  });
  socket.on("error", seal);
  socket.once("end", () =>
    seal(
      new Error(
        tailBytes > 0
          ? "MCP daemon ended with an incomplete frame"
          : "MCP daemon ended; original accepted work remains owned",
      ),
    ),
  );
  socket.once("close", () => {
    physicalClosed = true;
    signal?.removeEventListener("abort", onAbort);
    seal(new Error("MCP daemon client closed; original work is not cancelled"));
    confirmPhysicalClose?.();
    confirmPhysicalClose = undefined;
  });
  const close = (): Promise<void> => {
    seal(new Error("MCP observer detached; query original IDs without replay"));
    if (physicalClosed) return Promise.resolve();
    if (closing !== undefined) return closing;
    closing = (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new Error("MCP daemon socket close is unconfirmed", { cause: destroyFailure }),
              ),
            CLOSE_TIMEOUT_MS,
          );
          void physicalClose.then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      } catch (error) {
        firstCloseFailure ??= error;
        throw error;
      } finally {
        closing = undefined;
      }
    })();
    return closing;
  };
  const observe: McpDaemonOwner["observe"] = (listener) => {
    if (!ready || closed || observers.size >= 64)
      throw new McpDaemonTransportError("not_sent", new Error("MCP observer unavailable or full"));
    observers.add(listener);
    return () => {
      observers.delete(listener);
    };
  };
  try {
    await new Promise<void>((resolve, reject) => {
      connectReject = reject;
      connectTimer = setTimeout(
        () => seal(new Error("MCP could not connect to the existing daemon")),
        5_000,
      );
      socket.once("connect", () => {
        if (closed) return;
        connected = true;
        if (connectTimer !== undefined) clearTimeout(connectTimer);
        connectTimer = undefined;
        connectReject = undefined;
        resolve();
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    let permissionCeiling = false;
    let initialization: unknown;
    const initialize = async (
      method: string,
      params: Record<string, unknown>,
    ): Promise<unknown> => {
      if (method !== "daemon/initialize" || params.protocolVersion !== DAILY_PROTOCOL_VERSION)
        return call(method, params);
      let value: unknown;
      try {
        value = await call(method, { ...params, requestPermissionCeiling: true });
      } catch (error) {
        // Only a confirmed invalid opt-in request may fall back before initialization.
        if (!(error instanceof McpDaemonRpcError) || error.code !== -32602) throw error;
        return call(method, params);
      }
      const parsed = initializeCeilingResponseSchema.parse(value);
      const { permissionCeiling: feature, ...legacy } = parsed;
      permissionCeiling = feature?.version === 1;
      initialization = parsed;
      return legacy;
    };
    negotiated = await negotiateSessionProtocol(
      { call: initialize },
      () => connected && !closed,
      (error) => error instanceof McpDaemonRpcError && error.code === -32001,
      {
        isInvalidInitializeParams: (error) =>
          error instanceof McpDaemonRpcError && error.code === -32602,
      },
    );
    if (closed) throw new Error("MCP initialization owner closed");
    if (negotiated.protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION) {
      permissionCeiling = negotiated.supportsPermissionCeiling;
    }
    if (initialization !== undefined) negotiated = { ...negotiated, initialization };
    ready = true;
    const original = negotiated;
    return {
      negotiated: original,
      initialization: original.initialization,
      ...(hookConfigWarnings.size === 0
        ? {}
        : {
            hookConfigWarnings: Object.freeze({
              messages: Object.freeze([...hookConfigWarnings]),
              truncated: hookConfigWarningsTruncated,
            }),
          }),
      get supported() {
        return ready && !closed && original.supportsSubmission;
      },
      get supportsImageInput() {
        return original.supportsImageInput;
      },
      get supportsFileInput() {
        return original.supportsFileInput;
      },
      get supportsInit() {
        return original.supportsInit;
      },
      get supportsPermissionCeiling() {
        return ready && !closed && permissionCeiling;
      },
      get firstCloseFailure() {
        return firstCloseFailure;
      },
      get selectedSessionId() {
        return selectedSessionId;
      },
      get sessionScene() {
        return sessionScene;
      },
      openSelection: (requestSignal) => connectMcpDaemonAt(endpoint, requestSignal),
      call,
      observe,
      close,
      observeAccepted: (listener) =>
        observe((method, params) => {
          if (method === "session/taskAccepted") listener(params);
        }),
      isCurrent: () => ready && !closed,
      isNotSent: (error) => error instanceof McpDaemonTransportError && error.kind === "not_sent",
    };
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new McpDaemonInitializationError(
        error,
        closeError,
        () => physicalClose,
        () => firstCloseFailure,
      );
    }
    throw error;
  }
}
