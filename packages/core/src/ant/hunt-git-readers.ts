import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import { HuntGitExecution } from "./hunt-git-execution.js";
import type {
  GitPreparedExecution,
  HuntExecutionBackend,
  ExecutionFileInput,
} from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";
import type { GitExecutionSemantics } from "./hunt-git-context.js";
import { HuntGitContextReader } from "./hunt-git-context-reader.js";
import { HuntGitProbeReader } from "./hunt-git-probe-reader.js";
import { HuntGitConfigReader } from "./hunt-git-config-reader.js";
import { HuntGitObjects } from "./hunt-git-objects.js";
import type { GitObjectsPreparedData } from "./hunt-git-objects.js";
import { HuntGitWorkingSelection } from "./hunt-git-working-selection.js";
import type { GitRepositoryContext } from "./hunt-git-context.js";
import type { GitObjectInputs, GitCapturedBlob } from "./hunt-git-objects-types.js";
import type { GitSelectionPlan } from "./hunt-snapshot-selection.js";
import type { HuntGitConfig } from "./hunt-git-config.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntGitSource } from "./hunt-git.js";
import type { HuntGit, ConfigIncludeRoute } from "./hunt-git.js";
import type {
  CapturedGitConfig,
  GitConfigRow,
  GitConfigSource,
  GitConfigParser,
  GitInputSource,
} from "./hunt-git-inputs.js";
import type {
  HuntGitReadExecution,
  HuntGitInvocationOwner,
  ProcessOwner,
} from "./hunt-git-process.js";
import type { HuntGitVersion } from "./hunt-git-probe-reader.js";
import type { GitConfigRoots, HuntGitInputData } from "./hunt-git-inputs.js";

type GitReaderRefs = {
  readExecution: () => HuntGitReadExecution | undefined;
  snapshot: () => HuntSnapshot | undefined;
  preparationComplete: () => boolean;
  completePreparation: () => void;
  setInputSource: (source: GitInputSource) => void;
  git: HuntGit;
  signal: () => AbortSignal;
  executable: () => string | undefined;
  progress: () => void;
  guard: (deadline: number) => void;
  guardCPU: (deadline: number) => void;
  current: () => void;
  runtimeCurrent: () => void;
  objectCPU: () => void;
  deadline: () => number;
  nativeDeadline: () => number;
  workspaceDiffBudget: () => WorkspaceDiffGitBudget | undefined;
  completeConfigRows?: () => boolean;
  remaining: () => number;
  consume: (bytes: number) => void;
  consumeMetadata: (bytes: number) => void;
  consumeMetadataIfPreparing: (bytes: number) => void;
  settled: () => void;
  verifySource: () => Promise<void>;
  register: (owner: ProcessOwner) => void;
  failure: (error: unknown) => void;
  assertConfigSource: (source: GitConfigSource) => void;
  saveRow: (row: GitConfigRow) => void;
  saveRows: (captured: CapturedGitConfig, rows: readonly GitConfigRow[]) => void;
  route: (source: GitConfigSource, parent: CapturedGitConfig, value: string) => ConfigIncludeRoute;
  admitRoute: (route: ConfigIncludeRoute) => void;
  record: (data: GitObjectsPreparedData) => Promise<void>;
};

/** Original native reader instances borrow one HuntGit process registry and its actual budgets. */
export class HuntGitReaders {
  #execution: HuntGitExecution | undefined;
  #executionOwner(): HuntGitExecution {
    return (this.#execution ??= new HuntGitExecution({
      executable: this.refs.executable,
      signal: this.refs.signal(),
      guard: () => this.refs.guard(Infinity),
      runtimeGuard: this.refs.runtimeCurrent,
      progress: this.refs.progress,
      register: this.refs.register,
      recordProgressFailure: this.refs.failure,
      assertBackend: (backend) => this.#executionSnapshot().assertExecutionBackend(backend),
      assertInput: (input) => this.#executionSnapshot().assertExecutionInput(input),
      assertObjects: (objects) => this.objects.assertIssued(objects),
      assertSemantics: (semantics) => this.refs.git.assertExecutionSemantics(semantics),
      resourcesConfirmed: () => {
        try {
          this.refs.settled();
          return true;
        } catch {
          return false;
        }
      },
    }));
  }
  #executionSnapshot(): HuntSnapshot {
    const snapshot = this.refs.snapshot();
    if (snapshot === undefined) throw new Error("原隔离Git缺同Snapshot issuer");
    return snapshot;
  }
  prepareExecutionBackend(
    backend: HuntExecutionBackend,
    action: HuntPreparationAction,
    objects: GitObjectInputs,
    semantics: GitExecutionSemantics,
    inputs: readonly ExecutionFileInput[],
  ): Promise<GitPreparedExecution> {
    return this.#executionOwner().prepare(backend, action, objects, semantics, inputs);
  }
  verifyLinkedExecution(
    backend: HuntExecutionBackend,
    action: HuntPreparationAction,
    prepared: GitPreparedExecution,
  ): Promise<void> {
    return this.#executionOwner().verifyLinked(backend, action, prepared);
  }
  #version: Promise<HuntGitVersion> | undefined;
  #versionParser: GitConfigParser | undefined;
  #versionValue: HuntGitVersion | undefined;
  get versionPromise(): Promise<HuntGitVersion> | undefined {
    return this.#version;
  }
  get versionParser(): GitConfigParser | undefined {
    return this.#versionParser;
  }
  get versionValue(): HuntGitVersion | undefined {
    return this.#versionValue;
  }
  #workingPreparation:
    | {
        context: GitRepositoryContext;
        graph: HuntGitConfig;
        parser: GitConfigParser;
        original: Promise<GitWorkingSelection>;
      }
    | undefined;

  #inputDescription: Promise<GitInputSource> | undefined;
  readonly #invocations: HuntGitInvocationOwner[] = [];
  readonly contextReader: HuntGitContextReader;
  readonly probeReader: HuntGitProbeReader;
  readonly configReader: HuntGitConfigReader;
  readonly objects: HuntGitObjects;
  readonly workingSelection: HuntGitWorkingSelection;
  constructor(private readonly refs: GitReaderRefs) {
    this.contextReader = new HuntGitContextReader({
      readExecution: this.refs.readExecution,
      executable: () => this.refs.executable(),
      signal: () => this.refs.signal(),
      guard: () => this.refs.guard(this.refs.nativeDeadline()),
      guardCPU: () => this.refs.guardCPU(this.refs.nativeDeadline()),
      deadline: () => this.refs.nativeDeadline(),
      remaining: () => this.refs.remaining(),
      consume: (bytes) => {
        this.refs.consume(bytes);
        this.refs.consumeMetadataIfPreparing(bytes);
      },
      settled: () => this.refs.settled(),
      verifySource: async () => {
        await this.refs.verifySource();
      },
      progress: () => this.refs.progress(),
      register: (owner) => {
        this.refs.register(owner);
      },
      registerInvocation: (owner) => this.#registerInvocation(owner),
      recordProgressFailure: (error) => {
        this.refs.failure(error);
      },
    });

    this.probeReader = new HuntGitProbeReader({
      readExecution: this.refs.readExecution,
      assertSettled: () => this.refs.settled(),
      guard: (deadline = this.refs.nativeDeadline()) => this.refs.guard(deadline),
      executable: () => this.refs.executable(),
      signal: () => this.refs.signal(),
      progress: () => this.refs.progress(),
      register: (owner) => {
        this.refs.register(owner);
      },
      registerInvocation: (owner) => this.#registerInvocation(owner),
      remaining: () => this.refs.remaining(),
      consume: (bytes) => {
        this.refs.consume(bytes);
      },
      deadline: () => this.refs.deadline(),
      recordProgressFailure: (error) => {
        this.refs.failure(error);
      },
    });

    this.configReader = new HuntGitConfigReader({
      readExecution: this.refs.readExecution,
      completeConfigRows: () => this.refs.completeConfigRows?.() === true,
      workspaceDiffBudget: () => this.refs.workspaceDiffBudget(),
      signal: () => this.refs.signal(),
      guard: (deadline) => this.refs.guard(deadline),
      guardCPU: (deadline) => this.refs.guardCPU(deadline),
      assertConfigSource: (source) => this.refs.assertConfigSource(source),
      assertSettled: () => this.refs.settled(),
      executable: () => this.refs.executable(),
      progress: () => this.refs.progress(),
      register: (owner) => {
        this.refs.register(owner);
      },
      registerInvocation: (owner) => this.#registerInvocation(owner),
      recordProgressFailure: (error) => {
        this.refs.failure(error);
      },
      saveRows: (captured, rows) => {
        const deadline = Date.now() + 30_000;
        for (const row of rows) {
          this.refs.guardCPU(deadline);
          this.refs.saveRow(row);
        }
        this.refs.saveRows(captured, rows);
      },
      route: (source, parent, value) => this.refs.route(source, parent, value),
      admitRoute: (route) => {
        this.refs.admitRoute(route);
      },
    });

    this.objects = new HuntGitObjects({
      readExecution: this.refs.readExecution,
      executable: () => this.refs.executable(),
      signal: () => this.refs.signal(),
      guard: () => this.refs.current(),
      guardCPU: () => this.refs.objectCPU(),
      deadline: () => this.refs.nativeDeadline(),
      remaining: () => this.refs.remaining(),
      consume: (bytes) => {
        this.refs.consume(bytes);
        this.refs.consumeMetadata(bytes);
      },
      assertContext: (context) => this.refs.git.assertContextCurrent(context),
      verifySource: () => this.refs.verifySource(),
      progress: () => this.refs.progress(),
      register: (owner) => {
        this.refs.register(owner);
      },
      registerInvocation: (owner) => this.#registerInvocation(owner),
      recordProgressFailure: (error) => {
        this.refs.failure(error);
      },
      record: (data) => {
        return this.refs.record(data);
      },
    });

    this.workingSelection = new HuntGitWorkingSelection({
      readExecution: this.refs.readExecution,
      workspaceDiffBudget: () => this.refs.workspaceDiffBudget(),
      git: () => this.refs.git,
      executable: () => this.refs.executable(),
      signal: () => this.refs.signal(),
      guard: () => this.refs.current(),
      settled: () => this.refs.settled(),
      verifySource: () => this.refs.verifySource(),
      progress: () => this.refs.progress(),
      register: (owner) => {
        this.refs.register(owner);
      },
      registerInvocation: (owner) => this.#registerInvocation(owner),
      recordProgressFailure: (error) => {
        this.refs.failure(error);
      },
    });
  }
  prepareVersion(snapshot: HuntSnapshot): Promise<HuntGitVersion> {
    this.refs.git.assertSource();
    if (snapshot !== this.refs.snapshot()) throw new Error("版本parser不是同原Snapshot");
    if (this.#version !== undefined) return this.#version;
    const original = Promise.resolve().then(async () => {
      const parser = await snapshot.prepareConfigParser();
      this.#versionParser = parser;
      const version = await this.probeReader.version(parser);
      this.#versionValue = version;
      return version;
    });
    this.#version = original;
    return original;
  }

  describeVersion(parser: GitConfigParser): HuntGitVersion {
    this.refs.git.assertSource();
    if (parser !== this.#versionParser || this.#versionValue === undefined)
      throw new Error("实际Git版本缺同owner/parser已完成来源");
    return this.#versionValue;
  }

  describePreparation(
    roots: GitConfigRoots | undefined,
    commonSHA256: string | null,
  ): Extract<HuntGitInputData, { kind: "git-config-roots" }> | undefined {
    if (roots === undefined || this.#versionValue === undefined) return undefined;
    return {
      kind: "git-config-roots",
      source: {
        sourceRoot: roots.source.sourceRoot,
        gitDir: roots.source.gitDir,
        commonDir: roots.source.commonDir,
      },
      commonSHA256: commonSHA256,
      version: this.#versionValue.raw,
      repositoryFormatVersion: roots.repositoryFormatVersion,
      worktreeConfig: roots.worktreeConfig,
      formatValidated: false,
      inputGraphComplete: false,
      privateViewReady: false,
      baselineComplete: false,
      isolated: false,
    };
  }

  prepareObjects(snapshot: HuntSnapshot, context: GitRepositoryContext): Promise<GitObjectInputs> {
    this.refs.git.assertContextCurrent(context);
    if (snapshot !== this.refs.snapshot()) throw new Error("原objects不得切换Snapshot");
    if (!this.refs.preparationComplete()) this.refs.git.beginInputPreparation(snapshot);
    return this.objects.prepare(this.refs.git, snapshot, context);
  }

  describeObjects(): GitObjectInputs {
    return this.objects.describe();
  }
  assertObjectInputs(objects: GitObjectInputs): void {
    this.objects.assertIssued(objects);
  }
  assertCapturedBlob(blob: GitCapturedBlob): void {
    this.objects.assertBlob(blob);
  }
  assertSelectionPlan(plan: GitSelectionPlan): void {
    this.workingSelection.assertPlan(plan);
  }
  describeWorkingSelection(): GitWorkingSelection {
    return this.workingSelection.describe();
  }
  assertWorkingSelection(value: GitWorkingSelection): void {
    this.workingSelection.assertIssued(value);
  }

  prepareWorkingSelection(
    context: GitRepositoryContext,
    graph: HuntGitConfig,
    parser: GitConfigParser,
  ): Promise<GitWorkingSelection> {
    const cached = this.#workingPreparation;
    if (cached !== undefined) {
      if (cached.context !== context || cached.graph !== graph || cached.parser !== parser)
        throw new Error("原选择准备不可换graph/context/parser");
      return cached.original;
    }
    const snapshot = this.refs.snapshot();
    if (snapshot === undefined) throw new Error("原选择缺同Snapshot");
    const original = Promise.resolve().then(async () => {
      const objects = await this.prepareObjects(snapshot, context);
      graph.assertSource(this.refs.git, context, context.layout, parser);
      const roots = await this.refs.git.prepareIgnoreRoots(context, graph, parser);
      const selection = await this.workingSelection.capture(snapshot, context, objects, roots);
      this.refs.completePreparation();
      return selection;
    });
    this.#workingPreparation = { context, graph, parser, original };
    return original;
  }

  describeInputSource(): Promise<GitInputSource> {
    if (this.#inputDescription !== undefined) return this.#inputDescription;
    const original = Promise.resolve().then(async (): Promise<GitInputSource> => {
      const context = await this.refs.git.describeContext(),
        snapshot = this.refs.snapshot();
      if (snapshot === undefined) throw new Error("原InputSource缺同Snapshot");
      const objects = await this.prepareObjects(snapshot, context);
      this.objects.assertIssued(objects);
      const source: GitInputSource = Object.freeze({
        sourceRoot: context.layout.sourceRoot,
        gitDir: context.layout.gitDir,
        commonDir: context.layout.commonDir,
        headPath: context.layout.headPath,
        indexPath: context.layout.indexPath,
        objectFormat: context.format.objectFormat,
        head: Object.freeze(
          objects.head.kind === "commit"
            ? { kind: "commit" as const, oid: objects.head.oid }
            : { kind: "unborn" as const, reference: objects.head.reference },
        ),
      });
      this.refs.setInputSource(source);
      return source;
    });
    this.#inputDescription = original;
    return original;
  }

  readInventory(
    snapshot: HuntSnapshot,
    kind: "stage" | "others",
    accept: (raw: Buffer) => Promise<void>,
  ): Promise<void> {
    return this.workingSelection.readInventory(snapshot, kind, accept);
  }

  #registerInvocation(owner: HuntGitInvocationOwner): void {
    this.#invocations.push(owner);
    // Observe the original rejection immediately; finish still awaits this same promise.
    void owner.completion.catch((cause: unknown) => {
      owner.cause ??= cause;
    });
  }

  assertInvocationCurrent(): void {
    const failed = this.#invocations.find(
      (owner) => !owner.completed && !owner.aborted && owner.cause !== undefined,
    );
    if (failed !== undefined) throw failed.cause;
  }

  assertInvocationsSettled(): void {
    const invocation = this.#invocations.find((owner) => !owner.completed && !owner.aborted);
    if (invocation !== undefined)
      throw new Error("原Git WASI调用及受理IO未完成，保留原能力", { cause: invocation.cause });
  }

  async finish(
    probe: Promise<HuntGitSource> | undefined,
    pending: () => readonly (Promise<unknown> | undefined)[],
    processes: readonly ProcessOwner[],
  ): Promise<void> {
    for (const owner of this.#invocations) if (!owner.completed && !owner.aborted) owner.stop();
    for (const owner of processes) if (!owner.settled) owner.stop();
    try {
      await probe;
    } catch {
      /* Original business cause stays with its caller; only physical closure follows. */
    }
    await Promise.allSettled([
      this.#inputDescription,
      this.#execution?.finish(),
      this.objects.finish(),
      this.#workingPreparation?.original,
      this.workingSelection.finish(),
      ...pending(),
    ]);
    // Rejection is a failure fact, never the completion/abortion proof checked below.
    await Promise.allSettled(this.#invocations.map((owner) => owner.completion));
    await Promise.all(processes.map((owner) => owner.closed));
    this.assertInvocationsSettled();
    this.refs.settled();
  }
}
