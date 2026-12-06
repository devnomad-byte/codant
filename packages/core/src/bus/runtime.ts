import type { Clock } from "./clock.js";
import { BusError } from "./signals.js";
import type { PheromoneBus } from "./bus.js";
import { MOCK_SCENARIOS } from "./model.js";
import type { MockAction, MockScenarioId, ModelAdapter } from "./model.js";
import { MockModelAdapter } from "./model.js";

export interface MockRuntimeOptions {
  readonly bus: PheromoneBus;
  readonly clock: Clock;
  readonly model?: ModelAdapter;
  /** 密度护栏（§6.3 第一层）：默认 8；产品上限由预算 AIMD 与收益实测另定。 */
  readonly maxConcurrentAnts?: number;
}

/**
 * mock 蚁运行时（DDD 04 §6）：进程内异步任务驱动的确定性闭环。
 * 密度默认独居——submit 只孵 1 蚁；增蚁只发生在就绪子任务多于空闲蚁且未达硬顶时。
 */
export class MockRuntime {
  readonly maxConcurrentAnts: number;
  #stopped = false;

  stop(): void {
    this.#stopped = true;
  }
  resume(): void {
    this.#stopped = false;
  }
  #bus: PheromoneBus;
  #clock: Clock;
  #model: ModelAdapter;
  #ants: MockAnt[] = [];
  #scenarios = new Map<string, MockScenarioId>();
  #turns = new Map<string, number>();
  #spawnSeq = 0;
  #pending: Promise<void> = Promise.resolve();

  constructor(options: MockRuntimeOptions) {
    this.#bus = options.bus;
    this.#clock = options.clock;
    this.#model = options.model ?? new MockModelAdapter();
    this.maxConcurrentAnts = options.maxConcurrentAnts ?? 8;
  }

  get antCount(): number {
    return this.#ants.length;
  }

  submit(input: { title: string; acceptance?: string; scenario?: string }): string {
    const requested = input.scenario ?? "simple";
    if (!(MOCK_SCENARIOS as readonly string[]).includes(requested)) {
      throw new BusError("unknownScenario", `Unknown mock scenario '${String(input.scenario)}'`);
    }
    const task = this.#bus.submit({
      title: input.title,
      ...(input.acceptance !== undefined ? { acceptance: input.acceptance } : {}),
    });
    this.#scenarios.set(task.id, requested as MockScenarioId);
    this.#spawn(1);
    return task.id;
  }

  /** 一步泵进：负载驱动增蚁 + 每只蚁走一步。daemon 定时器用 tick（自排空），测试用 pump（等待收敛）。 */
  tick(): void {
    if (this.#stopped) return;
    const idle = this.#ants.filter((ant) => ant.isIdle).length;
    const ready = this.#bus.sniff().length;
    if (ready > idle && this.#ants.length < this.maxConcurrentAnts) {
      this.#spawn(Math.min(ready - idle, this.maxConcurrentAnts - this.#ants.length));
    }
    const steps: Promise<void>[] = [];
    for (const ant of [...this.#ants]) {
      const step = ant.step();
      if (step !== undefined) steps.push(step);
    }
    if (steps.length > 0) {
      const batch = Promise.all(steps).then(
        () => undefined,
        () => undefined,
      );
      this.#pending = this.#pending.then(() => batch);
    }
  }

  #tickTimer: NodeJS.Timeout | undefined;
  #tickInterval = 100;

  stopTick(): void {
    if (this.#tickTimer !== undefined) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = undefined;
    }
  }

  resumeTick(): void {
    if (this.#tickTimer === undefined) {
      this.#tickTimer = setInterval(() => this.tick(), this.#tickInterval);
      this.#tickTimer.unref();
    }
  }

  async pump(): Promise<void> {
    this.tick();
    await this.#pending;
  }

  #spawn(count: number): void {
    for (let i = 0; i < count && this.#ants.length < this.maxConcurrentAnts; i += 1) {
      this.#spawnSeq += 1;
      const ant = new MockAnt(
        this.#bus,
        this.#model,
        this.#scenarios,
        this.#turns,
        `mock-ant-${this.#spawnSeq}`,
      );
      this.#ants.push(ant);
    }
  }
}

class MockAnt {
  readonly id: string;
  #bus: PheromoneBus;
  #model: ModelAdapter;
  #scenarios: Map<string, MockScenarioId>;
  #turns: Map<string, number>;
  #idle = true;
  #taskId: string | undefined;
  #generation = 0;

  constructor(
    bus: PheromoneBus,
    model: ModelAdapter,
    scenarios: Map<string, MockScenarioId>,
    turns: Map<string, number>,
    id: string,
  ) {
    this.#bus = bus;
    this.#model = model;
    this.#scenarios = scenarios;
    this.#turns = turns;
    this.id = id;
    bus.registerAgent({ id, caste: "worker" });
  }

  get isIdle(): boolean {
    return this.#idle;
  }

  step(): Promise<void> | undefined {
    if (this.#idle) {
      this.#tryClaim();
      return undefined;
    }
    return this.#runTurn();
  }

  #tryClaim(): void {
    const target = this.#bus.sniff()[0];
    if (target === undefined) return;
    try {
      const lease = this.#bus.claim(target.taskId, this.id);
      this.#generation = lease.generation;
      this.#taskId = target.taskId;
      this.#idle = false;
      this.#bus.setAgentStatus(this.id, "busy", target.taskId);
    } catch {
      // 认领竞争落败或依赖未满足：保持空闲，下个 tick 再试（M3 可观测）。
    }
  }

  async #runTurn(): Promise<void> {
    const taskId = this.#taskId ?? "";
    const view = this.#bus.taskGet(taskId).task;
    if (view.status !== "claimed" && view.status !== "running") {
      this.#goIdle();
      return;
    }
    const turn = (this.#turns.get(taskId) ?? 0) + 1;
    this.#turns.set(taskId, turn);
    const scenario = this.#scenarios.get(view.rootTaskId) ?? "simple";
    const role: "root" | "child" = taskId === view.rootTaskId ? "root" : "child";
    const action = await this.#model.decide({ scenario, role, turn });
    if (action.kind !== "stall" && action.kind !== "wait") {
      try {
        this.#bus.renew(taskId, this.id, this.#generation);
      } catch {
        this.#goIdle();
        return;
      }
    }
    try {
      this.#apply(taskId, action);
    } catch (error) {
      if (error instanceof BusError && error.code === "staleLease") {
        this.#goIdle();
        return;
      }
      // depositLimit 等脚本预期内的失败已由总线出事件（M6）；蚁继续下轮。
    }
    if (action.kind === "wait" || action.kind === "complete") this.#goIdle();
  }

  #apply(taskId: string, action: MockAction): void {
    switch (action.kind) {
      case "trail":
        this.#bus.deposit(taskId, this.id, this.#generation, "trail", 3);
        return;
      case "decompose": {
        const children = Array.from({ length: action.count }, (_unused, index) => ({
          title: `Subtask ${index + 1}`,
        }));
        this.#bus.decompose(taskId, this.id, this.#generation, children);
        return;
      }
      case "alarm":
        this.#bus.deposit(taskId, this.id, this.#generation, "alarm", 5, "mock alarm");
        return;
      case "resolve": {
        const alarm = this.#bus.unresolvedAlarms(taskId)[0];
        if (alarm !== undefined) this.#bus.resolveAlarm(alarm, this.id, this.#generation);
        return;
      }
      case "overdeposit":
        this.#bus.deposit(taskId, this.id, this.#generation, "trail", action.amount);
        return;
      case "stall":
        return;
      case "wait":
        this.#bus.release(taskId, this.id, this.#generation);
        return;
      case "complete":
        this.#bus.setAcceptance(taskId, this.id, this.#generation, "mock acceptance evidence");
        this.#bus.release(taskId, this.id, this.#generation);
        return;
    }
  }

  #goIdle(): void {
    this.#bus.setAgentStatus(this.id, "idle");
    this.#idle = true;
    this.#taskId = undefined;
    this.#generation = 0;
  }
}
