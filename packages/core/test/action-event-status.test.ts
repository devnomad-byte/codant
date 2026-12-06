import { afterEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { ExecPolicyManager } from "../src/sandbox/policy-manager.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import type { McpManager } from "../src/mcp/manager.js";
import type { ModelClient } from "../src/model/client.js";
import { executeFileAction } from "../src/ant/file-action.js";
import { executeCommandAction } from "../src/ant/command-action.js";
import { executeMcpAction } from "../src/ant/mcp-action.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const fileOwners = new FileExecutionFixtures();

const calls = vi.hoisted(() => ({ file: vi.fn(), patch: vi.fn(), bash: vi.fn(), mcp: vi.fn() }));
vi.mock("../src/ant/edit-tools.js", () => ({
  executeWriteFile: calls.file,
  executeEditFile: calls.file,
}));
// Event projection isolation only; actual patch semantics are verified by DDD25 NEW B/C.
vi.mock("../src/ant/patch-plan.js", () => ({
  planPatch: async () => ({ ok: true, plan: { operations: [] } }),
}));
vi.mock("../src/ant/patch-commit.js", () => ({ commitPatch: calls.patch }));
vi.mock("../src/ant/exec-tools.js", () => ({ executeBash: calls.bash }));
afterEach(() => {
  fileOwners.close();
  vi.resetAllMocks();
});

function fixture(mode: "plan" | "full" = "full") {
  const root = process.cwd();
  const bus = new PheromoneBus(new FakeClock(100));
  const task = bus.submit({ title: "safe action status fixture" });
  const lease = bus.claim(task.id, "worker");
  const original = fileOwners.create(bus, task.id, "worker", lease.generation, () => mode);
  const readFileState = new ReadFileState();
  const deps: ConstructorParameters<typeof WorkerToolExecution>[0] = {
    modelClient: new Proxy({} as ModelClient, {
      get() {
        throw new Error("Model access is forbidden in action status fixture");
      },
    }),
    bus,
    id: "worker",
    ...original,
    workspaceRoot: root,
    readFileState,
    readResources: new ToolReadOwner(),
    readScope: {},
    bashPolicy: async () => new ExecPolicyManager(),
    sandbox: () => ({ workspaceRoot: root }) as SandboxManager,
    sessionApproved: new Set(),
    approvalHandler: undefined,
    signal: undefined,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: {
      resolveTool: () => ({ server: "fixture", rawTool: "read", connectionId: "fixture" }),
      callResult: calls.mcp,
    } as unknown as McpManager,
    proxyEnv: undefined,
    writeContext: { workspaceRoot: root, readFileState, backupDir: join(root, "unused-backup") },
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      undefined,
      undefined,
      undefined,
      original.getExecution,
    ),
  };
  const tools = new WorkerToolExecution(deps);
  const args = JSON.stringify({
    path: "unused-fixture.txt",
    content: "fixture",
    command: "echo fixture",
    patch: "*** Begin Patch\n*** Add File: unused-fixture.txt\n+fixture\n*** End Patch",
  });
  return { tools, task, args, bus, deps };
}

it.each([
  ["write_file", "succeeded"],
  ["write_file", "failed"],
  ["apply_patch", "failed"],
  ["bash", "succeeded"],
  ["bash", "failed"],
  ["bash", "unknown"],
] as const)(
  "projects %s %s without changing the committed action outcome",
  async (name, outcome) => {
    const output =
      outcome === "succeeded"
        ? "错误 is ordinary successful output"
        : "ordinary unsuccessful output";
    calls.file.mockResolvedValue({ output, isError: outcome !== "succeeded" });
    calls.patch.mockResolvedValue({
      ok: false,
      summary: [],
      failures: [{ file: "fixture.txt", hunkIndex: 0, reason: "fixture failure" }],
      outcomes: [],
    });
    calls.bash.mockResolvedValue({ output, outcome });
    calls.mcp.mockResolvedValue({ output, outcome });
    const f = fixture();
    const result = await f.tools.executeResult(name, f.args, f.task.id, 1, "full");
    expect(result.isError).toBe(outcome !== "succeeded");
    expect(f.bus.executionControl(f.task.id)?.receipt?.outcome).toBe(outcome);
    if (outcome === "unknown") expect(result.output).toContain("请勿自动重试");
    else if (name !== "apply_patch") expect(result.output).toBe(output);
  },
);

it.each(["write_file", "bash", "mcp__fixture__read"])(
  "retains %s denial and its old string entry",
  async (name) => {
    const f = fixture("plan");
    const result = await f.tools.executeResult(name, f.args, f.task.id, 1, "plan");
    expect(result.isError).toBe(true);
    expect(await f.tools.execute(name, f.args, f.task.id, 1, "plan")).toBe(result.output);
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
    expect(f.bus.executionControl(f.task.id)?.receipt).toBeUndefined();
  },
);

it.each(["write_file", "bash", "mcp__fixture__read"])(
  "preserves the original %s action string entry",
  async (name) => {
    const f = fixture("plan");
    const deps = { ...f.deps, grants: new Map<string, string>() };
    const expected = await f.tools.executeResult(name, f.args, f.task.id, 1, "plan");
    const output =
      name === "write_file"
        ? await executeFileAction(deps, name, f.args, f.task.id, 1, "plan")
        : name === "bash"
          ? await executeCommandAction(deps, f.args, f.task.id, 1, "plan")
          : await executeMcpAction(deps, name, f.args, f.task.id, 1, "plan");
    expect(output).toBe(expected.output);
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
  },
);
