import { randomUUID } from "node:crypto";
import type { ModelCapacityClient, ModelCapacityState } from "@codant/api/model-capacity-client";
import { asciiCapacityDetail, capacityStateText, capacityProbeText } from "./capacity-display.js";

export const CAPACITY_HELP = `capacity [refresh] [--json] — 查看同daemon全部容量组和请求
capacity probe <组ID> <模型别名> [--json] — 显式发送一次无工具短问答（最多16输出token），可能产生费用
capacity status <daemon实例ID> <操作UUID> [--json] — 查回原探测；未知时不得重发
CLI前缀：codant model；TUI：/capacity 或 /model capacity。带空格的模型别名使用双引号。需先运行codant serve。冷却到点不等于恢复。`;
const CAPACITY_HELP_ASCII = `capacity [refresh] [--json] - View shared capacity groups and requests
capacity probe <group-id> <model-alias> [--json] - Send one short tool-free probe, up to 16 output tokens. It may incur charges.
capacity status <daemon-id> <operation-uuid> [--json] - Check the original probe. If the result is unknown, do not resend.
TUI: /capacity or /model capacity. Quote model aliases containing spaces. Start codant serve first. The end of cooldown does not confirm recovery.`;

export function capacityHelp(ascii = false): string {
  return ascii ? CAPACITY_HELP_ASCII : CAPACITY_HELP;
}

export interface CapacityCommand {
  readonly action: "read" | "probe" | "status" | "help";
  readonly args: readonly string[];
  readonly json: boolean;
}
export function parseCapacityCommand(args: readonly string[], ascii = false): CapacityCommand {
  const rest = args.filter((arg) => arg !== "--json"),
    action = rest[0];
  if (args.length - rest.length > 1) throw new Error(capacityHelp(ascii));
  if (rest.length === 0 || (rest.length === 1 && action === "refresh"))
    return { action: "read", args: [], json: args.includes("--json") };
  if (rest.length === 1 && ["help", "--help", "-h"].includes(action ?? ""))
    return { action: "help", args: [], json: false };
  if (
    rest.length === 3 &&
    (action === "probe" || action === "status") &&
    rest
      .slice(1)
      .every((value) => value.length > 0 && value.length <= 512 && !value.startsWith("--"))
  )
    return { action, args: rest.slice(1), json: args.includes("--json") };
  throw new Error(capacityHelp(ascii));
}

export async function executeCapacityCommand(
  command: CapacityCommand,
  client: ModelCapacityClient,
  publish: (text: string, kind: "state" | "notice" | "result") => void,
  ascii = false,
): Promise<{ readonly code: number; readonly snapshot?: ModelCapacityState }> {
  if (command.action === "help") {
    publish(capacityHelp(ascii), "notice");
    return { code: 0 };
  }
  if (command.action === "status") {
    const result = await client.status({
      instanceId: command.args[0] ?? "",
      operationId: command.args[1] ?? "",
    });
    publish(
      command.json ? JSON.stringify(result, null, 2) : capacityProbeText(result, ascii),
      "result",
    );
    return { code: result.status === "recovered" || result.status === "pending" ? 0 : 1 };
  }
  const state = await client.read();
  if (command.action === "read") {
    publish(
      command.json ? JSON.stringify(state, null, 2) : capacityStateText(state, false, ascii),
      "state",
    );
    return { code: 0, snapshot: state };
  }
  const group = state.data.find((item) => item.kind === "group" && item.id === command.args[0]);
  if (group?.kind !== "group" || group.metadata !== "current" || group.blockRevision === null)
    throw new Error(
      ascii
        ? "The group is missing from the current configuration or has no hard block. Check shared capacity. No probe was sent."
        : "目标组不在当前配置或没有硬阻断；请先查看容量状态，未发送探测。",
    );
  const operationId = randomUUID();
  publish(
    ascii
      ? `Sending one recovery probe. It may incur charges. Operation ${operationId} | Daemon ${asciiCapacityDetail(state.instanceId)}. If the result is unknown, query this ID and do not resend.`
      : `将发送一次恢复探测（可能计费），操作 ${operationId}，daemon ${JSON.stringify(state.instanceId)}；未知时仅查回此ID。`,
    "notice",
  );
  const result = await client.probe({
    instanceId: state.instanceId,
    operationId,
    alias: command.args[1] ?? "",
    groupId: group.id,
    configRevision: state.configRevision,
    blockRevision: group.blockRevision,
  });
  publish(
    command.json ? JSON.stringify(result, null, 2) : capacityProbeText(result, ascii),
    "result",
  );
  return { code: result.status === "recovered" || result.status === "pending" ? 0 : 1 };
}
