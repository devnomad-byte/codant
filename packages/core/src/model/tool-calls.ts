import { ModelFailure, type ToolCallBlock } from "./types.js";
import { jsonNumbersRoundTrip } from "./json-number.js";

export function validateToolCalls(calls: readonly ToolCallBlock[]): void {
  for (const call of calls) {
    if (
      typeof call.callId !== "string" ||
      !call.callId ||
      typeof call.name !== "string" ||
      !call.name ||
      typeof call.arguments !== "string"
    ) {
      throw new ModelFailure("INVALID", "模型返回了不完整的工具调用");
    }
    try {
      JSON.parse(call.arguments);
    } catch {
      throw new ModelFailure(
        "INVALID",
        "模型返回的工具参数不是完整 JSON，可能是输出额度不足或模型格式错误；本次响应的本地工具批次未派发。请检查模型配置的 max_output_tokens，并以服务型号上限为准；未自动重试。",
      );
    }
    let exact = false;
    try {
      exact = jsonNumbersRoundTrip(call.arguments);
    } catch {
      // An unconfirmed source cannot authorize a tool call.
    }
    if (!exact) throw new ModelFailure("INVALID", "工具参数的数值无法无损传递；本批工具未执行。");
  }
}
