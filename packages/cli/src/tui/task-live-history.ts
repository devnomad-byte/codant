import type { SessionEventWire } from "@codant/api/protocol";
import { GIT_CONTEXT_UNAVAILABLE_SUMMARY } from "@codant/api/protocol";

export interface TaskLiveStep {
  readonly seq: number;
  readonly turnId: string;
  readonly type: string;
  readonly text: string;
}

/** Live previews are expendable; the original persisted history remains the recovery source. */
export class TaskLiveHistory {
  readonly #rows: TaskLiveStep[] = [];
  #generation = -1;
  #turnId: string | undefined;
  #seq = 0;
  #bytes = 0;
  omitted = false;

  constructor(
    readonly taskId: string,
    readonly supportsSearchStatusEvents = false,
  ) {}

  get rows(): readonly TaskLiveStep[] {
    return this.#rows;
  }

  receive(event: SessionEventWire): boolean {
    if (event.sessionId !== this.taskId) return false;
    const match = /^task-(\d+)$/u.exec(event.turnId);
    const generation = match === null ? undefined : Number(match[1]);
    if (
      generation === undefined ||
      !Number.isSafeInteger(generation) ||
      generation < this.#generation
    )
      return false;
    if (generation > this.#generation) {
      this.#generation = generation;
      this.#turnId = event.turnId;
      this.#seq = 0;
    }
    if (event.turnId !== this.#turnId || event.seq <= this.#seq) return false;
    if (event.seq > this.#seq + 1) this.omitted = true;
    this.#seq = event.seq;
    let text: string;
    switch (event.type) {
      case "model/text-delta":
      case "model/reasoning-delta":
        text = event.delta ?? "";
        break;
      case "model/started":
        text =
          "模型步骤开始" +
          (event.summary === GIT_CONTEXT_UNAVAILABLE_SUMMARY ? `\n${event.summary}` : "");
        break;
      case "model/completed":
        text =
          "模型请求返回" +
          (event.usage === undefined
            ? ""
            : ` · 输入 ${event.usage.inputTokens} / 输出 ${event.usage.outputTokens}`);
        break;
      case "tool/started":
        text = `工具步骤开始：${event.tool ?? "未知"}\n${event.summary ?? ""}`;
        break;
      case "tool/completed":
        text = `工具${event.isError ? "失败" : "返回"}：${event.tool ?? "未知"}\n${event.preview ?? ""}`;
        break;
      case "search/started":
        text = `搜索：${event.query ?? ""} 进行中`;
        break;
      case "search/completed":
        text = `搜索：${event.query ?? ""} ${
          event.searchStatus === undefined
            ? "状态未确认"
            : event.searchStatus === "failed" && !this.supportsSearchStatusEvents
              ? "失败或状态未确认（旧版后台）"
              : event.searchStatus === "ok"
                ? "完成"
                : "失败"
        }`;
        break;
      case "compact/started":
        text = `上下文压缩开始 · ${event.beforeTokens ?? "未知"} token`;
        break;
      case "compact/completed":
        text = `上下文压缩完成\n${event.summaryPreview ?? ""}`;
        break;
      case "compact/failed":
        text = `上下文压缩失败\n${event.error ?? "原因未提供"}`;
        break;
      case "turn/completed":
        text = `本轮返回\n${event.reply ?? ""}`;
        break;
      case "turn/failed":
      case "turn/interrupted":
        text =
          event.type === "turn/failed" && event.error === "本轮未完成；任务当前状态请查询。"
            ? event.error
            : `${event.type === "turn/failed" ? "本轮失败" : "本轮中断"}\n${event.error ?? ""}`;
        break;
      default:
        return false;
    }
    const last = this.#rows.at(-1);
    if (
      (event.type === "model/text-delta" || event.type === "model/reasoning-delta") &&
      last?.type === event.type &&
      last.turnId === event.turnId
    ) {
      text = last.text + text;
      this.#bytes -= Buffer.byteLength(last.text);
      this.#rows.pop();
    }
    if (text.length > 4096) {
      let start = text.length - 4096;
      const code = text.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) start++;
      text = text.slice(start);
      this.omitted = true;
    }
    this.#rows.push({ seq: event.seq, turnId: event.turnId, type: event.type, text });
    this.#bytes += Buffer.byteLength(text);
    while (this.#rows.length > 64 || this.#bytes > 24 * 1024) {
      const removed = this.#rows.shift();
      if (removed === undefined) break;
      this.#bytes -= Buffer.byteLength(removed.text);
      this.omitted = true;
    }
    return true;
  }
}
