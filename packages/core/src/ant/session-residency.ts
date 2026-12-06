import { randomUUID } from "node:crypto";

import { readAntMail } from "../context/ant-mail-context.js";
import { ConfigError } from "../model/types.js";
import { TurnEmitter } from "./events.js";
import { appendClosingSessionHistory } from "./history-manager.js";
import { MAX_PATH_MESSAGES } from "./mailbox.js";
import type { MailboxBinding } from "./mailbox.js";
import { DEFAULT_SCOUT_LIMITS } from "./scout.js";
import { sessionsDir } from "./session-history.js";
import type { SessionOperations } from "./session-operations.js";
import type { ChatAnt, ScoutSession, SessionEntry, SessionManagerDeps } from "./session-types.js";
import type { RetainedContext } from "./retained-context.js";
import type { PermissionMode } from "./permission.js";
import { stageMailboxDelivery } from "./worker-message.js";

interface Resident {
  path?: string;
  binding?: MailboxBinding;
  closed: boolean;
  pending: number;
  observerFailure?: unknown;
}

/** Original receiver ownership, bounded caller continuations and storage-only closing. */
export class SessionResidency {
  readonly #residents = new Map<SessionEntry, Resident>();

  constructor(
    private readonly deps: SessionManagerDeps,
    private readonly operations: SessionOperations,
    private readonly current: (entry: SessionEntry) => boolean,
    private readonly wake: (entry: SessionEntry) => Promise<string>,
    private readonly idle: (entry: SessionEntry) => boolean,
    private readonly exit: (id: string, canClose: () => boolean) => Promise<void>,
    private readonly admit: (entry: SessionEntry) => void,
  ) {}

  setup(
    session: ScoutSession,
    scout: ChatAnt,
    antId: string | undefined,
    retainedContext: RetainedContext,
    mode?: PermissionMode,
    createdAsNewChat?: true,
    restoredActivityAt?: number,
  ): void {
    const entry: SessionEntry = {
      session,
      scout,
      selectionActivityAt: restoredActivityAt ?? session.lastActivity,
      permissionMode: mode ?? this.deps.getMode?.() ?? "confirm",
      permissionModeRevision: {},
      rootTaskIds: new Set(),
      ...(createdAsNewChat === true ? { createdAsNewChat } : {}),
      timer: undefined,
      persistedMessages: 0,
      retainedContext,
      ...(antId !== undefined ? { antId } : {}),
    };
    this.admit(entry);
    const path =
      entry.antId === undefined ? undefined : this.deps.registry?.get(entry.antId)?.agentPath;
    const resident: Resident = { closed: false, pending: 0, ...(path ? { path } : {}) };
    if (path !== undefined && this.deps.mailbox !== undefined) {
      resident.binding = this.deps.mailbox.bind(path, {
        preflight: (mode) => {
          if (!this.current(entry) || resident.closed)
            throw new ConfigError("接收会话已关闭，消息未入队");
          if (mode === "trigger") this.deps.assertLegacySessionInput?.(entry.session.id);
          if (mode === "trigger" && resident.pending >= MAX_PATH_MESSAGES)
            throw new ConfigError("接收会话唤醒队列已满，消息未入队");
        },
        trigger: (id) => {
          resident.pending += 1; // Reserve before enqueue can synchronously notify observers.
          const accepted = this.operations.enqueue(
            entry.session.id,
            async () => {
              if (
                !this.current(entry) ||
                resident.closed ||
                !this.deps.mailbox?.contains(path, id) ||
                entry.session.history.some((message) => readAntMail(message)?.id === id)
              )
                return;
              await this.wake(entry);
            },
            { beforeStart: () => this.deps.assertLegacySessionInput?.(entry.session.id) },
          );
          void accepted.then(
            () => {
              resident.pending -= 1;
            },
            (error: unknown) => {
              resident.pending -= 1;
              this.#failed(entry, resident, id, error);
            },
          );
        },
        failed: (id, error) => this.#failed(entry, resident, id, error),
      });
    }
    this.#residents.set(entry, resident);
    const limits = this.deps.limits ?? DEFAULT_SCOUT_LIMITS;
    if (this.deps.queen === undefined) {
      const canClose = (): boolean =>
        this.current(entry) &&
        !resident.closed &&
        this.deps.isSessionAttached?.(entry.session.id) !== true &&
        this.idle(entry) &&
        (path === undefined || !this.deps.mailbox?.hasUnread(path));
      entry.timer = setInterval(
        () => {
          if (this.operations.hasQueued(entry.session.id) || !canClose()) return;
          if (Date.now() - entry.session.lastActivity > limits.idleTimeoutS * 1000)
            void this.exit(entry.session.id, canClose).catch((error: unknown) =>
              this.#failed(entry, resident, randomUUID(), error),
            );
        },
        Math.min(limits.idleTimeoutS * 100, 60_000),
      );
      entry.timer.unref();
    }
  }

  #failed(entry: SessionEntry, resident: Resident, id: string, error: unknown): void {
    if (!this.current(entry) || this.#residents.get(entry) !== resident) return;
    const detail = `已入邮箱，处理未开始或失败：${String(error).slice(0, 240)}`;
    for (const notify of [
      () => {
        if (entry.antId !== undefined) this.deps.registry?.setDetail(entry.antId, detail);
      },
      () =>
        new TurnEmitter(
          entry.session.id,
          `mailbox-${id}`,
          this.deps.createSink?.(entry.session.id),
          entry.antId,
        ).emit("turn/failed", { error: detail }),
    ]) {
      try {
        notify();
      } catch (observer) {
        resident.observerFailure ??= new AggregateError(
          [error, observer],
          "已受理消息的错误观察未确认",
        );
      }
    }
  }

  closed(entry: SessionEntry): boolean {
    return this.#residents.get(entry)?.closed ?? false;
  }

  seal(entry: SessionEntry): void {
    const resident = this.#residents.get(entry);
    if (resident === undefined) return;
    resident.closed = true;
    resident.binding?.close();
  }

  stop(): void {
    for (const entry of this.#residents.keys()) {
      this.seal(entry);
      clearInterval(entry.timer);
    }
  }

  async save(entry: SessionEntry): Promise<void> {
    const resident = this.#residents.get(entry);
    const assertOriginal = (): void => {
      if (
        resident === undefined ||
        !resident.closed ||
        !this.current(entry) ||
        this.#residents.get(entry) !== resident
      )
        throw new ConfigError("原关闭接收者已变化，未保存或确认其它来源");
    };
    assertOriginal();
    await appendClosingSessionHistory(
      entry.session.historyDirectory ?? sessionsDir(),
      entry.session.id,
      entry,
    );
    assertOriginal();
    const mailbox = this.deps.mailbox,
      path = resident?.path;
    if (mailbox !== undefined && path !== undefined) {
      for (let batch = 0; batch < MAX_PATH_MESSAGES / 4 && mailbox.hasUnread(path); batch += 1) {
        assertOriginal();
        const acknowledge = stageMailboxDelivery(mailbox, path, entry.session.history);
        await appendClosingSessionHistory(
          entry.session.historyDirectory ?? sessionsDir(),
          entry.session.id,
          entry,
        );
        assertOriginal();
        await acknowledge?.(true);
      }
      if (mailbox.hasUnread(path)) throw new ConfigError("原关闭邮箱仍有未确认消息");
    }
    if (resident?.observerFailure !== undefined || resident?.binding?.failure !== undefined)
      throw resident.observerFailure ?? resident.binding?.failure;
  }

  async saveAll(): Promise<unknown[]> {
    const results = await Promise.allSettled(
      [...this.#residents.keys()].map((entry) => this.save(entry)),
    );
    return results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  }

  release(entry: SessionEntry): void {
    const resident = this.#residents.get(entry);
    if (resident === undefined) return;
    this.seal(entry);
    resident.binding?.release();
    clearInterval(entry.timer);
    this.#residents.delete(entry);
  }
}
