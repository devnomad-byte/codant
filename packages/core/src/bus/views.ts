import type { Clock } from "./clock.js";
import type { EventLog } from "./events.js";
import { ARBITRATION_WEIGHT } from "./signals.js";
import type { BusLimits, PheromoneType, Signal } from "./signals.js";
import type { TaskCard, TaskStatus } from "./task.js";

export interface AgentRecord {
  readonly id: string;
  readonly caste: string;
  status: "idle" | "busy" | "stopped";
  currentTaskId?: string;
  heartbeatAt: number;
}

export interface TaskPublicView {
  readonly id: string;
  readonly rootTaskId: string;
  readonly parentTaskId?: string;
  readonly title: string;
  readonly acceptance: string;
  readonly status: TaskStatus;
  readonly dependencies: string[];
  readonly acceptanceMet: boolean;
  readonly acceptanceEvidence?: string;
  readonly failure?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface LeaseView {
  taskId: string;
  agentId: string;
  generation: number;
  expiresAt: number;
}

export interface SignalView {
  id: string;
  type: PheromoneType;
  depositor: string;
  amount: number;
  depositedAt: number;
  expiresAt: number;
  note?: string;
  resolved?: { by: string; at: number };
}

export interface SniffedTask {
  taskId: string;
  title: string;
  score: number;
  concentrations: Readonly<Record<PheromoneType, number>>;
}

export interface BusStateView {
  tasks: TaskPublicView[];
  signals: { taskId: string; type: PheromoneType; effective: number; count: number }[];
  agents: AgentRecord[];
  lastSeq: number;
}

export function taskView(task: TaskCard): TaskPublicView {
  return {
    id: task.id,
    rootTaskId: task.rootTaskId,
    ...(task.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}),
    title: task.title,
    acceptance: task.acceptance,
    status: task.status,
    dependencies: [...task.dependencies],
    acceptanceMet: task.acceptanceMet,
    ...(task.acceptanceEvidence !== undefined
      ? { acceptanceEvidence: task.acceptanceEvidence }
      : {}),
    ...(task.failure !== undefined ? { failure: task.failure } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export function signalView(signal: Signal): SignalView {
  return {
    id: signal.id,
    type: signal.type,
    depositor: signal.depositor,
    amount: signal.amount,
    depositedAt: signal.depositedAt,
    expiresAt: signal.expiresAt,
    ...(signal.note !== undefined ? { note: signal.note } : {}),
    ...(signal.resolved !== undefined ? { resolved: { ...signal.resolved } } : {}),
  };
}

interface SignalSummary {
  effective: Record<PheromoneType, number>;
  count: Record<PheromoneType, number>;
}

export function signalSummary(
  taskId: string,
  signals: ReadonlyMap<string, Signal[]>,
  clock: Clock,
): SignalSummary {
  const result: Record<PheromoneType, number> = {
    alarm: 0,
    intent: 0,
    doubt: 0,
    trail: 0,
    success: 0,
  };
  const count: Record<PheromoneType, number> = {
    alarm: 0,
    intent: 0,
    doubt: 0,
    trail: 0,
    success: 0,
  };
  const now = clock.now();
  const liveSignals = (signals.get(taskId) ?? []).filter(
    (signal) => signal.expiresAt > now && signal.resolved === undefined,
  );
  for (const signal of liveSignals) {
    result[signal.type] += signal.amount;
    count[signal.type] += 1;
  }
  return { effective: result, count };
}

export function effectiveConcentrations(
  taskId: string,
  signals: ReadonlyMap<string, Signal[]>,
  clock: Clock,
): Record<PheromoneType, number> {
  return signalSummary(taskId, signals, clock).effective;
}

/** 累计沉积（审计账本，单调不减）：含过期与已解决信号。 */
export function depositedTotals(
  taskId: string,
  signals: ReadonlyMap<string, Signal[]>,
): Record<PheromoneType, number> {
  const result: Record<PheromoneType, number> = {
    alarm: 0,
    intent: 0,
    doubt: 0,
    trail: 0,
    success: 0,
  };
  for (const signal of signals.get(taskId) ?? []) result[signal.type] += signal.amount;
  return result;
}

export function sniffTasks(
  tasks: Iterable<TaskCard>,
  depsCompleted: (task: TaskCard) => boolean,
  concentrationsForTask: (taskId: string) => Record<PheromoneType, number>,
  limits: BusLimits,
): SniffedTask[] {
  const ready: SniffedTask[] = [];
  for (const task of tasks) {
    if (task.status !== "pending" || !depsCompleted(task)) continue;
    const concentrations = concentrationsForTask(task.id);
    let score = 0;
    for (const type of Object.keys(concentrations) as PheromoneType[]) {
      score += ARBITRATION_WEIGHT[type] * concentrations[type];
    }
    ready.push({ taskId: task.id, title: task.title, score, concentrations });
  }
  ready.sort((a, b) => b.score - a.score || a.taskId.localeCompare(b.taskId));
  return ready.slice(0, limits.sniffTopK);
}

export function taskGetView(
  task: TaskCard,
  storedSignals: Signal[],
): { task: TaskPublicView; lease?: LeaseView; signals: SignalView[] } {
  const signals = storedSignals.map((signal) => signalView(signal));
  const view: { task: TaskPublicView; lease?: LeaseView; signals: SignalView[] } = {
    task: taskView(task),
    signals,
  };
  if (task.lease !== undefined) {
    view.lease = {
      taskId: task.id,
      agentId: task.lease.agentId,
      generation: task.lease.generation,
      expiresAt: task.lease.expiresAt,
    };
  }
  return view;
}

export function taskListView(
  tasks: Iterable<TaskCard>,
  cursor: string | undefined,
  limit: number,
): { data: TaskPublicView[]; nextCursor?: string } {
  const sorted = [...tasks].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const cursorIndex = cursor === undefined ? -1 : sorted.findIndex((task) => task.id === cursor);
  const startIndex =
    cursor === undefined ? 0 : cursorIndex === -1 ? sorted.length : cursorIndex + 1;
  const page = sorted.slice(startIndex, startIndex + limit);
  const result: { data: TaskPublicView[]; nextCursor?: string } = {
    data: page.map((task) => taskView(task)),
  };
  const last = page.at(-1);
  if (last !== undefined && sorted.at(-1)?.id !== last.id) result.nextCursor = last.id;
  return result;
}

export function stateView(
  scope: TaskCard[],
  summaryForTask: (taskId: string) => SignalSummary,
  agents: ReadonlyMap<string, AgentRecord>,
  log: Pick<EventLog, "lastSeq">,
): BusStateView {
  const signals: BusStateView["signals"] = [];
  for (const task of scope) {
    const { effective: concentrations, count } = summaryForTask(task.id);
    for (const type of Object.keys(concentrations) as PheromoneType[]) {
      if (concentrations[type] > 0) {
        signals.push({
          taskId: task.id,
          type,
          effective: concentrations[type],
          count: count[type],
        });
      }
    }
  }
  return {
    tasks: scope.map((task) => taskView(task)),
    signals,
    agents: [...agents.values()].map((agent) => ({ ...agent })),
    lastSeq: log.lastSeq(),
  };
}
