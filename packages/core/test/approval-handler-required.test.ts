import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadFileState } from "../src/ant/scout.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { checkBashCommandPolicy } from "../src/ant/worker-policy.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { McpManager } from "../src/mcp/manager.js";
import { ExecPolicyManager } from "../src/sandbox/policy-manager.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import type { ModelClient } from "../src/model/client.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const fileOwners = new FileExecutionFixtures();
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
let blockedCleanup: AggregateError | undefined;
let workspace: string;
const external = vi.hoisted(() => ({ denied: vi.fn<() => never>() }));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));

const calls = vi.hoisted(() => ({
  write: vi.fn(),
  patch: vi.fn(),
  fetch: vi.fn(),
  search: vi.fn(),
  mcp: vi.fn(),
  read: vi.fn(),
}));
vi.mock("../src/ant/edit-tools.js", () => ({
  executeWriteFile: calls.write,
  executeEditFile: calls.write,
}));
vi.mock("../src/ant/patch-apply.js", () => ({ applyPatch: calls.patch }));
vi.mock("../src/ant/exec-tools.js", () => ({
  executeWebFetch: calls.fetch,
  executeBash: () => {
    throw new Error("No process allowed");
  },
}));
vi.mock("../src/search/kimi.js", () => ({ executeKimiWebSearch: calls.search }));
vi.mock("../src/ant/tools.js", () => ({ executeScoutTool: calls.read }));
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (runs.size || readers.size || fileOwners.size)
    throw new Error("Original approval fixture owners retained");
  vi.resetAllMocks();
  for (const call of [calls.write, calls.fetch, calls.search, calls.read])
    call.mockResolvedValue({ output: "fixture result" });
  calls.patch.mockResolvedValue({ ok: true, summary: ["fixture patch"], failures: [] });
  calls.mcp.mockResolvedValue("fixture external result");
  external.denied.mockImplementation((): never => {
    throw new Error("Unexpected external or model access in approval fixture");
  });
  const root = mkdtempSync(join(tmpdir(), "codant-approval-required-"));
  workspace = join(root, "workspace");
  const data = join(root, "data");
  mkdirSync(workspace);
  mkdirSync(data);
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  // The original case observes its result; its same Promise remains owned until read close confirms.
  await Promise.allSettled(runs);
  for (const [reader, scope] of readers) {
    try {
      const errors = await reader.drain();
      if (errors.length) throw new AggregateError(errors, "Original approval read close failed");
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) fileOwners.close();
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original approval fixture owners retained");
    throw blockedCleanup;
  }
  runs.clear();
  readers.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // RAM task/unknown facts are not cancelled or cleared; all new fixture directories remain.
});

function fixture() {
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "approval fixture" });
  const lease = bus.claim(task.id, "worker");
  const original = fileOwners.create(bus, task.id, "worker", lease.generation, () => "confirm");
  const readFileState = new ReadFileState();
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const execution = new WorkerToolExecution({
    modelClient,
    bus,
    id: "worker",
    ...original,
    workspaceRoot: workspace,
    readFileState,
    readResources,
    readScope,
    bashPolicy: async () => {
      throw new Error("Use only the pure policy test");
    },
    sandbox: () => {
      throw new Error("No sandbox process allowed");
    },
    sessionApproved: new Set(),
    approvalHandler: undefined,
    signal: undefined,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: { call: calls.mcp } as unknown as McpManager,
    proxyEnv: undefined,
    writeContext: { workspaceRoot: workspace, readFileState, backupDir: join(workspace, "backup") },
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      undefined,
      undefined,
      undefined,
      original.getExecution,
    ),
  });
  const execute = execution.execute.bind(execution);
  vi.spyOn(execution, "execute").mockImplementation((...args) => {
    const running = execute(...args);
    runs.add(running);
    void running.catch(() => undefined); // Same original result is observed by the unchanged case.
    return running;
  });
  execution.turnSearch = {
    bound: {},
    plan: { mode: "client-kimi", tier: "base", limit: 1 },
  } as unknown as NonNullable<WorkerToolExecution["turnSearch"]>;
  return { execution, task };
}

describe("an ask decision always requires an available approval handler", () => {
  it.each([
    "edit_file",
    "write_file",
    "apply_patch",
    "web_fetch",
    "web_search",
    "mcp__fixture__tool",
  ])("refuses %s before the tool when no handler exists", async (tool) => {
    const { execution, task } = fixture();
    const args = JSON.stringify({
      path: "file.txt",
      content: "safe fixture",
      patch: "*** Begin Patch\n*** Add File: file.txt\n+safe\n*** End Patch",
      query: "fixture",
      url: "https://example.invalid",
    });
    expect(await execution.execute(tool, args, task.id, 1, "confirm")).toContain("审批");
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
  });

  it.each(["confirm", "auto"] as const)(
    "refuses a command-level ask in %s without issuing any command",
    async (mode) => {
      const result = await checkBashCommandPolicy("fixture-command", {
        mode,
        policy: new ExecPolicyManager(),
        sessionApproved: new Set(),
      });
      expect(result).toContain("审批");
    },
  );

  it("retains the policy's direct allow for read tools and full-mode command checks", async () => {
    const { execution, task } = fixture();
    expect(await execution.execute("read_file", "{}", task.id, 1, "confirm")).toBe(
      "fixture result",
    );
    expect(calls.read).toHaveBeenCalledOnce();
    expect(
      await checkBashCommandPolicy("fixture-command", {
        mode: "full",
        policy: new ExecPolicyManager(),
        sessionApproved: new Set(),
      }),
    ).toBeUndefined();
  });
});
