import type { BoundModel, FailureCode, ModelRequest } from "./types.js";
import type { WireAdapter } from "./types.js";
import { ModelFailure } from "./types.js";
import type { ModelCapacityReference } from "./client.js";

export type SmokeCheckName = "plain" | "streaming" | "tool_use" | "json_mode" | "vision";

export interface SmokeCheckResult {
  readonly check: SmokeCheckName;
  readonly status: "pass" | "fail" | "timeout";
  readonly latencyMs: number;
  readonly model?: string;
  readonly detail?: string;
  readonly failureCode?: FailureCode;
}

export interface SmokeReport {
  readonly model: string;
  readonly checks: readonly SmokeCheckResult[];
}

const CHECK_TIMEOUT_MS = 30_000;
const VISION_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAMAAAABACAIAAADDDu+IAAABOklEQVR4nO3SwQkAMAzDQO+/dDtEH0JUoAGccNuOOn7B8wHqhj8wQOoCREcLCBC9IEDq+AUBUscvCJA6fkGA1PELAqSOXxAgdfyCAKnjFwRIHb8gQOr4BQFSxy8IkDp+QYDU8QsCpI5fECB1/IIAqeMXBEgdvyBA6vgFAVLHLwiQOn5BgNTxCwKkjl8QIHX8ggCp4xcESB2/IEDq+AUBUscvCJA6fkGA1PELAqSOXxAgdfyCAKnjFwRIHb8gQOr4BQFSxy8IkDp+QYDU8QsCpI5fECB1/IIAqeMXBEgdvyBA6vgFAVLHLwiQOn5BgNTxCwKkjl8QIHX8ggCp4xcESB2/IEDq+AUBUscvCJA6fkGA1PELAqSOXxAgdfyCAKnjFwRIHb8gQOr4BQFSxy8IkDp+QYDU8Qv+BnQBRy/DsgVcFZIAAAAASUVORK5CYII=";

/** 能力冒烟（DDD 05 §7）：固定测试内容，不上传项目文件（PRD 5.5.1）。 */
export async function runSmoke(
  bound: BoundModel,
  adapter: WireAdapter,
  options: {
    check?: "vision";
    signal?: AbortSignal;
    capacity?: Pick<ModelCapacityReference, "owner" | "binding">;
    /** Setup must not expose upstream echoes of a newly entered credential. */
    safeDiagnostics?: boolean;
  } = {},
): Promise<SmokeReport> {
  const checks: SmokeCheckResult[] = [];
  const checkTool = (model: BoundModel, wire: WireAdapter, signal: AbortSignal) =>
    smokeToolUse(model, wire, signal, options.capacity);
  const selected =
    options.check === "vision"
      ? ([["vision", smokeVision]] as const)
      : ([
          ["plain", smokePlain],
          ["streaming", smokeStream],
          ["tool_use", checkTool],
          ["json_mode", smokeJsonMode],
        ] as const);
  for (const [name, run] of selected) {
    options.signal?.throwIfAborted();
    if (
      options.capacity !== undefined &&
      !options.capacity.owner.bindingSettled(options.capacity.binding)
    )
      throw new ModelFailure("TRANSPORT", "原模型检查请求关闭未确认；已停止后续检查及保存。");
    checks.push(
      await timed(
        name,
        (signal) => run(bound, adapter, signal),
        options.signal,
        options.safeDiagnostics,
        bound,
      ),
    );
    options.signal?.throwIfAborted();
  }
  if (
    options.capacity !== undefined &&
    !options.capacity.owner.bindingSettled(options.capacity.binding)
  )
    throw new ModelFailure("TRANSPORT", "原模型检查请求关闭未确认；未允许保存。");
  return { model: bound.model, checks };
}

async function smokeVision(
  bound: BoundModel,
  adapter: WireAdapter,
  signal: AbortSignal,
): Promise<{ pass: boolean; detail?: string; model?: string }> {
  if (!bound.capabilities?.includes("vision"))
    throw new ModelFailure("INVALID", "图片能力未声明；请先为当前模型开启图片能力，再显式检测。");
  const result = await adapter.complete(bound, {
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Name the three color blocks from left to right. Reply with exactly three lowercase English color names, separated by commas. Do not call tools.",
          },
          { type: "image", mime: "image/png", dataB64: VISION_PNG },
        ],
      },
    ],
    signal,
  });
  signal.throwIfAborted();
  const colors = result.text
    .trim()
    .toLowerCase()
    .replace(/\s*,\s*/gu, ",");
  const pass =
    result.finishReason === "stop" &&
    result.toolCalls.length === 0 &&
    (result.searchCalls?.length ?? 0) === 0 &&
    colors === "blue,red,yellow";
  return {
    pass,
    detail: pass
      ? "固定图片识别通过；仅本次配置/账户结果，未自动授予能力。"
      : "固定图片未完整识别或返回工具调用；未自动授予能力。",
    model: result.model,
  };
}

function plainRequest() {
  return { messages: [{ role: "user" as const, content: "Reply with exactly: OK" }] };
}

function withSignal(request: ModelRequest, signal: AbortSignal): ModelRequest {
  return { ...request, signal };
}

function timed(
  check: SmokeCheckName,
  run: (signal: AbortSignal) => Promise<{ pass: boolean; detail?: string; model?: string }>,
  parentSignal?: AbortSignal,
  safeDiagnostics = false,
  bound?: BoundModel,
): Promise<SmokeCheckResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new ModelFailure("TIMEOUT", "模型连接检查超时")),
      CHECK_TIMEOUT_MS,
    );
    run(
      parentSignal === undefined
        ? controller.signal
        : AbortSignal.any([parentSignal, controller.signal]),
    )
      .then((outcome) => {
        clearTimeout(timer);
        resolve({
          check,
          status: outcome.pass ? "pass" : "fail",
          latencyMs: Date.now() - started,
          ...(safeDiagnostics
            ? { detail: outcome.pass ? "检查通过" : "检查未通过" }
            : {
                ...(outcome.model !== undefined && outcome.model === bound?.model
                  ? { model: outcome.model }
                  : {}),
                ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
              }),
        });
      })
      .catch((error: unknown) => {
        clearTimeout(timer);
        const failure = error instanceof ModelFailure && error.code === "TIMEOUT";
        const guidance: Record<FailureCode, string> = {
          AUTH: "认证或产品权限被拒绝，请检查凭证和授权",
          QUOTA: "模型额度或账单受限，请检查提供商账户",
          RATE_LIMIT: "请求过于频繁，请稍后重试或降低并发",
          SERVER: "模型服务暂不可用，请稍后重试",
          TIMEOUT: "模型检查超时，请检查网络和服务",
          TRANSPORT: "模型网络请求失败，请检查地址和网络",
          INVALID: "模型请求或响应无效，请检查端点和模型兼容性",
        };
        const code = error instanceof ModelFailure ? error.code : undefined;
        const detail =
          check === "vision" && bound !== undefined && !bound.capabilities?.includes("vision")
            ? "图片能力未声明；请通过 codant model capabilities 命令为当前模型开启 --vision on，再显式检测。"
            : code !== undefined && Object.hasOwn(guidance, code)
              ? `${guidance[code]}（${code}）`
              : "模型检查失败，请检查模型地址和网络";
        resolve({
          check,
          status: failure ? "timeout" : "fail",
          latencyMs: Date.now() - started,
          ...(safeDiagnostics
            ? {
                detail: failure ? "检查超时" : "检查未通过，请检查模型端点与能力兼容性",
                ...(error instanceof ModelFailure ? { failureCode: error.code } : {}),
              }
            : { detail }),
        });
      });
  });
}

async function smokePlain(
  bound: BoundModel,
  adapter: WireAdapter,
  signal: AbortSignal,
): Promise<{ pass: boolean; detail?: string; model?: string }> {
  const result = await adapter.complete(bound, withSignal(plainRequest(), signal));
  return {
    pass: result.finishReason === "stop" && result.text.length > 0,
    ...(result.text.length === 0 ? { detail: "空响应" } : {}),
    model: result.model,
  };
}

async function smokeStream(
  bound: BoundModel,
  adapter: WireAdapter,
  signal: AbortSignal,
): Promise<{ pass: boolean; detail?: string; model?: string }> {
  const started = Date.now();
  let firstDeltaMs: number | undefined;
  let sawText = false;
  let finishReason: string | undefined;
  for await (const event of adapter.stream(bound, withSignal(plainRequest(), signal))) {
    if (
      (event.kind === "text-delta" || event.kind === "reasoning-delta") &&
      event.text.length > 0
    ) {
      firstDeltaMs ??= Date.now() - started;
      if (event.kind === "text-delta") sawText = true;
    }
    if (event.kind === "finish") {
      if (event.failure !== undefined) throw event.failure;
      finishReason = event.reason;
    }
  }
  signal.throwIfAborted();
  const pass = finishReason === "stop" && sawText;
  return {
    pass,
    detail: pass
      ? `首增量 ${firstDeltaMs ?? 0}ms，流式完整结束`
      : `流未完整返回文本（reason=${finishReason ?? "EOF"}）`,
  };
}

async function smokeToolUse(
  bound: BoundModel,
  adapter: WireAdapter,
  signal: AbortSignal,
  capacity?: Pick<ModelCapacityReference, "owner" | "binding">,
): Promise<{ pass: boolean; detail?: string; model?: string }> {
  const user = {
    role: "user" as const,
    content:
      "Call the echo tool exactly once with text 'hi'. After the tool returns, reply with its result.",
  };
  const tools = [
    {
      name: "echo",
      description: "Echo the given text back.",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    },
  ];
  const result = await adapter.complete(bound, {
    messages: [user],
    tools,
    signal,
  });
  signal.throwIfAborted();
  const call = result.toolCalls[0];
  if (
    result.finishReason !== "tool_use" ||
    result.toolCalls.length !== 1 ||
    (result.searchCalls?.length ?? 0) !== 0 ||
    call?.name !== "echo" ||
    !call.callId
  )
    return { pass: false, detail: "未返回唯一的 echo 工具调用" };
  let input: unknown;
  try {
    input = JSON.parse(call.arguments) as unknown;
  } catch {
    return { pass: false, detail: "echo 工具参数不是有效 JSON" };
  }
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    !Object.hasOwn(input, "text") ||
    (input as Record<string, unknown>).text !== "hi"
  )
    return { pass: false, detail: "echo 工具参数与预期不符" };
  if (capacity !== undefined && !capacity.owner.bindingSettled(capacity.binding))
    throw new ModelFailure("TRANSPORT", "原模型检查请求关闭未确认；已停止后续检查及保存。");
  signal.throwIfAborted();
  const continuation = await adapter.complete(bound, {
    messages: [
      user,
      {
        role: "assistant",
        content: result.text,
        toolCalls: result.toolCalls,
        ...(result.chatReasoning === undefined ? {} : { chatReasoning: result.chatReasoning }),
        ...(result.nativeSearch === undefined ? {} : { nativeSearch: result.nativeSearch }),
      },
      { role: "tool", toolCallId: call.callId, name: "echo", content: "hi" },
    ],
    tools,
    signal,
  });
  signal.throwIfAborted();
  const sameModel =
    result.reportedModel === undefined ||
    continuation.reportedModel === undefined ||
    result.reportedModel === continuation.reportedModel;
  const pass =
    continuation.finishReason === "stop" &&
    continuation.toolCalls.length === 0 &&
    (continuation.searchCalls?.length ?? 0) === 0 &&
    /(^|[^\p{L}\p{N}\p{M}_])hi(?=$|[^\p{L}\p{N}\p{M}_])/iu.test(continuation.text) &&
    sameModel;
  return {
    pass,
    detail: pass ? "echo 调用与结果往返通过" : "工具结果已回传，但后续响应未通过检查",
  };
}

async function smokeJsonMode(
  bound: BoundModel,
  adapter: WireAdapter,
  signal: AbortSignal,
): Promise<{ pass: boolean; detail?: string; model?: string }> {
  const result = await adapter.complete(bound, {
    messages: [{ role: "user", content: 'Return exactly this JSON object: {"ok": true}' }],
    jsonMode: true,
    signal,
  });
  let detail: string | undefined;
  try {
    JSON.parse(result.text);
  } catch {
    detail = "输出不是合法 JSON";
  }
  return {
    pass: detail === undefined && result.finishReason === "stop",
    ...(detail !== undefined
      ? { detail }
      : result.finishReason !== "stop"
        ? { detail: `finish=${result.finishReason}` }
        : {}),
    model: result.model,
  };
}
