/** Host-only management identities and safe views of the original published facts. */
import { randomUUID } from "node:crypto";
import { captureMcpInspectionProjection } from "./credentials.js";
import type { McpProjection, McpRedactionReceipt } from "./redaction.js";
import type { McpCatalogSnapshot, McpCatalogTool } from "./manager-catalog.js";
import type { McpServerEntry } from "./manager-state.js";
import type { McpServerDetails } from "./manager.js";

export interface McpCatalogIdentity {
  readonly connectionId: string;
  readonly catalogRevision: string;
  readonly schemaEpoch: number;
}
export interface McpManagementServer extends McpServerDetails {
  readonly serverId: string;
  readonly inspectionOnly: boolean;
  readonly lastCatalog?: McpCatalogIdentity;
}
export interface McpManagementTool {
  readonly serverId: string;
  readonly toolId: string;
  readonly name: string;
  readonly modelName: string;
  readonly description: string;
  readonly status: McpCatalogTool["status"] | "model_rejected";
  readonly reason?: string;
  readonly identity: McpCatalogIdentity;
  readonly inspectionOnly: boolean;
}
export class McpInspectionError extends Error {
  constructor(readonly kind: "not_found" | "projection_unconfirmed") {
    super(
      kind === "not_found"
        ? "MCP management selection no longer exists; list current IDs"
        : "MCP safe inspection is unconfirmed; original values were not exposed",
    );
    this.name = "McpInspectionError";
  }
}
function identity(catalog: McpCatalogSnapshot): McpCatalogIdentity {
  return {
    connectionId: catalog.connectionId,
    catalogRevision: catalog.revision,
    schemaEpoch: catalog.schemaEpoch,
  };
}
interface EntryView {
  readonly id: string;
  projection?: McpProjection;
  safeName?: string;
  safeSource?: string;
}
interface CatalogView {
  readonly projection: McpProjection | undefined;
  readonly ids: WeakMap<McpCatalogTool, string>;
  readonly rejected: ReadonlySet<McpCatalogTool>;
  readonly serverFacts: unknown;
}
export class McpManagerInspection {
  readonly #entries = new WeakMap<McpServerEntry, EntryView>();
  readonly #catalogs = new WeakMap<McpCatalogSnapshot, CatalogView>();
  #entry(entry: McpServerEntry): EntryView {
    let view = this.#entries.get(entry);
    if (!view) {
      view = { id: randomUUID() };
      this.#entries.set(entry, view);
    }
    return view;
  }
  configured(entry: McpServerEntry, configSource?: string): void {
    const view = this.#entry(entry);
    delete view.projection;
    try {
      if (entry.config) view.projection = captureMcpInspectionProjection(entry.config);
    } catch {
      /* A failed safe snapshot never falls back to raw or empty credentials. */
    }
    this.#label(view, "safeName", entry.name);
    if (configSource !== undefined) this.#label(view, "safeSource", configSource);
  }
  #label(view: EntryView, key: "safeName" | "safeSource", raw: string): void {
    try {
      const current = view.projection?.text(raw) ?? "[MCP safe identity unconfirmed]";
      if (view[key] === undefined || view[key] === raw) view[key] = current;
      else if (view.projection?.containsKnown(view[key])) view[key] = "[MCP identity hidden]";
    } catch {
      view[key] = "[MCP safe identity unconfirmed]";
    }
  }
  connected(entry: McpServerEntry, projection: McpProjection, configSource?: string): void {
    const view = this.#entry(entry);
    view.projection = projection;
    this.#label(view, "safeName", entry.name);
    if (configSource !== undefined) this.#label(view, "safeSource", configSource);
  }
  published(
    server: string,
    catalog: McpCatalogSnapshot,
    projection: McpProjection | undefined,
    serverFacts: unknown,
  ): void {
    const ids = new WeakMap<McpCatalogTool, string>();
    for (const row of catalog.tools) ids.set(row, randomUUID());
    const rejected = new Set<McpCatalogTool>();
    for (const row of catalog.tools)
      if (row.status === "available") {
        try {
          if (
            !projection ||
            projection.containsKnown({
              server,
              rawTool: row.tool.name,
              spec: catalog.specs.find((spec) => spec.name === row.modelName)!,
            })
          )
            rejected.add(row);
        } catch {
          rejected.add(row);
        }
      }
    this.#catalogs.set(catalog, { projection, ids, rejected, serverFacts });
  }
  resolve(entries: Iterable<McpServerEntry>, serverId: string): McpServerEntry {
    for (const entry of entries) if (this.#entry(entry).id === serverId) return entry;
    throw new McpInspectionError("not_found");
  }
  #project(
    projection: McpProjection | undefined,
    value: unknown,
    context: "configuration" | "definition" | "server" = "server",
  ): { value: unknown; redaction: McpRedactionReceipt } {
    if (!projection) throw new McpInspectionError("projection_unconfirmed");
    try {
      return projection.jsonInspection(value, context);
    } catch {
      throw new McpInspectionError("projection_unconfirmed");
    }
  }
  server(entry: McpServerEntry, details: McpServerDetails): McpManagementServer {
    const view = this.#entry(entry);
    const text = (value: string): string => {
      try {
        return view.projection?.text(value) ?? "[MCP safe inspection unconfirmed]";
      } catch {
        return "[MCP safe inspection unconfirmed]";
      }
    };
    let capabilities: Readonly<Record<string, unknown>> | undefined;
    if (details.capabilities) {
      try {
        capabilities = this.#project(view.projection, details.capabilities).value as Readonly<
          Record<string, unknown>
        >;
      } catch {
        /* No original external capability value escapes an unconfirmed projection. */
      }
    }
    const {
      name: _name,
      destination,
      error,
      configSource,
      serverName,
      capabilities: _capabilities,
      modelRejected: _modelRejected,
      ...facts
    } = details;
    const rejected = entry.catalog ? (this.#catalogs.get(entry.catalog)?.rejected.size ?? 0) : 0;
    return Object.freeze({
      ...facts,
      ...(entry.catalog
        ? {
            counts: {
              ...entry.catalog.counts,
              available:
                details.status === "connected" && details.enabled
                  ? entry.catalog.counts.available - rejected
                  : 0,
            },
            lastSuccessfulCounts: {
              ...entry.catalog.counts,
              available: entry.catalog.counts.available - rejected,
            },
            ...(rejected
              ? {
                  modelRejected: {
                    count: rejected,
                    reason:
                      "Known credential declaration or safe inspection unconfirmed; model admission refused",
                  },
                }
              : {}),
          }
        : {}),
      name: view.safeName ?? "[MCP safe name unconfirmed]",
      serverId: view.id,
      ...(destination === undefined ? {} : { destination: text(destination) }),
      ...(error === undefined ? {} : { error: text(error) }),
      ...(configSource === undefined
        ? {}
        : { configSource: view.safeSource ?? "[MCP safe source unconfirmed]" }),
      ...(serverName === undefined ? {} : { serverName: text(serverName) }),
      ...(capabilities === undefined ? {} : { capabilities }),
      inspectionOnly: details.status !== "connected" || !details.enabled,
      ...(entry.catalog ? { lastCatalog: identity(entry.catalog) } : {}),
    });
  }
  show(entry: McpServerEntry, details: McpServerDetails): unknown {
    const config = entry.config;
    const projected = this.#project(
      this.#entry(entry).projection,
      config === undefined
        ? {}
        : {
            ...config,
            startup_timeout_sec: config.startup_timeout_sec ?? 10,
            tool_timeout_sec: config.tool_timeout_sec ?? 60,
            protocol_mode: config.protocol_mode ?? (config.url ? "auto" : "legacy"),
          },
      "configuration",
    );
    const catalogView = entry.catalog && this.#catalogs.get(entry.catalog);
    const serverFacts = entry.catalog
      ? this.#project(catalogView?.projection, catalogView?.serverFacts).value
      : undefined;
    return Object.freeze({
      state: this.server(entry, details),
      configuration: projected.value,
      ...(entry.catalog
        ? {
            lastCatalog: {
              ...identity(entry.catalog),
              counts: {
                ...entry.catalog.counts,
                available: entry.catalog.counts.available - (catalogView?.rejected.size ?? 0),
              },
              ...(entry.catalog.metadata ? { metadata: entry.catalog.metadata } : {}),
              server: serverFacts,
            },
          }
        : {}),
      scope: "daemon_runtime",
      restart: "trusted_configuration_baseline",
      projected: true,
      redaction: projected.redaction,
    });
  }
  tools(entry: McpServerEntry, details: McpServerDetails): McpManagementTool[] {
    const catalog = entry.catalog;
    if (!catalog) return [];
    const view = this.#catalogs.get(catalog);
    if (!view?.projection) throw new McpInspectionError("projection_unconfirmed");
    return catalog.tools.map((row) => {
      const rejected = view.rejected.has(row);
      const text = (value: string): string => {
        try {
          return view.projection!.text(value);
        } catch {
          throw new McpInspectionError("projection_unconfirmed");
        }
      };
      return Object.freeze({
        name: text(row.tool.name),
        modelName: text(row.modelName),
        description: text(row.tool.description),
        status: row.status === "available" && rejected ? "model_rejected" : row.status,
        ...(row.reason === undefined ? {} : { reason: text(row.reason) }),
        ...(row.status === "available" && rejected
          ? { reason: "Known credential declaration; model admission refused" }
          : {}),
        serverId: this.#entry(entry).id,
        toolId: view.ids.get(row)!,
        identity: identity(catalog),
        inspectionOnly: details.status !== "connected" || !details.enabled,
      });
    });
  }
  tool(entry: McpServerEntry, details: McpServerDetails, toolId: string): unknown {
    const catalog = entry.catalog,
      view = catalog && this.#catalogs.get(catalog);
    const row = catalog?.tools.find((item) => view?.ids.get(item) === toolId);
    if (!catalog || !row) throw new McpInspectionError("not_found");
    const projected = this.#project(
      view?.projection,
      row.tool.rawDefinition ?? row.tool,
      "definition",
    );
    return Object.freeze({
      ...this.tools(entry, details).find((item) => item.toolId === toolId)!,
      definition: projected.value,
      projected: true,
      redaction: projected.redaction,
    });
  }
}
