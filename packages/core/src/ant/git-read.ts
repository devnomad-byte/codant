import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import { filesystemPathKey, nativeExecutableBits } from "../platform.js";
import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import { contains } from "./read-boundary.js";
import { GitReadError } from "./git-read-error.js";
export { GitReadError } from "./git-read-error.js";
import { GitReadRepository } from "./git-read-repository.js";
import type { ReadBoundary } from "./read-boundary.js";
import { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import type { SandboxManager } from "../sandbox/manager.js";
import { isLinuxReadScopePlatform } from "../sandbox/linux-read-scope.js";
import { isMacosReadScopePlatform } from "../sandbox/macos-read-scope.js";
import { GitSandboxRead } from "./git-sandbox-read.js";
import { GitReadFrozen } from "./git-read-frozen.js";
import { isWindowsGitReadPlatform } from "../sandbox/windows-git-read-scope.js";
import { WindowsGitReadExecution } from "./windows-git-read-execution.js";
import type { GitReadWindowsManifest } from "./git-read-submodules.js";
import type { WindowsGitArtifact } from "../sandbox/windows-git-artifact.js";

const CLOSE_MS = 2_000;

export interface GitPrivateComparison {
  readonly left: string;
  readonly right: string;
}
export interface GitPrivateComparisonOwner {
  readonly cwd: string;
  readonly ceiling: string;
  assert(pair: GitPrivateComparison): void;
  check(pair: GitPrivateComparison): Promise<void>;
}

export interface GitRawRepositoryOwner {
  readonly executable: string;
  readonly cwd: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly worktree: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly readRoots: readonly string[];
  readonly windowsManifest: GitReadWindowsManifest;
  readonly windowsArtifact?: WindowsGitArtifact;
  /** Host-only same-query capability; the issuing Execution owns its physical close. */
  readonly windowsReadExecution?: WindowsGitReadExecution;
  assert(): void;
  check(): Promise<void>;
}

export interface GitReadContext {
  readonly sandbox?: (() => SandboxManager) | undefined;
  readonly gitMetadataPolicy?: GitMetadataPolicy | undefined;
  readonly workspaceRoot: string;
  readonly dataDirectory?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly assertCurrent: () => void;
  /** Only the host query's verified original layout/config/object source may admit raw requests. */
  readonly assertRawSource?: (() => void) | undefined;
  readonly privateComparison?: GitPrivateComparisonOwner | undefined;
  readonly workspaceDiffBudget?: WorkspaceDiffGitBudget | undefined;
  readonly rawRepository?: GitRawRepositoryOwner | undefined;
}

export interface GitReadOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface GitByteReadOutput {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly exitCode: number;
}

export type GitRawReadRequest =
  | { readonly kind: "raw-compare"; readonly pair: GitPrivateComparison }
  | { readonly kind: "object-format" }
  | {
      readonly kind: "index";
      readonly part: "stage" | "flags" | "others";
      readonly files: readonly string[];
    }
  | { readonly kind: "tree"; readonly oid: string }
  | { readonly kind: "object"; readonly oid: string; readonly view: "type" | "size" | "blob" };

export type GitReadRequest =
  | { readonly kind: "repo" | "root" | "prefix" | "head" | "status" | "remote" }
  | {
      readonly kind: "diff";
      readonly part: "staged" | "worktree";
      readonly view: "names" | "stat" | "patch";
      readonly files: readonly string[];
    }
  | { readonly kind: "log"; readonly count: number }
  | { readonly kind: "blame"; readonly file: string };

export interface GitReadOperation {
  readonly boundary: ReadBoundary;
  readonly hasActiveWork: boolean;
  finish(): Promise<void>;
  assertCurrent(): void;
  read(request: GitReadRequest): Promise<GitReadOutput>;
  readBytes(request: GitReadRequest | GitRawReadRequest): Promise<GitByteReadOutput>;
}

/** Host PATH is a source, never an invitation to execute a project-local program. */
export function resolveHostGit(boundary: ReadBoundary, check: () => void): string {
  const path = process.env.PATH;
  if (path === undefined || Buffer.byteLength(path) > 64 * 1024)
    throw new GitReadError("missing", { kind: "unavailable", cause: new Error("可信Git不可用") });
  const cwd = realpathSync.native(process.cwd());
  const name = nativeExecutableBits() ? "git" : "git.exe";
  for (const dir of path.split(delimiter).slice(0, 512)) {
    check();
    if (dir.length === 0 || !isAbsolute(dir)) continue;
    try {
      const file = realpathSync.native(join(dir, name));
      const key = filesystemPathKey(file);
      if (
        contains(filesystemPathKey(boundary.logicalRoot), key, true) ||
        contains(filesystemPathKey(boundary.realRoot), key, true) ||
        contains(filesystemPathKey(cwd), key, true)
      )
        continue;
      if (!lstatSync(file).isFile()) continue;
      if (nativeExecutableBits()) accessSync(file, constants.X_OK);
      check();
      return file;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM")
        throw error;
      // Only a known unavailable candidate may yield to the next host candidate.
    }
  }
  throw new GitReadError("missing", { kind: "unavailable", cause: new Error("可信Git不可用") });
}

export function fixedGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    if (
      value !== undefined &&
      /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|TMP|TEMP|HOME|USERPROFILE|LANG|LC_[A-Z_]+)$/.test(name)
    )
      env[name] = value;
  }
  env.LANG = "C";
  env.LC_ALL = "C";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = nativeExecutableBits() ? "/dev/null" : "NUL";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  return env;
}

/** The same fixed host prefix is consumed by read tools and the dedicated hunt probe. */
export function gitHostPrefix(): string[] {
  return [
    "--no-pager",
    "--no-optional-locks",
    "--no-lazy-fetch",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=" + (nativeExecutableBits() ? "/dev/null" : "NUL"),
    "-c",
    "core.untrackedCache=false",
    "-c",
    "core.attributesFile=" + (nativeExecutableBits() ? "/dev/null" : "NUL"),
    "-c",
    "log.showSignature=false",
    "-c",
    "submodule.recurse=false",
    "-c",
    "color.ui=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "mailmap.file=",
    "-c",
    "mailmap.blob=",
  ];
}

/** One operation owns its original budget and child; unknown close blocks its next read. */
export function openGitRead(context: GitReadContext): GitReadOperation {
  const budget = context.workspaceDiffBudget ?? new WorkspaceDiffGitBudget();
  const deadline = budget.deadline;
  const check = (): void => {
    context.signal?.throwIfAborted();
    context.assertCurrent();
    if (Date.now() >= deadline)
      throw new GitReadError("timeout", {
        kind: "unavailable",
        cause: new Error("Git操作预算已耗尽"),
      });
  };
  check();
  const logicalRoot = resolve(context.workspaceRoot);
  const boundary = { logicalRoot, realRoot: realpathSync.native(logicalRoot) };
  const repository = context.rawRepository;
  repository?.assert();
  if (
    repository !== undefined &&
    [
      repository.executable,
      repository.cwd,
      repository.gitDir,
      repository.commonDir,
      repository.worktree,
    ].some((path) => !isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 4096)
  )
    throw new GitReadError("arguments", {
      kind: "unavailable",
      cause: new Error("私有Git来源路径无效。"),
    });
  let windowsPreparation: WindowsGitReadExecution | undefined;
  if (
    isWindowsGitReadPlatform() &&
    repository === undefined &&
    context.assertRawSource === undefined &&
    context.privateComparison === undefined
  ) {
    if (!context.sandbox)
      throw new GitReadError("sandbox", {
        kind: "unavailable",
        cause: new Error("Windows Git缺原沙箱运行时，未裸执行"),
      });
    windowsPreparation = new WindowsGitReadExecution({
      manager: context.sandbox,
      workspaceRoot: logicalRoot,
      dataDirectory: context.dataDirectory,
      guard: check,
      budget,
      signal: context.signal,
    });
  }
  const executable =
    windowsPreparation?.executable ?? repository?.executable ?? resolveHostGit(boundary, check);
  const env = fixedGitEnvironment();
  const prefix = gitHostPrefix();
  const remainingBytes = (): number => budget.remainingBytes;
  let working = false;
  let pending: GitReadError | undefined;
  let reading = false;
  let ordinary: GitReadRepository | undefined;
  let isolated: GitSandboxRead | undefined;
  const indexReaders = new Set<GitSandboxRead>();
  const frozen = new GitReadFrozen({
    context,
    budget,
    executable,
    prefix,
    check,
    setWorking: (value) => {
      working = value;
    },
  });
  const settlePreparation = async (): Promise<void> => {
    const preparation = windowsPreparation;
    if (preparation === undefined) return;
    try {
      await preparation.settlePreparation();
    } catch (cause) {
      pending = new GitReadError("close", {
        kind: "unconfirmed",
        cause,
        confirmClose: () => preparation.finish(),
      });
      throw pending;
    }
  };
  const run = async (
    command: string,
    args: string[],
    source: () => void,
    raw: boolean,
    comparison: GitPrivateComparisonOwner | undefined,
    request: GitReadRequest | GitRawReadRequest,
    probe = false,
  ): Promise<GitByteReadOutput> => {
    working = true;
    try {
      check();
      if (remainingBytes() === 0)
        throw new GitReadError("overflow", {
          kind: "unavailable",
          cause: new Error("Git捕获预算已耗尽"),
        });
      source();
      if (request.kind === "raw-compare") comparison?.assert(request.pair);
      const processEnvironment =
        probe || ordinary === undefined || raw || comparison !== undefined
          ? env
          : { ...env, ...ordinary.environment };
      if (
        !probe &&
        !raw &&
        comparison === undefined &&
        ordinary &&
        (isLinuxReadScopePlatform() || isMacosReadScopePlatform() || isWindowsGitReadPlatform())
      ) {
        if (windowsPreparation !== undefined) {
          await settlePreparation();
          check();
          source();
          windowsPreparation.assertExecutable();
        }
        if (!context.sandbox)
          throw new GitReadError("sandbox", {
            kind: "unavailable",
            cause: new Error("Git缺原沙箱运行时，未裸执行"),
          });
        isolated ??= new GitSandboxRead({
          manager: context.sandbox(),
          roots: ordinary.readRoots,
          executable,
          environment: processEnvironment,
          cwd: logicalRoot,
          guard: check,
          budget,
          signal: context.signal,
          ...(isWindowsGitReadPlatform() ? { windowsManifest: ordinary.windowsManifest } : {}),
        });
        try {
          const output = await isolated.read([executable, ...prefix, command, ...args]);
          await ordinary.check();
          check();
          return output;
        } catch (error) {
          if (error instanceof GitReadError && error.readFailure.kind === "unconfirmed")
            pending = error;
          throw error;
        }
      }
      if (raw || comparison !== undefined) {
        try {
          return await frozen.run(command, args, source, raw, comparison, request);
        } catch (cause) {
          if (cause instanceof GitReadError && cause.readFailure.kind === "unconfirmed")
            pending = cause;
          throw cause;
        }
      }
      const child = spawn(executable, [...prefix, command, ...args], {
        cwd: logicalRoot,
        env: processEnvironment,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let processClosed = false;
      let stdoutClosed = false;
      let stderrClosed = false;
      let closed = false;
      let exitCode: number | null = null;
      let failed = false;
      let cause: unknown;
      let failureCode = "process";
      let stopped = false;
      const secondary: unknown[] = [];
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const waiters = new Set<() => void>();
      let notifyClosed!: () => void;
      let notifyFailure!: () => void;
      const closeFact = new Promise<void>((done) => {
        notifyClosed = done;
      });
      const failureFact = new Promise<void>((done) => {
        notifyFailure = done;
      });
      const checkClosed = (): void => {
        if (!closed && processClosed && stdoutClosed && stderrClosed) {
          closed = true;
          notifyClosed();
          for (const waiter of [...waiters]) waiter();
        }
      };
      const fail = (code: string, error: unknown): void => {
        if (!failed) {
          failed = true;
          cause = error;
          failureCode = code;
          notifyFailure();
        } else if (secondary.length < 16 && error !== cause) secondary.push(error);
        if (!stopped && !processClosed) {
          stopped = true;
          try {
            child.kill();
          } catch (stopError) {
            secondary.push(stopError);
          }
        }
      };
      const append = (target: Buffer[], chunk: Buffer): void => {
        if (failed) return;
        if (!Buffer.isBuffer(chunk)) {
          fail("encoding", new Error("Git输出不是字节"));
          return;
        }
        if (chunk.length > remainingBytes()) {
          fail("overflow", new Error("Git操作累计输出超过4MiB"));
          return;
        }
        budget.consume(chunk.length);
        target.push(Buffer.from(chunk));
      };
      const stdoutData = (chunk: Buffer): void => append(stdout, chunk);
      const stderrData = (chunk: Buffer): void => append(stderr, chunk);
      const streamError = (error: Error): void => fail("stream", error);
      const processError = (error: Error): void => fail("spawn", error);
      const processClose = (code: number | null): void => {
        processClosed = true;
        exitCode = code;
        checkClosed();
      };
      const stdoutClose = (): void => {
        stdoutClosed = true;
        checkClosed();
      };
      const stderrClose = (): void => {
        stderrClosed = true;
        checkClosed();
      };
      const abort = (): void => fail("cancelled", context.signal?.reason);
      child.on("error", processError);
      child.once("close", processClose);
      child.stdout.on("data", stdoutData);
      child.stderr.on("data", stderrData);
      child.stdout.on("error", streamError);
      child.stderr.on("error", streamError);
      child.stdout.once("close", stdoutClose);
      child.stderr.once("close", stderrClose);
      context.signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(
        () => fail("timeout", new Error("Git操作超过10秒预算")),
        Math.max(1, deadline - Date.now()),
      );
      const detach = (): void => {
        child.removeListener("error", processError);
        child.removeListener("close", processClose);
        child.stdout.removeListener("data", stdoutData);
        child.stderr.removeListener("data", stderrData);
        child.stdout.removeListener("error", streamError);
        child.stderr.removeListener("error", streamError);
        child.stdout.removeListener("close", stdoutClose);
        child.stderr.removeListener("close", stderrClose);
      };
      const confirmClose = (): Promise<void> => {
        if (closed) {
          pending = undefined;
          return Promise.resolve();
        }
        return new Promise<void>((done, reject) => {
          const finish = (): void => {
            clearTimeout(wait);
            waiters.delete(finish);
            pending = undefined;
            done();
          };
          const wait = setTimeout(() => {
            waiters.delete(finish);
            reject(new Error("原Git进程及stdio关闭仍未确认"));
          }, CLOSE_MS);
          waiters.add(finish);
        });
      };
      try {
        if (context.signal?.aborted === true) abort();
        await Promise.race([closeFact, failureFact]);
        if (failed) {
          try {
            await confirmClose();
          } catch {
            const originalCause =
              secondary.length === 0
                ? cause
                : new AggregateError([cause, ...secondary], "Git原读取及停止失败", { cause });
            pending = new GitReadError(failureCode, {
              kind: "unconfirmed",
              cause: originalCause,
              confirmClose,
            });
            throw pending;
          }
          throw new GitReadError(failureCode, {
            kind: "unavailable",
            cause:
              secondary.length === 0
                ? cause
                : new AggregateError([cause, ...secondary], "Git原读取失败", { cause }),
          });
        }
        check();
        if (exitCode === null)
          throw new GitReadError("terminated", {
            kind: "unavailable",
            cause: new Error("Git未正常退出"),
          });
        source();
        if (!probe && ordinary !== undefined) await ordinary.check();
        return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exitCode };
      } finally {
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", abort);
        if (closed) detach();
        else void closeFact.then(detach);
      }
    } finally {
      working = false;
    }
  };
  const readRequest = async (
    request: GitReadRequest | GitRawReadRequest,
  ): Promise<GitByteReadOutput> => {
    if (pending !== undefined) throw pending;
    if (working) throw new Error("同一Git读取操作不能并发派发");
    check();
    const invalid = (): GitReadError =>
      new GitReadError("arguments", {
        kind: "unavailable",
        cause: new Error("Git读取动作或参数超界"),
      });
    const raw = ["object-format", "index", "tree", "object"].includes(request.kind);
    const source = (): void => {
      if (!raw) return;
      if (context.assertRawSource === undefined) throw invalid();
      context.assertRawSource();
    };
    source();
    if (repository !== undefined && !raw && request.kind !== "raw-compare") throw invalid();
    let command: string;
    let args: string[];
    let comparison: GitPrivateComparisonOwner | undefined;
    switch (request.kind) {
      case "repo":
      case "root":
      case "prefix":
      case "head":
        command = "rev-parse";
        args =
          request.kind === "repo"
            ? ["--is-inside-work-tree"]
            : request.kind === "root"
              ? ["--show-toplevel"]
              : request.kind === "prefix"
                ? ["--show-prefix"]
                : ["--verify", "--quiet", "HEAD"];
        break;
      case "status":
        command = "status";
        args = ["--porcelain=v1", "-z", "-b", "--untracked-files=all", "--", "."];
        break;
      case "remote":
        command = "remote";
        args = ["get-url", "origin"];
        break;
      case "diff":
        if (
          !["staged", "worktree"].includes(request.part) ||
          !["names", "stat", "patch"].includes(request.view) ||
          !Array.isArray(request.files) ||
          (request.view !== "names" && request.files.length === 0)
        )
          throw invalid();
        command = "diff";
        args = [
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--no-renames",
          "--relative",
          "--submodule=short",
          ...(request.part === "staged" ? ["--cached"] : []),
          ...(request.view === "names"
            ? ["--name-only", "-z"]
            : request.view === "stat"
              ? ["--stat"]
              : []),
          "--",
          ...(request.files.length === 0 ? ["."] : request.files),
        ];
        break;
      case "raw-compare":
      case "object-format":
      case "index":
      case "tree":
      case "object":
        ({ command, args, comparison } = await frozen.arguments(request, invalid));
        break;
      case "log":
        if (!Number.isSafeInteger(request.count) || request.count < 1 || request.count > 100)
          throw invalid();
        command = "log";
        args = [
          "-n",
          String(request.count),
          "--no-decorate",
          "--no-show-signature",
          "--encoding=UTF-8",
          "-z",
          "--format=%H%x00%an%x00%aI%x00%s",
        ];
        break;
      case "blame":
        command = "blame";
        args = ["--no-textconv", "--line-porcelain", "--", request.file];
        break;
      default:
        throw invalid();
    }
    const paths =
      request.kind === "blame"
        ? [request.file]
        : request.kind === "diff" || request.kind === "index"
          ? request.files
          : [];
    if (
      paths.some(
        (file) =>
          typeof file !== "string" ||
          file.length === 0 ||
          Buffer.byteLength(file) > 4096 ||
          isAbsolute(file) ||
          !contains(boundary.logicalRoot, resolve(boundary.logicalRoot, file), false),
      ) ||
      args.length > 1024 ||
      args.some((arg) => arg.includes("\0")) ||
      Buffer.byteLength(args.join("\0")) > 8 * 1024
    )
      throw invalid();
    if (remainingBytes() === 0)
      throw new GitReadError("overflow", {
        kind: "unavailable",
        cause: new Error("Git捕获预算已耗尽"),
      });
    if (!raw && comparison === undefined && repository === undefined) {
      ordinary ??= new GitReadRepository({
        cwd: logicalRoot,
        dataDirectory: context.dataDirectory,
        guard: check,
        signal: context.signal ?? new AbortController().signal,
        budget,
        gitMetadataPolicy: context.gitMetadataPolicy,
        readExecution: windowsPreparation,
      });
      try {
        await ordinary.prepare();
        if (windowsPreparation) {
          const preparation = windowsPreparation;
          await ordinary.prepareSubmodules({
            async readIndex(input) {
              input.guard();
              await settlePreparation();
              input.guard();
              preparation.assertExecutable();
              const manager = context.sandbox?.();
              if (!manager) throw new Error("Windows Git子仓库准备缺原沙箱主体");
              const reader = new GitSandboxRead({
                manager,
                roots: input.repository.readRoots,
                executable,
                environment: { ...fixedGitEnvironment(), ...input.repository.environment },
                cwd: input.repository.worktreeRoot,
                guard: input.guard,
                budget,
                signal: input.signal,
                windowsManifest: {
                  version: 1,
                  repositories: [{ ...input.repository, cwd: input.repository.worktreeRoot }],
                  readRoots: input.repository.readRoots,
                  aliases: input.repository.aliases,
                },
              });
              indexReaders.add(reader);
              const output = await reader.read([
                executable,
                ...gitHostPrefix(),
                "ls-files",
                "--stage",
                "-z",
              ]);
              await reader.finish();
              indexReaders.delete(reader);
              return output;
            },
          });
        }
        await ordinary.check();
      } catch (error) {
        if (error instanceof GitReadError) throw error;
        check();
        throw new GitReadError("source", { kind: "unavailable", cause: error });
      }
    }
    return run(command, args, source, raw, comparison, request);
  };
  const operation: GitReadOperation = {
    boundary,
    get hasActiveWork(): boolean {
      return (
        reading ||
        working ||
        pending !== undefined ||
        (isolated?.hasActiveWork ?? false) ||
        (windowsPreparation?.hasActiveWork ?? false) ||
        [...indexReaders].some((reader) => reader.hasActiveWork) ||
        frozen.hasActiveWork ||
        (ordinary?.hasActiveWork ?? false)
      );
    },
    async finish(): Promise<void> {
      if (reading || working) throw new Error("原Git读取业务仍在进行，资源未确认。");
      if (pending !== undefined) {
        const close = pending.readFailure.confirmClose;
        if (close === undefined) throw pending;
        await close();
        pending = undefined;
      }
      if (working || pending !== undefined) throw new Error("原Git资源仍未确认。");
      await isolated?.finish();
      await frozen.finish();
      const closed = await Promise.allSettled(
        [...indexReaders].map(async (reader) => {
          await reader.finish();
          indexReaders.delete(reader);
        }),
      );
      const closeErrors = closed.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (closeErrors.length)
        throw new AggregateError(closeErrors, "Windows Git索引准备原资源关闭未确认");
      // The port resolves its original registered process owners before the
      // source tries to wait for them; unknown closures retain the same owners.
      await windowsPreparation?.finish();
      await ordinary?.close();
    },
    assertCurrent(): void {
      if (pending !== undefined) throw pending;
      check();
    },
    async read(request) {
      const output = await operation.readBytes(request);
      try {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        return {
          stdout: decoder.decode(output.stdout),
          stderr: decoder.decode(output.stderr),
          exitCode: output.exitCode,
        };
      } catch (error) {
        throw new GitReadError("encoding", { kind: "unavailable", cause: error });
      }
    },
    async readBytes(request) {
      if (reading) throw new Error("同一Git读取操作不能并发准备或派发");
      reading = true;
      try {
        const output = await readRequest(request);
        // Source IO keeps its original checks; delivery separately revalidates the helper.
        if (windowsPreparation !== undefined) {
          try {
            windowsPreparation.assertExecutable();
          } catch (cause) {
            throw new GitReadError("source", { kind: "unavailable", cause });
          }
          check();
        }
        return output;
      } finally {
        reading = false;
      }
    },
  };
  return operation;
}
