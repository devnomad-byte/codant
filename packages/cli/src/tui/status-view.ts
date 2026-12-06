import type { DaemonStatus, ProbeState, ScreenProps } from "./view.js";
import { sanitize, wrapText } from "./screen-text.js";

export function asciiBusyPhase(phase: string | undefined): string {
  if (phase !== undefined && /^[\x20-\x7e]+$/u.test(phase)) return phase;
  return phase?.startsWith("正在压缩") ? "Compacting" : "Working";
}
export function daemonStatusText(daemon: DaemonStatus | undefined, ascii = false): string {
  if (ascii) {
    if (daemon === undefined) return "Model connection unavailable";
    if (daemon.status === "connected") {
      const session = daemon.sessionId === undefined ? "" : ` | ${daemon.sessionId}`;
      const ratio = daemon.contextRatio ?? 0;
      const context = ratio < 0.7 ? "" : ` | Context ${Math.round(ratio * 100)}%`;
      const model = daemon.model === "未配置" ? undefined : daemon.model;
      return `${model ?? "Model not configured"}${session}${context}`;
    }
    if (daemon.status === "reconnecting") return `Reconnecting (${daemon.reconnectAttempt}/5)`;
    return daemon.status === "disconnected" ? "Daemon disconnected" : "Connecting to daemon...";
  }
  if (daemon === undefined) return "模型接入尚未开放";
  if (daemon.status === "connected") {
    const session = daemon.sessionId !== undefined ? ` · ${daemon.sessionId}` : "";
    const ctx =
      daemon.contextRatio !== undefined && daemon.contextRatio >= 0.7
        ? ` · 上下文 ${Math.round(daemon.contextRatio * 100)}%`
        : "";
    return `${daemon.model ?? "模型未配置"}${session}${ctx}`;
  }
  if (daemon.status === "reconnecting") {
    return `daemon 重连中…（第 ${daemon.reconnectAttempt}/5 次）`;
  }
  if (daemon.status === "disconnected") return "与 daemon 的连接已断开";
  return "正在连接 daemon…";
}

export function activePermissionText(daemon: DaemonStatus, ascii = false): string {
  const value = daemon.permissions;
  if (ascii) {
    if (value === undefined || value.state === "unconfirmed") return "Turn permissions unconfirmed";
    if (value.state === "idle") return "No active turn";
    return `Turn limit ${value.ceiling ?? "unset"} | Confirmed effective mode ${value.effective}`;
  }
  if (value === undefined || value.state === "unconfirmed") return "当前轮次权限：未确认";
  if (value.state === "idle") return "当前无活动轮次";
  return `轮次上限 ${value.ceiling ?? "未单独设置"} · 最近确认有效 ${value.effective}`;
}

function formatTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function probeLine(probe: ProbeState, ascii = false): string {
  if (ascii) {
    if (probe.status === "probing") return "Checking local daemon...";
    if (probe.status === "ok") return "Last check succeeded | /status";
    return probe.versionMismatch ? "Protocol mismatch | /status" : "Daemon state unknown | /status";
  }
  if (probe.status === "probing") return "正在检查本地服务…";
  if (probe.status === "ok") {
    const at = probe.at ? formatTime(probe.at) : "--:--:--";
    return `最近探测成功 ${at} · 实例 ${sanitize(probe.instanceId ?? "").slice(0, 8)}`;
  }
  if (probe.versionMismatch) {
    return "无法确认服务状态：协议版本不一致，请核对 CLI 与 daemon 版本";
  }
  return "无法确认服务状态 · Ctrl+R 重新探测";
}

function probeDetailLines(probe: ProbeState): string[] {
  const detail: string[] = [
    `探测：${probe.status === "probing" ? "正在检查本地服务…" : probe.status === "ok" ? "最近探测成功" : "无法确认服务状态"}`,
  ];
  if (probe.at) detail.push(`最近成功时间：${formatTime(probe.at)}`);
  if (probe.instanceId) detail.push(`实例：${sanitize(probe.instanceId)}`);
  if (probe.status === "fail" && probe.versionMismatch) {
    detail.push("协议版本不一致，请核对 CLI 与 daemon 版本");
  }
  if (probe.status === "fail" && !probe.versionMismatch) {
    detail.push("Ctrl+R 重新探测；另一终端查看日志列表：", "codant logs list --offline");
  }
  return detail;
}

export function statusOverlayLines(props: ScreenProps, width: number, budget: number): string[] {
  const daemon = props.daemon;
  if (props.ascii) {
    const mode = daemon?.permissions?.sessionMode ?? daemon?.permissionMode;
    const essential = [
      "codant status",
      probeLine(props.probe, true),
      ...(props.probe.at ? [`Last successful check: ${formatTime(props.probe.at)}`] : []),
      ...(props.probe.instanceId ? [`Instance: ${sanitize(props.probe.instanceId)}`] : []),
      ...(props.probe.status === "fail"
        ? props.probe.versionMismatch
          ? ["Check the CLI and daemon versions."]
          : ["Ctrl+R to recheck. In another terminal:", "codant logs list --offline"]
        : []),
      `Version ${sanitize(props.version)}`,
      daemonStatusText(daemon, true),
      ...(daemon?.busy ? [asciiBusyPhase(daemon.phase)] : []),
      ...(daemon?.status === "connected" && daemon.sessionId !== undefined
        ? [
            `Session mode ${mode}${daemon.permissions === undefined ? " (unconfirmed)" : ""}`,
            activePermissionText(daemon, true),
          ]
        : []),
      "Turn limits do not grant approval. Tool approvals and sandbox rules still apply.",
    ].flatMap((line) => wrapText(line, width));
    const workspace = wrapText(`Workspace ${sanitize(props.cwd)}`, width);
    return [...essential, ...workspace.slice(0, Math.max(0, budget - essential.length))];
  }
  const permissionLines =
    daemon?.status === "connected" && daemon.sessionId !== undefined
      ? [
          `会话模式 ${daemon.permissions?.sessionMode ?? daemon.permissionMode}${daemon.permissions === undefined ? "（未实时确认）" : ""}`,
          activePermissionText(daemon),
        ]
      : [];
  const essential = [
    "codant 状态",
    ...permissionLines,
    ...probeDetailLines(props.probe),
    `版本 ${sanitize(props.version)}`,
    daemonStatusText(props.daemon),
    ...(props.daemon?.phase ? [props.daemon.phase] : []),
    "轮次上限不代表工具已获批准；工具审批与沙箱仍独立生效。",
  ].flatMap((line) => wrapText(line, width));
  const cwdLines = wrapText(`工作目录 ${sanitize(props.cwd)}`, width);
  const remaining = Math.max(0, budget - essential.length);
  const visibleCwd =
    cwdLines.length <= remaining
      ? cwdLines
      : [
          ...cwdLines.slice(0, Math.max(0, remaining - 1)),
          `…（共 ${cwdLines.length} 行，扩大窗口或 /status 复查）`,
        ];
  return [...essential, ...visibleCwd];
}
