import type { PlanIdentityWire, SessionEventWire } from "@codant/api/protocol";
import type { TaskPlanResponse } from "@codant/api/task-plan-protocol";
import type { SessionPlanResponse } from "@codant/api/session-plan-protocol";

type Result = TaskPlanResponse | SessionPlanResponse;
type Step = NonNullable<
  Extract<TaskPlanResponse, { status: "found" }>["confirmed"]
>["data"][number];
export interface PlanOwner {
  readonly kind: "session" | "task";
  readonly id: string;
}
export interface PlanDisplay {
  readonly key: string;
  readonly text: string;
  readonly asciiText?: string;
  readonly identity?: PlanIdentityWire;
  readonly relation: "current" | "historical" | "unknown";
  readonly proof: "confirmed" | "notification" | "legacy" | "notice";
  readonly cause?: unknown;
}
type PlanNote = string | { readonly zh: string; readonly en: string };
interface ConfirmedDisplay {
  readonly identity: PlanIdentityWire;
  readonly relation: PlanDisplay["relation"];
  readonly steps: readonly Step[];
  readonly explanation: string;
  readonly note: PlanNote;
  readonly proof: "confirmed" | "notification";
}
interface PlanPort {
  current(): boolean;
  read(cursor?: string): Promise<Result>;
}
const marks = { pending: "☐", in_progress: "◐", completed: "☑" };
const asciiMarks = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
const labels = {
  current: "当前已确认",
  historical: "历史已确认",
  unknown: "已确认历史 · 活动归属未知",
};
const asciiLabels = {
  current: "Current confirmed",
  historical: "Historical confirmed",
  unknown: "Confirmed history | Active ownership unknown",
};
// This is the fixed missing-trace diagnosis from the original Task history reader.
const missingTaskPlanTrace = {
  zh: "原计划轨迹尚不可用；没有宿主确认，未猜测为无计划。",
  en: "The original plan trace is unavailable. Plan status is unconfirmed.",
};
const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

function planLines(lines: readonly string[]): string {
  return lines.filter((line) => line.length > 0).join("\n");
}

class PlanReadError extends Error {
  constructor(
    zh: string,
    readonly en: string,
  ) {
    super(zh);
  }
}

/** One explicit original owner, never inferred from Task/Session text equality. */
export class PlanProjection {
  #request = 0;
  #disposed = false;
  #confirmed: ConfirmedDisplay | undefined;
  #notification: ConfirmedDisplay | undefined;
  #liveLookup: Promise<void> | undefined;
  constructor(
    readonly owner: PlanOwner,
    private readonly port: PlanPort,
    private readonly publish: (value: PlanDisplay) => void,
    private readonly clearNotice?: (key: string) => void,
  ) {}
  #noticeKey(): string {
    return JSON.stringify([this.owner.kind, this.owner.id, "notice"]);
  }
  #clearNotice(): void {
    this.clearNotice?.(this.#noticeKey());
  }
  #show(value: ConfirmedDisplay, cause?: unknown): void {
    const identity = value.identity;
    const key = JSON.stringify([this.owner.kind, this.owner.id, identity.revision]);
    this.publish({
      key,
      identity,
      relation: value.relation,
      proof: value.proof,
      text: planLines([
        "🗒 计划 · " +
          (value.proof === "notification" ? "待确认的实时通知" : labels[value.relation]) +
          " · 版本 " +
          identity.revision,
        "来源：" +
          (this.owner.kind === "session" ? "会话" : "任务") +
          " " +
          this.owner.id +
          "；任务 " +
          identity.taskId,
        value.explanation,
        ...value.steps.map((item) => marks[item.status] + " " + item.step),
        typeof value.note === "string" ? value.note : value.note.zh,
      ]),
      ...(this.owner.kind === "task"
        ? {
            asciiText: planLines([
              `Plan | ${value.proof === "notification" ? "Live notice awaiting confirmation" : asciiLabels[value.relation]} | Revision ${identity.revision}`,
              `Source: Task ${this.owner.id} | Plan task ${identity.taskId}`,
              value.explanation,
              ...value.steps.map((item) => asciiMarks[item.status] + " " + item.step),
              typeof value.note === "string" ? value.note : value.note.en,
            ]),
          }
        : {}),
      ...(cause === undefined ? {} : { cause }),
    });
  }
  #accept(value: ConfirmedDisplay): void {
    const notification = this.#notification;
    if (
      notification !== undefined &&
      (notification.identity.revision > value.identity.revision ||
        (notification.identity.revision === value.identity.revision &&
          !same(notification.identity, value.identity)))
    )
      throw new PlanReadError(
        "实时通知尚未匹配原宿主成功确认，上次成功内容已保留。",
        "The live notice has no matching host confirmation yet.",
      );
    const previous = this.#confirmed;
    if (previous !== undefined) {
      if (previous.identity.revision > value.identity.revision) return;
      if (
        previous.identity.revision === value.identity.revision &&
        !same(previous.identity, value.identity)
      )
        throw new PlanReadError(
          "同版本计划的原来源身份变化，上次成功内容已保留。",
          "The source identity changed for the same plan revision. The last confirmed plan is retained.",
        );
      if (previous.identity.revision < value.identity.revision)
        this.#show({
          ...previous,
          relation: "historical",
          note: {
            zh: "此版本已被后续成功计划更新。",
            en: "A later confirmed plan supersedes this revision.",
          },
        });
    }
    this.#confirmed = value;
    this.#notification = undefined;
    this.#clearNotice();
    this.#show(value);
  }
  #notice(note: PlanNote, cause?: unknown): void {
    if (this.#notification !== undefined) this.#show({ ...this.#notification, note }, cause);
    if (this.#confirmed !== undefined) {
      this.#confirmed = { ...this.#confirmed, relation: "unknown", note };
      this.#show(this.#confirmed, cause);
    } else if (this.#notification === undefined) {
      this.publish({
        key: this.#noticeKey(),
        text: "🗒 计划来源尚未确认\n" + (typeof note === "string" ? note : note.zh),
        ...(this.owner.kind === "task"
          ? { asciiText: "Plan source unconfirmed\n" + (typeof note === "string" ? note : note.en) }
          : {}),
        relation: "unknown",
        proof: "notice",
        ...(cause === undefined ? {} : { cause }),
      });
    }
  }
  /** Invalidate an automatic lookup without suppressing a newer real-time plan notification. */
  invalidateAutomatic(): void {
    if (this.#notification === undefined) this.#request++;
  }
  unavailable(reason: string): void {
    if (this.#disposed || !this.port.current()) return;
    this.invalidateAutomatic();
    this.#notice(reason);
  }
  receive(event: SessionEventWire): void {
    if (
      this.#disposed ||
      !this.port.current() ||
      event.sessionId !== this.owner.id ||
      event.type !== "plan/updated" ||
      event.plan === undefined
    )
      return;
    if (event.planIdentity === undefined) {
      this.publish({
        key: JSON.stringify([this.owner.kind, this.owner.id, "legacy", event.turnId, event.seq]),
        relation: "historical",
        proof: "legacy",
        text: planLines([
          "🗒 历史计划通知 · 缺少宿主确认身份，不作为当前计划",
          event.planExplanation ?? "",
          ...event.plan.map((item) => marks[item.status] + " " + item.step),
        ]),
        ...(this.owner.kind === "task"
          ? {
              asciiText: planLines([
                "Historical plan notice | No host confirmation identity",
                event.planExplanation ?? "",
                ...event.plan.map((item) => asciiMarks[item.status] + " " + item.step),
              ]),
            }
          : {}),
      });
      return;
    }
    const latest = Math.max(
      this.#confirmed?.identity.revision ?? 0,
      this.#notification?.identity.revision ?? 0,
    );
    if (event.planIdentity.revision < latest) return;
    this.#request++;
    this.#notification = {
      identity: event.planIdentity,
      relation: "unknown",
      steps: event.plan,
      explanation: event.planExplanation ?? "",
      proof: "notification",
      note: {
        zh: "仅收到实时通知；正在核对原宿主确认与工具结果，不作为当前成功计划。",
        en: "Live notice only. Waiting to match host confirmation and the tool result.",
      },
    };
    this.#show(this.#notification);
    const lookup = this.restore();
    this.#liveLookup = lookup;
    const clear = (): void => {
      if (this.#liveLookup === lookup) this.#liveLookup = undefined;
    };
    void lookup.then(clear, clear);
  }
  /** An idle refresh must not cancel a newer real-time confirmation already in flight. */
  async restoreAutomatically(eligible: () => boolean): Promise<void> {
    while (this.#liveLookup !== undefined) {
      await this.#liveLookup;
      if (this.#disposed || !this.port.current() || !eligible()) return;
    }
    if (!this.#disposed && this.port.current() && eligible()) await this.restore(eligible);
  }
  async restore(eligible: () => boolean = () => true): Promise<void> {
    const token = ++this.#request;
    const current = (): boolean =>
      !this.#disposed && token === this.#request && this.port.current() && eligible();
    if (!current()) return;
    try {
      let cursor: string | undefined, first: Extract<Result, { status: "found" }> | undefined;
      let identity: PlanIdentityWire | undefined,
        explanation = "";
      const steps: Step[] = [];
      let factSHA256: string | undefined,
        throughSeq: number | undefined,
        fingerprint: string | undefined;
      for (let pages = 0; pages < 128; pages++) {
        const result = await this.port.read(cursor);
        if (!current()) return;
        if (result.status === "unsupported") {
          this.#notice(result.reason);
          return;
        }
        if (result.status === "not-found") {
          if (this.#confirmed !== undefined || this.#notification !== undefined)
            this.#notice({
              zh: "原固定历史未找到对应的宿主成功确认。",
              en: "The original history snapshot did not contain matching host confirmation.",
            });
          return;
        }
        first ??= result;
        const confirmed = result.confirmed;
        if (confirmed === undefined) {
          if (cursor !== undefined)
            throw new PlanReadError(
              "计划分页缺少原成功确认。",
              "A plan page lacked the host confirmation.",
            );
          if (result.legacy !== undefined)
            this.publish({
              key: JSON.stringify([
                this.owner.kind,
                this.owner.id,
                "legacy",
                result.legacy.toolCallId,
                result.legacy.recordId,
              ]),
              relation: "historical",
              proof: "legacy",
              text:
                "🗒 历史工具文本 · 无宿主成功确认，不作为当前计划\n" +
                result.legacy.text +
                (result.legacy.truncated ? "\n本次为历史预览；完整原记录可在历史查看器读取。" : ""),
              ...(this.owner.kind === "task"
                ? {
                    asciiText:
                      "Historical tool text | No host confirmation\n" +
                      result.legacy.text +
                      (result.legacy.truncated
                        ? "\nPreview only. Open history for the full record."
                        : ""),
                  }
                : {}),
            });
          if (
            result.pending !== undefined ||
            result.state === "unavailable" ||
            this.#confirmed !== undefined ||
            this.#notification !== undefined
          ) {
            const missingTrace =
              this.owner.kind === "task" &&
              result.state === "unavailable" &&
              result.reason === missingTaskPlanTrace.zh;
            this.#notice(
              missingTrace
                ? missingTaskPlanTrace
                : (result.reason ??
                    result.pending?.reason ?? {
                      zh: "本次原固定历史没有宿主成功确认；保留上次完整计划，活动归属未知。",
                      en: "This history snapshot has no host confirmation. Active ownership is unknown.",
                    }),
            );
          } else if (result.state === "none") this.#clearNotice();
          return;
        }
        identity ??= confirmed.identity;
        factSHA256 ??= confirmed.factSHA256;
        throughSeq ??= result.throughSeq;
        fingerprint ??= result.fingerprint;
        if (
          !same(identity, confirmed.identity) ||
          factSHA256 !== confirmed.factSHA256 ||
          throughSeq !== result.throughSeq ||
          fingerprint !== result.fingerprint ||
          confirmed.offset !== steps.length ||
          confirmed.endOffset !== confirmed.offset + confirmed.data.length ||
          confirmed.explanation.offset !== explanation.length ||
          confirmed.explanation.endOffset !==
            confirmed.explanation.offset + confirmed.explanation.text.length ||
          confirmed.totalSteps !== first.confirmed?.totalSteps ||
          confirmed.explanation.totalLength !== first.confirmed?.explanation.totalLength ||
          confirmed.relation !== first.confirmed?.relation
        )
          throw new PlanReadError(
            "计划分页的原身份、水位或范围不连续，上次成功内容已保留。",
            "The task plan pages did not match the original identity, snapshot or range.",
          );
        steps.push(...confirmed.data);
        explanation += confirmed.explanation.text;
        if (
          steps.length > 64 ||
          new TextEncoder().encode(JSON.stringify({ steps, explanation })).byteLength > 64 * 1024
        )
          throw new PlanReadError(
            "完整计划超过原64KiB来源预算，本次未采用。",
            "The plan exceeded the 64 KiB source limit and was not adopted.",
          );
        const next = confirmed.nextCursor;
        if (next === undefined) {
          if (
            steps.length !== confirmed.totalSteps ||
            explanation.length !== confirmed.explanation.totalLength ||
            !confirmed.explanation.complete
          )
            throw new PlanReadError(
              "计划分页尚未完整，不能展示为完整成功计划。",
              "The plan pages were incomplete. The full plan is unconfirmed.",
            );
          this.#accept({
            identity,
            steps,
            explanation,
            relation: confirmed.relation,
            proof: "confirmed",
            note:
              first.pending === undefined
                ? {
                    zh: "来源：原宿主确认与工具结果匹配的固定历史页。",
                    en: "Matched host confirmation and tool result in the fixed history snapshot.",
                  }
                : {
                    zh: "另有未确认的工具结果；它没有替代此成功版本。",
                    en: "Another tool result is unconfirmed. This confirmed revision remains in view.",
                  },
          });
          return;
        }
        if (
          next === cursor ||
          (confirmed.data.length === 0 && confirmed.explanation.text.length === 0)
        )
          throw new PlanReadError(
            "计划分页没有进展，上次成功内容已保留。",
            "The plan cursor did not advance.",
          );
        cursor = next;
      }
      throw new PlanReadError(
        "计划分页超过128页预算，上次成功内容已保留。",
        "The plan lookup exceeded the 128-page limit.",
      );
    } catch (error) {
      if (current())
        this.#notice(
          error instanceof PlanReadError
            ? { zh: error.message, en: error.en }
            : error instanceof Error
              ? error.message
              : String(error),
          error,
        );
    }
  }
  disconnected(): void {
    this.#request++;
    if (this.#confirmed !== undefined)
      this.#notice({
        zh: "连接已变化；保留上次完整计划，活动归属需重新读取确认。",
        en: "Connection changed. The last confirmed plan is retained. Read again to confirm active ownership.",
      });
  }
  dispose(): void {
    this.#disposed = true;
    this.#request++;
  }
}
