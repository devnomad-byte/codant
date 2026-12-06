import { isAbsolute, join, resolve } from "node:path";

import type { SandboxManager } from "../sandbox/manager.js";
import type { SandboxedExecResult } from "../sandbox/execute.js";
import { SandboxProcessOwner } from "../sandbox/sandbox-process-owner.js";
import { isClosedWindowsPrivacyRejection } from "../runtime-privacy-win32.js";
import { LinuxNativeCloseError } from "../sandbox/linux-network-artifact.js";
import { openInstalledWindowsGit } from "../sandbox/windows-git-artifact.js";
import { WindowsGitArtifactUnavailable } from "../sandbox/windows-git-availability.js";
import type { WindowsGitArtifact } from "../sandbox/windows-git-artifact.js";
import { WindowsGitReadScope } from "../sandbox/windows-git-read-scope.js";
import { WindowsGitSession } from "../sandbox/windows-git-session.js";
import { GitReadFiles } from "./git-read-files.js";
import { GitReadError } from "./git-read-error.js";
import type {
  HuntGitInvocationOwner,
  HuntGitProcessOutput,
  HuntGitReadExecution,
  HuntGitReadRequest,
} from "./hunt-git-process.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import type {
  GitRawRepositoryOwner,
  GitPrivateComparisonOwner,
  GitPrivateComparison,
} from "./git-read.js";
import type { GitReadWindowsManifest } from "./git-read-submodules.js";
import { contains } from "./read-boundary.js";

export type WindowsGitFrozenContext = {
  manager: SandboxManager;
  budget: WorkspaceDiffGitBudget;
  comparison?: { owner: GitPrivateComparisonOwner; pair: GitPrivateComparison };
  /** This original consumer, when present, owns both channels' existing byte accounting. */
  consumeOutput?: (channel: "stdout" | "stderr", raw: Buffer) => Promise<void>;
};
type FrozenInvocation = {
  owner: GitRawRepositoryOwner;
  context: WindowsGitFrozenContext;
  environment: Record<string, string>;
  manifest: GitReadWindowsManifest;
};

type Invocation = {
  request: HuntGitReadRequest;
  scope: WindowsGitReadScope;
  session: WindowsGitSession;
  owner: HuntGitInvocationOwner;
  confirm: () => void;
  abort: () => void;
  chunks: { stdout: Buffer[]; stderr: Buffer[] };
  rawBytes: number;
  allowance: number;
  diagnostics: number;
  frozen?: FrozenInvocation;
};
type OriginalRead = {
  manager: SandboxManager;
  observer: SandboxProcessOwner;
  session: WindowsGitSession;
  scope: WindowsGitReadScope;
  execution: Promise<SandboxedExecResult>;
};

/** One original preparation Job; each captured query owns a separate WASI invocation. */
export class WindowsGitReadExecution implements HuntGitReadExecution {
  readonly executable: string;
  readonly windowsOwner = "linked" as const;
  readonly #artifact: WindowsGitArtifact;
  readonly #files: GitReadFiles;
  readonly #stop = new AbortController();
  readonly #operations = new Set<Promise<HuntGitProcessOutput>>();
  readonly #invocations = new Set<Invocation>();
  #empty: Promise<Readonly<{ directory: string; file: string }>> | undefined;
  #original: OriginalRead | undefined;
  #active: Invocation | undefined;
  #running = false;
  #failed = false;
  #closing = false;
  #closed = false;
  #finish: Promise<void> | undefined;
  #retiring: Promise<void> | undefined;
  #retirementCause: unknown;
  #manager: SandboxManager | undefined;
  #frozen:
    { owner: GitRawRepositoryOwner; comparison: GitPrivateComparisonOwner | undefined } | undefined;

  constructor(
    private readonly deps: {
      manager: () => SandboxManager;
      workspaceRoot: string;
      dataDirectory?: string | undefined;
      /** Same-query Snapshot-owned roots, used only while preparing the private view. */
      preparationRoots?: readonly string[] | undefined;
      guard: () => void;
      budget: WorkspaceDiffGitBudget;
      signal?: AbortSignal | undefined;
    },
  ) {
    deps.guard();
    deps.budget.assertCurrent();
    try {
      this.#artifact = openInstalledWindowsGit(deps.workspaceRoot);
    } catch (error) {
      if (error instanceof WindowsGitArtifactUnavailable) {
        deps.guard();
        deps.budget.assertCurrent();
        deps.signal?.throwIfAborted();
        throw new GitReadError("sandbox", { kind: "unavailable", cause: error });
      }
      if (isClosedWindowsPrivacyRejection(error))
        throw new GitReadError("sandbox", { kind: "unavailable", cause: error });
      if (error instanceof LinuxNativeCloseError)
        throw new GitReadError("close", {
          kind: "unconfirmed",
          cause: error,
          confirmClose: async () => error.confirmClose(),
        });
      throw error;
    }
    this.executable = this.#artifact.binary;
    this.#files = new GitReadFiles(() => this.assertCurrent());
  }
  get hasActiveWork(): boolean {
    return (
      !this.#closed ||
      this.#operations.size !== 0 ||
      this.#original !== undefined ||
      this.#invocations.size !== 0 ||
      this.#files.hasActiveWork
    );
  }
  assertCurrent(): void {
    this.deps.guard();
    this.deps.budget.assertCurrent();
    this.deps.signal?.throwIfAborted();
    this.#stop.signal.throwIfAborted();
    if (this.#closing || this.#closed || this.#failed)
      throw new Error("Windows Git原准备端口已撤准入或失败");
    if (this.executable !== this.#artifact.binary)
      throw new Error("Windows Git原固定helper身份已变化");
  }
  assertExecutable(): void {
    this.assertCurrent();
    this.#artifact.assertCurrent();
    this.assertCurrent();
  }
  /** The borrower must finish before this port closes its original artifact. */
  borrowArtifact(): WindowsGitArtifact {
    this.assertExecutable();
    return this.#artifact;
  }
  run(request: HuntGitReadRequest): Promise<HuntGitProcessOutput> {
    if (this.#frozen !== undefined) throw new Error("冻结后不得恢复原bootstrap准备入口");
    return this.#start(request);
  }
  bindFrozen(owner: GitRawRepositoryOwner, comparison?: GitPrivateComparisonOwner): void {
    this.assertExecutable();
    if (this.#frozen || this.#original || this.#retiring || this.#running || this.#operations.size)
      throw new Error("原冻结能力必须在同准备Job退休后唯一绑定");
    if (owner.executable !== this.executable || owner.windowsArtifact !== this.#artifact)
      throw new Error("原冻结owner不是同helper与artifact");
    const manager = this.deps.manager();
    if (this.#manager !== undefined && manager !== this.#manager)
      throw new Error("原冻结owner不得更换Manager");
    manager.assertSettled();
    this.#manager = manager;
    this.#frozen = { owner, comparison };
  }
  runFrozen(
    owner: GitRawRepositoryOwner,
    request: HuntGitReadRequest,
    context: WindowsGitFrozenContext,
  ): Promise<HuntGitProcessOutput> {
    this.assertExecutable();
    if (
      this.#frozen?.owner !== owner ||
      context.manager !== this.#manager ||
      context.budget !== this.deps.budget ||
      request.executable !== owner.executable ||
      !isAbsolute(request.root) ||
      resolve(request.root) !== request.root
    )
      throw new Error("冻结读取缺同原owner、Manager、预算或程序身份");
    owner.assert();
    const comparison = context.comparison;
    const environment = { ...owner.environment };
    let roots = owner.readRoots;
    if (comparison !== undefined) {
      if (
        comparison.owner !== this.#frozen.comparison ||
        request.root !== comparison.owner.cwd ||
        join(comparison.owner.ceiling, "payloads") !== comparison.owner.cwd ||
        !isAbsolute(comparison.owner.ceiling) ||
        resolve(comparison.owner.ceiling) !== comparison.owner.ceiling ||
        [comparison.pair.left, comparison.pair.right].some(
          (name) =>
            !/^(?:0|[1-9][0-9]{0,4})\.blob$/u.test(name) || Number(name.slice(0, -5)) >= 40_000,
        )
      )
        throw new Error("冻结比较缺同原payload owner与pair");
      comparison.owner.assert(comparison.pair);
      roots = [...roots, comparison.owner.cwd];
      environment.GIT_CEILING_DIRECTORIES = comparison.owner.ceiling;
    } else if (!contains(owner.worktree, request.root, true))
      throw new Error("冻结读取cwd越出原私有工作树");
    for (const key of [
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
    ])
      if (request.env[key] !== undefined && request.env[key] !== environment[key])
        throw new Error("冻结读取元数据环境偏离同来源");
    if (request.configInput?.bytes.length) throw new Error("冻结读取不得引入bootstrap stdin");
    const manifest: GitReadWindowsManifest = {
      ...owner.windowsManifest,
      readRoots: roots,
      repositories: owner.windowsManifest.repositories.map((item) => ({
        ...item,
        cwd: request.root,
        environment: { ...item.environment, ...environment },
        readRoots: roots,
      })),
    };
    const originalGuard = request.guard;
    const guarded = {
      ...request,
      guard: () => {
        originalGuard();
        owner.assert();
        comparison?.owner.assert(comparison.pair);
      },
    };
    return this.#start(guarded, { owner, context, environment, manifest });
  }
  #start(request: HuntGitReadRequest, frozen?: FrozenInvocation): Promise<HuntGitProcessOutput> {
    if (this.#retiring !== undefined)
      throw new Error("Windows Git原准备会话正在退休或退休失败", { cause: this.#retirementCause });
    this.assertExecutable();
    if (
      this.#running ||
      request.executable !== this.executable ||
      request.registerInvocation === undefined
    )
      throw new Error("Windows Git准备占用、身份不符或缺原调用登记");
    this.#running = true;
    const operation = this.#run(request, frozen);
    this.#operations.add(operation);
    void operation
      .finally(() => {
        this.#running = false;
        this.#operations.delete(operation);
      })
      .catch(() => undefined);
    return operation;
  }
  /** Retire only the original native session; source files and artifact stay with this port. */
  settlePreparation(): Promise<void> {
    if (this.#retiring !== undefined) return this.#retiring;
    if (
      this.#running ||
      this.#operations.size !== 0 ||
      [...this.#invocations].some((invocation) => !invocation.owner.completed)
    )
      return Promise.reject(new Error("Windows Git原调用尚未完成，不能退休准备会话"));
    // Cache before Finish or any other asynchronous side effect. Closing never needs admission.
    const operation = Promise.resolve().then(async () => {
      this.#original?.session.finish();
      await this.#settle();
    });
    this.#retiring = operation;
    void operation.then(
      () => {
        if (this.#retiring === operation) this.#retiring = undefined;
      },
      (cause: unknown) => {
        this.#retirementCause = cause;
        this.#failed = true;
      },
    );
    return operation;
  }
  #emptyConfig(): Promise<Readonly<{ directory: string; file: string }>> {
    return (this.#empty ??= Promise.resolve().then(async () => {
      const directory = await this.#files.create(this.deps.dataDirectory);
      await this.#files.write("codant-global-config", Buffer.alloc(0));
      return Object.freeze({ directory, file: join(directory, "codant-global-config") });
    }));
  }
  #guard(request: HuntGitReadRequest): void {
    this.assertCurrent();
    request.guard();
    request.signal.throwIfAborted();
    if (Date.now() >= request.getDeadline()) throw new Error("Windows Git原调用局部截止时间已耗尽");
    this.assertExecutable();
  }
  #observer(): SandboxProcessOwner {
    return new SandboxProcessOwner({
      assertCurrent: () => {
        if (this.#active) this.#guard(this.#active.request);
        else this.assertExecutable();
      },
      progress: () => {
        const request = this.#active?.request;
        if (!request) return;
        try {
          request.progress();
        } catch (cause) {
          request.recordProgressFailure(cause);
          throw cause;
        }
      },
      rawSink: async (channel, raw) => {
        const active = this.#active;
        if (!active) throw new Error("Windows Git输出缺同原active调用");
        this.#guard(active.request);
        const accept = channel === "stdout" ? active.request.accept : undefined;
        const consumeOutput = active.frozen?.context.consumeOutput;
        if (
          !Buffer.isBuffer(raw) ||
          raw.length > 64 * 1024 ||
          (accept === undefined && raw.length > active.request.getRemaining()) ||
          active.rawBytes + raw.length > active.allowance
        )
          throw new Error("Windows Git准备原完整输出超过共享预算，未截断");
        if (active.request.configInput !== undefined && channel === "stderr") {
          if (raw.length > active.diagnostics) throw new Error("Windows Git配置诊断超过64KiB");
          active.diagnostics -= raw.length;
        }
        active.rawBytes += raw.length;
        if (consumeOutput !== undefined) {
          await consumeOutput(channel, raw);
          active.chunks[channel].push(Buffer.from(raw));
          this.#guard(active.request);
        } else if (accept !== undefined) {
          // Like the original host stream, stdout is charged by its original consumer.
          await accept(raw);
          this.#guard(active.request);
        } else {
          active.request.consumeBytes(raw.length);
          active.chunks[channel].push(Buffer.from(raw));
        }
      },
    });
  }
  async #run(
    request: HuntGitReadRequest,
    frozen?: FrozenInvocation,
  ): Promise<HuntGitProcessOutput> {
    let invocation: Invocation | undefined;
    try {
      this.#guard(request);
      const input = request.configInput;
      if (input !== undefined) {
        if (!Buffer.isBuffer(input.bytes) || input.bytes.length > 32 * 1024 * 1024)
          throw new Error("Windows Git捕获配置stdin超过原32MiB预算");
        await input.checkCwd();
      }
      const empty = frozen === undefined ? await this.#emptyConfig() : undefined;
      await this.#files.check();
      this.#guard(request);
      const deadline = Math.min(request.getDeadline(), this.deps.budget.deadline);
      const allowance =
        request.accept === undefined
          ? Math.min(request.getRemaining(), this.deps.budget.remainingBytes)
          : this.deps.budget.remainingBytes;
      if (
        !Number.isSafeInteger(deadline) ||
        deadline <= Date.now() ||
        !Number.isSafeInteger(allowance) ||
        allowance <= 0 ||
        allowance > 4 * 1024 * 1024
      )
        throw new Error("Windows Git准备原时间或输出预算无效");
      const environment: Record<string, string> = { ...frozen?.environment };
      if (frozen === undefined)
        for (const [key, value] of Object.entries(request.env))
          if (value !== undefined) environment[key] = value;
      if (empty !== undefined) environment.GIT_CONFIG_GLOBAL = empty.file;
      environment.GIT_CONFIG_NOSYSTEM = "1";
      environment.GIT_ATTR_NOSYSTEM = "1";
      environment.GIT_TERMINAL_PROMPT = "0";
      environment.GIT_OPTIONAL_LOCKS = "0";
      environment.GIT_NO_LAZY_FETCH = "1";
      const roots = new Set(
        frozen === undefined
          ? [
              request.root,
              ...(empty ? [empty.directory] : []),
              ...(this.deps.preparationRoots ?? []),
            ]
          : frozen.manifest.readRoots,
      );
      for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY"])
        if (environment[key] !== undefined) roots.add(environment[key]);
      for (const root of roots)
        if (!isAbsolute(root) || root.includes("\0") || resolve(root) !== root)
          throw new Error("Windows Git准备读取目录不是原规范绝对路径");
      const command = [this.executable, ...request.prefix, ...request.args].map((argument) => {
        if (argument === "core.attributesFile=NUL" || argument === "core.attributesFile=/dev/null")
          return `core.attributesFile=${environment.GIT_CONFIG_GLOBAL}`;
        if (argument === "core.hooksPath=NUL" || argument === "core.hooksPath=/dev/null")
          return `core.hooksPath=${environment.GIT_CONFIG_GLOBAL}`;
        return argument;
      });
      const manager =
        this.#original?.manager ??
        (frozen === undefined ? this.deps.manager() : (this.#manager ?? this.deps.manager()));
      this.#manager = manager;
      const observer = this.#original?.observer ?? this.#observer();
      if (this.#original === undefined) manager.assertSettled();
      const session =
        this.#original?.session ??
        new WindowsGitSession({
          deadline: this.deps.budget.deadline,
          outputLimit: this.deps.budget.remainingBytes,
          drainOutput: () => observer.drainNativeOutput(),
        });
      const scope = new WindowsGitReadScope({
        executable: this.executable,
        environment,
        cwd: request.root,
        // The first scope stays with the OS launch; per-invocation guards stay in the controller.
        guard: () => this.assertExecutable(),
        budget: this.deps.budget,
        ...(frozen !== undefined
          ? {
              artifact: this.#artifact,
              manifest: frozen.manifest,
              invocationSession: session,
              invocationLimits: { deadline, outputLimit: allowance },
            }
          : {
              bootstrap: {
                artifact: this.#artifact,
                session,
                repositories: [
                  {
                    cwd: request.root,
                    environment,
                    readRoots: [...roots],
                    aliases: [],
                    frozen: false,
                  },
                ],
                ...(input !== undefined ? { input: Buffer.from(input.bytes) } : {}),
                deadline,
                outputLimit: allowance,
              },
            }),
      });
      scope.prepare();
      let confirm!: () => void;
      const owner: HuntGitInvocationOwner = {
        completion: new Promise<void>((done) => {
          confirm = done;
        }),
        completed: false,
        aborted: false,
        stop: () => {
          owner.cause ??= new Error("Windows Git原调用收束请求");
          session.stop();
        },
      };
      const abort = (): void => {
        owner.cause ??= request.signal.reason;
        session.stop();
      };
      invocation = {
        request,
        scope,
        session,
        owner,
        confirm,
        abort,
        chunks: { stdout: [], stderr: [] },
        rawBytes: 0,
        allowance,
        diagnostics: 64 * 1024,
        ...(frozen === undefined ? {} : { frozen }),
      };
      this.#active = invocation;
      this.#invocations.add(invocation);
      if (!request.registerInvocation) throw new Error("Windows Git缺原调用登记");
      request.registerInvocation(owner);
      request.signal.addEventListener("abort", abort, { once: true });
      const result = session.invoke(
        scope,
        command,
        request.root,
        () => this.#guard(request),
        deadline,
      );
      if (this.#original === undefined) {
        const signal = AbortSignal.any([
          this.#stop.signal,
          ...(this.deps.signal === undefined ? [] : [this.deps.signal]),
        ]);
        const execution = manager.execute(command, {
          mode: "read-only",
          cwd: request.root,
          readScope: scope,
          timeoutMs: Math.max(1, this.deps.budget.deadline - Date.now()),
          maxOutputBytes: this.deps.budget.remainingBytes,
          beforeSpawn: () => this.#guard(request),
          signal,
          ownedProcess: observer,
        });
        this.#original = { manager, observer, session, scope, execution };
        void execution.then(
          (receipt) => session.executionEnded(new Error(receipt.output)),
          (cause: unknown) => session.executionEnded(cause),
        );
      }
      const code = await result;
      // This is invocation completion, never original Manager/Runtime/Job retirement.
      scope.accountOutput(invocation.rawBytes, request.consumeBytes);
      owner.completed = true;
      confirm();
      request.signal.removeEventListener("abort", abort);
      this.#invocations.delete(invocation);
      this.#active = undefined;
      if (scope !== this.#original.scope) scope.close();
      this.#guard(request);
      if (input !== undefined) await input.checkCwd();
      await this.#files.check();
      this.#guard(request);
      const stdoutBytes = Buffer.concat(invocation.chunks.stdout);
      const stderrBytes = Buffer.concat(invocation.chunks.stderr);
      const decoder = new TextDecoder("utf-8", { fatal: true });
      return {
        code,
        stdoutBytes,
        stderrBytes,
        stdout: request.rawConfigOutput
          ? stdoutBytes.toString("latin1")
          : decoder.decode(stdoutBytes),
        stderr: request.rawConfigOutput
          ? stderrBytes.toString("latin1")
          : decoder.decode(stderrBytes),
      };
    } catch (cause) {
      this.#failed = true;
      if (invocation) invocation.owner.cause ??= cause;
      invocation?.session.stop();
      this.#original?.session.stop();
      try {
        await this.#settle();
      } catch (closeCause) {
        throw new AggregateError([cause, closeCause], "Windows Git准备及原资源关闭未确认");
      }
      throw cause;
    }
  }
  async #settle(): Promise<void> {
    const original = this.#original;
    if (original) {
      await original.execution;
      await original.manager.drain();
      await original.observer.drain();
      original.manager.assertSettled();
      original.observer.assertSettled();
    }
    // Only actual full OS closure (or no accepted launch) proves an interrupted invocation is gone.
    for (const invocation of this.#invocations) {
      invocation.owner.aborted = true;
      invocation.confirm();
      invocation.request.signal.removeEventListener("abort", invocation.abort);
      invocation.scope.close();
      this.#invocations.delete(invocation);
    }
    this.#active = undefined;
    if (original) {
      original.scope.close();
      this.#original = undefined;
    }
  }
  finish(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#finish) return this.#finish;
    this.#closing = true;
    if (this.#running || this.#failed) {
      this.#original?.session.stop();
      this.#stop.abort(new Error("Windows Git原准备端口结束"));
    }
    const operation = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.#operations]);
      // A rejected retirement is evidence, not proof of closure. Reobserve the same owners.
      if (this.#retiring !== undefined) await Promise.allSettled([this.#retiring]);
      if (this.#failed) this.#original?.session.stop();
      else this.#original?.session.finish();
      await this.#settle();
      await this.#files.close();
      this.#artifact.close();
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
  close(): Promise<void> {
    return this.finish();
  }
}
