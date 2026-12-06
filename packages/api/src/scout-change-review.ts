import type {
  ChangeContent,
  HuntArtifact,
  HuntMergeCandidate,
  HuntMergeNode,
  HuntPublicationData,
  HuntTreeEntry,
  PreparedTaskChange,
  TaskChangeDelivery,
  TaskChangeStore,
} from "@codant/core/ant";

/** Original live capabilities provide historical bytes; a current workspace is never a substitute. */
export class ScoutChangeReview {
  readonly #entries = new Map<string, PreparedTaskChange>();
  #publication:
    | { identity: string; operationsSucceeded: Set<string>; retainedConfirmed: Set<string> }
    | undefined;
  #capture: Promise<void> | undefined;
  #candidate: HuntMergeCandidate | undefined;
  #pending = 0;
  constructor(
    private readonly store: TaskChangeStore | undefined,
    private readonly artifact: HuntArtifact,
    private readonly guard: () => void,
  ) {}
  capture(candidate: HuntMergeCandidate): Promise<void> {
    if (this.#candidate !== undefined && this.#candidate !== candidate)
      throw new Error("成果审查不能替换原候选。");
    this.#candidate = candidate;
    return (this.#capture ??= this.#retain(candidate));
  }
  async #retain(candidate: HuntMergeCandidate): Promise<void> {
    if (this.store === undefined) return;
    this.#pending++;
    try {
      this.guard();
      candidate.assertCurrent();
      if (!candidate.complete) {
        await this.artifact.append("change-review-unavailable", this.guard, {
          kind: "change-review-unavailable",
          version: 1,
          source: "host-change-review",
          artifactId: candidate.artifactId,
          candidateSHA256: candidate.sha256,
          status: candidate.status,
          reason: "候选未完整物化，无法签发准确after；原冲突图、输入及manifest保留。",
        });
        return;
      }
      const before = new Map(candidate.ours.entries.map((entry) => [entry.path, entry]));
      const after = new Map(candidate.nodes.map((node) => [node.path, node]));
      for (const path of candidate.changedPaths) {
        this.guard();
        candidate.assertCurrent();
        const left = before.get(path),
          right = after.get(path);
        const identity = candidate.identity;
        const prepared = await this.store.prepare(
          {
            identity: {
              taskId: identity.taskId,
              rootTaskId: identity.rootTaskId,
              agentId: identity.agentId,
              generation: identity.generation,
              turnId: null,
              callId: null,
              actionId: null,
              workspaceRoot: candidate.semanticRoot,
            },
            source: "candidate",
            path,
            operation:
              left === undefined
                ? "add"
                : right === undefined
                  ? "delete"
                  : left.type !== right.type
                    ? "type"
                    : left.sha256 === right.sha256 && left.mode !== right.mode
                      ? "mode"
                      : "modify",
            before: left === undefined ? null : this.#before(candidate, left),
            after: right === undefined ? null : this.#after(candidate, right),
            provenance: {
              artifactId: candidate.artifactId,
              candidateSHA256: candidate.sha256,
              baseSHA256: candidate.baseSHA256,
              oursSHA256: candidate.oursSHA256,
              theirsSHA256: candidate.theirsSHA256,
            },
          },
          () => {
            this.guard();
            candidate.assertCurrent();
          },
        );
        this.#entries.set(path, prepared);
        await this.store.confirm(prepared);
        await this.artifact.append("change-review", this.guard, {
          kind: "change-review",
          version: 1,
          source: "host-change-review",
          entryId: prepared.entryId,
          artifactId: candidate.artifactId,
          candidateSHA256: candidate.sha256,
          path,
          basis: "ours-to-candidate",
          complete: true,
        });
      }
    } finally {
      this.#pending--;
    }
  }
  #before(candidate: HuntMergeCandidate, entry: HuntTreeEntry): ChangeContent {
    if (entry.type === "file")
      return {
        kind: "file",
        bytes: entry.bytes,
        ...(entry.sha256 === null ? {} : { sha256: entry.sha256 }),
        mode: entry.mode,
        pump: (accept) => candidate.ours.pump(entry, accept),
      };
    const bytes =
      entry.type === "symlink" ? Buffer.from(entry.targetBytes ?? "", "base64") : Buffer.alloc(0);
    return {
      kind: entry.type,
      bytes: bytes.length,
      mode: entry.mode,
      pump: async (accept) => {
        await accept(bytes);
      },
    };
  }
  #after(candidate: HuntMergeCandidate, node: HuntMergeNode): ChangeContent {
    if (node.type === "directory")
      return { kind: "directory", bytes: 0, mode: node.mode, pump: async () => undefined };
    return {
      kind: node.type,
      bytes:
        node.type === "symlink"
          ? Buffer.from(node.materializedTargetBytes ?? "", "base64").length
          : node.bytes,
      ...(node.type === "file" && node.sha256 !== null ? { sha256: node.sha256 } : {}),
      mode: node.mode,
      pump: (accept) => candidate.pump(node, accept),
    };
  }
  async publication(candidate: HuntMergeCandidate, fact: HuntPublicationData): Promise<void> {
    if (this.store === undefined) return;
    if (
      candidate !== this.#candidate ||
      fact.candidateSHA256 !== candidate.sha256 ||
      fact.artifactId !== candidate.artifactId ||
      fact.taskId !== candidate.identity.taskId ||
      fact.rootTaskId !== candidate.identity.rootTaskId ||
      fact.agentId !== candidate.identity.agentId ||
      fact.generation !== candidate.identity.generation
    )
      throw new Error("发布审查引用不是同原候选/任务世代。");
    const identity = JSON.stringify([
      fact.publicationId,
      fact.actionId,
      fact.fingerprint,
      fact.checkPlanSHA256,
    ]);
    this.#publication ??= {
      identity,
      operationsSucceeded: new Set(),
      retainedConfirmed: new Set(),
    };
    if (this.#publication.identity !== identity)
      throw new Error("候选交付的原publication/action/fingerprint发生变化。");
    const { operationsSucceeded, retainedConfirmed } = this.#publication;
    const paths = fact.operation === undefined ? [...this.#entries.keys()] : [fact.operation.path];
    for (const path of paths) {
      const entry = this.#entries.get(path);
      if (entry === undefined) continue;
      let status: TaskChangeDelivery["status"];
      if (fact.phase === "planned") status = "prepared";
      else if (fact.phase === "operation-started") status = "started";
      else if (fact.phase === "operation-confirmed" && fact.outcome === "succeeded") {
        status = "confirmed";
        operationsSucceeded.add(path);
      } else if (
        fact.phase === "complete" &&
        fact.outcome === "succeeded" &&
        operationsSucceeded.has(path)
      )
        status = "confirmed";
      else if (fact.phase === "failed" || fact.phase === "unknown") {
        if (operationsSucceeded.has(path)) continue;
        status = "unknown";
      } else continue;
      if (retainedConfirmed.has(path)) continue;
      await this.store.recordDelivery(entry, {
        kind: "publication",
        target: "workspace",
        targetTaskId: null,
        publicationId: fact.publicationId,
        actionId: fact.actionId,
        fingerprint: fact.fingerprint,
        status,
        resourcesClosed: fact.resourcesClosed,
      });
      if (status === "confirmed" && fact.resourcesClosed) retainedConfirmed.add(path);
    }
  }
  async handoff(candidate: HuntMergeCandidate, delivery: TaskChangeDelivery): Promise<void> {
    if (this.store === undefined) return;
    if (
      candidate !== this.#candidate ||
      delivery.kind !== "handoff" ||
      delivery.target !== "parent"
    )
      throw new Error("父交接审查引用不是同原候选。");
    for (const entry of this.#entries.values()) await this.store.recordDelivery(entry, delivery);
  }
  async settle(): Promise<void> {
    await this.#capture?.catch(() => undefined);
  }
  assertSettled(): void {
    if (this.#pending !== 0) throw new Error("原候选审查附件尚在保存。");
  }
}
