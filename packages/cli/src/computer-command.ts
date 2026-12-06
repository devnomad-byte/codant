import type { DesktopClient } from "@codant/api/desktop-client";
import type { DesktopStatusResponse } from "@codant/api/desktop-protocol";

export type ComputerGrant = Parameters<DesktopClient["grant"]>[0]["request"];
export type ComputerTargetKind = Parameters<DesktopClient["targets"]>[0]["targetKind"];
export type ComputerCapability = ComputerGrant["permissions"][number]["capability"];
export type ComputerCommand =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "revoke" }
  | { kind: "stop" }
  | {
      kind: "allow";
      scope: "turn" | "session";
      seconds: number;
      choices: readonly { capability: ComputerCapability; targetKind: ComputerTargetKind }[];
    };

export const COMPUTER_HELP = `宿主访问（执行主机上的应用/桌面，非普通沙箱权限）
/computer allow observe=window windowAction=application [--scope turn|session] [--minutes 1..60]
观察目标：observe=window|application|region|display
定向操作：windowAction=window|application（与观察目标分别选择）
完整桌面输入：desktopInput=desktop（全桌面，不能当作窗口隔离）
全局剪贴板：clipboardRead=clipboard clipboardWrite=clipboard（分别授权）
可组合以上分项；实际系统选择与宿主确认完成才授权；默认 turn / 15 分钟。
turn 仅绑定当前普通任务草稿，编辑正文可继续；不用于 /task 并行或 /init；原任务结束撤销，不继承子任务。
session 仅本连接/会话及明确期限；断线、换会话、退出撤销，续期须重新确认。
/computer status 查看完整目标、期限与实际回执；revoke 立即撤权；stop 撤权并等待原资源关闭。
授权后仍需在本交互会话提交任务；取消/失败不会自动发送或改用普通权限。`;

export const COMPUTER_HELP_ASCII = `Host access on the machine running Codant requires separate approval in every sandbox mode.
/computer allow observe=window windowAction=application [--scope turn|session] [--minutes 1..60]
Observe: observe=window|application|region|display
Targeted actions: windowAction=window|application (choose the target separately from observation)
Desktop input: desktopInput=desktop (covers the whole desktop)
Clipboard: clipboardRead=clipboard clipboardWrite=clipboard (approved separately)
Combine capabilities as needed. Choose targets and confirm in the host dialog. Default: turn, 15 minutes.
Turn scope covers the current ordinary task draft, including edits. /task and /init are excluded.
The grant ends with the original turn. Child tasks run without this grant.
Session scope lasts for this connection and session until expiry, disconnect, switch, or exit.
Renewal requires a new confirmation. After approval, submit a task from this interactive session.
/computer status shows targets and expiry. /computer revoke revokes access immediately.
/computer stop revokes access and waits for the original resources to close.
A cancelled or failed request leaves the draft unsent and grants no host access.`;

const targets: Record<ComputerCapability, readonly ComputerTargetKind[]> = {
  observe: ["window", "application", "region", "display"],
  windowAction: ["window", "application"],
  desktopInput: ["desktop"],
  clipboardRead: ["clipboard"],
  clipboardWrite: ["clipboard"],
};
export function parseComputerCommand(args: readonly string[]): ComputerCommand {
  const kind = args[0] ?? "help";
  if (["help", "status", "revoke", "stop"].includes(kind) && args.length <= 1)
    return { kind: kind as "help" | "status" | "revoke" | "stop" };
  if (kind !== "allow") throw new Error(COMPUTER_HELP);
  let scope: "turn" | "session" = "turn",
    seconds = 900;
  const flags = new Set<string>(),
    choices: Extract<ComputerCommand, { kind: "allow" }>["choices"][number][] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--scope" || arg === "--minutes") {
      if (flags.has(arg)) throw new Error("重复选项：" + arg);
      flags.add(arg);
      const value = args[++i];
      if (arg === "--scope") {
        if (value !== "turn" && value !== "session")
          throw new Error("--scope 仅接受 turn 或 session。");
        scope = value;
      } else {
        if (value === undefined || !/^(?:[1-9]|[1-5][0-9]|60)$/u.test(value))
          throw new Error("--minutes 仅接受 1..60。");
        seconds = Number(value) * 60;
      }
      continue;
    }
    const [name, target, extra] = arg.split("=");
    if (name === undefined || !Object.hasOwn(targets, name) || extra !== undefined)
      throw new Error("需要明确 capability=targetKind；输入 /computer help 查看分项。");
    const capability = name as ComputerCapability;
    if (!targets[capability].includes(target as ComputerTargetKind))
      throw new Error("该能力的目标类型不符：" + arg);
    if (choices.some((choice) => choice.capability === capability))
      throw new Error("能力不能重复：" + capability);
    choices.push({ capability, targetKind: target as ComputerTargetKind });
  }
  if (!choices.length) throw new Error("未选择任何能力。\n" + COMPUTER_HELP);
  return { kind, scope, seconds, choices };
}

export function computerVisible(value: string, ascii = false): string {
  return value.replace(
    ascii ? /[^\x20-\x7e]/gu : /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
}
export function computerStatusText(value: DesktopStatusResponse, ascii = false): string {
  const text = (chinese: string, english: string): string => (ascii ? english : chinese);
  const separator = text(" · ", " | ");
  const lines = [
    text("宿主访问 · 会话 ", "Host access | Session ") + computerVisible(value.sessionId, ascii),
  ];
  if (!value.accesses.length)
    lines.push(
      text(
        "无宿主访问授权；普通 auto/full 不授予屏幕、输入或剪贴板权限。",
        "No host access granted. Ordinary auto/full modes do not grant screen, input, or clipboard access.",
      ),
    );
  for (const access of value.accesses) {
    const grant = access.grant;
    const owner = access.owned
      ? text("本连接", "This connection")
      : text("其它连接，仅可停止", "Other connection (stop only)");
    const state = grant.state + (grant.reason ? " / " + grant.reason : "");
    lines.push([access.accessId, owner, state].join(separator));
    if (grant.expiresAt !== null)
      lines.push(text("到期 ", "Expires ") + new Date(grant.expiresAt * 1000).toISOString());
    for (const permission of grant.permissions) {
      const target = grant.targets.find((item) => item.id === permission.targetId);
      const kind = target?.kind ?? text("未知目标", "Unknown target");
      lines.push(
        permission.capability +
          text(" → ", " -> ") +
          kind +
          " " +
          computerVisible(target?.label ?? permission.targetId, ascii),
      );
    }
    if (grant.inFlight) {
      const { actionId, dispatched, outcome } = grant.inFlight;
      lines.push(
        [
          text("动作 ", "Action ") + actionId,
          dispatched ? text("已派发", "dispatched") : text("未派发", "not dispatched"),
          outcome ?? text("等待实际回执", "awaiting receipt"),
        ].join(separator),
      );
    }
    if (grant.state === "closing")
      lines.push(
        text(
          "原资源关闭未确认；授权已撤销，不重新授予或重放动作。",
          "Resource closure is unconfirmed. Access was revoked. No grant or action was repeated.",
        ),
      );
  }
  return lines.join("\n");
}
