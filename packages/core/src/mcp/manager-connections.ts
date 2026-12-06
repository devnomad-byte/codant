/** The Manager's real connection, notification, refresh and retirement owners. */
import { createHash, randomUUID } from "node:crypto";
import { McpSchemaOwner } from "./schema-owner.js";
import { buildMcpCatalog, mcpCatalogRevision } from "./manager-catalog.js";
import { mcpEnabled, newMcpEntry, normalizeMcpConfig } from "./manager-state.js";
import type { McpRuntimeConfig, McpServerEntry } from "./manager-state.js";
import type { McpConnection } from "./client.js";
import { McpHttpResponseError } from "./request-error.js";
import { mcpDeadline, mcpRemaining } from "./negotiation.js";
import { missingMcpCredentialReference } from "./credentials.js";
import type { McpCatalogSnapshot } from "./manager-catalog.js";

export class McpManagerConnections {
  readonly entries = new Map<string, McpServerEntry>();
  readonly schema = new McpSchemaOwner((epoch, cause) => {
    for (const entry of this.entries.values())
      if (
        !this.closed &&
        mcpEnabled(entry) &&
        !entry.retiring &&
        entry.connection &&
        entry.catalog?.schemaEpoch === epoch &&
        (entry.status === "connected" || entry.status === "stale")
      ) {
        entry.status = "stale";
        entry.error =
          "MCP schema owner changed; complete read-only catalog preparation is required";
        entry.cause = cause;
        entry.demand++;
      }
  });
  closed = false;
  readonly #owned = new Set<McpConnection>();
  readonly #background = new Set<Promise<unknown>>();
  readonly #failures: unknown[] = [];
  #active = 0;
  readonly #waiting: { resume: () => void; cancel: (cause: unknown) => void }[] = [];
  #draining: Promise<void> | undefined;
  #configOperation = 0;
  constructor(
    readonly create: (name: string, config: McpRuntimeConfig) => McpConnection,
    readonly configured?: (entry: McpServerEntry) => void,
    readonly published?: (
      entry: McpServerEntry,
      catalog: McpCatalogSnapshot,
      connection: McpConnection,
    ) => void,
    readonly preparing?: (entry: McpServerEntry) => void,
  ) {}
  assertOpen(): void {
    if (this.closed) throw new Error("MCP manager is closed");
  }
  track<T>(promise: Promise<T>): Promise<T> {
    this.#background.add(promise);
    void promise.finally(() => this.#background.delete(promise)).catch(() => undefined);
    return promise;
  }
  async #slot<T>(work: () => Promise<T>, deadline: number): Promise<T> {
    if (this.#active >= 4) {
      if (this.#waiting.length >= 128) throw new Error("MCP operation queue exceeds 128");
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout>;
        const waiter = {
          resume: (): void => {
            clearTimeout(timer);
            resolve();
          },
          cancel: (cause: unknown): void => {
            const index = this.#waiting.indexOf(waiter);
            if (index < 0) return;
            this.#waiting.splice(index, 1);
            clearTimeout(timer);
            reject(cause);
          },
        };
        timer = setTimeout(
          () => waiter.cancel(new Error("MCP operation deadline expired while waiting for a slot")),
          mcpRemaining(deadline),
        );
        this.#waiting.push(waiter);
      });
    } else this.#active++;
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next.resume();
      else this.#active--;
    }
  }
  #current(entry: McpServerEntry, operation: number, connection?: McpConnection): boolean {
    return (
      !this.closed &&
      mcpEnabled(entry) &&
      this.entries.get(entry.name) === entry &&
      entry.operation === operation &&
      (connection === undefined || entry.connection === connection)
    );
  }
  async connect(configs: Readonly<Record<string, McpRuntimeConfig>>): Promise<void> {
    this.assertOpen();
    this.#validateNames(configs);
    if (new Set([...this.entries.keys(), ...Object.keys(configs)]).size > 32)
      throw new Error(
        "MCP configured and retained original servers exceed 32; no new entries registered",
      );
    for (const [name, config] of Object.entries(configs)) this.#register(name, config);
    await Promise.all([...this.entries.values()].map((entry) => this.start(entry)));
  }
  #validateNames(configs: Readonly<Record<string, McpRuntimeConfig>>): void {
    if (Object.keys(configs).length > 32) throw new Error("MCP configuration exceeds 32 servers");
    if (Object.keys(configs).some((name) => !name || name.length > 256 || /[\0\r\n]/.test(name)))
      throw new Error("MCP configuration server key is invalid");
  }
  #register(name: string, config: McpRuntimeConfig): McpServerEntry {
    const existing = this.entries.get(name);
    if (existing) return existing;
    if (this.entries.size >= 32)
      throw new Error(
        "MCP retained server entries exceed 32; confirm original owners before adding servers",
      );
    const entry = newMcpEntry(name);
    this.entries.set(name, entry);
    try {
      entry.config = normalizeMcpConfig(config);
      this.configured?.(entry);
      entry.status = mcpEnabled(entry) ? "failed" : "disabled";
    } catch (cause) {
      entry.cause = cause;
      entry.error =
        "Invalid trusted MCP configuration; inspect mutually exclusive transport, fields and bounds";
    }
    return entry;
  }
  connectOne(name: string, config: McpRuntimeConfig): Promise<boolean> {
    this.assertOpen();
    this.#validateNames({ [name]: config });
    if (!this.entries.has(name) && this.entries.size >= 32)
      return Promise.reject(new Error("MCP configuration exceeds 32 servers"));
    return this.start(this.#register(name, config));
  }
  start(entry: McpServerEntry): Promise<boolean> {
    if (entry.starting) return entry.starting;
    if (!entry.config || !mcpEnabled(entry) || this.closed) {
      if (entry.config && !mcpEnabled(entry)) entry.status = "disabled";
      return Promise.resolve(false);
    }
    if (entry.connection || entry.retiring || entry.status === "close_failed")
      return Promise.resolve(false);
    // Notify active output owners before the operation can wait for a slot.
    this.preparing?.(entry);
    const operation = ++entry.operation,
      config = entry.config;
    const deadline = mcpDeadline((config.startup_timeout_sec ?? 10) * 1000);
    entry.status = "connecting";
    delete entry.error;
    const actual = this.#slot(async () => {
      let connection: McpConnection | undefined;
      try {
        if (!this.#current(entry, operation)) return false;
        mcpRemaining(deadline);
        if (missingMcpCredentialReference(config)) {
          entry.status = "auth_required";
          entry.error =
            "MCP credential environment reference is missing; supply trusted credentials";
          return false;
        }
        connection = this.create(entry.name, config);
        this.#owned.add(connection);
        entry.connection = connection;
        entry.connectionId = randomUUID();
        this.#observe(entry, connection, operation);
        await connection.initialize(mcpRemaining(deadline));
        if (!this.#current(entry, operation, connection)) return false;
        const captured = await this.#capture(entry, connection, operation, deadline);
        if (captured && this.#current(entry, operation, connection))
          await this.#notifications(entry, connection, operation, deadline);
        return captured && this.#current(entry, operation, connection);
      } catch (cause) {
        if (this.#current(entry, operation, connection)) {
          entry.status = "failed";
          entry.error =
            "MCP startup failed; inspect transport, credentials, protocol and complete catalog";
          entry.cause = cause;
        }
        if (connection) {
          try {
            await this.retire(entry, connection);
          } catch {
            /* Original retirement failure remains on the entry and Manager. */
          }
        }
        return false;
      }
    }, deadline).catch((cause: unknown) => {
      if (this.#current(entry, operation)) {
        entry.status = "failed";
        entry.error = "MCP startup deadline or bounded operation queue failed";
        entry.cause = cause;
      }
      return false;
    });
    const starting = actual.finally(() => {
      if (entry.starting === starting) delete entry.starting;
    });
    entry.starting = starting;
    return this.track(starting);
  }
  #observe(entry: McpServerEntry, connection: McpConnection, operation: number): void {
    entry.observers.push(
      connection.onClose((cause) => {
        if (!this.#current(entry, operation, connection)) return;
        entry.operation++;
        entry.demand++;
        entry.status = "failed";
        entry.error =
          "MCP connection ended; last complete catalog is inspection-only, reconnect explicitly";
        entry.cause = cause;
        void this.retire(entry, connection).catch(() => undefined);
      }),
    );
    entry.observers.push(
      connection.onToolsChanged(() => {
        if (!this.#current(entry, operation, connection)) return;
        entry.notices++;
        entry.demand++;
        entry.status = "stale";
        entry.error = "MCP tools changed; complete catalog is being refreshed";
        if (entry.refreshing) entry.dirty = true;
        else void this.refresh(entry.name).catch(() => undefined);
      }),
    );
  }
  async #capture(
    entry: McpServerEntry,
    connection: McpConnection,
    operation: number,
    deadline: number,
  ): Promise<boolean> {
    const notices = entry.notices,
      config = entry.config!,
      connectionId = entry.connectionId!;
    const accepted = await connection.listTools(mcpRemaining(deadline));
    if (!this.#current(entry, operation, connection)) return false;
    const raw = connection.lastCompleteRawCatalog ?? accepted;
    const revision = mcpCatalogRevision(raw, config);
    const scope = createHash("sha256")
      .update(JSON.stringify([entry.name, connectionId, revision]))
      .digest("hex");
    const tools = accepted.map((tool) => ({
      name: tool.name,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
    }));
    const prepared = await this.schema.run(
      { kind: "prepare", scope, tools },
      { signal: AbortSignal.timeout(mcpRemaining(deadline)) },
    );
    if (
      !this.#current(entry, operation, connection) ||
      entry.notices !== notices ||
      this.schema.epoch !== prepared.epoch
    )
      return false;
    mcpRemaining(deadline);
    if (prepared.reply.kind !== "prepare") throw new Error("MCP prepared schema reply is invalid");
    const catalog = buildMcpCatalog({
      server: entry.name,
      connectionId,
      revision,
      scope,
      schemaEpoch: prepared.epoch,
      raw,
      headerRejected: connection.catalogRejections,
      decisions: prepared.reply.decisions,
      config,
      ...(connection.catalogMetadata === undefined ? {} : { metadata: connection.catalogMetadata }),
    });
    const otherBytes = [...this.entries.values()].reduce(
      (sum, row) => sum + (row === entry ? 0 : (row.catalog?.bytes ?? 0)),
      0,
    );
    if (otherBytes + catalog.bytes > 16 * 1024 * 1024)
      throw new Error("MCP Manager complete catalogs exceed 16 MiB");
    entry.catalog = catalog;
    this.published?.(entry, catalog, connection);
    entry.demand++;
    entry.status = "connected";
    delete entry.error;
    delete entry.cause;
    return true;
  }
  refresh(name: string): Promise<boolean> {
    this.assertOpen();
    const entry = this.entries.get(name),
      connection = entry?.connection;
    if (!entry || !connection || !mcpEnabled(entry) || entry.retiring)
      return Promise.resolve(false);
    if (entry.refreshing) return entry.refreshing;
    const operation = entry.operation;
    const deadline = mcpDeadline((entry.config?.startup_timeout_sec ?? 10) * 1000);
    entry.status = "stale";
    entry.demand++;
    const actual = this.#slot(async () => {
      let captured = false;
      try {
        for (let pass = 0; pass < 2; pass++) {
          if (!this.#current(entry, operation, connection)) return false;
          entry.dirty = false;
          captured = await this.#capture(entry, connection, operation, deadline);
          if (!entry.dirty) break;
        }
        if (entry.dirty && this.#current(entry, operation, connection)) {
          entry.status = "stale";
          entry.error = "MCP catalog changed during bounded refresh; retry on the next demand";
          return false;
        }
        return captured;
      } catch (cause) {
        if (this.#current(entry, operation, connection)) {
          entry.status = "stale";
          entry.error =
            "MCP complete catalog refresh failed; last successful content is inspection-only";
          entry.cause = cause;
        }
        return false;
      }
    }, deadline).catch((cause: unknown) => {
      if (this.#current(entry, operation, connection)) {
        entry.status = "stale";
        entry.error =
          "MCP refresh deadline or bounded operation queue failed; last complete catalog is inspection-only";
        entry.cause = cause;
      }
      return false;
    });
    const refreshing = actual.finally(() => {
      if (entry.refreshing === refreshing) delete entry.refreshing;
    });
    entry.refreshing = refreshing;
    return this.track(refreshing);
  }
  async #notifications(
    entry: McpServerEntry,
    connection: McpConnection,
    operation: number,
    deadline: number,
  ): Promise<void> {
    if (!connection.supportsToolsListChanged) {
      entry.notification = "unsupported";
      return;
    }
    try {
      if (connection.protocolEra === "modern") {
        const subscription = await connection.listenToolsChanged(mcpRemaining(deadline));
        if (!this.#current(entry, operation, connection)) {
          await subscription.close();
          return;
        }
        entry.subscription = subscription;
        entry.notification = subscription.honoredFilter.toolsListChanged ? "active" : "unsupported";
        entry.notificationObservation = subscription.closed.then((reason) => {
          if (reason !== "local" && this.#current(entry, operation, connection))
            this.#notificationEnded(entry);
        });
      } else if (entry.config?.url !== undefined) {
        const stream = await connection.openNotificationStream();
        if (!this.#current(entry, operation, connection)) {
          await stream.close();
          return;
        }
        entry.subscription = stream;
        entry.notification = "active";
        entry.notificationObservation = stream.closed.then(
          () => {
            if (this.#current(entry, operation, connection)) this.#notificationEnded(entry);
          },
          () => {
            if (this.#current(entry, operation, connection)) this.#notificationEnded(entry);
          },
        );
      } else entry.notification = "active";
    } catch (cause) {
      if (!this.#current(entry, operation, connection)) return;
      if (cause instanceof McpHttpResponseError && cause.status === 405)
        entry.notification = "unsupported";
      else {
        entry.notification = "ended";
        entry.cause = cause;
        entry.error = "MCP optional notification channel unavailable; refresh explicitly";
      }
    }
  }
  #notificationEnded(entry: McpServerEntry): void {
    entry.notification = "ended";
    entry.status = "stale";
    entry.demand++;
    entry.error = "MCP notification channel ended; refresh or reconnect explicitly";
  }
  retire(entry: McpServerEntry, connection: McpConnection): Promise<void> {
    if (entry.retiring) return entry.retiring;
    const originalCause = entry.cause;
    for (const detach of entry.observers.splice(0)) detach();
    const subscription = entry.subscription;
    entry.notification = "ended";
    const closing: Promise<void>[] = [];
    try {
      connection.close({ terminateSession: originalCause === undefined });
    } catch (error) {
      closing.push(Promise.reject(error));
    }
    if (subscription) closing.push(Promise.resolve().then(() => subscription.close()));
    closing.push(Promise.resolve().then(() => connection.drain()));
    const actual = Promise.allSettled(closing).then((results) => {
      const failures = results
        .filter((row): row is PromiseRejectedResult => row.status === "rejected")
        .map((row) => row.reason as unknown);
      if (failures.length)
        throw new AggregateError(failures, "MCP original connection close_failed");
      this.#owned.delete(connection);
      const terminationWarning =
        entry.connection === connection && entry.retirementConfirmation === actual
          ? connection.sessionTerminationWarning
          : undefined;
      if (entry.connection === connection) {
        delete entry.connection;
        delete entry.connectionId;
      }
      if (entry.subscription === subscription) {
        delete entry.subscription;
        delete entry.notificationObservation;
      }
      if (entry.retirementConfirmation === actual) {
        delete entry.retirementConfirmation;
        delete entry.retiring;
        if (entry.status === "close_failed") {
          entry.status = mcpEnabled(entry) && !this.closed ? "failed" : "disabled";
          entry.error = "MCP original close completed after its deadline; reconnect explicitly";
        }
      }
      if (terminationWarning !== undefined)
        entry.error =
          entry.error === undefined ? terminationWarning : `${entry.error} | ${terminationWarning}`;
    });
    // Keep the original physical confirmation separately. A logical deadline does not
    // release its owner or put an unbounded actual Promise in Manager.drain's wait set.
    entry.retirementConfirmation = actual;
    void actual.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("MCP close_failed: original owner did not confirm within 2s")),
        2000,
      );
    });
    const retiring = Promise.race([actual, deadline])
      .catch((cause: unknown) => {
        const failure =
          originalCause !== undefined && originalCause !== cause
            ? new AggregateError([originalCause, cause], "MCP failure and original close_failed", {
                cause: originalCause,
              })
            : cause;
        entry.status = "close_failed";
        entry.error =
          "MCP close_failed: original connection or notification owner remains unconfirmed";
        entry.cause = failure;
        if (this.#failures.length < 128) this.#failures.push(failure);
        throw failure;
      })
      .finally(() => {
        clearTimeout(timer);
        if (!this.#owned.has(connection) && entry.retiring === retiring) delete entry.retiring;
      });
    entry.retiring = retiring;
    return this.track(retiring);
  }
  async setEnabled(name: string, enabled: boolean): Promise<boolean> {
    this.assertOpen();
    const entry = this.entries.get(name);
    if (!entry) return false;
    entry.overlay = enabled;
    if (enabled) {
      if (
        entry.status === "close_failed" &&
        !entry.connection &&
        !entry.retiring &&
        this.schema.state.status === "idle"
      ) {
        entry.status = "failed";
        entry.error = "MCP original schema close has since confirmed; retry the enabled server";
      }
      if (entry.retiring || entry.status === "close_failed") return false;
      if (this.schema.state.status === "closing" || this.schema.state.status === "close_failed")
        return false;
      return entry.connection ? this.refresh(name) : this.start(entry);
    }
    entry.operation++;
    entry.demand++;
    entry.status = "closing";
    let failed = false;
    if (entry.connection) {
      try {
        await this.retire(entry, entry.connection);
      } catch {
        failed = true;
      }
    }
    if (![...this.entries.values()].some((row) => row.config && mcpEnabled(row))) {
      try {
        await this.schema.deactivate();
      } catch (cause) {
        entry.status = "close_failed";
        entry.error = "MCP close_failed: original schema Worker remains unconfirmed";
        entry.cause = cause;
        return false;
      }
    }
    if (failed) return false;
    if (this.closed || mcpEnabled(entry)) return false;
    entry.status = "disabled";
    return true;
  }
  async reconnect(name: string): Promise<boolean> {
    this.assertOpen();
    const entry = this.entries.get(name);
    if (!entry || !mcpEnabled(entry) || entry.retiring || entry.status === "close_failed")
      return false;
    entry.operation++;
    entry.demand++;
    entry.status = "closing";
    if (entry.connection) {
      try {
        await this.retire(entry, entry.connection);
      } catch {
        return false;
      }
    }
    if (entry.starting) await entry.starting;
    if (!this.closed && mcpEnabled(entry)) return this.start(entry);
    return false;
  }
  async reconcile(configs: Readonly<Record<string, McpRuntimeConfig>>): Promise<void> {
    this.assertOpen();
    this.#validateNames(configs);
    const validated = new Map(
      Object.entries(configs).map(([name, config]) => [name, normalizeMcpConfig(config)]),
    );
    const configOperation = ++this.#configOperation;
    for (const entry of this.entries.values()) {
      const next = validated.get(entry.name);
      if (next && JSON.stringify(next) === JSON.stringify(entry.config)) continue;
      const operation = ++entry.operation;
      entry.demand++;
      entry.status = "closing";
      if (entry.connection) {
        try {
          await this.retire(entry, entry.connection);
        } catch {
          continue;
        }
      }
      if (entry.starting) await entry.starting;
      if (this.closed || configOperation !== this.#configOperation || entry.operation !== operation)
        return;
      if (!next) {
        this.entries.delete(entry.name);
        continue;
      }
      entry.config = next;
      this.configured?.(entry);
      entry.status = mcpEnabled(entry) ? "failed" : "disabled";
    }
    if (this.closed || configOperation !== this.#configOperation) return;
    if (new Set([...this.entries.keys(), ...validated.keys()]).size > 32)
      throw new Error(
        "MCP retained close_failed owners and new configuration exceed 32; confirm original resources first",
      );
    for (const [name, config] of validated) this.#register(name, config);
    if (![...this.entries.values()].some((entry) => entry.config && mcpEnabled(entry)))
      await this.schema.deactivate();
    await Promise.all([...this.entries.values()].map((entry) => this.start(entry)));
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of [...this.#waiting])
      waiter.cancel(new Error("MCP manager closed before operation admission"));
    this.schema.close();
    for (const entry of this.entries.values()) {
      entry.operation++;
      entry.demand++;
      if (entry.connection) {
        entry.status = "closing";
        void this.retire(entry, entry.connection).catch(() => undefined);
      } else if (entry.status !== "close_failed") entry.status = "disabled";
    }
  }
  drain(): Promise<void> {
    if (!this.closed) return Promise.reject(new Error("MCP manager must close before drain"));
    this.#draining ??= (async () => {
      while (this.#background.size) await Promise.allSettled([...this.#background]);
      try {
        await this.schema.drain();
      } catch (cause) {
        this.#failures.push(cause);
      }
      if (this.#owned.size || this.#failures.length)
        throw new AggregateError(
          [...this.#failures],
          "MCP Manager original resources failed to drain",
        );
    })();
    return this.#draining;
  }
}
