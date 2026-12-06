import type { z } from "zod";
import type { DesktopTurnFactory } from "@codant/core/desktop/turn";
import { constrainPermissionMode } from "@codant/core/ant";
import type { PermissionMode, SessionManager } from "@codant/core/ant";

import type { ScoutApprovals } from "./scout-approvals.js";
import { queueInputOriginSchema } from "./session-queue-facts.js";
import type { QueueInputOrigin } from "./session-queue-facts.js";
import { sessionClaimInputControlParamsSchema } from "./session-queue-protocol.js";

/** Internal authority only. RPC replies expose sessionId and permissionCeiling, never this grant. */
export interface SessionInputControlGrant {
  readonly instanceId: string;
  readonly ownerId: string;
  readonly sessionId: string;
  readonly origin: Readonly<QueueInputOrigin>;
  readonly permissionCeiling: PermissionMode;
}

interface SessionInputControlDependencies {
  readonly desktop?: (sessionId: string, submissionId: string) => DesktopTurnFactory | undefined;
  readonly sessions: Pick<SessionManager, "inputSource" | "status">;
  readonly approvals: ScoutApprovals;
  readonly ownerId: string;
  readonly instanceId: string;
  /** Original connection: initialized .14, explicitly interactive, live and not stopping. */
  readonly eligible: () => boolean;
}

// Management permits an unconfirmed entity. Dispatch separately requires assertSameQueueOrigin.
function sameSource(left: QueueInputOrigin, right: QueueInputOrigin): boolean {
  return (
    left.version === right.version &&
    (["sessionId", "path", "physical", "key", "entity"] as const).every(
      (field) => left.source[field] === right.source[field],
    )
  );
}

/** Per-connection RAM authority; original object identity prevents copying or transferring grants. */
export class SessionInputControls {
  readonly #deps: Readonly<SessionInputControlDependencies>;
  readonly #grants = new Map<string, SessionInputControlGrant>();
  #closed = false;

  constructor(deps: SessionInputControlDependencies) {
    this.#deps = Object.freeze({ ...deps });
  }

  #assertOwner(): void {
    if (this.#closed || !this.#deps.eligible())
      throw new Error("当前连接没有交互输入控制资格，请在交互入口重新连接。");
    this.#deps.approvals.assertInteractiveOwner(this.#deps.ownerId);
  }

  #live(sessionId: string): { origin: QueueInputOrigin; permissionMode: PermissionMode } {
    const status = this.#deps.sessions.status(sessionId);
    const origin = queueInputOriginSchema.parse({
      version: 1,
      source: this.#deps.sessions.inputSource(sessionId),
    });
    if (status.sessionId !== sessionId || origin.source.sessionId !== sessionId)
      throw new Error("输入控制来源不属于原会话。");
    Object.freeze(origin.source);
    return { origin: Object.freeze(origin), permissionMode: status.permissionMode };
  }

  claim(params: z.infer<typeof sessionClaimInputControlParamsSchema>): SessionInputControlGrant {
    this.#assertOwner();
    const input = sessionClaimInputControlParamsSchema.parse(params);
    const live = this.#live(input.sessionId);
    const previous = this.#grants.get(input.sessionId);
    const permissionCeiling = constrainPermissionMode(
      constrainPermissionMode(input.permissionCeiling, live.permissionMode),
      previous?.permissionCeiling,
    );
    if (
      previous !== undefined &&
      previous.permissionCeiling === permissionCeiling &&
      sameSource(previous.origin, live.origin)
    )
      return previous;
    const grant: SessionInputControlGrant = Object.freeze({
      instanceId: this.#deps.instanceId,
      ownerId: this.#deps.ownerId,
      sessionId: input.sessionId,
      origin: live.origin,
      permissionCeiling,
    });
    this.#grants.set(input.sessionId, grant);
    return grant;
  }

  get(sessionId: string): SessionInputControlGrant {
    this.#assertOwner();
    const grant = this.#grants.get(sessionId);
    if (grant === undefined) throw new Error("当前连接尚未申请此会话的输入控制权。");
    this.assert(grant);
    return grant;
  }
  /** Host-only closure of the same connection; never copied into the queue journal. */
  desktop(grant: SessionInputControlGrant, submissionId: string): DesktopTurnFactory | undefined {
    this.assert(grant);
    return this.#deps.desktop?.(grant.sessionId, submissionId);
  }

  /** Returns the current bound; callers must reject a prepared fingerprint that exceeds it. */
  assert(grant: SessionInputControlGrant, inputCeiling?: PermissionMode): PermissionMode {
    this.#assertOwner();
    return this.#bound(grant, inputCeiling);
  }

  /** Issued in the sender's ALS; invoked by the original Task without switching its authority. */
  captureSteerCheck(
    grant: SessionInputControlGrant,
    taskCeiling: PermissionMode,
    inputCeiling?: PermissionMode,
  ): () => void {
    this.#assertOwner();
    const originalOwner = this.#deps.approvals.captureInteractiveOwnerCheck(this.#deps.ownerId);
    const check = (): void => {
      originalOwner();
      if (this.#closed || !this.#deps.eligible())
        throw new Error("原指导连接已失效，保存的输入未采用。");
      const effective = this.#bound(grant, inputCeiling);
      if (
        grant.origin.source.entity === undefined ||
        constrainPermissionMode(taskCeiling, effective) !== taskCeiling
      )
        throw new Error("原指导来源未确认或权限不足以指导当前任务，输入未采用。");
    };
    check();
    return check;
  }

  #bound(grant: SessionInputControlGrant, inputCeiling?: PermissionMode): PermissionMode {
    if (
      this.#grants.get(grant.sessionId) !== grant ||
      grant.instanceId !== this.#deps.instanceId ||
      grant.ownerId !== this.#deps.ownerId
    )
      throw new Error("原输入控制权已失效，请重新确认会话控制权。");
    const live = this.#live(grant.sessionId);
    if (!sameSource(grant.origin, live.origin))
      throw new Error("原会话来源已变化，请重新确认输入控制权。");
    return constrainPermissionMode(
      constrainPermissionMode(grant.permissionCeiling, live.permissionMode),
      inputCeiling,
    );
  }

  close(): void {
    this.#closed = true;
    this.#grants.clear();
  }
}
