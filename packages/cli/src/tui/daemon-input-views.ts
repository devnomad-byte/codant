import {
  observeSessionInputViews,
  SESSION_INPUT_VIEW_NOTICES,
} from "@codant/api/session-input-view-client";
import type { SessionInputViewObserver } from "@codant/api/session-input-view-client";
import type { SessionInputViewWire } from "@codant/api/session-input-view-protocol";

import { TuiRpcError, type TuiDaemonClient } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";

export interface InputViewBudget {
  readonly records: Map<string, { readonly units: number; delivered: boolean; reader?: object }>;
  units: number;
}
const AUTO_INPUT_UNITS = 256 * 1024;
const AUTO_SESSION_UNITS = 2 * 1024 * 1024;

const ASCII_INPUT_VIEW_NOTICES: ReadonlyMap<string, string> = new Map([
  [
    SESSION_INPUT_VIEW_NOTICES.sourceChanged,
    "The input view source changed. See the original session history.",
  ],
  [
    SESSION_INPUT_VIEW_NOTICES.possibleGap,
    "Some inputs from other clients may be missing here. See the original session history.",
  ],
  [
    SESSION_INPUT_VIEW_NOTICES.leftLiveView,
    "Some inputs from other clients are outside the live view. See the original session history.",
  ],
  [
    SESSION_INPUT_VIEW_NOTICES.historyUnknown,
    "The live input cache may omit older entries. See session history for earlier messages.",
  ],
  [
    SESSION_INPUT_VIEW_NOTICES.snapshotUnconfirmed,
    "The input snapshot is unconfirmed. See session history.",
  ],
  [
    SESSION_INPUT_VIEW_NOTICES.backlog,
    "Input notices are backed up. Some inputs may be missing here. See session history.",
  ],
]);

/** One selected session and connection; later selections can never adopt its callbacks. */
export class TuiInputViews {
  #observer: SessionInputViewObserver | undefined;
  #stopped = false;
  #reading = false;
  readonly #pending: { readonly input: SessionInputViewWire; readonly reader: object }[] = [];
  readonly #seen = new Map<string, string>();
  readonly #historical = new Map<string, { input: SessionInputViewWire; epoch: string }>();
  readonly #observedTurns = new Set<string>();

  constructor(
    private readonly client: TuiDaemonClient,
    private readonly sessionId: string,
    private readonly instanceId: string,
    private readonly connection: object,
    private readonly isSelected: () => boolean,
    private readonly isSameOwner: () => boolean,
    private readonly isChanging: () => boolean,
    private readonly emit: (event: TuiDaemonEvent) => void,
    private readonly fresh: boolean,
    private readonly budget: InputViewBudget,
    observedTurns: readonly string[],
  ) {
    for (const turnId of observedTurns.slice(-128)) this.#observedTurns.add(turnId);
  }

  #current(): boolean {
    return (
      !this.#stopped &&
      this.client.connected &&
      this.client.connectionIdentity === this.connection &&
      this.client.instanceId === this.instanceId &&
      this.isSelected()
    );
  }

  #input(input: SessionInputViewWire, epoch: string, source: "snapshot" | "live"): void {
    if (!this.#current()) return;
    if (source === "snapshot" && !this.fresh && !this.#observedTurns.has(input.turnId)) {
      if (!this.#historical.has(input.recordId) && this.#historical.size >= 64) {
        const oldest = this.#historical.keys().next().value as string | undefined;
        if (oldest !== undefined) this.#historical.delete(oldest);
        this.emit({
          kind: "system",
          text: "较早实时输入未完整恢复，请查看会话历史。",
          asciiText: "Some earlier live inputs were not restored. See session history.",
        });
      }
      this.#historical.set(input.recordId, { input, epoch });
      return;
    }
    this.#activate(input, epoch, source === "snapshot" && !this.fresh);
  }

  #activate(input: SessionInputViewWire, epoch: string, recovered: boolean): void {
    if (!this.#current()) return;
    const fingerprint = JSON.stringify([epoch, input]);
    const previous = this.#seen.get(input.recordId);
    if (previous !== undefined) {
      if (previous !== fingerprint)
        this.emit({
          kind: "system",
          text: "原输入身份冲突；请查看原会话历史。",
          asciiText: "Input identity conflict. See the original session history.",
        });
      return;
    }
    if (this.#seen.size >= 128) {
      const oldest = this.#seen.keys().next().value as string | undefined;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    this.#seen.set(input.recordId, fingerprint);
    this.emit({
      kind: "user-input-start",
      identity: {
        instanceId: this.instanceId,
        sessionId: this.sessionId,
        taskId: input.taskId,
        turnId: input.turnId,
        generation: input.generation,
        recordId: input.recordId,
        imageCount: input.imageCount,
        fileCount: input.fileCount,
        ...(input.submissionId === undefined ? {} : { submissionId: input.submissionId }),
      },
      ...(recovered ? { recovered: true as const } : {}),
    });
    if (!this.#current()) return;
    if (!input.available) {
      this.emit({ kind: "user-input-content", recordId: input.recordId });
      return;
    }
    let reserved = this.budget.records.get(input.recordId);
    if (reserved !== undefined && reserved.units !== input.units) {
      this.emit({
        kind: "system",
        text: "原输入长度冲突；请查看原会话历史。",
        asciiText: "Input length conflict. See the original session history.",
      });
      this.emit({ kind: "user-input-content", recordId: input.recordId });
      return;
    }
    if (
      input.units > AUTO_INPUT_UNITS ||
      (reserved === undefined &&
        (this.budget.records.size >= 128 || this.budget.units + input.units > AUTO_SESSION_UNITS))
    ) {
      this.emit({ kind: "user-input-content", recordId: input.recordId, reason: "budget" });
      return;
    }
    if (this.#pending.length >= 64) {
      this.emit({ kind: "user-input-content", recordId: input.recordId });
      this.emit({
        kind: "system",
        text: "其他客户端输入过多，部分正文请查看原会话历史。",
        asciiText: "Too many inputs from other clients. See the original session history for more.",
      });
      return;
    }
    if (reserved === undefined) {
      reserved = { units: input.units, delivered: false };
      this.budget.records.set(input.recordId, reserved);
      this.budget.units += input.units;
    }
    const reader = {};
    reserved.reader = reader;
    this.#pending.push({ input, reader });
    void this.#drain();
  }

  async #drain(): Promise<void> {
    if (this.#reading || this.#observer === undefined) return;
    this.#reading = true;
    try {
      while (this.#current() && this.#pending.length > 0) {
        const pending = this.#pending.shift();
        if (pending === undefined) break;
        const { input, reader } = pending;
        let delivered = false;
        try {
          const text = await this.#observer.read(input);
          if (this.#current() && this.budget.records.get(input.recordId)?.reader === reader) {
            this.emit({ kind: "user-input-content", recordId: input.recordId, text });
            delivered = true;
          }
        } catch {
          if (this.#current() && this.budget.records.get(input.recordId)?.reader === reader)
            this.emit({ kind: "user-input-content", recordId: input.recordId });
        } finally {
          const original = this.budget.records.get(input.recordId);
          if (original?.reader === reader) {
            delete original.reader;
            if (delivered) original.delivered = true;
            else if (!original.delivered) {
              this.budget.records.delete(input.recordId);
              this.budget.units -= input.units;
            }
          }
        }
      }
    } finally {
      this.#reading = false;
    }
  }

  async start(): Promise<void> {
    let historyWarningSeen = false;
    const observer = await observeSessionInputViews(
      {
        call: (method, params, timeout) => this.client.call(method, params, timeout),
        current: () => this.#current(),
        sameOwner: () => this.isSameOwner(),
        cancelled: () => this.#stopped,
        ownerWillChange: () => this.isChanging(),
        listen: (listener) => {
          this.client.on("inputViewChanged", listener);
          return () => {
            this.client.off("inputViewChanged", listener);
          };
        },
        isMethodNotFound: (error) => error instanceof TuiRpcError && error.code === -32601,
        retire: (reason) => this.client.retireConnection(this.connection, reason),
      },
      this.sessionId,
      {
        input: (input, epoch, source) => this.#input(input, epoch, source),
        incomplete: (reason) => {
          if (!this.#current()) return;
          if (reason === SESSION_INPUT_VIEW_NOTICES.historyUnknown) {
            if (this.fresh || historyWarningSeen) return;
            historyWarningSeen = true;
          }
          const asciiText = ASCII_INPUT_VIEW_NOTICES.get(reason);
          this.emit({
            kind: "system",
            text: reason,
            ...(asciiText === undefined ? {} : { asciiText }),
          });
        },
      },
    );
    if (!this.#current()) {
      await observer?.close();
      return;
    }
    this.#observer = observer;
    void this.#drain();
    const queue = this.client.inputQueue;
    if (!this.fresh && observer !== undefined && queue !== undefined) {
      try {
        const activity = await queue.client.activity(this.sessionId);
        if (this.#current() && activity.activity?.identity !== undefined) {
          const identity = activity.activity.identity;
          if (identity.sessionId !== this.sessionId) return;
          for (const [recordId, item] of this.#historical) {
            if (
              item.input.taskId === identity.taskId &&
              item.input.generation === identity.generation
            ) {
              this.#historical.delete(recordId);
              this.#activate(item.input, item.epoch, true);
            }
          }
        }
      } catch {
        // The existing history notice remains; activity is never guessed from message text.
      }
    }
  }

  onTurn(turnId: string): void {
    if (!this.#current()) return;
    if (this.#observedTurns.size >= 128) {
      const oldest = this.#observedTurns.values().next().value as string | undefined;
      if (oldest !== undefined) this.#observedTurns.delete(oldest);
    }
    this.#observedTurns.add(turnId);
    for (const [recordId, item] of this.#historical) {
      if (item.input.turnId !== turnId) continue;
      this.#historical.delete(recordId);
      this.#activate(item.input, item.epoch, true);
    }
  }

  stop(): void {
    if (this.#stopped) return;
    const close = this.#observer?.close();
    this.#stopped = true;
    for (const { input, reader } of this.#pending) {
      const original = this.budget.records.get(input.recordId);
      if (original?.reader !== reader) continue;
      delete original.reader;
      if (!original.delivered) {
        this.budget.records.delete(input.recordId);
        this.budget.units -= input.units;
      }
    }
    this.#pending.length = 0;
    this.#historical.clear();
    if (close !== undefined) void close.catch(() => undefined);
  }
}
