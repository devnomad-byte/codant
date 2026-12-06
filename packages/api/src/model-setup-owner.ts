import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ModelSetupCommitter } from "@codant/core/model";
import type { ModelClient } from "@codant/core/model";
import {
  MODEL_SETUP_FRAME_BYTES,
  modelSetupProviderSchema,
  modelSetupSnapshotSchema,
} from "./model-setup-protocol.js";
import type {
  ModelSetupModelsResponse,
  ModelSetupParams,
  ModelSetupProvidersResponse,
  ModelSetupResponse,
} from "./model-setup-protocol.js";
import {
  createModelSetupConnection,
  ModelSetupRefusal,
  modelSetupProviderSource,
  readModelSetupSource,
} from "./model-setup-source.js";
import { ModelSetupDraft } from "./model-setup-draft.js";

type Create = Extract<ModelSetupParams, { action: "create" }>;
interface Created {
  readonly input: Create;
  readonly original: Promise<ModelSetupDraft>;
  draft?: ModelSetupDraft;
  cause?: unknown;
  pending: boolean;
}
function revision(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function offset(cursor: string | undefined, version: string, length: number): number {
  if (cursor === undefined) return 0;
  const match = /^([a-f0-9]{64}):(0|[1-9][0-9]*)$/u.exec(cursor);
  if (match?.[1] !== version) throw new ModelSetupRefusal("conflict");
  const value = Number(match[2]);
  if (!Number.isSafeInteger(value) || value <= 0 || value >= length)
    throw new ModelSetupRefusal("invalid");
  return value;
}
function fits(id: string, result: ModelSetupResponse): boolean {
  return (
    Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n") <=
    MODEL_SETUP_FRAME_BYTES
  );
}

/** One daemon owns setup and accepted originals; no individual socket owns a save. */
export class ModelSetupOwner {
  readonly id = randomUUID();
  readonly #source: string;
  readonly #committer: ModelSetupCommitter;
  readonly #drafts = new Map<string, Created>();
  #stopped = false;
  #draining: Promise<void> | undefined;
  constructor(
    private readonly client: ModelClient,
    configSource: string,
  ) {
    this.#source = resolve(configSource);
    this.#committer = new ModelSetupCommitter({
      configSource: this.#source,
      loginCredential: (...args) => client.loginCredential(...args),
      readCredentialMetadata: (...args) => client.readCredentialMetadata(...args),
    });
  }
  get hasActiveWork(): boolean {
    return (
      this.#committer.hasActiveWork ||
      [...this.#drafts.values()].some((row) => row.pending || row.draft?.hasActiveWork === true)
    );
  }
  #admit(input: ModelSetupParams): void {
    if (this.#stopped || (input.ownerId !== undefined && input.ownerId !== this.id))
      throw new ModelSetupRefusal("conflict");
  }
  #create(input: Create): Promise<ModelSetupDraft> {
    const previous = this.#drafts.get(input.draftId);
    if (previous !== undefined) {
      if (JSON.stringify(previous.input) !== JSON.stringify(input))
        throw new ModelSetupRefusal("conflict");
      return previous.original;
    }
    if (this.#drafts.size >= 32) throw new ModelSetupRefusal("resource_limit");
    const original = Promise.resolve().then(async () => {
      const source = await readModelSetupSource(this.client, this.#source);
      if (this.#stopped) throw new ModelSetupRefusal("cancelled");
      const connection = createModelSetupConnection(source, input);
      const draft = new ModelSetupDraft(
        this.id,
        input.draftId,
        source,
        connection,
        this.client,
        this.#committer,
      );
      if (!modelSetupSnapshotSchema.safeParse(draft.snapshot()).success)
        throw new ModelSetupRefusal("invalid");
      // An unrepresentable target fails before any secret is accepted.
      if (!fits("x".repeat(1024), { action: "create", snapshot: draft.snapshot() }))
        throw new ModelSetupRefusal("resource_limit");
      row.draft = draft;
      return draft;
    });
    const row: Created = { input: structuredClone(input), original, pending: true };
    this.#drafts.set(input.draftId, row);
    void original.then(
      () => {
        row.pending = false;
      },
      (cause: unknown) => {
        row.pending = false;
        row.cause = cause;
      },
    );
    return original;
  }
  async #providers(
    input: Extract<ModelSetupParams, { action: "providers" }>,
    rpcId: string,
  ): Promise<ModelSetupProvidersResponse> {
    const source = await readModelSetupSource(this.client, this.#source);
    const entries = Object.entries(source.config.providers).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    if (entries.length > 16384) throw new ModelSetupRefusal("resource_limit");
    const version = revision(source.text),
      start = offset(input.cursor, version, entries.length);
    const result: ModelSetupProvidersResponse = {
      action: "providers",
      ownerId: this.id,
      configSource: this.#source,
      providers: [],
      revision: version,
      nextCursor: null,
      total: entries.length,
    };
    for (
      let index = start;
      index < Math.min(start + (input.limit ?? 20), entries.length);
      index += 1
    ) {
      const entry = entries[index];
      if (entry === undefined) throw new ModelSetupRefusal("invalid");
      const [provider, table] = entry;
      const metadata =
        table.auth === "none"
          ? undefined
          : await this.client.readCredentialMetadata(provider, table.api_key_env);
      const row = modelSetupProviderSchema.safeParse({
        provider,
        wire: table.type,
        baseUrl: table.base_url,
        auth: table.auth ?? "credential",
        source: modelSetupProviderSource(source, provider),
        credential:
          table.auth === "none" ? "none" : metadata?.source === "missing" ? "missing" : "available",
      });
      if (!row.success) throw new ModelSetupRefusal("invalid");
      result.providers.push(row.data);
      result.nextCursor = index + 1 < entries.length ? `${version}:${index + 1}` : null;
      if (!fits(rpcId, result)) {
        result.providers.pop();
        if (!result.providers.length) throw new ModelSetupRefusal("resource_limit");
        result.nextCursor = `${version}:${index}`;
        break;
      }
    }
    if (!fits(rpcId, result)) throw new ModelSetupRefusal("resource_limit");
    return result;
  }
  #models(
    input: Extract<ModelSetupParams, { action: "models" }>,
    draft: ModelSetupDraft,
    rpcId: string,
  ): ModelSetupModelsResponse {
    const models = draft.catalog(input.discoveryOperationId);
    const version = revision([input.discoveryOperationId, models]),
      start = offset(input.cursor, version, models.length);
    const result: ModelSetupModelsResponse = {
      action: "models",
      ownerId: this.id,
      draftId: input.draftId,
      discoveryOperationId: input.discoveryOperationId,
      models: [],
      revision: version,
      nextCursor: null,
      total: models.length,
    };
    for (
      let index = start;
      index < Math.min(start + (input.limit ?? 20), models.length);
      index += 1
    ) {
      const value = models[index];
      if (value === undefined) throw new ModelSetupRefusal("invalid");
      result.models.push(value);
      result.nextCursor = index + 1 < models.length ? `${version}:${index + 1}` : null;
      if (!fits(rpcId, result)) {
        result.models.pop();
        if (!result.models.length) throw new ModelSetupRefusal("resource_limit");
        result.nextCursor = `${version}:${index}`;
        break;
      }
    }
    if (!fits(rpcId, result)) throw new ModelSetupRefusal("resource_limit");
    return result;
  }
  async request(input: ModelSetupParams, rpcId: string): Promise<ModelSetupResponse> {
    this.#admit(input);
    if (input.action === "providers") return this.#providers(input, rpcId);
    const created = input.action === "create" ? undefined : this.#drafts.get(input.draftId);
    if (input.action !== "create" && created === undefined)
      throw new ModelSetupRefusal("not_found");
    const draft = input.action === "create" ? await this.#create(input) : await created?.original;
    if (draft === undefined) throw new ModelSetupRefusal("not_found");
    if (input.action === "models") return this.#models(input, draft, rpcId);
    const snapshot =
      input.action === "create"
        ? draft.snapshot()
        : input.action === "query"
          ? await draft.query(input.operationId)
          : await draft.execute(input);
    return { action: input.action, snapshot };
  }
  stop(): void {
    this.#stopped = true;
    for (const row of this.#drafts.values()) row.draft?.stop();
  }
  drain(): Promise<void> {
    return (this.#draining ??= (async () => {
      this.stop();
      await Promise.allSettled([...this.#drafts.values()].map((row) => row.original));
      const results = await Promise.allSettled(
        [...this.#drafts.values()].flatMap((row) =>
          row.draft === undefined ? [] : [row.draft.drain()],
        ),
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected")
        throw new Error("原首配关闭未确认", { cause: failure.reason });
      await this.#committer.drain();
      if (this.hasActiveWork) throw new Error("原首配资源仍未收束");
    })());
  }
}
