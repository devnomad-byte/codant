import { randomUUID } from "node:crypto";
import type { CommandRuleClient } from "@codant/api/command-rule-client";
import {
  commandRuleListParamsSchema,
  commandRuleRevokeParamsSchema,
  type CommandRuleListParams,
} from "@codant/api/command-rule-protocol";

export const RULES_HELP = `rules list [--cursor <版本:位置>] [--limit 1..100] [--json]
rules revoke <规则UUID> [--operation <操作UUID>] [--json]
CLI: codant rules；TUI: /rules。list 返回完整规则正文与下一页游标；变更后需从首页重读。
仅原命令审批可创建规则；这里可查阅和撤销。精确命令/逻辑及物理工作区/执行目录共同匹配，跨会话有效。
撤销在下一次派发前生效，已开始命令仍通过任务中断停止；批准与撤销历史长期保留。`;

type RuleCommand =
  | { kind: "help" }
  | { kind: "list"; params: CommandRuleListParams; json: boolean }
  | { kind: "revoke"; ruleId: string; operationId: string; json: boolean };

export function parseRulesCommand(args: readonly string[]): RuleCommand {
  const kind = args[0] ?? "list";
  if (["help", "--help", "-h"].includes(kind) && args.length === 1) return { kind: "help" };
  if (kind !== "list" && kind !== "revoke") throw new Error(RULES_HELP);
  const values = new Map<string, string>();
  let json = false;
  for (let i = kind === "revoke" ? 2 : 1; i < args.length; i++) {
    const flag = args[i] ?? "";
    if (flag === "--json" && !json) {
      json = true;
      continue;
    }
    if (!["--cursor", "--limit", "--operation"].includes(flag) || values.has(flag))
      throw new Error(RULES_HELP);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(RULES_HELP);
    values.set(flag, value);
  }
  if (kind === "revoke") {
    if (values.has("--cursor") || values.has("--limit")) throw new Error(RULES_HELP);
    const input = commandRuleRevokeParamsSchema.parse({
      ruleId: args[1],
      operationId: values.get("--operation") ?? randomUUID(),
    });
    return { kind, ...input, json };
  }
  if (values.has("--operation")) throw new Error(RULES_HELP);
  const text = values.get("--cursor");
  if (text !== undefined && !/^\d+:\d+$/u.test(text)) throw new Error(RULES_HELP);
  const [revision, after] = text?.split(":").map(Number) ?? [];
  const limit = values.get("--limit");
  if (limit !== undefined && !/^\d+$/u.test(limit)) throw new Error(RULES_HELP);
  return {
    kind,
    json,
    params: commandRuleListParamsSchema.parse({
      ...(text === undefined ? {} : { cursor: { revision, after } }),
      ...(limit === undefined ? {} : { limit: Number(limit) }),
    }),
  };
}

/** Show exact strings as escaped JSON, including bidi/zero-width controls, without truncation. */
function visible(value: string | object): string {
  return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}

export async function executeRulesCommand(
  command: RuleCommand,
  client: Pick<CommandRuleClient, "list" | "revoke">,
  publish: (text: string) => void,
): Promise<void> {
  if (command.kind === "help") {
    publish(RULES_HELP);
    return;
  }
  if (command.kind === "revoke") {
    if (!command.json)
      publish(
        `撤销操作 ${command.operationId}；若回执丢失，可携同一 --operation 再次请求，已有操作不会重复追加。`,
      );
    const result = await client
      .revoke({
        ruleId: command.ruleId,
        operationId: command.operationId,
      })
      .catch((cause: unknown) => {
        throw new Error(
          `撤销操作 ${command.operationId} 未确认；可携同一 --operation 再次请求。${cause instanceof Error ? cause.message : "连接失败"}`,
          { cause },
        );
      });
    publish(
      command.json
        ? visible(result)
        : `已撤销规则 ${result.ruleId} · 版本 ${result.revision} · 操作 ${result.operationId}\n原历史保留；此回执不代表已开始命令已停止。`,
    );
    return;
  }
  const result = await client.list(command.params);
  if (command.json) {
    publish(visible(result));
    return;
  }
  const lines = [`持久命令规则 · 版本 ${result.revision} · 本页 ${result.data.length} 条`];
  for (const rule of result.data) {
    lines.push(
      `\n${rule.ruleId} · 规则版本 ${rule.revision} · ${new Date(rule.createdAt * 1000).toISOString()}`,
      `命令 ${visible(rule.scope.command)}`,
      `工作区 ${visible(rule.scope.workspaceRoot)}`,
      `物理工作区 ${visible(rule.scope.physicalWorkspaceRoot)}`,
      `执行目录 ${visible(rule.scope.cwd)}`,
      `原审批 ${visible(rule.source.approvalId)} · 任务 ${visible(rule.source.taskId)} · 动作 ${visible(rule.source.actionId)}`,
    );
  }
  lines.push(
    result.nextCursor === null
      ? "\n已到末页。"
      : `\n下一页：rules list --cursor ${result.nextCursor.revision}:${result.nextCursor.after}`,
  );
  lines.push("撤销：rules revoke <规则UUID>。精确范围跨会话有效，其他安全限制仍生效。");
  publish(lines.join("\n"));
}

/** Local TUI command: it never submits a prompt or consumes image/file attachments. */
export function runRulesSlash(options: {
  text: string;
  client: Pick<CommandRuleClient, "list" | "revoke">;
  clear(): void;
  publish(text: string): void;
}): boolean {
  if (!/^\s*\/rules(?:\s|$)/u.test(options.text)) return false;
  try {
    if (/[\r\n]/u.test(options.text)) throw new Error(RULES_HELP);
    const command = parseRulesCommand(options.text.trim().split(/\s+/u).slice(1));
    options.clear();
    void executeRulesCommand(command, options.client, options.publish).catch((error: unknown) => {
      options.publish(
        "规则操作未确认：" + (error instanceof Error ? error.message : "请重新连接后查阅规则。"),
      );
    });
  } catch (error) {
    options.publish(error instanceof Error ? error.message : RULES_HELP);
  }
  return true;
}
