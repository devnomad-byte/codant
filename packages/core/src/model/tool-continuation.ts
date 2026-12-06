import { createHash, createHmac, randomBytes } from "node:crypto";

import { ModelFailure } from "./types.js";
import type {
  BoundModel,
  NativeSearchPayload,
  NeutralMessage,
  NeutralStreamEvent,
  ToolCallBlock,
} from "./types.js";

/** The marker contains no provider output. It is valid in existing history schemas. */
export const PRIVATE_TOOL_MARKER = "codant_private_tool_pending_v1";
export const PRIVATE_TOOL_CLOSED = "codant_private_tool_closed_v1";

type Assistant = Extract<NeutralMessage, { role: "assistant" }>;
type Wire = "anthropic-messages" | "openai-responses";
type Source = NativeSearchPayload["source"];

interface Owner {
  bound: WeakRef<BoundModel> | undefined;
  keyTag: string;
  readonly wire: Wire;
  source: Source;
  prefix: string;
  blocks: string;
  calls: string;
  content: string;
}

// Only the original call objects, or an explicitly admitted equivalent projection, carry ownership.
const owners = new WeakMap<ToolCallBlock, Owner>();
const messages = new WeakMap<Assistant, Owner>();
const nativeOwners = new WeakMap<
  NativeSearchPayload,
  { bound: WeakRef<BoundModel>; keyTag: string; digest: string; prefix: string }
>();
const credentialKey = randomBytes(32);
const credentialTag = (key: string): string =>
  createHmac("sha256", credentialKey).update(key).digest("hex");

/** Hosted search can carry private thinking even when it has no client tool calls. */
export function hasPrivateNativeTurn(native: NativeSearchPayload): boolean {
  return native.blocks.some(
    (block) =>
      block.type === "thinking" || block.type === "redacted_thinking" || block.type === "reasoning",
  );
}

export function retainPrivateNativeTurn(
  bound: BoundModel,
  native: NativeSearchPayload | undefined,
  bodyText: string,
): void {
  if (native === undefined || !hasPrivateNativeTurn(native)) return;
  const body = JSON.parse(bodyText) as Record<string, unknown>;
  const field = native.wire === "anthropic-messages" ? "messages" : "input";
  const prefix = body[field];
  if (!Array.isArray(prefix)) throw new ModelFailure("INVALID", "原生续接的请求前缀不可用。");
  nativeOwners.set(native, {
    bound: new WeakRef(bound),
    keyTag: credentialTag(bound.apiKey),
    digest: createHash("sha256").update(JSON.stringify(native)).digest("hex"),
    prefix: digest(body, field, prefix),
  });
}

export function retainPrivateNativeEvents(
  bound: BoundModel,
  events: NeutralStreamEvent[],
  bodyText: string,
): NeutralStreamEvent[] {
  for (const event of events)
    if (event.kind === "native-search") retainPrivateNativeTurn(bound, event.payload, bodyText);
  return events;
}

export function hasPrivateNativeOwner(native: NativeSearchPayload): boolean {
  return nativeOwners.has(native);
}

export function canReplayPrivateNativeTurn(
  bound: BoundModel,
  native: NativeSearchPayload,
): boolean {
  if (!hasPrivateNativeTurn(native)) return true;
  const owner = nativeOwners.get(native);
  return (
    owner !== undefined &&
    owner.bound.deref() === bound &&
    owner.keyTag === credentialTag(bound.apiKey) &&
    owner.digest === createHash("sha256").update(JSON.stringify(native)).digest("hex")
  );
}

export function releasePrivateNativeTurn(native: NativeSearchPayload): void {
  nativeOwners.delete(native);
}

export function assertPrivateNativePrefix(
  native: NativeSearchPayload,
  body: Record<string, unknown>,
  field: "messages" | "input",
  prefix: unknown[],
): void {
  if (!hasPrivateNativeTurn(native)) return;
  if (nativeOwners.get(native)?.prefix !== digest(body, field, prefix))
    throw new ModelFailure("INVALID", "原生续接的请求前缀已变化；未发送续接请求，也未自动重试。");
}

function digest(
  body: Record<string, unknown>,
  field: "messages" | "input",
  prefix: unknown[],
): string {
  const copy = { ...body, [field]: prefix };
  delete copy.stream;
  return createHash("sha256").update(JSON.stringify(copy)).digest("hex");
}

function callValue(calls: readonly ToolCallBlock[]): string {
  return JSON.stringify(calls.map(({ callId, name, arguments: args }) => [callId, name, args]));
}

function ownerOf(calls: readonly ToolCallBlock[] | undefined): Owner | undefined {
  const owner = calls?.[0] === undefined ? undefined : owners.get(calls[0]);
  return owner !== undefined &&
    calls !== undefined &&
    calls.length > 0 &&
    calls.every((call) => owners.get(call) === owner) &&
    callValue(calls) === owner.calls
    ? owner
    : undefined;
}

/** Store only complete provider output associated with the exact originating request. */
export function retainPrivateToolTurn(input: {
  bound: BoundModel;
  source: Source | undefined;
  body: string;
  blocks: readonly Record<string, unknown>[];
  calls: readonly ToolCallBlock[];
  content: string;
}): void {
  if (input.calls.length === 0) return;
  const wire = input.bound.wire;
  if (wire !== "anthropic-messages" && wire !== "openai-responses") return;
  const hasReasoning = input.blocks.some((block) =>
    wire === "anthropic-messages"
      ? block.type === "thinking" || block.type === "redacted_thinking"
      : block.type === "reasoning",
  );
  if (!hasReasoning) return;
  if (
    wire === "anthropic-messages" &&
    input.blocks.some(
      (block) =>
        (block.type === "thinking" &&
          (typeof block.signature !== "string" || block.signature.length === 0)) ||
        (block.type === "redacted_thinking" &&
          (typeof block.data !== "string" || block.data.length === 0)),
    )
  )
    throw new ModelFailure("INVALID", "Anthropic 工具思考签名不完整；工具未执行。");
  if (input.source === undefined)
    throw new ModelFailure("INVALID", "工具思考来源无法确认；工具未执行。");
  const blocks = JSON.stringify(input.blocks);
  if (Buffer.byteLength(blocks) > 256 * 1024)
    throw new ModelFailure("INVALID", "工具思考原块超过安全预算；工具未执行。");
  const body = JSON.parse(input.body) as Record<string, unknown>;
  const field = wire === "anthropic-messages" ? "messages" : "input";
  const prefix = body[field];
  if (!Array.isArray(prefix))
    throw new ModelFailure("INVALID", "工具思考原请求无法确认；工具未执行。");
  const owner: Owner = {
    bound: new WeakRef(input.bound),
    keyTag: credentialTag(input.bound.apiKey),
    wire,
    source: { ...input.source },
    prefix: digest(body, field, prefix),
    blocks,
    calls: callValue(input.calls),
    content: input.content,
  };
  for (const call of input.calls) owners.set(call, owner);
}

export function hasPrivateToolTurn(calls: readonly ToolCallBlock[] | undefined): boolean {
  return calls?.some((call) => owners.has(call)) ?? false;
}

/** Keep original batch identity even if its public call array is later damaged. */
export function attachPrivateToolMessage(message: Assistant): void {
  const owner = ownerOf(message.toolCalls);
  if (owner !== undefined) messages.set(message, owner);
}

export function hasPrivateToolMessage(message: Assistant): boolean {
  return messages.has(message) || hasPrivateToolTurn(message.toolCalls);
}

export function copyPrivateToolMessage(original: Assistant, copy: Assistant): void {
  const owner = messages.get(original);
  if (owner !== undefined && original.content === copy.content && ownerOf(copy.toolCalls) === owner)
    messages.set(copy, owner);
}

/** Retain only a non-replayable tombstone after the owning execution ends. */
export function releasePrivateToolTurns(history: readonly NeutralMessage[]): void {
  const released = new Set<Owner>();
  for (const message of history) {
    if (message.role !== "assistant") continue;
    const attached = messages.get(message);
    if (attached !== undefined) released.add(attached);
    for (const call of message.toolCalls ?? []) {
      const owner = owners.get(call);
      if (owner !== undefined) released.add(owner);
    }
  }
  for (const owner of released) {
    owner.bound = undefined;
    owner.keyTag = "";
    owner.blocks = "";
    owner.calls = "";
    owner.content = "";
    owner.prefix = "";
    owner.source = { provider: "unknown", endpoint: "https://invalid.invalid/", model: "unknown" };
  }
}

/** Call only after the host confirms that projection preserves the original call exactly. */
export function copyPrivateToolOwner(original: ToolCallBlock, copy: ToolCallBlock): void {
  const owner = owners.get(original);
  if (
    owner !== undefined &&
    original.callId === copy.callId &&
    original.name === copy.name &&
    original.arguments === copy.arguments
  )
    owners.set(copy, owner);
}

export function privateToolMarker(message: Assistant): NativeSearchPayload | undefined {
  const owner =
    messages.get(message) ??
    message.toolCalls?.map((call) => owners.get(call)).find((value) => value !== undefined);
  return owner === undefined ? undefined : unknownPrivateToolMarker();
}

/** A damaged but identifiable marker cannot be silently mistaken for legacy history. */
export function isPrivateToolMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const blocks = (value as { blocks?: unknown }).blocks;
  return (
    Array.isArray(blocks) &&
    blocks.some(
      (block: unknown) =>
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === PRIVATE_TOOL_MARKER,
    )
  );
}

export function isClosedPrivateToolMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const source = item.source as Record<string, unknown> | undefined;
  const blocks = item.blocks;
  const block = Array.isArray(blocks)
    ? (blocks[0] as Record<string, unknown> | undefined)
    : undefined;
  return (
    Object.keys(item).length === 5 &&
    item.version === 1 &&
    item.wire === "anthropic-messages" &&
    item.replayable === false &&
    source !== undefined &&
    source !== null &&
    typeof source === "object" &&
    Object.keys(source).length === 3 &&
    source.provider === "unknown" &&
    source.endpoint === "https://invalid.invalid/" &&
    source.model === "unknown" &&
    Array.isArray(blocks) &&
    blocks.length === 1 &&
    block !== undefined &&
    block !== null &&
    typeof block === "object" &&
    Object.keys(block).length === 1 &&
    block.type === PRIVATE_TOOL_CLOSED
  );
}

export function unknownPrivateToolMarker(pending = true): NativeSearchPayload {
  return {
    version: 1,
    wire: "anthropic-messages",
    source: { provider: "unknown", endpoint: "https://invalid.invalid/", model: "unknown" },
    blocks: [{ type: pending ? PRIVATE_TOOL_MARKER : PRIVATE_TOOL_CLOSED }],
    replayable: false,
  };
}

/** Count hidden original blocks before the history and final request budgets are decided. */
export function privateToolTokens(message: NeutralMessage): number {
  if (message.role !== "assistant") return 0;
  const owner =
    messages.get(message) ??
    message.toolCalls?.map((call) => owners.get(call)).find((value) => value !== undefined);
  return owner === undefined ? 0 : Math.ceil(Buffer.byteLength(owner.blocks) / 3);
}

/** Restore one original batch after every prior batch has itself been restored. */
export function restorePrivateToolTurn(input: {
  bound: BoundModel;
  source: Source | undefined;
  body: Record<string, unknown>;
  field: "messages" | "input";
  index: number;
  count: number;
  message: Assistant;
}): void {
  const attached = messages.get(input.message);
  const owner = ownerOf(input.message.toolCalls);
  if (owner === undefined) {
    if (attached !== undefined || hasPrivateToolTurn(input.message.toolCalls))
      throw new ModelFailure(
        "INVALID",
        "原工具续接内容不可用或批次已变化；执行事实保留，未自动重试。",
      );
    return;
  }
  const entries = input.body[input.field];
  if (
    (attached !== undefined && attached !== owner) ||
    owner.bound?.deref() !== input.bound ||
    owner.keyTag !== credentialTag(input.bound.apiKey) ||
    JSON.stringify(owner.source) !== JSON.stringify(input.source) ||
    owner.wire !== input.bound.wire ||
    owner.content !== input.message.content ||
    !Array.isArray(entries) ||
    digest(input.body, input.field, entries.slice(0, input.index)) !== owner.prefix
  )
    throw new ModelFailure(
      "INVALID",
      "工具执行事实已保留，但原模型来源或请求前缀已变化；未自动重试。",
    );
  const blocks = JSON.parse(owner.blocks) as Record<string, unknown>[];
  entries.splice(
    input.index,
    input.count,
    ...(owner.wire === "anthropic-messages" ? [{ role: "assistant", content: blocks }] : blocks),
  );
}
