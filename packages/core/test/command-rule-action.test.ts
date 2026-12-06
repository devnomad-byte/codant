import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type * as fsTypes from "node:fs";
import type * as fsPromiseTypes from "node:fs/promises";
import type * as processTypes from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { executionControlSchema } from "../src/bus/execution-state.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { ModelClient } from "../src/model/client.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";
import type { SandboxManager, SandboxExecuteOptions } from "../src/sandbox/manager.js";
import type { SandboxedExecResult } from "../src/sandbox/execute.js";
import type { CommandRuleMatch, CommandRuleScope } from "../src/sandbox/command-rule-schema.js";
import type {
  ApprovalHandler,
  CommandRuleCandidate,
  CommandRuleReader,
} from "../src/ant/worker-types.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const ram = vi.hoisted(() => ({
  roots: new Map<string, string>(),
  denied: [] as string[],
  deny(name: string): never {
    this.denied.push(name);
    throw new Error(`Unexpected IO: ${name}`);
  },
}));
// Only realpath/stat of explicitly registered RAM directories are permitted. No real FS calls.
vi.mock("node:fs", async (original) => {
  const source = await original<typeof fsTypes>();
  return {
    ...Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" || key === "default" || key === "promises"
          ? () => ram.deny(`fs.${key}`)
          : value,
      ]),
    ),
    realpathSync: (path: string) => ram.roots.get(path) ?? ram.deny("fs.realpath.path"),
    realpath: Object.assign(() => ram.deny("fs.realpath"), {
      native: () => ram.deny("fs.realpath.native"),
    }),
    statSync: (path: string) => {
      if (![...ram.roots.values()].includes(path)) return ram.deny("fs.stat.path");
      return { dev: 1n, ino: 1n, isDirectory: () => true };
    },
  };
});
vi.mock("node:fs/promises", async (original) =>
  Object.fromEntries(
    Object.keys(await original<typeof fsPromiseTypes>()).map((key) => [
      key,
      () => ram.deny(`fsp.${key}`),
    ]),
  ),
);
vi.mock("node:child_process", async (original) =>
  Object.fromEntries(
    Object.keys(await original<typeof processTypes>()).map((key) => [
      key,
      () => ram.deny(`child.${key}`),
    ]),
  ),
);
vi.mock("node:sqlite", () => ({
  DatabaseSync: function (): never {
    return ram.deny("sqlite.open");
  },
}));

const models: ModelClient[] = [];
const fileOwners = new FileExecutionFixtures();
beforeEach(() => {
  if (fileOwners.size !== 0) throw new Error("Original command rule fixture owners retained");
  ram.roots.clear();
  ram.denied.length = 0;
  vi.stubGlobal("fetch", () => ram.deny("fetch"));
});
afterEach(async () => {
  try {
    for (const model of models.splice(0)) {
      model.close();
      await model.drain();
    }
    expect(ram.denied).toEqual([]);
  } finally {
    fileOwners.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

function fixture(shared = new Map<string, CommandRuleMatch>()) {
  const root = resolve(`RAM-command-${ram.roots.size}`);
  ram.roots.set(root, root);
  const bus = new PheromoneBus(new FakeClock(100));
  const task = bus.submit({ title: "RAM ordinary command" });
  const claimed = bus.claim(task.id, "worker");
  const policy = new ExecPolicyManager(),
    controller = new AbortController();
  let liveMode: PermissionMode = "confirm";
  const original = fileOwners.create(
    bus,
    task.id,
    "worker",
    claimed.generation,
    () => liveMode,
    controller.signal,
  );
  const source = { ruleId: randomUUID(), revision: 1 };
  const scope: CommandRuleScope = {
    command: "echo fixture",
    workspaceRoot: root,
    physicalWorkspaceRoot: root,
    cwd: root,
  };
  const find = vi.fn((input: CommandRuleScope) => shared.get(JSON.stringify(input)));
  const rules: CommandRuleReader = {
    find,
    assertActive(id, revision, input) {
      const current = shared.get(JSON.stringify(input));
      if (current?.ruleId !== id || current.revision !== revision) throw new Error("revoked rule");
    },
  };
  let save = false;
  let candidate: CommandRuleCandidate | undefined;
  const approve: ApprovalHandler = async (request) => {
    candidate = request.commandRule;
    if (save) {
      if (!candidate) throw new Error("expected original candidate");
      candidate.assertCurrent();
      shared.set(JSON.stringify(candidate.scope), source);
      candidate.onSaved(source);
    }
    const execution = request.execution;
    if (!execution) throw new Error("missing original execution");
    const { taskId, actionId, agentId, generation, fingerprint } = execution;
    const identity = {
      approvalId: request.approvalId,
      ownerId: "owner",
      actionId,
      agentId,
      generation,
      fingerprint,
    };
    bus.requestApproval(taskId, identity);
    bus.decideApproval(taskId, { ...identity, decision: "approved" });
    return "approved";
  };
  const approvalHandler = vi.fn(approve),
    begin = vi.spyOn(bus, "beginAction");
  const accepted = vi.fn();
  const execute = vi.fn(
    async (
      _command: string | readonly string[],
      options: SandboxExecuteOptions,
    ): Promise<SandboxedExecResult> => {
      options.beforeSpawn?.();
      accepted();
      return {
        output: "RAM result",
        stdout: "RAM result",
        stderr: "",
        outcome: "succeeded",
        isError: false,
        timedOut: false,
        denied: false,
        assemblyFailure: false,
        exitCode: 0,
      };
    },
  );
  // This is the complete injected execution port, not a claim of OS sandbox availability.
  const sandbox = { workspaceRoot: root, execute } as unknown as SandboxManager;
  const modelClient = new ModelClient({ authFile: "RAM-auth" });
  models.push(modelClient);
  const reads = new ToolReadOwner(),
    readFileState = new ReadFileState();
  const tools = new WorkerToolExecution({
    ordinaryCommandRules: rules,
    bus,
    id: "worker",
    ...original,
    workspaceRoot: root,
    modelClient,
    readResources: reads,
    readScope: {},
    readFileState,
    approvalHandler,
    bashPolicy: async () => policy,
    sandbox: () => sandbox,
    sessionApproved: new Set(),
    signal: controller.signal,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      controller.signal,
      undefined,
      undefined,
      original.getExecution,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir: resolve(root, "backup") },
  });
  return {
    root,
    task,
    bus,
    policy,
    controller,
    source,
    scope,
    find,
    rules,
    shared,
    tools,
    begin,
    execute,
    accepted,
    approvalHandler,
    save: () => {
      save = true;
    },
    candidate: () => candidate,
    preload: () => shared.set(JSON.stringify(scope), source),
    setMode: (mode: PermissionMode) => {
      liveMode = mode;
    },
    run: (mode: PermissionMode = "confirm", command = scope.command) => {
      liveMode = mode;
      return tools.execute("bash", JSON.stringify({ command }), task.id, claimed.generation, mode);
    },
    state: () => bus.executionControl(task.id),
  };
}

it("rejects a pending persistent command rule candidate after the original mode tightens", async () => {
  const f = fixture();
  const approve = f.approvalHandler.getMockImplementation();
  if (approve === undefined) throw new Error("Original approval handler is missing");
  f.approvalHandler.mockImplementation(async (request) => {
    const candidate = request.commandRule;
    if (candidate === undefined) throw new Error("Original command rule candidate is missing");
    f.setMode("plan");
    expect(() => candidate.assertCurrent()).toThrow("规则场景或策略已变化");
    expect(f.shared.size).toBe(0);
    return approve(request);
  });
  expect(await f.run()).toContain("权限模式已禁止命令执行");
  expect(f.shared.size).toBe(0);
  expect(f.begin).not.toHaveBeenCalled();
  expect(f.accepted).not.toHaveBeenCalled();
});

it("ordinary Worker bash saves only its pending exact scene, then reuses that rule with original audit", async () => {
  const f = fixture();
  f.save();
  expect(await f.run()).toBe("RAM result");
  const candidate = f.candidate();
  expect(candidate?.scope).toEqual(f.scope);
  expect(Object.isFrozen(candidate)).toBe(true);
  expect(Object.isFrozen(candidate?.scope)).toBe(true);
  expect(f.begin.mock.calls[0]?.[2].kind).toBe("approval");
  expect(f.state()?.receipt?.policySource).toEqual({ kind: "commandRule", ...f.source });
  expect(() => candidate?.onSaved(f.source)).toThrow("审批已结束");
  expect(await f.run()).toBe("RAM result");
  expect(f.approvalHandler).toHaveBeenCalledOnce();
  expect(f.begin.mock.calls[1]?.[2].kind).toBe("policy");
  expect(f.state()?.receipt?.policySource).toEqual({ kind: "commandRule", ...f.source });
  f.approvalHandler.mockResolvedValue("denied");
  expect(await f.run("confirm", "echo  fixture")).toContain("Denied");
  const other = fixture(f.shared);
  other.approvalHandler.mockResolvedValue("denied");
  expect(await other.run()).toContain("Denied");
  expect(other.execute).not.toHaveBeenCalled();
});

it("explicit policy, plan and uncertain parsing cannot remember; command hooks never consume bash rules", async () => {
  for (const [mode, command, policyText, asks] of [
    ["confirm", "echo fixture", 'prefix_rule(["echo"], decision="prompt")', true],
    ["confirm", "echo fixture", 'prefix_rule(["echo"], decision="forbidden")', false],
    ["plan", "echo fixture", "", false],
    ["confirm", 'echo "unterminated', "", true],
  ] as const) {
    const f = fixture();
    f.preload();
    f.policy.mergeOverlay(parseRulesDsl(policyText));
    f.approvalHandler.mockResolvedValue("denied");
    await f.run(mode, command);
    expect(f.find).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.approvalHandler).toHaveBeenCalledTimes(asks ? 1 : 0);
    expect(f.approvalHandler.mock.calls[0]?.[0].commandRule).toBeUndefined();
  }
  const f = fixture();
  f.preload();
  f.approvalHandler.mockResolvedValue("denied");
  const result = await f.tools.executeHook(
    { command: f.scope.command },
    { hook_event_name: "turn_start", session_id: "session", cwd: f.root, at: 100 },
    f.task.id,
    1,
    "confirm",
    { timeoutMs: 1000, signal: f.controller.signal },
  );
  expect(result.outcome).toBe("failed");
  expect(f.approvalHandler).toHaveBeenCalledOnce();
  expect(f.approvalHandler.mock.calls[0]?.[0].commandRule).toBeUndefined();
  expect(f.find).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it("revocation, changed physical scene, stricter policy and cancellation are rechecked at actual dispatch", async () => {
  for (const change of ["revoke", "root", "policy", "cancel"] as const) {
    const f = fixture();
    f.preload();
    f.execute.mockImplementation(async (_command, options) => {
      if (change === "revoke") f.shared.clear();
      if (change === "root") ram.roots.set(f.root, resolve(f.root, "redirected"));
      if (change === "policy")
        f.policy.mergeOverlay(parseRulesDsl('prefix_rule(["echo"], decision="prompt")'));
      if (change === "cancel") f.controller.abort();
      options.beforeSpawn?.();
      throw new Error("guard must reject before acceptance");
    });
    expect(await f.run()).toContain("未完成");
    expect(f.accepted).not.toHaveBeenCalled();
    expect(f.approvalHandler).not.toHaveBeenCalled();
    expect(f.state()?.receipt?.outcome).toBe("failed");
    expect(f.state()?.receipt?.policySource).toEqual({ kind: "commandRule", ...f.source });
    expect(f.state()?.activeAction).toBeUndefined();
  }
});

it("bus retains original bash rule source through unknown and final receipts and rejects executor-supplied sources", () => {
  const bus = new PheromoneBus(new FakeClock(100));
  const task = bus.submit({ title: "RAM audit" });
  bus.claim(task.id, "worker");
  const identity = {
    actionId: randomUUID(),
    agentId: "worker",
    generation: 1,
    fingerprint: "a".repeat(64),
  };
  const policySource = { kind: "commandRule" as const, ruleId: randomUUID(), revision: 1 };
  const request = {
    ...identity,
    kind: "bash" as const,
    resources: [{ kind: "global" as const }],
    policySource,
  };
  expect(() =>
    bus.beginAction(task.id, { ...request, kind: "hook" }, { kind: "policy" }),
  ).toThrow();
  bus.beginAction(task.id, request, { kind: "policy" });
  const forged = { ...identity, outcome: "succeeded" as const, policySource };
  expect(() => bus.settleAction(task.id, forged)).toThrow();
  bus.settleAction(task.id, { ...identity, outcome: "unknown" });
  expect(bus.executionControl(task.id)?.activeAction?.policySource).toEqual(policySource);
  expect(bus.executionControl(task.id)?.receipt?.policySource).toEqual(policySource);
  bus.settleAction(task.id, { ...identity, outcome: "succeeded" });
  bus.settleAction(task.id, { ...identity, outcome: "succeeded" });
  expect(bus.executionControl(task.id)?.receipt?.policySource).toEqual(policySource);
  expect(bus.executionControl(task.id)?.activeAction).toBeUndefined();
  expect(
    executionControlSchema.parse({
      version: 1,
      receipt: { ...identity, outcome: "succeeded", settledAt: 100 },
    }).receipt?.policySource,
  ).toBeUndefined();
});
