import { resolve } from "node:path";
import { stringify } from "smol-toml";
import {
  loadUserConfig,
  modelTableSchema,
  parseUserConfig,
  providerTableSchema,
} from "./config.js";
import type { ModelTable, ProviderTable, UserConfig } from "./config.js";
import type { CredentialManager } from "./credential-manager.js";
import type { CredentialMutationResult } from "./credential-types.js";
import {
  ModelConfigPublicationError,
  publishModelConfig,
  readModelConfigText,
} from "./config-publication.js";
import { prepareModelConfigText } from "./config-text.js";
import { preflightModelConfigWriteTarget } from "./config-write-lock.js";
import { resolveModelEndpoint } from "./model-endpoint.js";

/** Created only by the trusted setup host after displayed-candidate checks and physical settlement. */
export interface TestedModelSetupCandidate {
  readonly configSource: string;
  readonly expectedConfigText: string;
  readonly alias: string;
  readonly provider: string;
  readonly providerConfig: ProviderTable;
  readonly model: ModelTable;
  readonly credential:
    | { readonly kind: "new"; readonly secret: string; readonly storage: "auth-file" | "keyring" }
    | { readonly kind: "configured" }
    | { readonly kind: "none" };
}
export interface ModelSetupCommitRequest {
  readonly commitId: string;
  readonly candidate: TestedModelSetupCandidate;
  readonly makeDefault: boolean;
  readonly signal?: AbortSignal;
}
export interface ModelSetupCommitResult {
  readonly commitId: string;
  readonly configSource: string;
  readonly provider: string;
  readonly alias: string;
  readonly status: "committed" | "failed" | "unknown";
  readonly configPublished: boolean | "unknown";
  readonly orphanCredential: boolean | "unknown";
  readonly credential?: CredentialMutationResult;
  readonly error?: { readonly code: string; readonly message: string };
}
class SetupCommitRefusal extends Error {
  constructor(readonly code: "invalid" | "conflict" | "cancelled") {
    super(
      code === "conflict"
        ? "配置或新连接标识已变化；原配置保留，请重新展示并测试候选"
        : code === "cancelled"
          ? "保存已取消；原配置保留"
          : "保存需要原来源中已展示并完成测试的候选；未发布配置",
    );
  }
}
interface CommitRecord {
  readonly candidate: TestedModelSetupCandidate;
  readonly payload: TestedModelSetupCandidate;
  readonly makeDefault: boolean;
  readonly original: Promise<ModelSetupCommitResult>;
  result?: ModelSetupCommitResult;
  cause?: unknown;
}

/** One setup host owns originals; unknown publication blocks later commits and is never replayed. */
export class ModelSetupCommitter {
  readonly #source: string;
  readonly #records = new Map<string, CommitRecord>();
  #active: CommitRecord | undefined;
  #closing = false;
  #draining: Promise<void> | undefined;
  constructor(
    private readonly host: {
      readonly configSource: string;
      readonly loginCredential: CredentialManager["login"];
      readonly readCredentialMetadata: CredentialManager["getMetadata"];
    },
  ) {
    this.#source = resolve(host.configSource);
  }
  get hasActiveWork(): boolean {
    return this.#active !== undefined;
  }
  query(commitId: string): Promise<ModelSetupCommitResult> | undefined {
    return this.#records.get(commitId)?.original;
  }
  commit(request: ModelSetupCommitRequest): Promise<ModelSetupCommitResult> {
    const existing = this.#records.get(request.commitId);
    if (existing !== undefined) {
      if (
        existing.candidate !== request.candidate ||
        existing.makeDefault !== request.makeDefault ||
        JSON.stringify(existing.payload) !== JSON.stringify(request.candidate)
      )
        return Promise.reject(new SetupCommitRefusal("conflict"));
      return existing.original;
    }
    if (
      this.#closing ||
      this.#active !== undefined ||
      this.#records.size >= 32 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(request.commitId)
    )
      return Promise.reject(new SetupCommitRefusal("invalid"));
    const payload = structuredClone(request.candidate);
    const original = Promise.resolve().then(() => this.#publish(record, request));
    const record: CommitRecord = {
      candidate: request.candidate,
      payload,
      makeDefault: request.makeDefault,
      original,
    };
    this.#records.set(request.commitId, record);
    this.#active = record;
    void original.then(
      (result) => {
        record.result = result;
        if (result.status !== "unknown") this.#active = undefined;
      },
      (cause: unknown) => {
        record.cause = cause;
      },
    );
    return original;
  }
  drain(): Promise<void> {
    return (this.#draining ??= (async () => {
      this.#closing = true;
      const active = this.#active;
      if (active === undefined) return;
      const result = await active.original;
      if (result.status === "unknown")
        throw new Error("原保存结果未确认；保留原提交、凭证与配置来源", { cause: active.cause });
    })());
  }
  #admit(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new SetupCommitRefusal("cancelled");
  }
  async #prepare(
    candidate: TestedModelSetupCandidate,
    signal: AbortSignal | undefined,
    makeDefault: boolean,
  ): Promise<UserConfig> {
    this.#admit(signal);
    if (
      candidate.configSource !== this.#source ||
      !candidate.alias ||
      !candidate.provider ||
      candidate.model.provider !== candidate.provider
    )
      throw new SetupCommitRefusal("invalid");
    if ((await readModelConfigText(this.#source)) !== candidate.expectedConfigText)
      throw new SetupCommitRefusal("conflict");
    const raw = parseUserConfig(candidate.expectedConfigText, this.#source),
      config = await loadUserConfig(this.#source),
      provider = providerTableSchema.parse(candidate.providerConfig),
      model = modelTableSchema.parse(candidate.model);
    provider.base_url = resolveModelEndpoint(provider.base_url).baseUrl;
    if (Object.hasOwn(raw.models ?? {}, candidate.alias)) throw new SetupCommitRefusal("conflict");
    if (candidate.credential.kind === "configured") {
      const current = config.providers[candidate.provider];
      if (
        current === undefined ||
        JSON.stringify(providerTableSchema.parse(current)) !== JSON.stringify(provider)
      )
        throw new SetupCommitRefusal("conflict");
    } else {
      if (
        Object.hasOwn(config.providers, candidate.provider) ||
        provider.api_key_env !== undefined ||
        (provider.auth === "none") !== (candidate.credential.kind === "none")
      )
        throw new SetupCommitRefusal("conflict");
      const metadata = await this.host.readCredentialMetadata(candidate.provider);
      if (metadata.source !== "missing" || metadata.envNames.length !== 0)
        throw new SetupCommitRefusal("conflict");
      raw.providers = { ...raw.providers, [candidate.provider]: provider };
    }
    this.#admit(signal);
    if ((await readModelConfigText(this.#source)) !== candidate.expectedConfigText)
      throw new SetupCommitRefusal("conflict");
    raw.models = { ...raw.models, [candidate.alias]: model };
    if (makeDefault) raw.default_model = candidate.alias;
    parseUserConfig(stringify(raw), this.#source);
    return raw;
  }
  async #publish(
    record: CommitRecord,
    request: ModelSetupCommitRequest,
  ): Promise<ModelSetupCommitResult> {
    const candidate = record.payload;
    let credential: CredentialMutationResult | undefined,
      credentialDispatched = false;
    const result = (
      status: ModelSetupCommitResult["status"],
      configPublished: ModelSetupCommitResult["configPublished"],
      error?: ModelSetupCommitResult["error"],
    ): ModelSetupCommitResult =>
      Object.freeze({
        commitId: request.commitId,
        configSource: this.#source,
        alias: candidate.alias,
        provider: candidate.provider,
        status,
        configPublished,
        orphanCredential:
          configPublished === true
            ? false
            : configPublished === "unknown"
              ? "unknown"
              : !credentialDispatched
                ? false
                : credential === undefined ||
                    credential.status === "unknown" ||
                    credential.backendOutcome === "unknown"
                  ? "unknown"
                  : credential.referenceCommitted || credential.backendOutcome === "saved",
        ...(credential === undefined ? {} : { credential }),
        ...(error === undefined ? {} : { error }),
      });
    try {
      const raw = await this.#prepare(candidate, request.signal, record.makeDefault);
      this.#admit(request.signal);
      // Reject an unsafe text edit before dispatching a new credential operation.
      prepareModelConfigText(raw, this.#source, candidate.expectedConfigText);
      await preflightModelConfigWriteTarget(this.#source);
      this.#admit(request.signal);
      if (candidate.credential.kind === "new") {
        credentialDispatched = true;
        credential = await this.host.loginCredential(
          candidate.provider,
          candidate.credential.secret,
          candidate.credential.storage,
          { requireMissing: true },
        );
        if (
          credential.status !== "completed" ||
          !credential.referenceCommitted ||
          credential.envOverrides ||
          credential.provider !== candidate.provider
        )
          return result(credential.status === "failed" ? "failed" : "unknown", false, {
            code: "credential",
            message: "新凭证未确认保存；原配置未发布，可能的孤立凭证保留，请查询原提交",
          });
      }
      this.#admit(request.signal);
      await publishModelConfig(
        raw,
        this.#source,
        candidate.expectedConfigText,
        request.signal,
        true,
      );
      return result("committed", true);
    } catch (cause) {
      record.cause = cause;
      if (cause instanceof ModelConfigPublicationError)
        return result(
          cause.renameDispatched || cause.lockUnconfirmed ? "unknown" : "failed",
          cause.published ? true : cause.renameDispatched ? "unknown" : false,
          {
            code: cause.renameDispatched || cause.lockUnconfirmed ? "unknown" : "publication",
            message:
              cause.published && cause.lockUnconfirmed
                ? "配置已发布，但写锁关闭未确认；不要重发原操作"
                : cause.renameDispatched
                  ? "配置发布结果未确认；原提交与来源保留，不要重发或清除凭证"
                  : cause.lockUnconfirmed
                    ? "配置尚未发布，写锁关闭未确认；原操作及已保存凭证保留"
                    : "配置未发布；原配置保留，已保存的新凭证单独保留",
          },
        );
      if (cause instanceof SetupCommitRefusal)
        return result("failed", false, { code: cause.code, message: cause.message });
      return result(credentialDispatched ? "unknown" : "failed", false, {
        code: credentialDispatched ? "unknown" : "invalid",
        message: "保存未完成；原配置保留，原凭证操作及原因保留，不自动重试",
      });
    }
  }
}
