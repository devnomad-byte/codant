import { resolve } from "node:path";
import type { PheromoneBus } from "../bus/bus.js";
import { constrainPermissionMode } from "./permission.js";
import type { PermissionMode } from "./permission.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { HuntExecutionNamespace } from "./hunt-execution-namespace.js";
import type { WorkerDeps } from "./worker-types.js";
import { SandboxManager } from "../sandbox/manager.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import type { ExecutionLease } from "./execution-lease.js";
import { collectGitInfo } from "./git-info.js";
import { GitReadError } from "./git-read.js";
import { gitWorkspaceContext } from "../context/git-context.js";
import type { GitWorkspaceContext } from "../context/git-context.js";
import type { ToolReadOwner } from "./tool-read.js";

export type WorkerExecutionScope = Readonly<{
  execution: HuntExecutionRoot;
  preflight: () => Promise<HuntExecutionNamespace>;
  assert: (witness: HuntExecutionNamespace) => void;
  invalidate: () => void;
}>;

/** The Worker retains the original host capability for admission and every model/tool dispatch. */
export class WorkerExecutionRoot {
  readonly root: HuntExecutionRoot | undefined;
  readonly scope: WorkerExecutionScope | undefined;
  readonly #namespace: WorkerDeps["huntExecutionNamespace"];
  readonly #workspaceRoot: string;
  readonly #semanticRoot: string;
  readonly #dataDirectory: string | undefined;
  readonly #gitMetadataPolicy: WorkerDeps["gitMetadataPolicy"];
  readonly #assertOriginal: WorkerDeps["assertHuntExecutionRoot"];
  constructor(
    original: Pick<
      WorkerDeps,
      | "workspaceRoot"
      | "semanticWorkspaceRoot"
      | "skillsDataDirectory"
      | "gitMetadataPolicy"
      | "huntExecutionRoot"
      | "assertHuntExecutionRoot"
      | "huntExecutionNamespace"
    >,
    private readonly agentId: string,
  ) {
    this.root = original.huntExecutionRoot;
    this.#workspaceRoot = original.workspaceRoot;
    this.#semanticRoot = original.semanticWorkspaceRoot ?? original.workspaceRoot;
    this.#dataDirectory = original.skillsDataDirectory;
    this.#gitMetadataPolicy = original.gitMetadataPolicy;
    this.#assertOriginal = original.assertHuntExecutionRoot;
    this.#namespace = original.huntExecutionNamespace;
    if ((this.root === undefined) !== (original.assertHuntExecutionRoot === undefined))
      throw new Error("隔离Worker缺同原执行根issuer校验，不能开始执行");
    this.assertCurrent();
    if (this.root !== undefined && this.#namespace === undefined)
      throw new Error("原Hunt Worker缺same Snapshot namespace issuer");
    this.scope = this.root === undefined ? undefined : this.#scope(this.root);
  }

  #scope(root: HuntExecutionRoot): WorkerExecutionScope {
    const namespace = this.#namespace;
    if (namespace === undefined) throw new Error("原Hunt Worker缺same Snapshot namespace issuer");
    return Object.freeze({
      execution: root,
      preflight: async () => {
        this.assertRoot(root);
        const witness = await namespace.preflight(root);
        this.assertRoot(root);
        if (witness.execution !== root) throw new Error("namespace准入返回另一执行根");
        namespace.assert(witness);
        return witness;
      },
      assert: (witness: HuntExecutionNamespace) => {
        this.assertRoot(root);
        if (witness.execution !== root) throw new Error("namespace不属于原Worker隔离根");
        namespace.assert(witness);
      },
      invalidate: () => namespace.invalidate(root),
    });
  }

  /** Every model/tool/hook borrows the cap from this exact original task root. */
  permissionMode(bus: PheromoneBus, live: PermissionMode, taskId?: string): PermissionMode {
    return taskId === undefined
      ? live
      : constrainPermissionMode(live, bus.permissionCeilingForTask(taskId));
  }

  assertCurrent(): void {
    if (this.root !== undefined) this.assertRoot(this.root);
  }

  sandbox(
    runtime: SandboxRuntime | undefined,
    execution: () => ExecutionLease | undefined,
    network: WorkerDeps["network"],
  ): SandboxManager {
    return new SandboxManager({
      ...(runtime ? { runtime } : {}),
      identity: () => {
        const lease = execution();
        return lease
          ? { taskId: lease.taskId, agentId: this.agentId, generation: lease.generation }
          : undefined;
      },
      ...(network
        ? { networkIdentity: { ownerId: network.ownerId, policyId: network.policyId } }
        : {}),
      workspaceRoot: this.#workspaceRoot,
      ...(this.root
        ? { executionScope: { root: this.root, assert: () => this.assertCurrent() } }
        : {}),
    });
  }

  async gitContext(
    consumer: object,
    resources: ToolReadOwner,
    signal: AbortSignal | undefined,
    caste: string,
    assertOwner: () => void,
    sandbox: () => SandboxManager,
    onUnavailable?: () => void,
  ): Promise<GitWorkspaceContext | undefined> {
    if (caste === "scout") return undefined;
    const assertCurrent = (): void => {
      resources.assertSettled(consumer);
      assertOwner();
      signal?.throwIfAborted();
    };
    try {
      const info = await collectGitInfo(
        {
          sandbox,
          workspaceRoot: this.#workspaceRoot,
          dataDirectory: this.#dataDirectory,
          gitMetadataPolicy: this.#gitMetadataPolicy,
          signal,
          assertCurrent,
        },
        onUnavailable,
      );
      assertCurrent();
      return info === undefined ? undefined : gitWorkspaceContext(info);
    } catch (error) {
      if (error instanceof GitReadError && error.readFailure.kind === "unconfirmed")
        resources.capture(consumer, error.readFailure);
      throw error;
    }
  }

  assertRoot(root: HuntExecutionRoot): void {
    if (
      root !== this.root ||
      this.#assertOriginal === undefined ||
      root.identity.agentId !== this.agentId ||
      resolve(root.executionRoot) !== resolve(this.#workspaceRoot) ||
      resolve(root.semanticRoot) !== resolve(this.#semanticRoot)
    )
      throw new Error("Worker与原Snapshot隔离执行根或语义项目不符");
    this.#assertOriginal(root);
    root.assertCurrent();
  }
}
