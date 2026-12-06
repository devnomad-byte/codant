/** Actual ScoutExecution preparation; execution authority, artifacts, checks and source are RAM ports. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScoutExecution } from "../src/scout-execution.js";
import type { ScoutHuntCheckContext, ScoutPreparation } from "../src/scout-preparation.js";

type CheckBoundary = {
  freeze: () => Promise<unknown>;
  finish: () => Promise<void>;
  assertPhysicalSettled: () => void;
};
const ports = vi.hoisted(() => {
  const denied = vi.fn((): never => {
    throw new Error("External IO forbidden in preparation RAM test");
  });
  return {
    denied,
    external: (names: string) => Object.fromEntries(names.split(" ").map((name) => [name, denied])),
    authority: vi.fn(),
    checks: vi.fn<(options: unknown) => CheckBoundary>(),
    root: Object.freeze({ executionRoot: "RAM/execution", semanticRoot: "RAM/source" }),
  };
});
vi.mock("@codant/core/ant", () => ({
  ExecutionLease: class {
    assertFor = ports.authority;
  },
  HuntChecks: class {
    readonly #boundary: CheckBoundary;
    constructor(options: unknown) {
      this.#boundary = ports.checks(options);
    }
    freeze(): Promise<unknown> {
      return this.#boundary.freeze();
    }
    finish(): Promise<void> {
      return this.#boundary.finish();
    }
    assertPhysicalSettled(): void {
      this.#boundary.assertPhysicalSettled();
    }
  },
  TurnEmitter: { forTask: ports.denied },
}));
vi.mock("@codant/core/platform", () => ({ filesystemPathKey: ports.denied }));
vi.mock("@codant/core/bus", () => ({
  BusError: class extends Error {},
  BusStorageError: class extends Error {},
  TERMINAL_STATUSES: new Set(),
}));
vi.mock("../src/scout-task-owner.js", () => ({ scoutTaskFailure: ports.denied }));
vi.mock("../src/scout-evidence.js", () => ({ appendScoutEvidence: ports.denied }));
vi.mock("../src/scout-task-hooks.js", () => ({ ScoutTaskHooks: { finishFailure: ports.denied } }));
vi.mock("../src/hunt-accepted-task-plan.js", () => ({
  HuntAcceptedTaskPlan: class {
    readonly source = "RAM accepted plan";
  },
}));
vi.mock("../src/scout-artifact.js", () => ({
  ScoutArtifact: class {
    readonly retained = Object.freeze({ source: "RAM artifact" });
    prepare(): Promise<void> {
      return Promise.resolve();
    }
    describeExecution() {
      return ports.root;
    }
    assertExecution = ports.authority;
    finish(): Promise<void> {
      return Promise.resolve();
    }
  },
}));
vi.mock("node:fs", () =>
  ports.external("openSync closeSync readFileSync writeFileSync statSync lstatSync realpathSync"),
);
vi.mock("node:fs/promises", () =>
  ports.external("open readFile writeFile stat lstat mkdir mkdtemp rm unlink"),
);
vi.mock("node:child_process", () =>
  ports.external("spawn spawnSync exec execSync execFile execFileSync fork"),
);
vi.mock("node:net", () => ports.external("connect createConnection createServer"));
vi.mock("node:http", () => ports.external("request get createServer"));
vi.mock("node:https", () => ports.external("request get createServer"));

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    expect(ports.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    ports.denied.mockClear();
    ports.authority.mockClear();
    ports.checks.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("freezes once after original source readiness and retires that registration only after checks settle", async () => {
  for (const checkIds of [["lint"], []] as const) {
    ports.checks.mockClear();
    const events: string[] = [];
    const nativeReady = gate(),
      acquired = gate(),
      constructed = gate(),
      freezeAllowed = gate();
    const finishStarted = gate(),
      finishAllowed = gate(),
      closeStarted = gate(),
      closeAllowed = gate();
    const host = Object.freeze({ source: "same original RAM Host" });
    const frozen = Object.freeze({ sha256: "RAM plan", checks: checkIds });
    let physical = false,
      closed = false;
    const registration = {
      ready: nativeReady.promise.then(() => host),
      close: vi.fn(async () => {
        events.push("registration-close");
        closeStarted.resolve();
        await closeAllowed.promise;
        closed = true;
      }),
      assertClosed: vi.fn(() => {
        if (!closed) throw new Error("Original registration still open");
        events.push("registration-closed");
      }),
    };
    const acquire = vi.fn(() => {
      acquired.resolve();
      return registration;
    });
    const freeze = vi.fn(async () => {
      events.push("freeze");
      await freezeAllowed.promise;
      return frozen;
    });
    ports.checks.mockImplementation((options) => {
      const actual = options as { checkerHost?: unknown; checkIds: readonly string[] };
      expect(actual.checkIds).toEqual(checkIds);
      expect(actual.checkerHost).toBe(checkIds.length === 0 ? undefined : host);
      constructed.resolve();
      return {
        freeze,
        async finish() {
          events.push("checks-finish");
          finishStarted.resolve();
          await finishAllowed.promise;
          physical = true;
          events.push("checks-finished");
        },
        assertPhysicalSettled() {
          if (!physical) throw new Error("Original checks not physically settled");
          events.push("checks-physical");
        },
      };
    });
    const signal = new AbortController().signal;
    const original = Object.freeze({ identity: undefined });
    // Narrow RAM dependencies exercise preparation only; no Worker/model/task lifecycle is run.
    const execution = new ScoutExecution({
      bus: { claim: () => ({ generation: 1 }) },
      tasks: {
        start: (_taskId: string, run: (signal: AbortSignal) => Promise<void>) => run(signal),
        capture: () => original,
        bindResources() {},
        bindLease() {},
        holdExecution: () => true,
        holdArtifact() {},
        settleResources() {},
      },
      writeScope: { bindGeneration() {} },
      onFatal: ports.denied,
    } as unknown as ConstructorParameters<typeof ScoutExecution>[0]);
    let preparation: ScoutPreparation | undefined;
    cleanups.push(async () => {
      // Own finite gates only; pending original start/close Promises remain observed, including failure.
      nativeReady.resolve();
      freezeAllowed.resolve();
      finishAllowed.resolve();
      closeAllowed.resolve();
      await preparation?.finishChecks();
      await running;
    });
    const running = execution.start("RAM task", "RAM/source", async (current, begin) => {
      const prepared = begin("RAM worker", current);
      preparation = prepared;
      await prepared.prepareArtifact("RAM/source", "RAM/execution");
      const worker = {
        id: "RAM worker",
        assertHuntExecutionRoot: ports.authority,
        stopSandbox() {},
        drainSandbox: async () => {},
      } as unknown as Parameters<ScoutPreparation["registerWorker"]>[0];
      const context = {
        plan: { deliverable: "workspace", checkIds },
        readConfig: async () => ({ huntChecks: checkIds.map((id) => ({ id })) }),
        checkerHostSource: { acquire },
      } as unknown as ScoutHuntCheckContext;
      prepared.registerWorker(worker, context);
      prepared.consumeWorker(worker);
      const freezing = prepared.freezeChecks();
      expect(prepared.freezeChecks()).toBe(freezing);
      if (checkIds.length !== 0) {
        await acquired.promise;
        expect(acquire).toHaveBeenCalledOnce();
        expect(ports.checks).not.toHaveBeenCalled();
        expect(freeze).not.toHaveBeenCalled();
        nativeReady.resolve();
      }
      await constructed.promise;
      expect(ports.checks).toHaveBeenCalledOnce();
      expect(acquire).toHaveBeenCalledTimes(checkIds.length === 0 ? 0 : 1);
      freezeAllowed.resolve();
      expect(await freezing).toBe(frozen);
      expect(freeze).toHaveBeenCalledOnce();
      const finishing = prepared.finishChecks();
      expect(prepared.finishChecks()).toBe(finishing);
      await finishStarted.promise;
      expect(registration.close).not.toHaveBeenCalled();
      expect(events).toEqual(["freeze", "checks-finish"]);
      finishAllowed.resolve();
      if (checkIds.length !== 0) {
        await closeStarted.promise;
        expect(events).toEqual([
          "freeze",
          "checks-finish",
          "checks-finished",
          "checks-physical",
          "registration-close",
        ]);
        expect(registration.assertClosed).not.toHaveBeenCalled();
        closeAllowed.resolve();
      }
      await finishing;
      expect(registration.close).toHaveBeenCalledTimes(checkIds.length === 0 ? 0 : 1);
      expect(registration.assertClosed).toHaveBeenCalledTimes(checkIds.length === 0 ? 0 : 1);
    });
    await running;
  }
});
