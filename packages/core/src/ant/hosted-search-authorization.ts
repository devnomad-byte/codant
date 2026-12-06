import { createHash, randomUUID } from "node:crypto";

import { ConfigError, isHostedTool } from "../model/types.js";
import type { BoundModel, HostedToolSpec, ModelRequest } from "../model/types.js";
import { checkPermission, constrainPermissionMode } from "./permission.js";
import type { WorkerToolDeps } from "./worker-tool-deps.js";

type ToolList = NonNullable<ModelRequest["tools"]>;
type SearchScope = Readonly<{ kind: "session" | "task"; id: string }>;

/** Exactly the hosted declaration each adapter serializes for this wire. */
export function hasWireHostedSearch(bound: BoundModel, tools: ModelRequest["tools"]): boolean {
  const vendor =
    bound.wire === "openai-responses"
      ? "openai"
      : bound.wire === "anthropic-messages"
        ? "anthropic"
        : "zhipu";
  return tools?.some((tool) => isHostedTool(tool) && tool.vendor === vendor) ?? false;
}

function requestEndpoint(bound: BoundModel): string {
  let base = bound.baseUrl.replace(/\/+$/u, "");
  if (bound.wire === "anthropic-messages" && !/\/v\d+$/u.test(base)) base += "/v1";
  const suffix =
    bound.wire === "openai-responses"
      ? "/responses"
      : bound.wire === "anthropic-messages"
        ? "/messages"
        : "/chat/completions";
  try {
    const url = new URL(base + suffix);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("invalid endpoint");
    return url.href;
  } catch {
    throw new ConfigError("托管搜索端点无效或含凭证、查询参数，未发送模型请求。");
  }
}

function identity(bound: BoundModel, scope: SearchScope, tools: ToolList): string {
  // The key is private to the original Worker; neither this input nor its digest enters logs.
  return createHash("sha256")
    .update(
      JSON.stringify([
        scope.kind,
        scope.id,
        bound.wire,
        bound.provider,
        requestEndpoint(bound),
        bound.model,
        bound.apiKey,
        tools.filter(isHostedTool),
      ]),
    )
    .digest("hex");
}

function stepIdentity(bound: BoundModel, request: ModelRequest, tools: ToolList): string {
  // Preserve the original message objects: private continuation ownership is identity-based.
  // Only the digest is retained; the selected context and images never enter a log or prompt.
  return createHash("sha256")
    .update(
      JSON.stringify({
        messages: request.messages,
        tools,
        jsonMode: request.jsonMode,
        maxOutputTokens: request.maxOutputTokens ?? bound.maxOutputTokens,
        temperature: request.temperature,
        nativeSearchContinuation: request.nativeSearchContinuation,
      }),
    )
    .digest("hex");
}

/** Capture and authorize one original model step, then recheck at each physical send. */
export async function authorizeHostedSearch(
  deps: WorkerToolDeps,
  grants: Set<string>,
  bound: BoundModel,
  request: ModelRequest,
  scope: SearchScope,
  taskId: string,
  generation: number,
): Promise<{ tools: ToolList; assertBeforeSend: () => void }> {
  if (!scope.id) throw new ConfigError("托管搜索缺少原会话或任务身份，未发送模型请求。");
  const execution = deps.getExecution?.();
  if (execution === undefined) throw new ConfigError("托管搜索缺少原任务执行权，未发送模型请求。");
  // Settings are plain schema-validated data. Keep the approved copy through serialization.
  const tools = (request.tools ?? []).map((tool) =>
    isHostedTool(tool) ? structuredClone(tool) : tool,
  );
  const hosted = tools.filter(
    (tool): tool is HostedToolSpec => isHostedTool(tool) && hasWireHostedSearch(bound, [tool]),
  );
  if (hosted.length === 0) throw new ConfigError("托管搜索声明已变化，未发送模型请求。");
  const fingerprint = identity(bound, scope, tools);
  const stepFingerprint = stepIdentity(bound, request, tools);
  const grant = `hosted-search:${fingerprint}`;
  const signal = deps.signal;
  const assertOwner = (): void => {
    signal?.throwIfAborted();
    if (deps.getExecution?.() !== execution) throw new ConfigError("原搜索执行者已变化，未发送。");
    execution.assertFor(deps.bus, taskId, deps.id, generation);
    deps.assertCurrent?.();
    if (identity(bound, scope, tools) !== fingerprint)
      throw new ConfigError("搜索来源或设置已变化，未发送；请重新发起并审批。");
    if (stepIdentity(bound, request, tools) !== stepFingerprint)
      throw new ConfigError("待审批的模型请求内容已变化，未发送；请重新发起并审批。");
  };
  assertOwner();
  const originalMode = deps.getExecutionPermissionMode(execution);
  let approved = grants.has(grant);
  const permission = () => {
    assertOwner();
    return checkPermission(
      constrainPermissionMode(originalMode, deps.getExecutionPermissionMode(execution)),
      "web_search",
    );
  };
  const assertBeforeSend = (): void => {
    const current = permission();
    if (current === "deny") throw new ConfigError("计划模式禁止托管联网搜索，未发送模型请求。");
    if (current === "ask" && !approved)
      throw new ConfigError("托管联网搜索需要重新审批，未发送模型请求。");
  };
  const initial = permission();
  if (initial === "deny") assertBeforeSend();
  if (initial === "ask" && !approved) {
    if (deps.approvalHandler === undefined)
      throw new ConfigError("托管联网搜索需要审批，但没有审批处理者；未发送模型请求。");
    const tool = "托管联网搜索（厂商决定搜索词和次数）";
    const path = `${hosted.map((item) => item.vendor).join(", ")} · ${bound.provider}/${bound.model}`;
    const preview = [
      "厂商可能使用本次模型上下文，自行决定是否搜索、搜索词和次数。",
      scope.kind === "session"
        ? "本次批准仅此模型步；本会话自动将允许本会话后续同来源、同设置的模型步搜索。"
        : "本次批准仅此模型步；本会话自动仅允许本任务后续同来源、同设置的模型步搜索。",
      `模型端点：${requestEndpoint(bound)}`,
      `完整搜索设置（省略的可选项不发送，由厂商处理）：${JSON.stringify(hosted.map((item) => item.settings))}`,
      ...(hosted.some((item) => item.vendor === "zhipu")
        ? [
            "智谱固定启用搜索并请求返回搜索结果；searchPrompt 对应请求中的 search_prompt；recency=noLimit 时不发送时间过滤。",
          ]
        : []),
      "maxUses 是单模型请求的搜索次数上限；count 是搜索返回条数。",
    ].join("\n");
    // Count JSON escaping as it appears on the wire; leave ample room for the fixed RPC envelope.
    if (Buffer.byteLength(JSON.stringify({ tool, path, preview }), "utf8") > 16 * 1024)
      throw new ConfigError("搜索设置过长，无法完整展示审批；请缩小配置后重试，未发送。");
    const decision = await deps.approvalHandler({
      approvalId: `approval-${randomUUID()}`,
      tool,
      path,
      preview,
      ...(signal === undefined ? {} : { signal }),
    });
    assertOwner();
    if (decision === "abort") throw new ConfigError("托管搜索审批已中止，未发送模型请求。");
    if (decision !== "approved" && decision !== "approved_for_session")
      throw new ConfigError("托管搜索被用户拒绝，未发送模型请求；请调整任务或设置。");
    approved = true;
    assertBeforeSend();
    if (decision === "approved_for_session") grants.add(grant);
  }
  assertBeforeSend();
  return { tools, assertBeforeSend };
}
