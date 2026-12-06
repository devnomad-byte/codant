/** Real execution/freeze, Scope and ProcessOwner; storage/artifact/Manager are finite RAM ports. */
import type * as Fs from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GitReadError } from "../src/ant/git-read.js";
import { GitSandboxRead } from "../src/ant/git-sandbox-read.js";
import type { GitRepositoryContext } from "../src/ant/hunt-git-context.js";
import { WindowsGitReadExecution } from "../src/ant/windows-git-read-execution.js";
import { WorkspaceDiffExecution } from "../src/ant/workspace-diff-execution.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxManager } from "../src/sandbox/manager.js";
import type { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import type { WindowsGitArtifact } from "../src/sandbox/windows-git-artifact.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in artifact-borrow RAM unit");
  }),
  artifact: vi.fn<() => WindowsGitArtifact>(),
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
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Fs>()),
  accessSync: ports.denied,
  lstatSync: ports.denied,
  statSync: ports.denied,
  realpathSync: ports.denied,
  openSync: ports.denied,
  closeSync: ports.denied,
  readSync: ports.denied,
  readFileSync: ports.denied,
  writeFileSync: ports.denied,
  mkdirSync: ports.denied,
  unlinkSync: ports.denied,
  rmSync: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  open: ports.denied,
  mkdir: ports.denied,
  mkdtemp: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  opendir: ports.denied,
  rmdir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));
vi.mock("node:net", () => ({
  connect: ports.denied,
  createConnection: ports.denied,
  createServer: ports.denied,
}));
vi.mock("node:http", () => ({
  request: ports.denied,
  get: ports.denied,
  createServer: ports.denied,
}));
vi.mock("node:https", () => ({
  request: ports.denied,
  get: ports.denied,
  createServer: ports.denied,
}));
vi.mock("../src/sandbox/windows-git-artifact.js", () => ({
  openInstalledWindowsGit: ports.artifact,
}));
vi.mock("../src/ant/git-read-files.js", () => ({
  GitReadFiles: class {
    hasActiveWork = false;
    constructor(private readonly guard: () => void) {}
    async create() {
      this.guard();
      this.hasActiveWork = true;
      return resolve("C:/ram/config");
    }
    async write() {
      this.guard();
    }
    async check() {
      this.guard();
    }
    async close() {
      this.hasActiveWork = false;
    }
  },
}));

const workspace = resolve("C:/ram/workspace"),
  binary = resolve("C:/ram/install/git.exe");
const closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const close of closers)
      try {
        await close();
      } catch (cause) {
        failures.push(cause);
      }
    expect(ports.denied).not.toHaveBeenCalled();
    if (failures.length) throw new AggregateError(failures, "Original RAM owner closure failed");
  } finally {
    closers.length = 0;
    ports.denied.mockClear();
    vi.unstubAllGlobals();
  }
});
function installation() {
  let closed = false;
  const close = vi.fn(() => {
    closed = true;
  });
  const artifact: WindowsGitArtifact = Object.freeze({
    directory: resolve("C:/ram/install"),
    binary,
    manifest: Object.freeze({
      schemaVersion: 1,
      name: "codant-windows-git-wasi.exe",
      version: "1.0.0",
      platform: "win32",
      arch: "x64",
      target: "x86_64-pc-windows-msvc",
      sourceSha256: "0".repeat(64),
      files: Array.from({ length: 8 }, (_, n) => ({
        path: `ram-${n}`,
        bytes: 1,
        sha256: "0".repeat(64),
      })),
    }),
    assertCurrent() {
      if (closed) throw new Error("RAM original installation already closed");
    },
    close,
  });
  ports.artifact.mockReturnValue(artifact);
  return { artifact, close };
}
function managerPort(): Pick<SandboxManager, keyof SandboxManager> {
  return {
    workspaceRoot: workspace,
    tempRoot: resolve("C:/ram/temp"),
    availability: ports.denied,
    execute: ports.denied,
    drain: async () => {},
    assertSettled() {},
    dispose: ports.denied,
  };
}
/** Only the exact completed upstream private-view fields consumed by freeze are available. */
function context(): GitRepositoryContext {
  return {
    privateView: {
      cwd: workspace,
      worktree: workspace,
      gitDir: resolve(workspace, ".git"),
      commonDir: resolve(workspace, ".git"),
      map: ports.denied,
      mapNested: ports.denied,
      mapIgnoreBlob: ports.denied,
      mapSelectionKind: ports.denied,
      mapObject: ports.denied,
      mapObjectStore: ports.denied,
      refreshSharedIndex: ports.denied,
      checkCurrent: ports.denied,
      assertCurrent: ports.denied,
      assert: ports.denied,
      check: ports.denied,
      checkCwd: ports.denied,
    },
    get layout() {
      return ports.denied();
    },
    get format() {
      return ports.denied();
    },
    get version() {
      return ports.denied();
    },
    get worktree() {
      return ports.denied();
    },
    get compatObjectMap() {
      return ports.denied();
    },
    get refRoots() {
      return ports.denied();
    },
    get head() {
      return ports.denied();
    },
    get branch() {
      return ports.denied();
    },
    refClosureComplete: true,
    objectClosureComplete: false,
  };
}
function manifest() {
  return {
    version: 1 as const,
    repositories: [
      {
        cwd: workspace,
        worktreeRoot: workspace,
        environment: {},
        readRoots: [workspace],
        aliases: [],
      },
    ],
    readRoots: [workspace],
    aliases: [],
  };
}

describe.skipIf(process.platform !== "win32")("frozen original artifact borrowing", () => {
  it("actual freeze checks its completed source once before signing and never signs a failed check", async () => {
    const first = installation(),
      manager = managerPort();
    const execution = new WorkspaceDiffExecution({
      manager: manager as SandboxManager,
      workspaceRoot: workspace,
      dataDirectory: resolve("C:/ram/data"),
      preparationRoots: [],
      signal: new AbortController().signal,
      budget: new WorkspaceDiffGitBudget(),
      guard() {},
    });
    closers.push(() => execution.finish());
    const gate = Promise.withResolvers<undefined>(),
      entered = Promise.withResolvers<undefined>();
    let signed = false;
    const check = vi.fn(async () => {
      entered.resolve(undefined);
      await gate.promise;
    });
    const pending = execution
      .freeze(context(), () => {}, check)
      .then((owner) => {
        signed = true;
        return owner;
      });
    // A failed assertion still releases only this original RAM gate before the original owner closes.
    closers.unshift(async () => {
      gate.resolve(undefined);
      await pending;
    });
    await entered.promise;
    expect(signed).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
    gate.resolve(undefined);
    const owner = await pending;
    expect(owner.windowsArtifact).toBe(first.artifact);
    expect(check).toHaveBeenCalledTimes(1);
    await expect(execution.freeze(context(), () => {}, check)).rejects.toThrow("不得重签");
    expect(check).toHaveBeenCalledTimes(1);

    const failed = installation(),
      failure = new Error("Original RAM final source check failed");
    const rejected = new WorkspaceDiffExecution({
      manager: manager as SandboxManager,
      workspaceRoot: workspace,
      dataDirectory: resolve("C:/ram/data"),
      preparationRoots: [],
      signal: new AbortController().signal,
      budget: new WorkspaceDiffGitBudget(),
      guard() {},
    });
    closers.push(() => rejected.finish());
    const finalCheck = vi.fn(async () => {
      throw failure;
    });
    let failedOwner: unknown;
    await expect(
      rejected
        .freeze(context(), () => {}, finalCheck)
        .then((value) => {
          failedOwner = value;
        }),
    ).rejects.toBe(failure);
    expect(failedOwner).toBeUndefined();
    expect(finalCheck).toHaveBeenCalledTimes(1);
    expect(failed.close).not.toHaveBeenCalled();
  });

  it("actual frozen Scope borrows the same installation, rejects exe mismatch, and never closes borrowed FDs", async () => {
    const original = installation(),
      manager = managerPort(),
      budget = new WorkspaceDiffGitBudget();
    const execution = new WindowsGitReadExecution({
      manager: () => manager as SandboxManager,
      workspaceRoot: workspace,
      dataDirectory: resolve("C:/ram/data"),
      guard() {},
      budget,
    });
    closers.push(() => execution.finish());
    const artifact = execution.borrowArtifact();
    expect(artifact).toBe(original.artifact);
    const scope = new WindowsGitReadScope({
      executable: binary,
      artifact,
      manifest: manifest(),
      cwd: workspace,
      environment: { HOME: resolve("C:/ram/home") },
      guard() {},
      budget,
    });
    scope.prepare();
    expect(scope.preparationSession).toBeUndefined();
    expect(scope.borrowedArtifact).toBe(artifact);
    const request = scope.request([binary, "status"], workspace);
    expect(request.repositories[0]?.frozen).toBe(true);
    scope.recordUsage(0);
    scope.accountOutput(0);
    scope.close();
    expect(scope.hasActiveWork).toBe(false);
    expect(original.close).not.toHaveBeenCalled();
    const mismatch = new WindowsGitReadScope({
      executable: resolve("C:/ram/other.exe"),
      artifact,
      manifest: manifest(),
      cwd: workspace,
      environment: {},
      guard() {},
      budget,
    });
    mismatch.prepare();
    try {
      expect(() => mismatch.borrowedArtifact).toThrow("偏离原固定程序");
    } finally {
      mismatch.close();
    }
    expect(original.close).not.toHaveBeenCalled();
    await execution.finish();
    expect(original.close).toHaveBeenCalledTimes(1);
    expect(execution.hasActiveWork).toBe(false);
    expect(() => execution.borrowArtifact()).toThrow();
  });

  it("actual unknown read retains the first original ProcessOwner failure and its unconfirmed-close capability", async () => {
    const original = installation(),
      first = new Error("Original RAM pre-spawn failure"),
      later = new Error("Later RAM revoke");
    const closing = new Error("RAM Manager closure still unconfirmed");
    let closeConfirmed = false,
      processOwner: SandboxProcessOwner | undefined;
    const port = managerPort();
    port.drain = async () => {
      if (!closeConfirmed) throw closing;
    };
    port.execute = async (_command, options) => {
      processOwner = options.ownedProcess;
      if (!processOwner || !(options.readScope instanceof WindowsGitReadScope))
        return ports.denied();
      expect(options.readScope.borrowedArtifact).toBe(original.artifact);
      processOwner.notStarted(first);
      processOwner.revoke(later);
      return {
        outcome: "unknown",
        output: "",
        stdout: "",
        stderr: "",
        isError: true,
        timedOut: false,
        denied: false,
        assemblyFailure: false,
        exitCode: null,
      };
    };
    const reader = new GitSandboxRead({
      manager: port as SandboxManager,
      roots: [workspace],
      executable: binary,
      environment: {},
      cwd: workspace,
      guard() {},
      budget: new WorkspaceDiffGitBudget(),
      windowsManifest: manifest(),
      windowsArtifact: original.artifact,
    });
    closers.push(async () => {
      closeConfirmed = true;
      await reader.finish();
      original.artifact.close();
    });
    let retained: GitReadError | undefined;
    try {
      await reader.read([binary, "status"]);
    } catch (cause) {
      if (!(cause instanceof GitReadError)) throw cause;
      retained = cause;
    }
    expect(retained).toBeInstanceOf(GitReadError);
    if (
      !retained ||
      retained.readFailure.kind !== "unconfirmed" ||
      !retained.readFailure.confirmClose
    )
      throw new Error("Original unconfirmed read capability missing");
    const aggregate = retained.cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    if (!(aggregate instanceof AggregateError)) throw new Error("Original aggregate missing");
    const unknown: unknown = aggregate.errors[0];
    expect(unknown).toBeInstanceOf(Error);
    if (!(unknown instanceof Error)) throw new Error("Original unknown failure missing");
    expect(unknown.cause).toBe(first);
    expect(aggregate.errors[1]).toBe(closing);
    expect(processOwner?.failure).toBe(first);
    expect(processOwner?.snapshot.childRecorded).toBe(false); // No native/OS closure is claimed.
    expect(reader.hasActiveWork).toBe(true);
    await expect(retained.readFailure.confirmClose()).rejects.toBe(closing);
    closeConfirmed = true;
    await retained.readFailure.confirmClose();
    expect(reader.hasActiveWork).toBe(false);
    expect(processOwner?.failure).toBe(first);
    expect(retained.cause).toBe(aggregate);
    expect(original.close).not.toHaveBeenCalled();
  });
});
