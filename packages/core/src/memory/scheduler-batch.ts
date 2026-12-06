import type { JobRow } from "./jobs.js";

type MemoryBatchCursor = Readonly<Pick<JobRow, "created_at" | "job_key">>;
export interface MemoryBatchPass {
  readonly cursors: Map<string, MemoryBatchCursor>;
  readonly afterCursor: boolean;
  count: number;
}
interface MemoryBatchChain {
  readonly sessionsDir: string;
  cursors: Map<string, MemoryBatchCursor>;
  mode: "continuation" | "fresh";
  needsFreshPass: boolean;
  dueAt: number;
  inFlight: boolean;
  paused: boolean;
}

/** One bounded continuation owner; the host and scheduler retain all actual work. */
export class MemoryBatchOwner {
  #timer: NodeJS.Timeout | undefined;
  #chain: MemoryBatchChain | undefined;
  #activity = 0;
  #stopped = false;

  constructor(
    private readonly deps: {
      readonly maxJobs: number;
      readonly allowed: () => boolean;
      readonly onReady:
        ((sessionsDir: string, run: () => Promise<void>) => Promise<void>) | undefined;
      readonly onFailure: (error: unknown) => void;
      readonly onScheduled: () => void;
      readonly run: (
        sessionsDir: string,
        pass: MemoryBatchPass,
        isCurrent: () => boolean,
      ) => Promise<boolean>;
    },
  ) {}

  externalStarted(): void {
    this.#activity += 1;
  }

  externalSettled(sessionsDir: string, pass: MemoryBatchPass): void {
    if (
      !this.deps.onReady ||
      this.#stopped ||
      !this.deps.allowed() ||
      !Number.isSafeInteger(this.deps.maxJobs) ||
      this.deps.maxJobs <= 0
    )
      return;
    let chain = this.#chain;
    if (chain !== undefined && chain.sessionsDir !== sessionsDir) {
      this.deps.onFailure(new Error("记忆续批原会话目录不一致，未合并另一目录"));
      return;
    }
    if (chain === undefined && pass.count >= this.deps.maxJobs) {
      chain = {
        sessionsDir,
        cursors: pass.cursors,
        mode: "continuation",
        needsFreshPass: false,
        dueAt: Date.now() + 1_000,
        inFlight: false,
        paused: false,
      };
      this.#chain = chain;
    } else if (chain !== undefined && pass.count >= this.deps.maxJobs) {
      chain.needsFreshPass = true;
    }
    if (chain === undefined) return;
    if (chain.paused && !chain.inFlight) {
      chain.paused = false;
      chain.dueAt = Date.now() + 1_000;
    }
    this.#arm(chain);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#chain = undefined;
  }

  #current(chain: MemoryBatchChain): boolean {
    return !this.#stopped && this.#chain === chain && this.deps.allowed();
  }

  #arm(chain: MemoryBatchChain): void {
    if (!this.#current(chain) || this.#timer !== undefined || chain.inFlight || chain.paused)
      return;
    try {
      const delay = Math.max(1_000, Math.min(2_147_483_647, chain.dueAt - Date.now()));
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (this.#current(chain)) this.#dispatch(chain);
      }, delay);
      this.#timer.unref();
      this.deps.onScheduled();
    } catch (error) {
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      this.#timer = undefined;
      chain.paused = true;
      this.deps.onFailure(error);
    }
  }

  #dispatch(chain: MemoryBatchChain): void {
    const host = this.deps.onReady;
    if (host === undefined || !this.#current(chain) || chain.inFlight) return;
    chain.inFlight = true;
    const activity = this.#activity;
    let accepting = true,
      invoked = false;
    let work: Promise<void> | undefined;
    const run = (): Promise<void> => {
      if (!accepting || invoked) return Promise.reject(new Error("记忆续批能力已使用或过期"));
      invoked = true;
      work = this.#continue(chain);
      return work;
    };
    const owned = Promise.resolve().then(async () => {
      let failure: unknown;
      let failed = false;
      try {
        await host(chain.sessionsDir, run);
      } catch (error) {
        failed = true;
        failure = error;
      } finally {
        accepting = false;
      }
      if (work !== undefined) {
        try {
          await work;
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          } else if (failure !== error) {
            failure = new AggregateError([failure, error], "记忆续批及宿主结算均未确认", {
              cause: failure,
            });
          }
        }
      }
      if (failed) throw failure;
    });
    void owned.then(
      () => {
        if (this.#chain !== chain) return;
        chain.inFlight = false;
        if (!invoked) {
          chain.paused = true;
          if (activity !== this.#activity) {
            chain.paused = false;
            chain.dueAt = Date.now() + 1_000;
          }
        }
        this.#arm(chain);
      },
      (error: unknown) => {
        if (this.#chain !== chain) return;
        chain.inFlight = false;
        this.#chain = undefined;
        if (!this.#stopped && this.deps.allowed()) this.deps.onFailure(error);
      },
    );
  }

  async #continue(chain: MemoryBatchChain): Promise<void> {
    if (!this.#current(chain)) return;
    const pass: MemoryBatchPass = {
      cursors: chain.mode === "fresh" ? new Map() : new Map(chain.cursors),
      afterCursor: chain.mode === "continuation",
      count: 0,
    };
    if (!(await this.deps.run(chain.sessionsDir, pass, () => this.#current(chain)))) return;
    if (!this.#current(chain)) return;
    if (pass.count >= this.deps.maxJobs) {
      chain.cursors = pass.cursors;
      chain.mode = "continuation";
      chain.dueAt = Date.now() + 1_000;
    } else if (chain.needsFreshPass) {
      chain.needsFreshPass = false;
      chain.cursors = new Map();
      chain.mode = "fresh";
      chain.dueAt = Date.now() + 1_000;
    } else {
      this.#chain = undefined;
    }
  }
}
