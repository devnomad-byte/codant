import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { filesystemPathKey } from "../platform.js";
import { sameFileMetadata } from "./file-version.js";
import { HuntGitCandidate } from "./hunt-git-candidate.js";
import type { HuntGitMergedTree } from "./hunt-git-candidate.js";
import type { HuntRetainedTree } from "./hunt-snapshot-retained.js";
import type { HuntMergeInputTree } from "./hunt-merge-input.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";

import { fixedGitEnvironment } from "./git-read.js";
import { HuntGitReaders } from "./hunt-git-readers.js";
import { HuntGitSourceChecks } from "./hunt-git-source-checks.js";
import type { HuntGitMetadataRoutes } from "./hunt-git-metadata-routes.js";
import type { HuntGitContextReader } from "./hunt-git-context-reader.js";
import type { HuntGitRefClosure } from "./hunt-git-ref-closure.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type {
  GitMetadataDescriptor,
  GitRepositoryContext,
  GitExecutionSemantics,
} from "./hunt-git-context.js";
import type { HuntGitConditionSource } from "./hunt-git-condition-source.js";
import type { GitConditionDecision } from "./hunt-git-condition-source.js";
import type { GitConditionWork } from "./hunt-git-conditions.js";
import { HuntGitIncludes } from "./hunt-git-includes.js";
import type { ConfigRootEntry, RepositoryFormatEntry } from "./hunt-git-includes.js";
import type { HuntGitConfigReader } from "./hunt-git-config-reader.js";
import type { HuntGitProbeReader } from "./hunt-git-probe-reader.js";
import type { HuntGitVersion } from "./hunt-git-probe-reader.js";
import type { GitCapturedBlob, GitObjectInputs } from "./hunt-git-objects-types.js";
import type { HuntGitWorkingSelection } from "./hunt-git-working-selection.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { GitNestedInput } from "./hunt-snapshot-nested.js";
import type { GitSelectionPlan } from "./hunt-snapshot-selection.js";
import type { HuntGitConfig } from "./hunt-git-config.js";
import type { GitIgnoreRoots } from "./hunt-git-ignore-inputs.js";
import type { HuntGitReadExecution, ProcessOwner } from "./hunt-git-process.js";
import type {
  GitInputSource,
  GitConfigSource,
  CapturedGitConfig,
  GitConfigParser,
  GitConfigRow,
  GitConfigRoots,
  HuntGitInputData,
} from "./hunt-git-inputs.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { GitSourceLayout, GitFsLayout } from "./hunt-snapshot-layout.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";

type Repository = {
  root: string;
  prefix: string;
  gitDir: string;
  commonDir: string;
};
export type HuntGitSource =
  | { mode: "git"; sourceRoot: string; repository: Repository; head: string }
  | {
      mode: "fs";
      sourceRoot: string;
      reason: "missing-git" | "non-git" | "no-head" | "no-worktree";
      repository?: Repository;
    };
export type ConfigIncludeRoute = Readonly<{
  origin: string;
  directories: readonly string[];
  directoryTarget: boolean;
}>;
type ConfigIncludeEntry = {
  original: Promise<ConfigIncludeRoute>;
  parser: GitConfigParser;
  route?: ConfigIncludeRoute;
};

/** Fixed host probes retain their actual child, all pipes and every admitted stdin callback. */
export class HuntGit {
  readonly #processes: ProcessOwner[] = [];
  #probe: Promise<HuntGitSource> | undefined;
  #finish: Promise<void> | undefined;
  #candidate: HuntGitCandidate | undefined;
  #predecessor: HuntGitCandidate | undefined;
  #deadline = 0;
  #remaining = 4 * 1024 * 1024;
  #root: string | undefined;
  #rootFacts: BigIntStats | undefined;
  #executable: string | undefined;
  #executableFacts: BigIntStats | undefined;
  #progressFailure: unknown;
  #inventoryDeadline: number | undefined;
  #inputPreparationComplete = false;
  #inputSource: GitInputSource | undefined;
  #configSource: GitConfigSource | undefined;
  #layout: GitSourceLayout | GitFsLayout | undefined;
  #layoutSnapshot: HuntSnapshot | undefined;
  #metadataRoutes: HuntGitMetadataRoutes | undefined;
  readonly #metadataTargets = new Map<
    string,
    { descriptor: GitMetadataDescriptor; facts: BigIntStats }
  >();
  #format: RepositoryFormatEntry | undefined;
  #contextPreparation: Promise<GitRepositoryContext> | undefined;
  #context: GitRepositoryContext | undefined;
  #refClosure: HuntGitRefClosure | undefined;
  readonly #rowHashes = new Map<GitConfigRow, string>();
  readonly #sourceChecks = new HuntGitSourceChecks({
    git: this,
    assertBudget: () => this.deps.workspaceDiffBudget?.assertCurrent(),
    signal: () => this.deps.signal,
    assertRuntimeCurrent: () => this.deps.assertCurrent(),
    finished: () => this.#finish !== undefined,
    inputPreparationComplete: () => this.#inputPreparationComplete,
    inventoryDeadline: () => this.#inventoryDeadline,
    nativeDeadline: () => this.#nativeDeadline(),
    firstUnsettledCause: () =>
      this.#processes.find((owner) => !owner.settled && owner.cause !== undefined)?.cause,
    assertInvocationCurrent: () => this.#readers.assertInvocationCurrent(),
    assertIssuedLayout: (layout) => this.#layoutSnapshot?.assertGitLayout(layout),
    ownsConfigSource: (source) =>
      (source === this.#configSource || source === this.#inputSource) &&
      this.#layoutSnapshot !== undefined,
    readExecution: () => this.deps.readExecution,
    sourceRoot: () => this.deps.sourceRoot,
    environment: () => this.#includeEnvironment,
    root: () => this.#root,
    rootFacts: () => this.#rootFacts,
    executable: () => this.#executable,
    executableFacts: () => this.#executableFacts,
    hashes: this.#rowHashes,
    guardCPU: (deadline) => this.#guardCPU(deadline),
    routes: () => this.#metadataRoutes,
    version: () => this.#readers.versionValue,
    targets: this.#metadataTargets,
    managedRoot: () => this.deps.managedRoot,
    guard: () => this.#guard(),
    deadline: () => this.#deadline,
    workspaceDiffDeadline: () => this.deps.workspaceDiffBudget?.deadline,
    setRoot: (root) => {
      this.#root = root;
    },
    setRootFacts: (facts) => {
      this.#rootFacts = facts;
    },
    setExecutable: (path) => {
      this.#executable = path;
    },
    setExecutableFacts: (facts) => {
      this.#executableFacts = facts;
    },
    setSnapshot: (snapshot) => {
      this.#layoutSnapshot = snapshot;
    },
    setLayout: (layout) => {
      this.#layout = layout;
    },
    layout: () => this.#layout,
    setConfigSource: (source) => {
      this.#configSource = source;
    },
    prepareVersion: (snapshot) => this.#readers.prepareVersion(snapshot),
  });
  readonly #readers = new HuntGitReaders({
    readExecution: () => this.deps.readExecution,
    snapshot: () => this.#layoutSnapshot,
    preparationComplete: () => this.#inputPreparationComplete,
    completePreparation: () => {
      this.#inputPreparationComplete = true;
    },
    setInputSource: (source) => {
      this.#inputSource = source;
    },
    git: this,
    signal: () => this.deps.signal,
    executable: () => this.#executable,
    progress: () => this.deps.progress(),
    guard: (deadline) => this.#guard(deadline),
    guardCPU: (deadline) => this.#guardCPU(deadline),
    current: () => this.#guardCPU(Infinity),
    runtimeCurrent: () => {
      this.deps.signal.throwIfAborted();
      this.deps.assertCurrent();
    },
    objectCPU: () =>
      this.#guardCPU(this.#inputPreparationComplete ? Infinity : this.#nativeDeadline()),
    deadline: () => this.#deadline,
    nativeDeadline: () => this.#nativeDeadline(),
    workspaceDiffBudget: () => this.deps.workspaceDiffBudget,
    completeConfigRows: () => this.deps.completeConfigRows === true,
    remaining: () => this.deps.workspaceDiffBudget?.remainingBytes ?? this.#remaining,
    consume: (bytes) => {
      if (this.deps.workspaceDiffBudget !== undefined) this.deps.workspaceDiffBudget.consume(bytes);
      else this.#remaining -= bytes;
    },
    consumeMetadata: (bytes) => this.#layoutSnapshot?.consumeGitMetadata(bytes),
    consumeMetadataIfPreparing: (bytes) => {
      if (this.#inventoryDeadline !== undefined) this.#layoutSnapshot?.consumeGitMetadata(bytes);
    },
    settled: () => this.assertSettled(),
    verifySource: () => this.#verifySource(),
    register: (owner) => {
      this.#processes.push(owner);
    },
    failure: (error) => {
      this.#progressFailure ??= error;
    },
    assertConfigSource: (source) => this.assertConfigSource(source),
    saveRow: (row) => {
      this.#rowHashes.set(row, this.#sourceChecks.rowHash(row));
    },
    saveRows: (captured, rows) => {
      this.#configRows.set(captured, rows);
    },
    route: (source, parent, value) => this.#routeConfigInclude(source, parent, value),
    admitRoute: (route) => {
      this.#includeRouteBytes += Buffer.byteLength(JSON.stringify(route));
      if (this.#includeRouteBytes > 32 * 1024 * 1024)
        throw new Error("原include解析路由累计32MiB预算耗尽，未截断");
    },
    record: (data) => {
      if (this.#layoutSnapshot === undefined) throw new Error("原object记录缺Snapshot");
      return this.#layoutSnapshot.recordGitObjectInputs(data);
    },
  });
  readonly #configParsing = new Map<CapturedGitConfig, Promise<readonly GitConfigRow[]>>();
  readonly #configRows = new Map<CapturedGitConfig, readonly GitConfigRow[]>();
  readonly #configIncludes = new Map<CapturedGitConfig, Map<number, ConfigIncludeEntry>>();
  #includeEnvironment: { home: string | undefined; profile: string | undefined } | undefined;
  #includeRouteBytes = 0;
  #configRoots: ConfigRootEntry | undefined;
  readonly #configBooleans = new Map<GitConfigRow, Promise<boolean>>();
  readonly #excludesPaths = new Map<GitConfigRow, Promise<string | null>>();
  readonly #conditionPromises = new Set<Promise<GitConditionDecision>>();
  get #conditions(): HuntGitConditionSource {
    return this.#includes.conditions;
  }

  readonly #includes = new HuntGitIncludes({
    assertConfigSource: (source) => this.assertConfigSource(source),
    rows: this.#configRows,
    includes: this.#configIncludes,
    reader: () => this.#configReader,
    managedRoot: () => this.deps.managedRoot,
    originalCwd: () => {
      if (this.#layout?.mode !== "git-candidate") throw new Error("原include缺cwd");
      return this.#layout.originalCwd;
    },
    assertRow: (row) => this.#sourceChecks.assertRow(row),
    assertRows: () => this.#sourceChecks.assertRows(),
    parsing: this.#configParsing,
    git: this,
    snapshot: () => {
      if (this.#layoutSnapshot === undefined) throw new Error("原context缺Snapshot");
      return this.#layoutSnapshot;
    },
    contextReader: () => this.#contextReader,
    versionParser: () => this.#readers.versionParser,
    context: () => this.#context,
    format: () => this.#format,
    setFormat: (entry) => {
      this.#format = entry;
    },
    setRoutes: (routes) => {
      this.#metadataRoutes = routes;
    },
    setClosure: (closure) => {
      this.#refClosure = closure;
    },
    setContext: (context) => {
      this.#context = context;
    },
    guardCPU: () => this.#guardCPU(Infinity),
    booleans: this.#configBooleans,
    excludesPaths: this.#excludesPaths,
    roots: () => this.#configRoots,
    setRoots: (entry) => {
      this.#configRoots = entry;
    },
  });

  get #contextReader(): HuntGitContextReader {
    return this.#readers.contextReader;
  }
  get #probeReader(): HuntGitProbeReader {
    return this.#readers.probeReader;
  }
  get #configReader(): HuntGitConfigReader {
    return this.#readers.configReader;
  }
  get #workingSelection(): HuntGitWorkingSelection {
    return this.#readers.workingSelection;
  }

  constructor(
    private readonly deps: {
      sourceRoot: string;
      managedRoot: string;
      signal: AbortSignal;
      assertCurrent: () => void;
      progress: () => void;
      workspaceDiffBudget?: WorkspaceDiffGitBudget;
      gitMetadataPolicy?: GitMetadataPolicy | undefined;
      completeConfigRows?: boolean;
      readExecution?: HuntGitReadExecution | undefined;
    },
  ) {}

  get metadataPolicy(): GitMetadataPolicy | undefined {
    this.#guardCPU(Infinity);
    return this.deps.gitMetadataPolicy;
  }
  get completeConfigRows(): boolean {
    return this.deps.completeConfigRows === true;
  }

  #guardCPU(deadline: number): void {
    this.deps.workspaceDiffBudget?.assertCurrent();
    this.deps.signal.throwIfAborted();
    this.deps.assertCurrent();
    if (this.#finish !== undefined || Date.now() >= deadline)
      throw new Error("原Git CPU owner已封口或预算耗尽");
  }

  #nativeDeadline(): number {
    if (this.deps.workspaceDiffBudget !== undefined) return this.deps.workspaceDiffBudget.deadline;
    return this.#workingSelection.preparationDeadline ?? this.#inventoryDeadline ?? this.#deadline;
  }

  async #verifySource(): Promise<void> {
    this.assertSource();
    this.#sourceChecks.assertRows();
    await this.verifyMetadataTargets();
    if (this.#configSource !== undefined && this.#layoutSnapshot !== undefined) {
      await this.#layoutSnapshot.verifyGitConfigs(this, this.#configSource);
      await this.#layoutSnapshot.verifyGitMetadata();
    }
  }

  #guard(deadline = this.#deadline): void {
    this.deps.workspaceDiffBudget?.assertCurrent();
    this.deps.signal.throwIfAborted();
    this.deps.assertCurrent();
    if (this.#finish !== undefined) throw new Error("原Git准备已封口");
    if (Date.now() >= deadline) throw new Error("原Git准备30秒预算已耗尽");
    this.#readers.assertInvocationCurrent();
    this.#checkSource();
  }

  assertSource(): void {
    this.#sourceChecks.assertSource();
  }

  #checkSource(): void {
    this.#sourceChecks.checkSource();
  }

  probe(snapshot: HuntSnapshot): Promise<HuntGitSource> {
    if (this.#probe !== undefined || this.#finish !== undefined)
      throw new Error("原Git准备不能重派");
    const environment = fixedGitEnvironment();
    this.#includeEnvironment = {
      home: environment.HOME,
      profile: environment.HOME === undefined ? environment.USERPROFILE : undefined,
    };
    this.#deadline = this.deps.workspaceDiffBudget?.deadline ?? Date.now() + 30_000;
    return (this.#probe = Promise.resolve().then(() =>
      this.#sourceChecks.probe(snapshot, environment),
    ));
  }

  readonlySourceExecutable(): string {
    this.assertSource();
    if (this.#executable === undefined) throw new Error("同只读来源缺已核宿主Git。");
    return this.#executable;
  }

  describeVersion(parser: GitConfigParser): HuntGitVersion {
    return this.#readers.describeVersion(parser);
  }
  get preparation(): Extract<HuntGitInputData, { kind: "git-config-roots" }> | undefined {
    return this.#readers.describePreparation(
      this.#configRoots?.value,
      this.#configRoots?.sha256 ?? null,
    );
  }
  prepareContext(
    layout: GitSourceLayout,
    common: CapturedGitConfig,
    roots: GitConfigRoots,
    parser: GitConfigParser,
  ): Promise<GitRepositoryContext> {
    this.assertConfigSource(layout);
    if (
      layout !== this.#layout ||
      roots !== this.#configRoots?.value ||
      common !== roots.common ||
      parser !== this.#configRoots?.parser ||
      this.#layoutSnapshot === undefined
    )
      throw new Error("原context缺同Snapshot/common/roots/parser能力");
    if (this.#contextPreparation !== undefined) return this.#contextPreparation;
    const original = Promise.resolve().then(() =>
      this.#includes.prepareContext(layout, common, roots, parser),
    );
    this.#contextPreparation = original;
    return original;
  }

  assertRepositoryFormat(
    source: GitSourceLayout,
    format: GitRepositoryFormat,
    rows: readonly GitConfigRow[],
  ): void {
    this.assertConfigSource(source);
    this.#sourceChecks.assertRows();
    if (
      this.#format?.source !== source ||
      this.#format.rows !== rows ||
      this.#format.value !== format
    )
      throw new Error("原完整format缺同owner实际解析与typed已完成来源");
  }

  checkCapturedReferenceName(raw: Buffer, onelevel: boolean): Promise<boolean> {
    this.#guard(this.#nativeDeadline());
    const parser = this.#readers.versionParser;
    if (parser === undefined) throw new Error("原refname缺同Snapshot parser");
    return this.#contextReader.checkReference(raw, onelevel, parser);
  }

  beginInputPreparation(snapshot: HuntSnapshot): void {
    if (
      snapshot !== this.#layoutSnapshot ||
      this.#context === undefined ||
      this.#inputPreparationComplete
    )
      throw new Error("原输入准备缺同Snapshot/context或已封口");
    this.assertContextCurrent(this.#context);
    if (this.#inventoryDeadline === undefined) {
      this.#inventoryDeadline = this.deps.workspaceDiffBudget?.deadline ?? Date.now() + 30_000;
      if (this.deps.workspaceDiffBudget === undefined) this.#remaining = 32 * 1024 * 1024;
    }
  }

  describeMetadataRoutes(context: GitRepositoryContext): HuntGitMetadataRoutes {
    this.assertContextCurrent(context);
    if (this.#metadataRoutes === undefined || this.#metadataRoutes.layout !== context.layout)
      throw new Error("原metadata routes缺同context producer");
    return this.#metadataRoutes;
  }

  prepareIgnoreRoots(
    context: GitRepositoryContext,
    graph: HuntGitConfig,
    parser: GitConfigParser,
  ): Promise<GitIgnoreRoots> {
    return this.#includes.prepareIgnoreRoots(context, graph, parser);
  }

  assertIgnoreRoots(roots: GitIgnoreRoots): void {
    this.#includes.assertIgnoreRoots(roots);
  }

  readonly prepareExecutionBackend: HuntGitReaders["prepareExecutionBackend"] =
    this.#readers.prepareExecutionBackend.bind(this.#readers);
  readonly verifyLinkedExecution: HuntGitReaders["verifyLinkedExecution"] =
    this.#readers.verifyLinkedExecution.bind(this.#readers);

  describeExecutionSemantics(): GitExecutionSemantics {
    return this.#includes.describeExecutionSemantics();
  }
  assertExecutionSemantics(cap: GitExecutionSemantics): void {
    this.#includes.assertExecutionSemantics(cap);
  }

  ignoreIndexPathKey(context: GitRepositoryContext, path: string): string {
    const roots = this.#includes.describeIgnoreRoots(context);
    return roots.ignoreCase ? path.replace(/[A-Z]/gu, (ch) => ch.toLowerCase()) : path;
  }

  matchesIgnoreIndexPath(context: GitRepositoryContext, indexed: string, lookup: string): boolean {
    return this.ignoreIndexPathKey(context, indexed) === this.ignoreIndexPathKey(context, lookup);
  }

  describeContext(): Promise<GitRepositoryContext> {
    this.assertSource();
    if (this.#contextPreparation === undefined) throw new Error("原context准备尚未准入");
    return this.#contextPreparation;
  }

  assertContextCurrent(context: GitRepositoryContext): void {
    this.deps.signal.throwIfAborted();
    this.deps.assertCurrent();
    if (this.#finish !== undefined || context !== this.#context)
      throw new Error("context不是同原Git已完成能力或已封口");
    context.privateView.assertCurrent();
  }

  assertContext(context: GitRepositoryContext): void {
    this.assertContextCurrent(context);
    this.assertSource();
    this.#sourceChecks.assertRows();
    this.#refClosure?.assert();
    context.worktree.assert();
    context.privateView.assert();
    context.compatObjectMap?.assert();
  }

  resolveConfigCondition(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
    context: GitRepositoryContext,
    phase: "lookahead" | "effective",
    remoteURLs: readonly Buffer[],
    work: GitConditionWork,
  ): Promise<GitConditionDecision> {
    this.assertContextCurrent(context);
    const original = this.#conditions.resolve(
      source,
      parent,
      row,
      context,
      phase,
      remoteURLs,
      work,
    );
    this.#conditionPromises.add(original);
    return original;
  }

  resolveConfigBoolean(
    context: GitRepositoryContext,
    parent: CapturedGitConfig,
    index: number,
    parser: GitConfigParser,
    key: "core.ignorecase" | "core.precomposeunicode" | "core.filemode" | "core.symlinks",
  ): Promise<boolean> {
    return this.#includes.resolveConfigBoolean(context, parent, index, parser, key);
  }

  resolveConfigExcludes(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    index: number,
    parser: GitConfigParser,
    purpose: "core.excludesfile" | "diff.orderfile" | "blame.ignorerevsfile" = "core.excludesfile",
  ): Promise<string | null> {
    return this.#includes.resolveConfigExcludes(source, parent, index, parser, purpose);
  }

  recognizeNested(input: GitNestedInput): Promise<boolean> {
    this.#layoutSnapshot?.assertGitNestedInput(input);
    this.assertContextCurrent(input.context);
    if (this.#layoutSnapshot === undefined)
      throw new Error("原nested recognition缺Snapshot issuer");
    return this.#contextReader.recognizeNested(input.context.privateView, input.privatePath);
  }

  prepareObjects(snapshot: HuntSnapshot, context: GitRepositoryContext): Promise<GitObjectInputs> {
    return this.#readers.prepareObjects(snapshot, context);
  }
  describeObjects(): GitObjectInputs {
    return this.#readers.describeObjects();
  }
  assertObjectInputs(objects: GitObjectInputs): void {
    this.#readers.assertObjectInputs(objects);
  }
  assertCapturedBlob(blob: GitCapturedBlob): void {
    this.#readers.assertCapturedBlob(blob);
  }
  assertSelectionPlan(plan: GitSelectionPlan): void {
    this.#readers.assertSelectionPlan(plan);
  }
  describeWorkingSelection(): GitWorkingSelection {
    return this.#readers.describeWorkingSelection();
  }
  assertWorkingSelection(value: GitWorkingSelection): void {
    this.#readers.assertWorkingSelection(value);
  }
  prepareWorkingSelection(
    context: GitRepositoryContext,
    graph: HuntGitConfig,
    parser: GitConfigParser,
  ): Promise<GitWorkingSelection> {
    return this.#readers.prepareWorkingSelection(context, graph, parser);
  }
  describeInputSource(): Promise<GitInputSource> {
    return this.#readers.describeInputSource();
  }

  assertInputSource(source: GitInputSource): void {
    this.assertSource();
    if (source !== this.#inputSource) throw new Error("Git metadata并非同原owner实际来源");
  }

  assertConfigSource(source: GitConfigSource): void {
    this.#sourceChecks.assertConfigSource(source);
  }

  assertConfigSourceCurrent(source: GitConfigSource): GitSourceLayout {
    return this.#sourceChecks.assertConfigSourceCurrent(source);
  }

  assertMetadataDescriptorCurrent(descriptor: GitMetadataDescriptor): void {
    this.deps.signal.throwIfAborted();
    this.deps.assertCurrent();
    if (this.#finish !== undefined || this.#metadataRoutes === undefined)
      throw new Error("原metadata owner已封口或未签路由");
    this.#metadataRoutes.assertCurrent(descriptor);
  }

  assertMetadataDescriptor(descriptor: GitMetadataDescriptor): void {
    this.assertMetadataDescriptorCurrent(descriptor);
    this.#metadataRoutes?.assert(descriptor);
  }

  authorizeMetadataTarget(
    descriptor: GitMetadataDescriptor,
    physical: string,
    facts: BigIntStats,
  ): Promise<void> {
    return this.#sourceChecks.authorizeMetadataTarget(descriptor, physical, facts);
  }

  assertMetadataTargetPath(descriptor: GitMetadataDescriptor, physical: string): void {
    if (this.#metadataRoutes === undefined) throw new Error("原metadata缺同owner固定路由");
    this.#metadataRoutes.assertTarget(descriptor, physical);
  }

  verifyMetadataTargets(): Promise<void> {
    return this.#sourceChecks.verifyMetadataTargets();
  }

  parseCapturedConfig(
    source: GitConfigSource,
    captured: CapturedGitConfig,
    parser: GitConfigParser,
  ): Promise<readonly GitConfigRow[]> {
    return this.#includes.parseCapturedConfig(source, captured, parser);
  }

  prepareConfigRoots(
    source: GitConfigSource,
    common: CapturedGitConfig,
    parser: GitConfigParser,
  ): Promise<GitConfigRoots> {
    return this.#includes.prepareConfigRoots(source, common, parser);
  }

  describeConfigWorktree(source: GitConfigSource, roots: GitConfigRoots): string {
    return this.#includes.describeConfigWorktree(source, roots);
  }

  #routeConfigInclude(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    value: string,
  ): ConfigIncludeRoute {
    return this.#includes.route(source, parent, value);
  }

  resolveConfigInclude(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
    parser: GitConfigParser,
  ): Promise<ConfigIncludeRoute> {
    return this.#includes.resolveConfigInclude(source, parent, row, parser);
  }

  describeConfigInclude(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
  ): ConfigIncludeRoute {
    return this.#includes.describeConfigInclude(source, parent, row);
  }

  readInventory(kind: "stage" | "others", accept: (raw: Buffer) => Promise<void>): Promise<void> {
    const snapshot = this.#layoutSnapshot;
    if (snapshot === undefined) throw new Error("原清单缺同Snapshot来源");
    return this.#readers.readInventory(snapshot, kind, accept);
  }

  #candidateRefs(): ConstructorParameters<typeof HuntGitCandidate>[0] {
    return {
      signal: this.deps.signal,
      guard: () => this.#guardCPU(Infinity),
      executable: () => {
        this.#guardCPU(Infinity);
        const file = this.#executable,
          before = this.#executableFacts;
        if (file === undefined || before === undefined) throw new Error("原候选缺可信Git发行事实");
        const current = lstatSync(file, { bigint: true });
        if (
          !current.isFile() ||
          current.isSymbolicLink() ||
          !sameFileMetadata(before, current) ||
          before.mode !== current.mode ||
          before.uid !== current.uid ||
          filesystemPathKey(realpathSync.native(file)) !== filesystemPathKey(file)
        )
          throw new Error("原可信Git实际实体或版本变化");
        return file;
      },
      progress: () => this.deps.progress(),
      register: (owner) => {
        this.#processes.push(owner);
      },
      failure: (error) => {
        this.#progressFailure ??= error;
      },
    };
  }
  #candidateOwner(): HuntGitCandidate {
    return (this.#candidate ??= new HuntGitCandidate(this.#candidateRefs()));
  }
  #predecessorOwner(): HuntGitCandidate {
    return (this.#predecessor ??= new HuntGitCandidate({
      ...this.#candidateRefs(),
      purpose: "predecessor",
    }));
  }
  preparePredecessorMerge(
    snapshot: HuntSnapshot,
    root: HuntExecutionRoot,
    action: HuntPreparationAction,
    base: HuntMergeInputTree,
    ours: HuntRetainedTree,
    theirs: HuntMergeInputTree,
  ): Promise<HuntGitMergedTree> {
    return this.#predecessorOwner().prepare(snapshot, root, action, base, ours, theirs);
  }
  describePredecessorProducer(): HuntGitCandidate {
    return this.#predecessorOwner();
  }
  prepareMergeCandidate(
    snapshot: HuntSnapshot,
    root: HuntExecutionRoot,
    action: HuntPreparationAction,
    base: HuntRetainedTree,
    ours: HuntRetainedTree,
    theirs: HuntRetainedTree,
  ): Promise<HuntGitMergedTree> {
    return this.#candidateOwner().prepare(snapshot, root, action, base, ours, theirs);
  }
  describeCandidateProducer(): HuntGitCandidate {
    return this.#candidateOwner();
  }

  finish(): Promise<void> {
    return (this.#finish ??= Promise.resolve().then(() =>
      this.#readers.finish(
        this.#probe,
        () => [
          this.#candidate?.finish(),
          this.#predecessor?.finish(),
          this.#readers.versionPromise,
          this.#format?.original,
          this.#contextPreparation,
          this.#conditions.finish(),
          this.#includes.finishIgnoreRoots(),
          ...this.#conditionPromises,
          ...this.#excludesPaths.values(),
          ...this.#configBooleans.values(),
          this.#configRoots?.original,
          ...this.#configParsing.values(),
          ...[...this.#configIncludes.values()].flatMap((rows) =>
            [...rows.values()].map((entry) => entry.original),
          ),
        ],
        this.#processes,
      ),
    ));
  }

  assertSettled(): void {
    if (this.#progressFailure !== undefined || this.#processes.some((owner) => !owner.settled))
      throw new Error("原Git child/三pipe/全部stdin callback未确认，保留原能力", {
        cause: this.#progressFailure ?? this.#processes.find((owner) => !owner.settled)?.cause,
      });
    this.#readers.assertInvocationsSettled();
  }
}
