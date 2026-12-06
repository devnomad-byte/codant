/** Boundary units: real owner/source checks/public read; external FS/artifact and upstream output are RAM.
 * Repository preparation and sandbox output are finite completion ports, not native/Hunt acceptance.
 */
import type { BigIntStats } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitReadError, openGitRead } from "../src/ant/git-read.js";
import type { GitReadOperation } from "../src/ant/git-read.js";
import { HuntGitSourceChecks } from "../src/ant/hunt-git-source-checks.js";
import type { HuntGitReadRequest } from "../src/ant/hunt-git-process.js";
import { WindowsGitReadExecution } from "../src/ant/windows-git-read-execution.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import type { WindowsGitArtifact } from "../src/sandbox/windows-git-artifact.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external IO in boundary RAM unit");
  }),
  open: vi.fn<() => WindowsGitArtifact>(),
  full: vi.fn<() => void>(),
  path: vi.fn<(path: string) => string>(),
  facts: vi.fn<() => BigIntStats>(),
  read: vi.fn<() => Promise<{ stdout: Buffer; stderr: Buffer; exitCode: number }>>(),
  repositoryClose: vi.fn<() => Promise<void>>(),
  sandboxFinish: vi.fn<() => Promise<void>>(),
}));
vi.mock("node:fs", () => ({
  constants: { O_RDONLY: 0 },
  realpathSync: { native: ports.path },
  lstatSync: ports.facts,
  accessSync: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  open: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  mkdir: ports.denied,
  mkdtemp: ports.denied,
  opendir: ports.denied,
  readdir: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  rmdir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("../src/sandbox/windows-git-artifact.js", () => ({ openInstalledWindowsGit: ports.open }));
// Explicit upstream completion ports: no duplicate repository/source/native implementation.
vi.mock("../src/ant/git-read-repository.js", () => ({
  GitReadRepository: class {
    environment = {};
    readRoots: string[] = [];
    windowsManifest = {};
    hasActiveWork = false;
    prepare() {
      return Promise.resolve();
    }
    prepareSubmodules() {
      return Promise.resolve();
    }
    check() {
      return Promise.resolve();
    }
    close = ports.repositoryClose;
  },
}));
vi.mock("../src/ant/git-sandbox-read.js", () => ({
  GitSandboxRead: class {
    hasActiveWork = false;
    read = ports.read;
    finish = ports.sandboxFinish;
  },
}));

const workspace = resolve("RAM-integrity-boundary-workspace"),
  binary = resolve("RAM-integrity-install/codant-windows-git-wasi.exe"),
  home = resolve("RAM-integrity-home");
const facts = Object.freeze({ dev: 1n, ino: 2n }) as BigIntStats;
const executions = new Set<WindowsGitReadExecution>(),
  operations = new Set<GitReadOperation>();
const artifacts: WindowsGitArtifact[] = [];
function artifact(): WindowsGitArtifact {
  const value: WindowsGitArtifact = {
    directory: resolve("RAM-integrity-install"),
    binary,
    manifest: {
      schemaVersion: 1,
      name: "codant-windows-git-wasi.exe",
      version: "1.0.0",
      platform: "win32",
      arch: "x64",
      target: "x86_64-pc-windows-msvc",
      sourceSha256: "a".repeat(64),
      files: [],
    },
    assertCurrent: ports.full,
    close: vi.fn(),
  };
  artifacts.push(value);
  ports.open.mockReturnValueOnce(value);
  return value;
}
function fixture() {
  const original = artifact(),
    signal = new AbortController(),
    budget = new WorkspaceDiffGitBudget(),
    guard = vi.fn<() => void>();
  const execution = new WindowsGitReadExecution({
    manager: ports.denied,
    workspaceRoot: workspace,
    budget,
    signal: signal.signal,
    guard,
  });
  executions.add(execution);
  return { execution, original, signal, budget, guard };
}
function request(): HuntGitReadRequest {
  return {
    executable: binary,
    root: workspace,
    args: ["--version"],
    prefix: [],
    env: {},
    signal: new AbortController().signal,
    guard: ports.denied,
    progress: ports.denied,
    register: ports.denied,
    registerInvocation: ports.denied,
    getRemaining: ports.denied,
    consumeBytes: ports.denied,
    getDeadline: ports.denied,
    recordProgressFailure: ports.denied,
  };
}
function sourceChecks(execution: WindowsGitReadExecution) {
  return new HuntGitSourceChecks({
    get git() {
      return ports.denied();
    },
    assertBudget: ports.denied,
    signal: ports.denied,
    assertRuntimeCurrent: ports.denied,
    finished: ports.denied,
    inputPreparationComplete: ports.denied,
    inventoryDeadline: ports.denied,
    nativeDeadline: ports.denied,
    firstUnsettledCause: ports.denied,
    assertInvocationCurrent: ports.denied,
    assertIssuedLayout: ports.denied,
    ownsConfigSource: ports.denied,
    readExecution: () => execution,
    sourceRoot: () => workspace,
    environment: () => ({ home, profile: undefined }),
    root: () => workspace,
    rootFacts: () => facts,
    executable: () => binary,
    executableFacts: () => undefined,
    hashes: new Map(),
    guardCPU: ports.denied,
    routes: ports.denied,
    version: ports.denied,
    targets: new Map(),
    managedRoot: ports.denied,
    guard: ports.denied,
    deadline: ports.denied,
    setRoot: ports.denied,
    setRootFacts: ports.denied,
    setExecutable: ports.denied,
    setExecutableFacts: ports.denied,
    setSnapshot: ports.denied,
    setLayout: ports.denied,
    layout: ports.denied,
    setConfigSource: ports.denied,
    prepareVersion: ports.denied,
  });
}
function operation() {
  artifact();
  // The upstream RAM reader receives this handle but may not execute or retire real work.
  const manager: Pick<SandboxManager, keyof SandboxManager> = {
    workspaceRoot: workspace,
    tempRoot: workspace,
    availability: ports.denied,
    execute: ports.denied,
    dispose: ports.denied,
    assertSettled: ports.denied,
    drain: ports.denied,
  };
  const value = openGitRead({
    workspaceRoot: workspace,
    assertCurrent: () => undefined,
    sandbox: () => manager as SandboxManager,
  });
  operations.add(value);
  return value;
}
beforeEach(() => {
  ports.path.mockImplementation((path) => path);
  ports.facts.mockReturnValue(facts);
  ports.full.mockImplementation(() => undefined);
  ports.read.mockResolvedValue({
    stdout: Buffer.from("RAM status"),
    stderr: Buffer.alloc(0),
    exitCode: 0,
  });
  ports.repositoryClose.mockResolvedValue();
  ports.sandboxFinish.mockResolvedValue();
  vi.stubEnv("HOME", home);
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  const results = await Promise.allSettled([...operations].map((value) => value.finish()));
  results.push(...(await Promise.allSettled([...executions].map((value) => value.finish()))));
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as unknown] : [],
  );
  for (const value of operations)
    if (value.hasActiveWork) failures.push(new Error("Original operation remains active"));
  for (const value of executions)
    if (value.hasActiveWork) failures.push(new Error("Original execution remains active"));
  try {
    expect(ports.denied).not.toHaveBeenCalled();
    for (const original of artifacts) expect(original.close).toHaveBeenCalledTimes(1);
    if (failures.length) throw new AggregateError(failures, "Original RAM owner cleanup failed");
  } finally {
    operations.clear();
    executions.clear();
    artifacts.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const port of Object.values(ports)) port.mockReset();
  }
});

describe.skipIf(process.platform !== "win32")(
  "WIKI061 separate source and helper integrity boundaries",
  () => {
    it("keeps original source directory, environment and executable identity gates without full helper IO", () => {
      const f = fixture(),
        checks = sourceChecks(f.execution);
      checks.checkSource();
      f.execution.assertCurrent();
      expect(ports.full).not.toHaveBeenCalled();
      ports.facts.mockReturnValue({ ...facts, ino: 3n });
      expect(() => checks.checkSource()).toThrow("源目录真实实体已变化");
      ports.facts.mockReturnValue(facts);
      vi.stubEnv("HOME", home + "-changed");
      expect(() => checks.checkSource()).toThrow("HOME/USERPROFILE上下文已变化");
      vi.stubEnv("HOME", home);
      Object.defineProperty(f.execution, "executable", {
        value: binary + ".changed",
        configurable: true,
      });
      expect(() => checks.checkSource()).toThrow("固定helper身份已变化");
      expect(ports.full).not.toHaveBeenCalled();
    });

    it("rejects invalid helpers at real run admission and public delivery without rewriting an earlier unknown", async () => {
      const f = fixture(),
        cause = new Error("Original RAM helper integrity failure");
      ports.full.mockImplementationOnce(() => {
        throw cause;
      });
      expect(() => f.execution.run(request())).toThrow(cause);
      expect(ports.denied).not.toHaveBeenCalled();
      const current = operation();
      ports.read.mockImplementationOnce(async () => {
        ports.full.mockImplementationOnce(() => {
          throw cause;
        });
        return { stdout: Buffer.from("withheld RAM output"), stderr: Buffer.alloc(0), exitCode: 0 };
      });
      let failure: unknown;
      try {
        await current.readBytes({ kind: "status" });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(GitReadError);
      expect(failure).toMatchObject({
        code: "source",
        readFailure: { kind: "unavailable", cause },
      });
      expect((failure as GitReadError).cause).toBe(cause);
      const earlier = operation(),
        confirmClose = vi.fn<() => Promise<void>>().mockResolvedValue();
      const unknown = new GitReadError("sandbox", { kind: "unconfirmed", cause, confirmClose });
      ports.read.mockRejectedValueOnce(unknown);
      await expect(earlier.readBytes({ kind: "status" })).rejects.toBe(unknown);
      expect(unknown.readFailure.confirmClose).toBe(confirmClose);
      await earlier.finish();
      operations.delete(earlier);
      expect(confirmClose).toHaveBeenCalledTimes(1);
    });

    it("keeps original cancellation, ended-owner and post-integrity deadline guards", async () => {
      const cancelled = fixture(),
        cause = new Error("Original RAM cancellation");
      cancelled.signal.abort(cause);
      expect(() => cancelled.execution.assertCurrent()).toThrow(cause);
      expect(() => cancelled.execution.assertExecutable()).toThrow(cause);
      expect(ports.full).not.toHaveBeenCalled();
      const ended = fixture(),
        finishing = ended.execution.finish();
      expect(() => ended.execution.assertCurrent()).toThrow("已撤准入或失败");
      await finishing;
      expect(ended.execution.hasActiveWork).toBe(false);
      expect(() => ended.execution.assertExecutable()).toThrow("已撤准入或失败");
      const expired = fixture(),
        clock = vi.spyOn(Date, "now");
      ports.full.mockImplementationOnce(() => {
        clock.mockReturnValue(expired.budget.deadline);
      });
      expect(() => expired.execution.assertExecutable()).toThrow("累计10秒Git预算已耗尽");
      clock.mockRestore();
    });
  },
);
