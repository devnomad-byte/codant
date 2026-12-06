import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, relative } from "node:path";
import type { PheromoneBus } from "../bus/bus.js";
import type { ResolvedConfig } from "../model/config.js";
import type { HuntCheckerHost } from "./hunt-checker-host.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import { HuntArtifact } from "./hunt-artifact.js";
import type { HuntArtifactIdentity } from "./hunt-artifact.js";
import { ExecutionLease } from "./execution-lease.js";
import type { ApprovalHandler } from "./worker.js";
import type { PermissionMode } from "./permission.js";
import type { WriteDomain } from "./write-domain.js";
import type { WriteScopeRegistry } from "./write-scope.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntCandidateCheckRoot, HuntMergeCandidate } from "./hunt-merge-candidate.js";
import { HuntCheckFiles } from "./hunt-check-files.js";
import type { HuntCheckInput } from "./hunt-check-files.js";
import { HuntCheckPlan } from "./hunt-check-plan.js";
import type { FrozenHuntCheckPlan } from "./hunt-check-plan.js";
import { HuntCheckExecution } from "./hunt-check-execution.js";
import type { HuntCheckReceipt } from "./hunt-check-execution.js";
import { HuntCheckDependencies } from "./hunt-check-dependencies.js";
import type { HuntCheckDependencyView } from "./hunt-check-dependencies.js";
import { CheckerInputDirectory } from "../platform.js";

export type HuntValidationCertificate = Readonly<{
  version: 1;
  source: "fixed-host-hunt-checks";
  identity: Readonly<HuntArtifactIdentity>;
  artifactId: string;
  candidate: HuntMergeCandidate;
  plan: FrozenHuntCheckPlan;
  planFile: HuntCheckInput;
  receipts: readonly HuntCheckReceipt[];
  sha256: string;
}>;
export interface HuntChecksDeps {
  checkerHost?: HuntCheckerHost;
  sandbox?: SandboxRuntime;
  bus: PheromoneBus;
  artifact: HuntArtifact;
  execution: ExecutionLease;
  config: ResolvedConfig;
  checkIds: readonly string[];
  executionRoot: HuntExecutionRoot;
  getMode: () => PermissionMode;
  policy: () => Promise<ExecPolicyManager>;
  approvalHandler?: ApprovalHandler;
  declaration: WriteDomain;
  writeScope: WriteScopeRegistry;
  network?: NetworkAccess;
  assertCandidate: (candidate: HuntMergeCandidate) => void;
  assertCandidateCheck: (root: HuntCandidateCheckRoot) => void;
  appendEvidence: (text: string) => void;
  progress: () => void;
}
const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const certificateBody = (certificate: Omit<HuntValidationCertificate, "sha256">): unknown => ({
  version: certificate.version,
  source: certificate.source,
  identity: certificate.identity,
  artifactId: certificate.artifactId,
  candidateSHA256: certificate.candidate.sha256,
  planSHA256: certificate.plan.sha256,
  planFile: certificate.planFile,
  receipts: certificate.receipts.map((receipt) => receipt.sha256),
});

/** One original plan/check/resource issuer; Review consumes this actual instance, never a caller pass flag. */
export class HuntChecks {
  readonly #files: HuntCheckFiles;
  readonly #plan: HuntCheckPlan;
  readonly #execution: HuntCheckExecution;
  readonly #dependencies: HuntCheckDependencies;
  readonly #artifactDependencies: HuntCheckDependencies;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #certificates = new WeakSet<HuntValidationCertificate>();
  readonly #inputDirectories = new Map<string, { owner: CheckerInputDirectory; ready: boolean }>();
  #directory: string | undefined;
  #planFile: HuntCheckInput | undefined;
  #frozen: FrozenHuntCheckPlan | undefined;
  #freeze: Promise<FrozenHuntCheckPlan> | undefined;
  #run: Promise<HuntValidationCertificate> | undefined;
  #candidate: HuntMergeCandidate | undefined;
  #checkRoot: HuntCandidateCheckRoot | undefined;
  #closing: Promise<void> | undefined;
  #failure: unknown;
  #failed = false;
  constructor(private readonly deps: HuntChecksDeps) {
    if (
      !(deps.artifact instanceof HuntArtifact) ||
      !(deps.execution instanceof ExecutionLease) ||
      deps.execution.taskId !== deps.artifact.identity.taskId ||
      deps.executionRoot.identity !== deps.artifact.identity ||
      deps.executionRoot.artifactId !== deps.artifact.artifactId
    )
      throw new Error("检查构造缺同原Task/lease/artifact/C2 issuer");
    this.#guard();
    deps.executionRoot.assertCurrent();
    this.#files = new HuntCheckFiles({
      signal: deps.execution.signal,
      assertCurrent: () => this.#guard(),
      progress: deps.progress,
    });
    this.#plan = new HuntCheckPlan({
      files: this.#files,
      config: deps.config,
      checkIds: Object.freeze([...deps.checkIds]),
      identity: deps.artifact.identity,
      artifactId: deps.artifact.artifactId,
      semanticRoot: deps.executionRoot.semanticRoot,
      baselineExecutionRoot: deps.executionRoot.executionRoot,
      assertCurrent: () => this.#guard(),
      assertBaseline: () => deps.executionRoot.assertCurrent(),
      ...(deps.checkerHost === undefined ? {} : { checkerHost: deps.checkerHost }),
    });
    this.#dependencies = new HuntCheckDependencies({
      files: this.#files,
      administrativeRoot: deps.artifact.dir,
      assertCurrent: () => this.#guard(),
      assertPlan: (plan) => this.#plan.assert(plan),
      assertCandidate: deps.assertCandidate,
      createInputDirectory: (path) => this.#createInputDirectory(path),
    });
    this.#artifactDependencies = new HuntCheckDependencies(
      {
        files: this.#files,
        administrativeRoot: deps.artifact.dir,
        assertCurrent: () => this.#guard(),
        assertPlan: (plan) => this.#plan.assert(plan),
        assertCandidate: deps.assertCandidate,
        createInputDirectory: (path) => this.#createInputDirectory(path),
      },
      "candidate-only",
    );
    this.#execution = new HuntCheckExecution({
      ...deps,
      files: this.#files,
      plan: this.#plan,
      dependencies: this.#dependencies,
      artifactDependencies: this.#artifactDependencies,
      createInputDirectory: (path) => this.#createInputDirectory(path),
      inputDirectories: (paths) =>
        paths.flatMap((path) => {
          const record = this.#inputDirectories.get(path);
          if (record === undefined || !record.ready) throw new Error("检查输入缺同原活owner");
          const original = record.owner.originalWindowsLease();
          return original === undefined ? [] : [original];
        }),
      assertCurrent: () => this.#guard(),
    });
  }
  #guard(): void {
    if (this.#closing !== undefined)
      throw new Error("原检查issuer已撤准入", { cause: this.#failure });
    this.deps.execution.assertFor(
      this.deps.bus,
      this.deps.artifact.identity.taskId,
      this.deps.artifact.identity.agentId,
      this.deps.artifact.identity.generation,
    );
    this.deps.network?.assertCurrent();
    for (const record of this.#inputDirectories.values())
      if (record.ready) record.owner.assertCurrent();
    if (this.#failed)
      throw new Error("原检查失败保留，不重新冻结/重跑或造pass", { cause: this.#failure });
  }
  async #createInputDirectory(path: string): Promise<void> {
    this.#guard();
    const rel = relative(this.deps.artifact.dir, path);
    if (rel === "" || isAbsolute(rel) || rel.startsWith("..") || this.#inputDirectories.has(path))
      throw new Error("checker输入权限必须属于同原artifact的新确切目录");
    const owner = new CheckerInputDirectory(path, {
      ...(this.deps.sandbox === undefined ? {} : { runtime: this.deps.sandbox }),
      ...(this.deps.network === undefined ? {} : { network: this.deps.network }),
      signal: this.deps.execution.signal,
      assertCurrent: () => this.#guard(),
      progress: this.deps.progress,
    });
    const record = { owner, ready: false };
    this.#inputDirectories.set(path, record);
    const identity = await owner.ready;
    record.ready = true;
    this.#guard();
    const input = (await this.#files.capture(path)).fact;
    const node: unknown = JSON.parse(input.version ?? "null");
    if (
      input.kind !== "directory" ||
      !Array.isArray(node) ||
      (identity !== undefined && (node[0] !== identity.dev || node[1] !== identity.ino))
    )
      throw new Error("新checker输入目录不是原生签发的同一实体");
  }
  #observe<T>(original: Promise<T>): Promise<T> {
    this.#pending.add(original);
    const settled = (): void => {
      this.#pending.delete(original);
      try {
        this.deps.progress();
      } catch (error) {
        if (!this.#failed) this.#failure = error;
        this.#failed = true;
      }
    };
    void original.then(settled, (error: unknown) => {
      if (!this.#failed) this.#failure = error;
      this.#failed = true;
      settled();
    });
    return original;
  }
  freeze(): Promise<FrozenHuntCheckPlan> {
    this.#guard();
    if (this.#freeze !== undefined) return this.#freeze;
    const original = this.#freezePlan();
    this.#freeze = this.#observe(original);
    return this.#freeze;
  }
  async #freezePlan(): Promise<FrozenHuntCheckPlan> {
    this.#guard();
    await this.deps.executionRoot.checkBaseline();
    this.#guard();
    const directory = join(this.deps.artifact.dir, `checks.${randomUUID()}`);
    if (
      isAbsolute(relative(this.deps.artifact.dir, directory)) ||
      relative(this.deps.artifact.dir, directory).startsWith("..")
    )
      throw new Error("检查报告宿主根越出原artifact");
    await this.#files.createDirectory(directory);
    this.#directory = directory;
    const plan = await this.#plan.freeze();
    this.#guard();
    const bytes = Buffer.from(JSON.stringify(plan), "utf8");
    if (bytes.length > 32 * 1024 * 1024) throw new Error("完整冻结plan超过原报告预算");
    const report = await this.#files.createReport(join(directory, "frozen-plan.json"));
    for (let at = 0; at < bytes.length; at += 65536)
      await report.append(bytes.subarray(at, at + 65536));
    await this.#observe(report.close());
    this.#guard();
    const fact = (await this.#files.capture(join(directory, "frozen-plan.json"), undefined, false))
      .fact;
    if (fact.kind !== "file" || fact.sha256 !== createHash("sha256").update(bytes).digest("hex"))
      throw new Error("原plan完整FD内容未闭合");
    this.#planFile = fact;
    this.#frozen = plan;
    this.deps.appendEvidence(
      JSON.stringify({
        kind: "hunt-check-plan",
        identity: plan.identity,
        artifactId: plan.artifactId,
        planSHA256: plan.sha256,
        planFile: fact,
        checks: plan.checks.map((check) => ({
          id: check.definition.id,
          checker: check.definition.checker,
          timeoutMs: check.definition.timeout_ms,
        })),
        missingReason: plan.missingReason,
      }),
    );
    this.#guard();
    return plan;
  }
  run(
    plan: FrozenHuntCheckPlan,
    candidate: HuntMergeCandidate,
    root: HuntCandidateCheckRoot,
  ): Promise<HuntValidationCertificate> {
    this.#guard();
    this.#plan.assert(plan);
    this.deps.assertCandidate(candidate);
    this.deps.assertCandidateCheck(root);
    if (
      plan !== this.#frozen ||
      root.candidate !== candidate ||
      root.identity !== this.deps.artifact.identity ||
      candidate.identity !== this.deps.artifact.identity ||
      candidate.artifactId !== this.deps.artifact.artifactId ||
      root.artifactId !== candidate.artifactId ||
      !candidate.complete ||
      candidate.status !== "clean"
    )
      throw new Error("检查必须消费同原完整无冲突候选");
    if (this.#run !== undefined) {
      if (this.#candidate !== candidate || this.#checkRoot !== root)
        throw new Error("原检查候选/root不可替换");
      return this.#run;
    }
    this.#candidate = candidate;
    this.#checkRoot = root;
    const original = this.#runChecks(plan, candidate, root);
    this.#run = this.#observe(original);
    return this.#run;
  }
  async #runChecks(
    plan: FrozenHuntCheckPlan,
    candidate: HuntMergeCandidate,
    root: HuntCandidateCheckRoot,
  ): Promise<HuntValidationCertificate> {
    if (plan.checks.length === 0)
      throw new Error(plan.missingReason ?? "零可信实际检查，成果可保留但不能完成工作区验收");
    const directory = this.#directory,
      planFile = this.#planFile;
    if (directory === undefined || planFile === undefined) throw new Error("检查缺原冻结plan FD");
    await candidate.check();
    await this.#plan.verify(plan);
    await this.#files.verify(planFile);
    this.#guard();
    const receipts: HuntCheckReceipt[] = [];
    for (const check of plan.checks) {
      receipts.push(await this.#execution.run(plan, check, candidate, root, directory));
      this.#guard();
    }
    if (!receipts.some((receipt) => receipt.facts !== null))
      throw new Error("普通command真实退出码不能单独完成工作区验收");
    await candidate.check();
    await this.#plan.verify(plan);
    await this.#files.verify(planFile);
    this.#guard();
    const body = {
      version: 1 as const,
      source: "fixed-host-hunt-checks" as const,
      identity: this.deps.artifact.identity,
      artifactId: this.deps.artifact.artifactId,
      candidate,
      plan,
      planFile,
      receipts: Object.freeze(receipts),
    };
    const certificate: HuntValidationCertificate = Object.freeze({
      ...body,
      sha256: digest(certificateBody(body)),
    });
    this.deps.appendEvidence(
      JSON.stringify({
        kind: "hunt-check-certificate",
        artifactId: body.artifactId,
        planSHA256: plan.sha256,
        candidateSHA256: candidate.sha256,
        certificateSHA256: certificate.sha256,
        receipts: receipts.map((receipt) => ({ checkId: receipt.checkId, sha256: receipt.sha256 })),
      }),
    );
    this.#guard();
    this.#execution.assertPhysicalSettled();
    this.#certificates.add(certificate);
    return certificate;
  }
  assertCertificate(certificate: HuntValidationCertificate, candidate: HuntMergeCandidate): void {
    this.#guard();
    this.#plan.assert(certificate.plan);
    this.deps.assertCandidate(candidate);
    if (
      !this.#certificates.has(certificate) ||
      certificate.candidate !== candidate ||
      candidate !== this.#candidate ||
      certificate.identity !== this.deps.artifact.identity ||
      certificate.artifactId !== this.deps.artifact.artifactId ||
      certificate.plan !== this.#frozen ||
      certificate.planFile !== this.#planFile ||
      digest(certificateBody(certificate)) !== certificate.sha256
    )
      throw new Error("检查证书不是同原issuer/plan/candidate完整成功");
    if (this.#checkRoot === undefined) throw new Error("检查证书缺原purpose根");
    this.deps.assertCandidateCheck(this.#checkRoot);
    for (const receipt of certificate.receipts) this.#execution.assertReceipt(receipt);
    this.#execution.assertPhysicalSettled();
    if (this.#files.hasFailure)
      throw new Error("原检查FD失败不能采用证书", { cause: this.#files.failure });
  }
  async checkCertificate(
    certificate: HuntValidationCertificate,
    candidate: HuntMergeCandidate,
  ): Promise<void> {
    this.assertCertificate(certificate, candidate);
    await candidate.check();
    await this.#plan.verify(certificate.plan);
    await this.#files.verify(certificate.planFile);
    const dependencies = new Set<HuntCheckDependencyView>();
    for (const receipt of certificate.receipts) {
      if (receipt.dependencies !== null && !dependencies.has(receipt.dependencies)) {
        await (
          receipt.facts?.checker === "artifact" ? this.#artifactDependencies : this.#dependencies
        ).verify(receipt.dependencies, candidate);
        dependencies.add(receipt.dependencies);
      }
      for (const input of [...receipt.inputs, receipt.invocation, receipt.stdout, receipt.stderr])
        await this.#files.verify(input);
      this.assertCertificate(certificate, candidate);
    }
    await candidate.check();
    this.assertCertificate(certificate, candidate);
  }
  finish(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closing = Promise.resolve().then(async () => {
      await Promise.allSettled([...this.#pending]);
      await Promise.allSettled([this.#execution.drain(), this.#files.finish()]);
      this.#execution.assertPhysicalSettled();
      this.#files.assertSettled();
      const closed = await Promise.allSettled(
        [...this.#inputDirectories.values()].map(({ owner }) => owner.close()),
      );
      const errors = closed.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (errors.length !== 0) throw new AggregateError(errors, "原checker输入权限撤回未确认");
      this.assertPhysicalSettled();
    });
    return this.#closing;
  }
  assertPhysicalSettled(): void {
    if (this.#pending.size !== 0) throw new Error("原检查业务accepted Promise仍未确认settle");
    this.#execution.assertPhysicalSettled();
    this.#files.assertSettled();
    if (this.#closing !== undefined)
      for (const { owner } of this.#inputDirectories.values()) owner.assertClosed();
  }
}
