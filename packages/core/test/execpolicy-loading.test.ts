import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Fs from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { WorkerAnt } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import type { ModelClient } from "../src/model/client.js";
import type { WireAdapter } from "../src/model/types.js";
import { ExecPolicyManager, parseRulesDsl } from "../src/sandbox/policy-manager.js";

const io = vi.hoisted(() => ({ path: "", failure: undefined as Error | undefined }));
const executor = vi.hoisted(() => ({
  run: vi.fn(async (...args: unknown[]) => {
    void args;
    return {
      output: "fixture-only",
      stdout: "fixture-only",
      stderr: "",
      exitCode: 0,
      isError: false,
      outcome: "succeeded" as const,
      timedOut: false,
      denied: false,
      assemblyFailure: false,
    };
  }),
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === io.path && io.failure) return Promise.reject(io.failure);
      return fs.readFile(...args);
    },
  };
});
vi.mock("../src/sandbox/manager.js", async () => {
  const { realpathSync } = await import("node:fs");
  return {
    SandboxManager: class {
      readonly workspaceRoot: string;
      constructor(options: { workspaceRoot: string }) {
        this.workspaceRoot = realpathSync(options.workspaceRoot);
      }
      execute = executor.run;
    },
  };
});
vi.mock("node:child_process", () => {
  const blocked = () => {
    throw new Error("No host process in this fixture");
  };
  return {
    spawn: blocked,
    spawnSync: blocked,
    exec: blocked,
    execSync: blocked,
    execFile: blocked,
    execFileSync: blocked,
    fork: blocked,
  };
});
vi.mock("../src/model/config.js", () => ({ loadProjectConfig: async () => ({}) }));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));
const retainedWorkers: Awaited<ReturnType<typeof workerFixture>>[] = [];
let blockedCleanup: AggregateError | undefined;
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
});
afterEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  io.path = "";
  io.failure = undefined;
  executor.run.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  'prefix_typo(["private-marker"], decision="forbidden")',
  'prefix_rule(["echo"], decision="invalid")',
  'prefix_rule(["echo", invalid], decision="forbidden")',
  'prefix_rule(["echo", 1], decision="forbidden")',
  'prefix_rule([], decision="forbidden")',
  'prefix_rule([""], decision="forbidden")',
  'prefix_rule(["echo"], decision="forbidden", extra="private-marker")',
  'prefix_rule(["echo"], decision="forbidden", justification="private-marker") junk',
  'prefix_rule(["echo", "\\q-private-marker"], decision="forbidden")',
  'network_rule("example.test", protocol="invalid", decision="allow")',
  'host_executable("echo", paths=["", "/bin/echo"])',
])("rejects the entire invalid declaration without exposing its contents: %s", (line) => {
  expect(() => parseRulesDsl(`# fixture\n${line}`)).toThrow(/^执行规则第 2 行无效/);
  try {
    parseRulesDsl(`# fixture\n${line}`);
  } catch (error) {
    expect(String(error)).not.toContain("private-marker");
  }
});

it("decodes complete JSON values and preserves the declared valid syntax", () => {
  const tokens = ["echo", "", 'a"b', "C:\\fixture\\echo", "tab\tvalue"];
  const path = "C:\\fixture\\echo";
  const policy = parseRulesDsl(
    [
      "# comment",
      "// comment",
      "",
      `prefix_rule(${JSON.stringify(tokens)}, decision="forbidden", justification="test\\tfixture")`,
      `host_executable("echo", paths=${JSON.stringify([path])})`,
      ...["http", "https", "socks5-tcp", "socks5-udp"].map(
        (protocol) => `network_rule("example.test", protocol="${protocol}", decision="prompt")`,
      ),
    ].join("\r\n"),
  );
  expect(policy.rulesByProgram.get("echo")).toEqual([
    { tokens, decision: "forbidden", justification: "test\tfixture" },
  ]);
  expect(policy.hostExecutables.get("echo")?.paths).toEqual([path]);
  expect(policy.networkRules.map((rule) => rule.protocol)).toEqual([
    "http",
    "https",
    "socks5-tcp",
    "socks5-udp",
  ]);
});

it.each(["EACCES", "EPERM", "EIO"])(
  "propagates %s and retains the installed policy",
  async (code) => {
    const manager = new ExecPolicyManager();
    manager.mergeOverlay(parseRulesDsl('prefix_rule(["echo"], decision="forbidden")'));
    const installed = manager.policy;
    io.path = "fixture-rules";
    io.failure = Object.assign(new Error("fixture IO failure"), { code });
    await expect(manager.loadRules(io.path)).rejects.toBe(io.failure);
    expect(manager.policy).toBe(installed);
    expect(manager.rulesPath).toBe("");
  },
);

it("accepts optional ENOENT and blank/comment files without replacing existing rules", async () => {
  const root = await mkdtemp(join(tmpdir(), "codant-policy-empty-"));
  const path = join(root, "execpolicy.rules");
  const manager = new ExecPolicyManager();
  await manager.loadRules(path);
  expect(manager.rulesPath).toBe(path);
  manager.mergeOverlay(parseRulesDsl('prefix_rule(["echo"], decision="forbidden")'));
  const before = manager.policy;
  await writeFile(path, "\r\n# comment\r\n// comment\r\n");
  await manager.loadRules(path);
  expect(manager.checkArgv(["echo"], "full").decision).toBe("forbidden");
  expect(manager.policy.rulesByProgram).toEqual(before.rulesByProgram);
});

it("does not install a valid first line when a later declaration is invalid", async () => {
  const root = await mkdtemp(join(tmpdir(), "codant-policy-invalid-"));
  const path = join(root, "execpolicy.rules");
  const contents = 'prefix_rule(["echo"], decision="allow")\ninvalid-private-marker';
  await writeFile(path, contents);
  const manager = new ExecPolicyManager();
  manager.mergeOverlay(parseRulesDsl('prefix_rule(["existing"], decision="prompt")'));
  const before = manager.policy;
  await expect(manager.loadRules(path)).rejects.toThrow(/^执行规则第 2 行无效/);
  expect(manager.policy).toBe(before);
  expect(manager.rulesPath).toBe("");
  expect(await readFile(path, "utf8")).toBe(contents);
});

async function workerFixture(route: "command" | "preflight" | "hook") {
  const root = await mkdtemp(join(tmpdir(), "codant-policy-worker-"));
  vi.stubEnv("CODANT_DATA_DIR", root);
  const path = join(root, "execpolicy.rules");
  const bus = new PheromoneBus(new FakeClock(100));
  const action = vi.spyOn(bus, "beginAction");
  const approval = vi.fn(async () => "approved" as const);
  let round = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete() {
      throw new Error("No nonstream model");
    },
    async *stream() {
      if (round++ === 0) {
        yield {
          kind: "tool-call",
          call: {
            callId: "call",
            name: "bash",
            arguments: '{"command":"echo policy-fixture"}',
          },
        };
        yield { kind: "finish", reason: "tool_use" };
      } else {
        yield { kind: "text-delta", text: "done" };
        yield { kind: "finish", reason: "stop" };
      }
    },
  };
  const model = {
    bind: async () => ({ model: "fixture", contextWindow: 128000 }),
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none" }),
  } as unknown as ModelClient;
  const hooks = new HookEngine(
    route === "command"
      ? undefined
      : route === "hook"
        ? { turn_start: "echo hook-fixture" }
        : { pre_tool_use: "echo hook-fixture" },
  );
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    workspaceRoot: root,
    id: "worker",
    hooks,
    getMode: () => "full",
    approvalHandler: approval,
  });
  const task = bus.submit({ title: "policy fixture" });
  bus.claim(task.id, worker.id);
  const events: string[] = [];
  const run = () => {
    round = 0;
    return worker.runMessage({
      sessionId: "session",
      taskId: task.id,
      generation: 1,
      text: "fixture",
      history: [],
      projectDoc: { content: "", files: [], truncated: false },
      sink: {
        emit: (event) => {
          events.push(event.type);
        },
      },
    });
  };
  return { path, action, approval, events, run, worker, hooks };
}

it.each(["command", "preflight", "hook"] as const)(
  "stops actual Worker %s on policy preparation failure before approval, action and dispatch",
  async (route) => {
    const owners: Awaited<ReturnType<typeof workerFixture>>[] = [];
    const operations: Promise<unknown>[] = [],
      failures: unknown[] = [];
    let cleanupFailed = false;
    try {
      const unreadable = await workerFixture(route);
      owners.push(unreadable);
      io.path = unreadable.path;
      io.failure = Object.assign(new Error("fixture rules unreadable"), { code: "EACCES" });
      const first = unreadable.run();
      operations.push(first);
      await expect(first).rejects.toBe(io.failure);

      const invalid = await workerFixture(route);
      owners.push(invalid);
      expect(invalid.path).not.toBe(io.path);
      await writeFile(
        invalid.path,
        'prefix_rule(["echo"], decision="forbidden")\ninvalid-private-marker',
      );
      const second = invalid.run();
      operations.push(second);
      await expect(second).rejects.toThrow(/^执行规则第 2 行无效/);
      expect(io.failure).toBeDefined(); // The original IO fault was not cleared to reuse an owner.
      for (const f of owners) {
        expect(f.events).toContain("turn/failed");
        expect(f.events).not.toContain("turn/completed");
        expect(f.approval).not.toHaveBeenCalled();
        expect(f.action).not.toHaveBeenCalled();
        expect(f.hooks.snapshot().unknown).toBe(0);
        expect(JSON.stringify(f.hooks.snapshot().diagnostics)).not.toContain(
          "invalid-private-marker",
        );
      }
      expect(executor.run).not.toHaveBeenCalled();
    } catch (cause) {
      failures.push(cause);
    } finally {
      for (const f of owners) {
        try {
          f.hooks.close();
          f.worker.stopSandbox();
        } catch (cause) {
          cleanupFailed = true;
          failures.push(cause);
        }
      }
      await Promise.allSettled(operations);
      for (const f of owners) {
        const closed = await Promise.allSettled([
          f.worker.drainSandbox().then(() => f.worker.assertSandboxSettled()),
          f.worker.readResources.drain().then((errors) => {
            if (errors.length)
              throw new AggregateError(errors, "Original policy reads unconfirmed");
            f.worker.readResources.assertSettled(f.worker);
            expect(f.worker.readResources.hasActiveWork).toBe(false);
          }),
          f.hooks.drain().then(() => expect(f.hooks.hasActiveWork).toBe(false)),
        ]);
        for (const result of closed)
          if (result.status === "rejected") {
            cleanupFailed = true;
            failures.push(result.reason);
          }
      }
    }
    if (cleanupFailed) {
      retainedWorkers.push(...owners);
      blockedCleanup = new AggregateError(failures, "Original policy owners retained", {
        cause: failures[0],
      });
      throw blockedCleanup;
    }
    if (failures.length) throw failures[0];
  },
);

it("retries the same Worker policy load after a read failure", async () => {
  const f = await workerFixture("command");
  const failure = Object.assign(new Error("fixture rules unreadable"), { code: "EACCES" });
  io.path = f.path;
  io.failure = failure;
  try {
    const first = f.worker.huntPolicyManager();
    expect(f.worker.huntPolicyManager()).toBe(first);
    await expect(first).rejects.toBe(failure);
    await expect(f.run()).rejects.toBe(failure);
    expect(f.approval).not.toHaveBeenCalled();
    expect(f.action).not.toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();

    await writeFile(f.path, 'prefix_rule(["echo"], decision="forbidden")', { flag: "wx" });
    io.failure = undefined;
    const retry = f.worker.huntPolicyManager();
    expect(f.worker.huntPolicyManager()).toBe(retry);
    const manager = await retry;
    expect(manager.checkArgv(["echo", "policy-fixture"], "full").decision).toBe("forbidden");
    expect(f.worker.huntPolicyManager()).toBe(retry);
  } finally {
    f.hooks.close();
    f.worker.stopSandbox();
    await Promise.all([f.hooks.drain(), f.worker.drainSandbox()]);
    f.worker.assertSandboxSettled();
    f.worker.readResources.assertSettled(f.worker);
  }
});

it("the actual Worker still executes with optional missing rules through the substituted sandbox", async () => {
  const f = await workerFixture("command");
  await expect(f.run()).resolves.toMatchObject({ reply: "done" });
  expect(f.action).toHaveBeenCalledOnce();
  expect(executor.run).toHaveBeenCalledOnce();
  expect(executor.run.mock.calls[0]?.[0]).toBe("echo policy-fixture");
  expect(f.events.at(-1)).toBe("turn/completed");
});
