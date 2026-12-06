import { createHash } from "node:crypto";
import { CredentialManager } from "./credential-manager.js";
import { constructModelBinding } from "./bound-construction.js";
import { ModelDrafts } from "./draft.js";
import type { ModelDraftInput, ModelDraftOperation, ModelDraftSmokeInput } from "./draft.js";
import type { SmokeReport } from "./smoke.js";
import type { CredentialMetadata, CredentialResolution } from "./credential-types.js";
import { loadUserConfig } from "./config.js";
import { resolveModelEndpoint } from "./model-endpoint.js";
import type { ModelEndpointClass } from "./model-endpoint.js";
import { resolveModelBudgetContext } from "./model-budget-context.js";
import type { ModelContextBudget } from "./model-budget-context.js";
import type { ModelTable, ProviderTable, ResolvedConfig } from "./config.js";
import { resolveSearchPlan } from "../search/plan.js";
import type { SearchPlan, SearchPlanInput } from "../search/plan.js";
import { AnthropicMessagesAdapter } from "./anthropic.js";
import { ChatCompletionsAdapter } from "./chat.js";
import { OpenAIResponsesAdapter } from "./responses.js";
import type { BoundModel, WireAdapter, WireType } from "./types.js";
import { ConfigError, ModelFailure } from "./types.js";
import type { ModelBudgetScope } from "./token-budget.js";
import type { ModelAttemptAccounting } from "./attempt-accounting.js";
import { resolveCapacityConfig } from "./capacity-config.js";
import type { ResolvedModelCapacity } from "./capacity-config.js";
import { ModelCapacityOwner } from "./capacity-owner.js";
import type { ModelCapacitySnapshot } from "./capacity-view.js";
import type { ModelCapacityContext } from "./capacity-owner.js";
import type { CapacityBinding } from "./capacity-registry.js";
import type { CapacityForegroundTicket } from "./capacity-admission.js";
import type { ModelRequestLogMetadata, ModelRequestLogObserver } from "./request-log.js";
import { discoverIntoConfig, ModelDiscoveryFailure } from "./discover.js";
import type { DiscoverReport } from "./discover.js";
import { ModelConfigPublicationError } from "./config-publication.js";
import type { McpUserConfig } from "../mcp/user-config.js";
import { CapacityProbeStale } from "./capacity-probe.js";
import type {
  CapacityProbeInput,
  CapacityProbeOperation,
  CapacityProbePermit,
  CapacityProbeResult,
} from "./capacity-probe.js";

export interface ModelClientOptions {
  readonly configFile?: string;
  readonly authFile?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly capacityStatePath?: string;
  readonly requestLog?: ModelRequestLogObserver;
}

/** Trusted host reference only; never attach it to serializable BoundModel or model context. */
export interface ModelCapacityReference {
  readonly owner: ModelCapacityOwner;
  readonly binding: CapacityBinding;
  readonly configRevision: number;
  readonly context: ModelCapacityContext;
  readonly probe?: CapacityProbePermit;
  readonly log?: ModelRequestLogMetadata;
  readonly accounting?: ModelAttemptAccounting;
}

const PURPOSES = {
  task: "subtask",
  message: "conversation",
  compact: "compaction",
  review: "review",
  kimi: "search",
} as const satisfies Record<ModelBudgetScope["purpose"], ModelCapacityContext["purpose"]>;

/** A new accounting root cannot inherit another execution's host identity. */
function scopedCapacityContext(
  scope: ModelBudgetScope | undefined,
  requested: ModelCapacityContext | undefined,
  previous?: ModelCapacityContext,
): ModelCapacityContext {
  const inherited =
    scope === undefined || previous?.rootTaskId === scope.rootId ? previous : undefined;
  const selected = requested ?? {
    ...inherited,
    purpose: scope === undefined ? (inherited?.purpose ?? "conversation") : PURPOSES[scope.purpose],
    ...(scope === undefined ? {} : { rootTaskId: scope.rootId, taskId: scope.taskId }),
  };
  if (
    scope !== undefined &&
    ((selected.rootTaskId !== undefined && selected.rootTaskId !== scope.rootId) ||
      (selected.taskId !== undefined && selected.taskId !== scope.taskId))
  )
    throw new ModelFailure("INVALID", "模型容量归属与原任务预算不一致，未发送请求");
  const rootTaskId = selected.rootTaskId ?? scope?.rootId;
  const taskId = selected.taskId ?? scope?.taskId;
  const sessionId = selected.sessionId;
  return Object.freeze({
    purpose: selected.purpose,
    ...(rootTaskId === undefined ? {} : { rootTaskId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(sessionId === undefined ? {} : { sessionId }),
  });
}

function ordered<T>(record: Readonly<Record<string, T>>): [string, T][] {
  return Object.entries(record).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

function capacityIdentity(config: ResolvedConfig, capacity: ResolvedModelCapacity): string {
  return JSON.stringify([
    capacity.maxWaitMs,
    capacity.maxPending,
    capacity.maxPendingPerPrincipal,
    ordered(capacity.groups).map(([id, group]) => [
      id,
      group.scope,
      group.maxConcurrency,
      group.rpm,
      group.tpm,
      group.inputTpm,
      group.outputTpm,
      group.sourceKind,
      group.source,
      group.observedAt,
    ]),
    ordered(capacity.providerGroups).map(([name, ids]) => [name, [...ids].sort()]),
    ordered(capacity.modelGroups).map(([name, ids]) => [name, [...ids].sort()]),
    ordered(capacity.mcpGroups ?? {}).map(([name, ids]) => [name, [...ids].sort()]),
    ordered(config.providers).map(([name, provider]) => [
      name,
      provider.type,
      resolveModelEndpoint(provider.base_url).baseUrl,
    ]),
    ordered(config.models).map(([name, model]) => [name, model.provider, model.model]),
  ]);
}

export interface ModelListItem {
  readonly alias: string;
  readonly provider: string;
  readonly model: string;
  readonly wire: string;
  readonly baseUrl: string;
  readonly credential: "env" | "auth-file" | "missing" | "none";
  readonly credentialStatus?: Readonly<Pick<CredentialMetadata, "source" | "verification">>;
  readonly envNames: readonly string[];
  readonly contextWindow: number;
  readonly capabilities: readonly string[];
  readonly isDefault: boolean;
  readonly contextBudget?: ModelContextBudget;
  readonly endpointClass?: ModelEndpointClass;
  readonly inferenceLocation?: "unknown";
  readonly modelOrigin?: "discovered" | "manual" | "unrecorded";
}

/** Serializable trusted target facts; credentials and live binding owners are never included. */
export interface ModelTargetIdentity {
  readonly version: 1;
  readonly configSource: string;
  readonly alias: string;
  readonly provider: string;
  readonly model: string;
  readonly wire: WireType;
  readonly baseUrl: string;
  readonly capabilities: readonly string[];
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
  readonly contextBudget: ModelContextBudget;
  readonly fingerprint: string;
}

export class ModelTargetChangedError extends ConfigError {
  readonly code = "MODEL_TARGET_CHANGED";
  constructor() {
    super("模型目标或配置来源已变化；请重新核实并选择，未绑定新模型。");
  }
}

function targetIdentityKey(target: Omit<ModelTargetIdentity, "fingerprint">): string {
  return JSON.stringify([
    target.version,
    target.configSource,
    target.alias,
    target.provider,
    target.model,
    target.wire,
    target.baseUrl,
    target.capabilities,
    target.contextWindow,
    target.maxOutputTokens ?? null,
    target.contextBudget.source,
    target.contextBudget.serviceVerified,
  ]);
}

/** Project only this selected target from the same trusted configuration used by bind. */
function projectModelTarget(config: ResolvedConfig, alias?: string): ModelTargetIdentity {
  const target = alias ?? config.defaultModel;
  if (target === undefined || !Object.hasOwn(config.models, target))
    throw new ConfigError("目标模型未配置，请先查看当前模型配置");
  const model = config.models[target];
  const provider =
    model === undefined || !Object.hasOwn(config.providers, model.provider)
      ? undefined
      : config.providers[model.provider];
  if (model === undefined || provider === undefined || typeof config.configSource !== "string")
    throw new ConfigError("目标模型或可信配置来源不可用");
  const endpoint = resolveModelEndpoint(provider.base_url);
  const budget = resolveModelBudgetContext(model, endpoint.endpointClass);
  const metadata = {
    version: 1 as const,
    configSource: config.configSource,
    alias: target,
    provider: model.provider,
    model: model.model,
    wire: provider.type,
    baseUrl: endpoint.baseUrl,
    capabilities: Object.freeze([...new Set(model.capabilities ?? [])].sort()),
    contextWindow: budget.contextWindow,
    ...(budget.maxOutputTokens === undefined ? {} : { maxOutputTokens: budget.maxOutputTokens }),
    contextBudget: budget.contextBudget,
  };
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        targetIdentityKey(metadata),
        provider.auth ?? "credential",
        provider.api_key_env ?? null,
        model.chat_max_tokens_field ?? null,
        model.web_search ?? null,
        config.webSearch ?? null,
      ]),
    )
    .digest("hex");
  return Object.freeze({ ...metadata, fingerprint });
}

/** wire 单点分派（zcode 同款结构）：新增厂商只加配置不改代码。 */
export function adapterForWire(
  wire: WireType,
  fetchImpl?: typeof globalThis.fetch,
  capacityFor?: (bound: BoundModel) => ModelCapacityReference,
): WireAdapter {
  if (wire === "anthropic-messages") return new AnthropicMessagesAdapter(fetchImpl, capacityFor);
  if (wire === "openai-responses") return new OpenAIResponsesAdapter(fetchImpl, capacityFor);
  return new ChatCompletionsAdapter(fetchImpl, capacityFor);
}

/**
 * 模型客户端（DDD 05 §6）：bind=读当前 config+auth 生成冻结快照（D8）；
 * 每次 bind 重读文件——auth.toml 改动下一次请求即生效（动态切换，M06）。
 */
export class ModelClient {
  readonly #options: ModelClientOptions;
  readonly #credentials: CredentialManager;
  readonly #searchInputs = new WeakMap<BoundModel, SearchPlanInput>();
  readonly #capacity: ModelCapacityOwner;
  readonly #capacityBindings = new WeakMap<BoundModel, ModelCapacityReference>();
  readonly #capacityReady: Promise<void>;
  readonly #drafts: ModelDrafts;
  #capacityIdentity: string | undefined;
  #capacityRevision = 0;
  #configTail: Promise<void> = Promise.resolve();
  #discoveryPublicationTail: Promise<void> = Promise.resolve();
  #discoveryPublicationFailure: ModelConfigPublicationError | undefined;
  #discoveryPublicationPending = 0;
  #pendingConfig = 0;
  readonly #discoveries = new Set<Promise<DiscoverReport[]>>();
  readonly #probeRuns = new Set<Promise<void>>();
  #closed = false;
  #draining: Promise<void> | undefined;
  #drainConfirmed = false;

  constructor(options: ModelClientOptions = {}) {
    this.#options = options;
    this.#capacity = new ModelCapacityOwner(undefined, options.requestLog);
    this.#credentials = new CredentialManager(
      options.authFile === undefined ? {} : { authFile: options.authFile },
    );
    this.#capacityReady =
      options.capacityStatePath === undefined
        ? Promise.resolve()
        : this.#capacity.initialize(options.capacityStatePath);
    this.#drafts = new ModelDrafts({
      assertOpen: () => this.#assertOpen(),
      startup: (signal) => this.waitForStartup(signal),
      withConfig: (select) => this.#withConfig(select),
      capacity: () => ({ owner: this.#capacity, revision: this.#capacityRevision }),
      credential: (provider, env) => this.resolveCredential(provider, env),
      credentialsActive: () => this.#credentials.hasActiveWork,
      register: (bound, search, capacity) => {
        this.#searchInputs.set(bound, search);
        this.#capacityBindings.set(bound, capacity);
      },
      adapter: (bound) => this.adapterFor(bound),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
  }

  ready(): Promise<void> {
    return this.#capacityReady;
  }
  get requestLogFailures(): number {
    return this.#capacity.requestLog.failures;
  }

  get hasActiveWork(): boolean {
    return (
      this.#pendingConfig > 0 ||
      this.#discoveryPublicationFailure !== undefined ||
      this.#discoveryPublicationPending > 0 ||
      this.#discoveries.size > 0 ||
      this.#probeRuns.size > 0 ||
      this.#credentials.hasActiveWork ||
      this.#drafts.hasActiveWork ||
      this.#capacity.hasActiveWork
    );
  }

  /** Zero until trusted config has been read; repeated identical reads preserve this revision. */
  get capacityRevision(): number {
    return this.#capacityRevision;
  }

  readCapacity(): Promise<ModelCapacitySnapshot> {
    return this.#withConfig(() => this.#capacity.snapshot());
  }

  capacitySnapshot(): ModelCapacitySnapshot {
    return this.#capacity.snapshot();
  }

  beginForeground(): CapacityForegroundTicket {
    return this.#capacity.beginForeground();
  }

  observeCapacity(listener: (seq: string) => void): () => void {
    return this.#capacity.observe(listener);
  }

  /** Preparation only; each later request still uses the original capacity admission. */
  async waitForStartup(callerSignal?: AbortSignal): Promise<void> {
    await this.#capacityReady;
    const signal =
      callerSignal === undefined
        ? this.#capacity.lifetimeSignal
        : AbortSignal.any([this.#capacity.lifetimeSignal, callerSignal]);
    signal.throwIfAborted();
    if (this.#capacity.snapshot().startupUntilMonoMs === null) return;
    await new Promise<void>((resolve, reject) => {
      let unsubscribe: (() => void) | undefined;
      let settled = false;
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        unsubscribe?.();
        signal.removeEventListener("abort", aborted);
        settle();
      };
      const aborted = (): void => finish(() => reject(signal.reason));
      const check = (): void => {
        try {
          signal.throwIfAborted();
          const state = this.#capacity.snapshot();
          if (state.startupUntilMonoMs === null || state.status === "sealed") finish(resolve);
        } catch (error) {
          finish(() => reject(error));
        }
      };
      try {
        signal.addEventListener("abort", aborted, { once: true });
        unsubscribe = this.#capacity.observe(check);
        check();
      } catch (error) {
        finish(() => reject(error));
      }
    });
  }

  /** Explicit recovery is exactly one ordinary model request, without tools or project data. */
  startCapacityProbe(input: CapacityProbeInput): CapacityProbeOperation {
    this.#assertOpen();
    input.assertAuthorized?.();
    if (this.#probeRuns.size >= 128) throw new ModelFailure("RATE_LIMIT", "恢复探测操作已满");
    const selected = Object.freeze({ ...input });
    const signal = AbortSignal.any([
      this.#capacity.lifetimeSignal,
      AbortSignal.timeout(30_000),
      ...(selected.signal === undefined ? [] : [selected.signal]),
    ]);
    let permit: CapacityProbePermit | undefined;
    const result = (async (): Promise<CapacityProbeResult> => {
      try {
        signal.throwIfAborted();
        const original = await this.bind(selected.alias, undefined, { purpose: "probe" });
        signal.throwIfAborted();
        const reference = this.capacityFor(original);
        const bound: BoundModel = Object.freeze({
          ...original,
          maxOutputTokens: 16,
          retry: Object.freeze({ ...original.retry, maxRetries: 0 }),
        });
        permit = this.#capacity.prepareProbe(reference.binding, bound, selected);
        this.#capacityBindings.set(bound, Object.freeze({ ...reference, probe: permit }));
        const response = await this.adapterFor(bound).complete(bound, {
          messages: [{ role: "user", content: "Reply OK." }],
          maxOutputTokens: 16,
          signal,
        });
        const valid =
          !signal.aborted &&
          response.finishReason === "stop" &&
          response.text.trim().length > 0 &&
          response.toolCalls.length === 0 &&
          (response.searchCalls?.length ?? 0) === 0 &&
          response.nativeSearch === undefined;
        return { status: this.#capacity.completeProbe(permit, valid) };
      } catch (error) {
        return {
          status:
            permit === undefined
              ? error instanceof CapacityProbeStale
                ? "stale"
                : "failed"
              : this.#capacity.completeProbe(permit, false),
          failureCode:
            error instanceof ModelFailure ? error.code : signal.aborted ? "TIMEOUT" : "INVALID",
        };
      }
    })();
    const settled = result.then(() =>
      permit === undefined ? undefined : this.#capacity.probeSettled(permit),
    );
    this.#probeRuns.add(settled);
    void settled.then(
      () => this.#probeRuns.delete(settled),
      () => this.#probeRuns.delete(settled),
    );
    return Object.freeze({ result, settled });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#capacity.close();
  }

  drain(): Promise<void> {
    this.close();
    return (this.#draining ??= (async () => {
      const results = await Promise.allSettled([
        this.#configTail,
        this.#discoveryPublicationTail,
        this.#credentials.drain(),
        this.#capacity.drain(),
        this.#drafts.drain(),
        ...this.#probeRuns,
        ...[...this.#discoveries].map((original) =>
          original.then(
            () => undefined,
            () => undefined,
          ),
        ),
      ]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed !== undefined) throw failed.reason;
      if (this.hasActiveWork) throw new Error("原模型资源排空未确认");
      this.#drainConfirmed = true;
    })());
  }

  confirmsShutdownUnsent(accounting: ModelAttemptAccounting, signal: AbortSignal): boolean {
    return (
      this.#drainConfirmed &&
      !this.hasActiveWork &&
      this.#capacity.confirmsShutdownUnsent(accounting, signal)
    );
  }

  #assertOpen(): void {
    if (this.#closed) throw new ModelFailure("INVALID", "模型客户端已关闭，不能开始新请求");
  }

  /** Existing physical owners may retrieve their original reference while closing. */
  capacityFor(bound: BoundModel): ModelCapacityReference {
    const reference = this.#capacityBindings.get(bound);
    if (reference === undefined)
      throw new ModelFailure("INVALID", "模型快照不属于当前客户端，未绑定共享容量");
    return reference;
  }

  /** Capture only the server configured in this host's original trusted file. */
  capacityForMcp(
    name: string,
    snapshot: McpUserConfig,
    context: Omit<ModelCapacityContext, "purpose"> = {},
  ): Promise<ModelCapacityReference> {
    return this.#withConfig((config) => {
      if (
        snapshot.capacity_groups === undefined ||
        JSON.stringify(config.mcpServers?.[name]) !== JSON.stringify(snapshot)
      )
        throw new ModelFailure(
          "INVALID",
          "MCP原可信配置已改变或未关联容量组，请刷新原服务器后重试",
        );
      return Object.freeze({
        owner: this.#capacity,
        binding: this.#capacity.bind({ kind: "mcp", name }),
        configRevision: this.#capacityRevision,
        context: Object.freeze({ ...context, purpose: "mcp" as const }),
        log: Object.freeze({ provider: name }),
      });
    });
  }

  /** Discovery and binding share this host's original credential resource owner. */
  resolveCredential(provider: string, apiKeyEnv?: string): Promise<CredentialResolution> {
    this.#assertOpen();
    return this.#credentials.resolve(provider, apiKeyEnv);
  }

  loginCredential(
    ...input: Parameters<CredentialManager["login"]>
  ): ReturnType<CredentialManager["login"]> {
    this.#assertOpen();
    return this.#credentials.login(...input);
  }

  readCredentialMetadata(
    ...input: Parameters<CredentialManager["getMetadata"]>
  ): ReturnType<CredentialManager["getMetadata"]> {
    this.#assertOpen();
    return this.#credentials.getMetadata(...input);
  }

  startDraftDiscovery(input: ModelDraftInput): ModelDraftOperation<readonly string[]> {
    return this.#drafts.discovery(input);
  }

  startDraftSmoke(input: ModelDraftSmokeInput): ModelDraftOperation<SmokeReport> {
    return this.#drafts.smoke(input);
  }

  adapterFor(bound: BoundModel): WireAdapter {
    this.#assertOpen();
    this.capacityFor(bound);
    return adapterForWire(bound.wire, this.#options.fetchImpl, (snapshot) =>
      this.capacityFor(snapshot),
    );
  }

  /** DDD18：只使用bind同次配置的搜索快照，热更从下一次bind生效。 */
  async resolveWebSearch(bound: BoundModel): Promise<SearchPlan> {
    this.#assertOpen();
    const input = this.#searchInputs.get(bound);
    if (input === undefined) {
      throw new ModelFailure("INVALID", "[web_search] 模型搜索快照缺失；请重新绑定模型后重试");
    }
    return resolveSearchPlan(input);
  }

  /** Reuse a selected model/search snapshot with this original task's accounting scope. */
  scopeBound(
    snapshot: BoundModel,
    scope?: ModelBudgetScope,
    context?: ModelCapacityContext,
  ): BoundModel {
    this.#assertOpen();
    const search = this.#searchInputs.get(snapshot);
    if (search === undefined)
      throw new ModelFailure("INVALID", "模型快照不属于当前客户端，未绑定执行预算。");
    const { budgetScope: originalScope, ...selection } = snapshot;
    void originalScope;
    const bound: BoundModel = Object.freeze({
      ...selection,
      ...(scope === undefined ? {} : { budgetScope: scope }),
    });
    const original = this.capacityFor(snapshot);
    if (original.accounting !== undefined)
      throw new ModelFailure("INVALID", "后台记忆模型快照不可重绑定为其它执行来源");
    const capacity = Object.freeze({
      owner: original.owner,
      binding: original.binding,
      configRevision: original.configRevision,
      ...(original.log === undefined ? {} : { log: original.log }),
      context: scopedCapacityContext(scope, context, original.context),
    });
    if (capacity.context.purpose !== "memory")
      this.#capacity.noteForegroundBinding(capacity.context.taskId, capacity.binding);
    this.#searchInputs.set(bound, search);
    this.#capacityBindings.set(bound, capacity);
    return bound;
  }

  /** select is synchronous: capture capacity identity before allowing another config read. */
  #withConfig<T>(select: (config: ResolvedConfig) => T): Promise<T> {
    if (this.#closed) return Promise.reject(new ModelFailure("INVALID", "模型客户端已关闭"));
    if (this.#pendingConfig >= 128)
      return Promise.reject(new ModelFailure("RATE_LIMIT", "模型配置读取队列已满"));
    this.#pendingConfig += 1;
    const job = this.#configTail.then(async () => {
      await this.#capacityReady;
      this.#assertOpen();
      const config = await loadUserConfig(this.#options.configFile);
      this.#assertOpen();
      const originalCapacity =
        config.modelCapacity ??
        resolveCapacityConfig(undefined, config.providers, config.models, config.mcpServers);
      const capacity = this.#drafts.overlay(config, originalCapacity);
      const identity = capacityIdentity(config, capacity);
      if (identity !== this.#capacityIdentity) {
        const revision = this.#capacityRevision + 1;
        this.#capacity.apply(revision, capacity);
        this.#capacityIdentity = identity;
        this.#capacityRevision = revision;
      }
      return select(config);
    });
    this.#configTail = job.then(
      () => {
        this.#pendingConfig -= 1;
      },
      () => {
        this.#pendingConfig -= 1;
      },
    );
    return job;
  }

  /** Host hunt checks read the same trusted configFile as model binding. Never a wire response. */
  async readHuntCheckConfig(): Promise<ResolvedConfig> {
    return this.#withConfig((config) => config);
  }

  /** Discovery uses the same user config source, without requiring model credentials. */
  async readProjectDocConfig(): Promise<ResolvedConfig["projectDoc"]> {
    return this.#withConfig((config) => config.projectDoc);
  }

  /** Provider-only discovery uses this host's config, credentials and original capacity owner. */
  discover(
    options: {
      readonly provider?: string;
      readonly bootstrap?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<DiscoverReport[]> {
    this.#assertOpen();
    if (this.#discoveryPublicationFailure !== undefined)
      return Promise.reject(this.#discoveryPublicationFailure);
    if (this.#discoveries.size >= 128)
      return Promise.reject(new ModelFailure("RATE_LIMIT", "模型发现等待已满，未开始新请求"));
    const signal = AbortSignal.any([
      this.#capacity.lifetimeSignal,
      ...(options.signal === undefined ? [] : [options.signal]),
    ]);
    const original = discoverIntoConfig({
      ...options,
      ...(this.#options.configFile === undefined ? {} : { configFile: this.#options.configFile }),
      ...(this.#options.fetchImpl === undefined ? {} : { fetchImpl: this.#options.fetchImpl }),
      signal,
      withPublication: (operation) => {
        if (this.#discoveryPublicationPending >= 128)
          return Promise.reject(new ModelFailure("RATE_LIMIT", "模型配置发布等待已满"));
        this.#discoveryPublicationPending += 1;
        let resolveResult!: (reports: DiscoverReport[]) => void;
        let rejectResult!: (reason: unknown) => void;
        const result = new Promise<DiscoverReport[]>((resolve, reject) => {
          resolveResult = resolve;
          rejectResult = reject;
        });
        let entered = false;
        let cancelled = false;
        const cancelWaiting = (): void => {
          if (entered || cancelled) return;
          cancelled = true;
          signal.removeEventListener("abort", cancelWaiting);
          rejectResult(new ModelDiscoveryFailure("unknown"));
        };
        signal.addEventListener("abort", cancelWaiting, { once: true });
        if (signal.aborted) cancelWaiting();
        // Cancellation may reject the waiter, but never advances the original predecessor.
        const queued = this.#discoveryPublicationTail.then(() => {
          if (cancelled || signal.aborted) throw new ModelDiscoveryFailure("unknown");
          entered = true;
          signal.removeEventListener("abort", cancelWaiting);
          return operation();
        });
        void queued.then(
          (reports) => {
            signal.removeEventListener("abort", cancelWaiting);
            resolveResult(reports);
          },
          (error: unknown) => {
            signal.removeEventListener("abort", cancelWaiting);
            rejectResult(error);
          },
        );
        this.#discoveryPublicationTail = queued.then(
          () => {
            this.#discoveryPublicationPending -= 1;
          },
          (error: unknown) => {
            this.#discoveryPublicationPending -= 1;
            if (
              error instanceof ModelConfigPublicationError &&
              (error.renameDispatched || error.lockUnconfirmed)
            ) {
              this.#discoveryPublicationFailure = error;
              throw error;
            }
          },
        );
        void this.#discoveryPublicationTail.catch(() => undefined);
        return result;
      },
      credentialResolver: (provider, apiKeyEnv) => this.resolveCredential(provider, apiKeyEnv),
      capacityResolver: (provider, snapshot) =>
        this.#withConfig((config) => {
          const current = Object.hasOwn(config.providers, provider)
            ? config.providers[provider]
            : undefined;
          if (current === undefined || JSON.stringify(current) !== JSON.stringify(snapshot))
            throw new ModelDiscoveryFailure("invalid");
          return Object.freeze({
            owner: this.#capacity,
            binding: this.#capacity.bind({ kind: "provider", name: provider }),
            configRevision: this.#capacityRevision,
            context: Object.freeze({ purpose: "discovery" as const }),
            log: Object.freeze({ provider, wire: snapshot.type }),
          });
        }),
    }).then((reports) => {
      if (this.#discoveryPublicationFailure !== undefined) throw this.#discoveryPublicationFailure;
      return reports;
    });
    this.#discoveries.add(original);
    void original.then(
      () => this.#discoveries.delete(original),
      () => this.#discoveries.delete(original),
    );
    return original;
  }

  /** Read selection facts without resolving credentials or retaining a live BoundModel. */
  readTarget(alias?: string): Promise<ModelTargetIdentity> {
    return this.#withConfig((config) => projectModelTarget(config, alias));
  }

  async bind(
    alias?: string,
    budgetScope?: ModelBudgetScope,
    context?: ModelCapacityContext,
    accounting?: ModelAttemptAccounting,
    expectedTarget?: ModelTargetIdentity,
  ): Promise<BoundModel> {
    const attribution = scopedCapacityContext(budgetScope, context);
    if (accounting !== undefined && (budgetScope !== undefined || attribution.purpose !== "memory"))
      throw new ModelFailure("INVALID", "后台记忆独立计量不可绑定用户任务预算");
    const transition = this.#capacity.beginForegroundBinding(
      attribution.purpose === "memory" ? undefined : attribution.taskId,
    );
    try {
      const { config, target, model, provider, capacity } = await this.#withConfig((config) => {
        if (expectedTarget !== undefined) {
          let current: ModelTargetIdentity;
          try {
            current = projectModelTarget(config, alias);
          } catch (cause) {
            if (cause instanceof ConfigError) throw new ModelTargetChangedError();
            throw cause;
          }
          if (
            expectedTarget.fingerprint !== current.fingerprint ||
            targetIdentityKey(expectedTarget) !== targetIdentityKey(current)
          )
            throw new ModelTargetChangedError();
        }
        const target = alias ?? config.defaultModel;
        if (target === undefined)
          throw new ConfigError(
            "未指定模型且 config.toml 没有 default_model；请配置 [models.*] 或传模型别名",
          );
        const model = config.models[target];
        if (model === undefined)
          throw new ConfigError(`模型 '${target}' 不存在；config.toml 的 models 表中没有此别名`);
        const provider = config.providers[model.provider];
        if (provider === undefined)
          throw new ConfigError(`模型 '${target}' 引用了未知 provider '${model.provider}'`);
        const capacity = Object.freeze({
          owner: this.#capacity,
          binding: this.#capacity.bind({ kind: "model", name: target }),
          configRevision: this.#capacityRevision,
          context: attribution,
          ...(accounting === undefined ? {} : { accounting }),
          log: Object.freeze({
            provider: model.provider,
            model: target,
            wire: provider.type,
            ...(accounting === undefined ? {} : { memory: accounting.source }),
          }),
        });
        if (attribution.purpose !== "memory")
          this.#capacity.noteForegroundBinding(attribution.taskId, capacity.binding);
        return { config, target, model, provider, capacity };
      });
      const credential: CredentialResolution =
        provider.auth === "none"
          ? { apiKey: "", envNames: [] }
          : await this.resolveCredential(model.provider, provider.api_key_env);
      this.#assertOpen();
      if (credential.apiKey === undefined) {
        const names = credential.envNames.join("/");
        throw new ModelFailure(
          "AUTH",
          `Provider '${model.provider}' 的密钥未找到：在 ~/.codant/auth.toml 写入 [${model.provider}] 分节，或设置环境变量 ${names}`,
        );
      }
      const { bound, searchInput } = constructModelBinding(
        config,
        target,
        model,
        provider,
        credential.apiKey,
        budgetScope,
      );
      this.#searchInputs.set(bound, searchInput);
      this.#capacityBindings.set(bound, capacity);
      return bound;
    } finally {
      transition?.release();
    }
  }

  async list(): Promise<ModelListItem[]> {
    const config = await this.#withConfig((config) => config);
    const items: ModelListItem[] = [];
    for (const [alias, model] of Object.entries(config.models)) {
      this.#assertOpen();
      const provider: ProviderTable | undefined = config.providers[model.provider];
      const metadata: CredentialMetadata =
        provider?.auth === "none"
          ? { source: "none", verification: "configured-unverified", envNames: [] }
          : await this.#credentials.getMetadata(model.provider, provider?.api_key_env);
      const endpoint = provider === undefined ? undefined : resolveModelEndpoint(provider.base_url);
      const budget = resolveModelBudgetContext(model, endpoint?.endpointClass ?? "remote");
      items.push({
        alias,
        provider: model.provider,
        model: model.model,
        modelOrigin: model.origin ?? "unrecorded",
        wire: provider?.type ?? "unknown",
        baseUrl: endpoint?.baseUrl ?? "unknown",
        credential: metadata.source === "keyring" ? "auth-file" : metadata.source,
        credentialStatus: { source: metadata.source, verification: metadata.verification },
        envNames: metadata.envNames,
        contextWindow: budget.contextWindow,
        contextBudget: budget.contextBudget,
        ...(endpoint === undefined
          ? {}
          : {
              endpointClass: endpoint.endpointClass,
              inferenceLocation: endpoint.inferenceLocation,
            }),
        capabilities: capabilitiesOf(model),
        isDefault: config.defaultModel === alias,
      });
    }
    return items;
  }
}

function capabilitiesOf(model: ModelTable): string[] {
  return model.capabilities === undefined ? [] : [...model.capabilities];
}
