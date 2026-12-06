import { BusStorageError } from "@codant/core/bus";
import type { ExecutionLease, HuntExecutionRoot } from "@codant/core/ant";
import type { ModelClient } from "@codant/core/model";
import { ScoutArtifact } from "./scout-artifact.js";
import { HuntAcceptedTaskPlan } from "./hunt-accepted-task-plan.js";

/** Retain the original foreground interest until its TaskRecord or admission handoff settles. */
export function scoutForeground(
  model: ModelClient,
  taskId?: string,
): ReturnType<ModelClient["beginForeground"]> {
  const interest = model.beginForeground();
  try {
    if (taskId !== undefined) interest.attach(taskId);
    return interest;
  } catch (error) {
    interest.release();
    throw error;
  }
}

/** Preserve the execution cause when a required observation or tail also fails. */
export function scoutTaskFailure(primary: unknown, secondary: unknown, message: string): unknown {
  if (primary === secondary) return primary;
  const cause = new AggregateError([primary, secondary], message, { cause: primary });
  return primary instanceof BusStorageError || secondary instanceof BusStorageError
    ? new BusStorageError(cause)
    : cause;
}

type Identity = { agentId: string; generation: number };
type StartupReceipt = {
  factConfirmed: boolean;
  terminal: "pending" | "confirmed" | "superseded";
  failure: unknown;
};
type OwnedTask = {
  controller: AbortController;
  done: Promise<void>;
  returned: boolean;
  identity?: Identity;
  antId?: string;
};
type TaskRecord = OwnedTask & {
  businessDone: Promise<void>;
  finish: () => void;
  resources?: () => void;
  execution?: ExecutionLease;
  artifact?: ScoutArtifact;
  finalizeFailure?: () => void;
  startup?: StartupReceipt;
  huntPlan?: HuntAcceptedTaskPlan;
};

/** Keep physical task completion independent of bus state and registry visibility. */
export class ScoutTaskOwner {
  readonly #tasks = new Map<string, TaskRecord>();
  readonly #finishers = new Set<Promise<void>>();
  #settling = false;
  constructor(
    private readonly onError: (error: unknown) => void,
    private readonly onSettled: (taskId: string) => void,
    private readonly onProgress?: () => void,
    private readonly onStart?: (taskId: string) => () => void,
  ) {}

  get hasActiveWork(): boolean {
    return this.#tasks.size > 0 || this.#finishers.size > 0;
  }

  get taskIds(): readonly string[] {
    return [...this.#tasks.keys()];
  }

  capture(taskId: string): Readonly<OwnedTask> | undefined {
    return this.#tasks.get(taskId);
  }

  /** Bind only while the original Worker registration owns this physical record. */
  bindHuntPlan(taskId: string, plan: HuntAcceptedTaskPlan): void {
    HuntAcceptedTaskPlan.assert(plan);
    const task = this.#tasks.get(taskId);
    if (
      task === undefined ||
      task.returned ||
      task.huntPlan !== undefined ||
      task.execution === undefined
    )
      throw new Error("原TaskRecord不能替换检查选择或在执行结束后绑定");
    task.execution.assertCurrent();
    task.huntPlan = plan;
  }

  captureHuntPlan(taskId: string): HuntAcceptedTaskPlan | undefined {
    const task = this.#tasks.get(taskId);
    if (task?.huntPlan === undefined) return;
    if (task.returned) throw new Error("原检查选择所属TaskRecord已返回");
    task.execution?.assertCurrent();
    HuntAcceptedTaskPlan.assert(task.huntPlan);
    return task.huntPlan;
  }

  bindLease(taskId: string, identity: Identity): void {
    const task = this.#tasks.get(taskId);
    if (task === undefined || task.identity !== undefined)
      throw new Error(`Task '${taskId}' cannot replace its original identity`);
    task.identity = { agentId: identity.agentId, generation: identity.generation };
  }

  bindAnt(taskId: string, antId: string): void {
    const task = this.#tasks.get(taskId);
    if (task === undefined) throw new Error(`Task '${taskId}' has no physical owner`);
    task.antId = antId;
  }

  bindResources(taskId: string, resources: () => void): void {
    const task = this.#tasks.get(taskId);
    if (task === undefined || task.resources !== undefined)
      throw new Error(`Task '${taskId}' cannot replace its original resources`);
    task.resources = resources;
  }

  assertResources(taskId: string): void {
    const task = this.#tasks.get(taskId);
    if (task?.resources === undefined)
      throw new Error(`Task '${taskId}' has no original resource proof`);
    task.resources();
  }

  holdExecution(taskId: string, execution: ExecutionLease): boolean {
    const task = this.#tasks.get(taskId);
    if (task === undefined) return false;
    if (execution.taskId !== taskId || task.execution !== undefined)
      throw new Error(`Task '${taskId}' cannot replace its original execution`);
    task.execution = execution;
    return true;
  }

  /** Same original TaskRecord/lease; an artifact path or caller-shaped capability is insufficient. */
  holdArtifact(taskId: string, execution: ExecutionLease, artifact: ScoutArtifact): void {
    if (!(artifact instanceof ScoutArtifact)) throw new Error("工件不是同原ScoutArtifact实体");
    const task = this.#tasks.get(taskId),
      identity = task?.identity,
      original = artifact.retained.identity;
    if (
      task === undefined ||
      task.execution !== execution ||
      task.artifact !== undefined ||
      identity === undefined ||
      original.taskId !== taskId ||
      original.agentId !== identity.agentId ||
      original.generation !== identity.generation
    )
      throw new Error("工件缺同原TaskRecord/执行租约，不能登记执行根");
    task.artifact = artifact;
  }

  executionFor(taskId: string): ExecutionLease | undefined {
    return this.#tasks.get(taskId)?.execution;
  }

  /** Pure original-entity match; it does not authorize IO or replace a fresh root/lease check. */
  matchesSourceBinding(
    taskId: string,
    binding: Readonly<{
      record: Readonly<OwnedTask>;
      execution: ExecutionLease;
      artifact: ScoutArtifact;
      identity: Readonly<Identity>;
      huntPlan: HuntAcceptedTaskPlan | undefined;
      root: HuntExecutionRoot;
    }>,
  ): boolean {
    const task = this.#tasks.get(taskId);
    if (
      task === undefined ||
      task !== binding.record ||
      task.returned ||
      task.execution !== binding.execution ||
      task.artifact !== binding.artifact ||
      task.identity !== binding.identity ||
      task.huntPlan !== binding.huntPlan ||
      binding.root.identity.taskId !== taskId ||
      binding.root.identity.agentId !== binding.identity.agentId ||
      binding.root.identity.generation !== binding.identity.generation ||
      !binding.artifact.ownsExecution(binding.root)
    )
      return false;
    if (binding.huntPlan !== undefined) HuntAcceptedTaskPlan.assert(binding.huntPlan);
    return true;
  }

  /** Only the same original record's artifact may produce or receive a host handoff. */
  captureArtifact(taskId: string): ScoutArtifact | undefined {
    const task = this.#tasks.get(taskId),
      artifact = task?.artifact,
      identity = task?.identity;
    if (task === undefined || artifact === undefined) return;
    task.execution?.assertCurrent();
    const root = artifact.describeExecution();
    artifact.assertExecution(root);
    if (
      identity === undefined ||
      task.returned ||
      root.identity.taskId !== taskId ||
      root.identity.agentId !== identity.agentId ||
      root.identity.generation !== identity.generation
    )
      throw new Error("原工件缺当前TaskRecord身份，不能交接成果");
    return artifact;
  }

  captureExecutionRoot(taskId: string): HuntExecutionRoot | undefined {
    const task = this.#tasks.get(taskId),
      artifact = task?.artifact,
      identity = task?.identity;
    if (task === undefined || artifact === undefined) return;
    task.execution?.assertCurrent();
    const root = artifact.describeExecution();
    artifact.assertExecution(root);
    if (
      identity === undefined ||
      root.identity.taskId !== taskId ||
      root.identity.agentId !== identity.agentId ||
      root.identity.generation !== identity.generation
    )
      throw new Error("原工件执行根与TaskRecord身份不符");
    return root;
  }

  deferFailure(taskId: string, finalizeFailure: () => void): boolean {
    const task = this.#tasks.get(taskId);
    if (task === undefined) return false;
    if (task.finalizeFailure !== undefined)
      throw new Error(`Task '${taskId}' already owns its failure bookkeeping`);
    task.finalizeFailure = finalizeFailure;
    return true;
  }

  holdStartupFailure(taskId: string, failure: unknown): StartupReceipt {
    const task = this.#tasks.get(taskId);
    if (task === undefined || task.startup !== undefined)
      throw new Error(`Task '${taskId}' cannot replace its original startup receipt`);
    return (task.startup = { factConfirmed: false, terminal: "pending", failure });
  }

  /** Explicit pre-consume failure; absence of model history never establishes this fact. */
  startupFailure(
    taskId: string,
    original: ReturnType<ScoutTaskOwner["capture"]>,
  ): Readonly<Identity & { taskId: string; failure: unknown }> | undefined {
    const task = this.#tasks.get(taskId);
    if (
      task === undefined ||
      task !== original ||
      !task.returned ||
      task.identity === undefined ||
      task.startup?.factConfirmed !== true ||
      task.startup.terminal !== "confirmed"
    )
      return;
    return Object.freeze({ taskId, ...task.identity, failure: task.startup.failure });
  }

  #settle(taskId: string, task: TaskRecord): { error: unknown } | undefined {
    if (!task.returned || this.#tasks.get(taskId) !== task) return;
    try {
      task.resources?.();
      if (task.startup !== undefined && !task.startup.factConfirmed) throw task.startup.failure;
      const finalize = task.finalizeFailure;
      delete task.finalizeFailure; // A refused or unknown submission is never retried by drain.
      finalize?.();
      if (task.startup?.terminal === "pending") throw task.startup.failure;
      task.execution?.close();
      this.onSettled(taskId);
      this.#tasks.delete(taskId);
      task.finish();
    } catch (error) {
      try {
        this.onError(error);
      } catch (observer) {
        return { error: scoutTaskFailure(error, observer, "任务收束及通知均未确认") };
      }
      return { error };
    }
  }

  settleResources(): unknown[] {
    if (this.#settling) return [];
    this.#settling = true;
    const original = [...this.#tasks];
    const failures = new Map<string, unknown>();
    try {
      let progress: boolean;
      do {
        progress = false;
        for (const [id, task] of original) {
          if (this.#tasks.get(id) !== task) continue;
          const failure = this.#settle(id, task);
          if (this.#tasks.get(id) !== task) {
            failures.delete(id);
            progress = true;
          } else if (failure !== undefined) failures.set(id, failure.error);
        }
      } while (progress);
      return [...failures.values()];
    } finally {
      this.#settling = false;
      this.onProgress?.(); // Original records are gone; finisher-only logical progress also counts.
    }
  }

  finish(setup: () => Promise<void>): void {
    let resolve!: () => void;
    const done = new Promise<void>((complete) => {
      resolve = complete;
    });
    this.#finishers.add(done);
    const settle = (): void => {
      this.#finishers.delete(done);
      resolve();
      this.settleResources();
    };
    try {
      void setup().catch(this.onError).finally(settle);
    } catch (error) {
      settle();
      throw error;
    }
  }

  start(taskId: string, setup: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    if (this.#tasks.has(taskId)) throw new Error(`Task '${taskId}' is already active`);
    let release: (() => void) | undefined;
    try {
      release = this.onStart?.(taskId);
    } catch (error) {
      this.onError(error);
    }
    let resolve!: () => void;
    let returned!: () => void;
    const task: TaskRecord = {
      controller: new AbortController(),
      done: new Promise<void>((done) => {
        resolve = done;
      }),
      businessDone: new Promise<void>((done) => {
        returned = done;
      }),
      returned: false,
      finish: () => resolve(),
    };
    this.#tasks.set(taskId, task);
    if (release !== undefined) void task.done.then(release).catch(this.onError);
    const settle = (): void => {
      task.returned = true;
      returned();
      this.settleResources();
    };
    try {
      void setup(task.controller.signal).catch(this.onError).finally(settle);
    } catch (error) {
      settle();
      throw error;
    }
    return task.done;
  }

  stop(): void {
    for (const task of this.#tasks.values()) task.controller.abort();
  }

  async drainBusiness(): Promise<void> {
    for (;;) {
      const active = [...this.#tasks.values()].filter((task) => !task.returned);
      if (active.length === 0) return;
      await Promise.all(active.map((task) => task.businessDone));
    }
  }

  async drain(): Promise<void> {
    while (this.hasActiveWork)
      await Promise.all(
        [...this.#tasks.values()].map((task) => task.done).concat([...this.#finishers]),
      );
  }
}
