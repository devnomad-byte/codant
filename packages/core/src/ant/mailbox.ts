/**
 * 蚁间消息邮箱（DDD15 §5.1）：QueueOnly（不唤醒 idle）/ TriggerTurn（唤醒或注入）。
 * FIFO 保留全部消息及其投递模式；实际唤醒由运行时消费方负责。
 */
import { randomUUID } from "node:crypto";

import { antMessageSchema, readAntMailProjection } from "../context/ant-mail-context.js";
import type { AntMailProjection } from "../context/ant-mail-context.js";
import type { NeutralMessage } from "../model/types.js";

export interface AntMessage {
  readonly id: string;
  readonly from: string; // agentPath
  readonly to: string; // agentPath
  readonly content: string;
  readonly deliveryMode: "queue" | "trigger";
  readonly sentAt: number;
}

/** 消息大小上限（DDD15 §6A.4：codex 无限制是缺陷，我们 ≤64KB）。 */
export const MAX_MESSAGE_BYTES = 65_536;
export const MAX_PATH_MESSAGES = 64;

interface MailboxReceiver {
  preflight(mode: AntMessage["deliveryMode"]): void;
  trigger(id: string): void;
  failed(id: string, error: unknown): void;
}

export interface MailboxBinding {
  readonly closed: boolean;
  readonly failure: unknown;
  close(): void;
  release(): void;
}

export interface MailboxObserver {
  stored(path: string, messages: readonly AntMessage[]): Promise<void>;
  submitted(
    path: string,
    projections: readonly AntMailProjection[],
    receiver: { taskId: string; generation: number },
  ): Promise<void>;
}

export class Mailbox {
  readonly #queues = new Map<string, { messages: AntMessage[]; bytes: number }>();
  readonly #receivers = new Map<
    string,
    { receiver: MailboxReceiver; closed: boolean; failure?: unknown }
  >();
  #count = 0;
  #bytes = 0;
  #observer: MailboxObserver | undefined;

  observe(observer: MailboxObserver): () => void {
    if (this.#observer !== undefined) throw new Error("邮箱原回执记录者已绑定，未替换。");
    this.#observer = observer;
    return () => {
      if (this.#observer === observer) this.#observer = undefined;
    };
  }

  async confirmStored(path: string, messages: readonly AntMessage[]): Promise<void> {
    await this.#observer?.stored(path, messages);
  }

  async confirmSubmitted(
    path: string | undefined,
    request: readonly NeutralMessage[],
    receiver: { taskId: string; generation: number },
  ): Promise<void> {
    if (path === undefined || this.#observer === undefined) return;
    const projections = request.flatMap((message) => {
      const projection = readAntMailProjection(message);
      return projection === undefined ? [] : [projection];
    });
    if (projections.length > 0) await this.#observer.submitted(path, projections, receiver);
  }

  bind(path: string, receiver: MailboxReceiver): MailboxBinding {
    if (!antMessageSchema.shape.to.safeParse(path).success || this.#receivers.has(path))
      throw new Error("邮箱接收者来源无效或已绑定，未替换原接收者。");
    if (this.#receivers.size >= 256) throw new Error("邮箱接收者容量已满。");
    const owned = { receiver, closed: false, failure: undefined as unknown };
    this.#receivers.set(path, owned);
    return {
      get closed() {
        return owned.closed;
      },
      get failure() {
        return owned.failure;
      },
      close: () => {
        owned.closed = true;
      },
      release: () => {
        if (this.#receivers.get(path) !== owned) return;
        if (!owned.closed || this.hasUnread(path))
          throw new Error("原邮箱尚未封口或未读未确认，接收者保留。");
        this.#receivers.delete(path);
      },
    };
  }

  #size(message: Pick<AntMessage, "content" | "from" | "to" | "id">): number {
    return Buffer.byteLength(message.content + message.from + message.to + message.id, "utf8") + 8;
  }

  #fits(to: string, bytes: number): boolean {
    const queue = this.#queues.get(to);
    return (
      (queue?.messages.length ?? 0) < MAX_PATH_MESSAGES &&
      (queue?.bytes ?? 0) + bytes <= 262_144 &&
      this.#count < 256 &&
      this.#bytes + bytes <= 4_194_304
    );
  }

  /** Snapshot only. An open receiver must have room for at least one nonempty message. */
  canReceive(from: string, to: string): boolean {
    if (this.#receivers.get(to)?.closed !== false) return false;
    const bytes = this.#size({
      from,
      to,
      id: "00000000-0000-0000-0000-000000000000",
      content: "x",
    });
    return this.#fits(to, bytes);
  }

  /** 发消息（校验大小+投递）。 */
  send(from: string, to: string, content: string, deliveryMode: "queue" | "trigger"): void {
    if (Buffer.byteLength(content, "utf8") > MAX_MESSAGE_BYTES) {
      throw new Error(
        `消息超过 64KB 上限（${Buffer.byteLength(content, "utf8")} bytes）。请改用文件+路径引用协议。`,
      );
    }
    this.accept({
      id: randomUUID(),
      from,
      to,
      content,
      deliveryMode,
      sentAt: Date.now(),
    });
  }

  /** Trusted host envelope; durable duplicate decisions remain owned by host evidence. */
  accept(input: AntMessage): boolean {
    const validated = antMessageSchema.safeParse(input);
    if (!validated.success) throw new Error("协作消息来源、收件路径或投递模式无效。");
    const message: AntMessage = Object.freeze(validated.data);
    const { to, deliveryMode } = message;
    for (const queue of this.#queues.values()) {
      const existing = queue.messages.find((item) => item.id === message.id);
      if (existing === undefined) continue;
      if (
        existing.from !== message.from ||
        existing.to !== message.to ||
        existing.content !== message.content ||
        existing.sentAt !== message.sentAt ||
        existing.deliveryMode !== message.deliveryMode
      )
        throw new Error("原消息 ID 已绑定其它内容，未重新投递。");
      return false;
    }
    const receiver = this.#receivers.get(to);
    if (receiver?.closed) throw new Error("接收者正在关闭，消息未入队。");
    receiver?.receiver.preflight(deliveryMode);
    const queue = this.#queues.get(to);
    const bytes = this.#size(message);
    if (!this.#fits(to, bytes))
      throw new Error("邮箱容量已满，请等待接收方处理后重试；原消息仍保留。");
    if (queue !== undefined) {
      queue.messages.push(message);
      queue.bytes += bytes;
    } else {
      this.#queues.set(to, { messages: [message], bytes });
    }
    this.#count += 1;
    this.#bytes += bytes;
    if (deliveryMode === "trigger" && receiver !== undefined) {
      try {
        receiver.receiver.trigger(message.id);
      } catch (error) {
        receiver.failure ??= error;
        try {
          receiver.receiver.failed(message.id, error);
        } catch (observer) {
          if (receiver.failure === error)
            receiver.failure = new AggregateError([error, observer], "已入邮箱，唤醒通知未确认");
        }
      }
    }
    return true;
  }

  /** Bounded immutable-object prefix; reading alone never confirms delivery. */
  peek(antPath: string): readonly AntMessage[] {
    return this.#queues.get(antPath)?.messages.slice(0, 4) ?? [];
  }

  /** Only the same queued objects in FIFO order may be confirmed. */
  ack(antPath: string, messages: readonly AntMessage[]): void {
    if (messages.length === 0) return;
    const queue = this.#queues.get(antPath);
    if (messages.length > 4 || queue === undefined || messages.length > queue.messages.length)
      throw new Error("邮箱确认前缀已变化，未移走消息。");
    const confirmed: AntMessage[] = [];
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index];
      if (message === undefined || queue.messages[index] !== message)
        throw new Error("邮箱确认前缀已变化，未移走消息。");
      confirmed.push(message);
    }
    const bytes = confirmed.reduce((total, message) => total + this.#size(message), 0);
    queue.messages.splice(0, confirmed.length);
    queue.bytes -= bytes;
    this.#bytes -= bytes;
    this.#count -= confirmed.length;
    if (queue.messages.length === 0) this.#queues.delete(antPath);
  }

  /** 收消息（一次性按 FIFO 取出全部消息，释放已读路径队列）。 */
  drain(antPath: string): AntMessage[] {
    const queue = this.#queues.get(antPath);
    if (queue === undefined) return [];
    const messages = queue.messages.slice();
    this.clear(antPath);
    return messages;
  }

  /** 是否有未读消息（有未读不许换出——codex residency.rs:238 同款）。 */
  hasUnread(antPath: string): boolean {
    return (this.#queues.get(antPath)?.messages.length ?? 0) > 0;
  }

  hasTrigger(antPath: string): boolean {
    return (
      this.#queues.get(antPath)?.messages.some((message) => message.deliveryMode === "trigger") ??
      false
    );
  }

  contains(antPath: string, id: string): boolean {
    return this.#queues.get(antPath)?.messages.some((message) => message.id === id) ?? false;
  }

  /** 清空某蚁的 mailbox（agent 关闭时调用）。 */
  clear(antPath: string): void {
    const queue = this.#queues.get(antPath);
    if (queue === undefined) return;
    this.#bytes -= queue.bytes;
    this.#count -= queue.messages.length;
    this.#queues.delete(antPath);
  }
}
