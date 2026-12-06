/** Complete readonly rule pages from one original daemon network owner. */
import { createHash } from "node:crypto";
import type { NetworkAccess } from "@codant/core/sandbox";
import { redactEventText } from "./event-redaction.js";
import { MAX_FRAME_BYTES } from "./framing.js";
import type { NetworkDecisionLog } from "./network-log.js";
import * as contract from "./network-protocol.js";
import type {
  NetworkRule,
  NetworkStatusMetadata,
  NetworkStatusParams,
  NetworkStatusResponse,
} from "./network-protocol.js";

export class NetworkQueryError extends Error {
  constructor(
    readonly kind: "stale_cursor" | "budget_unconfirmed",
    cause?: unknown,
  ) {
    super(
      kind === "stale_cursor"
        ? "网络状态已改变或游标无效；请从第一页重新读取"
        : "原请求身份下无法在64KiB内返回完整网络状态页；请使用较短请求身份",
      { cause },
    );
  }
}
export function networkFrameBytes(id: string, result: unknown): number {
  return Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n", "utf8");
}
function sourcePreview(value: string): { source: string; sourceTruncated: boolean } {
  const safe = redactEventText(value);
  let source = "",
    bytes = 2;
  for (const character of safe) {
    const next = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + next > 1024) return { source, sourceTruncated: true };
    source += character;
    bytes += next;
  }
  return { source, sourceTruncated: false };
}
const stateReasons = {
  pending: "network_pending",
  failed: "network_failed",
  closing: "network_closing",
  close_failed: "network_close_unconfirmed",
  closed: "network_closed",
} as const;

export class NetworkQueries {
  readonly #access: NetworkAccess;
  readonly #log: NetworkDecisionLog | undefined;
  readonly #source: { readonly source: string; readonly sourceTruncated: boolean };
  readonly #rules: readonly NetworkRule[];

  constructor(
    access: NetworkAccess,
    log?: NetworkDecisionLog,
    private readonly nativeWindows = true,
  ) {
    if (log !== undefined && (log.ownerId !== access.ownerId || log.policyId !== access.policyId))
      throw new Error("网络日志与查询不属于同一原网络出口");
    this.#access = access;
    this.#log = log;
    this.#source = Object.freeze(sourcePreview(access.source));
    const rules: NetworkRule[] = [];
    for (const kind of ["allow", "deny"] as const) {
      for (const rule of kind === "allow" ? access.policy.allowed : access.policy.denied) {
        rules.push(
          Object.freeze(
            contract.networkRuleSchema.parse({
              index: rules.length,
              kind,
              host: rule.host,
              ...(rule.port === undefined ? {} : { port: rule.port }),
            }),
          ),
        );
      }
    }
    if (rules.length > contract.NETWORK_RULE_LIMIT) throw new Error("原网络规则超过512条预算");
    this.#rules = Object.freeze(rules);
    Object.freeze(this);
  }

  #metadata(): NetworkStatusMetadata {
    const original = this.#access.snapshot;
    const configuredMode = this.#access.policy.mode;
    const effectiveMode = original.state === "ready" ? configuredMode : "blocked";
    const reason =
      original.state === "ready"
        ? configuredMode === "off"
          ? "network_off"
          : configuredMode === "proxy"
            ? "network_proxy"
            : "network_full"
        : stateReasons[original.state];
    const identity = {
      ownerId: this.#access.ownerId,
      policyId: this.#access.policyId,
      configuredMode,
      effectiveMode,
      state: original.state,
      ...this.#source,
      restartRequired: true,
      scope: "daemon-tool-network",
      commandCapability:
        !this.nativeWindows && this.#access.commandCapability.reason === "windows_native_required"
          ? {
              platform: "win32" as const,
              availability: "unavailable" as const,
              reason: "windows_unavailable" as const,
            }
          : this.#access.commandCapability,
      reason,
      resources: { port: original.port, unconfirmedResources: original.unconfirmedResources },
    };
    const snapshotId = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const metadata = {
      ...identity,
      snapshotId,
      resources: {
        port: original.port,
        clients: original.clients,
        upstreams: original.upstreams,
        pendingDns: original.pendingDns,
        unconfirmedResources: original.unconfirmedResources,
      },
      log: this.#log?.snapshot ?? { state: "unavailable", reason: "not_configured" },
    };
    if (Buffer.byteLength(JSON.stringify(metadata)) > contract.NETWORK_METADATA_BYTES)
      throw new NetworkQueryError("budget_unconfirmed");
    return contract.networkStatusMetadataSchema.parse(metadata);
  }

  #offset(cursor: string | undefined, metadata: NetworkStatusMetadata): number {
    if (cursor === undefined) return 0;
    try {
      const bytes = Buffer.from(cursor, "base64url");
      if (bytes.length > 768 || bytes.toString("base64url") !== cursor)
        throw new Error("非规范游标");
      const original = contract.networkCursorSchema.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
      if (
        original.ownerId !== metadata.ownerId ||
        original.policyId !== metadata.policyId ||
        original.snapshotId !== metadata.snapshotId ||
        original.offset >= this.#rules.length
      )
        throw new Error("游标不属于当前原网络状态");
      return original.offset;
    } catch (cause) {
      throw new NetworkQueryError("stale_cursor", cause);
    }
  }
  #cursor(metadata: NetworkStatusMetadata, offset: number): string {
    return Buffer.from(
      JSON.stringify(
        contract.networkCursorSchema.parse({
          version: 1,
          ownerId: metadata.ownerId,
          policyId: metadata.policyId,
          snapshotId: metadata.snapshotId,
          offset,
        }),
      ),
    ).toString("base64url");
  }

  status(id: string, input: NetworkStatusParams): NetworkStatusResponse {
    const params = contract.networkStatusParamsSchema.parse(input);
    const metadata = this.#metadata();
    const total = this.#rules.length;
    const offset = this.#offset(params.cursor, metadata);
    const maximum = Math.min(params.limit, total - offset);
    for (let size = maximum; size >= (total === 0 ? 0 : 1); size--) {
      const data = this.#rules.slice(offset, offset + size);
      if (Buffer.byteLength(JSON.stringify(data)) > contract.NETWORK_DATA_BYTES) continue;
      const result = {
        metadata,
        total,
        offset,
        data,
        ...(offset + size < total ? { nextCursor: this.#cursor(metadata, offset + size) } : {}),
      };
      if (networkFrameBytes(id, result) <= MAX_FRAME_BYTES)
        return contract.networkStatusResponseSchema.parse(result);
    }
    throw new NetworkQueryError("budget_unconfirmed");
  }
}
