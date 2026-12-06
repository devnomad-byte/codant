import { ThresholdTable, circuitBreakerUntil, schedulerStatePath } from "@codant/core/ant";
import type { AntKind } from "@codant/core/ant";
import type { PheromoneBus } from "@codant/core/bus";
import type { SchedulerObservation } from "./task-query-source.js";

/** One runtime owns threshold IO; accepted work survives stop, new work does not. */
export class ScoutThresholdState {
  readonly #path: string;
  readonly #persist: boolean;
  readonly #onError: (error: unknown) => void;
  #closed = false;
  #table: ThresholdTable | undefined;
  #loading: Promise<ThresholdTable> | undefined;
  #saving = 0;
  #saveTail: Promise<void> = Promise.resolve();
  #source = "unloaded-default";
  #revision = 0;
  #savedRevision = 0;
  #saveFailed = false;
  #circuitOpenUntil: number | undefined;
  #alarmSource: { parentTaskId: string; alarm: number } | undefined;

  constructor(deps: { dataDir?: string; persist: boolean; onError: (error: unknown) => void }) {
    this.#path = schedulerStatePath(deps.dataDir);
    this.#persist = deps.persist;
    this.#onError = deps.onError;
  }

  get source(): string {
    return this.#source;
  }

  get circuitOpenUntil(): number | undefined {
    return this.#circuitOpenUntil;
  }
  get alarmSource(): Readonly<{ parentTaskId: string; alarm: number }> | undefined {
    return this.#alarmSource;
  }

  observeAlarm(bus: PheromoneBus, parentTaskId: string, alarm: number, now: number): void {
    if (this.#circuitOpenUntil !== undefined && this.#circuitOpenUntil > now) return;
    const original = this.#alarmSource;
    if (original !== undefined) {
      const currentAlarm = bus.effectiveConcentrations(original.parentTaskId).alarm;
      const until = circuitBreakerUntil(currentAlarm, now);
      if (until !== undefined) {
        this.#circuitOpenUntil = until;
        this.#alarmSource = { parentTaskId: original.parentTaskId, alarm: currentAlarm };
        return;
      }
    }
    this.#circuitOpenUntil = circuitBreakerUntil(alarm, now);
    this.#alarmSource = this.#circuitOpenUntil === undefined ? undefined : { parentTaskId, alarm };
  }

  get status(): { source: string; unsaved: boolean; pendingSaves: number; saveFailed: boolean } {
    return {
      source: this.#source,
      unsaved: this.#persist && this.#revision !== this.#savedRevision,
      pendingSaves: this.#saving,
      saveFailed: this.#saveFailed,
    };
  }

  get hasActiveWork(): boolean {
    return this.#loading !== undefined || this.#saving > 0;
  }

  /** Observe only already loaded state; this must never load, reassess or save thresholds. */
  get observation(): SchedulerObservation["threshold"] {
    const original = this.#alarmSource;
    return {
      loaded: this.#table !== undefined,
      ...this.status,
      ...(original === undefined || this.#circuitOpenUntil === undefined
        ? {}
        : { circuit: { ...original, until: this.#circuitOpenUntil } }),
    };
  }

  ensure(): Promise<ThresholdTable> {
    if (this.#table !== undefined) return Promise.resolve(this.#table);
    if (this.#loading !== undefined) return this.#loading;
    if (this.#closed) return Promise.reject(new Error("调度阈值状态已停止"));
    if (!this.#persist) {
      this.#source = "disabled-default";
      this.#table = new ThresholdTable();
      return Promise.resolve(this.#table);
    }
    const loading = Promise.resolve().then(async () => {
      try {
        this.#table = await ThresholdTable.load(this.#path, (source) => {
          this.#source = source;
        });
      } catch (error) {
        this.#source = "error-default";
        this.#table = new ThresholdTable();
        this.#onError(new Error("调度阈值载入失败，当前使用默认值", { cause: error }));
      }
      return this.#table;
    });
    this.#loading = loading;
    const clear = (): void => {
      if (this.#loading === loading) this.#loading = undefined;
    };
    void loading.then(clear, clear);
    return loading;
  }

  reinforce(caste: string, kind: AntKind, success: boolean): void {
    if (this.#closed || this.#table === undefined) throw new Error("调度阈值状态未开放");
    this.#table.reinforce(caste, kind, success);
    this.#revision += 1;
  }

  save(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("调度阈值状态已停止"));
    if (!this.#persist || this.#table === undefined) return Promise.resolve();
    const snapshot = new ThresholdTable(this.#table.toJSON());
    const revision = this.#revision;
    this.#saving += 1;
    const saving = this.#saveTail.then(async () => {
      try {
        await snapshot.save(this.#path);
        this.#savedRevision = revision;
        this.#saveFailed = false;
      } catch (error) {
        this.#saveFailed = true;
        this.#onError(new Error("调度阈值保存失败，旧文件保留", { cause: error }));
        throw error;
      } finally {
        this.#saving -= 1;
      }
    });
    // A failed predecessor cannot skip an already accepted later snapshot.
    this.#saveTail = saving.catch(() => undefined);
    return saving;
  }

  stop(): void {
    this.#closed = true;
  }

  async drain(): Promise<void> {
    // Only these already accepted operations; failures are reported to the runtime owner.
    const loading = this.#loading;
    const saving = this.#saveTail;
    await Promise.all([loading, saving]);
  }
}
