import { LinuxReadScope } from "../sandbox/linux-read-scope.js";
import { MacosReadScope, isMacosReadScopePlatform } from "../sandbox/macos-read-scope.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { SandboxProcessOwner } from "../sandbox/sandbox-process-owner.js";
import { GitReadError } from "./git-read.js";
import { gitReadFailureCode } from "./git-read-error.js";
import type {
  GitByteReadOutput,
  GitRawRepositoryOwner,
  GitPrivateComparisonOwner,
  GitPrivateComparison,
} from "./git-read.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import type { GitReadWindowsManifest } from "./git-read-submodules.js";
import type { WindowsGitArtifact } from "../sandbox/windows-git-artifact.js";
import type { WindowsGitReadExecution } from "./windows-git-read-execution.js";
import type { HuntGitInvocationOwner } from "./hunt-git-process.js";
import {
  WindowsGitReadScope,
  isWindowsGitReadPlatform,
} from "../sandbox/windows-git-read-scope.js";

/** Borrow the Worker's original manager; retain mount FDs until its native work has closed. */
export class GitSandboxRead {
  readonly #scope: LinuxReadScope | MacosReadScope | WindowsGitReadScope | undefined;
  readonly #owners = new Set<SandboxProcessOwner>();
  readonly #invocations = new Set<HuntGitInvocationOwner>();
  readonly #borrowed = new Set<Promise<unknown>>();
  #closed = false;
  #prepared = false;
  #running = false;
  #failed = false;
  constructor(
    private readonly deps: {
      manager: SandboxManager;
      roots: readonly string[];
      executable: string;
      environment: NodeJS.ProcessEnv;
      cwd: string;
      guard: () => void;
      budget: WorkspaceDiffGitBudget;
      signal?: AbortSignal | undefined;
      windowsManifest?: GitReadWindowsManifest;
      /** Borrowed from the issuing Source; only that owner closes the original FDs. */
      windowsArtifact?: WindowsGitArtifact;
      windowsReadExecution?: WindowsGitReadExecution;
      windowsRepository?: GitRawRepositoryOwner;
      windowsComparison?: { owner: GitPrivateComparisonOwner; pair: GitPrivateComparison };
      /** Original host consumer owns its existing byte accounting and accepted IO. */
      consumeOutput?: (channel: "stdout" | "stderr", raw: Buffer) => Promise<void>;
    },
  ) {
    if (deps.windowsReadExecution !== undefined) {
      if (
        !isWindowsGitReadPlatform() ||
        !deps.windowsRepository ||
        deps.windowsRepository.windowsReadExecution !== deps.windowsReadExecution
      )
        throw new Error("原冻结借方缺同Windows查询端口");
      this.#scope = undefined;
    } else if (isWindowsGitReadPlatform()) {
      if (!deps.windowsManifest) throw new Error("Windows Git缺原仓库冻结图，未裸执行");
      this.#scope = new WindowsGitReadScope({
        ...deps,
        manifest: deps.windowsManifest,
        ...(deps.windowsArtifact === undefined ? {} : { artifact: deps.windowsArtifact }),
      });
    } else {
      const Scope = isMacosReadScopePlatform() ? MacosReadScope : LinuxReadScope;
      this.#scope = new Scope({ ...deps, deadline: deps.budget.deadline });
    }
  }
  get hasActiveWork(): boolean {
    return (
      this.#running ||
      this.#owners.size !== 0 ||
      this.#invocations.size !== 0 ||
      this.#borrowed.size !== 0 ||
      (this.#scope?.hasActiveWork ?? false)
    );
  }
  async read(argv: readonly string[], input?: Buffer): Promise<GitByteReadOutput> {
    if (this.deps.windowsReadExecution !== undefined) {
      const operation = this.#readFrozen(argv, input);
      this.#borrowed.add(operation);
      void operation.finally(() => this.#borrowed.delete(operation)).catch(() => undefined);
      return operation;
    }
    const scope = this.#scope;
    if (scope === undefined) throw new Error("Git读取缺原范围");
    if (this.#running || this.#failed) throw new Error("原Git沙箱读取尚未收束或已经失败");
    if (
      input !== undefined &&
      (!Buffer.isBuffer(input) ||
        input.length > 32 * 1024 * 1024 ||
        scope instanceof WindowsGitReadScope)
    )
      throw new Error("原Git有限输入只属于Unix读取域");
    const gitReadInput = input === undefined ? undefined : Buffer.from(input);
    this.#running = true;
    let owner: SandboxProcessOwner | undefined;
    let timedOut = false;
    let unavailable = false;
    try {
      this.deps.guard();
      this.deps.manager.assertSettled();
      if (!this.#prepared) {
        scope.prepare();
        this.#prepared = true;
      }
      const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      owner = new SandboxProcessOwner({
        assertCurrent: this.deps.guard,
        progress() {},
        rawSink: async (channel, raw) => {
          if (this.deps.consumeOutput) await this.deps.consumeOutput(channel, raw);
          else this.deps.budget.consume(raw.length);
          chunks[channel].push(Buffer.from(raw));
        },
      });
      this.#owners.add(owner);
      const result = await this.deps.manager.execute(argv, {
        mode: "read-only",
        cwd: this.deps.cwd,
        readScope: scope,
        timeoutMs: Math.max(1, this.deps.budget.deadline - Date.now()),
        maxOutputBytes: this.deps.budget.remainingBytes,
        beforeSpawn: this.deps.guard,
        ...(this.deps.signal ? { signal: this.deps.signal } : {}),
        ownedProcess: owner,
        ...(gitReadInput === undefined ? {} : { gitReadInput }),
      });
      timedOut = result.timedOut;
      unavailable = result.unavailableReason !== undefined;
      if (result.outcome === "unknown")
        throw new Error("原Git沙箱进程树关闭未确认", { cause: owner.failure });
      owner.assertSettled();
      this.deps.manager.assertSettled();
      this.#owners.delete(owner);
      this.deps.guard();
      if (
        owner.hasFailure ||
        result.timedOut ||
        result.assemblyFailure ||
        result.unavailableReason ||
        result.exitCode === null ||
        (result.outcome !== "succeeded" && result.exitCode === 0)
      )
        throw new Error(result.output, { cause: owner.failure });
      const stdout = Buffer.concat(chunks.stdout),
        stderr = Buffer.concat(chunks.stderr);
      if (scope instanceof WindowsGitReadScope) scope.accountOutput(stdout.length + stderr.length);
      // Git can warn about an inaccessible alternate and still exit zero. Never hide that source gap.
      if (result.exitCode === 0 && /(?:^|\n)(?:error|fatal):/u.test(stderr.toString("utf8")))
        throw new Error("Git对象来源读取失败", { cause: stderr.toString("utf8") });
      return { stdout, stderr, exitCode: result.exitCode };
    } catch (cause) {
      this.#failed = true;
      const code = gitReadFailureCode(owner?.hasFailure ? owner.failure : cause, {
        aborted: this.deps.signal?.aborted === true,
        reason: this.deps.signal?.reason,
        timedOut,
        unavailable,
      });
      try {
        await this.#settle();
      } catch (closeCause) {
        throw new GitReadError(code, {
          kind: "unconfirmed",
          cause: new AggregateError([cause, closeCause], "Git读取及原沙箱关闭未确认"),
          confirmClose: () => this.finish(),
        });
      }
      throw new GitReadError(code, {
        kind: "unavailable",
        cause,
      });
    } finally {
      this.#running = false;
    }
  }
  async #readFrozen(argv: readonly string[], input?: Buffer): Promise<GitByteReadOutput> {
    const port = this.deps.windowsReadExecution,
      repository = this.deps.windowsRepository;
    if (
      !port ||
      !repository ||
      input !== undefined ||
      this.#running ||
      this.#failed ||
      this.#closed ||
      argv[0] !== this.deps.executable
    )
      throw new Error("原冻结借方已结束、失败、占用或输入不符");
    this.#running = true;
    try {
      const operation = port.runFrozen(
        repository,
        {
          executable: this.deps.executable,
          root: this.deps.cwd,
          prefix: [],
          args: argv.slice(1),
          env: this.deps.environment,
          signal: this.deps.signal ?? new AbortController().signal,
          guard: this.deps.guard,
          progress() {},
          register() {
            throw new Error("共享Job不能伪登记为逐调用物理进程");
          },
          registerInvocation: (owner) => {
            this.#invocations.add(owner);
          },
          getRemaining: () => this.deps.budget.remainingBytes,
          consumeBytes: (bytes) => this.deps.budget.consume(bytes),
          getDeadline: () => this.deps.budget.deadline,
          recordProgressFailure(cause) {
            throw cause;
          },
          rawConfigOutput: true,
        },
        {
          manager: this.deps.manager,
          budget: this.deps.budget,
          ...(this.deps.windowsComparison ? { comparison: this.deps.windowsComparison } : {}),
          consumeOutput: async (channel, raw) => {
            if (this.deps.consumeOutput) await this.deps.consumeOutput(channel, raw);
            else this.deps.budget.consume(raw.length);
          },
        },
      );
      const result = await operation;
      for (const owner of this.#invocations) {
        if (!owner.completed)
          throw new Error("原冻结invoke未完成，不能采用结果", { cause: owner.cause });
        await owner.completion;
        this.#invocations.delete(owner);
      }
      this.deps.guard();
      if (
        result.code === null ||
        (result.code === 0 && /(?:^|\n)(?:error|fatal):/u.test(result.stderr))
      )
        throw new Error("Git对象来源读取失败", { cause: result.stderr });
      return { stdout: result.stdoutBytes, stderr: result.stderrBytes, exitCode: result.code };
    } catch (cause) {
      this.#failed = true;
      const code = gitReadFailureCode(cause, {
        aborted: this.deps.signal?.aborted === true,
        reason: this.deps.signal?.reason,
      });
      try {
        await port.finish();
      } catch (closeCause) {
        throw new GitReadError(code, {
          kind: "unconfirmed",
          cause: new AggregateError([cause, closeCause], "冻结读取及同原端口关闭未确认", { cause }),
          confirmClose: () => this.finish(),
        });
      }
      throw new GitReadError(code, {
        kind: "unavailable",
        cause,
      });
    } finally {
      this.#running = false;
    }
  }
  async #settle(): Promise<void> {
    await this.deps.manager.drain();
    this.deps.manager.assertSettled();
    for (const owner of this.#owners) {
      await owner.drain();
      owner.assertSettled();
      this.#owners.delete(owner);
    }
  }
  async finish(): Promise<void> {
    if (this.deps.windowsReadExecution !== undefined) {
      this.#closed = true;
      await Promise.allSettled([...this.#borrowed]);
      // Failure closes through the original issuing owner; a successful borrower never sends Finish.
      if (this.#failed) await this.deps.windowsReadExecution.finish();
      for (const owner of this.#invocations) {
        if (!owner.completed && !owner.aborted)
          throw new Error("原冻结invoke或物理中断尚未确认", { cause: owner.cause });
        await owner.completion;
        this.#invocations.delete(owner);
      }
      return;
    }
    if (this.#running) throw new Error("Git原沙箱读取仍在执行");
    await this.#settle();
    this.#scope?.close();
  }
}
