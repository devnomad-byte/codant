import {
  taskCatalogParamsSchema,
  taskHistoryParamsSchema,
  taskHistorySourceParamsSchema,
  type TaskCatalogParams,
  type TaskHistoryBrowseParams,
} from "@codant/api/task-history-protocol";

export type TaskHistoryCommand =
  | { readonly method: "task/catalog"; readonly params: TaskCatalogParams }
  | { readonly method: "task/history"; readonly params: TaskHistoryBrowseParams };

const usage =
  "用法：task history [--root ID] [--parent ID] [--status 状态] [--query 关键词] [--limit 1..50] [--cursor 游标]；task history <ID> [--kind all|model|tool|message|compact] [--view ID] [--sources] [--cursor 游标]";

/** Shared by the CLI and /ants history, with no daemon or filesystem side effects. */
export function parseTaskHistoryArgs(input: readonly string[] | string): TaskHistoryCommand {
  let args: readonly string[];
  if (typeof input === "string") {
    const words: string[] = [];
    let word = "",
      quote: string | undefined,
      started = false;
    for (const character of input) {
      if (quote !== undefined) {
        if (character === quote) quote = undefined;
        else word += character;
      } else if (character === '"' || character === "'") {
        quote = character;
        started = true;
      } else if (/\s/u.test(character)) {
        if (started) words.push(word);
        word = "";
        started = false;
      } else {
        word += character;
        started = true;
      }
    }
    if (quote !== undefined) throw new Error("历史查询的引号未闭合，草稿保留。");
    if (started) words.push(word);
    args = words;
  } else args = input;
  const first = args[0];
  const taskId = first !== undefined && !first.startsWith("--") ? first : undefined;
  const params: Record<string, unknown> = taskId === undefined ? {} : { taskId };
  const flags: Record<string, string> =
    taskId === undefined
      ? {
          "--root": "rootTaskId",
          "--parent": "parentTaskId",
          "--status": "status",
          "--query": "query",
          "--limit": "limit",
          "--cursor": "cursor",
        }
      : { "--kind": "kind", "--view": "viewId", "--cursor": "cursor" };
  for (let index = taskId === undefined ? 0 : 1; index < args.length;) {
    if (taskId !== undefined && args[index] === "--sources") {
      if (Object.hasOwn(params, "includeSearchSources")) throw new Error(usage);
      params.includeSearchSources = true;
      index++;
      continue;
    }
    const key = flags[args[index] ?? ""],
      value = args[index + 1];
    if (
      key === undefined ||
      value === undefined ||
      value.startsWith("--") ||
      Object.hasOwn(params, key)
    )
      throw new Error(usage);
    params[key] = key === "limit" ? Number(value) : value;
    index += 2;
  }
  if (taskId === undefined)
    return { method: "task/catalog", params: taskCatalogParamsSchema.parse(params) };
  if (params.viewId !== undefined) params.source = "context-view";
  return {
    method: "task/history",
    params:
      params.includeSearchSources === true
        ? taskHistorySourceParamsSchema.parse(params)
        : taskHistoryParamsSchema.parse(params),
  };
}
