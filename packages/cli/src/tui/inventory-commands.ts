import type { DaemonHook } from "./daemon-types.js";
import { sanitize } from "./screen-text.js";

export async function rememberMemory(
  input: string,
  save: DaemonHook["memorySave"],
  addMessage: (text: string) => void,
  ascii = false,
): Promise<void> {
  let text = input.trim();
  let scope: "project" | "user" = "project";
  const option = /^--scope(?:\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(text);
  if (option?.[1] === "project" || option?.[1] === "user") {
    scope = option[1];
    text = option[2]?.trim() ?? "";
  }
  if (/^--(?:\s|$)/.test(text)) text = text.slice(2).trim();
  else if (text.startsWith("--")) text = "";
  if (!text) {
    addMessage(
      ascii
        ? "Usage: /remember [--scope project|user] [--] <text to remember>"
        : "用法：/remember [--scope project|user] [--] <要记住的内容>",
    );
    return;
  }
  await save(text, scope);
}

export async function showMcpStatus(
  load: DaemonHook["mcpStatus"],
  addMessage: (text: string) => void,
): Promise<void> {
  addMessage("MCP 服务器状态：");
  const servers = await load();
  if (servers === undefined) return;
  if (servers.length === 0) {
    addMessage(
      "未配置 MCP 服务器（config.toml [mcp_servers.<名>] 配置 command 或 url；重启 daemon 生效）",
    );
    return;
  }
  for (const server of servers)
    addMessage(
      server.status === "connected"
        ? `● ${server.name}（${server.transport}）——${server.toolCount} 个工具`
        : `○ ${server.name}（${server.transport}）——连接失败：${server.error ?? "未知"}`,
    );
}

export async function showSkills(
  load: DaemonHook["skillsList"],
  workspaceRoot: string,
  addMessage: (text: string) => void,
): Promise<void> {
  addMessage("技能列表：");
  const skills = await load(workspaceRoot);
  if (skills === undefined) return;
  if (skills.length === 0) {
    addMessage(
      "未发现技能（[skills] enabled=true 且目录 ~/.codant/skills 或 <项目>/.codant/skills）",
    );
    return;
  }
  for (const skill of skills)
    addMessage(
      `${skill.enabled ? "●" : "○"} ${skill.name}（${skill.scope}）——${skill.description}`,
    );
}

/** Resolve the human's explicit target before submitting the existing ID operation. */
export async function forgetMemory(
  input: string,
  daemon: Pick<DaemonHook, "memory" | "memoryForget">,
  addMessage: (text: string) => void,
): Promise<void> {
  const raw = input.trim();
  const titleMatch = /^(?:--scope\s+(project|user|all)\s+)?--title(?:\s+([\s\S]*))?$/.exec(raw);
  const scope = titleMatch?.[1] === "user" || titleMatch?.[1] === "all" ? titleMatch[1] : "project";
  const literal = /^--\s+/.test(raw);
  const query = titleMatch
    ? (titleMatch[2]?.trim() ?? "")
    : literal
      ? raw.replace(/^--\s+/, "").trim()
      : raw;
  if (!query || (!titleMatch && !literal && raw.startsWith("--"))) {
    addMessage(
      "用法：/forget [--] <完整ID> 或 /forget [--scope project|user|all] --title <关键词>",
    );
    return;
  }
  let target: NonNullable<Awaited<ReturnType<DaemonHook["memory"]["read"]>>>["metadata"];
  try {
    if (titleMatch) {
      const result = await daemon.memory.catalog({ scope, titleQuery: query, limit: 5 });
      if (result.data.length === 0 && result.nextCursor === undefined) {
        addMessage("所选范围未找到匹配标题，未提交删除");
        return;
      }
      if (result.data.length !== 1 || result.nextCursor !== undefined) {
        const candidates = result.data.slice(0, 5).map((card) => {
          const title = [...sanitize(card.title).replace(/\s+/g, " ")];
          return (
            sanitize(card.id) + " · " + title.slice(0, 80).join("") + (title.length > 80 ? "…" : "")
          );
        });
        addMessage(
          "尚不能确定唯一匹配，未提交删除。当前列出最多5项，请用 /forget <完整ID> 明确选择：\n" +
            candidates.join("\n") +
            "\n完整目录请在 /memory " +
            scope +
            " 查看。",
        );
        return;
      }
      target = result.data[0];
    } else {
      const result = await daemon.memory.read({ id: query, cursor: 0 });
      if (result === null) {
        addMessage("未找到该完整ID，未提交删除；按标题查找请用 /forget --title <关键词>");
        return;
      }
      if (result.id !== query || result.cursor !== 0 || result.metadata?.id !== query)
        throw new Error("记忆身份与请求不一致");
      target = result.metadata;
    }
    if (!target) throw new Error("记忆目标无效");
  } catch (error) {
    addMessage(
      "读取记忆失败，未提交删除：" + sanitize(error instanceof Error ? error.message : "请重试"),
    );
    return;
  }
  const title = [...sanitize(target.title).replace(/\s+/g, " ")].slice(0, 80).join("");
  const label = `${sanitize(target.id)} · ${title}`;
  const unconfirmed = `删除结果未确认，请先查看 /memory ${titleMatch ? scope : "all"} 核实，再决定是否重试`;
  addMessage(`正在删除记忆：${label}（等待 daemon 确认）`);
  try {
    const ok = await daemon.memoryForget(target.id);
    addMessage(ok ? `已忘记：${label}` : unconfirmed);
  } catch {
    addMessage(unconfirmed);
  }
}
