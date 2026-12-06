import { ExecArtifactSelectionError } from "@codant/core/ant";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import { HUNT_PROTOCOL_VERSION } from "./protocol.js";
import { NETWORK_PROTOCOL_VERSION } from "./network-protocol.js";
import { IMAGE_PROTOCOL_VERSION } from "./session-input-protocol.js";
import {
  EXEC_PROTOCOL_VERSION,
  EXEC_CHECK_CAPABILITY,
  execCheckCapabilityParamsSchema,
  execRunParamsSchema,
  execResultReadParamsSchema,
  execResultCloseParamsSchema,
  execStatusParamsSchema,
  execCancelParamsSchema,
  execResultSchema,
  execEventNotificationSchema,
  execEventV13NotificationSchema,
  execStatusResponseSchema,
  execCancelResponseSchema,
} from "./exec-protocol.js";
import { freezeSessionEventWire } from "./session-event-protocol.js";
import type { SessionEventWire } from "./session-event-protocol.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { ExecModelSelectionError } from "./exec-runtime.js";
import type { ExecRuntime } from "./exec-runtime.js";
import type { ExecTransferPool } from "./exec-transfer.js";
import type { ExecResult } from "./exec-protocol.js";

interface ExecRequestHost {
  readonly runtime: ExecRuntime | undefined;
  readonly pool: ExecTransferPool | undefined;
  readonly ownerId: string;
  readonly protocolVersion: string;
  readonly permissionCeilingEnabled?: boolean;
  readonly supportsSearchStatusEvents?: boolean;
  readonly alive: boolean;
  backlogged(): boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown, data?: unknown): void;
}

/** Presentation only: complete acquired answers stay on the owned reply transfer. */
function boundedEvent(
  event: SessionEventWire,
  protocolVersion: string,
): Omit<SessionEventWire, "reply"> {
  const { reply: _reply, ...projected } = event;
  void _reply;
  for (const name of ["sessionId", "turnId", "antId"] as const) {
    if (projected[name] !== undefined && projected[name].length > 256)
      throw new Error("exec event identity exceeds the protocol frame budget");
  }
  if (
    protocolVersion === DAILY_PROTOCOL_VERSION &&
    projected.type === "plan/updated" &&
    projected.planIdentity !== undefined
  )
    return projected;
  if (projected.delta !== undefined) projected.delta = projected.delta.slice(0, 2048);
  for (const name of [
    "tool",
    "summary",
    "preview",
    "error",
    "summaryPreview",
    "query",
    "planExplanation",
  ] as const) {
    if (projected[name] !== undefined) projected[name] = projected[name].slice(0, 256);
  }
  if (projected.plan !== undefined)
    projected.plan = projected.plan
      .slice(0, 10)
      .map((step) => ({ ...step, step: step.step.slice(0, 128) }));
  return projected;
}

/** One connection owns its transfers; original daemon owners keep accepted work. */
export class ExecRequests {
  #disposed = false;
  #running = false;
  constructor(private readonly host: ExecRequestHost) {}

  get supported(): boolean {
    return this.host.runtime !== undefined && this.host.pool !== undefined;
  }

  get permissionCeilingSupported(): boolean {
    return (
      this.host.protocolVersion === DAILY_PROTOCOL_VERSION &&
      this.supported &&
      this.host.runtime?.supportsPermissionCeiling === true
    );
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.host.pool?.disconnect(this.host.ownerId);
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (!method.startsWith("exec/")) return false;
    const runtime = this.host.runtime,
      pool = this.host.pool;
    if (
      runtime === undefined ||
      pool === undefined ||
      ![
        EXEC_PROTOCOL_VERSION,
        IMAGE_PROTOCOL_VERSION,
        NETWORK_PROTOCOL_VERSION,
        HUNT_PROTOCOL_VERSION,
        DAILY_PROTOCOL_VERSION,
      ].includes(this.host.protocolVersion) ||
      this.#disposed
    ) {
      this.host.fail(id, -32601, "Complete headless execution is unavailable on this connection");
      return true;
    }
    if (id.length > 256) {
      this.host.fail(null, -32600, "exec request id exceeds 256 characters");
      return true;
    }
    const owner = this.host.ownerId;
    try {
      if (method === EXEC_CHECK_CAPABILITY) {
        execCheckCapabilityParamsSchema.parse(params);
        this.respond(id, { artifact: true });
      } else if (method === "exec/input/open") {
        if (this.#running) throw new Error("An accepted exec already owns this connection");
        this.respond(
          id,
          pool.open(
            owner,
            params,
            this.host.permissionCeilingEnabled === true && this.permissionCeilingSupported,
          ),
        );
      } else if (method === "exec/input/append") {
        this.respond(id, pool.append(owner, params));
      } else if (method === "exec/result/read") {
        const input = execResultReadParamsSchema.parse(params);
        this.respond(id, pool.read(owner, input.token, input.offset));
      } else if (method === "exec/result/close") {
        const input = execResultCloseParamsSchema.parse(params);
        this.respond(id, pool.closeReply(owner, input.token));
      } else if (method === "exec/status") {
        const input = execStatusParamsSchema.parse(params);
        this.respond(id, execStatusResponseSchema.parse(runtime.status(input.submissionId)));
      } else if (method === "exec/cancel") {
        const input = execCancelParamsSchema.parse(params);
        this.host.run(
          async () => {
            this.respond(
              id,
              execCancelResponseSchema.parse(
                await runtime.cancel(input.submissionId, input.reason),
              ),
            );
          },
          (error) => this.host.failOperation(id, error, { submissionId: input.submissionId }),
        );
      } else if (method === "exec/run") {
        const input = execRunParamsSchema.parse(params);
        if (this.#running) throw new Error("This connection already owns an exec request");
        const transfer = pool.take(
          owner,
          input.transferId,
          this.host.permissionCeilingEnabled === true && this.permissionCeilingSupported,
        );
        const protocolVersion = this.host.protocolVersion;
        const supportsSearchStatusEvents = this.host.supportsSearchStatusEvents === true;
        const prepared = new WeakMap<SessionEventWire, object>();
        const prepareEvent = (event: SessionEventWire): object => {
          const schema =
            protocolVersion === DAILY_PROTOCOL_VERSION
              ? execEventV13NotificationSchema
              : execEventNotificationSchema;
          const wire = schema.parse({
            submissionId: transfer.request.submissionId,
            event: boundedEvent(event, protocolVersion),
          });
          const params = Object.freeze({ ...wire, event: freezeSessionEventWire(wire.event) });
          const envelope = Object.freeze({ jsonrpc: "2.0", method: "exec/event", params });
          if (Buffer.byteLength(JSON.stringify(envelope) + "\n", "utf8") > MAX_FRAME_BYTES)
            throw new Error("计划完整exec通知超过64KiB，请缩短清单或说明");
          prepared.set(event, envelope);
          return envelope;
        };
        this.#running = true;
        this.host.run(
          async () => {
            try {
              const outcome = await runtime.run(transfer.request, {
                onAccepted: (receipt) => {
                  this.host.send({ jsonrpc: "2.0", method: "exec/taskAccepted", params: receipt });
                },
                protocolVersion,
                supportsSearchStatusEvents,
                preflightEvent: (event) => {
                  prepareEvent(event);
                },
                onEvent: (event) => {
                  const envelope = prepared.get(event) ?? prepareEvent(event);
                  prepared.delete(event);
                  this.host.send(envelope);
                },
                alive: () => !this.#disposed && this.host.alive,
                backlogged: () => this.host.backlogged(),
              });
              let result = {
                ...outcome.result,
                reply: null,
              } as ExecResult;
              if (!this.#disposed && this.host.alive) {
                if (outcome.reply !== undefined) {
                  try {
                    result.reply = pool.retain(
                      owner,
                      transfer.replyToken,
                      result.receipt.taskId,
                      outcome.reply,
                    );
                  } catch (error) {
                    result = {
                      ...result,
                      status: "unconfirmed",
                      error: String(error).slice(0, 4096),
                    };
                  }
                } else pool.closeReply(owner, transfer.replyToken);
                this.respond(id, execResultSchema.parse(result));
              }
            } finally {
              this.#running = false;
            }
          },
          (error) => {
            pool.disconnect(owner);
            const submissionId = transfer.request.submissionId;
            if (error instanceof ExecModelSelectionError)
              this.host.failOperation(id, error, { submissionId, stage: "model-selection" });
            else
              this.host.failOperation(id, error, {
                submissionId,
                ...(error instanceof ExecArtifactSelectionError
                  ? { stage: "check-selection" }
                  : {}),
              });
          },
        );
      } else this.host.fail(id, -32601, "Unknown exec method");
    } catch (error) {
      this.host.failOperation(id, error);
    }
    return true;
  }

  private respond(id: string, result: unknown): void {
    this.host.send({ jsonrpc: "2.0", id, result });
  }
}
