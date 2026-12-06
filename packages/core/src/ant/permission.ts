import type { ToolSpec } from "../model/types.js";
import { isSafeCommand } from "./safe-command.js";

/** 权限模式（DDD07 §3.5）：四档单一组合轴（zcode 同款），架构预留拆双轴。 */
export type PermissionMode = "plan" | "confirm" | "auto" | "full";

export const PERMISSION_MODES: readonly PermissionMode[] = ["plan", "confirm", "auto", "full"];
export const DEFAULT_PERMISSION_MODE: PermissionMode = "confirm";

/** Restrict the existing live mode by its immutable original execution root. */
export function constrainPermissionMode(
  mode: PermissionMode,
  ceiling?: PermissionMode,
): PermissionMode {
  if (ceiling === undefined) return mode;
  const current = PERMISSION_MODES.indexOf(mode);
  const bound = PERMISSION_MODES.indexOf(ceiling);
  const selected = PERMISSION_MODES[Math.min(current, bound)];
  if (current < 0 || bound < 0 || selected === undefined)
    throw new Error("Invalid execution permission mode");
  return selected;
}

const READ_TOOLS = new Set([
  "list_collaborators",
  "message_receipt",
  "read_file",
  "grep",
  "glob",
  "list_dir",
  "git_status",
  "git_diff",
  "git_log",
  "git_blame",
]);
const WRITE_TOOLS = new Set(["write_file", "edit_file", "apply_patch"]);
const EXEC_TOOLS = new Set(["bash"]);
const WEB_TOOLS = new Set(["web_fetch", "web_search"]);

export type PermissionCheck = "allow" | "ask" | "deny";

/** mode × capability 矩阵（zcode permission/service.ts 同款）。 */
export function checkPermission(
  mode: PermissionMode,
  tool: string,
  command?: string,
): PermissionCheck {
  // DDD23 C：MCP 外部工具与 web_fetch 同族（confirm=ask / auto=allow / plan=deny）
  if (tool.startsWith("mcp__")) {
    if (mode === "plan") return "deny";
    if (mode === "confirm") return "ask";
    return "allow";
  }
  if (READ_TOOLS.has(tool)) return "allow";
  if (mode === "plan") return "deny"; // plan 模式只读
  if (mode === "confirm") {
    if (WRITE_TOOLS.has(tool)) return "ask";
    if (EXEC_TOOLS.has(tool)) return "ask";
    if (WEB_TOOLS.has(tool)) return "ask";
    return "allow";
  }
  if (mode === "auto") {
    if (WRITE_TOOLS.has(tool)) return "allow";
    if (EXEC_TOOLS.has(tool)) {
      // 安全命令（只读）免审批，其他命令审批
      if (command !== undefined && isSafeCommand(command)) return "allow";
      return "ask";
    }
    if (WEB_TOOLS.has(tool)) return "allow";
    return "allow";
  }
  if (mode === "full") return "allow";
  return "deny";
}

/** 权限模式 prompt 注入文本（Codex permissions_instructions.rs 同款——随模式动态，不进缓存）。 */
export const MODE_PROMPTS: Readonly<Record<PermissionMode, string>> = {
  plan: `## 当前权限模式：计划模式（plan）
你只能读取和分析代码，**不能修改任何文件**。写入工具（write_file/edit_file）已被禁用。
你的任务是：报告你将做什么、分析代码结构、给出建议方案——而不是执行修改。`,
  confirm: `## 当前权限模式：变更前确认（confirm）
写入文件前系统会请求用户审批。被拒绝（Denied）意味着该操作被用户拒绝——调整你的方法，不要原样重试或绕过。`,
  auto: `## 当前权限模式：自动编辑（auto）
workspace 内的文件修改已自动批准，你可以直接写入。超出 workspace 的操作仍会被拒绝。`,
  full: `## 当前权限模式：完全访问（full）⚠️
所有操作已批准，请谨慎行事。你拥有最大权限，任何错误操作都不可逆。`,
};

/** 工蚁系统提示词（DDD07 §3.4，四家精华合并）。 */
export const WORKER_PROMPT = `你是 Codant 蚁群的工蚁，负责读取和修改代码文件。

# 沟通
- 工具调用之间的文字用户可能看不到。本轮用户需要的一切——答案、发现、交付物——必须出现在你的最终文字回复中，之后不再调用工具。
- 先说结论。第一句话回答"发生了什么"或"找到了什么"。
- 用与用户相同的语言回答。

# 工具使用
- 有专用工具时优先用专用工具，不要用 bash 替代。
- 已读结果完整且仍适用时通常复用；用户明确要求重新读取、结果不足或有依据认为文件可能已变化时重新读取。
- 得到足够信息后立即停止调用工具，直接输出最终回复。
- 被拒绝（Denied）的操作意味着被拒绝——调整方法，不要原样重试或绕过。

# 编辑代码
- 写的代码要融入周围代码——匹配文件的命名规范和结构习惯。
- edit_file 前必须先 read_file（系统强制）；编辑或写入后如需确认当前内容，按需读取。
- 修改前先定位（grep/glob），精读上下文，再编辑。

# 自主性
- 你在自主运行。可逆的、符合任务要求的操作直接执行，不要问"要不要我……"。
- 结束回合前自检：如果你的最后一段是计划、分析、提问或"我将做X"——请立即用工具去做那件事。
- 只有任务完成或只有用户能提供输入时才结束回合。`;
/** 工蚁工具规格（侦察四件+写入两件）。 */
export function workerToolSpecs(readSpecs: readonly ToolSpec[]): ToolSpec[] {
  return [
    ...readSpecs,
    {
      name: "edit_file",
      description:
        "编辑工作区内一个文件：精确查找 old_string 并替换为 new_string。要求先 read_file（系统强制）。old_string 必须在文件中唯一（或设 replace_all=true）。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "相对于工作区根的文件路径" },
          path_encoding: {
            type: "string",
            enum: ["json-base64"],
            description:
              "普通文件名必须省略此字段；只有工具返回的完整 codant-path-v1: 候选才可原样填 json-base64，不能自行编码或猜测。",
          },
          old_string: { type: "string", description: "要查找的精确文本" },
          new_string: { type: "string", description: "替换后的文本" },
          replace_all: { type: "boolean", description: "替换所有出现（默认 false）" },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
    {
      name: "write_file",
      description: "创建或覆写工作区内一个文件。覆盖已有文件前会自动备份。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "相对于工作区根的文件路径" },
          content: { type: "string", description: "完整文件内容" },
        },
        required: ["path", "content"],
      },
    },
  ];
}
