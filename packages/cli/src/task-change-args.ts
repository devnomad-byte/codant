import {
  taskChangeListParamsSchema,
  taskChangeReadParamsSchema,
  type TaskChangeListParams,
  type TaskChangeReadParams,
} from "@codant/api/task-change-protocol";

export type TaskChangeCommand =
  | { readonly method: "task/changeList"; readonly params: TaskChangeListParams }
  | { readonly method: "task/changeRead"; readonly params: TaskChangeReadParams };

/** Read-only CLI and TUI task filters share the wire validators. */
export function parseTaskChangeArgs(args: readonly string[]): TaskChangeCommand {
  const [action, taskId, entryId] = args;
  if (action !== "changes" && action !== "change")
    throw new Error("用法：task changes <ID> 或 task change <ID> <entryId>");
  const read = action === "change";
  const params: Record<string, unknown> = read ? { taskId, entryId } : { taskId };
  const allowed: Record<string, string> = read
    ? { "--part": "part", "--cursor": "cursor" }
    : {
        "--source": "source",
        "--generation": "generation",
        "--turn": "turnId",
        "--limit": "limit",
        "--cursor": "cursor",
      };
  for (let index = read ? 3 : 2; index < args.length; index += 2) {
    const flag = args[index],
      value = args[index + 1],
      key = allowed[flag ?? ""];
    if (
      key === undefined ||
      value === undefined ||
      value.startsWith("--") ||
      Object.hasOwn(params, key)
    )
      throw new Error(
        "成果查询参数无效：changes 支持 --source writes|candidate|delivered、--generation、--turn、--limit、--cursor；change 支持 --part diff|before|after、--cursor。",
      );
    params[key] = key === "generation" || key === "limit" ? Number(value) : value;
  }
  if (read) {
    params.part ??= "diff";
    return { method: "task/changeRead", params: taskChangeReadParamsSchema.parse(params) };
  }
  return { method: "task/changeList", params: taskChangeListParamsSchema.parse(params) };
}
