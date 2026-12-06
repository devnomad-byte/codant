import { ModelFailure } from "../model/types.js";
import type { BoundModel, ModelRequest, NeutralResult, ToolCallBlock } from "../model/types.js";
import { createMcpProjection } from "../mcp/redaction.js";
import type { McpProjection } from "../mcp/redaction.js";
import { MCP_SECRET_KEY } from "../mcp/user-config.js";
import { isMcpCallReplaySafe, isSafeMcpArgumentSource, projectMcpCall } from "./mcp-audit.js";
import type { McpRoundTools } from "./mcp-round.js";

export const MCP_OUTPUT_LIMIT = 16 * 1024 * 1024;
export const MCP_OUTPUT_FAILURE =
  "模型响应包含疑似敏感信息或无法安全检查；尚未执行的后续工具未派发，先前操作不会自动重跑。请检查 MCP 连接配置。";
export const MCP_OUTPUT_EXPOSED_FAILURE =
  "模型响应包含疑似敏感信息或无法安全检查；此前已显示或保存的内容无法撤回。尚未执行的后续工具未派发，请检查 MCP 连接配置。";

/** Fixed diagnostics never include model output, credential values or parameter text. */
export class McpOutputFailure extends ModelFailure {
  constructor(exposed = false) {
    super("INVALID", exposed ? MCP_OUTPUT_EXPOSED_FAILURE : MCP_OUTPUT_FAILURE);
  }
}

/** Preserve model failure classification without exposing an unverified provider diagnostic. */
export function safeMcpModelFailure(error: ModelFailure, exposed = false): ModelFailure {
  if (error instanceof McpOutputFailure) return error;
  return new ModelFailure(
    error.code,
    exposed
      ? MCP_OUTPUT_EXPOSED_FAILURE +
          (error.hostedSearchUnconfirmed === true
            ? "联网搜索可能已执行，状态未确认，未自动重试。"
            : "")
      : error.hostedSearchUnconfirmed === true
        ? "模型响应未能安全完成；本次新本地工具未派发。联网搜索可能已执行，状态未确认，未自动重试。"
        : "模型响应未能安全完成；本次新本地工具未派发，先前操作不会自动重跑。",
    {
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      ...(error.retryAfterUnbounded === undefined
        ? {}
        : { retryAfterUnbounded: error.retryAfterUnbounded }),
      ...(error.hostedSearchUnconfirmed === true ? { hostedSearchUnconfirmed: true } : {}),
    },
  );
}

function argumentsProjection(calls: readonly ToolCallBlock[]): McpProjection | undefined {
  const values: string[] = [];
  for (const call of calls) {
    if (!call.name.startsWith("mcp__")) continue;
    if (Buffer.byteLength(call.arguments) > 256 * 1024 || !isSafeMcpArgumentSource(call.arguments))
      throw new McpOutputFailure();
    let input: unknown;
    try {
      input = JSON.parse(call.arguments) as unknown;
    } catch {
      throw new McpOutputFailure();
    }
    const pending: { value: unknown; sensitive: boolean }[] = [{ value: input, sensitive: false }];
    while (pending.length > 0) {
      const item = pending.pop();
      if (item === undefined) break;
      if (typeof item.value === "string" || typeof item.value === "number") {
        const value = String(item.value);
        if (item.sensitive && value.length > 0) values.push(value);
      } else if (Array.isArray(item.value)) {
        for (const value of item.value) pending.push({ value, sensitive: item.sensitive });
      } else if (item.value !== null && typeof item.value === "object") {
        for (const [key, value] of Object.entries(item.value))
          pending.push({ value, sensitive: item.sensitive || MCP_SECRET_KEY.test(key) });
      }
      if (values.length > 128) throw new McpOutputFailure();
    }
  }
  if (values.length === 0) return undefined;
  try {
    return createMcpProjection(values);
  } catch {
    throw new McpOutputFailure();
  }
}

/** Only the live request owns these projections; they are never stored in history or events. */
export class McpOutputGuard {
  private readonly projections: McpProjection[];
  private readonly argumentViews = new WeakMap<NeutralResult, McpProjection | null>();
  private retainedBytes = 0;
  private unconfirmed = false;
  private output = "";
  private outputBytes = 0;
  private outputIncomplete = false;
  private exposed = false;
  private revision = 0;
  constructor(
    projections: readonly McpProjection[],
    private readonly captureCurrent?: () => readonly McpProjection[],
  ) {
    this.projections = [];
    this.include(projections);
  }

  include(projections: readonly McpProjection[]): void {
    for (const projection of projections) {
      if (this.projections.includes(projection)) continue;
      if (
        !Number.isSafeInteger(projection.retainedBytes) ||
        projection.retainedBytes < 0 ||
        this.projections.length >= 128 ||
        this.retainedBytes + projection.retainedBytes > MCP_OUTPUT_LIMIT
      ) {
        this.observe(undefined);
        return;
      }
      this.projections.push(projection);
      this.retainedBytes += projection.retainedBytes;
      this.revision++;
    }
  }

  observe(projection: McpProjection | undefined): void {
    if (projection === undefined) {
      if (!this.unconfirmed) this.revision++;
      this.unconfirmed = true;
    } else this.include([projection]);
  }

  get active(): boolean {
    return this.unconfirmed || this.projections.length > 0;
  }

  get version(): number {
    return this.revision;
  }

  get wasEmitted(): boolean {
    return this.exposed;
  }

  safeIdentity(value: string): boolean {
    if (this.unconfirmed) return false;
    try {
      return !this.projections.some((projection) => projection.containsKnownOutput(value));
    } catch {
      return false;
    }
  }

  recordDelta(value: string): void {
    if (this.outputIncomplete) {
      if (this.active) throw new McpOutputFailure(this.exposed);
      return;
    }
    this.outputBytes += Buffer.byteLength(value);
    if (this.outputBytes > MCP_OUTPUT_LIMIT) {
      this.output = "";
      this.outputIncomplete = true;
      if (this.active) throw new McpOutputFailure(this.exposed);
    } else this.output += value;
  }

  markEmitted(): void {
    this.exposed = true;
  }

  close(): void {
    this.projections.length = 0;
    this.output = "";
    this.retainedBytes = 0;
  }

  assertPrefixSafe(): void {
    if (!this.active) return;
    try {
      if (
        this.unconfirmed ||
        this.outputIncomplete ||
        this.projections.some((projection) => projection.containsKnownOutput(this.output))
      )
        throw new McpOutputFailure(this.exposed);
    } catch (error) {
      if (error instanceof McpOutputFailure) throw new McpOutputFailure(this.exposed);
      throw new McpOutputFailure(this.exposed);
    }
  }

  assertSafe(result: NeutralResult, orderedDeltas = ""): void {
    try {
      let argumentsView = this.argumentViews.get(result);
      if (argumentsView === undefined) {
        try {
          argumentsView = argumentsProjection(result.toolCalls) ?? null;
        } catch (error) {
          this.observe(undefined);
          throw error;
        }
        this.argumentViews.set(result, argumentsView);
      }
      if (argumentsView !== null) this.include([argumentsView]);
      if (this.captureCurrent !== undefined) {
        try {
          this.include(this.captureCurrent());
        } catch (error) {
          this.observe(undefined);
          throw error;
        }
      }
      this.assertPrefixSafe();
      if (
        (result.reasoning !== undefined || result.chatReasoning !== undefined) &&
        result.toolCalls.some((call) => call.name.startsWith("mcp__") && !isMcpCallReplaySafe(call))
      )
        throw new McpOutputFailure();
      const projections = this.projections;
      const source = result.chatReasoning?.source;
      const fields = [
        result.text,
        result.reasoning,
        result.chatReasoning?.content,
        source?.provider,
        source?.endpoint,
        source?.model,
        result.model,
        result.reportedModel,
        orderedDeltas,
        ...result.toolCalls.flatMap((call) => [call.callId, call.name]),
        ...(result.zhipuSearchObservation?.batches.flatMap((batch) =>
          batch.entries.flatMap((entry) => Object.values(entry.fields)),
        ) ?? []),
      ];
      if (
        fields.some(
          (field) =>
            typeof field === "string" &&
            (Buffer.byteLength(field) > MCP_OUTPUT_LIMIT ||
              projections.some((projection) => projection.containsKnownOutput(field))),
        )
      )
        throw new McpOutputFailure();
      for (const call of result.toolCalls) {
        const args = call.name.startsWith("mcp__")
          ? projectMcpCall(call).arguments
          : call.arguments;
        if (projections.some((projection) => projection.containsKnownOutput(args)))
          throw new McpOutputFailure();
      }
    } catch (error) {
      if (error instanceof McpOutputFailure) throw new McpOutputFailure(this.exposed);
      throw new McpOutputFailure(this.exposed);
    }
  }
}

/** MCP selection remains the sole authority for calls; filtering has no execution rights. */
export function mcpOutputGuard(
  bound: BoundModel,
  round: McpRoundTools,
  captured: readonly McpProjection[],
  finalTools: ModelRequest["tools"] = round.tools,
  previous?: McpOutputGuard,
  captureCurrent?: () => readonly McpProjection[],
): McpOutputGuard | undefined {
  if (bound.wire !== "openai-chat-completions") return undefined;
  const declared = (finalTools ?? []).filter(
    (tool) => "name" in tool && tool.name.startsWith("mcp__"),
  );
  for (const tool of declared) {
    if (!("name" in tool) || !round.selections.has(tool.name) || !round.projections.has(tool.name))
      throw new ModelFailure("INVALID", "MCP 输出安全检查来源未确认；本次模型请求未发送。");
  }
  const projections = [...new Set([...captured, ...round.projections.values()])];
  if (previous !== undefined) {
    previous.include(projections);
    return previous;
  }
  return projections.length === 0 && declared.length === 0
    ? undefined
    : new McpOutputGuard(projections, captureCurrent);
}
