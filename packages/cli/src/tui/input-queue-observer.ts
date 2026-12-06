import type { TuiInputQueue, QueueChange } from "./connection-input-queue.js";
import type {
  QueuedInputBody,
  SavedQueueInput,
  SavedQueuePage,
} from "@codant/api/session-queue-protocol";

type QueueClient = TuiInputQueue["client"];
type Page = Awaited<ReturnType<QueueClient["list"]>>;
type Activity = Awaited<ReturnType<QueueClient["activity"]>>;
type Claim = Awaited<ReturnType<QueueClient["claim"]>>;
type Permissions = NonNullable<Awaited<ReturnType<QueueClient["activityPermissions"]>>>;
type PermissionRead = { readonly epoch: number; readonly value: Permissions | undefined };
export interface InputQueueState {
  readonly phase: "disconnected" | "unsupported" | "loading" | "ready" | "failed";
  readonly sessionId?: string;
  readonly page?: Page;
  readonly activity?: Activity;
  readonly permissions?: Permissions;
  readonly control?: Claim;
  readonly reason?: string;
}

function withoutPermissions(state: InputQueueState): InputQueueState {
  const { permissions, ...current } = state;
  void permissions;
  return current;
}

/** Selected-session metadata only. A notification requests a fresh page, never a local task. */
export class InputQueueObserver {
  #state: InputQueueState;
  #closed = false;
  #dirty = false;
  #subscription: string | undefined;
  #observing = false;
  #starting: Promise<void> | undefined;
  #loading: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #permissionEpoch = 0;
  #permissionHolds = 0;

  constructor(
    readonly pair: TuiInputQueue,
    readonly sessionId: string,
    readonly isCurrent: () => boolean,
    readonly publish: (state: InputQueueState) => void,
    readonly beforeObserve: Promise<void>,
    readonly instanceId?: string,
    readonly canPublishPermissions: () => boolean = () => true,
    private readonly ascii = false,
  ) {
    this.#state = { phase: "loading", sessionId };
  }

  get current(): boolean {
    return !this.#closed && this.isCurrent() && this.pair.client.supported;
  }

  async savedPage(cursor?: string): Promise<SavedQueuePage | undefined> {
    await this.start();
    const subscriptionId = this.#subscription;
    if (!this.current || subscriptionId === undefined)
      throw new Error("The original input observation is not ready");
    const page = await this.pair.client.saved?.({
      view: "list",
      scopeSessionId: this.sessionId,
      subscriptionId,
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (
      !this.current ||
      this.#subscription !== subscriptionId ||
      (page !== undefined && this.instanceId !== undefined && page.instanceId !== this.instanceId)
    )
      throw new Error("The original saved queue observation changed");
    return page?.view === "list" ? page : undefined;
  }

  async savedBody(page: SavedQueuePage, entry: SavedQueueInput): Promise<QueuedInputBody> {
    const read = this.pair.body.readSaved;
    if (!this.current || this.#subscription !== page.subscriptionId || read === undefined)
      throw new Error("The original saved input observation is not current");
    const body = await read(page, entry);
    if (!this.current || this.#subscription !== page.subscriptionId)
      throw new Error("The original saved input observation changed");
    return body;
  }

  #show(value: InputQueueState): void {
    if (!this.current) return;
    this.#state = value;
    this.publish(value);
  }

  failed(error: unknown): void {
    this.#show({
      ...withoutPermissions(this.#state),
      phase: "failed",
      reason:
        error instanceof Error
          ? error.message
          : this.ascii
            ? "The input queue status is unconfirmed. Refresh the queue."
            : "输入队列状态未确认，请重新查询。",
    });
  }

  async #permissions(): Promise<PermissionRead> {
    const epoch = this.#permissionEpoch;
    try {
      const result = await this.pair.client.activityPermissions(this.sessionId);
      return { epoch, value: result };
    } catch {
      // This read is optional; failures cannot make an old snapshot authoritative.
      return { epoch, value: undefined };
    }
  }

  #confirmed(read: PermissionRead): Permissions | undefined {
    return this.current &&
      !this.#dirty &&
      this.#permissionHolds === 0 &&
      this.canPublishPermissions() &&
      read.epoch === this.#permissionEpoch
      ? read.value
      : undefined;
  }

  refreshPermissions(): void {
    if (!this.current) return;
    this.#permissionEpoch++;
    this.#dirty = true;
    void this.refresh().catch((error: unknown) => this.failed(error));
  }

  /** A local mode write makes old observations provisional until its ACK and a fresh read. */
  suspendPermissions(): () => void {
    if (!this.current) return () => undefined;
    this.#permissionHolds++;
    this.#permissionEpoch++;
    this.#show(withoutPermissions(this.#state));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#permissionHolds--;
      if (this.#permissionHolds !== 0 || !this.current) return;
      this.#dirty = true;
      void this.refresh().catch((error: unknown) => this.failed(error));
    };
  }

  start(): Promise<void> {
    if (this.#starting === undefined) {
      this.#observing = true;
      const action = this.#start().finally(() => {
        this.#observing = false;
        if (this.#dirty && this.#subscription !== undefined && this.current)
          void this.refresh().catch((error: unknown) => this.failed(error));
      });
      this.#starting = action;
      void action.catch(() => {
        if (this.#starting === action) this.#starting = undefined;
      });
    }
    return this.#starting;
  }

  async #start(): Promise<void> {
    await this.beforeObserve;
    if (!this.current) return;
    this.#show({ phase: "loading", sessionId: this.sessionId });
    const page = await this.pair.client.observe(this.sessionId);
    this.#subscription = page.subscriptionId;
    if (!this.current) return;
    if (this.pair.client.takePendingChange(page.subscriptionId) !== undefined) {
      this.#dirty = true;
      this.#permissionEpoch++;
    }
    const activity = await this.pair.client.activity(this.sessionId);
    const read = await this.#permissions();
    const permissions = this.#confirmed(read);
    this.#show({
      phase: "ready",
      sessionId: this.sessionId,
      page,
      activity,
      ...(permissions === undefined ? {} : { permissions }),
    });
    if (this.#dirty && this.current) await this.#read();
  }

  changed(event: QueueChange): void {
    if (!this.current || event.sessionId !== this.sessionId) return;
    if (this.#subscription !== undefined && event.subscriptionId !== this.#subscription) return;
    this.#permissionEpoch++;
    this.#show(withoutPermissions(this.#state));
    // Includes the window after the shared client registered, but before our await resumed.
    if (this.#subscription === undefined || this.#observing || this.#loading !== undefined) {
      this.#dirty = true;
      return;
    }
    this.#dirty = true;
    void this.refresh().catch((error: unknown) => this.failed(error));
  }

  refresh(cursor?: string): Promise<void> {
    if (this.#observing || this.#subscription === undefined) return this.start();
    if (this.#loading !== undefined) return this.#loading;
    if (!this.current) return Promise.reject(this.#staleSession());
    const action = this.#read(cursor);
    this.#loading = action;
    void action.then(
      () => {
        if (this.#loading === action) this.#loading = undefined;
      },
      () => {
        if (this.#loading === action) this.#loading = undefined;
      },
    );
    return action;
  }

  async #read(cursor?: string): Promise<void> {
    this.#show({ ...this.#state, phase: "loading" });
    do {
      this.#dirty = false;
      const page = await this.pair.client.list({
        sessionId: this.sessionId,
        limit: 20,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!this.current) return;
      const activity = await this.pair.client.activity(this.sessionId);
      if (!this.current) return;
      const read = await this.#permissions();
      if (!this.current) return;
      const permissions = this.#confirmed(read);
      this.#show({
        phase: "ready",
        sessionId: this.sessionId,
        page,
        activity,
        ...(permissions === undefined ? {} : { permissions }),
        ...(this.#state.control === undefined ? {} : { control: this.#state.control }),
      });
      cursor = undefined;
    } while (this.#dirty && this.current);
  }

  async nextPage(): Promise<void> {
    if (this.#state.page?.nextCursor !== undefined) await this.refresh(this.#state.page.nextCursor);
  }

  async claim(
    permissionCeiling: Parameters<QueueClient["claim"]>[0]["permissionCeiling"],
  ): Promise<Claim> {
    await this.start();
    if (!this.current) throw this.#staleSession();
    const control = await this.pair.client.claim({ sessionId: this.sessionId, permissionCeiling });
    if (!this.current)
      throw new Error(
        this.ascii
          ? "The input control receipt no longer belongs to the current session."
          : "原输入控制回执已失去当前会话归属。",
      );
    this.#show({ ...this.#state, control });
    return control;
  }

  #staleSession(): Error {
    return new Error(
      this.ascii ? "The original queue session or connection changed." : "原队列会话或连接已变化。",
    );
  }

  close(): Promise<void> {
    this.#closed = true;
    this.#closing ??= (async () => {
      // Observe can return after selection changed; retire precisely the subscription it created.
      await this.#starting?.catch(() => undefined);
      if (this.#subscription !== undefined && this.pair.client.supported)
        await this.pair.client.unobserve({
          sessionId: this.sessionId,
          subscriptionId: this.#subscription,
        });
    })();
    return this.#closing;
  }
}
