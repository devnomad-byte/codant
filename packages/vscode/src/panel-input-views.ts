import { observeSessionInputViews } from "@codant/api/session-input-view-client";
import type { SessionInputViewObserver } from "@codant/api/session-input-view-client";
import type { SessionInputViewWire } from "@codant/api/session-input-view-protocol";
import type { BridgeInputViewOwner } from "./bridge-client.js";
import { BridgeCallError } from "./bridge-rpc-owner.js";
import { finishInputRead, mergeStartedInput } from "./panel-input-messages.js";
import type { PanelCapture, PanelScene } from "./panel-scene.js";

const INPUT_UNITS = 256 * 1024;
const SESSION_UNITS = 2 * 1024 * 1024;
const RECORDS = 128;
const PENDING = 64;

interface BudgetRecord {
  readonly units: number;
  delivered: boolean;
  reader?: object;
}
interface Budget {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly records: Map<string, BudgetRecord>;
  units: number;
}
interface InputOwner {
  readonly capture: PanelCapture;
  readonly instanceId: string;
  readonly sessionId: string;
  readonly transport: BridgeInputViewOwner;
  readonly budget: Budget;
  readonly fresh: boolean;
  readonly seen: Map<string, string>;
  readonly pending: { input: SessionInputViewWire; reader: object }[];
  active: boolean;
  changing: boolean;
  historyWarning: boolean;
  opening: Promise<SessionInputViewObserver | undefined>;
  observer?: SessionInputViewObserver;
  work?: Promise<void>;
  closing?: Promise<void>;
}

/** One original IDE connection and selected session; no input text is persisted here. */
export class PanelInputViews {
  #owner: InputOwner | undefined;
  #budget: Budget | undefined;
  constructor(private readonly scene: PanelScene) {}

  #current(owner: InputOwner): boolean {
    return (
      owner.active &&
      this.#owner === owner &&
      this.scene.current(owner.capture) &&
      owner.transport.current() &&
      owner.capture.client.negotiated?.instanceId === owner.instanceId
    );
  }

  #sameOwner(owner: InputOwner): boolean {
    return (
      owner.transport.sameOwner() &&
      this.scene.client === owner.capture.client &&
      owner.capture.client.generation === owner.capture.generation &&
      owner.capture.client.negotiated?.instanceId === owner.instanceId &&
      this.scene.snapshot.sessionId === owner.sessionId
    );
  }

  open(fresh: boolean): void {
    const capture = this.scene.capture();
    const instanceId = capture.client.negotiated?.instanceId;
    const sessionId = capture.sessionId;
    if (instanceId === undefined || sessionId === null || this.#owner !== undefined)
      throw new Error("原 IDE 输入观察现场未就绪。");
    const transport = capture.client.captureInputViewOwner();
    if (this.#budget?.instanceId !== instanceId || this.#budget.sessionId !== sessionId)
      this.#budget = { instanceId, sessionId, records: new Map(), units: 0 };
    const owner: InputOwner = {
      capture,
      instanceId,
      sessionId,
      transport,
      budget: this.#budget,
      fresh,
      seen: new Map(),
      pending: [],
      active: true,
      changing: false,
      historyWarning: false,
      opening: Promise.resolve(undefined),
    };
    this.#owner = owner;
    owner.opening = observeSessionInputViews(
      {
        call: transport.call,
        current: () => this.#current(owner),
        sameOwner: () => this.#sameOwner(owner),
        cancelled: () => !owner.active,
        ownerWillChange: () => owner.changing,
        listen: transport.listen,
        isMethodNotFound: (error) =>
          error instanceof BridgeCallError &&
          error.kind === "rejected" &&
          typeof error.cause === "object" &&
          error.cause !== null &&
          "code" in error.cause &&
          error.cause.code === -32601,
        retire: transport.retire,
      },
      sessionId,
      {
        input: (input, epoch, source) => this.#input(owner, input, epoch, source),
        incomplete: (reason) => {
          if (!this.#current(owner)) return;
          if (reason.startsWith("实时输入缓存")) {
            if (owner.fresh || owner.historyWarning) return;
            owner.historyWarning = true;
          }
          this.scene.patch({ notice: reason });
        },
      },
    );
    void owner.opening.then(
      (observer) => {
        if (!this.#current(owner)) return;
        if (observer === undefined) {
          this.scene.patch({ notice: "当前后台不支持其他入口输入同步；请查看原会话历史。" });
          return;
        }
        owner.observer = observer;
        this.#drain(owner);
      },
      () => {
        if (this.#current(owner))
          this.scene.patch({ notice: "原会话输入同步未确认；请查看原会话历史。" });
      },
    );
  }

  #input(
    owner: InputOwner,
    input: SessionInputViewWire,
    epoch: string,
    source: "snapshot" | "live",
  ): void {
    if (!this.#current(owner)) return;
    const scoped = this.scene.snapshot.messages.filter(
      (message) =>
        message.input?.instanceId === owner.instanceId &&
        message.input.sessionId === owner.sessionId,
    );
    const present = scoped.some(
      (message) =>
        message.input?.recordId === input.recordId ||
        (input.submissionId !== undefined && message.input?.submissionId === input.submissionId),
    );
    if (
      !present &&
      scoped.filter((message) => message.input?.recordId !== undefined && !message.input.local)
        .length >= RECORDS
    ) {
      this.scene.patch({ notice: "实时输入显示额度已满；其他入口的新输入请查看会话历史。" });
      return;
    }
    const fingerprint = JSON.stringify([epoch, input]);
    const previous = owner.seen.get(input.recordId);
    if (previous !== undefined) {
      if (previous !== fingerprint)
        this.scene.patch({ notice: "原输入身份冲突；请查看会话历史。" });
      return;
    }
    if (owner.seen.size >= RECORDS) {
      const oldest = owner.seen.keys().next().value as string | undefined;
      if (oldest !== undefined) owner.seen.delete(oldest);
    }
    owner.seen.set(input.recordId, fingerprint);
    const merged = mergeStartedInput(
      this.scene.snapshot.messages,
      owner.instanceId,
      owner.sessionId,
      input,
      source === "snapshot" && !owner.fresh,
    );
    this.scene.patch({
      messages: merged.messages,
      ...(merged.conflict ? { notice: "原输入身份冲突，未合并；请查看会话历史。" } : {}),
    });
    if (
      !this.#current(owner) ||
      merged.conflict ||
      merged.local ||
      merged.complete ||
      !input.available
    )
      return;
    let reserved = owner.budget.records.get(input.recordId);
    if (reserved !== undefined && reserved.units !== input.units) {
      this.#unavailable(owner, input.recordId);
      this.scene.patch({ notice: "原输入长度冲突；请查看会话历史。" });
      return;
    }
    if (
      input.units > INPUT_UNITS ||
      owner.pending.length >= PENDING ||
      (reserved === undefined &&
        (owner.budget.records.size >= RECORDS || owner.budget.units + input.units > SESSION_UNITS))
    ) {
      this.#unavailable(owner, input.recordId, true);
      return;
    }
    if (reserved === undefined) {
      reserved = { units: input.units, delivered: false };
      owner.budget.records.set(input.recordId, reserved);
      owner.budget.units += input.units;
    }
    const reader = {};
    reserved.reader = reader;
    owner.pending.push({ input, reader });
    this.#drain(owner);
  }

  #unavailable(owner: InputOwner, recordId: string, budget = false): void {
    if (this.#current(owner))
      this.scene.patch({
        messages: finishInputRead(
          this.scene.snapshot.messages,
          owner.instanceId,
          owner.sessionId,
          recordId,
          undefined,
          budget,
        ),
      });
  }

  #drain(owner: InputOwner): void {
    if (owner.work !== undefined || owner.observer === undefined || !this.#current(owner)) return;
    const observer = owner.observer;
    const work = (async () => {
      while (this.#current(owner) && owner.pending.length > 0) {
        const pending = owner.pending.shift();
        if (pending === undefined) break;
        const { input, reader } = pending;
        let delivered = false;
        try {
          const text = await observer.read(input);
          if (this.#current(owner) && owner.budget.records.get(input.recordId)?.reader === reader) {
            this.scene.patch({
              messages: finishInputRead(
                this.scene.snapshot.messages,
                owner.instanceId,
                owner.sessionId,
                input.recordId,
                text,
              ),
            });
            delivered = true;
          }
        } catch {
          if (this.#current(owner) && owner.budget.records.get(input.recordId)?.reader === reader)
            this.#unavailable(owner, input.recordId);
        } finally {
          const original = owner.budget.records.get(input.recordId);
          if (original?.reader === reader) {
            delete original.reader;
            if (delivered) original.delivered = true;
            else if (!original.delivered) {
              owner.budget.records.delete(input.recordId);
              owner.budget.units -= input.units;
            }
          }
        }
      }
    })();
    owner.work = work;
    void work.then(
      () => {
        if (owner.work === work) delete owner.work;
        if (this.#current(owner) && owner.pending.length > 0) this.#drain(owner);
      },
      () => {
        if (owner.work === work) delete owner.work;
        if (this.#current(owner))
          this.scene.patch({ notice: "原输入读取未确认；请查看会话历史。" });
      },
    );
  }

  /** Lost transport has already retired the server selection; do not close its replacement. */
  disconnected(): void {
    const owner = this.#owner;
    if (owner === undefined) return;
    owner.changing = true;
    this.#owner = undefined;
    void this.#close(owner).catch(() => undefined);
  }

  close(): Promise<void> {
    const owner = this.#owner;
    return owner === undefined ? Promise.resolve() : this.#close(owner);
  }

  #close(owner: InputOwner): Promise<void> {
    if (owner.closing !== undefined) return owner.closing;
    owner.active = false;
    for (const { input, reader } of owner.pending) {
      const reserved = owner.budget.records.get(input.recordId);
      if (reserved?.reader !== reader) continue;
      delete reserved.reader;
      if (!reserved.delivered) {
        owner.budget.records.delete(input.recordId);
        owner.budget.units -= input.units;
      }
    }
    owner.pending.length = 0;
    owner.closing = (async () => {
      const [opened, worked] = await Promise.allSettled([
        owner.opening,
        owner.work ?? Promise.resolve(),
      ]);
      const failures: unknown[] = [];
      if (opened.status === "rejected") failures.push(opened.reason);
      if (worked.status === "rejected") failures.push(worked.reason);
      if (opened.status === "fulfilled" && opened.value !== undefined) {
        try {
          await opened.value.close();
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, "原输入观察关闭未确认。");
      if (this.#owner === owner) this.#owner = undefined;
    })();
    return owner.closing;
  }
}
