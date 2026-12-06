import type { HuntArtifactInventory, HuntArtifactInventoryRow } from "./hunt-artifact-inventory.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import { DAILY_PROTOCOL_VERSION, HUNT_PROTOCOL_VERSION } from "./protocol.js";
import {
  HUNT_ARTIFACT_METHODS,
  taskArtifactListParamsSchema,
  taskArtifactListResponseSchema,
  taskArtifactReadParamsSchema,
  taskArtifactReadResponseSchema,
} from "./hunt-artifact-protocol.js";
import type { TaskArtifactListResponse } from "./hunt-artifact-protocol.js";
import { TaskQueryError } from "./task-query-source.js";

interface HuntArtifactDependencies {
  readonly artifactInventory: Pick<HuntArtifactInventory, "list" | "read"> | undefined;
  readonly protocolVersion: string;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}

/** Exact identities and bounded observations; the original bytes stay reachable by entryId. */
function metadata(row: HuntArtifactInventoryRow): Record<string, unknown> {
  const origin = row.binding.origin;
  const publication = row.publications.reduce(
    (totals, value) => ({
      count: totals.count + 1,
      unknown: totals.unknown + Number(value.unknown),
      resourcesUnclosed: totals.resourcesUnclosed + Number(!value.resourcesClosed),
      confirmedOperations: totals.confirmedOperations + value.confirmedOperations,
      pendingOperations: totals.pendingOperations + value.pendingOperations,
    }),
    { count: 0, unknown: 0, resourcesUnclosed: 0, confirmedOperations: 0, pendingOperations: 0 },
  );
  return {
    id: row.id,
    category: row.category,
    kind: row.kind,
    status: row.status,
    phase: row.phase,
    headerPresent: row.header !== undefined,
    pathVersion: row.pathVersion,
    ...(row.manifest === undefined
      ? {}
      : {
          manifest: {
            version: row.manifest.version,
            bytes: row.manifest.bytes,
            sha256: row.manifest.sha256,
            records: row.manifest.records,
            incompleteTail: row.manifest.incompleteTail,
          },
        }),
    binding: {
      bound: row.binding.bound,
      closeConfirmed: row.binding.closeConfirmed,
      manifestConfirmed: row.binding.manifestConfirmed,
      ...(row.binding.evidencePosition === undefined
        ? {}
        : { evidencePosition: row.binding.evidencePosition }),
      ...(origin === undefined
        ? {}
        : {
            origin: {
              taskId: origin.taskId,
              rootTaskId: origin.rootTaskId,
              parentTaskId: origin.parentTaskId,
              agentId: origin.agentId,
              generation: origin.generation,
              artifactId: origin.artifactId,
            },
          }),
    },
    ...(row.candidate === undefined
      ? {}
      : {
          candidate: {
            status: row.candidate.status,
            complete: row.candidate.complete,
            conflicts: row.candidate.conflicts,
            graph: {
              bytes: row.candidate.graph.bytes,
              sha256: row.candidate.graph.sha256,
              mode: row.candidate.graph.mode,
            },
          },
        }),
    versions: { ...row.versions },
    publications: publication,
    reasonCount: row.reasons.length,
    evidence: row.evidence,
    resourceObservation: row.resourceObservation,
    raw: { method: "task/artifactRead", entryId: row.id },
  };
}

/** Transport observation owns only its original read; it never cancels or resumes a task. */
export class HuntArtifactRequests {
  readonly #observations = new Set<AbortController>();
  #disposed = false;
  constructor(private readonly deps: HuntArtifactDependencies) {}

  get supported(): boolean {
    const inventory = this.deps.artifactInventory;
    return (
      inventory !== undefined &&
      typeof inventory.list === "function" &&
      typeof inventory.read === "function"
    );
  }

  endInput(): void {
    // The connection drains already accepted reads and their replies before disposal.
  }

  dispose(): void {
    this.#disposed = true;
    for (const observation of this.#observations)
      observation.abort(new Error("工件查询连接已关闭；原任务与工件继续保留"));
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (!(HUNT_ARTIFACT_METHODS as readonly string[]).includes(method)) return false;
    const inventory = this.deps.artifactInventory;
    if (
      ![HUNT_PROTOCOL_VERSION, DAILY_PROTOCOL_VERSION].includes(this.deps.protocolVersion) ||
      inventory === undefined ||
      typeof inventory.list !== "function" ||
      typeof inventory.read !== "function"
    ) {
      this.deps.fail(id, -32601, "保留工件查询需要协议0.12和原工件库存，请升级 daemon/client。");
      return true;
    }
    if (id.length === 0 || id.length > 256) {
      this.deps.fail(id, -32602, "工件查询 request id 必须为1至256个字符。");
      return true;
    }
    let operation: (signal: AbortSignal) => Promise<unknown>;
    if (method === "task/artifactList") {
      const parsed = taskArtifactListParamsSchema.safeParse(params === undefined ? {} : params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "工件库存参数无效：使用完整Task UUID、原游标与1至32的limit。");
        return true;
      }
      operation = async (signal) => {
        const input = parsed.data,
          limit = input.limit ?? 20;
        let cursor = input.cursor;
        let accepted: TaskArtifactListResponse | undefined;
        for (let count = 0; count < limit; count++) {
          const page = await inventory.list(
            {
              ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
              ...(cursor === undefined ? {} : { cursor }),
              limit: 1,
            },
            signal,
          );
          if (
            page.source !== "retained-hunt-artifact-inventory" ||
            page.version !== 1 ||
            page.data.length > 1 ||
            page.complete !== (page.nextCursor === undefined) ||
            (page.data.length === 0 && !page.complete)
          )
            throw new Error("原库存没有返回完整的一项页，未造游标或截断来源。");
          if (
            accepted !== undefined &&
            (page.namespaceSHA256 !== accepted.namespaceSHA256 ||
              page.prefix.source !== accepted.prefix.source ||
              page.prefix.version !== accepted.prefix.version ||
              page.prefix.throughSeq !== accepted.prefix.throughSeq ||
              page.prefix.fingerprint !== accepted.prefix.fingerprint)
          )
            throw new Error("原工件库存分页来源/原journal水位变化，请重开查询。");
          const candidate = taskArtifactListResponseSchema.parse({
            source: page.source,
            version: page.version,
            metadata: "bounded-inventory-projection",
            namespaceSHA256: page.namespaceSHA256,
            prefix: page.prefix,
            data: [...(accepted?.data ?? []), ...page.data.map(metadata)],
            complete: page.complete,
            ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          });
          const bytes = Buffer.byteLength(
            JSON.stringify({ jsonrpc: "2.0", id, result: candidate }) + "\n",
            "utf8",
          );
          if (bytes > MAX_FRAME_BYTES) {
            if (accepted === undefined) throw new Error("原工件有界身份页超帧预算，未截断原身份。");
            // Return the last accepted original cursor, before the unread-to-client row; never skip it.
            return accepted;
          }
          accepted = candidate;
          cursor = page.nextCursor;
          if (page.complete) break;
        }
        if (accepted === undefined) throw new Error("原工件库存未返回分页来源。");
        return accepted;
      };
    } else {
      const parsed = taskArtifactReadParamsSchema.safeParse(params);
      if (!parsed.success) {
        this.deps.fail(id, -32602, "工件原文参数无效：使用原entryId、原游标与1至2的limit。");
        return true;
      }
      operation = async (signal) =>
        taskArtifactReadResponseSchema.parse(await inventory.read(parsed.data, signal));
    }
    const observation = new AbortController();
    this.#observations.add(observation);
    if (this.#disposed) observation.abort(new Error("工件查询连接已关闭"));
    this.deps.run(
      async () => {
        try {
          observation.signal.throwIfAborted();
          const result = await operation(observation.signal);
          observation.signal.throwIfAborted();
          const response = { jsonrpc: "2.0", id, result };
          if (Buffer.byteLength(JSON.stringify(response) + "\n", "utf8") > MAX_FRAME_BYTES)
            throw new Error("工件完整页超64KiB帧预算，未截断任何原字段。");
          this.deps.send(response);
        } finally {
          this.#observations.delete(observation);
        }
      },
      (error) => {
        if (error instanceof TaskQueryError) this.deps.fail(id, error.code, error.message);
        else this.deps.failOperation(id, error);
      },
    );
    return true;
  }
}
