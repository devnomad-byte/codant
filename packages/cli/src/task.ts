import {
  requestTask,
  requestTaskQuery,
  requestHuntQuery,
  requestTaskHistoryQuery,
  requestTaskHistorySourceQuery,
  requestTaskChangeQuery,
} from "@codant/api/client";
import {
  taskListParamsSchema,
  taskInspectParamsSchema,
  taskEvidenceParamsSchema,
} from "@codant/api/protocol";
import {
  taskArtifactListParamsSchema,
  taskArtifactReadParamsSchema,
} from "@codant/api/hunt-artifact-protocol";
import { ensureDaemon } from "./daemon-spawn.js";
import { parseTaskTarget } from "./task-target.js";
import { parseTaskHistoryArgs } from "./task-history-args.js";
import { taskHistorySourceParamsSchema } from "@codant/api/task-history-protocol";
import { parseTaskChangeArgs } from "./task-change-args.js";

/** Thin task recovery commands: preserve full IDs, reasons, and pagination. */
export async function runTaskCommand(args: readonly string[]): Promise<void> {
  const [action, id] = args;
  let method:
    | "task/list"
    | "task/inspect"
    | "task/evidence"
    | "task/cancel"
    | "task/catalog"
    | "task/history"
    | "task/changeList"
    | "task/changeRead"
    | "task/artifactList"
    | "task/artifactRead";
  let params: Record<string, unknown>;
  if (action === "changes" || action === "change") {
    const query = parseTaskChangeArgs(args);
    method = query.method;
    params = query.params;
  } else if (action === "history") {
    const query = parseTaskHistoryArgs(args.slice(1));
    method = query.method;
    params = query.params;
  } else if (action === "artifacts" || action === "artifact") {
    params = action === "artifact" ? { entryId: id } : {};
    const start = action === "artifact" ? 2 : 1;
    for (let index = start; index < args.length; index += 2) {
      const flag = args[index],
        value = args[index + 1];
      const key = flag === "--task" ? "taskId" : flag?.slice(2);
      if (
        !value ||
        value.startsWith("--") ||
        key === undefined ||
        Object.hasOwn(params, key) ||
        (flag !== "--cursor" &&
          flag !== "--limit" &&
          !(action === "artifacts" && flag === "--task"))
      )
        throw new Error(
          "用法：codant task artifacts [--task <UUID>] [--cursor <游标>] [--limit 1..32] 或 artifact <entryId> [--cursor <游标>] [--limit 1..2]",
        );
      params[key] = flag === "--limit" ? Number(value) : value;
    }
    params = (
      action === "artifacts" ? taskArtifactListParamsSchema : taskArtifactReadParamsSchema
    ).parse(params);
    method = action === "artifacts" ? "task/artifactList" : "task/artifactRead";
  } else if (action === "list") {
    params = {};
    for (let index = 1; index < args.length; index += 2) {
      const flag = args[index];
      const value = args[index + 1];
      if ((flag !== "--limit" && flag !== "--cursor") || !value || value.startsWith("--"))
        throw new Error("Usage: codant task list [--limit 1..100] [--cursor cursor]");
      params[flag.slice(2)] = flag === "--limit" ? Number(value) : value;
    }
    params = taskListParamsSchema.parse(params);
    method = "task/list";
  } else if (action === "show" || action === "evidence") {
    const targetLength = id === "--submission" ? 2 : 1;
    if (action === "evidence" && targetLength === 2)
      throw new Error("证据分页需要已定位的完整任务 ID；先用 task show --submission <UUID>。");
    params = { ...parseTaskTarget(args.slice(1, 1 + targetLength)) };
    for (let index = 1 + targetLength; index < args.length; index += 2) {
      const flag = args[index],
        value = args[index + 1];
      if (
        (flag !== "--limit" && flag !== "--cursor") ||
        !value ||
        value.startsWith("--") ||
        Object.hasOwn(params, flag.slice(2))
      )
        throw new Error(
          "用法：codant task show <ID>|--submission <UUID> 或 evidence <ID> [--cursor 游标] [--limit 1..50]",
        );
      params[flag.slice(2)] = flag === "--limit" ? Number(value) : value;
    }
    params = (action === "show" ? taskInspectParamsSchema : taskEvidenceParamsSchema).parse(params);
    method = action === "show" ? "task/inspect" : "task/evidence";
  } else if (action === "cancel" && args.length === 2 && id && !id.startsWith("-")) {
    method = "task/cancel";
    params = { taskId: id };
  } else
    throw new Error(
      "Usage: codant task changes <ID> [filters]|change <ID> <ENTRY> [--part diff|before|after]|history [ID] [filters]|list|show <id>|show --submission <UUID>|evidence <id> [--cursor cursor]|cancel <id>",
    );
  if ((await ensureDaemon()) === "failed")
    throw new Error("后台启动尚未确认，可稍后运行 codant ping 查看状态");
  const result =
    method === "task/changeList" || method === "task/changeRead"
      ? await requestTaskChangeQuery(method, params)
      : method === "task/history" && params.includeSearchSources === true
        ? await requestTaskHistorySourceQuery(taskHistorySourceParamsSchema.parse(params))
        : method === "task/catalog" || method === "task/history"
          ? await requestTaskHistoryQuery(method, params)
          : method === "task/artifactList" || method === "task/artifactRead"
            ? await requestHuntQuery(method, params)
            : method === "task/inspect" || method === "task/evidence"
              ? await requestTaskQuery(method, params)
              : await requestTask(method, params);
  if (
    method === "task/history" &&
    params.includeSearchSources === true &&
    typeof result === "object" &&
    result !== null &&
    !("sourceDetails" in result)
  )
    process.stderr.write("当前服务未提供来源详情；后续页请去掉 --sources，这不代表没有来源。\n");
  const output =
    method === "task/cancel"
      ? `Cancellation requested: ${id}\nCheck task state: codant task show ${id}\n`
      : JSON.stringify(result, null, 2) + "\n";
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, awaitingError = false): void => {
      if (!awaitingError) {
        process.stdout.off("error", onError);
        process.stdout.off("close", onClose);
      }
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const onError = (error: Error): void => finish(error);
    const onClose = (): void => finish(new Error("stdout closed before output completed"));
    process.stdout.once("error", onError);
    process.stdout.once("close", onClose);
    try {
      process.stdout.write(output, (error) => finish(error ?? undefined, error != null));
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
