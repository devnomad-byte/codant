import { randomUUID } from "node:crypto";
import { modelTableSchema, providerTableSchema } from "./config.js";
import type { ModelTable, ProviderTable, ResolvedConfig } from "./config.js";
import type { ModelCapacityReference } from "./client.js";
import { resolveCapacityConfig } from "./capacity-config.js";
import type { ResolvedModelCapacity } from "./capacity-config.js";
import type { ModelCapacityOwner } from "./capacity-owner.js";
import { constructModelBinding } from "./bound-construction.js";
import { discoverModelIds, ModelDiscoveryFailure } from "./discover-service.js";
import { resolveModelEndpoint } from "./model-endpoint.js";
import { runSmoke } from "./smoke.js";
import type { SmokeReport } from "./smoke.js";
import type { CredentialResolution } from "./credential-types.js";
import type { SearchPlanInput } from "../search/plan.js";
import { ConfigError, ModelFailure } from "./types.js";
import type { BoundModel, WireAdapter } from "./types.js";

export interface ModelDraftInput {
  readonly provider: string;
  readonly providerConfig: ProviderTable;
  readonly credential:
    | { readonly kind: "provided"; readonly apiKey: string }
    | { readonly kind: "configured" }
    | { readonly kind: "none" };
  readonly signal?: AbortSignal;
}
export interface ModelDraftSmokeInput extends ModelDraftInput {
  readonly model: ModelTable;
  readonly sourceAlias?: string;
  readonly check?: "vision";
}
export interface ModelDraftOperation<T> {
  readonly result: Promise<T>;
  /** Only original physical settlement authorizes a subsequent setup step or commit. */
  readonly settled: Promise<void>;
}
interface DraftDescriptor {
  readonly name: string;
  readonly provider: string;
  readonly providerConfig: ProviderTable;
  readonly model?: ModelTable;
  readonly sourceAlias?: string;
  readonly configuredCredential: boolean;
  capacity?: ModelCapacityReference;
  failure?: unknown;
}
interface DraftHost {
  assertOpen(): void;
  startup(signal: AbortSignal): Promise<void>;
  withConfig<T>(select: (config: ResolvedConfig) => T): Promise<T>;
  capacity(): { owner: ModelCapacityOwner; revision: number };
  credential(provider: string, apiKeyEnv?: string): Promise<CredentialResolution>;
  credentialsActive(): boolean;
  register(bound: BoundModel, search: SearchPlanInput, capacity: ModelCapacityReference): void;
  adapter(bound: BoundModel): WireAdapter;
  readonly fetchImpl?: typeof globalThis.fetch;
}
function endpointOrigin(base: string): string {
  const endpoint = new URL(resolveModelEndpoint(base).baseUrl);
  endpoint.hostname = endpoint.hostname.toLowerCase().replace(/\.$/u, "");
  return endpoint.origin;
}

/** Only nonsecret descriptors join the original client's admission view, never its config view. */
export class ModelDrafts {
  readonly #active = new Map<string, DraftDescriptor>();
  readonly #operations = new Set<Promise<void>>();
  #blocked = false;
  constructor(private readonly host: DraftHost) {}

  get hasActiveWork(): boolean {
    return this.#active.size !== 0;
  }
  drain(): Promise<void> {
    return Promise.all([...this.#operations]).then(() => undefined);
  }

  overlay(config: ResolvedConfig, original: ResolvedModelCapacity): ResolvedModelCapacity {
    if (this.#active.size === 0) return original;
    const groups = { ...original.groups },
      providerGroups = { ...original.providerGroups },
      modelGroups = { ...original.modelGroups };
    for (const draft of this.#active.values()) {
      if (Object.hasOwn(config.providers, draft.name) || Object.hasOwn(config.models, draft.name))
        throw new ConfigError("草稿容量身份与真实配置冲突，未开始请求");
      const trusted = Object.hasOwn(config.providers, draft.provider)
        ? config.providers[draft.provider]
        : undefined;
      const same =
        trusted !== undefined &&
        trusted.type === draft.providerConfig.type &&
        resolveModelEndpoint(trusted.base_url).baseUrl === draft.providerConfig.base_url;
      if (
        draft.configuredCredential &&
        (!same ||
          trusted?.auth === "none" ||
          trusted.api_key_env !== draft.providerConfig.api_key_env)
      )
        throw new ConfigError("草稿端点、协议或凭证来源已变化，未借用原连接凭证");
      const fallback = resolveCapacityConfig(
        undefined,
        {
          [draft.name]: { base_url: draft.providerConfig.base_url },
        },
        {},
      );
      const sameOrigin = Object.entries(config.providers).filter(
        ([, provider]) =>
          endpointOrigin(provider.base_url) === endpointOrigin(draft.providerConfig.base_url),
      );
      const inherited = sameOrigin.flatMap(([name]) => {
        const ids = original.providerGroups[name];
        if (ids === undefined) throw new ConfigError("草稿的原可信服务容量来源不可用");
        return ids;
      });
      const ids =
        sameOrigin.length === 0 ? fallback.providerGroups[draft.name] : [...new Set(inherited)];
      if (ids === undefined) throw new ConfigError("草稿的原容量来源不可用");
      if (ids.length === 0 || ids.length > 16)
        throw new ConfigError("同源草稿不能无歧义保留原容量组");
      if (sameOrigin.length === 0) Object.assign(groups, fallback.groups);
      providerGroups[draft.name] = Object.freeze(ids);
      if (draft.model !== undefined) {
        let extra: readonly string[] = [];
        if (draft.sourceAlias !== undefined) {
          const model = Object.hasOwn(config.models, draft.sourceAlias)
            ? config.models[draft.sourceAlias]
            : undefined;
          if (!same || model?.provider !== draft.provider || model.model !== draft.model.model)
            throw new ConfigError("草稿型号的原可信连接已变化，未继承其容量组");
          extra = original.modelGroups[draft.sourceAlias] ?? [];
        }
        const combined = [...new Set([...ids, ...extra])];
        if (combined.length > 16) throw new ConfigError("草稿叠加容量组超过原上限");
        modelGroups[draft.name] = Object.freeze(combined);
      }
    }
    if (Object.keys(groups).length > 128) throw new ConfigError("草稿容量组超过原恢复上限");
    return Object.freeze({
      ...original,
      groups: Object.freeze(groups),
      providerGroups: Object.freeze(providerGroups),
      modelGroups: Object.freeze(modelGroups),
    });
  }

  discovery(input: ModelDraftInput): ModelDraftOperation<readonly string[]> {
    return this.#start(input, undefined, async (draft, config, apiKey, signal) => {
      void config;
      if (draft.capacity === undefined) throw new ConfigError("草稿容量绑定缺失");
      const ids = await discoverModelIds(
        draft.provider,
        draft.providerConfig,
        apiKey,
        this.host.fetchImpl,
        {
          capacity: draft.capacity,
          signal,
        },
      );
      if (apiKey.length > 0 && ids.some((id) => id.includes(apiKey)))
        throw new ModelDiscoveryFailure("protocol");
      return ids;
    });
  }
  smoke(input: ModelDraftSmokeInput): ModelDraftOperation<SmokeReport> {
    const model = modelTableSchema.parse(input.model);
    const check = input.check;
    if (model.provider !== input.provider || model.capacity_groups !== undefined)
      throw new ConfigError("草稿型号或容量来源不符");
    return this.#start(input, model, async (draft, config, apiKey, signal) => {
      if (draft.capacity === undefined) throw new ConfigError("草稿容量绑定缺失");
      const { bound, searchInput } = constructModelBinding(
        config,
        draft.name,
        model,
        draft.providerConfig,
        apiKey,
      );
      this.host.register(bound, searchInput, draft.capacity);
      return runSmoke(bound, this.host.adapter(bound), {
        safeDiagnostics: true,
        ...(check === undefined ? {} : { check }),
        signal,
        capacity: draft.capacity,
      });
    });
  }

  #start<T>(
    input: ModelDraftInput & { readonly sourceAlias?: string },
    model: ModelTable | undefined,
    run: (
      draft: DraftDescriptor,
      config: ResolvedConfig,
      apiKey: string,
      signal: AbortSignal,
    ) => Promise<T>,
  ): ModelDraftOperation<T> {
    this.host.assertOpen();
    if (this.#blocked || this.#active.size !== 0)
      throw new ModelFailure("TRANSPORT", "原草稿操作尚未收束，已停止后续操作及保存");
    if (
      !input.provider ||
      input.provider.length > 512 ||
      /[\u0000-\u001f\u007f]/u.test(input.provider)
    )
      throw new ConfigError("草稿服务身份无效");
    const parsed = providerTableSchema.parse(input.providerConfig);
    if (parsed.capacity_groups !== undefined) throw new ConfigError("草稿不能指定未经信任的容量组");
    const providerConfig = Object.freeze({
      ...parsed,
      base_url: resolveModelEndpoint(parsed.base_url).baseUrl,
    });
    const credential = { ...input.credential };
    if ((providerConfig.auth === "none") !== (credential.kind === "none"))
      throw new ConfigError("草稿凭证方式与已展示的连接不符");
    if (
      credential.kind === "provided" &&
      (!credential.apiKey ||
        credential.apiKey.length > 65536 ||
        /[\r\n\0]/u.test(credential.apiKey))
    )
      throw new ConfigError("草稿凭证无效");
    const draft: DraftDescriptor = {
      name: `codant-draft:${randomUUID()}`,
      provider: input.provider,
      providerConfig,
      configuredCredential: credential.kind === "configured",
      ...(model === undefined ? {} : { model }),
      ...(input.sourceAlias === undefined ? {} : { sourceAlias: input.sourceAlias }),
    };
    this.#active.set(draft.name, draft);
    const lifetime = this.host.capacity().owner.lifetimeSignal;
    const signal = AbortSignal.any([
      lifetime,
      ...(input.signal === undefined ? [] : [input.signal]),
    ]);
    const result = (async () => {
      try {
        signal.throwIfAborted();
        await this.host.startup(signal);
        signal.throwIfAborted();
        const config = await this.host.withConfig((config) => {
          const { owner, revision } = this.host.capacity();
          draft.capacity = Object.freeze({
            owner,
            binding: owner.bind({
              kind: model === undefined ? "provider" : "model",
              name: draft.name,
            }),
            configRevision: revision,
            context: Object.freeze({ purpose: model === undefined ? "discovery" : "probe" }),
            log: Object.freeze({
              provider: draft.provider,
              wire: providerConfig.type,
              ...(model === undefined ? {} : { model: model.model }),
            }),
          });
          return config;
        });
        const key =
          credential.kind === "provided"
            ? credential.apiKey
            : credential.kind === "none"
              ? ""
              : (await this.host.credential(draft.provider, providerConfig.api_key_env)).apiKey;
        if (key === undefined) throw new ModelFailure("AUTH", "原可信连接未提供可用凭证");
        this.host.assertOpen();
        signal.throwIfAborted();
        return await run(draft, config, key, signal);
      } catch (error) {
        draft.failure = error;
        throw error;
      }
    })();
    const finish = (): void => {
      if (
        (draft.capacity !== undefined &&
          !draft.capacity.owner.bindingSettled(draft.capacity.binding)) ||
        this.host.credentialsActive()
      ) {
        this.#blocked = true;
        throw new Error("原草稿请求或凭证关闭未确认；已停止后续操作及保存。", {
          cause: draft.failure,
        });
      }
      this.#active.delete(draft.name);
    };
    const settled = result.then(finish, finish);
    this.#operations.add(settled);
    void settled.then(
      () => this.#operations.delete(settled),
      () => {
        this.#blocked = true;
      },
    );
    return Object.freeze({ result, settled });
  }
}
