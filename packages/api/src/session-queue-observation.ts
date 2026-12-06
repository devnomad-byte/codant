import { randomUUID } from "node:crypto";
import { SessionUnavailableError } from "@codant/core/ant";
import type { SessionInputSource } from "@codant/core/ant";
import type { ScoutRuntimeLike } from "./connection-types.js";
import { assertSameQueueOrigin } from "./session-queue-facts.js";
import type { SessionQueueRuntime } from "./session-queue-runtime.js";
import type { SessionQueueQuery } from "./session-queue-query.js";
import {
  sessionActivityParamsSchema,
  sessionActivityResponseSchema,
  sessionActivityPermissionsParamsSchema,
  sessionActivityPermissionsResponseSchema,
  sessionInputChangedSchema,
  sessionInputObserveParamsSchema,
  sessionInputUnobserveParamsSchema,
} from "./session-queue-protocol.js";

interface ObservationHost {
  readonly queue: SessionQueueRuntime;
  readonly sessions: ScoutRuntimeLike["sessions"];
  assertAccess(sessionId: string): void;
  send(value: unknown, complete: (error?: Error | null) => void): boolean;
  close(): void;
}
type Reason = "input" | "order" | "activity" | "resync";
interface SavedQueueScope {
  readonly root: SessionInputSource;
  readonly cursors: Map<string, number>;
}
interface Subscription {
  readonly sessionId: string;
  readonly id: string;
  readonly dispose: (() => void)[];
  barriers: number;
  writing: boolean;
  retired: boolean;
  pending?: Reason;
  saved?: SavedQueueScope;
}

/** Original connection observers; at most one write and one small invalidation per session. */
export class SessionQueueObservation {
  readonly #subscriptions = new Map<string, Subscription>();
  #closed = false;

  constructor(private readonly host: ObservationHost) {}

  activity(params: unknown): ReturnType<typeof sessionActivityResponseSchema.parse> {
    const { sessionId } = sessionActivityParamsSchema.parse(params);
    this.host.assertAccess(sessionId);
    const sessions = this.host.sessions;
    if (!sessions.activity) throw new Error("原会话活动查询未装配。");
    const activity = sessions.activity(sessionId);
    const guidance = sessions.guidanceStatus?.(sessionId) ?? {
      guidanceOpen: false,
      reason: "当前任务指导尚未装配。",
    };
    return sessionActivityResponseSchema.parse({
      sessionId,
      queueVersion: this.host.queue.admission.journal.version(sessionId),
      ...(activity === undefined ? {} : { activity }),
      ...guidance,
    });
  }

  permissions(params: unknown): ReturnType<typeof sessionActivityPermissionsResponseSchema.parse> {
    const { sessionId } = sessionActivityPermissionsParamsSchema.parse(params);
    this.host.assertAccess(sessionId);
    const snapshot = this.host.sessions.permissionSnapshot?.(sessionId);
    if (snapshot === undefined || snapshot.sessionId !== sessionId)
      throw new Error("原会话权限快照未装配。");
    return sessionActivityPermissionsResponseSchema.parse({ version: 1, ...snapshot });
  }

  observe(
    params: unknown,
    query: SessionQueueQuery,
    envelope: (result: unknown) => unknown,
  ): { result: unknown; complete: (error?: Error | null) => void } {
    const { sessionId } = sessionInputObserveParamsSchema.parse(params);
    this.host.assertAccess(sessionId);
    if (this.#closed || !this.host.sessions.observe || !this.host.sessions.activity)
      throw new Error("原会话观察能力不可用。");
    let subscription = this.#subscriptions.get(sessionId);
    if (subscription?.retired) throw new Error("原会话观察已退休，请先用原观察ID取消后重新观察。");
    const created = subscription === undefined;
    if (!subscription) {
      if (this.#subscriptions.size >= 32)
        throw new Error("当前连接已观察32个会话，请先关闭其它观察。");
      subscription = {
        sessionId,
        id: randomUUID(),
        dispose: [],
        barriers: 0,
        writing: false,
        retired: false,
      };
      // Legacy observation does not require a captured entity. Saved reads must use the entity
      // confirmed when this observation was created, even before the first saved request.
      try {
        const root = this.host.sessions.inputSource?.(sessionId);
        if (root?.entity !== undefined && root.sessionId === sessionId)
          subscription.saved = { root: { ...root }, cursors: new Map() };
      } catch {
        // Unavailable source evidence leaves saved reads disabled for this observation.
      }
      this.#subscriptions.set(sessionId, subscription);
    }
    const current = subscription;
    current.barriers++;
    try {
      if (created) {
        current.dispose.push(
          this.host.queue.database.observeQueueChanges((change) => {
            if (change.sessionId === sessionId) this.#changed(current, change.reason);
          }),
        );
        current.dispose.push(
          this.host.sessions.observe(sessionId, () => this.#changed(current, "activity")),
        );
        current.dispose.push(this.host.queue.database.observeUnavailable(() => this.#fail()));
      }
      const page = query.list({ sessionId }, (result) =>
        envelope({ ...(result as object), subscriptionId: current.id }),
      );
      let completed = false;
      return {
        result: { ...page, subscriptionId: current.id },
        complete: (error) => {
          if (completed) return;
          completed = true;
          current.barriers--;
          if (error) this.#fail();
          else if (this.#owns(current)) this.#flush(current);
        },
      };
    } catch (error) {
      current.barriers--;
      if (created) this.#remove(current);
      else this.#flush(current);
      throw error;
    }
  }

  unobserve(params: unknown): { ok: true } {
    const { sessionId, subscriptionId } = sessionInputUnobserveParamsSchema.parse(params);
    const subscription = this.#subscriptions.get(sessionId);
    if (!subscription || subscription.id !== subscriptionId)
      throw new Error("观察ID不属于本连接的原会话。");
    this.#remove(subscription);
    return { ok: true };
  }

  savedScope(sessionId: string, subscriptionId: string): SavedQueueScope {
    this.host.assertAccess(sessionId);
    const subscription = this.#subscriptions.get(sessionId);
    if (
      subscription === undefined ||
      subscription.id !== subscriptionId ||
      !this.#owns(subscription) ||
      subscription.barriers !== 0
    )
      throw new Error("The saved queue requires this connection's confirmed observation");
    const root = this.host.sessions.inputSource?.(sessionId);
    if (
      subscription.saved === undefined ||
      root?.entity === undefined ||
      root.sessionId !== sessionId
    )
      throw new Error("The saved queue workspace identity is unconfirmed");
    assertSameQueueOrigin(
      { version: 1, source: subscription.saved.root },
      { version: 1, source: root },
    );
    return subscription.saved;
  }

  dispose(): void {
    this.#closed = true;
    for (const subscription of this.#subscriptions.values()) this.#remove(subscription);
  }

  #owns(subscription: Subscription): boolean {
    return (
      !this.#closed &&
      !subscription.retired &&
      this.#subscriptions.get(subscription.sessionId) === subscription
    );
  }

  #retire(subscription: Subscription): void {
    subscription.retired = true;
    delete subscription.pending;
    for (const dispose of subscription.dispose) dispose();
    subscription.dispose.length = 0;
  }

  #remove(subscription: Subscription): void {
    this.#retire(subscription);
    this.#subscriptions.delete(subscription.sessionId);
  }

  #fail(): void {
    if (this.#closed) return;
    try {
      this.dispose();
    } finally {
      this.host.close();
    }
  }

  #changed(subscription: Subscription, reason: Reason): void {
    if (!this.#owns(subscription)) return;
    subscription.pending = subscription.pending === undefined ? reason : "resync";
    this.#flush(subscription);
  }

  #flush(subscription: Subscription): void {
    if (
      !this.#owns(subscription) ||
      subscription.barriers !== 0 ||
      subscription.writing ||
      subscription.pending === undefined
    )
      return;
    let release: (() => void) | undefined;
    let completed = false;
    try {
      release = this.host.queue.frames.acquire();
      let activity: ReturnType<SessionQueueObservation["activity"]>;
      try {
        activity = this.activity({ sessionId: subscription.sessionId });
      } catch (error) {
        if (
          error instanceof SessionUnavailableError &&
          error.sessionId === subscription.sessionId
        ) {
          // Keep the original observer until explicit unobserve. Exit can still fail; either
          // outcome must invalidate clients rather than leaving a silent stale snapshot.
          activity = {
            sessionId: subscription.sessionId,
            queueVersion: this.host.queue.admission.journal.version(subscription.sessionId),
            guidanceOpen: false,
          };
          subscription.pending = "resync";
        } else {
          throw error;
        }
      }
      const params = sessionInputChangedSchema.parse({
        subscriptionId: subscription.id,
        sessionId: subscription.sessionId,
        queueVersion: activity.queueVersion,
        reason: subscription.pending,
        ...(activity.activity === undefined ? {} : { activity: activity.activity }),
      });
      delete subscription.pending;
      subscription.writing = true;
      const ownedRelease = release;
      this.host.send({ jsonrpc: "2.0", method: "session/inputChanged", params }, (error) => {
        if (completed) return;
        completed = true;
        ownedRelease();
        subscription.writing = false;
        if (error) this.#fail();
        else if (this.#owns(subscription)) this.#flush(subscription);
      });
    } catch {
      if (!completed) {
        completed = true;
        release?.();
      }
      this.#fail();
    }
  }
}
