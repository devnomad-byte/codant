import type { ModelCapacityState } from "@codant/api/model-capacity-client";
import type {
  ModelCapacityActivity,
  ModelCapacityProbeResponse,
} from "@codant/api/model-capacity-protocol";

const reason = {
  authentication: "鉴权失败",
  balance: "余额不足",
  quota: "额度耗尽",
  expired: "套餐到期",
  "rate-limit": "临时限流",
  overloaded: "服务过载",
  "transient-failures": "连续暂时失败",
} as const;
const quoted = (value: string): string => JSON.stringify(value);
export function asciiCapacityDetail(value: string): string {
  return quoted(value).replace(
    /[^ -~]/g,
    (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function at(value: number | null, unknown = "未知"): string {
  if (value === null) return unknown;
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : unknown;
}

function asciiCapacityState(value: ModelCapacityState, stale: boolean): string {
  const unknown = "unknown";
  const time = (value: number | null): string => at(value, unknown);
  const lines = [
    `Shared capacity${stale ? " (Refresh required: retained snapshot)" : ""} | ${value.status} | Observed ${time(value.observedAt)}`,
    `Daemon ${asciiCapacityDetail(value.instanceId)} | Configuration version ${value.configRevision} | Seq ${value.seq}`,
    `Groups ${value.totals.groups} | Requests ${value.totals.requests} | Request bodies ${value.bodies.count} / ${value.bodies.bytes} bytes`,
    "Window usage is based on local requests and estimates. Provider balances are separate. Unknown does not mean unlimited.",
    "MCP tools count toward shared model capacity only when explicitly assigned to a group.",
  ];
  if (value.startupUntilAt !== null)
    lines.push(`Startup protection until ${time(value.startupUntilAt)}`);
  for (const item of value.data) {
    if (item.kind === "request") {
      const context = Object.entries(item.context)
        .map(
          ([key, entry]) => `${key}=${entry === undefined ? unknown : asciiCapacityDetail(entry)}`,
        )
        .join(" ");
      lines.push(
        `Request ${item.requestId} | ${item.phase} | ${item.demand} | Deadline ${time(item.deadlineAt)}\n  ${context} | Groups ${item.groupIds.map(asciiCapacityDetail).join(", ")}`,
      );
      continue;
    }
    const config = item.configuration;
    const source = config?.source == null ? unknown : asciiCapacityDetail(config.source);
    const observedAt =
      config?.observedAt == null ? unknown : asciiCapacityDetail(config.observedAt);
    lines.push(
      `Group ${asciiCapacityDetail(item.id)} | ${item.scope} | ${item.metadata} | Effective concurrency ${item.effectiveConcurrency} / configured ${config?.maxConcurrency ?? unknown}`,
      `  RPM ${config?.rpm ?? unknown} | TPM ${config?.tpm ?? unknown} | Input TPM ${config?.inputTpm ?? unknown} | Output TPM ${config?.outputTpm ?? unknown}`,
      `  Source ${config?.sourceKind ?? unknown} ${source} | Date ${observedAt}`,
      `  Queued ${item.counts.queued} | Held ${item.counts.held} | Sent ${item.counts.sent} (including ${item.counts.closing} closing)`,
      `  Window requests ${item.window.rpmUsed} | Input ${item.window.inputTokens} | Output ${item.window.outputTokens} | Unknown usage ${item.window.unknownRequests} | Next change ${time(item.window.nextChangeAt)}`,
    );
    if (item.blockedReason !== null)
      lines.push(
        `  Hard block (${item.blockedReason}) | Block version ${item.blockRevision ?? unknown}. Fix the account or configuration before requesting a recovery probe.`,
      );
    if (item.cooldown !== null) {
      const status =
        item.cooldown.phase === "cooling"
          ? "Cooling until " + time(item.cooldown.notBeforeAt)
          : "Cooldown elapsed. Recovery awaits a single probe.";
      lines.push(
        `  ${status} (${item.cooldown.reason})${item.cooldown.probeActive ? " | Probe slot held" : ""}`,
      );
    }
  }
  return lines.join("\n");
}

/** The same original daemon facts are rendered in CLI and the TUI transcript. */
export function capacityStateText(value: ModelCapacityState, stale = false, ascii = false): string {
  if (ascii) return asciiCapacityState(value, stale);
  const lines = [
    `共享容量${stale ? "（原快照已过期，请刷新）" : ""} · ${value.status} · 观察 ${at(value.observedAt)}`,
    `daemon ${quoted(value.instanceId)} · 配置版本 ${value.configRevision} · seq ${value.seq}`,
    `容量组 ${value.totals.groups} · 请求 ${value.totals.requests} · 正文池 ${value.bodies.count} 项 / ${value.bodies.bytes} 字节`,
    "窗口计量为本机已知请求/估算预留，不代表厂商剩余额度；未知不等于无限制。",
    "未显式关联容量组的MCP工具不属于模型共享配额；当前列表仅反映已关联请求。",
  ];
  if (value.startupUntilAt !== null) lines.push(`启动保护至 ${at(value.startupUntilAt)}`);
  for (const item of value.data) {
    if (item.kind === "request") {
      const context = Object.entries(item.context)
        .map(([key, entry]) => `${key}=${entry === undefined ? "未知" : quoted(entry)}`)
        .join(" ");
      lines.push(
        `请求 ${item.requestId} · ${item.phase} · ${item.demand} · 截止 ${at(item.deadlineAt)}\n  ${context} · 组 ${item.groupIds.map(quoted).join(", ")}`,
      );
      continue;
    }
    const config = item.configuration;
    lines.push(
      `组 ${quoted(item.id)} · ${item.scope} · ${item.metadata} · 有效并发 ${item.effectiveConcurrency} / 配置 ${config?.maxConcurrency ?? "未知"}`,
    );
    lines.push(
      `  RPM ${config?.rpm ?? "未知"} · TPM ${config?.tpm ?? "未知"} · 输入TPM ${config?.inputTpm ?? "未知"} · 输出TPM ${config?.outputTpm ?? "未知"}`,
    );
    lines.push(
      `  来源 ${config?.sourceKind ?? "未知"} ${config?.source == null ? "未知" : quoted(config.source)} · 日期 ${config?.observedAt ?? "未知"}`,
    );
    lines.push(
      `  等待 ${item.counts.queued} · 已持有 ${item.counts.held} · 已发送 ${item.counts.sent}（收束中 ${item.counts.closing}，包含于已发送）`,
    );
    lines.push(
      `  当前窗口 请求 ${item.window.rpmUsed} · 输入 ${item.window.inputTokens} · 输出 ${item.window.outputTokens} · 用量未知请求 ${item.window.unknownRequests} · 下次变化 ${at(item.window.nextChangeAt)}`,
    );
    if (item.blockedReason !== null)
      lines.push(
        `  硬阻断：${reason[item.blockedReason]} · 阻断版本 ${item.blockRevision ?? "未知"}；修正账号/配置后显式 probe，不自动恢复。`,
      );
    if (item.cooldown !== null)
      lines.push(
        `  ${reason[item.cooldown.reason]} · ${item.cooldown.phase === "cooling" ? "冷却至 " + at(item.cooldown.notBeforeAt) : "冷却已到点，待单次探测，尚未恢复"}${item.cooldown.probeActive ? " · 探测占位中" : ""}`,
      );
  }
  return lines.join("\n");
}

export function capacityProbeText(value: ModelCapacityProbeResponse, ascii = false): string {
  if (ascii) {
    const labels = {
      pending: "Accepted. Waiting for the original probe",
      recovered: "Recovered with initial concurrency 1",
      failed: "Probe failed. The original block remains",
      stale: "Configuration or block version changed. The new block remains",
      unknown: "Result unconfirmed. Do not resend",
    };
    const daemon = asciiCapacityDetail(value.instanceId);
    const settled =
      "physicalSettled" in value
        ? value.physicalSettled
          ? " | Original resources confirmed closed"
          : " | Original resource closure unconfirmed"
        : "";
    const failure =
      "failureCode" in value && value.failureCode !== undefined ? ` | ${value.failureCode}` : "";
    const detail = "reason" in value ? ` | ${value.reason}` : "";
    return `Recovery probe ${value.operationId} | Daemon ${daemon}\n${labels[value.status]}${settled}${failure}${detail}\nCheck again with /capacity status ${daemon} ${value.operationId}`;
  }
  const labels = {
    pending: "已接受，正在等待原探测",
    recovered: "已恢复，初始并发为1",
    failed: "探测失败，原阻断保留",
    stale: "配置或阻断版本已改变，未解除新阻断",
    unknown: "结果未确认，不能据此重发",
  };
  return `恢复探测 ${value.operationId} · daemon ${quoted(value.instanceId)}\n${labels[value.status]}${"physicalSettled" in value ? ` · 原实体${value.physicalSettled ? "已确认结束" : "尚未确认结束"}` : ""}${"failureCode" in value && value.failureCode !== undefined ? ` · ${value.failureCode}` : ""}${"reason" in value ? ` · ${value.reason}` : ""}\n查回：capacity status ${quoted(value.instanceId)} ${value.operationId}`;
}

export function capacityWaitUntil(
  activity: Pick<ModelCapacityActivity, "phase" | "untilAt"> | undefined,
): string | undefined {
  if (activity?.phase !== "queued" && activity?.phase !== "cooling") return undefined;
  const until = at(activity.untilAt);
  return until === "未知" ? undefined : until;
}

/** Formats an already attributed waiting activity for interactive displays. */
export function capacityActivityText(
  activity: Pick<ModelCapacityActivity, "phase" | "reason" | "untilAt" | "taskId"> | undefined,
  ascii = false,
): string | undefined {
  if (activity === undefined || activity.phase === "active" || activity.phase === "idle")
    return undefined;
  if (ascii) {
    const task = activity.taskId === undefined ? "" : ` | Task ${quoted(activity.taskId)}`;
    const detail = activity.reason === undefined ? "" : ` (${activity.reason})`;
    const until = at(activity.untilAt);
    if (activity.phase === "blocked") {
      return `Capacity blocked${detail} | /capacity probe <group-id> <model-alias> after fixing account or configuration${task}`;
    }
    if (activity.phase === "cooling") {
      return `Capacity cooling${detail}${until === "未知" ? "" : ` until ${until}`} | /capacity${task}`;
    }
    if (until !== "未知")
      return `Queued during startup protection until ${until} | /capacity${task}`;
    return `Waiting for shared model capacity${detail} | /capacity${task}`;
  }
  const detail = activity.reason === undefined ? "" : " · " + reason[activity.reason];
  const task = activity.taskId === undefined ? "" : " · 任务 " + quoted(activity.taskId);
  if (activity.phase === "blocked")
    return "模型容量已阻断" + detail + "；修正账号后显式恢复探测" + task;
  if (activity.phase === "cooling")
    return "模型容量冷却中" + detail + " · 可再次准入时间 " + at(activity.untilAt) + task;
  if (activity.untilAt !== null && at(activity.untilAt) !== "未知")
    return (
      "待发·启动保护（排队请求，预计至 " + at(activity.untilAt) + "；结束后仍可能等待）" + task
    );
  return "等待模型共享容量" + detail + task;
}
