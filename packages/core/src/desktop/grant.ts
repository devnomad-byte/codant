import { randomUUID } from "node:crypto";
import type { PheromoneBus } from "../bus/bus.js";
import type { ExecutionLease } from "../ant/execution-lease.js";
import {
  desktopActionOutcomeSchema,
  desktopGrantRequestSchema,
  desktopTargetSchema,
  desktopTargetSupports,
} from "./grant-schema.js";
import type {
  DesktopActionOutcome,
  DesktopCapability,
  DesktopGrantReason,
  DesktopGrantRequest,
  DesktopGrantStatus,
  DesktopTarget,
} from "./grant-schema.js";

/** Supplied only by the original native owner, never decoded from an ACK or RPC. */
export interface DesktopGrantResource {
  assertTarget(id: string, revision: number): void;
  assertActionSettled(actionId: string): void;
  stop(): void;
  drain(): Promise<void>;
  assertSettled(): void;
}

/** The host's original session supervisor supplies this identity after real admission/claim. */
export interface DesktopTurnSubject {
  readonly connection: object;
  readonly sessionId: string;
  readonly submissionId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly execution: ExecutionLease;
}

export interface DesktopGrantConfirmation {
  readonly grantId: string;
  readonly request: DesktopGrantRequest;
  readonly targets: readonly DesktopTarget[];
}
export interface DesktopTurnBinding {
  readonly taskId: string;
  readonly generation: number;
}
export interface DesktopActionTicket {
  readonly actionId: string;
  readonly signal: AbortSignal;
  readonly outcome: DesktopActionOutcome | null;
  dispatch(send: () => void): void;
  record(outcome: DesktopActionOutcome): void;
  canDeliver(): boolean;
  release(): void;
}

interface BoundTurn {
  readonly token: DesktopTurnBinding;
  readonly subject: DesktopTurnSubject;
  readonly onAbort: () => void;
}
interface Action {
  readonly id: string;
  readonly turn: BoundTurn;
  readonly capability: DesktopCapability;
  readonly target: DesktopTarget;
  dispatched: boolean;
  outcome: DesktopActionOutcome | null;
  released: boolean;
}
interface Grant {
  readonly confirmation: DesktopGrantConfirmation;
  readonly resource: DesktopGrantResource;
  readonly controller: AbortController;
  deadline: number;
  expiresAtMs: number;
  state: "selecting" | "active" | "closing" | "closed";
  reason: DesktopGrantReason | null;
  turn: BoundTurn | undefined;
  action: Action | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  closing: Promise<void> | undefined;
}

/** One connection/session owns grants. ExecutionLease remains the sole task/renewal authority. */
export class DesktopGrantOwner {
  #grant: Grant | undefined;
  #disposed = false;

  constructor(
    private readonly host: {
      readonly connection: object;
      readonly sessionId: string;
      readonly bus: PheromoneBus;
      assertCurrent(): void;
      /** Must check the original MAIN turn, submission and entry.execution object, not just IDs. */
      assertTurn(subject: DesktopTurnSubject): void;
    },
  ) {}

  prepare(
    input: unknown,
    selected: readonly DesktopTarget[],
    resource: DesktopGrantResource,
  ): DesktopGrantConfirmation {
    this.host.assertCurrent();
    if (this.#disposed || (this.#grant !== undefined && this.#grant.state !== "closed"))
      throw new Error("原宿主授权或资源尚未关闭，不能替换。");
    const request = desktopGrantRequestSchema.parse(input);
    if (selected.length > 5) throw new Error("宿主授权目标超过上限。");
    const targets = selected.map((target) => Object.freeze(desktopTargetSchema.parse(target)));
    if (new Set(targets.map((target) => target.id)).size !== targets.length)
      throw new Error("宿主目标身份重复。");
    for (const permission of request.permissions) {
      const target = targets.find((candidate) => candidate.id === permission.targetId);
      if (target === undefined || !desktopTargetSupports(permission.capability, target))
        throw new Error("能力与原目标范围不匹配。");
      resource.assertTarget(target.id, target.revision);
      Object.freeze(permission);
    }
    if (
      targets.some(
        (target) => !request.permissions.some((permission) => permission.targetId === target.id),
      )
    )
      throw new Error("授权不包含未选择能力的额外目标。");
    Object.freeze(request.permissions);
    const confirmation = Object.freeze({
      grantId: randomUUID(),
      request: Object.freeze(request),
      targets: Object.freeze(targets),
    });
    const grant: Grant = {
      confirmation,
      resource,
      controller: new AbortController(),
      deadline: performance.now() + 120_000,
      expiresAtMs: Date.now() + 120_000,
      state: "selecting",
      reason: null,
      turn: undefined,
      action: undefined,
      timer: undefined,
      closing: undefined,
    };
    this.#grant = grant;
    this.#arm(grant);
    return confirmation;
  }

  /** Only the actual host confirmation callback calls this with the ORIGINAL prepare object. */
  confirm(confirmation: DesktopGrantConfirmation): void {
    const grant = this.#original();
    this.#checkTime(grant);
    this.host.assertCurrent();
    if (grant.state !== "selecting" || grant.confirmation !== confirmation)
      throw new Error("宿主确认不属于原待授权请求。");
    for (const target of confirmation.targets) this.#target(grant, target);
    grant.state = "active";
    const duration = confirmation.request.durationSeconds * 1000;
    grant.deadline = performance.now() + duration;
    grant.expiresAtMs = Date.now() + duration;
    this.#arm(grant);
  }

  bindTurn(input: DesktopTurnSubject): DesktopTurnBinding {
    const grant = this.#original();
    this.#active(grant);
    const subject = Object.freeze({ ...input });
    this.#subject(subject);
    if (
      grant.confirmation.request.scope === "turn" &&
      grant.confirmation.request.submissionId !== subject.submissionId
    )
      throw new Error("授权仅属于原待发 submission。");
    if (grant.turn !== undefined) {
      if (
        grant.turn.subject.execution === subject.execution &&
        grant.turn.subject.submissionId === subject.submissionId
      )
        return grant.turn.token;
      throw new Error("原主任务尚未结束，不能转移宿主授权。");
    }
    if (grant.action !== undefined) throw new Error("原宿主动作尚未物理关闭。");
    const token = Object.freeze({ taskId: subject.taskId, generation: subject.generation });
    const onAbort = () => {
      if (grant.state === "closed") return;
      if (grant.action !== undefined || grant.confirmation.request.scope === "turn")
        this.#revoke(grant, "execution-ended");
      else this.#unbind(grant);
    };
    grant.turn = { token, subject, onAbort };
    subject.execution.signal.addEventListener("abort", onAbort, { once: true });
    return token;
  }

  finishTurn(binding: DesktopTurnBinding): void {
    const grant = this.#original();
    if (grant.turn?.token !== binding) throw new Error("不是原宿主任务绑定。");
    if (grant.confirmation.request.scope === "turn" || grant.action !== undefined)
      this.#revoke(grant, "turn-ended");
    this.#unbind(grant);
  }

  begin(
    binding: DesktopTurnBinding,
    capability: DesktopCapability,
    targetId: string,
  ): DesktopActionTicket {
    const grant = this.#original();
    this.#active(grant);
    const turn = grant.turn;
    if (turn === undefined || turn.token !== binding)
      throw new Error("宿主动作未绑定原实际主任务。");
    this.#subject(turn.subject);
    if (grant.action !== undefined) throw new Error("原宿主动作尚未结算或关闭，拒绝并发派发。");
    const permission = grant.confirmation.request.permissions.find(
      (item) => item.capability === capability && item.targetId === targetId,
    );
    const target = grant.confirmation.targets.find((item) => item.id === permission?.targetId);
    if (target === undefined) throw new Error("原宿主授权不含该能力与目标。");
    this.#target(grant, target);
    const action: Action = {
      id: randomUUID(),
      turn,
      capability,
      target,
      dispatched: false,
      outcome: null,
      released: false,
    };
    grant.action = action;
    const owner = this;
    const original = (received: DesktopActionTicket) => {
      if (received !== ticket) throw new Error("不是原宿主动作票据。");
    };
    const ticket: DesktopActionTicket = {
      actionId: action.id,
      signal: AbortSignal.any([grant.controller.signal, turn.subject.execution.signal]),
      get outcome() {
        return action.outcome;
      },
      dispatch(send: () => void) {
        original(this);
        owner.#action(grant, action);
        if (action.dispatched || action.outcome !== null) throw new Error("原动作不能重复派发。");
        action.dispatched = true;
        try {
          send();
        } catch (error) {
          action.outcome = "unknown";
          throw error;
        }
      },
      record(outcome: DesktopActionOutcome) {
        original(this);
        if (action.released) throw new Error("原动作已关闭，不能补写其它结果。");
        const parsed = desktopActionOutcomeSchema.parse(outcome);
        if (!action.dispatched && parsed !== "rejected")
          throw new Error("未派发动作不能记录已受理结果。");
        if (action.outcome !== null && action.outcome !== parsed)
          throw new Error("原动作结果不能被覆盖。");
        action.outcome = parsed;
      },
      canDeliver() {
        original(this);
        if (action.outcome !== "accepted") return false;
        try {
          owner.#active(grant);
          if (grant.turn !== action.turn) return false;
          owner.#subject(action.turn.subject);
          owner.#target(grant, action.target);
          return true;
        } catch {
          return false;
        }
      },
      release() {
        original(this);
        if (action.released) return;
        if (action.outcome === null) throw new Error("原动作尚无结算事实。");
        grant.resource.assertActionSettled(action.id);
        action.released = true;
        if (grant.action === action) grant.action = undefined;
      },
    };
    return Object.freeze(ticket);
  }

  revoke(reason: DesktopGrantReason = "revoked"): void {
    if (this.#grant !== undefined) this.#revoke(this.#grant, reason);
  }

  /** Disconnect permanently seals this connection owner, but retains original close for retries. */
  dispose(): Promise<void> {
    this.#disposed = true;
    this.revoke("disconnected");
    return this.close();
  }

  close(): Promise<void> {
    const grant = this.#grant;
    if (grant === undefined || grant.state === "closed") return Promise.resolve();
    if (grant.closing !== undefined) return grant.closing;
    this.#revoke(grant, grant.reason ?? "revoked");
    const close = (async () => {
      grant.resource.stop();
      await grant.resource.drain();
      grant.resource.assertSettled();
      if (grant.action !== undefined) {
        grant.resource.assertActionSettled(grant.action.id);
        grant.action.outcome ??= grant.action.dispatched ? "unknown" : "rejected";
        grant.action.released = true;
      }
      this.#unbind(grant);
      grant.state = "closed";
    })();
    grant.closing = close;
    void close.catch(() => {
      if (grant.closing === close) grant.closing = undefined;
    });
    return close;
  }

  get hasActiveWork(): boolean {
    return this.#grant !== undefined && this.#grant.state !== "closed";
  }

  get status(): DesktopGrantStatus {
    const grant = this.#grant;
    if (grant === undefined)
      return {
        grantId: null,
        state: "idle",
        reason: null,
        expiresAt: null,
        remainingSeconds: 0,
        permissions: [],
        targets: [],
        inFlight: null,
      };
    this.#checkTime(grant);
    const action = grant.action;
    return {
      grantId: grant.confirmation.grantId,
      state: grant.state,
      reason: grant.reason,
      expiresAt: Math.floor(grant.expiresAtMs / 1000),
      remainingSeconds:
        grant.state === "active"
          ? Math.max(
              0,
              Math.ceil(
                Math.min(grant.deadline - performance.now(), grant.expiresAtMs - Date.now()) / 1000,
              ),
            )
          : 0,
      permissions: grant.confirmation.request.permissions.map((item) => ({ ...item })),
      targets: grant.confirmation.targets.map((target) => ({ ...target })),
      inFlight:
        action === undefined || action.released
          ? null
          : { actionId: action.id, dispatched: action.dispatched, outcome: action.outcome },
    };
  }

  #original(): Grant {
    if (this.#grant === undefined) throw new Error("没有原宿主授权请求。");
    return this.#grant;
  }
  #subject(subject: DesktopTurnSubject): void {
    if (subject.connection !== this.host.connection || subject.sessionId !== this.host.sessionId)
      throw new Error("宿主授权不能跨连接或会话。");
    subject.execution.assertFor(this.host.bus, subject.taskId, subject.agentId, subject.generation);
    this.host.assertTurn(subject);
  }
  #active(grant: Grant): void {
    this.#checkTime(grant);
    this.host.assertCurrent();
    if (this.#disposed || this.#grant !== grant || grant.state !== "active")
      throw new Error("宿主授权未确认、已撤销或已到期。");
  }
  #action(grant: Grant, action: Action): void {
    this.#active(grant);
    if (grant.action !== action || action.released || grant.turn !== action.turn)
      throw new Error("不是原在途宿主动作。");
    this.#subject(action.turn.subject);
    this.#target(grant, action.target);
    this.#active(grant);
  }
  #target(grant: Grant, target: DesktopTarget): void {
    try {
      grant.resource.assertTarget(target.id, target.revision);
    } catch (error) {
      this.#revoke(grant, "target-changed");
      throw error;
    }
  }
  #checkTime(grant: Grant): void {
    if (
      (grant.state === "selecting" || grant.state === "active") &&
      (performance.now() >= grant.deadline || Date.now() >= grant.expiresAtMs)
    )
      this.#revoke(grant, "expired");
  }
  #arm(grant: Grant): void {
    if (grant.timer !== undefined) clearTimeout(grant.timer);
    grant.timer = setTimeout(
      () => {
        this.#checkTime(grant);
        if (grant.state === "selecting" || grant.state === "active") this.#arm(grant);
      },
      Math.max(1, Math.ceil(grant.deadline - performance.now())),
    );
    grant.timer.unref?.();
  }
  #unbind(grant: Grant): void {
    const turn = grant.turn;
    if (turn !== undefined)
      turn.subject.execution.signal.removeEventListener("abort", turn.onAbort);
    grant.turn = undefined;
  }
  #revoke(grant: Grant, reason: DesktopGrantReason): void {
    if (grant.state === "closed") return;
    grant.state = "closing";
    grant.reason ??= reason;
    if (grant.timer !== undefined) clearTimeout(grant.timer);
    grant.timer = undefined;
    grant.controller.abort(new Error("宿主授权已停止：" + grant.reason));
    // Revocation always seals admission; a failed synchronous stop retains this original owner.
    try {
      grant.resource.stop();
    } catch {
      /* close() retries the original stop and propagates failures. */
    }
  }
}
