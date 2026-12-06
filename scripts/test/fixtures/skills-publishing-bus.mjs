// S5 actual ActionCommands + LeaseCommands over a finite transaction store, never SQLite IO.
import assert from "node:assert/strict";
export function finitePublishingBus({
  ActionCommands,
  LeaseCommands,
  state,
  storageError,
  executionSchema,
  actionBudget = 250000,
}) {
  assert.ok([250000, 450000].includes(actionBudget));
  const tasks = new Map();
  let now = 100;
  const clock = { now: () => now };
  const commands = {
    taskCards: () => [...tasks.values()].map((cell) => structuredClone(cell.task)),
    execute(label, run) {
      assert.ok(state.actions.length < actionBudget);
      const staged = new Map([...tasks].map(([id, cell]) => [id, structuredClone(cell.task)]));
      const draft = {
        read(kind, id) {
          assert.equal(kind, "task");
          const task = staged.get(id);
          return task ? { kind, value: task } : undefined;
        },
        sample(value) {
          return value;
        },
        emit(event) {
          assert.ok(event && typeof event.kind === "string");
        },
        add(change) {
          assert.equal(change.kind, "task.patch");
          const task = staged.get(change.id);
          assert.ok(task);
          if (change.set?.execution !== undefined) executionSchema.parse(change.set.execution);
          Object.assign(task, structuredClone(change.set ?? {}));
          for (const key of change.clear ?? []) delete task[key];
        },
      };
      const result = run(draft);
      state.storageFault?.(label);
      for (const [id, task] of staged) tasks.get(id).task = task;
      state.actions.push({ label });
      return result;
    },
  };
  const limits = { leaseTtlSeconds: 60 };
  const leases = new LeaseCommands(commands, clock, limits, 60);
  const actions = new ActionCommands(commands, leases, clock);
  const task = (id, agentId, title = "有限技能发布任务", generation = 1, extra = {}) => {
    assert.ok(tasks.size < 64 && !tasks.has(id));
    const cell = {
      task: {
        id,
        rootTaskId: id,
        title,
        acceptance: "fixed",
        status: "running",
        dependencies: [],
        acceptanceMet: false,
        createdAt: now,
        updatedAt: now,
        nextGeneration: generation + 1,
        lease: { agentId, generation, expiresAt: now + 60 },
        ...extra,
      },
    };
    tasks.set(id, cell);
    return cell;
  };
  const lookup = (id) => {
    assert.ok(tasks.has(id));
    return tasks.get(id);
  };
  const bus = {
    taskGet(id) {
      const stored = lookup(id).task;
      return {
        task: {
          id: stored.id,
          rootTaskId: stored.rootTaskId,
          ...(stored.parentTaskId === undefined ? {} : { parentTaskId: stored.parentTaskId }),
          title: stored.title,
          acceptance: stored.acceptance,
          status: stored.status,
          dependencies: [...stored.dependencies],
          acceptanceMet: stored.acceptanceMet,
          ...(stored.acceptanceEvidence === undefined
            ? {}
            : { acceptanceEvidence: stored.acceptanceEvidence }),
          ...(stored.failure === undefined ? {} : { failure: stored.failure }),
          createdAt: stored.createdAt,
          updatedAt: stored.updatedAt,
        },
        signals: [],
        ...(stored.lease === undefined
          ? {}
          : { lease: { taskId: stored.id, ...structuredClone(stored.lease) } }),
      };
    },
    claim(id, agentId) {
      const cell = lookup(id);
      assert.equal(cell.task.lease.agentId, agentId);
      return cell.task.lease;
    },
    assertExecution: (...args) => actions.assertExecution(...args),
    assertAction: (...args) => actions.assertAction(...args),
    beginAction: (...args) => actions.begin(...args),
    settleAction: (...args) => actions.settle(...args),
    executionSnapshot: (id) => actions.snapshot(id),
    renew: (...args) => leases.renew(...args),
    deposit(id, agentId, generation, kind, amount, note) {
      actions.assertExecution(id, agentId, generation);
      assert.equal(kind, "trail");
      assert.equal(amount, 1);
      assert.match(note, /^skill:/);
      assert.ok(state.busCalls.length < 128);
      state.busCalls.push({ id, agentId, generation, note });
    },
  };
  const approval = async (request) => {
    assert.ok(request.execution && request.approvalId);
    const { signal, taskId, grantId, ...identity } = request.execution;
    assert.equal(grantId, undefined);
    signal?.throwIfAborted();
    const input = { ...identity, approvalId: request.approvalId, ownerId: "fixture-human" };
    // Current ActionCommands approval schema owns all policy and identity checks.
    actions.requestApproval(taskId, input);
    const decision = (await state.approvalHook?.(request)) ?? "approved";
    actions.decideApproval(taskId, { ...input, decision });
    state.approvals.push({
      tool: request.tool,
      path: request.path,
      decision,
      preview: request.preview,
    });
    return decision;
  };
  return {
    bus,
    tasks,
    task,
    approval,
    actions,
    leases,
    expire() {
      now += 61;
    },
    storageFailure(message) {
      return new storageError(new Error(message));
    },
  };
}
