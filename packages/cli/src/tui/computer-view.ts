import stringWidth from "string-width";
import type { ComputerState } from "./computer-controller.js";
import { computerVisible } from "../computer-command.js";
import { ellipsize, wrapText } from "./screen-text.js";

const stopCommand = "/computer stop";
const statusCommand = "/computer status";

function hostHeader(label: string, canStop: boolean, width: number, separator: string): string[] {
  const commands = canStop ? [stopCommand, statusCommand] : [statusCommand];
  const preferred = canStop ? [stopCommand, label, statusCommand] : [label, statusCommand];
  // A long status label must not push a usable command below the retained banner.
  const parts =
    stringWidth(preferred.slice(0, 2).join(separator)) <= width ? preferred : [...commands, label];
  const lines: string[] = [];
  for (const part of parts) {
    if ((part === stopCommand || part === statusCommand) && width < part.length) continue;
    const last = lines.length - 1;
    if (last >= 0 && stringWidth(lines[last] + separator + part) <= width) {
      lines[last] += separator + part;
    } else {
      lines.push(...wrapText(part, width));
    }
  }
  return lines;
}

/** Stays outside the busy/transcript area, including approval and other overlays. */
export function computerBanner(
  state: ComputerState | undefined,
  width: number,
  ascii = false,
): string[] {
  if (!state || state.phase === "idle") return [];
  const text = (chinese: string, english: string): string => (ascii ? english : chinese);
  const separator = text(" · ", " / ");
  const clip = (line: string): string => ellipsize(line, width, ascii ? "~" : "…");
  const active = state.snapshot?.accesses.filter((entry) => entry.grant.state !== "closed") ?? [];
  if (!active.length) {
    const canStop = state.phase === "unknown" || state.phase === "working";
    return hostHeader(
      state.phase === "unknown"
        ? text("宿主：未确认", "Host access: unconfirmed")
        : state.phase === "working"
          ? text("宿主：等待系统选择/确认", "Host access: awaiting system confirmation")
          : text("宿主：已撤权", "Host access: revoked"),
      canStop,
      width,
      text(" · ", canStop ? " | " : " "),
    );
  }
  const scope =
    state.phase === "unknown"
      ? text("关闭未知", "closure unconfirmed")
      : (state.scope ?? text("访问", "active"));
  const lines = hostHeader(text("宿主 ", "Host access: ") + scope, true, width, text(" · ", " | "));
  for (const entry of active.slice(0, 1)) {
    const grant = entry.grant;
    const expiry =
      grant.expiresAt === null
        ? text("未授权", "not granted")
        : Date.now() >= grant.expiresAt * 1000
          ? text("已到期/待关闭确认", "expired / closure pending")
          : text("到期 ", "expires ") +
            new Date(grant.expiresAt * 1000).toISOString().slice(11, 19) +
            "Z";
    const owner = entry.owned
      ? text("本连接", "This connection")
      : text("其它连接", "Other connection");
    lines.push(clip(owner + " " + grant.state + separator + expiry));
    for (const permission of grant.permissions) {
      const target = grant.targets.find((item) => item.id === permission.targetId);
      const name =
        permission.capability === "desktopInput"
          ? text("全桌面输入", "Desktop input")
          : permission.capability === "clipboardRead"
            ? text("全局剪贴板读", "Clipboard read")
            : permission.capability === "clipboardWrite"
              ? text("全局剪贴板写", "Clipboard write")
              : permission.capability === "windowAction"
                ? text("定向操作", "Window action")
                : text("观察", "View");
      lines.push(
        clip(
          name + ": " + computerVisible(target?.label ?? text("未知目标", "Unknown target"), ascii),
        ),
      );
    }
    if (grant.inFlight)
      lines.push(
        clip(
          text("在途动作", "Action in progress") +
            separator +
            (grant.inFlight.outcome ?? text("等待实际回执", "awaiting receipt")),
        ),
      );
  }
  if (active.length > 1)
    lines.push(
      clip(
        ascii
          ? "Other active access: " + (active.length - 1)
          : "另 " + (active.length - 1) + " 处访问",
      ),
    );
  return lines;
}
