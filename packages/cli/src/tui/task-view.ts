import type { TaskBrowserState } from "./task-browser.js";
import type { TaskQueryRecord } from "@codant/api/protocol";
import { wrapText } from "./screen-text.js";

const collaborationReceipts = {
  queued: ["Queued", "已入队"],
  "recipient-unavailable": ["Not delivered (recipient unavailable)", "未投递（接收方不可用）"],
  "queue-rejected": ["Queue rejected", "入队被拒绝"],
  recorded: ["Recorded by recipient", "接收方已存史"],
  "model-request": [
    "Included in model request (understanding and completion unconfirmed)",
    "已进入模型请求（不代表理解或完成）",
  ],
} as const;

function collaborationLabel(record: TaskQueryRecord, rootId: string, ascii: boolean): string {
  const label = (english: string, chinese: string) => (ascii ? english : chinese);
  const divider = label(" | ", " · ");
  const scope =
    record.ownerTaskId === rootId
      ? label("Root task fact", "根任务原事实")
      : label("Child task mirror", "子任务镜像");
  const unconfirmed =
    scope + divider + label("Collaboration evidence, status unconfirmed", "协作事实，状态未确认");
  if (
    record.version !== 1 ||
    !record.complete ||
    record.offset !== 0 ||
    !record.fragmentComplete ||
    record.endOffset !== record.recordLength ||
    record.text.length !== record.endOffset
  )
    return (
      scope + divider + label("Evidence fragment, status unconfirmed", "协作事实片段，状态未确认")
    );
  try {
    const value: unknown = JSON.parse(record.text);
    if (value === null || typeof value !== "object") return unconfirmed;
    const envelope = value as Record<string, unknown>;
    const fact = envelope["fact"];
    if (
      envelope["version"] !== 1 ||
      envelope["source"] !== "host-collaboration" ||
      envelope["taskId"] !== record.ownerTaskId ||
      fact === null ||
      typeof fact !== "object"
    )
      return unconfirmed;
    const item = fact as Record<string, unknown>;
    if (item["rootTaskId"] !== rootId) return unconfirmed;
    const message = item["message"];
    const nonempty = (input: unknown): boolean => typeof input === "string" && input.length > 0;
    const counter = (input: unknown): boolean =>
      typeof input === "number" && Number.isSafeInteger(input) && input >= 0;
    const validAccepted =
      item["kind"] === "accepted" &&
      (item["category"] === "message" || item["category"] === "terminal") &&
      nonempty(item["key"]) &&
      nonempty(item["senderTaskId"]) &&
      counter(item["senderGeneration"]) &&
      nonempty(item["targetTaskId"]) &&
      (item["targetGeneration"] === undefined || counter(item["targetGeneration"])) &&
      typeof item["note"] === "string" &&
      message !== null &&
      typeof message === "object" &&
      nonempty((message as Record<string, unknown>)["from"]) &&
      nonempty((message as Record<string, unknown>)["to"]) &&
      typeof (message as Record<string, unknown>)["content"] === "string" &&
      ["queue", "trigger"].includes(String((message as Record<string, unknown>)["deliveryMode"])) &&
      counter((message as Record<string, unknown>)["sentAt"]);
    const validReceipt =
      item["kind"] === "receipt" &&
      counter(item["at"]) &&
      typeof item["note"] === "string" &&
      (item["visibleBytes"] === undefined || counter(item["visibleBytes"])) &&
      (item["totalBytes"] === undefined || counter(item["totalBytes"])) &&
      (item["truncated"] === undefined || typeof item["truncated"] === "boolean");
    const messageId =
      validAccepted && message !== null && typeof message === "object"
        ? (message as Record<string, unknown>)["id"]
        : item["messageId"];
    if (
      (!validAccepted && !validReceipt) ||
      typeof messageId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(messageId)
    )
      return unconfirmed;
    const state = item["state"];
    const receipt =
      validReceipt && typeof state === "string" && Object.hasOwn(collaborationReceipts, state)
        ? collaborationReceipts[state as keyof typeof collaborationReceipts]
        : undefined;
    if (!validAccepted && receipt === undefined) return unconfirmed;
    const status =
      receipt === undefined ? label("Accepted", "已受理") : label(receipt[0], receipt[1]);
    return scope + divider + status + divider + label("Message ", "消息 ") + messageId;
  } catch {
    return unconfirmed;
  }
}

function safeCollaborationText(text: string): string {
  return text.replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u206f]/gu,
    (value) => `\\u${value.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function taskText(state: TaskBrowserState, ascii: boolean): string[] {
  const collaboration = state.mode === "collaboration";
  const englishView = ascii && (collaboration || state.mode === "plan");
  const label = (english: string, chinese: string) => (englishView ? english : chinese);
  const divider = label(" | ", " · ");
  const lines = [
    state.target?.submissionId === undefined
      ? label("Task: ", "任务：") +
        (collaboration ? safeCollaborationText(state.target?.taskId ?? "") : state.target?.taskId)
      : label("Submission: ", "提交：") +
        (collaboration
          ? safeCollaborationText(state.target.submissionId)
          : state.target.submissionId),
  ];
  lines.push(label("w File results | h History", "w 文件成果（写入 / 候选 / 交付） · h 执行历史"));
  if (state.mode === "plan") {
    lines.push(
      label(
        "Task plan and context | Source separate from the current session",
        "任务计划与上下文 · 来源独立于当前会话",
      ),
      label(
        "r reload | s summary | Up/Down, PgUp/PgDn, Home/End read all content",
        "r 重新读取 · s 概览 · ↑↓/PgUp/PgDn/Home/End 阅读全部内容",
      ),
    );
    const plan = state.plan;
    if (plan === undefined) {
      lines.push(label("No task plan source has been read yet.", "尚未取得真实 Task 计划来源。"));
      return lines;
    }
    lines.push(
      (ascii ? plan.compact?.asciiText : plan.compact?.text) ??
        label(
          "Compaction status has not been observed.",
          "尚未观察到此任务的压缩状态；不能据此判断从未压缩。",
        ),
      label(
        "e Evidence for compaction, its source and any failure",
        "e 原事实查询压缩记录、来源与失败原因",
      ),
    );
    if (plan.compact !== undefined && plan.observation !== "observing")
      lines.push(
        label(
          "Last compaction notice retained. Current progress is unconfirmed.",
          "以上保留上次压缩通知；当前进度尚未确认。",
        ),
      );
    lines.push(
      label("Full task ID: ", "完整任务 ID：") + plan.taskId,
      plan.phase === "loading"
        ? label(
            "Reading a fixed history snapshot. Live notices do not establish success.",
            "正在读取固定历史；实时通知不作为成功确认",
          )
        : plan.phase === "pending"
          ? label(
              "This live notice is awaiting matching confirmation from the host.",
              "实时通知尚未匹配原宿主成功确认",
            )
          : plan.phase === "disconnected"
            ? label(
                "Connection changed. Active ownership is unknown. Reconnect and press r to read the task plan.",
                "连接已变化，活动归属未知。重连后按 r 读取原任务计划。",
              )
            : plan.phase === "unsupported"
              ? label(
                  "Full task plan queries are unavailable on this connection.",
                  "此连接没有完整 Task 计划能力",
                )
              : plan.phase === "failed"
                ? label("The task source could not be read.", "本次原来源读取失败")
                : label("Task plan query finished.", "本次任务计划查询已结束。"),
      plan.observation === "observing"
        ? label(
            "Observing this task. Closing this view stops observation without cancelling the task.",
            "实时观察：同 Task 已绑定；关闭详情仅释放观察，不取消任务",
          )
        : plan.observation === "connecting"
          ? label("Connecting to the task observer.", "正在绑定原 Task 观察")
          : plan.observation === "closed"
            ? label(
                "Task observation stopped. A changed connection leaves active ownership unknown.",
                "Task 观察已停止；连接变化时活动归属未知",
              )
            : label(
                "Live observation unavailable. Press r to read the task plan.",
                "实时观察不可用；可按 r 显式读取原计划",
              ),
    );
    // Query failures already carried by the ASCII plan projection include their diagnostic.
    if (plan.error !== undefined && (!ascii || plan.display?.cause === undefined))
      lines.push(typeof plan.error === "string" ? plan.error : label(plan.error.en, plan.error.zh));
    if (plan.observationError !== undefined) {
      const detail = plan.observationError;
      lines.push(
        label("Observer: ", "观察反馈：") +
          (typeof detail === "string" ? detail : label(detail.en, detail.zh)),
      );
    }
    if (plan.confirmed !== undefined)
      lines.push(ascii ? (plan.confirmed.asciiText ?? plan.confirmed.text) : plan.confirmed.text);
    if (
      plan.display !== undefined &&
      (plan.display.proof !== "confirmed" || plan.confirmed?.key !== plan.display.key)
    )
      lines.push(ascii ? (plan.display.asciiText ?? plan.display.text) : plan.display.text);
    if (plan.confirmed === undefined && plan.display === undefined)
      lines.push(
        label(
          "The source read so far has no host-confirmed plan. Earlier tool text cannot establish the current plan.",
          "截至已读取的原来源没有宿主成功确认的计划；不会从旧工具文本推断当前计划。",
        ),
      );
    return lines;
  }
  const page = state.mode === "summary" ? state.inspection : state.evidence;
  lines.push(
    state.phase === "loading"
      ? label("Reading...", "正在读取…")
      : state.phase === "failed"
        ? label("Read failed | r retry", "读取失败 · r 重试")
        : state.phase === "disconnected"
          ? label("Disconnected | r retry after reconnecting", "连接已断开 · 重连后 r 查询原 ID")
          : state.phase === "unsupported"
            ? label("Full query unavailable | Upgrade daemon", "完整查询不可用 · 请升级 daemon")
            : label("Read-only task query", "原任务只读查询"),
  );
  if (state.error !== undefined) lines.push(state.error);
  if (page !== undefined && state.phase !== "ready")
    lines.push(
      label("Last successful page, original read boundary", "以下保留上次成功页，水位未刷新"),
    );
  if (page === undefined) return lines;
  if (page.status === "unsupported") {
    lines.push(page.reason);
    if (page.available !== undefined)
      lines.push(
        label(
          "Current preview only. Full history is unconfirmed.",
          "仅当前预览；完整历史一致性不可确认",
        ),
        JSON.stringify(page.available, null, 2),
      );
    return lines;
  }
  lines.push(
    label("Source: ", "来源：") +
      page.source +
      " v" +
      page.version +
      divider +
      label("History through seq ", "历史水位 ") +
      page.throughSeq,
  );
  if (page.status === "not-found") {
    lines.push(
      page.reason,
      label(
        "No root task through this sequence. The submission may still be queued. No automatic resend.",
        "截至本水位无已建根任务，不表示原提交未排队；不会自动重发。",
      ),
    );
    return lines;
  }
  if (state.mode !== "summary" && "data" in page) {
    const scanned = state.collaborationPages ?? 0;
    lines.push(
      collaboration
        ? label(
            `Collaboration messages and receipts | ${scanned} pages scanned | ${page.data.length} fragments`,
            `协作消息与回执 · 本次扫描 ${scanned} 原页 · ${page.data.length} 片段`,
          )
        : "完整授权且已脱敏内容 · 本页 " + page.data.length + " 片段",
    );
    if (collaboration && state.collaborationEarlierEvicted === true)
      lines.push(
        label(
          "Earlier pages left the cache | m restart the scan (may get a new boundary)",
          "更早已读页移出缓存 · m 从头重查（可能取得新水位）",
        ),
      );
    if (collaboration && page.data.length === 0)
      lines.push(
        page.nextCursor === undefined
          ? label(
              "No more recognized evidence at this boundary. Some old formats may be unrecognized.",
              "当前水位没有更多可识别的协作事实；旧格式可能无法识别。",
            )
          : label(
              "No collaboration evidence in these pages | n continue at this boundary",
              "本次扫描未找到协作事实；按 n 继续扫描原水位。",
            ),
      );
    for (const record of page.data)
      lines.push(
        "",
        ...(collaboration ? [collaborationLabel(record, page.rootId, ascii)] : []),
        record.source +
          " v" +
          record.version +
          divider +
          (collaboration ? safeCollaborationText(record.command) : record.command) +
          divider +
          "seq " +
          record.journalSeq +
          "/" +
          record.factIndex +
          divider +
          label("Owner ", "归属 ") +
          (collaboration ? safeCollaborationText(record.ownerTaskId) : record.ownerTaskId),
        label("Original record: ", "原记录：") +
          (record.complete
            ? label("complete", "完整")
            : label("source incomplete", "历史来源不完整")) +
          divider +
          label("Showing ", "展示 ") +
          record.offset +
          ".." +
          record.endOffset +
          "/" +
          record.recordLength +
          divider +
          (record.fragmentComplete
            ? label("Last fragment", "本记录末片")
            : label("More fragments", "本记录尚有后片")),
        collaboration ? safeCollaborationText(record.text) : record.text,
      );
    lines.push(
      page.nextCursor === undefined
        ? collaboration
          ? label(
              "Scan complete. Some old formats may be unrecognized | p previous | e all evidence",
              "原水位已扫描完；旧格式可能无法识别 · e 查看全部原事实",
            )
          : "本范围已到末页（空页也保留原水位）"
        : collaboration
          ? label(
              "n continue | p previous | e all evidence",
              "n 继续扫描 · p 返回已读页 · e 查看全部原事实",
            )
          : "尚有内容 · n 下一页（不会自动下载）",
    );
    return lines;
  }
  if (!("task" in page)) return lines;
  const task = page.task;
  lines.push(
    "完整任务 ID：" + task.id,
    "根任务：" + task.rootTaskId,
    "父任务：" + (task.parentTaskId ?? "根任务"),
    "状态：" +
      task.status +
      " · 逻辑任务：" +
      task.logicalTaskId +
      " · 尝试 " +
      task.attempt +
      (task.effective ? "（有效）" : "（原历史）"),
    "标题预览：" + task.titlePreview,
    "验收预览：" + task.acceptancePreview,
  );
  if (task.failurePreview !== undefined) lines.push("原失败预览：" + task.failurePreview);
  lines.push(
    ascii
      ? "h History | l Plan and context | m Collaboration | e All evidence"
      : "h 执行历史 · l 计划与上下文 · m 协作消息/回执 · e 全部原事实",
    "完整字段/旧失败/文件清单：f 查看原水位全部字段",
    "有效依赖（" + page.dependencyCount + "）：",
    ...page.effectiveDependencies,
    page.dependenciesComplete ? "有效依赖已完整" : "依赖尚有完整字段 · f 查看",
  );
  const budget = page.budget;
  if (budget.state === "uninitialized") lines.push("预算：尚未初始化，不能据此报可用满额或用量0");
  else
    lines.push(
      "预算来源：" + budget.source + " v" + budget.version + " · " + budget.coverage,
      "额度 " +
        budget.limit +
        " · 确认用量 " +
        budget.confirmedTokens +
        " · 未知占用 " +
        budget.unknownReserved,
      "历史未结占用 " +
        budget.historicalUnsettledReserved +
        " · 可用 " +
        budget.availableTokens +
        " · 入场关闭 " +
        budget.admissionClosed,
      budget.coverage === "legacy-unmeasured"
        ? "旧记录生效前用量未测量，历史并非总费用"
        : "预算从真实初始化事实起计",
    );
  lines.push("现场来源：" + page.live.source + " · 观察 " + page.live.observedAt);
  if (page.live.source === "cold-unknown") lines.push("冷查询无原 owner 观察，物理完成不可确认");
  else
    lines.push(
      "原 owner 持有：" +
        page.live.owned +
        " · 返回：" +
        (page.live.returned ?? "未知") +
        " · 中断信号（实时观察）：" +
        (page.live.cancelRequested === undefined
          ? "未知"
          : page.live.cancelRequested
            ? "已触发"
            : "未触发") +
        "；不能据此判断已停止",
    );
  if (page.live.activeBudget !== undefined) {
    const active = page.live.activeBudget;
    lines.push(
      "当前活动预算：确认 " +
        active.confirmedTokens +
        " · 活动占用 " +
        active.activeReserved +
        " · 未知占用 " +
        active.unknownReserved +
        " · 可用 " +
        active.availableTokens,
    );
  }
  if (state.scheduler !== undefined) {
    const scheduler = state.scheduler;
    lines.push(
      "原调度状态 · 观察 " +
        scheduler.observedAt +
        "：启用 " +
        scheduler.enabled +
        " · 并发 " +
        scheduler.maxParallelAnts +
        " · 子轮数 " +
        scheduler.maxTurnsPerSubtask +
        " · 停止 " +
        scheduler.stopped +
        " · 故障 " +
        scheduler.failed,
      "阈值：加载 " +
        scheduler.threshold.loaded +
        " · 来源 " +
        scheduler.threshold.source +
        " · 未保存 " +
        scheduler.threshold.unsaved +
        " · 保存失败 " +
        scheduler.threshold.saveFailed,
    );
    if (scheduler.threshold.circuit !== undefined)
      lines.push(
        "熔断父：" +
          scheduler.threshold.circuit.parentTaskId +
          " · 截止 " +
          scheduler.threshold.circuit.until +
          " · alarm " +
          scheduler.threshold.circuit.alarm,
      );
    if (scheduler.failure !== undefined) lines.push(scheduler.failure);
  }
  if (state.schedulerError !== undefined) lines.push("当前调度观察失败：" + state.schedulerError);
  lines.push("原最新决定（正文可继续；包括本次预算要求与来源）：");
  page.latestDecisions.forEach((decision, index) => {
    lines.push(
      index +
        1 +
        " · " +
        decision.category +
        "：" +
        (decision.state === "unknown"
          ? decision.reason
          : decision.source +
            " · seq " +
            decision.journalSeq +
            "/" +
            decision.factIndex +
            " · " +
            decision.ownerTaskId +
            "\n" +
            decision.preview),
    );
  });
  lines.push("逻辑子任务/各尝试（本页 " + page.children.length + "）：");
  for (const child of page.children)
    lines.push(
      child.id +
        " · " +
        child.status +
        " · 尝试 " +
        child.attempt +
        (child.effective ? " · 有效" : " · 原历史") +
        " · 逻辑 " +
        child.logicalTaskId +
        "\n" +
        child.titlePreview +
        (child.failurePreview === undefined ? "" : "\n原失败：" + child.failurePreview),
    );
  lines.push(
    page.childrenComplete ? "子任务已到末页" : "尚有子任务/尝试 · n 下一页",
    "1–4 完整决定 · e 原事实分页 · f 完整字段",
  );
  return lines;
}

export function taskQueryFooter(state: TaskBrowserState, ascii: boolean, width: number): string {
  if (state.mode === "plan")
    return ascii
      ? "Esc back · PgUp/PgDn · s summary · r reload · Up/Down · Home/End"
      : "Esc 返回 · PgUp/PgDn · s 概览 · r 重读 · ↑↓ 滚动 · Home/End";
  if (ascii && state.mode === "summary")
    return width < 80
      ? "Esc back · m collaboration · h history"
      : "Esc back · m collaboration · h history · l plan · w results · f details · e evidence · r refresh";
  if (state.mode === "collaboration") {
    if (!ascii && state.phase === "loading") return "Esc 返回 · 正在查询，请稍候";
    if (ascii) {
      if (state.phase === "loading") return "Esc back · Reading...";
      if (state.phase === "disconnected") return "Esc back · r refresh";
      return width < 80
        ? "Esc back · n/p pages · e evidence"
        : "Esc back · n/p pages · e evidence · s summary · Up/Down scroll · r refresh";
    }
  }
  return "Esc 返回 · m 通信 · n/p 页 · ↑↓ 滚动 · w 成果 · f 全文 · e 事实 · 1–4 决定 · r 概览";
}

/** Existing terminal sanitization and grapheme wrapping apply to every source fragment. */
export function taskOverlayLayout(
  state: TaskBrowserState,
  width: number,
  budget: number,
  ascii = false,
): {
  lines: string[];
  detailViewport: { start: number; maxStart: number; capacity: number; total: number };
} {
  const title =
    ascii && state.mode === "collaboration"
      ? "Task | Collaboration"
      : ascii && state.mode === "plan"
        ? "Task | Plan"
        : "任务 · " + state.mode;
  const rows = taskText(state, ascii).flatMap((line) => wrapText(line, width));
  const capacity = Math.max(0, budget - 1),
    maxStart = Math.max(0, rows.length - capacity);
  const start = Math.min(maxStart, Math.max(0, state.scroll));
  return {
    lines: [title, ...rows.slice(start, start + capacity)].slice(0, budget),
    detailViewport: { start, maxStart, capacity, total: rows.length },
  };
}
