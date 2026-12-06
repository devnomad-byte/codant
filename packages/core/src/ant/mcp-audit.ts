import type { NativeSearchPayload, NeutralMessage, ToolCallBlock } from "../model/types.js";
import type { McpCallResult, McpToolSelection } from "../mcp/manager.js";
import { assertBoundedJson, protocolRecord } from "../mcp/protocol.js";
import { createMcpProjection } from "../mcp/redaction.js";
import type { McpProjection, McpRedactionReceipt } from "../mcp/redaction.js";
import { renderToolResult } from "../mcp/result-view.js";
import type { ToolResult } from "./tools.js";
import { MCP_REDACTED_NATIVE_BLOCK, nativeSearchMayContainMcp } from "../model/native-search.js";
import {
  copyPrivateToolMessage,
  copyPrivateToolOwner,
  isClosedPrivateToolMarker,
  isPrivateToolMarker,
  privateToolMarker,
  unknownPrivateToolMarker,
} from "../model/tool-continuation.js";

export interface McpAuditEvidence {
  readonly version: 1;
  readonly callId: string;
  readonly actionId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number;
  readonly fingerprint: string;
  readonly selection: McpToolSelection;
  readonly configSource?: string;
  readonly requestId?: number;
  readonly outcome: McpCallResult["outcome"];
  readonly isError: boolean;
  readonly outputValidation?: McpCallResult["outputValidation"];
  readonly rpcCode?: number;
  readonly httpStatus?: number;
  readonly timedOut?: boolean;
  readonly responseKind: "tool-result" | "rpc-error" | "rpc-data" | "none";
  readonly response?: unknown;
  readonly redaction?: McpRedactionReceipt;
  readonly projectionUnconfirmed?: true;
  readonly responseSaved?: { readonly recordId: string };
}
const evidence = new WeakMap<NeutralMessage, McpAuditEvidence>();
const calls = new WeakMap<ToolCallBlock, ToolCallBlock>();
const replaySafeCalls = new WeakSet<ToolCallBlock>();
const pending = new WeakMap<McpAuditEvidence, McpCallResult>();
const failedCaptures = new WeakMap<object, ToolResult>();
const captureOwners = new WeakMap<McpAuditEvidence, object>();
const confirmed = new WeakSet<McpAuditEvidence>();
const anonymous = createMcpProjection();

/** Compare decimal literals without coercing their significant digits through a double. */
function decimalValue(input: string): string | undefined {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(input);
  if (!match) return undefined;
  const integer = match[2];
  if (integer === undefined) return undefined;
  const fraction = match[3] ?? "";
  const digits = (integer + fraction).replace(/^0+/u, "");
  if (digits.length === 0) return match[1] === "-" ? undefined : "0";
  const exponent = match[4] ?? "0";
  const sign = exponent.startsWith("-") ? -1 : 1;
  const magnitude = exponent.replace(/^[+-]?0*/u, "");
  if (magnitude.length > 6) return undefined;
  const base = sign * Number(magnitude || "0");
  const trimmed = digits.replace(/0+$/u, "");
  return `${match[1]}${trimmed}e${base - fraction.length + digits.length - trimmed.length}`;
}

/** Check the raw tree, since JSON.parse discards duplicate keys and rounds numbers. */
export function isSafeMcpArgumentSource(input: string): boolean {
  type Frame = { kind: "array" } | { kind: "object"; keys: Set<string>; nextKey: boolean };
  const frames: Frame[] = [];
  let index = 0;
  let containers = 0;
  while (index < input.length) {
    const char = input[index];
    if (char === '"') {
      const start = index++;
      while (index < input.length && input[index] !== '"') {
        if (input[index] === "\\") index++;
        index++;
      }
      if (index >= input.length) return false;
      index++;
      const frame = frames.at(-1);
      if (frame?.kind === "object" && frame.nextKey) {
        const key: unknown = JSON.parse(input.slice(start, index));
        if (typeof key !== "string" || frame.keys.has(key)) return false;
        frame.keys.add(key);
        frame.nextKey = false;
      }
      continue;
    }
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) {
      const start = index++;
      while (index < input.length && /[0-9eE+.-]/u.test(input.charAt(index))) index++;
      const original = input.slice(start, index);
      const value = Number(original);
      if (!Number.isFinite(value) || decimalValue(original) !== decimalValue(String(value)))
        return false;
      continue;
    }
    if (char === "{" || char === "[") {
      if (++containers > 16_384 || frames.length >= 33) return false;
      frames.push(
        char === "{" ? { kind: "object", keys: new Set(), nextKey: true } : { kind: "array" },
      );
    } else if (char === "}" || char === "]") {
      const frame = frames.pop();
      if (frame?.kind !== (char === "}" ? "object" : "array")) return false;
    } else if (char === ",") {
      const frame = frames.at(-1);
      if (frame?.kind === "object") frame.nextKey = true;
    }
    index++;
  }
  return frames.length === 0;
}

/** One original owner's acquired safe object, never a replay or another raw store. */
export function retainMcpCapture(owner: object, result: ToolResult): void {
  if (result.mcpAudit === undefined || confirmed.has(result.mcpAudit) || failedCaptures.has(owner))
    return;
  failedCaptures.set(owner, result);
  captureOwners.set(result.mcpAudit, owner);
}
export function hasUnconfirmedMcpCapture(owner: object): boolean {
  return failedCaptures.has(owner);
}

/** Value the projection immediately; long-lived history never holds the secret closure. */
export function registerMcpCall(call: ToolCallBlock, projection?: McpProjection): void {
  if (!call.name.startsWith("mcp__") || calls.has(call)) return;
  let argumentsView: string;
  let replaySafe = false;
  try {
    if (Buffer.byteLength(call.arguments) > 256 * 1024)
      throw new Error("MCP arguments exceed bounds");
    const parsed: unknown = JSON.parse(call.arguments);
    assertBoundedJson(parsed, 256 * 1024, 32, 16_384);
    const selected = projection ?? anonymous;
    const safe = selected.json(parsed);
    const canonical = JSON.stringify(safe.value);
    // Only preserve provider bytes when no discarded duplicate can hide a secret.
    replaySafe =
      projection !== undefined &&
      safe.redaction.fields === 0 &&
      safe.redaction.values === 0 &&
      !selected.containsKnown(canonical) &&
      !selected.containsKnown(call.arguments) &&
      isSafeMcpArgumentSource(call.arguments);
    argumentsView = selected.containsKnown(canonical)
      ? ""
      : replaySafe
        ? call.arguments
        : canonical;
  } catch {
    // A failed projection has no trustworthy secret-free diagnostic payload.
    argumentsView = "";
  }
  const projected = Object.freeze({ ...call, arguments: argumentsView });
  calls.set(call, projected);
  if (replaySafe) {
    replaySafeCalls.add(call);
    replaySafeCalls.add(projected);
    calls.set(projected, projected);
    copyPrivateToolOwner(call, projected);
  }
}

/** A model-proposed MCP name without an adopted connection has no safe argument projection. */
export function registerUnconfirmedMcpCall(call: ToolCallBlock): void {
  if (!call.name.startsWith("mcp__") || calls.has(call)) return;
  calls.set(call, Object.freeze({ ...call, arguments: "" }));
}

/** Equality alone does not establish the original connection's secret projection. */
export function isMcpCallReplaySafe(call: ToolCallBlock): boolean {
  return !call.name.startsWith("mcp__") || replaySafeCalls.has(call);
}
export function projectAuditMessage(message: NeutralMessage): NeutralMessage {
  if (
    message.role !== "assistant" ||
    !message.toolCalls?.some((call) => call.name.startsWith("mcp__"))
  )
    return message;
  const hasUnconfirmedNative =
    (message.nativeSearch !== undefined || privateToolMarker(message) !== undefined) &&
    message.toolCalls.some((call) => call.name.startsWith("mcp__") && !isMcpCallReplaySafe(call));
  const projected: Extract<NeutralMessage, { role: "assistant" }> = {
    ...message,
    toolCalls: message.toolCalls.map((call) => {
      if (call.name.startsWith("mcp__") && !calls.has(call)) registerMcpCall(call);
      return calls.get(call) ?? call;
    }),
    ...(hasUnconfirmedNative && message.nativeSearch !== undefined
      ? { nativeSearch: redactMcpNative(message.nativeSearch) }
      : hasUnconfirmedNative
        ? { nativeSearch: unknownPrivateToolMarker() }
        : {}),
  };
  copyPrivateToolMessage(message, projected);
  return projected;
}

function redactMcpNative(native: NativeSearchPayload): NativeSearchPayload {
  const stopReason = native.stopReason;
  const knownStops = [
    "end_turn",
    "stop_sequence",
    "tool_use",
    "pause_turn",
    "max_tokens",
    "refusal",
    "model_context_window_exceeded",
  ];
  const usage = native.usage;
  const safeUsage =
    usage === undefined
      ? undefined
      : {
          ...(Number.isSafeInteger(usage.inputTokens) && (usage.inputTokens ?? -1) >= 0
            ? { inputTokens: usage.inputTokens }
            : {}),
          ...(Number.isSafeInteger(usage.outputTokens) && (usage.outputTokens ?? -1) >= 0
            ? { outputTokens: usage.outputTokens }
            : {}),
        };
  return {
    version: 1,
    wire: native.wire,
    source: {
      provider: native.source.provider,
      endpoint: native.source.endpoint,
      model: native.source.model,
    },
    blocks: [{ type: MCP_REDACTED_NATIVE_BLOCK }],
    replayable: false,
    ...(stopReason !== undefined && knownStops.includes(stopReason) ? { stopReason } : {}),
    ...(safeUsage === undefined ? {} : { usage: safeUsage }),
  };
}

/** Persist no opaque provider block that can contain an MCP call or its private inputs. */
export function projectPersistedMessage(message: NeutralMessage): NeutralMessage {
  const projected = projectAuditMessage(message);
  if (message.role !== "assistant" || projected.role !== "assistant") return projected;
  const native = message.nativeSearch;
  if (native !== undefined && (isPrivateToolMarker(native) || isClosedPrivateToolMarker(native)))
    return {
      ...projected,
      nativeSearch: unknownPrivateToolMarker(
        isPrivateToolMarker(native) || !isClosedPrivateToolMarker(native),
      ),
    };
  const privateMarker = privateToolMarker(message);
  if (native === undefined && privateMarker !== undefined)
    return { ...projected, nativeSearch: privateMarker };
  if (
    native !== undefined &&
    native.blocks.some((block) =>
      ["thinking", "redacted_thinking", "reasoning"].includes(String(block.type)),
    ) &&
    !message.toolCalls?.some((call) => call.name.startsWith("mcp__")) &&
    !nativeSearchMayContainMcp(native)
  ) {
    const serverResults = new Set(
      native.blocks
        .filter((block) => block.type === "web_search_tool_result")
        .map((block) => block.tool_use_id),
    );
    const unresolvedServer = native.blocks.some(
      (block) =>
        (block.type === "server_tool_use" && !serverResults.has(block.id)) ||
        (block.type === "web_search_call" &&
          !["completed", "failed"].includes(String(block.status))),
    );
    return {
      ...projected,
      nativeSearch: unknownPrivateToolMarker(
        !native.replayable ||
          (message.toolCalls?.length ?? 0) > 0 ||
          unresolvedServer ||
          (native.wire === "anthropic-messages" &&
            !["end_turn", "stop_sequence"].includes(native.stopReason ?? "")),
      ),
    };
  }
  const marker =
    native?.replayable === false &&
    native.blocks.length === 1 &&
    native.blocks[0]?.type === MCP_REDACTED_NATIVE_BLOCK
      ? native.blocks[0]
      : undefined;
  if (
    native === undefined ||
    (marker === undefined &&
      !message.toolCalls?.some((call) => call.name.startsWith("mcp__")) &&
      !nativeSearchMayContainMcp(native))
  )
    return projected;
  return { ...projected, nativeSearch: redactMcpNative(native) };
}
export function projectMcpCall(call: ToolCallBlock): ToolCallBlock {
  if (call.name.startsWith("mcp__") && !calls.has(call)) registerMcpCall(call);
  return calls.get(call) ?? call;
}
export function attachMcpAudit(message: NeutralMessage, audit: McpAuditEvidence): void {
  const original = evidence.get(message);
  if (original !== undefined && original.actionId !== audit.actionId)
    throw new Error("MCP original result identity changed");
  if (original === undefined) evidence.set(message, audit);
}
export function readMcpAudit(message: NeutralMessage): McpAuditEvidence | undefined {
  return evidence.get(message);
}
export function mcpAuditRecord(message: NeutralMessage): McpAuditEvidence | undefined {
  const audit = evidence.get(message);
  if (audit && pending.has(audit))
    throw new Error("MCP 完整结果安全保存未确认；原结果与owner保留，请勿重发");
  return audit;
}
/** Only the original append consumer calls this after real writer/prefix confirmation. */
export function confirmMcpAudit(message: NeutralMessage, recordId: string): void {
  const audit = mcpAuditRecord(message);
  if (!audit || audit.responseSaved) return;
  const { response: _response, ...identity } = audit;
  void _response;
  confirmed.add(audit);
  evidence.set(message, Object.freeze({ ...identity, responseSaved: Object.freeze({ recordId }) }));
  const owner = captureOwners.get(audit);
  if (owner !== undefined && failedCaptures.get(owner)?.mcpAudit === audit) {
    failedCaptures.delete(owner);
    captureOwners.delete(audit);
  }
}

export function buildMcpAudit(input: {
  callId: string;
  identity: Pick<McpAuditEvidence, "actionId" | "agentId" | "generation" | "fingerprint">;
  taskId: string;
  selection: McpToolSelection;
  configSource?: string;
  result: McpCallResult;
  projection: McpProjection;
  modelName: string;
}): ToolResult & { mcpAudit: McpAuditEvidence } {
  const { result, projection } = input;
  const responseKind =
    result.rawResult !== undefined
      ? "tool-result"
      : result.rpcError !== undefined
        ? "rpc-error"
        : Object.hasOwn(result, "rpcData")
          ? "rpc-data"
          : "none";
  const original = result.rawResult ?? result.rpcError ?? result.rpcData;
  let projected: ReturnType<McpProjection["json"]> | undefined,
    output: string,
    unconfirmed = false;
  try {
    if (responseKind !== "none") projected = projection.json(original);
    if (result.result && projected) {
      if (!protocolRecord(projected.value) || !Array.isArray(projected.value.content))
        throw new Error("MCP safe result shape is unconfirmed");
      output = renderToolResult(
        {
          rawResult: projected.value,
          isError: result.result.isError,
          content:
            result.outcome === "unknown"
              ? [
                  { type: "text", text: "MCP 结果待核查，原资源占用保留；请勿自动重试。" },
                  ...projected.value.content,
                ]
              : projected.value.content,
          ...(Object.hasOwn(projected.value, "structuredContent")
            ? { structuredContent: projected.value.structuredContent }
            : {}),
        },
        input.modelName,
        16 * 1024 * 1024,
      );
    } else output = projection.text(result.output);
  } catch {
    unconfirmed = true;
    output = "MCP 已取得结果，但完整安全保存未确认；原结果与owner保留，请勿重发。";
  }
  let audit: McpAuditEvidence = Object.freeze({
    version: 1,
    callId: input.callId,
    taskId: input.taskId,
    ...input.identity,
    selection: input.selection,
    ...(input.configSource === undefined
      ? {}
      : { configSource: projection.text(input.configSource) }),
    outcome: unconfirmed ? "unknown" : result.outcome,
    isError: unconfirmed || result.outcome !== "succeeded",
    responseKind,
    ...(result.requestId === undefined ? {} : { requestId: result.requestId }),
    ...(result.outputValidation === undefined ? {} : { outputValidation: result.outputValidation }),
    ...(result.rpcCode === undefined ? {} : { rpcCode: result.rpcCode }),
    ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
    ...(result.timedOut === undefined ? {} : { timedOut: result.timedOut }),
    ...(projected === undefined
      ? {}
      : { response: projected.value, redaction: projected.redaction }),
    ...(unconfirmed ? { projectionUnconfirmed: true as const } : {}),
  });
  try {
    assertBoundedJson(audit, 20 * 1024 * 1024, 72, 70_000);
  } catch {
    const { response: _response, ...identity } = audit;
    void _response;
    audit = Object.freeze({
      ...identity,
      outcome: "unknown",
      isError: true,
      projectionUnconfirmed: true,
    });
    unconfirmed = true;
    output = "MCP 已取得结果，但完整安全保存未确认；原结果与owner保留，请勿重发。";
  }
  if (unconfirmed) pending.set(audit, result);
  return { output, isError: audit.isError, mcpAudit: audit };
}
