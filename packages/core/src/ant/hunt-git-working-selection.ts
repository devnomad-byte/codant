import { createHash } from "node:crypto";
import { join } from "node:path";

import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import { filesystemPathKey } from "../platform.js";
import { fixedGitEnvironment, gitHostPrefix } from "./git-read.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import { HuntGitIgnore } from "./hunt-git-ignore.js";
import type { GitIgnoreProof } from "./hunt-git-ignore.js";
import { HuntGitIgnoreInputs } from "./hunt-git-ignore-inputs.js";
import type { GitIgnoreRoots } from "./hunt-git-ignore-inputs.js";
import type { GitSelectionPath } from "./hunt-snapshot-names.js";
import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type {
  HuntGitReadExecution,
  HuntGitInvocationOwner,
  HuntGitStdinProducer,
  ProcessOwner,
} from "./hunt-git-process.js";
import type { HuntGit } from "./hunt-git.js";
import type {
  GitSelectionEntry,
  GitSelectionPlan,
  GitSelectionProof,
} from "./hunt-snapshot-selection.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";

export type GitWorkingSelection = Readonly<{
  context: GitRepositoryContext;
  objects: GitObjectInputs;
  roots: GitIgnoreRoots;
  entries: readonly GitSelectionEntry[];
  opaquePaths: readonly string[];
  names: GitSelectionProof;
  ignore: GitIgnoreProof;
  inputs: HuntGitIgnoreInputs["provenance"];
  resolvePath: (nativePath: string) => Promise<GitSelectionPath | undefined>;
  nativePath: (
    path: string,
  ) => Readonly<{ path: string; rawPath: Buffer; sha256: string }> | undefined;
  selectionComplete: true;
  exclusionVersionsConfirmed: true;
  assertCurrent: () => void;
  assert: () => void;
  check: () => Promise<void>;
}>;

/** Production selection and inventory borrow the original HuntGit process registry and Snapshot IO. */
export class HuntGitWorkingSelection {
  readonly #plans = new Set<GitSelectionPlan>();
  readonly #kinds = new Set<"stage" | "others">();
  readonly #reads = new Set<Promise<void>>();
  readonly #nativePaths = new Map<
    string,
    Readonly<{ path: string; rawPath: Buffer; sha256: string }>
  >();
  #capture: Promise<GitWorkingSelection> | undefined;
  #snapshot: HuntSnapshot | undefined;
  #selecting = false;
  #value: GitWorkingSelection | undefined;
  #deadline = 0;
  #inventoryDeadline: number | undefined;
  #diagnostics = 64 * 1024;

  constructor(
    private readonly refs: {
      readExecution?: (() => HuntGitReadExecution | undefined) | undefined;
      git: () => HuntGit;
      workspaceDiffBudget?: () => WorkspaceDiffGitBudget | undefined;
      executable: () => string | undefined;
      signal: () => AbortSignal;
      guard: () => void;
      settled: () => void;
      verifySource: () => Promise<void>;
      progress: () => void;
      register: (owner: ProcessOwner) => void;
      registerInvocation?: ((owner: HuntGitInvocationOwner) => void) | undefined;
      recordProgressFailure: (error: unknown) => void;
    },
  ) {}

  #guard(deadline = this.#deadline): void {
    this.refs.guard();
    this.refs.signal().throwIfAborted();
    if (Date.now() >= deadline) throw new Error("同原Git选择/清单30秒预算耗尽");
  }

  #selectionGuard(): void {
    this.refs.guard();
    this.refs.signal().throwIfAborted();
    if (this.#selecting && Date.now() >= this.#deadline) throw new Error("原选择实际30秒期限耗尽");
  }

  get preparationDeadline(): number | undefined {
    return this.#selecting ? this.#deadline : undefined;
  }

  assertPlan(plan: GitSelectionPlan): void {
    this.#selectionGuard();
    if (!this.#plans.has(plan)) throw new Error("选择plan不是同原HuntGit实际签发能力");
  }

  assertIssued(value: GitWorkingSelection): void {
    this.refs.guard();
    if (value !== this.#value) throw new Error("选择不是同原Git已完成扫描能力");
    value.assertCurrent();
  }

  describe(): GitWorkingSelection {
    if (this.#value === undefined) throw new Error("原Git选择尚未真实完成");
    this.assertIssued(this.#value);
    return this.#value;
  }

  async #run(
    snapshot: HuntSnapshot,
    context: GitRepositoryContext,
    roots: GitIgnoreRoots,
    args: string[],
    accept: (raw: Buffer) => Promise<void>,
    producer?: HuntGitStdinProducer,
    input?: Buffer,
  ): Promise<number> {
    const deadline =
      producer === undefined && input === undefined ? this.#inventoryDeadline : this.#deadline;
    if (deadline === undefined) throw new Error("原清单缺实际准入期限");
    this.#guard(deadline);
    this.refs.settled();
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原选择缺可信Git可执行capability");
    const view = context.privateView,
      env = fixedGitEnvironment();
    env.GIT_DIR = view.gitDir;
    env.GIT_WORK_TREE = view.worktree;
    env.GIT_INDEX_FILE = join(view.gitDir, "index");
    env.GIT_CEILING_DIRECTORIES = view.worktree;
    const prefix =
      producer === undefined && input === undefined
        ? gitHostPrefix()
        : gitHostPrefix().filter((arg) => arg !== "--literal-pathspecs");
    prefix.push(
      "-c",
      "core.excludesFile=" + roots.privateExcludesFile,
      "-c",
      "core.ignoreCase=" + String(roots.ignoreCase),
      "-c",
      "core.precomposeUnicode=" + String(roots.precomposeUnicode),
    );
    const output = await runHuntGitProcess({
      readExecution: this.refs.readExecution?.(),
      executable,
      root: view.worktree,
      args,
      prefix,
      env,
      signal: this.refs.signal(),
      guard: () => {
        this.#guard(deadline);
        view.assertCurrent();
        roots.assert();
      },
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () =>
        Math.min(this.#diagnostics, this.refs.workspaceDiffBudget?.()?.remainingBytes ?? Infinity),
      consumeBytes: (bytes) => {
        this.#diagnostics -= bytes;
        this.refs.workspaceDiffBudget?.()?.consume(bytes);
        snapshot.consumeGitMetadata(bytes);
      },
      getDeadline: () =>
        Math.min(deadline, this.refs.workspaceDiffBudget?.()?.deadline ?? Infinity),
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      accept:
        this.refs.workspaceDiffBudget?.() === undefined
          ? accept
          : async (raw) => {
              this.refs.workspaceDiffBudget?.()?.consume(raw.length);
              await accept(raw);
            },
      rawConfigOutput: true,
      ...(producer === undefined
        ? { configInput: { bytes: input ?? Buffer.alloc(0), checkCwd: view.checkCwd } }
        : { stdinProducer: producer }),
    });
    this.#guard(deadline);
    if ((output.code !== 0 && output.code !== 1) || output.stderrBytes.length !== 0)
      throw new Error("原选择/清单native结果未确认", {
        cause: {
          code: output.code,
          stderrBytes: output.stderrBytes.length,
          stderrSHA256: createHash("sha256").update(output.stderrBytes).digest("hex"),
        },
      });
    return output.code;
  }

  capture(
    snapshot: HuntSnapshot,
    context: GitRepositoryContext,
    objects: GitObjectInputs,
    roots: GitIgnoreRoots,
  ): Promise<GitWorkingSelection> {
    if (this.#capture !== undefined) throw new Error("同原Git选择不得重派");
    this.#deadline = this.refs.workspaceDiffBudget?.()?.deadline ?? Date.now() + 30_000;
    this.#selecting = true;
    this.#snapshot = snapshot;
    const git = this.refs.git();
    git.assertObjectInputs(objects);
    if (objects.context !== context || roots.context !== context || context.worktree.root === null)
      throw new Error("原选择缺同实际非bare工作树/index/ignore roots");
    const originalWorktreeRoot = context.worktree.root;
    const current = (): void => {
      this.refs.guard();
      git.assertContextCurrent(context);
      objects.assertCurrent();
      roots.assert();
    };
    const inputs = new HuntGitIgnoreInputs({
      git,
      snapshot,
      context,
      objects,
      roots,
      guard: () => this.#selectionGuard(),
    });
    const check = async (): Promise<void> => {
      current();
      await this.refs.verifySource();
      await snapshot.verifyGitMetadata();
      await objects.check();
      await context.privateView.check();
      if (this.#value !== undefined) await snapshot.verifyGitSelection(git, context);
      current();
      inputs.assert();
    };
    const original = Promise.resolve().then(async () => {
      await inputs.captureRoots();
      await check();
      this.#guard();
      const driver = new HuntGitIgnore({
        guard: () => {
          this.#selectionGuard();
          current();
        },
        checkCwd: context.privateView.checkCwd,
        consumeMetadata: (bytes) => snapshot.consumeGitMetadata(bytes),
        run: async (producer, accept) => ({
          code: await this.#run(
            snapshot,
            context,
            roots,
            ["check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin"],
            accept,
            producer,
          ),
        }),
        ...(this.refs.readExecution?.() === undefined
          ? {}
          : {
              runBatch: async (input: Buffer, accept: (raw: Buffer) => Promise<void>) => ({
                code: await this.#run(
                  snapshot,
                  context,
                  roots,
                  ["check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin"],
                  accept,
                  undefined,
                  input,
                ),
              }),
            }),
      });
      let entries: readonly GitSelectionEntry[] | undefined;
      const ignore = await driver.capture(async (query) => {
        await snapshot.prepareGitSelectionRoot(git, context, objects);
        const initialExcluded = await inputs.preparePrefix(query);
        const plan: GitSelectionPlan = Object.freeze({
          repositoryRoot: originalWorktreeRoot,
          stages: objects.stages,
          initialExcluded,
          bindPath: (entry) => snapshot.bindGitSelectionPath(git, context, objects, entry),
          assert: () => {
            this.#selectionGuard();
            current();
          },
          prepareIgnore: (path, participates) => inputs.captureDirectory(path, participates),
          mapKind: (entry) => context.privateView.mapSelectionKind(entry),
          nestedRepository: (entry) => snapshot.isGitNestedRepository(git, context, entry),
          query,
        });
        this.#plans.add(plan);
        entries = await snapshot.captureGitSelection(git, context, plan);
      });
      driver.assertClosed();
      this.#guard();
      if (entries === undefined) throw new Error("原ignore native完成但同Snapshot选择未完成");
      const selectedEntries = entries;
      const description = snapshot.describeGitSelection(git, context);
      if (description.entries !== selectedEntries)
        throw new Error("原选择描述缺同Snapshot已完成数组身份");
      await snapshot.verifyGitSelection(git, context);
      await check();
      const value: GitWorkingSelection = Object.freeze({
        context,
        objects,
        roots,
        entries: selectedEntries,
        opaquePaths: description.opaquePaths,
        names: description.provenance,
        ignore,
        inputs: inputs.provenance,
        selectionComplete: true as const,
        exclusionVersionsConfirmed: true as const,
        resolvePath: (path) => snapshot.resolveGitNativePath(git, context, objects, path, value),
        nativePath: (path) => {
          current();
          const record = this.#nativePaths.get(path);
          if (
            record !== undefined &&
            createHash("sha256").update(record.rawPath).digest("hex") !== record.sha256
          )
            throw new Error("原native other名字RAM变化");
          return record;
        },
        assertCurrent: current,
        assert: () => {
          current();
          inputs.assert();
          driver.assertClosed();
          for (const entry of selectedEntries) snapshot.assertGitSelection(entry);
        },
        check,
      });
      value.assert();
      this.#selecting = false;
      this.#value = value;
      return value;
    });
    this.#capture = original;
    return original;
  }

  readInventory(
    snapshot: HuntSnapshot,
    kind: "stage" | "others",
    accept: (raw: Buffer) => Promise<void>,
  ): Promise<void> {
    const value = this.describe();
    if (snapshot !== this.#snapshot) throw new Error("清单Snapshot不是同原选择cap来源");
    if (this.#kinds.has(kind) || (kind !== "stage" && kind !== "others"))
      throw new Error("原清单stream不得重派");
    this.#kinds.add(kind);
    this.#inventoryDeadline ??= this.refs.workspaceDiffBudget?.()?.deadline ?? Date.now() + 30_000;
    const original = Promise.resolve().then(async () => {
      await value.check();
      this.#guard(this.#inventoryDeadline);
      value.assert();
      if (kind === "stage") {
        for (const record of value.objects.stageRecords) {
          this.#guard(this.#inventoryDeadline);
          value.assertCurrent();
          await accept(record);
        }
      } else {
        const tracked = new Set<string>();
        for (const entry of value.entries) {
          const binding = await snapshot.bindGitSelectionPath(
            this.refs.git(),
            value.context,
            value.objects,
            entry,
          );
          if (binding.tracked) tracked.add(filesystemPathKey(entry.path));
        }
        const opaque = new Set(value.opaquePaths);
        const requested = snapshot.requestedGitSelectionPath;
        const prefix = value.context.worktree.prefix;
        if (requested !== undefined && prefix !== "" && !prefix.endsWith("/"))
          throw new Error("同单路径native清单缺原根前缀坐标。");
        const requestedPath = requested === undefined ? undefined : prefix + requested;
        const scope =
          requestedPath === undefined
            ? prefix
            : (value.opaquePaths.find(
                (path) => requestedPath === path || requestedPath.startsWith(path + "/"),
              ) ?? requestedPath);
        const expected = new Set(
          value.entries
            .filter(
              (entry) =>
                entry.repositoryPath !== "" &&
                (entry.kind !== "directory" || opaque.has(entry.repositoryPath)) &&
                !tracked.has(filesystemPathKey(entry.path)),
            )
            .map((entry) => filesystemPathKey(entry.path)),
        );
        const seen = new Set<string>();
        let carry = Buffer.alloc(0);
        const capture = async (raw: Buffer): Promise<void> => {
          snapshot.consumeGitMetadata(raw.length);
          let start = 0;
          while (start < raw.length) {
            const end = raw.indexOf(0, start),
              finish = end < 0 ? raw.length : end;
            if (carry.length + finish - start > 4097) throw new RangeError("原other路径超过4KiB");
            const record = Buffer.concat([carry, raw.subarray(start, finish)]);
            carry = Buffer.alloc(0);
            if (end < 0) {
              carry = record;
              break;
            }
            let path = record.toString("utf8");
            if (!Buffer.from(path).equals(record) || path === "" || path.includes("\0"))
              throw new Error("原other记录不是精确UTF8名字");
            const directory = path.endsWith("/");
            if (directory) path = path.slice(0, -1);
            if (path.split("/").some((part) => part === "" || part === "." || part === ".."))
              throw new Error("原other路径越界");
            if (requested !== undefined && path !== scope)
              throw new Error("同单路径native other越过原无损查询scope，未绑定来源。");
            if (this.#nativePaths.has(path)) throw new Error("原native other名字重复");
            this.#nativePaths.set(
              path,
              Object.freeze({
                path,
                rawPath: record,
                sha256: createHash("sha256").update(record).digest("hex"),
              }),
            );
            const binding = await value.resolvePath(path);
            if (binding === undefined) throw new Error("原native other缺同原物理entry绑定");
            if (directory && !opaque.has(binding.entry.repositoryPath))
              throw new Error("原native目录尾slash缺同已确认opaque元数据");
            const key = filesystemPathKey(binding.entry.path);
            if (!expected.has(key) || seen.has(key))
              throw new Error("原native other不属同选择cap或重复");
            seen.add(key);
            start = end + 1;
          }
          await accept(raw);
        };
        const code = await this.#run(
          snapshot,
          value.context,
          value.roots,
          [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--full-name",
            ...(scope === "" ? [] : ["--", scope]),
          ],
          capture,
        );
        if (code !== 0 || carry.length !== 0 || seen.size !== expected.size)
          throw new Error("原native other清单与同完整选择集合未闭合");
      }
      await value.check();
      value.assert();
      this.#guard(this.#inventoryDeadline);
    });
    this.#reads.add(original);
    return original;
  }

  async finish(): Promise<void> {
    await Promise.allSettled([this.#capture, ...this.#reads]);
  }
}
