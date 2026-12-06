import { ModelFailure, ModelDiscoveryFailure } from "@codant/core/model";
import { modelSetupSnapshotSchema } from "./model-setup-protocol.js";
import { assertModelSetupFrame } from "./model-setup-client.js";
import type {
  ModelClient,
  ModelDraftInput,
  ModelDraftOperation,
  ModelSetupCommitter,
  TestedModelSetupCandidate,
  SmokeReport,
  ProviderTable,
} from "@codant/core/model";
import type {
  ModelSetupCheck,
  ModelSetupErrorCode,
  ModelSetupOperation,
  ModelSetupParams,
  ModelSetupSnapshot,
} from "./model-setup-protocol.js";
import {
  createModelSetupTestCandidate,
  ModelSetupRefusal,
  newModelSetupProvider,
  readModelSetupSource,
} from "./model-setup-source.js";
import type {
  ModelSetupConnection,
  ModelSetupSource,
  ModelSetupTestCandidate,
} from "./model-setup-source.js";

type Write = Extract<ModelSetupParams, { expectedRevision: number }>;
interface Original {
  readonly input: Write;
  readonly controller: AbortController;
  readonly result: Promise<ModelSetupSnapshot>;
  finished: boolean;
  cause?: unknown;
}
class Unconfirmed extends Error {
  constructor(cause: unknown) {
    super("原首配操作关闭未确认", { cause });
  }
}
function failureCode(cause: unknown): ModelSetupErrorCode {
  if (cause instanceof Unconfirmed) return "unknown";
  if (cause instanceof ModelSetupRefusal) return cause.code;
  if (cause instanceof ModelDiscoveryFailure)
    return cause.reason === "unknown"
      ? "unavailable"
      : cause.reason === "invalid"
        ? "invalid"
        : cause.reason === "auth"
          ? "auth"
          : cause.reason === "timeout"
            ? "timeout"
            : "protocol";
  if (cause instanceof ModelFailure) {
    const codes = {
      AUTH: "auth",
      RATE_LIMIT: "rate_limit",
      SERVER: "unavailable",
      TIMEOUT: "timeout",
      TRANSPORT: "unavailable",
      QUOTA: "quota",
      INVALID: "invalid",
    } as const;
    return codes[cause.code];
  }
  return "invalid";
}
function checks(report: SmokeReport): ModelSetupCheck[] {
  return report.checks.map(({ check, status, latencyMs, failureCode }) => ({
    check,
    status,
    latencyMs,
    ...(failureCode === undefined ? {} : { failureCode }),
  }));
}

/** Private state for one displayed endpoint; only snapshots cross the daemon boundary. */
export class ModelSetupDraft {
  readonly #originals = new Map<string, Original>();
  #active: Original | undefined;
  #revision = 0;
  #status: ModelSetupSnapshot["status"] = "ready";
  #operation: ModelSetupOperation | null = null;
  #error: ModelSetupSnapshot["error"] = null;
  #checks: ModelSetupCheck[] = [];
  #credential: ModelDraftInput["credential"] | undefined;
  #candidate: ModelSetupTestCandidate | undefined;
  #tested = false;
  #discovered: readonly string[] = [];
  #discoveryId: string | undefined;
  #commit: ModelSetupSnapshot["commit"] = null;
  #ticket: TestedModelSetupCandidate | undefined;
  #closing = false;
  constructor(
    readonly ownerId: string,
    readonly draftId: string,
    readonly source: ModelSetupSource,
    readonly connection: ModelSetupConnection,
    private readonly client: ModelClient,
    private readonly committer: ModelSetupCommitter,
  ) {
    if (connection.provider.auth === "none") this.#credential = { kind: "none" };
  }
  get hasActiveWork(): boolean {
    return this.#active !== undefined || this.#status === "unknown";
  }
  get evictable(): boolean {
    return this.#status === "cancelled" || this.#status === "committed";
  }
  snapshot(): ModelSetupSnapshot {
    const fresh =
      this.#credential?.kind === "provided" ||
      (this.#credential?.kind === "none" && !this.connection.reuseAllowed);
    return structuredClone({
      ownerId: this.ownerId,
      draftId: this.draftId,
      revision: this.#revision,
      target: {
        ...this.connection.target,
        provider: fresh ? this.connection.freshProvider : this.connection.sourceProvider,
      },
      credential: this.#credential?.kind ?? "missing",
      model: this.#candidate?.view ?? null,
      status: this.#status,
      operation: this.#operation,
      checks: this.#checks,
      canCommit: this.#tested && this.#status === "tested",
      commit: this.#commit,
      error: this.#error,
    });
  }
  query(operationId?: string): Promise<ModelSetupSnapshot> {
    if (operationId === undefined) return Promise.resolve(this.snapshot());
    const original = this.#originals.get(operationId);
    if (original === undefined) throw new ModelSetupRefusal("not_found");
    return original.finished
      ? original.result
      : Promise.resolve({
          ...this.snapshot(),
          operation: {
            operationId,
            action: original.input.action,
            status: this.#status === "closing" ? "closing" : "running",
            settled: false,
          },
        });
  }
  catalog(operationId: string): readonly string[] {
    if (this.#discoveryId !== operationId || this.#status === "unknown")
      throw new ModelSetupRefusal("not_found");
    return this.#discovered;
  }
  execute(input: Write): Promise<ModelSetupSnapshot> {
    const previous = this.#originals.get(input.operationId);
    if (previous !== undefined) {
      if (JSON.stringify(previous.input) !== JSON.stringify(input))
        throw new ModelSetupRefusal("conflict");
      return previous.result;
    }
    if (
      this.#closing ||
      input.expectedRevision !== this.#revision ||
      this.evictable ||
      this.#status === "unknown"
    )
      throw new ModelSetupRefusal("conflict");
    if (
      this.#active !== undefined &&
      (input.action !== "cancel" || this.#active.input.action === "cancel")
    )
      throw new ModelSetupRefusal("conflict");
    if (this.#originals.size >= 32) throw new ModelSetupRefusal("resource_limit");
    if (input.action === "cancel") {
      const target =
        this.#active?.input.operationId ?? this.#operation?.operationId ?? this.draftId;
      if (input.targetOperationId !== target) throw new ModelSetupRefusal("conflict");
    }
    if (input.action === "commit" && !this.#tested) throw new ModelSetupRefusal("invalid");
    const controller = new AbortController(),
      prior = this.#active;
    this.#revision += 1;
    this.#operation = {
      operationId: input.operationId,
      action: input.action,
      status: "running",
      settled: false,
    };
    this.#status = input.action === "cancel" ? "closing" : "running";
    this.#error = null;
    const result = Promise.resolve().then(() => this.#run(row, prior));
    const row: Original = { input: structuredClone(input), controller, result, finished: false };
    this.#originals.set(input.operationId, row);
    this.#active = row;
    void result.then(
      () => {
        row.finished = true;
      },
      (cause: unknown) => {
        row.cause = cause;
      },
    );
    return result;
  }
  async #physical<T>(original: ModelDraftOperation<T>, signal: AbortSignal): Promise<T> {
    const outcomes = await Promise.allSettled([original.result, original.settled]);
    const [logical, physical] = outcomes;
    if (physical.status === "rejected") throw new Unconfirmed(physical.reason);
    if (signal.aborted) throw new ModelSetupRefusal("cancelled");
    if (logical.status === "rejected") throw logical.reason;
    return logical.value;
  }
  async #unchanged(): Promise<void> {
    const current = await readModelSetupSource(this.client, this.source.config.configSource);
    if (current.text !== this.source.text) throw new ModelSetupRefusal("conflict");
  }
  #probe(signal: AbortSignal): ModelDraftInput {
    if (this.#credential === undefined) throw new ModelSetupRefusal("auth");
    const { capacity_groups, ...providerConfig } = this.connection.provider;
    void capacity_groups;
    return {
      provider: this.connection.sourceProvider,
      providerConfig,
      credential: this.#credential,
      signal,
    };
  }
  async #setCredential(input: Extract<Write, { action: "credential" }>): Promise<void> {
    const credential = input.credential;
    if (this.connection.provider.auth === "none" && credential.kind !== "none")
      throw new ModelSetupRefusal("invalid");
    if (this.connection.provider.auth !== "none" && credential.kind === "none")
      throw new ModelSetupRefusal("auth");
    if (credential.kind === "configured" && !this.connection.reuseAllowed)
      throw new ModelSetupRefusal("model_source");
    if (credential.kind === "provided") newModelSetupProvider(this.source, this.connection);
    this.#credential =
      credential.kind === "provided" ? { kind: "provided", apiKey: credential.secret } : credential;
    this.#candidate = undefined;
    this.#tested = false;
    this.#checks = [];
    this.#discovered = [];
    this.#discoveryId = undefined;
    this.#status = "ready";
  }
  async #test(input: Extract<Write, { action: "test" }>, signal: AbortSignal): Promise<void> {
    this.#tested = false;
    this.#checks = [];
    const candidate = createModelSetupTestCandidate(
      this.source,
      this.connection,
      input,
      this.#discovered,
    );
    const candidateSnapshot = modelSetupSnapshotSchema.safeParse({
      ...this.snapshot(),
      model: candidate.view,
    });
    if (!candidateSnapshot.success) throw new ModelSetupRefusal("model_source");
    assertModelSetupFrame({
      jsonrpc: "2.0",
      id: "x".repeat(1024),
      result: { action: "test", snapshot: candidateSnapshot.data },
    });
    this.#candidate = candidate;
    const { capacity_groups, ...model } = this.#candidate.model;
    void capacity_groups;
    const probe = {
      ...this.#probe(signal),
      model,
      ...(this.#candidate.sourceAlias === undefined
        ? {}
        : { sourceAlias: this.#candidate.sourceAlias }),
    };
    const ordinary = await this.#physical(this.client.startDraftSmoke(probe), signal);
    this.#checks = checks(ordinary);
    if (input.vision && this.#checks.every((check) => check.status === "pass")) {
      const image = await this.#physical(
        this.client.startDraftSmoke({ ...probe, check: "vision" }),
        signal,
      );
      this.#checks.push(...checks(image));
    }
    this.#tested =
      this.#checks.length === (input.vision ? 5 : 4) &&
      this.#checks.every((check) => check.status === "pass");
    this.#status = this.#tested ? "tested" : "failed";
    if (!this.#tested) this.#error = { code: "protocol" };
  }
  async #publish(input: Extract<Write, { action: "commit" }>, signal: AbortSignal): Promise<void> {
    if (this.#candidate === undefined || this.#credential === undefined || !this.#tested)
      throw new ModelSetupRefusal("invalid");
    const reuse = this.#credential.kind !== "provided" && this.connection.reuseAllowed;
    const provider = reuse ? this.connection.sourceProvider : this.connection.freshProvider;
    const providerConfig: ProviderTable = reuse
      ? this.connection.provider
      : newModelSetupProvider(this.source, this.connection);
    this.#ticket = {
      configSource: this.source.config.configSource,
      expectedConfigText: this.source.text,
      alias: input.alias,
      provider,
      providerConfig,
      model: { ...this.#candidate.model, provider },
      credential:
        this.#credential.kind === "provided"
          ? { kind: "new", secret: this.#credential.apiKey, storage: input.storage ?? "auth-file" }
          : reuse
            ? { kind: "configured" }
            : { kind: "none" },
    };
    const result = await this.committer.commit({
      commitId: input.operationId,
      candidate: this.#ticket,
      makeDefault: input.makeDefault,
      signal,
    });
    this.#commit = {
      commitId: result.commitId,
      status: result.status,
      configPublished: result.configPublished,
      orphanCredential: result.orphanCredential,
    };
    this.#status = result.status === "failed" ? "failed" : result.status;
    this.#tested = false;
    if (result.status !== "committed")
      this.#error = {
        code:
          result.status === "unknown"
            ? "unknown"
            : result.configPublished === false &&
                result.orphanCredential === false &&
                result.credential?.status === "failed" &&
                result.credential.error?.code === "readonly" &&
                result.credential.backendOutcome === "unmodified" &&
                !result.credential.referenceCommitted
              ? "auth"
              : "publication",
      };
  }
  #clearReady(): void {
    this.#credential = undefined;
    this.#ticket = undefined;
    this.#tested = false;
    this.#discovered = [];
    this.#discoveryId = undefined;
  }
  async #run(row: Original, prior: Original | undefined): Promise<ModelSetupSnapshot> {
    const input = row.input,
      signal = row.controller.signal;
    try {
      if (input.action === "cancel") {
        prior?.controller.abort();
        if (prior !== undefined) await prior.result;
        if (this.#status === "unknown" && prior?.cause !== undefined) row.cause = prior.cause;
        if (this.#status !== "committed" && this.#status !== "unknown") {
          this.#clearReady();
          this.#status = "cancelled";
        }
      } else {
        signal.throwIfAborted();
        await this.#unchanged();
        signal.throwIfAborted();
        if (input.action === "credential") await this.#setCredential(input);
        else if (input.action === "discover") {
          this.#tested = false;
          this.#discovered = [];
          this.#discoveryId = undefined;
          this.#discovered = await this.#physical(
            this.client.startDraftDiscovery(this.#probe(signal)),
            signal,
          );
          this.#discoveryId = input.operationId;
          this.#status = "ready";
        } else if (input.action === "test") await this.#test(input, signal);
        else await this.#publish(input, signal);
      }
    } catch (cause) {
      row.cause = cause;
      const code =
        cause instanceof Unconfirmed
          ? "unknown"
          : signal.aborted
            ? "cancelled"
            : failureCode(cause);
      this.#error = { code };
      this.#tested = false;
      this.#status = code === "unknown" ? "unknown" : code === "cancelled" ? "cancelled" : "failed";
    }
    const unknown = this.#status === "unknown";
    this.#operation = {
      operationId: input.operationId,
      action: input.action,
      status: unknown
        ? "unknown"
        : this.#status === "cancelled"
          ? "cancelled"
          : this.#status === "failed"
            ? "failed"
            : "completed",
      settled: !unknown,
    };
    if (!unknown && this.#active === row) this.#active = undefined;
    if (this.evictable) this.#clearReady();
    return this.snapshot();
  }
  stop(): void {
    this.#closing = true;
    if (this.#active?.input.action !== "commit") this.#active?.controller.abort();
    if (!this.hasActiveWork && !this.evictable) {
      this.#clearReady();
      this.#status = "cancelled";
    }
  }
  async drain(): Promise<void> {
    await Promise.all([...this.#originals.values()].map((row) => row.result));
    if (this.hasActiveWork) throw new Error("原首配操作关闭未确认", { cause: this.#active?.cause });
  }
}
