import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntRegistry } from "@codant/core/ant";
import type * as Ant from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { JobQueue, MemoryStore } from "@codant/core/memory";
import type * as Memory from "@codant/core/memory";
import type * as Skills from "@codant/core/skills";
import { ModelClient } from "@codant/core/model";

import { ScoutRuntime } from "../src/scout.js";

// Only a callback value: the pipeline is mocked and never reads this source.
const compactSource = resolve("unused-sessions", "session.arc-1.jsonl");

const state = vi.hoisted(() => ({
  session: undefined as
    | {
        onCompacted?: (summary: string, root: string, sourcePath?: string) => void;
        getMode?: () => string;
        getSkillsConfig?: () => Skills.SkillsRuntimeConfig | undefined;
      }
    | undefined,
  pipeline: {
    extractCompacted: vi.fn(),
    consolidate: vi.fn(),
    sweepSessions: vi.fn(),
    runForSession: vi.fn(),
    extractAntibody: vi.fn(),
  },
  tick: vi.fn(),
  enqueueExit: vi.fn(),
  scheduler: vi.fn(),
  hook: vi.fn(),
  skills: vi.fn(),
}));
vi.mock("@codant/core/hooks", () => ({ hookEngine: () => ({ emit: state.hook }) }));
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  SessionManager: class {
    constructor(deps: typeof state.session) {
      state.session = deps;
    }
    setSkillsConfig(): void {}
    sealMailboxes(): void {}
    stop(): void {}
    async drainBusiness(): Promise<void> {}
    async drain(): Promise<void> {}
  },
}));
vi.mock("@codant/core/memory", async (original) => ({
  ...(await original<typeof Memory>()),
  MemoryPipeline: function () {
    return state.pipeline;
  },
  MemoryScheduler: class {
    constructor(deps: unknown) {
      state.scheduler(deps);
    }
    tick = state.tick;
    enqueueExit = state.enqueueExit;
  },
}));
vi.mock("@codant/core/skills", async (original) => ({
  ...(await original<typeof Skills>()),
  discoverSkills: state.skills,
}));
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  state.pipeline.extractCompacted.mockResolvedValue([]);
  state.pipeline.consolidate.mockResolvedValue(undefined);
  state.pipeline.sweepSessions.mockResolvedValue(undefined);
  state.pipeline.runForSession.mockResolvedValue(undefined);
  state.tick.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
function runtime(extra: Partial<ConstructorParameters<typeof ScoutRuntime>[0]> = {}): ScoutRuntime {
  return new ScoutRuntime({
    bus: new PheromoneBus(new FakeClock()),
    modelClient: new ModelClient(),
    ...extra,
  });
}

describe("ScoutRuntime service extraction baseline", () => {
  it("keeps approval owners bound, modes live, invalid decisions rejected and timeout at 120 seconds", async () => {
    const scout = runtime();
    const notices: string[] = [];
    scout.approvals.connect("owner", (request) => notices.push(request.approvalId));
    scout.setPermissionMode("auto");
    scout.setPermissionMode("invalid");
    expect([scout.permissionMode, state.session?.getMode?.()]).toEqual(["auto", "auto"]);
    const request = (input: Ant.ApprovalRequest) =>
      scout.approvals.run("owner", () => scout.requestApproval(input));
    const respond = (id: string, decision: string) =>
      scout.approvals.resolveApproval(id, decision, "owner");
    const pending = request({ approvalId: "one", tool: "test", path: "unused" });
    expect(notices).toEqual(["one"]);
    expect(state.hook).toHaveBeenCalledOnce();
    expect(respond("one", "invalid")).toBe(false);
    expect(respond("one", "abort")).toBe(true);
    await expect(pending).resolves.toBe("abort");
    expect(respond("one", "approved")).toBe(false);
    const timed = request({ approvalId: "two", tool: "test", path: "unused" });
    await vi.advanceTimersByTimeAsync(119999);
    expect(scout.settlePendingApprovals()).toBe(1);
    await expect(timed).resolves.toBe("abort");
    const timeout = request({ approvalId: "three", tool: "test", path: "unused" });
    await vi.advanceTimersByTimeAsync(120000);
    await expect(timeout).resolves.toBe("abort");
    expect(scout.settlePendingApprovals()).toBe(0);
  });

  it("preserves absent-memory no-ops, direct sweep and durable exit acceptance", async () => {
    const empty = runtime();
    await empty.sweepMemories("unused");
    await empty.scheduleConsolidation("s", "root");
    expect(vi.getTimerCount()).toBe(0);
    expect(state.pipeline.sweepSessions).not.toHaveBeenCalled();
    const memory = { root: resolve("unused-memory"), writeEnabled: true } as MemoryStore;
    const scout = runtime({ memory });
    expect(scout.memory).toBe(memory);
    await scout.sweepMemories("sessions");
    expect(state.pipeline.sweepSessions).toHaveBeenCalledWith("sessions");
    const queued = runtime({ memory, jobQueue: {} as JobQueue });
    await queued.scheduleConsolidation("session", "workspace");
    await vi.advanceTimersByTimeAsync(0);
    expect(state.enqueueExit).toHaveBeenCalledWith("session.jsonl", "workspace");
    expect(state.tick).toHaveBeenCalledWith(join(resolve(memory.root, ".."), "sessions"), false);
    expect(state.pipeline.runForSession).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the job scheduler lazy, shared, and wired to the existing registry", async () => {
    const memory = { root: "unused", writeEnabled: true } as MemoryStore;
    const jobQueue = {} as JobQueue;
    const registry = new AntRegistry();
    const scout = runtime({ memory, jobQueue, registry });
    expect(state.scheduler).not.toHaveBeenCalled();
    await scout.sweepMemories("first");
    await scout.sweepMemories("second");
    expect(state.scheduler).toHaveBeenCalledOnce();
    expect(state.tick.mock.calls).toEqual([
      ["first", true],
      ["second", true],
    ]);
    expect(state.scheduler).toHaveBeenCalledWith(
      expect.objectContaining({
        queue: jobQueue,
        store: memory,
        processor: state.pipeline,
        registry: expect.objectContaining({ register: expect.any(Function) }),
      }),
    );
    expect(state.pipeline.sweepSessions).not.toHaveBeenCalled();
  });

  it("preserves compaction candidates and swallowed extraction errors", async () => {
    runtime({ memory: { root: "unused", writeEnabled: true } as MemoryStore });
    state.session?.onCompacted?.("empty", "root", compactSource);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.pipeline.consolidate).not.toHaveBeenCalled();
    const candidates = [{ title: "saved" }];
    state.pipeline.extractCompacted.mockResolvedValue(candidates);
    state.session?.onCompacted?.("summary", "root", compactSource);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.pipeline.consolidate).toHaveBeenCalledWith(
      "root",
      candidates,
      "session.arc-1.jsonl",
    );
    state.pipeline.extractCompacted.mockRejectedValue(new Error("memory failure"));
    state.session?.onCompacted?.("broken", "root", compactSource);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.pipeline.consolidate).toHaveBeenCalledOnce();
  });

  it("keeps skill enable/disable overlays and discovery options", async () => {
    const workspaceRoot = resolve("unused-skills-workspace");
    const dataDir = resolve("unused-skills-data");
    const namespaceRoot = join(workspaceRoot, ".codant", "skills");
    const skillRoot = join(namespaceRoot, "a");
    const path = join(skillRoot, "SKILL.md");
    // Discovery is the only substituted skills boundary. All/skills share the real winner identity.
    const skill: Skills.SkillRecord = {
      name: "a",
      scope: "project",
      description: "long",
      shortDescription: "short",
      allowImplicit: true,
      bodyPath: path,
      source: {
        anchorPath: workspaceRoot,
        anchorRoot: workspaceRoot,
        namespaceRoot,
        skillRoot,
        path,
        version: {
          dev: 1n,
          ino: 2n,
          size: 3n,
          mtimeNs: 4n,
          ctimeNs: 5n,
          bytes: 3,
          digest: "a".repeat(64),
        },
      },
    };
    const discovered: Skills.DiscoveryResult = {
      skills: [skill],
      all: [skill],
      skipped: 0,
      diagnostics: [],
      complete: true,
      namespaces: [
        { scope: "project", enumerated: true },
        { scope: "user", enumerated: true },
        { scope: "builtin", enumerated: true },
      ],
    };
    state.skills.mockResolvedValue(discovered);
    const scouts: ScoutRuntime[] = [];
    let primary: unknown;
    let failed = false;
    const failures: unknown[] = [];
    try {
      const off = runtime({ dataDir });
      scouts.push(off);
      const offView = await off.listSkillsView(workspaceRoot);
      const offWinner = offView.winners[0];
      if (!offWinner) throw new Error("Expected observed winner while global switch is off");
      await expect(
        off.setSkill({ workspaceRoot, ...offWinner, version: offView.version, enabled: true }),
      ).rejects.toThrow("技能总开关未启用");
      const scout = runtime({
        dataDir,
        skillsConfig: { enabled: true, implicit: true, maxActive: 2, disabled: ["a"] },
      });
      scouts.push(scout);
      const provider = state.session?.getSkillsConfig;
      expect(provider?.()?.disabled).toEqual(["a"]);
      const view = await scout.listSkillsView(workspaceRoot);
      const winner = view.winners[0];
      if (!winner) throw new Error("Expected current observed winner");
      expect(
        (await scout.setSkill({ workspaceRoot, ...winner, version: view.version, enabled: true }))
          .ok,
      ).toBe(true);
      expect(await scout.listSkills(workspaceRoot)).toEqual([
        { name: "a", scope: "project", description: "short", enabled: true },
      ]);
      expect(provider?.()?.disabled).toEqual([]);
      expect(state.session?.getSkillsConfig).toBe(provider);
      expect(state.skills).toHaveBeenCalledWith(workspaceRoot, {
        enabled: true,
        dataDirectory: dataDir,
        readContext: {
          owner: expect.any(Object),
          scope: expect.any(Object),
          assertCurrent: expect.any(Function),
        },
      });
      const refreshed = await scout.listSkillsView(workspaceRoot);
      expect(
        (
          await scout.setSkill({
            workspaceRoot,
            ...winner,
            version: refreshed.version,
            enabled: false,
          })
        ).ok,
      ).toBe(true);
      expect((await scout.listSkills(workspaceRoot))[0]?.enabled).toBe(false);
      expect(provider?.()?.disabled).toEqual(["a"]);
    } catch (error) {
      failed = true;
      primary = error;
    } finally {
      for (const scout of scouts) {
        try {
          scout.stop();
        } catch (error) {
          failures.push(error);
        }
        try {
          await scout.drain();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failed && failures.length)
      throw new AggregateError(
        [primary, ...failures],
        "Skills assertion and original owner settlement failed",
        { cause: primary },
      );
    if (failed) throw primary;
    if (failures.length) throw new AggregateError(failures, "Skills owner settlement failed");
  });
});
