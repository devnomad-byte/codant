import { randomUUID } from "node:crypto";
import type { PheromoneBus } from "@codant/core/bus";
import { DesktopGrantOwner } from "@codant/core/desktop/grant";
import type {
  DesktopTurnSubject,
  DesktopGrantConfirmation,
  DesktopTurnBinding,
} from "@codant/core/desktop/grant";
import type { DesktopActionReply } from "@codant/core/desktop/action-protocol";
import { DesktopNativeHost } from "@codant/core/desktop/native-host";
import type { DesktopTarget, DesktopGrantRequest } from "@codant/core/desktop/grant-schema";
import type {
  DesktopTurnContext,
  DesktopTurnFactory,
  DesktopTurnTools,
} from "@codant/core/desktop/turn";
import { desktopActionRequirement, desktopActionSchema } from "@codant/core/desktop/action-schema";
import { issueDesktopToolReceipt } from "@codant/core/desktop/tool-receipt";
import type { DesktopTargetsParams, DesktopAccessStatus } from "./desktop-protocol.js";

interface AccessHost {
  readonly connection: object;
  readonly sessionId: string;
  readonly bus: PheromoneBus;
  /** Captured original interactive approval owner plus original session object. */
  assertCurrent(): void;
  changed(): void;
}

/** One original connection/session. Neither persisted queue data nor RPC identity creates authority. */
export class DesktopAccess {
  readonly id = randomUUID();
  readonly #native = new DesktopNativeHost();
  readonly #cancel = new AbortController();
  readonly #selected = new Map<string, DesktopTarget>();
  readonly #owner: DesktopGrantOwner;
  #confirmation: DesktopGrantConfirmation | undefined;
  #turn: DesktopTurnContext | undefined;
  #pending: Promise<unknown> | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(readonly host: AccessHost) {
    this.#owner = new DesktopGrantOwner({
      ...host,
      assertCurrent: () => this.#assertCurrent(),
      assertTurn: (subject) => this.#assertTurn(subject),
    });
  }

  #assertCurrent(): void {
    this.#cancel.signal.throwIfAborted();
    this.host.assertCurrent();
  }
  #assertTurn(subject: DesktopTurnSubject): void {
    const turn = this.#turn;
    if (
      turn === undefined ||
      subject.execution !== turn.execution ||
      subject.submissionId !== turn.submissionId ||
      subject.agentId !== turn.agentId ||
      subject.taskId !== turn.taskId ||
      subject.generation !== turn.generation
    )
      throw new Error("宿主动作不是原实际主任务。");
    turn.assertCurrent();
  }

  get hasActiveWork(): boolean {
    return this.#native.hasOwner || this.#pending !== undefined || this.#owner.hasActiveWork;
  }
  status(connection: object): DesktopAccessStatus {
    const grant = this.#owner.status;
    return {
      sessionId: this.host.sessionId,
      accessId: this.id,
      owned: connection === this.host.connection,
      grant:
        grant.state === "idle" && this.#cancel.signal.aborted && this.hasActiveWork
          ? { ...grant, state: "closing", reason: "revoked" }
          : grant,
    };
  }

  #run<T>(operation: () => Promise<T>): Promise<T> {
    this.#assertCurrent();
    if (this.#closed || this.#pending !== undefined || this.#closing !== undefined)
      return Promise.reject(new Error("原宿主入口在途或关闭未确认。"));
    const pending = Promise.resolve().then(operation);
    this.#pending = pending;
    const clear = (): void => {
      if (this.#pending === pending) this.#pending = undefined;
    };
    void pending.then(clear, clear);
    return pending;
  }

  targets(input: DesktopTargetsParams): Promise<{
    sessionId: string;
    targets: DesktopTarget[];
    truncated: boolean;
    selected: boolean;
  }> {
    return this.#run(async () => {
      this.#assertCurrent();
      if (input.sessionId !== this.host.sessionId || this.#confirmation !== undefined)
        throw new Error("请先撤销原授权，再选择新的宿主范围。");
      const reply = await this.#native.acquire().control(
        input.operation === "list"
          ? { kind: "targets", targetKind: input.targetKind }
          : {
              kind: "select",
              purpose: "modelAccess",
              targetKind: input.targetKind,
              ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
            },
        this.#cancel.signal,
      );
      this.#assertCurrent();
      if (reply.kind === "rejected") throw new Error("宿主目标选择未完成：" + reply.reason);
      if (reply.kind === "selected") {
        this.#selected.set(reply.target.id, Object.freeze(reply.target));
        this.host.changed();
        return {
          sessionId: input.sessionId,
          targets: [reply.target],
          truncated: false,
          selected: true,
        };
      }
      if (reply.kind !== "targets") throw new Error("宿主目标回执不符。");
      return {
        sessionId: input.sessionId,
        targets: reply.targets,
        truncated: reply.truncated,
        selected: false,
      };
    });
  }

  grant(request: DesktopGrantRequest): Promise<DesktopAccessStatus> {
    return this.#run(async () => {
      this.#assertCurrent();
      const channel = this.#native.acquire();
      const targets = [
        ...new Set(request.permissions.map((permission) => permission.targetId)),
      ].map((id) => {
        const target = this.#selected.get(id);
        if (target === undefined) throw new Error("该目标未由原连接实际选择。");
        return target;
      });
      const confirmation = this.#owner.prepare(request, targets, {
        assertTarget: (id, revision) => channel.assertTarget(id, revision),
        assertActionSettled: (id) => channel.assertActionSettled(id),
        stop: () => {
          channel.stop();
          this.host.changed();
          this.#startClose();
        },
        drain: () => channel.drain(),
        assertSettled: () => channel.assertSettled(),
      });
      this.#confirmation = confirmation;
      try {
        const reply = await channel.control(
          { kind: "confirm", ...confirmation, targets: [...confirmation.targets] },
          this.#cancel.signal,
        );
        this.#assertCurrent();
        if (reply.kind !== "confirmed" || !reply.approved)
          throw new Error("宿主未确认授权，未授予模型访问。");
        this.#owner.confirm(confirmation);
        this.host.changed();
        return this.status(this.host.connection);
      } catch (error) {
        this.#owner.revoke("failure");
        throw error;
      }
    });
  }

  /** Captured while admitting this connection's actual input, never reconstructed from saved data. */
  factory(sessionId: string, submissionId: string): DesktopTurnFactory | undefined {
    const confirmation = this.#confirmation;
    if (
      sessionId !== this.host.sessionId ||
      confirmation === undefined ||
      this.#owner.status.state !== "active" ||
      (confirmation.request.scope === "turn" && confirmation.request.submissionId !== submissionId)
    )
      return undefined;
    this.#assertCurrent();
    return (context) => {
      this.#assertCurrent();
      if (
        this.#confirmation !== confirmation ||
        context.sessionId !== sessionId ||
        context.submissionId !== submissionId
      )
        throw new Error("宿主授权不属于原提交。");
      context.assertCurrent();
      return this.#bind(context, confirmation);
    };
  }

  #bind(context: DesktopTurnContext, confirmation: DesktopGrantConfirmation): DesktopTurnTools {
    if (this.#turn !== undefined) throw new Error("原宿主主任务尚未关闭。");
    this.#turn = context;
    let binding: DesktopTurnBinding;
    try {
      binding = this.#owner.bindTurn({ ...context, connection: this.host.connection });
    } catch (error) {
      this.#turn = undefined;
      throw error;
    }
    const channel = this.#native.acquire();
    let finished = false;
    let stopped = false;
    let finishing: Promise<void> | undefined;
    let pending: Promise<unknown> | undefined;
    let actionSettled = true;
    let lastActionId: string | undefined;
    const finish = (): Promise<void> => {
      if (finishing !== undefined) return finishing;
      if (finished) return Promise.resolve();
      const operation = Promise.resolve().then(async () => {
        await pending?.catch(() => undefined);
        if (this.#owner.status.state === "active" && !context.execution.signal.aborted)
          this.#owner.finishTurn(binding);
        if (stopped || this.#owner.status.state !== "active") await this.drain();
        if (!actionSettled && lastActionId !== undefined) {
          channel.assertActionSettled(lastActionId);
          actionSettled = true;
        }
        if (!actionSettled) throw new Error("原宿主动作关闭尚未确认。");
        if (this.#turn === context) this.#turn = undefined;
        finished = true;
        this.host.changed();
      });
      finishing = operation;
      void operation.catch(() => {
        if (finishing === operation) finishing = undefined;
      });
      return operation;
    };
    return Object.freeze<DesktopTurnTools>({
      status: () => this.#owner.status,
      execute: (raw, invocation, signal) => {
        if (finished || finishing !== undefined || pending !== undefined)
          return Promise.reject(new Error("原宿主任务已结束或动作仍在途。"));
        const action = desktopActionSchema.parse(raw);
        const requirement = desktopActionRequirement(action);
        const target = confirmation.targets.find((target) => target.id === action.targetId);
        if (target === undefined || !requirement.kinds.includes(target.kind))
          return Promise.reject(new Error("宿主动作目标不在原授权范围。"));
        const ticket = this.#owner.begin(binding, requirement.capability, target.id);
        this.host.changed();
        lastActionId = ticket.actionId;
        actionSettled = false;
        const operation = (async () => {
          let reply: DesktopActionReply | undefined;
          try {
            reply = await channel.action(
              {
                actionId: ticket.actionId,
                grantId: confirmation.grantId,
                targetRevision: target.revision,
                action,
              },
              {
                signal:
                  signal === undefined ? ticket.signal : AbortSignal.any([signal, ticket.signal]),
                dispatch: (send) => ticket.dispatch(send),
                onOutcome: (outcome) => ticket.record(outcome),
              },
            );
          } catch {
            // Native may report an actual late effect. Never replace it with a guessed rejection.
            const actual = channel.lastActionReply;
            if (actual?.actionId === ticket.actionId) reply = actual;
          }
          try {
            ticket.release();
            actionSettled = true;
          } catch {
            this.#owner.revoke("failure");
          }
          this.host.changed();
          return issueDesktopToolReceipt({
            context,
            invocation,
            grantId: confirmation.grantId,
            actionId: ticket.actionId,
            action,
            target,
            outcome: ticket.outcome ?? "unknown",
            resourcesSettled: actionSettled,
            ...(reply === undefined ? {} : { reply }),
            canDeliver: () => !finished && ticket.canDeliver(),
          });
        })();
        pending = operation;
        const clear = (): void => {
          if (pending === operation) pending = undefined;
        };
        void operation.then(clear, clear);
        return operation;
      },
      finish,
      stop: () => {
        stopped = true;
        this.revoke();
      },
      drain: finish,
      assertSettled: () => {
        if (
          !finished ||
          pending !== undefined ||
          !actionSettled ||
          (stopped && (this.#native.hasOwner || this.#owner.hasActiveWork))
        )
          throw new Error("原宿主任务的物理资源仍未确认关闭。");
      },
    });
  }

  revoke(waitForOriginalSelection = false): boolean {
    const retained =
      waitForOriginalSelection &&
      this.#confirmation === undefined &&
      this.#native.retainPendingClipboardClose();
    if (!retained) this.#native.limitCloseWait();
    this.#closed = true;
    this.#cancel.abort(new Error("宿主访问已撤销。"));
    this.#owner.revoke();
    this.#native.stop();
    this.host.changed();
    this.#startClose();
    return retained;
  }
  #startClose(): void {
    if (this.#closing !== undefined) return;
    const close = Promise.resolve().then(async () => {
      await this.#pending?.catch(() => undefined);
      await this.#owner.close();
      await this.#native.close();
    });
    this.#closing = close;
    void close.then(
      () => {
        this.#closed = true;
        this.host.changed();
      },
      () => {
        // Unknown closure keeps this exact helper/owner. Only explicit drain retries it.
        if (this.#closing === close) this.#closing = undefined;
        this.host.changed();
      },
    );
  }
  async drain(): Promise<void> {
    this.#startClose();
    await this.#closing;
  }
  dispose(): Promise<void> {
    this.revoke();
    return this.drain();
  }
}
