import stringWidth from "string-width";

import {
  approvalChoices,
  ASCII_APPROVAL_LABELS,
  DEFAULT_APPROVAL_SELECTION,
  STALE_APPROVAL_WARNING,
} from "./approval.js";
import { antColony, wordmark } from "./brand.js";
import { ellipsize, sanitize, shortenPath, wrapText } from "./screen-text.js";
import { anchorIndex } from "./transcript.js";
import {
  activePermissionText,
  asciiBusyPhase,
  daemonStatusText,
  probeLine,
} from "./status-view.js";
import type { TranscriptRow, TranscriptViewport } from "./transcript.js";
import type { ScreenModel, ScreenProps, Seg } from "./view.js";

function introRows(props: ScreenProps): Seg[][] {
  const { layout } = props;
  const width = layout.usableColumns;
  const rows: Seg[][] = [];
  const art = (canvas: readonly string[]): void => {
    const columns = Math.max(0, ...canvas.map((row) => stringWidth(row)));
    const pad = " ".repeat(Math.max(0, Math.floor((width - columns) / 2)));
    for (const text of canvas)
      rows.push([{ text: pad + text, accent: props.accent !== undefined }]);
  };
  if (props.screenReader || layout.wordmark === "inline") {
    rows.push([{ text: "codant", tone: "brand" }]);
  } else if (layout.wordmark !== "none") {
    if (layout.showAnts)
      art(
        antColony(props.brandFrame, width, props.ascii, { smallLeader: layout.smallLeader }).rows,
      );
    art(wordmark(layout.wordmark === "wide", props.ascii));
  }
  if (rows.length > 0) rows.push([{ text: " " }]);
  return rows;
}

function transcriptRows(props: ScreenProps): TranscriptRow[] {
  const width = Math.max(1, props.layout.usableColumns - 2);
  const all = introRows(props).map((segments, offset) => ({
    anchor: { messageId: "intro" as const, offset },
    segments,
  }));
  const messages: TranscriptRow[] = [];
  for (const message of props.messages) {
    const suffix =
      message.streaming && !message.searchSealed
        ? props.ascii
          ? "|"
          : "▌"
        : message.toolState === "running"
          ? props.ascii
            ? "..."
            : "…"
          : "";
    const source = sanitize(message.text + suffix);
    const wrapped = wrapText(source, width);
    let offset = 0;
    const tone: Seg["tone"] =
      message.kind === "user"
        ? "user"
        : message.kind === "tool"
          ? message.toolState === "error"
            ? "toolError"
            : message.toolState === "running"
              ? "toolRun"
              : message.toolState === "done"
                ? "toolDone"
                : undefined
          : undefined;
    for (const [row, body] of wrapped.entries()) {
      const prefix =
        row > 0
          ? "  "
          : message.kind === "user"
            ? "> "
            : message.kind === "tool"
              ? message.toolState === "error"
                ? "! "
                : message.toolState === "done"
                  ? props.ascii
                    ? "+ "
                    : "✓ "
                  : props.ascii
                    ? "- "
                    : "· "
              : message.kind === undefined
                ? props.ascii
                  ? "- "
                  : "· "
                : "  ";
      messages.push({
        anchor: { messageId: message.id, offset },
        segments: [{ text: prefix, ...(tone && row === 0 ? { tone } : {}) }, { text: body }],
      });
      offset += body.length;
      if (source[offset] === "\n") offset += 1;
    }
  }
  return [...all, ...messages];
}

function connectionLine(props: ScreenProps): string {
  const daemon = props.daemon;
  if (props.ascii) return daemonStatusText(daemon, true);
  if (daemon === undefined) return "模型接入尚未开放";
  if (daemon.status === "connected") {
    return `${daemon.model ?? "模型未配置"}${daemon.sessionId ? ` · ${daemon.sessionId}` : ""}${(daemon.contextRatio ?? 0) >= 0.7 ? ` · 上下文 ${Math.round((daemon.contextRatio ?? 0) * 100)}%` : ""}`;
  }
  if (daemon.status === "reconnecting")
    return `daemon 重连中…（第 ${daemon.reconnectAttempt}/5 次）`;
  return daemon.status === "disconnected" ? "daemon 已断开 · /status" : "正在连接 daemon…";
}

export function exitWarningText(props: ScreenProps): string {
  return (
    props.exitWarning ??
    (props.ascii
      ? "Ctrl+C or Y to quit and discard the draft | Esc to cancel"
      : "Ctrl+C 或 Y 退出并丢弃草稿 · Esc 取消")
  );
}

export function exitBannerLines(props: ScreenProps): string[] {
  return props.exitConfirm ? wrapText(exitWarningText(props), props.layout.usableColumns) : [];
}

export function buildConversation(props: ScreenProps): {
  lines: Seg[][];
  inputRows: number;
  transcript: TranscriptViewport;
} {
  const width = props.layout.usableColumns;
  const budget = props.layout.maxFrameRows;
  const marker = props.ascii ? "~" : "…";
  const brand = props.ascii ? "codant" : "码蚁 / codant";
  const banner = exitBannerLines(props).length;
  const inputRows = Math.max(
    1,
    Math.min(6, Math.max(1, props.draftLines.length), budget - 6 - banner),
  );
  const header: Seg[][] = [
    [
      { text: brand, tone: "brand" },
      {
        text: ellipsize(
          `${props.ascii ? " | Workspace " : " · 工作区 "}${shortenPath(props.cwd, Math.max(1, width - 23), marker)}`,
          Math.max(0, width - stringWidth(brand)),
          marker,
        ),
      },
    ],
    [{ text: ellipsize(connectionLine(props), width, marker) }],
  ];
  if (props.daemon?.status === "connected" && props.daemon.sessionId !== undefined) {
    const mode = props.daemon.permissions?.sessionMode ?? props.daemon.permissionMode;
    const confidence =
      props.daemon.permissions === undefined
        ? props.ascii
          ? " (unconfirmed)"
          : "（未实时确认）"
        : "";
    const label = props.ascii ? "Session mode" : "会话模式";
    for (const line of wrapText(`${label} ${mode}${confidence}`, width))
      header.push([{ text: line }]);
    for (const line of wrapText(activePermissionText(props.daemon, props.ascii), width))
      header.push([{ text: line }]);
  }
  if (props.daemon?.busy) {
    const seconds = Math.floor(props.daemon.elapsedMs / 1000);
    const tail = props.ascii
      ? width < 60
        ? " | Ctrl+C exit"
        : ` | ${seconds}s | Ctrl+C exit`
      : width < 60
        ? " · Ctrl+C 关闭客户端"
        : ` · ${seconds}s · Ctrl+C 退出客户端`;
    // DDD17 §6.2：压缩暂停态用 ▶▶ 区分（其余忙碌保持 ◐）
    const compacting = (props.daemon.phase ?? "").startsWith("正在压缩");
    const icon = props.ascii ? "*" : compacting ? "▶▶" : "◐";
    const phase = props.ascii
      ? asciiBusyPhase(props.daemon.phase)
      : (props.daemon.phase ?? "蚁群工作中");
    const visiblePhase = ellipsize(phase, Math.max(1, width - stringWidth(tail) - 3), marker);
    header.push([
      {
        text: ellipsize(`${icon} ${visiblePhase}${tail}`, width, marker),
        tone: "toolRun",
      },
    ]);
    const until = props.daemon.capacityWaitUntil;
    if (until !== undefined && !visiblePhase.includes(until)) {
      const detail = `${props.ascii ? "Earliest" : "最早"} ${until}`;
      if (stringWidth(detail) <= width && budget - header.length - inputRows - 2 - banner > 1)
        header.push([{ text: detail, tone: "toolRun" }]);
    }
  } else if (props.ascii) {
    header.push([{ text: ellipsize(probeLine(props.probe, true), width, marker) }]);
  } else if (props.probe.status === "probing") header.push([{ text: "正在检查本地服务…" }]);
  else
    header.push([
      ...(props.probe.status === "fail" ? [{ text: "! ", tone: "error" as const }] : []),
      {
        text: ellipsize(
          props.probe.status === "ok"
            ? "最近探测成功 · /status"
            : props.probe.versionMismatch
              ? "协议版本不一致 · /status"
              : "无法确认服务状态 · /status",
          Math.max(0, width - (props.probe.status === "fail" ? 2 : 0)),
        ),
      },
    ]);
  const capacity = Math.max(1, budget - header.length - inputRows - 2 - banner);
  const rows = transcriptRows(props);
  const bottom = Math.max(0, rows.length - capacity);
  const anchored = anchorIndex(rows, props.messageAnchor);
  const start = Math.max(0, Math.min(bottom, anchored ?? bottom - props.messageScroll));
  const lines = [...header, ...rows.slice(start, start + capacity).map((row) => row.segments)];
  while (lines.length < header.length + capacity) lines.push([{ text: " " }]);
  lines.push([{ text: (props.ascii ? "-" : "─").repeat(width) }]);
  return { lines, inputRows, transcript: { rows, capacity, start } };
}

function approvalText(text: string, ascii: boolean, multiline = false): string {
  if (ascii) {
    return text.replace(/\\|[^\x20-\x7e]/gu, (character) => {
      if (character === "\n" && multiline) return character;
      if (character === "\\") return "\\\\";
      return `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`;
    });
  }
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === "\n" ? char : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

/** Approval owns its frame; long request text never displaces visible actions. */
export function buildApprovalScreen(props: ScreenProps): ScreenModel {
  const width = props.layout.usableColumns;
  const budget = props.layout.maxFrameRows;
  const { ascii } = props;
  const field = (value: string): string => approvalText(value, ascii);
  const choices = approvalChoices(props.approval);
  const selection = props.approvalSelection ?? DEFAULT_APPROVAL_SELECTION;
  const hints = wrapText(
    props.exitConfirm
      ? ascii
        ? "Ctrl+C or Y confirms exit | Esc cancels"
        : "Ctrl+C / Y 确认退出 · Esc 取消退出"
      : ascii
        ? "Up/Down select | Enter confirm | Esc deny | Ctrl+E draft"
        : "↑↓ 选择 · Enter 确认 · Esc 拒绝 · Ctrl+E 输入",
    width,
  );
  const banner = props.exitConfirm
    ? wrapText(
        ascii ? exitWarningText(props) : (props.exitWarning ?? "再次 Ctrl+C 退出 · Esc 取消退出"),
        width,
      )
    : [];
  const identity = props.approval?.executionIdentity;
  const rule = props.approval?.commandRule;
  const approvalId = props.approval?.approvalId;
  const warning = props.approval?.localWarning;
  const identityLines = [
    ...wrapText(
      ascii ? `Approval ${field(approvalId ?? "unknown")}` : `审批 ${field(approvalId ?? "未知")}`,
      width,
    ),
    ...(warning === undefined
      ? []
      : wrapText(
          ascii && warning === STALE_APPROVAL_WARNING.unicode
            ? STALE_APPROVAL_WARNING.ascii
            : field(warning),
          width,
        )),
  ];
  const details = [
    ...(rule?.available === true
      ? (ascii
          ? [
              "Remember only this exact command, workspace and directory across sessions. Revoke with /rules.",
              `Command ${field(rule.scope.command)}`,
              `Workspace ${field(rule.scope.workspaceRoot)}`,
              `Physical workspace ${field(rule.scope.physicalWorkspaceRoot)}`,
              `Working directory ${field(rule.scope.cwd)}`,
            ]
          : [
              "持久范围：仅此完整命令与本工作区、实际目录；跨会话有效，可用 /rules 撤销。",
              `完整命令 ${rule.scope.command}`,
              `工作区 ${rule.scope.workspaceRoot}`,
              `实际工作区 ${rule.scope.physicalWorkspaceRoot}`,
              `执行目录 ${rule.scope.cwd}`,
            ].map(field)
        ).flatMap((text) => wrapText(text, width))
      : rule?.available === false
        ? wrapText(`${ascii ? "Cannot remember: " : "不能记住："}${field(rule.reason)}`, width)
        : []),
    ...wrapText(
      `${field(props.approval?.tool ?? "")}${ascii ? " -> " : " → "}${field(props.approval?.path ?? "")}`,
      width,
    ),
    ...(identity === undefined
      ? wrapText(ascii ? "Execution identity unavailable" : "执行身份未提供（未知）", width)
      : (ascii
          ? [
              `Task ${field(identity.taskId)}`,
              `Action ${field(identity.actionId)}`,
              `Agent ${field(identity.agentId)}`,
              `Generation ${identity.generation}`,
            ]
          : [
              `任务 ${identity.taskId}`,
              `动作 ${identity.actionId}`,
              `蚁 ${identity.agentId}`,
              `世代 ${identity.generation}`,
            ].map(field)
        ).flatMap((text) => wrapText(text, width))),
    ...(props.approval?.preview === undefined
      ? []
      : wrapText(approvalText(props.approval.preview, ascii, true), width)),
  ];
  const actions = choices.flatMap((choice, index) =>
    wrapText(
      `${index === selection ? (ascii ? "> " : "▶ ") : "  "}${ascii ? ASCII_APPROVAL_LABELS[choice.decision] : choice.label}`,
      width,
    ).map((text) => [{ text, ...(index === selection ? { inverse: true } : {}) }]),
  );
  const identityCapacity = Math.max(0, budget - 2 - actions.length - hints.length - banner.length);
  const identityVisible = approvalId !== undefined && identityLines.length <= identityCapacity;
  const visibleIdentity = identityLines.slice(0, identityCapacity);
  const capacity = Math.max(
    0,
    budget - 1 - visibleIdentity.length - actions.length - hints.length - banner.length,
  );
  const start = Math.min(
    Math.max(0, details.length - capacity),
    Math.max(0, props.approvalScroll ?? 0),
  );
  const heading = ascii
    ? identityVisible
      ? "Approval required"
      : "Approval identity hidden"
    : identityVisible
      ? "待审批"
      : "审批标识未完整显示";
  const paged = details.length > capacity;
  const title = !paged
    ? heading
    : ascii
      ? `PgUp/PgDn ${start + 1}/${details.length} | ${heading}`
      : `${heading} · ${start + 1}/${details.length} PgUp/PgDn`;
  const lines: Seg[][] = [
    [
      {
        text: ellipsize(title, width, ascii ? "~" : "…"),
        tone: "warn",
      },
    ],
  ];
  for (const line of visibleIdentity) lines.push([{ text: line }]);
  for (const line of details.slice(start, start + capacity)) lines.push([{ text: line }]);
  while (lines.length < capacity + visibleIdentity.length + 1) lines.push([{ text: " " }]);
  lines.push(...actions);
  for (const line of banner) lines.push([{ text: line, inverse: true }]);
  const actionHints =
    ascii && !props.exitConfirm && (!identityVisible || capacity < 1)
      ? wrapText("Widen for approval | Esc deny", width)
      : hints;
  for (const line of actionHints) lines.push([{ text: line }]);
  return {
    lines,
    cursor: undefined,
    approvalActionVisible: identityVisible && capacity >= 1 && lines.length <= budget,
    ...(identityVisible ? { approvalOwner: { id: approvalId, selection } } : {}),
    approvalViewport: { start, maxStart: Math.max(0, details.length - capacity), capacity },
  };
}
