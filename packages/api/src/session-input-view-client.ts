import {
  sessionInputViewChangedSchema,
  sessionInputViewReadResponseSchema,
  sessionInputViewSnapshotSchema,
  sessionInputViewUnobserveResponseSchema,
} from "./session-input-view-protocol.js";
import type {
  SessionInputViewChanged,
  SessionInputViewSnapshot,
  SessionInputViewWire,
} from "./session-input-view-protocol.js";

export interface SessionInputViewConnection {
  call(method: string, params: Record<string, unknown>, timeout?: number): Promise<unknown>;
  current(): boolean;
  /** Original selected transport may outlive the local display observer while it closes. */
  sameOwner?(): boolean;
  cancelled?(): boolean;
  ownerWillChange?(): boolean;
  listen(listener: (params: unknown) => void): () => void;
  isMethodNotFound(error: unknown): boolean;
  retire(reason: string): void;
}

export interface SessionInputViewObserver {
  readonly sessionId: string;
  readonly subscriptionId: string;
  readonly epoch: string;
  read(input: SessionInputViewWire): Promise<string>;
  refresh(): Promise<void>;
  close(): Promise<void>;
}

export interface SessionInputViewHandlers {
  input(input: SessionInputViewWire, epoch: string, source: "snapshot" | "live"): void;
  incomplete(reason: string): void;
}

export const SESSION_INPUT_VIEW_NOTICES = Object.freeze({
  sourceChanged: "输入视图来源已变化，请重新查看原会话历史。",
  possibleGap: "部分其他客户端输入可能未同步，请重新查看原会话历史。",
  leftLiveView: "部分其他客户端输入已离开实时视图，请查阅原会话历史。",
  historyUnknown: "实时输入缓存不代表完整历史；较早内容请查看会话历史。",
  snapshotUnconfirmed: "原输入快照未完整确认；请查看会话历史。",
  backlog: "输入通知积压，部分内容可能未同步；请查看会话历史。",
} as const);

async function utf16Digest(text: string): Promise<string> {
  const bytes = new Uint8Array(text.length * 2);
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    bytes[index * 2] = unit & 255;
    bytes[index * 2 + 1] = unit >>> 8;
  }
  try {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
  } finally {
    bytes.fill(0);
  }
}

/** Explicitly subscribe only after the original connection selected this Session. */
export async function observeSessionInputViews(
  connection: SessionInputViewConnection,
  sessionId: string,
  handlers: SessionInputViewHandlers,
): Promise<SessionInputViewObserver | undefined> {
  let alive = true;
  let subscriptionId: string | undefined;
  let epoch: string | undefined;
  let version = 0;
  let collecting = true;
  let overflow = false;
  const early: SessionInputViewChanged[] = [];
  const current = (): boolean => alive && connection.current();
  const requireCurrent = (): void => {
    if (!current()) throw new Error("原输入视图连接或会话已变化。");
  };
  const emit = (change: SessionInputViewChanged): void => {
    if (!current() || change.sessionId !== sessionId || change.subscriptionId !== subscriptionId)
      return;
    if (change.epoch !== epoch) {
      handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.sourceChanged);
      return;
    }
    if (change.version <= version) return;
    if (change.version !== version + 1 || change.reason === "resync")
      handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.possibleGap);
    if (!current()) return;
    version = change.version;
    if (change.input !== undefined) handlers.input(change.input, change.epoch, "live");
  };
  const stop = connection.listen((params) => {
    if (!current()) return;
    const parsed = sessionInputViewChangedSchema.safeParse(params);
    if (!parsed.success) {
      connection.retire("输入视图通知无效，原连接已退休。");
      return;
    }
    if (parsed.data.sessionId !== sessionId) return;
    if (collecting || subscriptionId === undefined) {
      if (early.length < 32) early.push(parsed.data);
      else overflow = true;
    } else emit(parsed.data);
  });

  let snapshot: SessionInputViewSnapshot;
  try {
    requireCurrent();
    snapshot = sessionInputViewSnapshotSchema.parse(
      await connection.call("session/inputViewObserve", { sessionId }, 30_000),
    );
    if (!current() && connection.cancelled?.() === true) {
      alive = false;
      stop();
      if (
        (connection.sameOwner?.() ?? connection.current()) &&
        connection.ownerWillChange?.() !== true
      ) {
        try {
          sessionInputViewUnobserveResponseSchema.parse(
            await connection.call(
              "session/inputViewUnobserve",
              {
                sessionId,
                subscriptionId: snapshot.subscriptionId,
              },
              5000,
            ),
          );
        } catch {
          if (
            (connection.sameOwner?.() ?? connection.current()) &&
            connection.ownerWillChange?.() !== true
          )
            connection.retire("输入视图关闭未确认，原连接已退休。");
        }
      }
      return undefined;
    }
    requireCurrent();
    if (snapshot.sessionId !== sessionId) throw new Error("输入视图会话不符。");
    subscriptionId = snapshot.subscriptionId;
    epoch = snapshot.epoch;
    version = snapshot.version;
  } catch (error) {
    alive = false;
    stop();
    if (connection.isMethodNotFound(error)) return undefined;
    if (
      (connection.sameOwner?.() ?? connection.current()) &&
      !(connection.cancelled?.() === true && connection.ownerWillChange?.() === true)
    )
      connection.retire("输入视图受理结果未知，原连接已退休。");
    if (connection.cancelled?.() === true) return undefined;
    throw error;
  }

  const originalSubscription = subscriptionId;
  const originalEpoch = epoch;
  let reading = false;
  let refreshing = false;
  let closing: Promise<void> | undefined;
  const listPages = async (first: SessionInputViewSnapshot): Promise<void> => {
    let page = first;
    let after = 0;
    for (;;) {
      requireCurrent();
      if (
        page.sessionId !== sessionId ||
        page.subscriptionId !== originalSubscription ||
        page.epoch !== originalEpoch ||
        page.version !== first.version
      )
        throw new Error("原输入快照身份已变化。");
      if (page.gap) {
        handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.leftLiveView);
        requireCurrent();
      }
      let last = after;
      for (const item of page.inputs) {
        if (item.version <= last || item.version > first.version)
          throw new Error("原输入快照顺序或版本无效。");
        last = item.version;
        requireCurrent();
        handlers.input(item, page.epoch, "snapshot");
        requireCurrent();
      }
      if (page.nextVersion === undefined) {
        requireCurrent();
        return;
      }
      const next = page.nextVersion;
      if (page.inputs.length === 0 || next !== last || next <= after)
        throw new Error("原输入快照游标未向前推进。");
      after = next;
      page = sessionInputViewSnapshotSchema.parse(
        await connection.call(
          "session/inputViewList",
          {
            sessionId,
            subscriptionId: originalSubscription,
            epoch: originalEpoch,
            version: first.version,
            after: next,
          },
          30_000,
        ),
      );
      requireCurrent();
    }
  };

  try {
    if (snapshot.historyUnknown) handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.historyUnknown);
    let retry = false;
    try {
      await listPages(snapshot);
    } catch {
      requireCurrent();
      retry = true;
    }
    if (overflow) retry = true;
    if (retry) {
      overflow = false;
      try {
        const latest = sessionInputViewSnapshotSchema.parse(
          await connection.call(
            "session/inputViewList",
            {
              sessionId,
              subscriptionId: originalSubscription,
              after: 0,
            },
            30_000,
          ),
        );
        requireCurrent();
        if (latest.epoch !== originalEpoch) throw new Error("原输入视图代次已变化。");
        await listPages(latest);
        version = latest.version;
      } catch {
        requireCurrent();
        handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.snapshotUnconfirmed);
      }
    }
  } catch (error) {
    const wasOwner = connection.sameOwner?.() ?? connection.current();
    alive = false;
    stop();
    if (wasOwner && !(connection.cancelled?.() === true && connection.ownerWillChange?.() === true))
      connection.retire("输入视图初始化未确认，原连接已退休。");
    if (connection.cancelled?.() === true) return undefined;
    throw error;
  } finally {
    collecting = false;
    try {
      if (overflow && current()) handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.backlog);
      overflow = false;
      for (const change of early) emit(change);
      early.length = 0;
    } catch (error) {
      const wasOwner = connection.sameOwner?.() ?? connection.current();
      alive = false;
      stop();
      if (
        wasOwner &&
        !(connection.cancelled?.() === true && connection.ownerWillChange?.() === true)
      )
        connection.retire("输入视图通知未确认，原连接已退休。");
      throw error;
    }
  }
  if (!current()) {
    alive = false;
    stop();
    if (connection.cancelled?.() === true) return undefined;
    throw new Error("原输入视图连接或会话已变化。");
  }

  return {
    sessionId,
    subscriptionId: originalSubscription,
    epoch: originalEpoch,
    async read(input) {
      requireCurrent();
      if (reading) throw new Error("上一条输入仍在读取，请稍后查看。");
      if (!input.available || input.sha256 === undefined || input.units > 32 * 1024 * 1024)
        throw new Error("原输入正文当前不可用，请查看原会话历史。");
      reading = true;
      try {
        const pieces: string[] = [];
        let offset = 0;
        do {
          const page = sessionInputViewReadResponseSchema.parse(
            await connection.call(
              "session/inputViewRead",
              {
                sessionId,
                subscriptionId: originalSubscription,
                epoch: originalEpoch,
                input: {
                  recordId: input.recordId,
                  taskId: input.taskId,
                  turnId: input.turnId,
                  generation: input.generation,
                  ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
                  version: input.version,
                },
                offset,
                limit: 4096,
              },
              30_000,
            ),
          );
          requireCurrent();
          if (
            page.sessionId !== sessionId ||
            page.epoch !== originalEpoch ||
            page.input.recordId !== input.recordId ||
            page.input.taskId !== input.taskId ||
            page.input.turnId !== input.turnId ||
            page.input.generation !== input.generation ||
            page.input.submissionId !== input.submissionId ||
            page.input.imageCount !== input.imageCount ||
            page.input.fileCount !== input.fileCount ||
            page.input.version !== input.version ||
            page.input.units !== input.units ||
            page.input.sha256 !== input.sha256 ||
            page.offset !== offset ||
            page.text.length !== Math.min(4096, input.units - offset)
          )
            throw new Error("原输入页身份或内容长度不符。");
          pieces.push(page.text);
          offset += page.text.length;
          if (
            offset > input.units ||
            page.nextOffset !== (offset < input.units ? offset : undefined)
          )
            throw new Error("原输入页不连续，未拼接或复制。");
        } while (offset < input.units);
        const text = pieces.join("");
        if ((await utf16Digest(text)) !== input.sha256) throw new Error("原输入正文摘要不符。");
        requireCurrent();
        return text;
      } finally {
        reading = false;
      }
    },
    async refresh() {
      requireCurrent();
      if (refreshing) throw new Error("原输入视图正在重查。");
      refreshing = true;
      collecting = true;
      try {
        const latest = sessionInputViewSnapshotSchema.parse(
          await connection.call(
            "session/inputViewList",
            {
              sessionId,
              subscriptionId: originalSubscription,
              after: 0,
            },
            30_000,
          ),
        );
        requireCurrent();
        if (latest.epoch !== originalEpoch) throw new Error("原输入视图代次已变化。");
        await listPages(latest);
        version = latest.version;
      } finally {
        collecting = false;
        refreshing = false;
        if (overflow && current()) handlers.incomplete(SESSION_INPUT_VIEW_NOTICES.backlog);
        overflow = false;
        for (const change of early) emit(change);
        early.length = 0;
      }
    },
    close() {
      if (closing !== undefined) return closing;
      const canClose = alive && (connection.sameOwner?.() ?? connection.current());
      alive = false;
      stop();
      closing = canClose
        ? connection
            .call(
              "session/inputViewUnobserve",
              {
                sessionId,
                subscriptionId: originalSubscription,
              },
              5000,
            )
            .then((result) => {
              sessionInputViewUnobserveResponseSchema.parse(result);
            })
            .catch((error: unknown) => {
              if (
                (connection.sameOwner?.() ?? connection.current()) &&
                !(connection.cancelled?.() === true && connection.ownerWillChange?.() === true)
              )
                connection.retire("输入视图关闭未确认，原连接已退休。");
              throw error;
            })
        : Promise.resolve();
      return closing;
    },
  };
}
