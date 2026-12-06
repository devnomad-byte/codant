// Explicit finite peripherals; actual config/Manager/actions/rounds/audit/append consumers remain source-loaded.
import assert from "node:assert/strict";

export function createMcpRuntimeHost(ports) {
  const { guard, deny } = ports,
    trace = [],
    factory = [],
    models = [];
  const event = guard((kind, value = {}) => {
    assert.ok(trace.length < 2048);
    trace.push({ kind, ...value });
  });
  const makeBus = guard(() => {
    const actions = new Map(),
      tasks = new Map([
        [
          "task-runtime",
          {
            id: "task-runtime",
            rootTaskId: "task-runtime",
            title: "ordinary task",
            acceptance: "ordinary result",
          },
        ],
      ]);
    const bus = {
      current: true,
      collaboration: [],
      appendCollaborationEvidence: guard((original) => {
        assert.ok(original && typeof original === "object" && bus.collaboration.length < 32);
        bus.collaboration.push(original);
        event("collaboration-evidence");
      }),
      actions,
      trace,
      assertExecution: guard((taskId, agentId, generation) => {
        assert.ok(
          tasks.has(taskId) && typeof agentId === "string" && Number.isSafeInteger(generation),
        );
        if (!bus.current) throw new Error("finite execution authority lost");
      }),
      beginAction: guard((taskId, identity, permit) => {
        bus.assertExecution(taskId, identity.agentId, identity.generation);
        assert.ok(actions.size < 32 && !actions.has(identity.actionId));
        assert.equal(identity.kind, "mcp");
        assert.deepEqual(
          Array.from(identity.resources, (row) => row.kind),
          ["global"],
        );
        assert.ok(["policy", "approval"].includes(permit.kind));
        actions.set(identity.actionId, { identity, permit, outcome: "entered" });
        event("action-enter", { actionId: identity.actionId });
      }),
      assertAction: guard((taskId, identity) => {
        bus.assertExecution(taskId, identity.agentId, identity.generation);
        const row = actions.get(identity.actionId);
        assert.ok(row && row.identity.fingerprint === identity.fingerprint);
      }),
      settleAction: guard((taskId, identity) => {
        assert.ok(tasks.has(taskId));
        const row = actions.get(identity.actionId);
        assert.ok(row && row.identity.fingerprint === identity.fingerprint);
        assert.ok(["succeeded", "failed", "unknown"].includes(identity.outcome));
        row.outcome = identity.outcome;
        event("action-settle", { actionId: identity.actionId, outcome: identity.outcome });
      }),
      taskGet: guard((taskId) => {
        assert.ok(tasks.has(taskId));
        return { task: tasks.get(taskId) };
      }),
      appendEvidence: guard((taskId, text) => {
        assert.ok(tasks.has(taskId) && typeof text === "string" && text.length <= 16_384);
        event("task-evidence");
      }),
      submit: guard((input) => {
        assert.ok(tasks.size < 8);
        const id = "finite-task-" + tasks.size;
        const task = { ...input, id, rootTaskId: id };
        tasks.set(id, task);
        return task;
      }),
      claim: guard((taskId, agentId) => {
        assert.ok(tasks.has(taskId));
        return { generation: 1, agentId };
      }),
      sweep: guard(() => event("bus-sweep")),
    };
    return bus;
  });
  const makeLease = guard(
    (bus, taskId = "task-runtime", agentId = "ant-runtime", generation = 1) => ({
      assertCurrent: guard(() => bus.assertExecution(taskId, agentId, generation)),
      assertFor: guard((candidate, task, agent, epoch) => {
        assert.equal(candidate, bus);
        assert.equal(task, taskId);
        assert.equal(agent, agentId);
        assert.equal(epoch, generation);
        bus.assertExecution(task, agent, epoch);
      }),
    }),
  );
  const executionPorts = guard((bus, mode) => {
    assert.ok(mode === "auto" || mode === "confirm");
    const lease = makeLease(bus);
    return {
      getExecution: guard(() => lease),
      getExecutionPermissionMode: guard((candidate) => {
        assert.equal(candidate, lease);
        return mode;
      }),
    };
  });
  const makeAuthority = guard((bus) => {
    const effects = new Map();
    return {
      effects,
      fence: guard(() => (bus.current ? undefined : "finite execution authority lost")),
      declarationGate: guard((_root, paths, global) => {
        assert.equal(paths.length, 0);
        assert.equal(global, true);
      }),
      prepareScope: guard(async (taskId, generation, locality) => {
        assert.equal(locality, "global");
        bus.assertExecution(taskId, "ant-runtime", generation);
        event("scope-prepared", { taskId, generation, locality });
      }),
      scopeGate: guard(() => (bus.current ? undefined : "finite execution authority lost")),
      recordEffect: guard((taskId, generation, kind, actionId, activity) => {
        bus.assertExecution(taskId, "ant-runtime", generation);
        const action = bus.actions.get(actionId);
        assert.ok(action);
        assert.equal(kind, "mcp");
        if (effects.has(actionId)) {
          assert.equal(effects.get(actionId).action, action);
          return;
        }
        assert.ok(effects.size < 32);
        effects.set(actionId, { taskId, generation, kind, actionId, activity, action });
        event("effect-enter", { actionId });
      }),
      recordEffectOutcome: guard((actionId, outcome) => {
        assert.ok(
          bus.actions.has(actionId) && ["succeeded", "failed", "unknown"].includes(outcome),
        );
        const effect = effects.get(actionId);
        if (effect) {
          assert.equal(effect.action, bus.actions.get(actionId));
          effect.outcome = outcome;
        }
        event("effect-outcome", { actionId, outcome, entered: effect !== undefined });
      }),
      invalidateScope: guard(() => event("scope-invalidated")),
    };
  });
  const makeModel = guard((plans) => {
    assert.ok(Array.isArray(plans) && plans.length <= 8);
    const requests = [],
      pending = plans.slice();
    const next = guard((request, kind) => {
      assert.ok(requests.length < 8 && pending.length > 0);
      assert.ok(Buffer.byteLength(JSON.stringify(request.messages)) <= 512 * 1024);
      requests.push(request);
      event("model-" + kind);
      return pending.shift();
    });
    const adapter = {
      complete: guard(async (_bound, request) => {
        const plan = next(request, "complete");
        if (plan.gate) {
          guard(() => assert.ok(ports.runtimeGates.has(plan.gate)))();
          await plan.gate.promise;
        }
        if (plan.partial) request.onNativeSearchFailure?.(plan.partial);
        if (plan.error) throw plan.error;
        ports.bounded(plan.result, 256 * 1024);
        return plan.result;
      }),
      stream: guard((_bound, request) => {
        const plan = next(request, "stream");
        assert.ok(Array.isArray(plan.events) && plan.events.length <= 128);
        return {
          async *[Symbol.asyncIterator]() {
            if (plan.gate) {
              guard(() => assert.ok(ports.runtimeGates.has(plan.gate)))();
              await plan.gate.promise;
            }
            for (const item of plan.events) {
              ports.bounded(item, 256 * 1024);
              yield item;
            }
            if (plan.error) throw plan.error;
          },
        };
      }),
    };
    const bound = {
      model: "finite-model",
      contextWindow: 32_768,
      maxOutputTokens: 512,
      capabilities: ["tool_use", "streaming"],
    };
    const model = {
      requests,
      pending,
      adapter,
      bind: guard(async () => bound),
      adapterFor: guard(() => adapter),
      resolveWebSearch: guard(async () => ({ mode: "none", reason: "finite no search" })),
      readProjectDocConfig: guard(async () => ({})),
    };
    assert.ok(models.length < 8);
    models.push(model);
    return model;
  });
  class Peripheral {
    constructor(...args) {
      guard(() => {
        assert.ok(factory.length < 64);
        this.finite = {
          type: new.target.name,
          args,
          instance: this,
          closeCalls: 0,
          stopCalls: 0,
          drains: [],
        };
        factory.push(this.finite);
      })();
    }
    hasActiveWork = false;
    close = guard(() => {
      this.finite.closeCalls++;
      this.finite.closed = true;
    });
    stop = guard(() => {
      this.finite.stopCalls++;
      this.finite.stopped = true;
    });
    drain = guard(() => {
      const original = Promise.resolve(),
        record = { original, settled: false };
      this.finite.drains.push(record);
      record.observer = original.then(() => {
        record.settled = true;
      });
      return original;
    });
    dispose = guard(() => {
      this.finite.disposed = true;
    });
  }
  class TaskChangeStore extends Peripheral {}
  class CommandRuleStore extends Peripheral {
    static open = guard(async (path, onCreation, assertCurrent) => {
      assert.equal(path, "/mcp-fixture/data/permissions/command-rules.sqlite");
      assert.equal(typeof onCreation, "function");
      assertCurrent();
      return new CommandRuleStore(path);
    });
  }
  class CommandRuleStorageError extends Error {}
  class GitMetadataPolicy extends Peripheral {}
  class NetworkAccess extends Peripheral {
    proxy = undefined;
  }
  class SandboxRuntime extends Peripheral {}
  class SandboxDiagnostics extends Peripheral {}
  class ModelSetupOwner extends Peripheral {}
  class ExecRuntime extends Peripheral {}
  class ExecTransferPool extends Peripheral {}
  class NetworkDecisionLog extends Peripheral {}
  class HuntArtifactInventory extends Peripheral {
    startup = guard(() => {
      const original = Promise.resolve();
      this.finite.startup = original;
      return original;
    });
    get resourcesConfirmed() {
      return (
        this.finite.stopped &&
        this.finite.drains.length > 0 &&
        this.finite.drains.every((row) => row.settled)
      );
    }
  }
  class SessionQueueRuntime extends Peripheral {
    open = guard(() => {
      const original = Promise.resolve();
      this.finite.open = original;
      return original;
    });
    assertLegacySessionInput = guard(() => deny("unused queue business"));
    get physicallyClosed() {
      return this.finite.closed === true;
    }
  }
  class SessionQueueGuidanceRegistry extends Peripheral {
    create = guard(() => deny("unused guidance business"));
  }
  class SessionQueueCoordinator extends Peripheral {
    constructor(options) {
      super(options);
      this.guidance = options.guidance;
    }
    stop = guard(() => {
      this.finite.stopCalls++;
      this.finite.stopped = true;
      this.guidance.stop();
    });
    drain = guard(() => {
      const original = this.guidance.drain(),
        record = { original, settled: false };
      this.finite.drains.push(record);
      record.observer = original.then(() => {
        record.settled = true;
      });
      return original;
    });
  }
  class TaskStore extends Peripheral {}
  class TaskStoreRuntimeError extends Error {}
  class WindowsTaskStoreRecoveryRequired extends Error {}
  function PheromoneBus() {
    return makeBus();
  }
  class ModelClient extends Peripheral {
    ready = guard(() => {
      const original = Promise.resolve();
      this.finite.ready = original;
      return original;
    });
    waitForStartup = guard(async (signal) => signal.throwIfAborted());
    discover = guard(() => {
      const original = Promise.resolve([]);
      this.finite.discovery = original;
      return original;
    });
  }
  class ModelBudgetOwner extends Peripheral {}
  class AntRegistry extends Peripheral {}
  class Mailbox extends Peripheral {
    hasUnread = guard(() => false);
  }
  class QueenAnt extends Peripheral {
    hasActiveWork = false;
    startReaperCycle = guard(() => {});
  }
  class MemoryStore extends Peripheral {
    constructor(root) {
      super(root);
      this.root = root + "/memory";
    }
    restoreSettings = guard(() => {});
  }
  class CompactionAudit extends Peripheral {
    static open = guard((root) => new CompactionAudit(root));
  }
  class JobQueue extends Peripheral {
    static open = guard((root) => new JobQueue(root));
  }
  class ScoutRuntime extends Peripheral {
    constructor(options) {
      super(options);
      this.options = options;
      this.sessions = {
        setMcpManager: guard((manager) => {
          this.sessionMcp = manager;
        }),
        setDelegateBridge: guard(() => {}),
        recoverHeadlessHistory: guard((path) => {
          assert.ok(
            path === "/mcp-fixture/data/sessions" || path === "/mcp-fixture/data/exec-audit",
          );
          const original = Promise.resolve();
          this.finite.recoveries ??= [];
          this.finite.recoveries.push({ path, original });
          return original;
        }),
      };
    }
    delegateBridge = guard(() => undefined);
    stop = guard(() => {});
    hasActiveWork = guard(() => this.options.taskHistory.hasActiveWork);
    sweepMemories = guard(async () => {});
    schedulerObservation = guard(() => ({}));
    liveObservation = guard(() => undefined);
    ownsAnt = guard(() => false);
    drain = guard(async () => this.options.taskHistory.drain());
  }
  class SessionEventRouter extends Peripheral {
    sinkFor = guard(() => ({ emit: guard(() => {}) }));
  }
  class SwarmHub extends Peripheral {}
  class ScoutTaskExecutor extends Peripheral {}
  class TaskQuery extends Peripheral {}
  class TaskQuerySource extends Peripheral {}

  class ToolReadFailure extends Error {}
  class DelegateCancellationReceipt extends Error {}
  class DelegateResultReceipt extends Error {}
  const peripheral = (relative) => {
    const unused = (name) => guard(() => deny("unused peripheral " + name));
    const match = {
      "packages/core/src/ant/context.ts": {
        estimateTokens: unused("unselected compact token estimator"),
        discoverProjectDoc: guard(async () => ({
          content: "finite project document",
          root: "/mcp-fixture",
        })),
      },
      "packages/core/src/ant/tools.ts": {
        executeScoutTool: unused("scout tool"),
        scoutToolSpecs: guard(() => []),
      },
      "packages/core/src/ant/memory-tools.ts": {
        memoryReadingEnabled: guard((value) => value !== undefined),
        executeMemoryToolV2: unused("memory tool"),
        memoryToolSpecsV2: guard(() => []),
        searchWorkspaceMemory: unused("memory search"),
      },
      "packages/core/src/ant/tool-read.ts": {
        ToolReadFailure,
        toolOutput: unused("unselected tool output"),
        MAX_TOOL_OUTPUT_BYTES: 64 * 1024,
        ToolReadOwner: function ToolReadOwner() {
          deny("ToolReadOwner construction");
        },
      },
      "packages/core/src/ant/delegate.ts": {
        DelegateCancellationReceipt,
        DelegateResultReceipt,
        delegateToolSpecs: unused("unselected delegate specs"),
      },
      "packages/core/src/ant/safe-command.ts": { isSafeCommand: unused("safe command") },
      "packages/core/src/skills/skill-tools.ts": {
        isSkillTool: guard((name) => {
          assert.ok(name.startsWith("mcp__"));
          return false;
        }),
      },
      "packages/core/src/skills/package-tools.ts": {
        isSkillPackageTool: guard((name) => {
          assert.ok(name.startsWith("mcp__"));
          return false;
        }),
      },
      "packages/core/src/ant/session-history.ts": {
        sessionsDir: unused("unselected session path discovery"),
        readSavedSessionFile: unused("saved session reader"),
      },

      "packages/core/src/ant/session-compaction-persistence.ts": {
        confirmPendingCompaction: guard(async (entry) =>
          assert.equal(entry.pendingCompaction, undefined),
        ),
        modelViewReferencePayload: unused("model-view reference"),
      },
      "packages/api/src/sandbox-diagnostics.ts": { SandboxDiagnostics },
      "packages/api/src/model-setup-owner.ts": { ModelSetupOwner },
      "packages/api/src/exec-runtime.ts": { ExecRuntime },
      "packages/api/src/exec-transfer.ts": { ExecTransferPool },
      "packages/api/src/network-log.ts": { NetworkDecisionLog },
      "packages/api/src/hunt-artifact-inventory.ts": { HuntArtifactInventory },
      "packages/api/src/session-queue-runtime.ts": { SessionQueueRuntime },
      "packages/api/src/session-queue-coordinator.ts": { SessionQueueCoordinator },
      "packages/api/src/session-queue-guidance-registry.ts": { SessionQueueGuidanceRegistry },
      "packages/api/src/scout.ts": { ScoutRuntime },
      "packages/api/src/session-events.ts": { SessionEventRouter },
      "packages/api/src/swarm-hub.ts": { SwarmHub },
      "packages/api/src/scout-task-executor.ts": { ScoutTaskExecutor },
      "packages/api/src/task-query.ts": { TaskQuery },
      "packages/api/src/task-query-source.ts": { TaskQuerySource },
    };
    return Object.hasOwn(match, relative) ? match[relative] : undefined;
  };
  return {
    peripheral,
    trace,
    factory,
    makeBus,
    makeLease,
    executionPorts,
    makeAuthority,
    makeModel,
    assertSettled: guard(() => {
      for (const model of models) assert.equal(model.pending.length, 0);
      for (const row of factory) assert.ok(row.drains.every((drain) => drain.settled));
    }),
    core: {
      platform: { dataRoot: guard((value) => value ?? "/mcp-fixture/data") },
      bus: {
        PheromoneBus,
        TaskStore,
        TaskStoreRuntimeError,
        WindowsTaskStoreRecoveryRequired,
        inspectWindowsStartupDirectory: () => deny("unselected Windows startup inspection"),
        systemClock: guard(() => ({ now: () => ports.Date.now() })),
      },
      model: { ModelClient, ModelBudgetOwner, discoverIntoConfig: guard(async () => {}) },
      ant: { AntRegistry, QueenAnt, Mailbox, TaskChangeStore },
      "command-rules": { CommandRuleStore, CommandRuleStorageError },
      memory: { MemoryStore, CompactionAudit, JobQueue },
      hooks: { initHooks: guard(() => new Peripheral()) },
      sandbox: {
        GitMetadataPolicy,
        NetworkAccess,
        SandboxRuntime,
        HttpConnectProxy: function HttpConnectProxy() {
          deny("native proxy construction");
        },
      },
    },
    api: {
      ScoutRuntime,
      SessionEventRouter,
      SwarmHub,
      ScoutTaskExecutor,
      TaskQuery,
      TaskQuerySource,
    },
    projectDoc: guard(async () => ({ content: "finite project document", root: "/mcp-fixture" })),
    unused: (name) => guard(() => deny("unused peripheral " + name)),
  };
}
