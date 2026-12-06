import { delimiter, isAbsolute, join } from "node:path";
import { isLinuxReadScopePlatform } from "../sandbox/linux-read-scope.js";
import { isMacosReadScopePlatform } from "../sandbox/macos-read-scope.js";
import { isWindowsGitReadPlatform } from "../sandbox/windows-git-read-scope.js";
import { GitReadError } from "./git-read.js";
import type {
  GitReadContext,
  GitRawReadRequest,
  GitReadRequest,
  GitPrivateComparisonOwner,
  GitByteReadOutput,
} from "./git-read.js";
import { GitSandboxRead } from "./git-sandbox-read.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";

/** Raw objects and issued no-index pairs retain their original reader/close ownership. */
export class GitReadFrozen {
  readonly #readers = new Set<GitSandboxRead>();
  constructor(
    private readonly deps: {
      context: GitReadContext;
      budget: WorkspaceDiffGitBudget;
      executable: string;
      prefix: string[];
      check: () => void;
      setWorking: (working: boolean) => void;
    },
  ) {}
  get hasActiveWork(): boolean {
    return [...this.#readers].some((reader) => reader.hasActiveWork);
  }
  async arguments(
    request: GitRawReadRequest,
    invalid: () => GitReadError,
  ): Promise<{
    command: string;
    args: string[];
    comparison: GitPrivateComparisonOwner | undefined;
  }> {
    const oid = (value: string): void => {
      if (
        typeof value !== "string" ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value) ||
        /^0+$/u.test(value)
      )
        throw invalid();
    };
    let command: string;
    let args: string[];
    let comparison: GitPrivateComparisonOwner | undefined;
    switch (request.kind) {
      case "raw-compare": {
        comparison = this.deps.context.privateComparison;
        if (
          comparison === undefined ||
          !isAbsolute(comparison.cwd) ||
          !isAbsolute(comparison.ceiling) ||
          comparison.ceiling.includes(delimiter) ||
          join(comparison.ceiling, "payloads") !== comparison.cwd
        )
          throw invalid();
        comparison.assert(request.pair);
        const names = [request.pair.left, request.pair.right];
        if (
          names.some(
            (name) =>
              !/^(?:0|[1-9][0-9]{0,4})\.blob$/u.test(name) || Number(name.slice(0, -5)) >= 40_000,
          )
        )
          throw invalid();
        this.deps.setWorking(true);
        try {
          await comparison.check(request.pair);
        } finally {
          this.deps.setWorking(false);
        }
        comparison.assert(request.pair);
        command = "diff";
        args = [
          "--no-index",
          "--no-textconv",
          "--no-ext-diff",
          "--binary",
          "--no-renames",
          "--no-color",
          "--",
          ...names,
        ];
        break;
      }
      case "object-format":
        command = "rev-parse";
        args = ["--show-object-format"];
        break;
      case "index":
        if (!["stage", "flags", "others"].includes(request.part) || !Array.isArray(request.files))
          throw invalid();
        command = "ls-files";
        args = [
          "-z",
          "--full-name",
          ...(request.part === "stage"
            ? ["--stage", "-t", "--sparse"]
            : request.part === "flags"
              ? ["-v", "--sparse"]
              : ["--others", "--exclude-standard"]),
          "--",
          ...request.files,
        ];
        break;
      case "tree":
        oid(request.oid);
        command = "ls-tree";
        args = ["-r", "-z", "--full-tree", request.oid, "--"];
        break;
      case "object":
        oid(request.oid);
        if (!["type", "size", "blob"].includes(request.view)) throw invalid();
        command = "cat-file";
        args = [
          request.view === "type" ? "-t" : request.view === "size" ? "-s" : "blob",
          request.oid,
        ];
        break;
    }
    return { command, args, comparison };
  }
  async run(
    command: string,
    args: string[],
    source: () => void,
    raw: boolean,
    comparison: GitPrivateComparisonOwner | undefined,
    request: GitReadRequest | GitRawReadRequest,
  ): Promise<GitByteReadOutput> {
    const { context, budget, executable, prefix, check } = this.deps;
    const repository = context.rawRepository,
      rawReaders = this.#readers;
    if (
      !context.sandbox ||
      !repository ||
      !repository.readRoots?.length ||
      !repository.environment ||
      !repository.windowsManifest ||
      !(isLinuxReadScopePlatform() || isMacosReadScopePlatform() || isWindowsGitReadPlatform())
    )
      throw new GitReadError("sandbox", {
        kind: "unavailable",
        cause: new Error("原raw/比较缺同来源冻结沙箱能力，未裸执行"),
      });
    repository.assert();
    await repository.check();
    const cwd = comparison?.cwd ?? repository.cwd;
    const environment: Record<string, string> = {
      ...repository.environment,
      ...(comparison ? { GIT_CEILING_DIRECTORIES: comparison.ceiling } : {}),
    };
    const roots = comparison ? [...repository.readRoots, comparison.cwd] : repository.readRoots;
    const reader = new GitSandboxRead({
      manager: context.sandbox(),
      roots,
      executable,
      environment,
      cwd,
      guard: () => {
        check();
        source();
        repository.assert();
        if (request.kind === "raw-compare") comparison?.assert(request.pair);
      },
      budget,
      ...(repository.windowsReadExecution === undefined
        ? {}
        : {
            windowsReadExecution: repository.windowsReadExecution,
            windowsRepository: repository,
            ...(request.kind === "raw-compare" && comparison !== undefined
              ? { windowsComparison: { owner: comparison, pair: request.pair } }
              : {}),
          }),
      signal: context.signal,
      ...(repository.windowsArtifact === undefined
        ? {}
        : { windowsArtifact: repository.windowsArtifact }),
      windowsManifest: {
        ...repository.windowsManifest,
        readRoots: roots,
        repositories: repository.windowsManifest.repositories.map((item) => ({
          ...item,
          cwd,
          environment: { ...item.environment, ...environment },
          readRoots: roots,
        })),
      },
    });
    rawReaders.add(reader);
    const empty = environment.GIT_CONFIG_GLOBAL;
    if (!empty) throw new Error("原冻结Git缺实际空global config");
    const argv = [
      executable,
      ...prefix,
      ...(raw ? ["--no-replace-objects"] : []),
      command,
      ...args,
    ].map((arg) =>
      arg === "core.attributesFile=/dev/null" || arg === "core.attributesFile=NUL"
        ? "core.attributesFile=" + empty
        : arg === "core.hooksPath=/dev/null" || arg === "core.hooksPath=NUL"
          ? "core.hooksPath=" + empty
          : arg,
    );
    const output = await reader.read(argv);
    await reader.finish();
    rawReaders.delete(reader);
    if (request.kind === "raw-compare") await comparison?.check(request.pair);
    await repository.check();
    check();
    return output;
  }
  async finish(): Promise<void> {
    for (const reader of this.#readers) {
      await reader.finish();
      this.#readers.delete(reader);
    }
  }
}
