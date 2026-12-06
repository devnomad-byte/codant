/** The original Manager's finite mutation queue and single trusted reload FD owner. */
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseUserConfig } from "../model/config.js";
import { McpConfigDiagnosticError } from "../model/config-errors.js";
import { ConfigError } from "../model/types.js";
import { mcpReloadConfigNotice } from "./config-diagnostic.js";
import type { McpConfigHintKey } from "./config-diagnostic.js";
import { normalizeMcpConfig } from "./manager-state.js";
import type { McpServerEntry, McpRuntimeConfig } from "./manager-state.js";
import type { McpManagementServer } from "./manager-inspection.js";

export type McpManagementAction = "enable" | "disable" | "refresh" | "reconnect";
export interface McpManagementResult {
  readonly ok: boolean;
  readonly action: McpManagementAction;
  readonly scope: "daemon_runtime";
  readonly server: McpManagementServer;
}
export interface McpReloadResult {
  readonly ok: boolean;
  readonly baselineAccepted: boolean;
  readonly scope: "daemon_runtime";
  readonly restart: "trusted_configuration_baseline";
  readonly servers: readonly McpManagementServer[];
}
export class McpManagementError extends Error {
  constructor(
    readonly kind: "queue_full" | "closed" | "reload_unconfirmed",
    diagnostic?: { readonly hintKey?: McpConfigHintKey },
  ) {
    super(
      kind === "queue_full"
        ? "MCP management queue is full; operation was not accepted"
        : kind === "closed"
          ? "MCP Manager is closing; no management operation accepted"
          : diagnostic !== undefined
            ? mcpReloadConfigNotice(diagnostic.hintKey)
            : "Trusted MCP reload read or close is unconfirmed; existing baseline retained, inspect current state",
    );
  }
}
interface ReloadOwner {
  file?: FileHandle;
  actual?: Promise<Buffer>;
  cancelled: boolean;
  finished: boolean;
  closeFailed: boolean;
  cause?: unknown;
  closeActual?: Promise<void>;
  closeSettled?: boolean;
}
interface Ports {
  readonly source: string | undefined;
  isOpen(): boolean;
  select(serverId: string): McpServerEntry;
  server(entry: McpServerEntry): McpManagementServer;
  servers(): McpManagementServer[];
  operate(name: string, action: McpManagementAction): Promise<boolean>;
  reconcile(configs: Readonly<Record<string, McpRuntimeConfig>>): Promise<void>;
  matches(configs: Readonly<Record<string, McpRuntimeConfig>>): boolean;
}
export class McpManagerManagement {
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #closed = false;
  #owner: ReloadOwner | undefined;
  constructor(readonly ports: Ports) {}
  get state(): { readonly pending: number; readonly reload: "idle" | "reading" | "close_failed" } {
    return Object.freeze({
      pending: this.#pending,
      reload:
        this.#owner === undefined
          ? "idle"
          : this.#owner.cancelled || this.#owner.closeFailed
            ? "close_failed"
            : "reading",
    });
  }
  #run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closed || !this.ports.isOpen())
      return Promise.reject(new McpManagementError("closed"));
    if (this.#pending >= 32) return Promise.reject(new McpManagementError("queue_full"));
    this.#pending++;
    const result = this.#tail.then(() => {
      if (this.#closed || !this.ports.isOpen()) throw new McpManagementError("closed");
      return work();
    });
    this.#tail = result
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => this.#pending--);
    return result;
  }
  manage(serverId: string, action: McpManagementAction): Promise<McpManagementResult> {
    this.ports.select(serverId);
    return this.#run(async () => {
      const entry = this.ports.select(serverId),
        ok = await this.ports.operate(entry.name, action);
      return { ok, action, scope: "daemon_runtime", server: this.ports.server(entry) };
    });
  }
  async #wait<T>(actual: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        actual,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new McpManagementError("reload_unconfirmed")), 2000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  async #read(owner: ReloadOwner, path: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      owner.file = await open(path, "r");
      while (true) {
        if (owner.cancelled || this.#closed) throw new McpManagementError("reload_unconfirmed");
        const buffer = Buffer.alloc(Math.min(64 * 1024, 16 * 1024 * 1024 + 1 - total));
        const result = await owner.file.read(buffer, 0, buffer.length, null);
        if (owner.cancelled || this.#closed) throw new McpManagementError("reload_unconfirmed");
        if (result.bytesRead === 0) break;
        if (
          !Number.isSafeInteger(result.bytesRead) ||
          result.bytesRead < 0 ||
          result.bytesRead > buffer.length
        )
          throw new McpManagementError("reload_unconfirmed");
        total += result.bytesRead;
        if (total > 16 * 1024 * 1024) throw new McpManagementError("reload_unconfirmed");
        chunks.push(Buffer.from(buffer.subarray(0, result.bytesRead)));
      }
      return Buffer.concat(chunks, total);
    } catch (error) {
      owner.cause ??= error;
      throw error;
    } finally {
      try {
        await this.#closeFile(owner);
      } finally {
        owner.finished = true;
      }
    }
  }
  #closeFile(owner: ReloadOwner): Promise<void> {
    if (owner.closeActual && !owner.closeSettled) return owner.closeActual;
    owner.closeSettled = false;
    const actual = (owner.file ? owner.file.close() : Promise.resolve())
      .then(
        () => {
          if (this.#owner === owner) this.#owner = undefined;
        },
        (error: unknown) => {
          owner.closeFailed = true;
          owner.cause ??= error;
          throw error;
        },
      )
      .finally(() => {
        owner.closeSettled = true;
      });
    owner.closeActual = actual;
    void actual.catch(() => undefined);
    return actual;
  }
  reload(): Promise<McpReloadResult> {
    return this.#run(async () => {
      const path = this.ports.source;
      if (this.#owner || path === undefined || !isAbsolute(path))
        throw new McpManagementError("reload_unconfirmed");
      const owner: ReloadOwner = { cancelled: false, finished: false, closeFailed: false };
      this.#owner = owner;
      const actual = this.#read(owner, path);
      owner.actual = actual;
      void actual.catch(() => undefined);
      let text: string;
      try {
        const bytes = await this.#wait(actual);
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch (error) {
        owner.cause ??= error;
        owner.cancelled = true;
        throw new McpManagementError("reload_unconfirmed");
      }
      if (this.#closed || !this.ports.isOpen()) throw new McpManagementError("closed");
      let parsed: ReturnType<typeof parseUserConfig>;
      try {
        parsed = parseUserConfig(text, path);
      } catch (error) {
        if (error instanceof ConfigError)
          throw new McpManagementError(
            "reload_unconfirmed",
            error instanceof McpConfigDiagnosticError ? { hintKey: error.hintKey } : {},
          );
        throw new McpManagementError("reload_unconfirmed");
      }
      let configs: Readonly<Record<string, McpRuntimeConfig>>;
      try {
        configs = Object.fromEntries(
          Object.entries(parsed.mcp_servers ?? {}).map(([name, config]) => [
            name,
            normalizeMcpConfig(config),
          ]),
        );
      } catch {
        throw new McpManagementError("reload_unconfirmed");
      }
      let reconciled = true;
      try {
        await this.ports.reconcile(configs);
      } catch {
        reconciled = false;
      }
      const baselineAccepted = this.ports.matches(configs),
        servers = this.ports.servers();
      return {
        ok:
          reconciled &&
          baselineAccepted &&
          servers.every((row) => row.status === "connected" || row.status === "disabled"),
        baselineAccepted,
        scope: "daemon_runtime",
        restart: "trusted_configuration_baseline",
        servers,
      };
    });
  }
  close(): void {
    this.#closed = true;
    if (this.#owner) this.#owner.cancelled = true;
  }
  async drain(): Promise<void> {
    await this.#wait(this.#tail);
    const owner = this.#owner;
    if (!owner) return;
    owner.cancelled = true;
    if (owner.finished && owner.closeFailed && owner.file) {
      const actual = this.#closeFile(owner);
      try {
        await this.#wait(actual);
      } catch {
        throw new AggregateError([owner.cause], "MCP trusted reload original FD close unconfirmed");
      }
    } else if (owner.actual) {
      try {
        await this.#wait(owner.actual);
      } catch {
        if (this.#owner)
          throw new AggregateError(
            [owner.cause],
            "MCP trusted reload original read/close unconfirmed",
          );
      }
    }
    if (this.#owner)
      throw new AggregateError([owner.cause], "MCP trusted reload original FD retained");
  }
}
