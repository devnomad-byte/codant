import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { SandboxManager } from "../sandbox/manager.js";
import { isWindowsGitReadPlatform } from "../sandbox/windows-git-read-scope.js";
import { sameFileMetadata } from "./file-version.js";
import { fixedGitEnvironment, resolveHostGit } from "./git-read.js";
import type { GitRawRepositoryOwner, GitPrivateComparisonOwner } from "./git-read.js";
import { GitReadFiles } from "./git-read-files.js";
import { GitSandboxRead } from "./git-sandbox-read.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import type {
  HuntGitReadExecution,
  HuntGitReadRequest,
  ProcessOwner,
  HuntGitInvocationOwner,
} from "./hunt-git-process.js";
import { contains } from "./read-boundary.js";
import { WindowsGitReadExecution } from "./windows-git-read-execution.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";

/** One query's preparation and frozen reads borrow only its original Manager. */
export class WorkspaceDiffExecution implements HuntGitReadExecution {
  readonly executable: string;
  readonly windowsOwner: "current" | "linked" | false;
  readonly #windows: WindowsGitReadExecution | undefined;
  readonly #executableFacts: BigIntStats | undefined;
  readonly #files: GitReadFiles;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #readers = new Map<
    GitSandboxRead,
    { owner: ProcessOwner; invocation: HuntGitInvocationOwner; confirm: () => void }
  >();
  #empty: Promise<{ directory: string; file: string }> | undefined;
  #frozen: GitRawRepositoryOwner | undefined;
  #closing = false;
  #closed = false;
  #finish: Promise<void> | undefined;
  constructor(
    private readonly deps: {
      manager: SandboxManager;
      workspaceRoot: string;
      dataDirectory: string;
      preparationRoots: readonly string[];
      signal: AbortSignal;
      budget: WorkspaceDiffGitBudget;
      guard: () => void;
    },
  ) {
    this.#files = new GitReadFiles(() => this.assertCurrent());
    if (isWindowsGitReadPlatform()) {
      this.#windows = new WindowsGitReadExecution({ ...deps, manager: () => deps.manager });
      this.executable = this.#windows.executable;
      this.windowsOwner = this.#windows.windowsOwner;
    } else {
      const boundary = {
        logicalRoot: resolve(deps.workspaceRoot),
        realRoot: realpathSync.native(deps.workspaceRoot),
      };
      this.executable = resolveHostGit(boundary, () => this.assertCurrent());
      this.#executableFacts = lstatSync(this.executable, { bigint: true });
      this.windowsOwner = false;
    }
  }
  get hasActiveWork(): boolean {
    return (
      !this.#closed ||
      this.#pending.size !== 0 ||
      this.#readers.size !== 0 ||
      (this.#windows?.hasActiveWork ?? false) ||
      this.#files.hasActiveWork
    );
  }
  assertCurrent(): void {
    this.deps.guard();
    this.deps.signal.throwIfAborted();
    this.deps.budget.assertCurrent();
    if (this.#closing || this.#closed) throw new Error("原差异执行端口已撤准入");
  }
  assertExecutable(): void {
    this.assertCurrent();
    if (this.#windows) this.#windows.assertExecutable();
    else {
      const current = lstatSync(this.executable, { bigint: true });
      if (
        !this.#executableFacts ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        !sameFileMetadata(this.#executableFacts, current) ||
        current.mode !== this.#executableFacts.mode ||
        current.uid !== this.#executableFacts.uid ||
        realpathSync.native(this.executable) !== this.executable
      )
        throw new Error("原受限Git程序实体或权限变化");
    }
    this.assertCurrent();
  }
  #emptyConfig(): Promise<{ directory: string; file: string }> {
    return (this.#empty ??= (async () => {
      const directory = await this.#files.create(this.deps.dataDirectory);
      await this.#files.write("global-config", Buffer.alloc(0));
      return { directory, file: join(directory, "global-config") };
    })());
  }
  async settlePreparation(): Promise<void> {
    await this.#windows?.settlePreparation();
    this.deps.manager.assertSettled();
  }
  async freeze(
    context: GitRepositoryContext,
    assert: () => void,
    check: () => Promise<void>,
    comparison?: GitPrivateComparisonOwner,
  ): Promise<GitRawRepositoryOwner> {
    if (this.#frozen) throw new Error("原差异冻结执行能力不得重签");
    await this.settlePreparation();
    this.assertExecutable();
    const empty = await this.#emptyConfig(),
      view = context.privateView;
    await this.#files.check();
    const windowsArtifact = this.#windows?.borrowArtifact();
    const values = {
      ...fixedGitEnvironment(),
      GIT_DIR: view.gitDir,
      GIT_COMMON_DIR: view.commonDir,
      GIT_WORK_TREE: view.worktree,
      GIT_INDEX_FILE: join(view.gitDir, "index"),
      GIT_OBJECT_DIRECTORY: join(view.commonDir, "objects"),
      GIT_CONFIG_GLOBAL: empty.file,
      GIT_CEILING_DIRECTORIES: view.worktree,
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    const exact: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) if (value !== undefined) exact[key] = value;
    const environment = Object.freeze(exact);
    // All metadata, complete object stores and rewritten alternates live in this actual private view.
    const readRoots = Object.freeze([dirname(view.worktree), empty.directory]);
    const prepared = Object.freeze({
      cwd: view.worktree,
      worktreeRoot: view.worktree,
      environment,
      readRoots,
      aliases: Object.freeze([]),
    });
    const repository: GitRawRepositoryOwner = Object.freeze({
      executable: this.executable,
      cwd: view.worktree,
      gitDir: view.gitDir,
      commonDir: view.commonDir,
      worktree: view.worktree,
      environment,
      readRoots,
      ...(windowsArtifact === undefined ? {} : { windowsArtifact }),
      ...(this.#windows === undefined ? {} : { windowsReadExecution: this.#windows }),
      windowsManifest: Object.freeze({
        version: 1 as const,
        repositories: Object.freeze([prepared]),
        readRoots,
        aliases: Object.freeze([]),
      }),
      assert: () => {
        assert();
        this.assertExecutable();
      },
      check: async () => {
        await check();
        await this.#files.check();
        this.assertExecutable();
      },
    });
    await repository.check();
    this.#windows?.bindFrozen(repository, comparison);
    return (this.#frozen = repository);
  }
  run(request: HuntGitReadRequest): Promise<Awaited<ReturnType<HuntGitReadExecution["run"]>>> {
    const operation = Promise.resolve().then(() =>
      this.#windows && !this.#frozen ? this.#windows.run(request) : this.#runScoped(request),
    );
    this.#pending.add(operation);
    void operation.finally(() => this.#pending.delete(operation)).catch(() => undefined);
    return operation;
  }
  async #runScoped(request: HuntGitReadRequest) {
    this.assertExecutable();
    request.guard();
    if (
      request.executable !== this.executable ||
      !isAbsolute(request.root) ||
      request.root !== resolve(request.root)
    )
      throw new Error("原差异受限调用程序或cwd不符");
    const empty = await this.#emptyConfig();
    const frozen = this.#frozen;
    const environment: NodeJS.ProcessEnv = {
      ...frozen?.environment,
      ...request.env,
      GIT_CONFIG_GLOBAL: empty.file,
    };
    const roots = new Set(
      frozen?.readRoots ?? [request.root, empty.directory, ...this.deps.preparationRoots],
    );
    if (frozen) {
      frozen.assert();
      if (!contains(frozen.worktree, request.root, true))
        throw new Error("原冻结清单cwd越出同私有工作树");
      for (const key of [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
      ])
        if (environment[key] !== frozen.environment[key])
          throw new Error("原冻结清单元数据环境偏离同来源");
    } else
      for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY"])
        if (environment[key] !== undefined) roots.add(environment[key]);
    if (request.configInput) await request.configInput.checkCwd();
    if (isWindowsGitReadPlatform() && request.configInput?.bytes.length)
      throw new Error("原冻结Windows清单不接受新的stdin准备输入");
    if (this.#windows && frozen)
      return this.#windows.runFrozen(frozen, request, {
        manager: this.deps.manager,
        budget: this.deps.budget,
      });
    const manifest = frozen?.windowsManifest;
    const reader = new GitSandboxRead({
      manager: this.deps.manager,
      roots: [...roots],
      executable: this.executable,
      environment,
      cwd: request.root,
      guard: () => {
        this.assertExecutable();
        request.guard();
      },
      budget: this.deps.budget,
      signal: request.signal,
      ...(frozen?.windowsArtifact === undefined ? {} : { windowsArtifact: frozen.windowsArtifact }),
      ...(manifest
        ? {
            windowsManifest: {
              ...manifest,
              repositories: manifest.repositories.map((item) => ({ ...item, cwd: request.root })),
            },
          }
        : {}),
      consumeOutput: async (channel, raw) => {
        request.guard();
        if (channel === "stdout" && request.accept) await request.accept(raw);
        else {
          if (raw.length > request.getRemaining()) throw new RangeError("原差异读取输出预算耗尽");
          request.consumeBytes(raw.length);
        }
      },
    });
    let confirm!: () => void;
    const closed = new Promise<void>((done) => {
      confirm = done;
    });
    const stop = () => this.deps.manager.dispose();
    const owner: ProcessOwner = { closed, settled: false, stop };
    const invocation: HuntGitInvocationOwner = {
      completion: closed,
      completed: false,
      aborted: false,
      stop,
    };
    this.#readers.set(reader, { owner, invocation, confirm });
    request.register(owner);
    request.registerInvocation?.(invocation);
    let failure: unknown;
    try {
      const argv = [this.executable, ...request.prefix, ...request.args].map((arg) =>
        arg === "core.attributesFile=/dev/null" || arg === "core.attributesFile=NUL"
          ? "core.attributesFile=" + empty.file
          : arg === "core.hooksPath=/dev/null" || arg === "core.hooksPath=NUL"
            ? "core.hooksPath=" + empty.file
            : arg,
      );
      const output = await reader.read(
        argv,
        isWindowsGitReadPlatform() ? undefined : request.configInput?.bytes,
      );
      await reader.finish();
      owner.settled = true;
      invocation.completed = true;
      confirm();
      this.#readers.delete(reader);
      if (request.configInput) await request.configInput.checkCwd();
      this.assertExecutable();
      request.guard();
      const stdoutBytes = request.accept ? Buffer.alloc(0) : output.stdout,
        stderrBytes = output.stderr;
      return {
        code: output.exitCode,
        stdoutBytes,
        stderrBytes,
        stdout: stdoutBytes.toString(request.rawConfigOutput ? "latin1" : "utf8"),
        stderr: stderrBytes.toString(request.rawConfigOutput ? "latin1" : "utf8"),
      };
    } catch (cause) {
      failure = cause;
      owner.cause = cause;
      invocation.cause = cause;
      throw cause;
    } finally {
      if (!owner.settled)
        try {
          await reader.finish();
          owner.settled = true;
          invocation.aborted = true;
          confirm();
          this.#readers.delete(reader);
        } catch (close) {
          throw new AggregateError(
            [...(failure === undefined ? [] : [failure]), close],
            "原差异受限执行及关闭未确认",
            { cause: failure },
          );
        }
    }
  }
  finish(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#finish) return this.#finish;
    this.#closing = true;
    const operation = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.#pending]);
      for (const [reader, original] of this.#readers) {
        await reader.finish();
        original.owner.settled = true;
        original.invocation.aborted = true;
        original.confirm();
        this.#readers.delete(reader);
      }
      await this.#windows?.finish();
      await this.#files.close();
      this.#closed = true;
    });
    this.#finish = operation;
    void operation
      .finally(() => {
        if (this.#finish === operation) this.#finish = undefined;
      })
      .catch(() => undefined);
    return operation;
  }
}
