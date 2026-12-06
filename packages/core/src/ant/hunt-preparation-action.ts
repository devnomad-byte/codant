import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";

import type { PheromoneBus } from "../bus/bus.js";
import type { ActionIdentity, ActionPermit } from "../bus/action-commands.js";
import { filesystemPathKey } from "../platform.js";
import type { HuntArtifact } from "./hunt-artifact.js";
import type { ExecutionLease } from "./execution-lease.js";

/** Existing execution authority surrounds this artifact's host preparation; it grants no publication. */
export class HuntPreparationAction {
  #identity: Readonly<ActionIdentity> | undefined;
  #failure: unknown;
  #settled = false;
  #unknown = false;
  #root: string | undefined;
  #rootEntity: { dev: bigint; ino: bigint; uid: bigint; mode: bigint } | undefined;
  constructor(
    private readonly deps: {
      bus: PheromoneBus;
      execution: ExecutionLease;
      artifact: HuntArtifact;
      permit: ActionPermit;
      phase?: "candidate" | "predecessor";
    },
  ) {
    this.assertFor(deps.artifact, deps.execution.signal);
  }

  assertFor(artifact: HuntArtifact, signal: AbortSignal): void {
    if (artifact !== this.deps.artifact || signal !== this.deps.execution.signal)
      throw new Error("隔离准备动作缺同原工件和执行signal");
    const original = artifact.identity;
    this.deps.execution.assertFor(
      this.deps.bus,
      original.taskId,
      original.agentId,
      original.generation,
    );
  }

  assertPhase(phase: "candidate" | "predecessor"): void {
    this.assertFor(this.deps.artifact, this.deps.execution.signal);
    if (this.deps.phase !== phase)
      throw new Error("host preparation phase cannot substitute another action");
  }

  begin(
    baselineSHA256: string,
    stageGraphSHA256: string | null,
    predecessor?: Readonly<{
      taskId: string;
      artifactId: string;
      manifestSHA256: string;
      baseSHA256: string;
      candidateSHA256: string;
    }>,
  ): void {
    this.assertFor(this.deps.artifact, this.deps.execution.signal);
    if (
      this.#identity !== undefined ||
      this.#settled ||
      !/^[a-f0-9]{64}$/u.test(baselineSHA256) ||
      (stageGraphSHA256 !== null && !/^[a-f0-9]{64}$/u.test(stageGraphSHA256))
    )
      throw new Error("原隔离准备动作不得重派或使用未完成基线");
    if (this.deps.phase === "predecessor") {
      if (
        predecessor === undefined ||
        [predecessor.manifestSHA256, predecessor.baseSHA256, predecessor.candidateSHA256].some(
          (value) => !/^[a-f0-9]{64}$/u.test(value),
        )
      )
        throw new Error("predecessor action lacks authenticated historical fingerprints");
    } else if (predecessor !== undefined)
      throw new Error("historical input cannot use a normal preparation action");
    const artifact = this.deps.artifact;
    this.#root = realpathSync.native(artifact.dir);
    if (filesystemPathKey(this.#root) !== filesystemPathKey(artifact.dir))
      throw new Error("隔离准备工件真实根发生变化");
    const facts = lstatSync(this.#root, { bigint: true });
    if (!facts.isDirectory() || facts.isSymbolicLink())
      throw new Error("原工件动作范围不是安全目录");
    this.#rootEntity = {
      dev: facts.dev,
      ino: facts.ino,
      uid: facts.uid,
      mode: facts.mode,
    };
    const original = artifact.identity;
    const identity = Object.freeze({
      actionId: randomUUID(),
      agentId: original.agentId,
      generation: original.generation,
      fingerprint: createHash("sha256")
        .update(
          JSON.stringify({
            taskId: original.taskId,
            generation: original.generation,
            artifactId: artifact.artifactId,
            artifactRoot: this.#root,
            baselineSHA256,
            stageGraphSHA256,
            kind:
              this.deps.phase === "predecessor"
                ? "hunt-predecessor"
                : this.deps.phase === "candidate"
                  ? "hunt-candidate"
                  : "hunt-isolation",
            ...(predecessor === undefined ? {} : { predecessor }),
          }),
        )
        .digest("hex"),
    });
    this.deps.bus.beginAction(
      original.taskId,
      {
        ...identity,
        kind: "merge",
        resources: [{ kind: "path", key: filesystemPathKey(this.#root), scope: "tree" }],
      },
      this.deps.permit,
    );
    this.#identity = identity;
  }

  assertCurrent(): void {
    this.assertFor(this.deps.artifact, this.deps.execution.signal);
    if (this.#identity === undefined || this.#settled || this.#unknown)
      throw new Error("原隔离准备动作不存在或已撤准入", {
        cause: this.#failure,
      });
    const root = this.#root,
      before = this.#rootEntity;
    const current = lstatSync(this.deps.artifact.dir, { bigint: true });
    if (
      root === undefined ||
      before === undefined ||
      current.isSymbolicLink() ||
      !current.isDirectory() ||
      before.dev !== current.dev ||
      before.ino !== current.ino ||
      before.uid !== current.uid ||
      before.mode !== current.mode ||
      filesystemPathKey(realpathSync.native(this.deps.artifact.dir)) !== filesystemPathKey(root)
    )
      throw new Error("原隔离准备工件真实根已变化");
    this.deps.bus.assertAction(this.deps.artifact.identity.taskId, this.#identity);
  }

  /** Confirmation is supplied by original process/FD owners, not exit/kill or a second close. */
  settle(outcome: "succeeded" | "failed", resourcesConfirmed: boolean, error?: unknown): void {
    if (this.#identity === undefined || this.#settled) return;
    this.#failure ??= error;
    const actual = resourcesConfirmed ? outcome : "unknown";
    this.deps.bus.settleAction(this.deps.artifact.identity.taskId, {
      ...this.#identity,
      outcome: actual,
      ...(actual === "succeeded"
        ? {}
        : {
            message:
              actual === "unknown"
                ? "原隔离准备资源关闭未确认；同动作与完整工件保留"
                : "隔离准备失败；原基线与部分工件保留",
          }),
    });
    this.#unknown = actual === "unknown";
    this.#settled = actual !== "unknown";
  }
}
