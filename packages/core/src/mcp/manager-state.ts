/** Trusted baseline validation and the daemon's concrete connection/catalog state. */
import { immutableProtocolRecord, assertBoundedJson } from "./protocol.js";
import { mcpUserConfigSchema } from "./user-config.js";
import type { McpUserConfig } from "./user-config.js";
import type { McpConnection } from "./client.js";
import type { McpCatalogSnapshot } from "./manager-catalog.js";
import type { McpToolSubscription } from "./notification.js";
import type { McpNotificationStream } from "./contracts.js";

export type McpRuntimeConfig = McpUserConfig;
export type McpRuntimeStatus =
  | "connecting"
  | "connected"
  | "stale"
  | "failed"
  | "auth_required"
  | "disabled"
  | "closing"
  | "close_failed";
export interface McpServerEntry {
  readonly name: string;
  config?: McpRuntimeConfig;
  overlay?: boolean;
  status: McpRuntimeStatus;
  error?: string;
  cause?: unknown;
  operation: number;
  notices: number;
  demand: number;
  connection?: McpConnection;
  connectionId?: string;
  catalog?: McpCatalogSnapshot;
  starting?: Promise<boolean>;
  refreshing?: Promise<boolean>;
  dirty: boolean;
  retiring?: Promise<void>;
  retirementConfirmation?: Promise<void>;
  subscription?: McpToolSubscription | McpNotificationStream;
  notificationObservation?: Promise<void>;
  notification: "unknown" | "active" | "unsupported" | "ended";
  observers: (() => void)[];
}
export function mcpEnabled(entry: McpServerEntry): boolean {
  return entry.overlay ?? entry.config?.enabled ?? true;
}
export function normalizeMcpConfig(value: unknown): McpRuntimeConfig {
  assertBoundedJson(value, 256 * 1024, 8, 4096);
  return immutableProtocolRecord(mcpUserConfigSchema.parse(value)) as McpRuntimeConfig;
}
export function newMcpEntry(name: string): McpServerEntry {
  return {
    name,
    status: "failed",
    operation: 0,
    notices: 0,
    demand: 0,
    dirty: false,
    notification: "unknown",
    observers: [],
  };
}
export function mcpDestination(config: McpRuntimeConfig | undefined): string | undefined {
  if (!config) return undefined;
  if (config.url) {
    const url = new URL(config.url);
    return url.origin + url.pathname;
  }
  return config.command;
}
