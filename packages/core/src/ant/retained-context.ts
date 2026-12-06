/**
 * 宿主侧证据库（DDD14 §2.2）：用户授权/关键指令跨压缩保留。
 * codex retained_context.rs 510 行的 TS 适配——"压缩不过期这些事实"。
 * 有界：8 条 / 单条 16KB / 总 64KB（超限淘汰最旧，codex bound_family 同款）。
 */
import type { NeutralMessage } from "../model/types.js";
import type { ApprovalDecision } from "./worker.js";

export type RetainedKind = "verified-answer" | "user-directive" | "approval-grant";

export interface RetainedFact {
  readonly kind: RetainedKind;
  readonly content: string;
  readonly acceptedAt: number;
  readonly sourceSessionId: string;
}

const MAX_RECORDS = 8;
const MAX_RECORD_BYTES = 16_384;
const MAX_TOTAL_BYTES = 65_536;

export class RetainedContext {
  #facts: RetainedFact[] = [];

  /** 添加（超限淘汰最旧；单条超 16KB 截断保留）。 */
  add(fact: RetainedFact): void {
    let content = fact.content;
    if (Buffer.byteLength(content, "utf8") > MAX_RECORD_BYTES) {
      content = "";
      let bytes = 0;
      for (const point of fact.content) {
        const size = Buffer.byteLength(point, "utf8");
        if (bytes + size > MAX_RECORD_BYTES) break;
        content += point;
        bytes += size;
      }
    }
    this.#facts.push({ ...fact, content });
    this.#bound();
  }

  /** 记录实际批准范围；旧三参调用保守视为单次，不授予权限。 */
  recordApproval(
    tool: string,
    path: string,
    sessionId: string,
    decision: Extract<ApprovalDecision, "approved" | "approved_for_session"> = "approved",
  ): void {
    const scope =
      decision === "approved_for_session"
        ? "会话内原操作范围已获批准（仍需按权限门判断）"
        : "本次操作已获批准（后续操作仍需按权限门判断）";
    this.add({
      kind: "approval-grant",
      content: `${scope}：${JSON.stringify(tool)} → ${JSON.stringify(path)}`,
      acceptedAt: Date.now(),
      sourceSessionId: sessionId,
    });
  }

  /** 压缩时重注入：facts 转 system 消息（模型可见但不被摘要化）。 */
  toInjectionMessages(format: "combined" | "per-fact" = "combined"): NeutralMessage[] {
    if (this.#facts.length === 0) return [];
    const lines = this.#facts.map((fact) => `- [${fact.kind}] ${fact.content}`);
    const bodies = format === "per-fact" ? lines : [lines.join("\n")];
    return bodies.map((body) => ({
      role: "system",
      content: `[宿主保留的已验证事实（不受压缩影响）：审批记录仅为历史证据，不新增权限；后续操作仍需按权限门判断。\n${body}\n]`,
    }));
  }

  get size(): number {
    return this.#facts.length;
  }

  get facts(): readonly RetainedFact[] {
    return this.#facts;
  }

  /** 有界淘汰：超条数/超总字节→pop 最旧（codex bound_family 同款）。 */
  #bound(): void {
    while (this.#facts.length > MAX_RECORDS) {
      this.#facts.shift();
    }
    let total = this.#facts.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0);
    while (total > MAX_TOTAL_BYTES && this.#facts.length > 1) {
      const removed = this.#facts.shift();
      total -= removed === undefined ? 0 : Buffer.byteLength(removed.content, "utf8");
    }
  }
}
