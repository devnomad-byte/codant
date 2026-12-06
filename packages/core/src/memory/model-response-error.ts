/** Safe phase diagnostics; rejected provider text never becomes an error payload. */
export class MemoryModelResponseError extends Error {
  readonly code: "extract_response_invalid" | "consolidate_response_invalid";
  readonly finishReason: "stop" | "length" | "pause" | "tool_use" | "error" | "unknown" | undefined;
  readonly observedToolCalls: boolean | undefined;
  constructor(
    readonly phase: "extract" | "consolidate",
    finishReason?: unknown,
    observedToolCalls?: boolean,
  ) {
    super(
      phase === "extract"
        ? "记忆抽取模型响应无效，未登记已处理"
        : "记忆巩固模型响应无效，未应用操作或登记已处理",
    );
    this.name = "MemoryModelResponseError";
    this.code = phase === "extract" ? "extract_response_invalid" : "consolidate_response_invalid";
    this.finishReason =
      finishReason === undefined
        ? undefined
        : finishReason === "stop" ||
            finishReason === "length" ||
            finishReason === "pause" ||
            finishReason === "tool_use" ||
            finishReason === "error"
          ? finishReason
          : "unknown";
    this.observedToolCalls = observedToolCalls;
  }
}
