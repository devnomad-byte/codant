import { randomUUID } from "node:crypto";
import type {
  ModelSetupParams,
  ModelSetupResponse,
  ModelSetupSnapshot,
  ModelSetupProvidersResponse,
  ModelSetupModelsResponse,
} from "@codant/api/model-setup-protocol";
import { ModelSetupClientError } from "@codant/api/model-setup-client";
import type { ModelSetupTransport } from "./daemon-model-setup.js";
import type { SetupNotice } from "./model-setup-state.js";

type Write = Extract<ModelSetupParams, { expectedRevision: number }>;
type Payload = Write extends infer Item
  ? Item extends Write
    ? Omit<Item, "ownerId" | "draftId" | "operationId" | "expectedRevision">
    : never
  : never;
interface Attempt {
  readonly operationId: string;
  readonly action: ModelSetupParams["action"];
  readonly original: Promise<ModelSetupResponse>;
  cause?: unknown;
}

/** Original setup RPCs and private credential payloads never enter screen props or diagnostics. */
export class ModelSetupRequests {
  ownerId: string | undefined;
  draftId: string | undefined;
  snapshot: ModelSetupSnapshot | undefined;
  providers: ModelSetupProvidersResponse | undefined;
  models: ModelSetupModelsResponse | undefined;
  unknown = false;
  notice: SetupNotice | undefined;
  #last: Attempt | undefined;
  readonly #jobs = new Set<Promise<ModelSetupResponse>>();
  #closing: Promise<void> | undefined;
  #revision = 0;
  constructor(
    public source: ModelSetupTransport,
    private readonly changed: () => void,
    private readonly text: (chinese: string, english: string) => string,
  ) {}
  get busy(): boolean {
    return this.#jobs.size !== 0;
  }
  get operationId(): string | undefined {
    return this.#last?.operationId ?? this.snapshot?.operation?.operationId;
  }
  bind(source: ModelSetupTransport): void {
    if (source.owner === this.source.owner) return;
    this.source = source;
    this.#revision++;
    if (this.draftId !== undefined) {
      this.unknown = true;
      this.notice = [
        "连接已变化；保留原草稿与操作ID，按r查询，不自动重发。",
        "Connection changed. Press r to check the original draft and operation. No automatic retry.",
      ];
    }
    this.changed();
  }
  #available(): void {
    if (!this.source.ready || !this.source.supported || !this.source.isCurrent())
      throw new Error("Setup connection unavailable");
  }
  async #read(params: ModelSetupParams, mutation = false): Promise<ModelSetupResponse | undefined> {
    const source = this.source,
      revision = this.#revision,
      previous = this.#last;
    let dispatched = false;
    try {
      this.#available();
      const original = source.request(params);
      dispatched = true;
      this.#jobs.add(original);
      if (mutation)
        this.#last = {
          action: params.action,
          operationId:
            "operationId" in params
              ? (params.operationId ?? params.draftId)
              : "draftId" in params
                ? params.draftId
                : "",
          original,
        };
      void original.then(
        () => {
          this.#jobs.delete(original);
        },
        (cause: unknown) => {
          this.#jobs.delete(original);
          if (this.#last?.original === original) this.#last.cause = cause;
        },
      );
      this.changed();
      const response = await original;
      if (revision !== this.#revision || source !== this.source || !source.isCurrent()) {
        if (mutation) this.unknown = true;
        return undefined;
      }
      if (response.action === "providers") {
        if (this.ownerId !== undefined && response.ownerId !== this.ownerId)
          throw new Error("Setup owner changed");
        this.ownerId = response.ownerId;
        this.providers = response;
      } else if (response.action === "models") {
        if (response.ownerId !== this.ownerId || response.draftId !== this.draftId)
          throw new Error("Setup model page changed");
        this.models = response;
      } else {
        if (
          response.snapshot.ownerId !== this.ownerId ||
          response.snapshot.draftId !== this.draftId
        )
          throw new Error("Setup draft changed");
        this.snapshot = response.snapshot;
        this.unknown =
          response.snapshot.status === "unknown" || response.snapshot.status === "closing";
      }
      this.notice = undefined;
      return response;
    } catch (cause) {
      if (mutation && cause instanceof ModelSetupClientError && cause.kind === "not_sent")
        this.#last = previous;
      if (
        mutation &&
        dispatched &&
        !(cause instanceof ModelSetupClientError && cause.kind === "not_sent")
      )
        this.unknown = true;
      this.notice = this.unknown
        ? [
            "结果尚未确认；保留原ID，按r只读查询，不重发。",
            "Result unconfirmed. Press r to check the original ID without resending.",
          ]
        : [
            "操作未完成；原配置和草稿保留，请核实后继续。",
            "Operation incomplete. The original configuration and draft are retained.",
          ];
      return undefined;
    } finally {
      this.changed();
    }
  }
  async loadProviders(cursor?: string): Promise<void> {
    if (this.busy || this.draftId !== undefined) return;
    await this.#read({
      action: "providers",
      ...(this.ownerId === undefined ? {} : { ownerId: this.ownerId }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: 20,
    });
  }
  async create(
    provider: Extract<ModelSetupParams, { action: "create" }>["provider"],
  ): Promise<boolean> {
    if (this.busy || this.unknown || this.ownerId === undefined || this.draftId !== undefined)
      return false;
    const draftId = randomUUID();
    this.draftId = draftId;
    const response = await this.#read(
      { action: "create", ownerId: this.ownerId, draftId, provider },
      true,
    );
    if (response === undefined && !this.unknown) this.draftId = undefined;
    return response?.action === "create";
  }
  async write(payload: Payload): Promise<boolean> {
    const snapshot = this.snapshot;
    if (
      this.busy ||
      this.unknown ||
      snapshot === undefined ||
      snapshot.operation?.settled === false
    )
      return false;
    const request = {
      ...payload,
      ownerId: snapshot.ownerId,
      draftId: snapshot.draftId,
      operationId: randomUUID(),
      expectedRevision: snapshot.revision,
    } as Write;
    const response = await this.#read(request, true);
    return response !== undefined;
  }
  async query(): Promise<boolean> {
    if (this.ownerId === undefined || this.draftId === undefined) return false;
    const response = await this.#read({
      action: "query",
      ownerId: this.ownerId,
      draftId: this.draftId,
      ...(this.operationId === undefined || this.operationId === this.draftId
        ? {}
        : { operationId: this.operationId }),
    });
    return response?.action === "query";
  }
  async loadModels(cursor?: string): Promise<void> {
    const operation = this.snapshot?.operation;
    const id =
      this.models?.discoveryOperationId ??
      (operation?.action === "discover" ? operation.operationId : undefined);
    if (
      this.busy ||
      this.unknown ||
      this.ownerId === undefined ||
      this.draftId === undefined ||
      id === undefined
    )
      return;
    const old = this.models;
    const response = await this.#read({
      action: "models",
      ownerId: this.ownerId,
      draftId: this.draftId,
      discoveryOperationId: id,
      ...(cursor === undefined ? {} : { cursor }),
      limit: 20,
    });
    if (
      response?.action === "models" &&
      old !== undefined &&
      cursor !== undefined &&
      (response.revision !== old.revision ||
        response.discoveryOperationId !== old.discoveryOperationId)
    ) {
      this.models = old;
      this.notice = [
        "目录来源已变化；旧游标未采用，请重新发现或手填。",
        "The catalog changed. Discover again or enter the model ID.",
      ];
    }
    this.changed();
  }
  async cancel(): Promise<boolean> {
    if (this.draftId === undefined) return true;
    if (["committed", "cancelled"].includes(this.snapshot?.status ?? "")) return true;
    if (!(await this.query()) || this.unknown) return false;
    const snapshot = this.snapshot;
    if (snapshot === undefined || !this.source.isCurrent()) return false;
    if (snapshot.status === "committed" || snapshot.status === "cancelled") return true;
    const response = await this.#read(
      {
        action: "cancel",
        ownerId: snapshot.ownerId,
        draftId: snapshot.draftId,
        operationId: randomUUID(),
        expectedRevision: snapshot.revision,
        targetOperationId: snapshot.operation?.operationId ?? snapshot.draftId,
      },
      true,
    );
    const current =
      response !== undefined && "snapshot" in response ? response.snapshot : undefined;
    return current?.status === "cancelled" && current.operation?.settled !== false;
  }
  reset(): void {
    if (
      this.busy ||
      this.unknown ||
      (this.snapshot !== undefined &&
        this.snapshot.status !== "committed" &&
        this.snapshot.status !== "cancelled")
    )
      return;
    this.draftId = undefined;
    this.snapshot = undefined;
    this.models = undefined;
    this.#last = undefined;
    this.notice = undefined;
    this.changed();
  }
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      if (!(await this.cancel()))
        throw new Error(
          this.text(
            `首配关闭未确认；草稿ID ${this.draftId ?? "未创建"}，操作ID ${this.operationId ?? "未登记"} 与原资源保留。`,
            `Setup closure unconfirmed. Draft ${this.draftId ?? "none"} and operation ${this.operationId ?? "none"} retained.`,
          ),
        );
      const settled = await Promise.allSettled([...this.#jobs]);
      if (settled.some((result) => result.status === "rejected") || this.unknown)
        throw new Error(
          this.text(
            "首配原操作尚未确认，未丢弃原图。",
            "Original setup operation remains unconfirmed.",
          ),
        );
    })());
  }
}
