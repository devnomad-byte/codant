import type { McpProtocolConfiguration } from "./protocol.js";
import type { McpToolInfo } from "./catalog.js";
import type { ModelCapacityContext } from "../model/capacity-owner.js";
import type { ModelCapacityReference } from "../model/client.js";
export type McpCapacityContext = Omit<ModelCapacityContext, "purpose">;
export type McpCapacityResolver = (context?: McpCapacityContext) => Promise<ModelCapacityReference>;
export interface McpSendOptions {
  signal?: AbortSignal;
  beforeSend?: () => void;
  /** Original transport invokes this only immediately before actual IO. */
  onSent?: () => void;
  capacityContext?: McpCapacityContext;
}
export interface JsonRpcMessage {
  readonly jsonrpc: "2.0";
  readonly [key: string]: unknown;
}
export interface McpCatalogRejection {
  readonly name: string;
  readonly reason: string;
}
export interface McpPreparedCatalog {
  readonly tools: readonly McpToolInfo[];
  readonly rejected: readonly McpCatalogRejection[];
}
export interface McpNotificationStream {
  readonly closed: Promise<void>;
  close(): Promise<void>;
}
export interface McpTransport {
  readonly kind?: "stdio" | "http";
  readonly confirmsSend?: boolean;
  readonly capacityControlled?: boolean;
  configureProtocol?(configuration: McpProtocolConfiguration): void;
  prepareCatalog?(tools: readonly McpToolInfo[]): McpPreparedCatalog;
  checkToolCall?(name: string, args: Record<string, unknown>): void;
  openNotificationStream?(): Promise<McpNotificationStream>;
  send(message: JsonRpcMessage, options?: McpSendOptions): Promise<void>;
  onMessage(callback: (message: unknown) => void): void;
  close(options?: Readonly<{ terminateSession: boolean }>): void;
  onClose?(callback: (cause?: unknown) => void): void;
  drain?(): Promise<void>;
  readonly diagnostics: string;
  readonly sessionTerminationWarning?: string | undefined;
}
export type FetchLike = typeof globalThis.fetch;
