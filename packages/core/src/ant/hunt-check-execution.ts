import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PheromoneBus } from "../bus/bus.js";
import type { ActionIdentity, ActionPermit, ActionReceipt } from "../bus/action-commands.js";
import { SandboxManager } from "../sandbox/manager.js";
import type { SandboxedExecResult } from "../sandbox/execute.js";
import { SandboxProcessOwner } from "../sandbox/sandbox-process-owner.js";
import {
  windowsCommandBrokerFailureSchema,
  type WindowsNativeFailureFact,
} from "../sandbox/windows-native-failure.js";
import type { NetworkAccess } from "../sandbox/network-access.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import type { ExecPolicyManager } from "../sandbox/policy-manager.js";
import type { HuntArtifact } from "./hunt-artifact.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { ApprovalHandler } from "./worker.js";
import { checkPermission, PERMISSION_MODES } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import type { WriteDomain } from "./write-domain.js";
import { refreshWriteDomain } from "./write-domain.js";
import type { WriteScopeRegistry } from "./write-scope.js";
import type { HuntCandidateCheckRoot, HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type { HuntCheckFiles, HuntCheckInput, HuntCheckReport } from "./hunt-check-files.js";
import type { FrozenHuntCheck, FrozenHuntCheckPlan, HuntCheckPlan } from "./hunt-check-plan.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";
import { readHuntCheckReport } from "./hunt-check-report.js";
import type { HuntCheckDependencies, HuntCheckDependencyView } from "./hunt-check-dependencies.js";
import type { HuntCheckerHost } from "./hunt-checker-host.js";
import { beginHuntCheckAction } from "./hunt-check-admission.js";
import type { NativeCheckerPermissions } from "../sandbox/native-launch.js";

export type HuntCheckReceipt = Readonly<{
  version: 1;
  source: "original-host-check";
  checkId: string;
  startedAt: string;
  finishedAt: string;
  dependencies: HuntCheckDependencyView | null;
  planSHA256: string;
  candidateSHA256: string;
  action: Readonly<ActionReceipt>;
  inputs: readonly HuntCheckInput[];
  runtime: FrozenHuntCheck["runtime"];
  invocation: HuntCheckInput;
  stdout: HuntCheckInput;
  stderr: HuntCheckInput;
  process: SandboxProcessOwner["snapshot"];
  facts: HuntCheckFacts | null;
  sha256: string;
}>;
const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
  );
};
const issued = new WeakSet<HuntCheckExecution>();
type CheckReadResources = Readonly<{
  root: HuntCandidateCheckRoot;
  workspaceRoot: string;
  plan: FrozenHuntCheckPlan;
  check: FrozenHuntCheck;
  invocation: HuntCheckInput;
  dependencies: HuntCheckDependencyView | null;
  roots: readonly string[];
}>;

/** Each actual Sandbox invocation retains its original Action, raw FD reports and process owner. */
export class HuntCheckExecution {
  readonly #owners = new Set<SandboxProcessOwner>();
  readonly #sandboxes = new Set<SandboxManager>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #receipts = new WeakMap<HuntCheckReceipt, HuntMergeCandidate>();
  #readResources: CheckReadResources | undefined;
  #failure: unknown;
  #failed = false;
  #fail(error: unknown): void {
    if (!this.#failed) this.#failure = error;
    this.#failed = true;
  }
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      artifact: HuntArtifact;
      execution: ExecutionLease;
      getMode: () => PermissionMode;
      policy: () => Promise<ExecPolicyManager>;
      approvalHandler?: ApprovalHandler;
      declaration: WriteDomain;
      writeScope: WriteScopeRegistry;
      network?: NetworkAccess;
      sandbox?: SandboxRuntime;
      files: HuntCheckFiles;
      plan: HuntCheckPlan;
      dependencies: HuntCheckDependencies;
      artifactDependencies: HuntCheckDependencies;
      createInputDirectory: (path: string) => Promise<void>;
      inputDirectories: (paths: readonly string[]) => NativeCheckerPermissions["checkerInputs"];
      checkerHost?: HuntCheckerHost;
      assertCurrent: () => void;
      assertCandidate: (candidate: HuntMergeCandidate) => void;
      assertCandidateCheck: (root: HuntCandidateCheckRoot) => void;
      appendEvidence: (text: string) => void;
      progress: () => void;
    },
  ) {
    issued.add(this);
  }
  #dependencyOwner(checker: FrozenHuntCheck["definition"]["checker"]): HuntCheckDependencies {
    return checker === "artifact" ? this.deps.artifactDependencies : this.deps.dependencies;
  }
  #readRecord(root: HuntCandidateCheckRoot): CheckReadResources {
    const record = this.#readResources;
    if (record === undefined || record.root !== root)
      throw new Error("固定checker读取资源已撤销或不属于同原candidate root");
    this.#guard(record.plan, root.candidate, root);
    if (!record.plan.checks.includes(record.check)) throw new Error("固定checker选择已变化");
    if (record.dependencies !== null)
      this.#dependencyOwner(record.check.definition.checker).assert(
        record.dependencies,
        root.candidate,
      );
    return record;
  }
  static readRoots(checker: HuntCheckExecution, root: HuntCandidateCheckRoot): readonly string[] {
    if (!issued.has(checker)) throw new Error("checker读取资源缺原执行issuer");
    return checker.#readRecord(root).roots;
  }
  static workspaceRoot(checker: HuntCheckExecution, root: HuntCandidateCheckRoot): string {
    if (!issued.has(checker)) throw new Error("checker物理根缺原执行issuer");
    return checker.#readRecord(root).workspaceRoot;
  }
  static windowsPermissions(
    checker: HuntCheckExecution,
    root: HuntCandidateCheckRoot,
  ): NativeCheckerPermissions {
    if (!issued.has(checker)) throw new Error("checker代码使用权缺原执行issuer");
    const record = checker.#readRecord(root);
    const host = checker.deps.checkerHost;
    return {
      checkerCode:
        host !== undefined && record.roots.some((path) => inside(host.root, path))
          ? host.originalWindowsCodeLease()
          : undefined,
      checkerInputs:
        record.check.definition.checker === "command"
          ? []
          : checker.deps.inputDirectories([record.workspaceRoot, dirname(record.invocation.path)]),
    };
  }
  static environment(
    checker: HuntCheckExecution,
    root: HuntCandidateCheckRoot,
    inherited: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv {
    if (!issued.has(checker)) throw new Error("checker环境缺原执行issuer");
    const record = checker.#readRecord(root);
    if (record.check.definition.checker === "command" && record.check.script === null)
      return inherited;
    let environment = Object.fromEntries(
      Object.entries(inherited).filter(
        ([name]) =>
          !/^(?:NODE_OPTIONS|NODE_PATH|NPM_CONFIG_NODE_OPTIONS|BUN_OPTIONS|BUN_BE_BUN)$/iu.test(
            name,
          ) && !/^(?:LD_|DYLD_)/iu.test(name),
      ),
    );
    if (record.check.script !== null && checker.deps.checkerHost !== undefined) {
      const key = Object.keys(environment).find((name) => name.toUpperCase() === "PATH");
      const originalPath = key === undefined ? undefined : environment[key];
      environment = {
        ...Object.fromEntries(
          Object.entries(environment).filter(([name]) => name.toUpperCase() !== "PATH"),
        ),
        PATH: [dirname(record.check.runtime.node.path), originalPath]
          .filter((part) => part !== undefined && part.length > 0)
          .join(delimiter),
      };
    }
    return environment;
  }
  #registerReadResources(
    plan: FrozenHuntCheckPlan,
    check: FrozenHuntCheck,
    root: HuntCandidateCheckRoot,
    invocation: HuntCheckInput,
    dependencies: HuntCheckDependencyView | null,
  ): CheckReadResources {
    this.#guard(plan, root.candidate, root);
    if (this.#readResources !== undefined) throw new Error("原checker资源仍在使用，不能换选择");
    const fixed = check.definition.checker !== "command" || check.script !== null;
    const roots = new Set<string>();
    if (fixed) {
      if (this.deps.checkerHost !== undefined) {
        this.deps.checkerHost.assertCurrent();
        roots.add(this.deps.checkerHost.root);
      } else {
        roots.add(check.runtime.node.path);
        roots.add(fileURLToPath(new URL("../../package.json", import.meta.url)));
        for (const adapter of check.runtime.adapter) roots.add(adapter.path);
        if (check.runtime.library !== null) {
          let modules: string | undefined;
          for (
            let path = dirname(check.runtime.library.package.path);
            dirname(path) !== path;
            path = dirname(path)
          ) {
            if (basename(path) === "node_modules" && modules === undefined) modules = path;
            if (basename(path) === ".pnpm") {
              modules = path;
              break;
            }
          }
          roots.add(modules ?? dirname(check.runtime.library.package.path));
        }
      }
    }
    if (check.runtime.executable !== null) roots.add(check.runtime.executable.path);
    if (check.script !== null) roots.add(dirname(check.script.npmPackage.path));
    if (check.definition.checker !== "command") roots.add(invocation.path);
    if (dependencies !== null) {
      this.#dependencyOwner(check.definition.checker).assert(dependencies, root.candidate);
      roots.add(dependencies.descriptor.resolutionRoot);
    }
    for (const path of roots)
      if (inside(path, root.executionRoot) || inside(path, root.semanticRoot))
        throw new Error("固定checker只读资源将吞入业务根，拒绝扩权");
    return (this.#readResources = Object.freeze({
      root,
      workspaceRoot: dependencies?.descriptor.resolutionRoot ?? root.executionRoot,
      plan,
      check,
      invocation,
      dependencies,
      roots: Object.freeze([...roots]),
    }));
  }
  #guard(
    plan: FrozenHuntCheckPlan,
    candidate: HuntMergeCandidate,
    root: HuntCandidateCheckRoot,
  ): void {
    this.deps.assertCurrent();
    if (this.#failed) throw this.#failure;
    this.deps.plan.assert(plan);
    this.deps.assertCandidate(candidate);
    this.deps.assertCandidateCheck(root);
    if (
      root.candidate !== candidate ||
      root.identity !== this.deps.artifact.identity ||
      root.artifactId !== this.deps.artifact.artifactId ||
      root.purpose !== "check" ||
      root.executionRoot !== candidate.candidateRoot ||
      root.sha256 !== candidate.sha256
    )
      throw new Error("检查执行根不是原候选purpose/issuer");
    root.assertCurrent();
    this.deps.network?.assertCurrent();
    refreshWriteDomain(this.deps.declaration);
  }
  #observe<T>(original: Promise<T>): Promise<T> {
    this.#pending.add(original);
    const settled = (): void => {
      this.#pending.delete(original);
      try {
        this.deps.progress();
      } catch (error) {
        this.#fail(error);
      }
    };
    void original.then(settled, (error: unknown) => {
      this.#fail(error);
      settled();
    });
    return original;
  }
  async #write(path: string, bytes: Buffer): Promise<HuntCheckInput> {
    if (bytes.length > 32 * 1024 * 1024) throw new Error("原检查调用超过完整文件预算");
    const report = await this.deps.files.createReport(path);
    for (let at = 0; at < bytes.length; at += 65536)
      await report.append(bytes.subarray(at, at + 65536));
    const original = report.close();
    await this.#observe(original);
    return (await this.deps.files.capture(path, undefined, false)).fact;
  }
  run(
    plan: FrozenHuntCheckPlan,
    check: FrozenHuntCheck,
    candidate: HuntMergeCandidate,
    root: HuntCandidateCheckRoot,
    directory: string,
  ): Promise<HuntCheckReceipt> {
    this.#guard(plan, candidate, root);
    if (!plan.checks.includes(check)) throw new Error("checker不是原冻结plan中的同选择");
    const original = this.#run(plan, check, candidate, root, directory);
    return this.#observe(original);
  }
  async #run(
    plan: FrozenHuntCheckPlan,
    check: FrozenHuntCheck,
    candidate: HuntMergeCandidate,
    root: HuntCandidateCheckRoot,
    directory: string,
  ): Promise<HuntCheckReceipt> {
    const startedAt = new Date().toISOString();
    if (
      !inside(this.deps.artifact.dir, directory) ||
      directory === this.deps.artifact.dir ||
      inside(candidate.candidateRoot, directory)
    )
      throw new Error("原host检查报告根越界");
    await this.deps.plan.verify(plan);
    await candidate.check();
    this.#guard(plan, candidate, root);
    const dependencies =
      check.definition.checker !== "command"
        ? await this.#dependencyOwner(check.definition.checker).prepare(
            plan,
            check,
            candidate,
            join(
              directory,
              check.definition.checker === "artifact"
                ? "candidate-resolution"
                : "dependency-resolution",
            ),
          )
        : null;
    const inputs: HuntCheckInput[] = [];
    for (const path of check.inputPaths) {
      const target = resolve(candidate.candidateRoot, path);
      if (!inside(candidate.candidateRoot, target)) throw new Error("原检查输入越界");
      inputs.push((await this.deps.files.capture(target, undefined, false)).fact);
      this.#guard(plan, candidate, root);
    }
    if (check.script !== null) {
      const captured = await this.deps.files.capture(
        resolve(candidate.candidateRoot, "package.json"),
      );
      if (captured.bytes === undefined || captured.fact.kind !== "file")
        throw new Error("原npm脚本缺候选package.json");
      const pkg: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(captured.bytes),
      );
      if (
        pkg === null ||
        typeof pkg !== "object" ||
        !("scripts" in pkg) ||
        pkg.scripts === null ||
        typeof pkg.scripts !== "object"
      )
        throw new Error("候选npm scripts未确认");
      const body = Reflect.get(pkg.scripts, check.script.name),
        pre = Reflect.get(pkg.scripts, `pre${check.script.name}`) ?? null,
        post = Reflect.get(pkg.scripts, `post${check.script.name}`) ?? null;
      if (body !== check.script.body || pre !== check.script.pre || post !== check.script.post)
        throw new Error("选定npm/pre/post脚本在Worker后变化，原check receipt不能使用新的执行体");
      inputs.push(captured.fact);
    }
    const ordinary = check.definition.checker === "command";
    const writing =
      ordinary &&
      check.definition.checker === "command" &&
      check.definition.output_paths.length > 0;
    if (writing && this.deps.declaration.kind !== "workspace")
      throw new Error("普通命令检查需要原workspace声明；不扩子任务确切文件/只读权限");
    const key = randomBytes(32),
      nonce = randomBytes(32).toString("hex"),
      prefix = `${check.definition.id}.${randomUUID()}`;
    const invocationDirectory = ordinary ? directory : join(directory, `${prefix}.input`);
    if (!ordinary) await this.deps.createInputDirectory(invocationDirectory);
    const invocation = await this.#write(
      join(invocationDirectory, `${prefix}.invocation.json`),
      Buffer.from(
        JSON.stringify({
          version: 1,
          plan,
          candidate: { sha256: candidate.sha256, root: candidate.candidateRoot },
          checkId: check.definition.id,
          inputs,
          dependencies: dependencies?.descriptor ?? null,
        }),
        "utf8",
      ),
    );
    const stdin = ordinary
      ? undefined
      : JSON.stringify({
          key: key.toString("hex"),
          nonce,
          path: invocation.path,
          sha256: invocation.sha256,
          checkId: check.definition.id,
        });
    const command = check.command;
    const mode = this.deps.getMode();
    const identity: ActionIdentity = {
      actionId: randomUUID(),
      agentId: plan.identity.agentId,
      generation: plan.identity.generation,
      fingerprint: digest([
        "hunt-check-v1",
        plan.sha256,
        candidate.sha256,
        root.rootVersion,
        check,
        inputs,
        dependencies?.descriptor.sha256 ?? null,
        invocation,
        mode,
        this.deps.network?.ownerId,
        this.deps.network?.policyId,
      ]),
    };
    const display =
      typeof command === "string" ? command : command.map((part) => JSON.stringify(part)).join(" ");
    const policy = await this.deps.policy();
    this.#guard(plan, candidate, root);
    const verdict =
      typeof command === "string"
        ? policy.checkCommand(command, mode)
        : policy.checkArgv(command, mode);
    const permission = checkPermission(mode, "bash", display);
    if (verdict.decision === "forbidden" || permission === "deny")
      throw new Error(`检查未执行：${verdict.reason || "原权限模式禁止执行"}`);
    let permit: ActionPermit = { kind: "policy" };
    const assertAdmission = (): void => {
      this.#guard(plan, candidate, root);
      const current = this.deps.getMode();
      const currentVerdict =
        typeof command === "string"
          ? policy.checkCommand(command, current)
          : policy.checkArgv(command, current);
      const currentPermission = checkPermission(current, "bash", display);
      if (
        PERMISSION_MODES.indexOf(current) < PERMISSION_MODES.indexOf(mode) ||
        currentPermission === "deny" ||
        currentVerdict.decision === "forbidden" ||
        (permit.kind !== "approval" &&
          (currentPermission === "ask" ||
            currentVerdict.requiresApproval === true ||
            currentVerdict.decision === "prompt"))
      )
        throw new Error("检查权限在原准入后降低或需新审批，未派发并保留成果");
    };
    if (
      permission === "ask" ||
      verdict.requiresApproval === true ||
      verdict.decision === "prompt"
    ) {
      const handler = this.deps.approvalHandler;
      if (handler === undefined) throw new Error("实际检查需要原审批处理者，未执行");
      const approvalId = randomUUID(),
        decision = await handler({
          approvalId,
          tool: "bash",
          path: display,
          preview: `固定检查 ${check.definition.id}，plan ${plan.sha256}，candidate ${candidate.sha256}`,
          execution: {
            ...identity,
            taskId: plan.identity.taskId,
            signal: this.deps.execution.signal,
          },
        });
      this.#guard(plan, candidate, root);
      if (decision !== "approved" && decision !== "approved_for_session") {
        this.deps.execution.recordApprovalDenied();
        throw new Error("实际检查审批拒绝/中止，保留成果");
      }
      permit = { kind: "approval", approvalId };
      assertAdmission();
    }
    await beginHuntCheckAction({
      bus: this.deps.bus,
      taskId: plan.identity.taskId,
      identity,
      permit,
      signal: this.deps.execution.signal,
      resourceWaitMs: ordinary ? 0 : check.definition.timeout_ms,
      verify: async () => {
        await this.deps.plan.verify(plan);
        await candidate.check();
        this.#guard(plan, candidate, root);
        if (dependencies !== null)
          await this.#dependencyOwner(check.definition.checker).verify(dependencies, candidate);
        assertAdmission();
      },
    });
    let result: SandboxedExecResult | undefined, owner: SandboxProcessOwner | undefined;
    let stdoutReport: HuntCheckReport | undefined,
      stderrReport: HuntCheckReport | undefined,
      outcome: ActionReceipt["outcome"] = "notDispatched";
    let process: ActionReceipt["process"],
      failure: unknown,
      failed = false,
      receipt: HuntCheckReceipt | undefined,
      windowsFailure: WindowsNativeFailureFact | undefined,
      rawFacts: { stdout: HuntCheckInput; stderr: HuntCheckInput } | undefined;
    try {
      stdoutReport = await this.deps.files.createReport(join(directory, `${prefix}.stdout.raw`));
      stderrReport = await this.deps.files.createReport(join(directory, `${prefix}.stderr.raw`));
      const reports = { stdout: stdoutReport, stderr: stderrReport };
      const assertAction = (): void => {
        this.#guard(plan, candidate, root);
        this.deps.bus.assertAction(plan.identity.taskId, identity);
      };
      owner = new SandboxProcessOwner({
        assertCurrent: assertAction,
        rawSink: (channel, raw) => reports[channel].append(raw),
        progress: this.deps.progress,
      });
      this.#owners.add(owner);
      const readResources = this.#registerReadResources(
        plan,
        check,
        root,
        invocation,
        dependencies,
      );
      const sandbox = new SandboxManager({
        workspaceRoot: readResources.workspaceRoot,
        ...(this.deps.sandbox ? { runtime: this.deps.sandbox } : {}),
        identity: () => ({
          taskId: plan.identity.taskId,
          agentId: plan.identity.agentId,
          generation: plan.identity.generation,
        }),
        executionScope: {
          root,
          checker: this,
          assert: () => {
            this.#guard(plan, candidate, root);
            if (this.#readResources !== readResources)
              throw new Error("原checker读取资源生命周期已撤销");
          },
        },
        ...(this.deps.network
          ? {
              networkIdentity: {
                ownerId: this.deps.network.ownerId,
                policyId: this.deps.network.policyId,
              },
            }
          : {}),
      });
      this.#sandboxes.add(sandbox);
      const beforeSpawn = (): void => {
        assertAction();
        assertAdmission();
        if (
          sandbox.execute !== SandboxManager.prototype.execute ||
          sandbox.workspaceRoot !== readResources.workspaceRoot
        )
          throw new Error("原固定Sandbox/check根在派发前变化");
        if (writing) {
          const conflict = this.deps.writeScope.acquireTargets(
            plan.identity.taskId,
            plan.identity.generation,
            [this.deps.declaration],
            [],
            true,
            undefined,
            [],
            this.deps.declaration.root,
          );
          if (conflict !== undefined)
            throw new Error(`原检查scope被 ${conflict.taskId} 占用，未派发`);
        }
        this.deps.execution.recordEffect("command", identity.actionId);
      };
      try {
        result = await this.#observe(
          sandbox.execute(command, {
            mode: writing ? "workspace-write" : "read-only",
            cwd: readResources.workspaceRoot,
            timeoutMs: check.definition.timeout_ms,
            signal: this.deps.execution.signal,
            beforeSpawn,
            ownedProcess: owner,
            ...(this.deps.network === undefined ? {} : { network: this.deps.network.binding }),
            ...(stdin === undefined
              ? {}
              : { hookInput: { stdin, event: "hunt-check", sessionId: plan.identity.rootTaskId } }),
          }),
        );
        const diagnostic = windowsCommandBrokerFailureSchema.safeParse(result.windowsFailure);
        if (diagnostic.success) windowsFailure = diagnostic.data;
      } finally {
        sandbox.dispose();
        await this.#observe(sandbox.drain());
      }
      await this.#observe(owner.drain());
      owner.assertSettled();
      outcome = result.outcome;
      process = {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        denied: result.denied,
        assemblyFailure: result.assemblyFailure,
      };
      const outClose = stdoutReport.close(),
        errClose = stderrReport.close();
      await this.#observe(Promise.all([outClose, errClose]));
      const out = await this.deps.files.capture((await outClose).path),
        err = await this.deps.files.capture((await errClose).path, undefined, false);
      rawFacts = { stdout: out.fact, stderr: err.fact };
      if (
        result.outcome !== "succeeded" ||
        result.exitCode !== 0 ||
        result.isError ||
        owner.hasFailure ||
        this.deps.network?.snapshot.unconfirmedResources === true
      ) {
        const suffix = windowsFailure
          ? ` [${windowsFailure.stage}/${windowsFailure.code}]`
          : result.assemblyFailure
            ? "（未收到目标进程启动回执）"
            : "";
        throw new Error(`实际沙箱检查失败/unknown或原资源业务失败${suffix}`, {
          cause: owner.failure,
        });
      }
      if (
        !ordinary &&
        (!owner.snapshot.inputAccepted ||
          !owner.snapshot.inputCallbackSettled ||
          owner.snapshot.inputSHA256 !==
            createHash("sha256")
              .update(stdin ?? "")
              .digest("hex"))
      )
        throw new Error("实际checker原stdin输入未确认");
      if (out.bytes === undefined) throw new Error("原完整stdout FD字节未返回");
      const facts = ordinary
        ? null
        : readHuntCheckReport(out.bytes, key, {
            nonce,
            plan,
            candidate,
            check,
            inputs,
            invocation,
            dependencies,
          });
      const verified = [...inputs];
      for (const actual of facts?.actualInputs ?? []) {
        const allowed = [
          dependencies?.descriptor.resolutionRoot ?? candidate.candidateRoot,
          ...(check.runtime.library === null ? [] : [dirname(check.runtime.library.entry.path)]),
        ];
        if (!allowed.some((base) => inside(base, actual.path)))
          throw new Error("checker实际读取原来源/范围外输入");
        if (dependencies !== null && inside(dependencies.descriptor.resolutionRoot, actual.path)) {
          const descriptor = dependencies.descriptor,
            mirror = descriptor.mirror.find((input) => input.path === actual.path),
            route = descriptor.routes.find((input) => input.viewPath === actual.path),
            source =
              route === undefined
                ? undefined
                : (route.kind === "candidate"
                    ? descriptor.candidateInputs
                    : descriptor.inputs
                  ).find((input) => input.path === route.sourcePath);
          if (
            mirror?.kind !== "file" ||
            mirror.version !== actual.version ||
            mirror.bytes !== actual.bytes ||
            mirror.sha256 !== actual.sha256 ||
            route?.type !== "file" ||
            source?.kind !== "file" ||
            source.bytes !== mirror.bytes ||
            source.sha256 !== mirror.sha256
          )
            throw new Error("checker物理输入缺同原mirror/精确来源事实");
        }
        const fact = (await this.deps.files.capture(actual.path, undefined, false)).fact;
        if (
          fact.kind !== "file" ||
          fact.sha256 !== actual.sha256 ||
          fact.version !== actual.version ||
          fact.bytes !== actual.bytes
        )
          throw new Error("checker实际输入原版本不符");
        verified.push(fact);
      }
      for (const input of verified) await this.deps.files.verify(input);
      await this.deps.plan.verify(plan);
      await candidate.check();
      this.#guard(plan, candidate, root);
      if (dependencies !== null)
        await this.#dependencyOwner(check.definition.checker).verify(dependencies, candidate);
      const action: ActionReceipt = { ...identity, outcome: "succeeded", process };
      const body = {
        version: 1 as const,
        source: "original-host-check" as const,
        checkId: check.definition.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        dependencies,
        planSHA256: plan.sha256,
        candidateSHA256: candidate.sha256,
        action: Object.freeze(action),
        inputs: Object.freeze(verified),
        runtime: check.runtime,
        invocation,
        stdout: out.fact,
        stderr: err.fact,
        process: owner.snapshot,
        facts,
      };
      receipt = Object.freeze({ ...body, sha256: digest(body) });
      this.deps.appendEvidence(
        JSON.stringify({
          kind: "hunt-check-receipt",
          artifactId: plan.artifactId,
          checkId: receipt.checkId,
          planSHA256: plan.sha256,
          candidateSHA256: candidate.sha256,
          receiptSHA256: receipt.sha256,
          action: receipt.action,
          stdout: receipt.stdout,
          stderr: receipt.stderr,
          facts:
            facts === null
              ? "ordinary command facts only"
              : { checker: facts.checker, counts: facts.counts },
        }),
      );
      this.#guard(plan, candidate, root);
      this.#receipts.set(receipt, candidate);
    } catch (error) {
      failed = true;
      failure = error;
      this.#fail(error);
      if (result !== undefined && result.outcome !== "unknown") {
        try {
          owner?.assertSettled();
          outcome = "failed";
        } catch {
          outcome = "unknown";
        }
      } else if (owner !== undefined && owner.snapshot.childRecorded) outcome = "unknown";
      this.deps.appendEvidence(
        JSON.stringify({
          kind: "hunt-check-failed",
          checkId: check.definition.id,
          planSHA256: plan.sha256,
          candidateSHA256: candidate.sha256,
          actionId: identity.actionId,
          outcome,
          startedAt,
          finishedAt: new Date().toISOString(),
          dependencySHA256: dependencies?.descriptor.sha256 ?? null,
          ...(rawFacts === undefined ? {} : { rawFacts }),
          ...(windowsFailure === undefined ? {} : { windowsFailure }),
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      this.#readResources = undefined;
      this.deps.execution.recordEffectOutcome(
        identity.actionId,
        outcome === "notDispatched" ? "failed" : outcome,
      );
      this.deps.bus.settleAction(plan.identity.taskId, {
        ...identity,
        outcome,
        ...(process === undefined ? {} : { process }),
        ...(outcome === "unknown"
          ? {
              message:
                "Original check result/resources unknown; preserve isolation, never auto retry",
            }
          : {}),
      });
    }
    if (failed) throw failure;
    if (receipt === undefined) throw new Error("真实检查没有完整宿主回执");
    return receipt;
  }
  #receiptCandidate(receipt: HuntCheckReceipt): HuntMergeCandidate {
    const original = this.#receipts.get(receipt);
    if (original === undefined || original.sha256 !== receipt.candidateSHA256)
      throw new Error("检查回执缺原候选issuer");
    return original;
  }
  assertReceipt(receipt: HuntCheckReceipt): void {
    this.deps.assertCurrent();
    if (this.#failed) throw this.#failure;
    this.deps.assertCandidate(this.#receiptCandidate(receipt));
    if (!this.#receipts.has(receipt) || receipt.action.outcome !== "succeeded")
      throw new Error("checker回执不是同原producer已完成事实");
    const { sha256, ...body } = receipt;
    if (digest(body) !== sha256) throw new Error("原checker回执被修改");
    if (receipt.dependencies !== null)
      this.#dependencyOwner(receipt.facts?.checker ?? "command").assert(
        receipt.dependencies,
        this.#receiptCandidate(receipt),
      );
    for (const owner of this.#owners) owner.assertSettled();
    for (const sandbox of this.#sandboxes) sandbox.assertSettled();
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.#pending]);
    await Promise.allSettled([...this.#sandboxes].map((sandbox) => sandbox.drain()));
    await Promise.allSettled([...this.#owners].map((owner) => owner.drain()));
    this.assertPhysicalSettled();
  }
  assertPhysicalSettled(): void {
    if (this.#pending.size !== 0) throw new Error("原检查accepted Promise未settle");
    if (this.#readResources !== undefined) throw new Error("原checker读取资源尚未撤销");
    for (const owner of this.#owners) owner.assertSettled();
    for (const sandbox of this.#sandboxes) sandbox.assertSettled();
  }
}
