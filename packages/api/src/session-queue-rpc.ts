import { createHash } from "node:crypto";
import type { DesktopTurnFactory } from "@codant/core/desktop/turn";
import { z } from "zod";
import type { ScoutRuntimeLike } from "./connection-types.js";
import type { SessionQueueCoordinator } from "./session-queue-coordinator.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import { SessionInputControls } from "./session-input-control.js";
import { SessionQueueQuery } from "./session-queue-query.js";
import { SessionQueueObservation } from "./session-queue-observation.js";
import { QueueMutationRejectedError } from "./session-queue-rejection.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import {
  INPUT_QUEUE_PROTOCOL_VERSION,
  INPUT_QUEUE_REJECTED_CODE,
  INPUT_QUEUE_PAGE_BYTES,
  sessionClaimInputControlParamsSchema,
  sessionQueueInputParamsSchema,
  sessionQueueTransferParamsSchema,
  sessionInputEditParamsSchema,
  sessionInputEditTransferParamsSchema,
  sessionQueueUploadOpenParamsSchema,
  sessionQueueUploadAppendParamsSchema,
  sessionQueueUploadCloseParamsSchema,
  sessionQueueUploadRecoveryParamsSchema,
  sessionQueueUploadRecoveryResponseSchema,
  sessionQueueRecoveryCapabilitySchema,
} from "./session-queue-protocol.js";
import type { QueueUploadTarget, QueuedInputBody } from "./session-queue-protocol.js";

interface SessionQueueRequestHost {
  readonly desktop?: (sessionId: string, submissionId: string) => DesktopTurnFactory | undefined;
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly queue: SessionQueueRuntime | undefined;
  readonly coordinator: SessionQueueCoordinator | undefined;
  readonly ownerId: string;
  readonly instanceId: string;
  readonly protocolVersion: string;
  readonly nonInteractive: boolean;
  readonly accepting: boolean;
  readonly stopping: boolean;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown, complete?: (error?: Error | null) => void): boolean;
  close(): void;
  fail(id: string | null, code: number, message: string, complete?: () => void): void;
  failOperation(id: string, error: unknown, complete?: () => void): void;
}

const mutationMethods = {
  "session/inputPause": "pause",
  "session/inputResume": "resume",
  "session/inputWithdraw": "withdraw",
  "session/inputMove": "move",
} as const;
const handled = new Set<string>([
  ...Object.keys(mutationMethods),
  "session/claimInputControl",
  "session/input",
  "session/inputEdit",
  "session/inputGet",
  "session/inputList",
  "session/inputSaved",
  "session/activity",
  "session/activityPermissions",
  "session/inputObserve",
  "session/inputUnobserve",
  "session/inputUpload/open",
  "session/inputUpload/append",
  "session/inputUpload/close",
  "session/inputRecovery/capabilities",
  "session/inputUpload/recover",
]);

/** One connection's original control capability; storage/execution remain daemon-owned. */
export class SessionQueueRequests {
  readonly #controls: SessionInputControls | undefined;
  readonly #query: SessionQueueQuery | undefined;
  readonly #observation: SessionQueueObservation | undefined;
  #disposed = false;
  #recoveryNegotiated = false;

  constructor(private readonly host: SessionQueueRequestHost) {
    const sessions = host.runtime?.sessions;
    const approvals = host.runtime?.approvals;
    if (
      !sessions?.inputSource ||
      !sessions.status ||
      !approvals ||
      !host.queue ||
      !host.coordinator
    )
      return;
    const inputSource = sessions.inputSource.bind(sessions);
    const status = sessions.status.bind(sessions);
    this.#controls = new SessionInputControls({
      ...(host.desktop === undefined ? {} : { desktop: host.desktop }),
      sessions: { inputSource, status },
      approvals,
      ownerId: host.ownerId,
      instanceId: host.instanceId,
      eligible: () =>
        !this.#disposed &&
        host.accepting &&
        !host.stopping &&
        host.protocolVersion === INPUT_QUEUE_PROTOCOL_VERSION &&
        !host.nonInteractive,
    });
    const assertAccess = (sessionId: string): void => {
      if (this.#disposed || !host.accepting || status(sessionId).sessionId !== sessionId)
        throw new Error("原会话访问能力不可用，请重新选择会话。");
    };
    this.#query = new SessionQueueQuery(host.queue, assertAccess);
    this.#observation = new SessionQueueObservation({
      queue: host.queue,
      sessions,
      assertAccess,
      send: (value, complete) => host.send(value, complete),
      close: () => host.close(),
    });
  }

  get supported(): boolean {
    return (
      this.#controls !== undefined &&
      this.#query !== undefined &&
      this.host.coordinator?.ready === true
    );
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    this.#observation?.dispose();
    this.#controls?.close();
    return this.#controls === undefined || this.host.coordinator === undefined
      ? Promise.resolve()
      : this.host.coordinator.disconnect(this.#controls);
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (!handled.has(method)) return false;
    const h = this.host;
    if (!h.accepting) return true;
    let release: () => void;
    try {
      if (h.queue === undefined) throw new Error("Original queue frame owner is unavailable");
      release = h.queue.frames.acquire();
    } catch {
      // No reservation means no additional response frame; reconnect and inspect the original ID.
      h.close();
      return true;
    }
    if (id.length > 256) {
      h.fail(null, -32600, "输入队列request id超过256字符。", release);
      return true;
    }
    if (h.protocolVersion !== INPUT_QUEUE_PROTOCOL_VERSION || !this.supported || this.#disposed) {
      h.fail(
        id,
        method === "session/inputRecovery/capabilities" || method === "session/inputUpload/recover"
          ? -32000
          : -32601,
        "完整输入队列尚不可用，请保留原稿与原操作ID。",
        release,
      );
      return true;
    }
    if (method === "session/activityPermissions" && !h.runtime?.sessions.permissionSnapshot) {
      h.fail(id, -32601, "原会话权限快照不可用。", release);
      return true;
    }
    h.run(
      async () => {
        const queue = h.queue,
          coordinator = h.coordinator,
          controls = this.#controls,
          query = this.#query;
        if (!queue || !coordinator || !controls || !query || this.#disposed || !h.accepting)
          throw new Error("原输入连接已不可用。");
        const envelope = (result: unknown) => ({ jsonrpc: "2.0", id, result });
        let result: unknown;
        let observed: ((error?: Error | null) => void) | undefined;
        if (method === "session/inputRecovery/capabilities") {
          z.strictObject({}).parse(params);
          result = sessionQueueRecoveryCapabilitySchema.parse({
            version: 1,
            instanceId: h.instanceId,
            method: "session/inputUpload/recover",
          });
          this.#recoveryNegotiated = true;
        } else if (method === "session/inputUpload/recover") {
          if (!this.#recoveryNegotiated) throw new Error("请先协商原上传恢复能力。");
          const input = sessionQueueUploadRecoveryParamsSchema.parse(params);
          if (input.instanceId !== h.instanceId)
            throw new Error("原上传不属于当前 daemon 实例；原稿保留。");
          result = sessionQueueUploadRecoveryResponseSchema.parse({
            version: 1,
            ...input,
            ...coordinator.recoverUpload(controls, input),
          });
        } else if (method === "session/inputGet") result = query.get(params);
        else if (method === "session/inputList") result = query.list(params, envelope);
        else if (method === "session/inputSaved") {
          if (this.#observation === undefined || h.stopping)
            throw new Error("The saved queue observation is unavailable");
          result = query.saved(params, this.#observation, h.instanceId);
        } else if (method === "session/activity") result = this.#observation?.activity(params);
        else if (method === "session/activityPermissions")
          result = this.#observation?.permissions(params);
        else if (method === "session/inputUnobserve") result = this.#observation?.unobserve(params);
        else if (method === "session/inputObserve") {
          const observation = this.#observation?.observe(params, query, envelope);
          if (!observation) throw new Error("原输入观察未装配。");
          result = observation.result;
          observed = observation.complete;
        } else if (method === "session/claimInputControl") {
          const grant = coordinator.claim(
            controls,
            sessionClaimInputControlParamsSchema.parse(params),
          );
          await coordinator.reconcileGuidance(controls, grant.sessionId);
          result = { sessionId: grant.sessionId, permissionCeiling: grant.permissionCeiling };
        } else if (Object.hasOwn(mutationMethods, method)) {
          result = await coordinator.manage(
            controls,
            mutationMethods[method as keyof typeof mutationMethods],
            params,
          );
        } else if (method === "session/input" || method === "session/inputEdit") {
          result = await this.#commit(method, params, controls, coordinator, queue);
        } else {
          result = this.#upload(method, params, controls, queue);
        }
        const value = envelope(result);
        if (Buffer.byteLength(JSON.stringify(value) + "\n") >= MAX_FRAME_BYTES)
          throw new Error("输入回执超过帧限制，请用原操作ID查询；原受理事实保持不变。");
        // Transfer only the small frame reservation. The original write callback owns its release.
        h.send(value, (error) => {
          release();
          observed?.(error);
        });
      },
      (error) => {
        if (error instanceof QueueMutationRejectedError)
          h.send(
            {
              jsonrpc: "2.0",
              id,
              error: { code: INPUT_QUEUE_REJECTED_CODE, message: error.message, data: error.data },
            },
            release,
          );
        else if (error instanceof z.ZodError)
          h.fail(id, -32602, "输入队列参数无效，原操作事实未被覆盖。", release);
        else h.failOperation(id, error, release);
      },
    );
    return true;
  }

  async #commit(
    method: string,
    params: unknown,
    controls: SessionInputControls,
    coordinator: SessionQueueCoordinator,
    queue: SessionQueueRuntime,
  ): Promise<unknown> {
    let target: QueueUploadTarget,
      body: QueuedInputBody | undefined,
      transferId: string | undefined;
    if (method === "session/input") {
      const input = z
        .union([sessionQueueInputParamsSchema, sessionQueueTransferParamsSchema])
        .parse(params);
      target = { kind: "submit", command: input.command };
      if ("body" in input) body = input.body;
      else transferId = input.transferId;
    } else {
      const input = z
        .union([sessionInputEditParamsSchema, sessionInputEditTransferParamsSchema])
        .parse(params);
      target = {
        kind: "edit",
        sessionId: input.sessionId,
        inputId: input.inputId,
        operationId: input.operationId,
        expectedRevision: input.expectedRevision,
        expectedQueueVersion: input.expectedQueueVersion,
        submissionId: input.submissionId,
      };
      if ("body" in input) body = input.body;
      else transferId = input.transferId;
    }
    const command = target.kind === "submit" ? target.command : target;
    controls.get(command.sessionId);
    queue.assertAccepting();
    if (body !== undefined) this.#directBody(queue, target, body);
    else if (transferId !== command.operationId)
      throw new Error("上传ID不属于原输入操作，未另建输入。");
    // Transport names are not role credentials. Current IPC has no verified client label.
    return coordinator.commitUpload(controls, target, "unknown");
  }

  #directBody(queue: SessionQueueRuntime, target: QueueUploadTarget, body: QueuedInputBody): void {
    const bytes = Buffer.from(JSON.stringify(body), "utf8");
    if (bytes.byteLength >= MAX_FRAME_BYTES) throw new Error("完整正文请使用分片上传，原稿保留。");
    const uploads = queue.admission.uploads;
    const sessionId = target.kind === "submit" ? target.command.sessionId : target.sessionId;
    uploads.expire();
    const original = uploads.open(sessionId, {
      target,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    for (
      let offset = original.offset;
      offset < bytes.byteLength;
      offset += INPUT_QUEUE_PAGE_BYTES
    ) {
      uploads.append(target.kind === "submit" ? target.command.sessionId : target.sessionId, {
        transferId: original.transferId,
        offset,
        dataB64: bytes
          .subarray(offset, Math.min(bytes.byteLength, offset + INPUT_QUEUE_PAGE_BYTES))
          .toString("base64"),
      });
    }
  }

  #upload(
    method: string,
    params: unknown,
    controls: SessionInputControls,
    queue: SessionQueueRuntime,
  ): unknown {
    queue.assertAccepting();
    const uploads = queue.admission.uploads;
    if (method === "session/inputUpload/open") {
      const input = sessionQueueUploadOpenParamsSchema.parse(params);
      controls.get(
        input.target.kind === "submit" ? input.target.command.sessionId : input.target.sessionId,
      );
      uploads.expire();
      return uploads.open(
        input.target.kind === "submit" ? input.target.command.sessionId : input.target.sessionId,
        input,
      );
    }
    const input =
      method === "session/inputUpload/append"
        ? sessionQueueUploadAppendParamsSchema.parse(params)
        : sessionQueueUploadCloseParamsSchema.parse(params);
    const sessionId = uploads.sessionForTransfer(input.transferId);
    controls.get(sessionId);
    if (method === "session/inputUpload/append") return uploads.append(sessionId, input);
    uploads.close(sessionId, input.transferId);
    return { ok: true };
  }
}
