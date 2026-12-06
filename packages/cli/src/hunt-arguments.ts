import {
  huntCheckIdSchema,
  huntUuidSchema,
  huntSubmitParamsSchema,
} from "@codant/api/hunt-protocol";
import type { HuntSubmitParams } from "@codant/api/hunt-protocol";

export interface HuntSelection {
  deliverable?: NonNullable<HuntSubmitParams["deliverable"]>;
  checkIds?: NonNullable<HuntSubmitParams["checkIds"]>;
  fromTaskId?: NonNullable<HuntSubmitParams["fromTaskId"]>;
  fromArtifactId?: NonNullable<HuntSubmitParams["fromArtifactId"]>;
}
export interface HuntArguments {
  readonly title: string;
  readonly selection: HuntSelection;
}
/** Validate every flag before daemon startup; reuse titles are read from the original task. */
export function parseHuntArguments(args: readonly string[]): HuntArguments {
  const titles: string[] = [],
    checks: string[] = [],
    seen = new Set<string>();
  const selection: HuntSelection = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === "--") {
      titles.push(...args.slice(index + 1));
      break;
    }
    if (arg === "--mock" || arg === "--scenario" || arg.startsWith("--scenario="))
      throw new Error("--mock/--scenario 已退役；请提交真实围猎任务。");
    if (!arg.startsWith("-")) {
      titles.push(arg);
      continue;
    }
    if (!["--answer", "--check", "--from-task", "--from-artifact"].includes(arg))
      throw new Error("未知围猎参数：" + arg + "；请运行 codant --help。");
    if (arg !== "--check" && seen.has(arg)) throw new Error("重复围猎参数：" + arg);
    seen.add(arg);
    if (arg === "--answer") {
      selection.deliverable = "answer";
      continue;
    }
    const value = args[++index];
    if (value === undefined || value.length === 0 || value.startsWith("--"))
      throw new Error("围猎参数缺值：" + arg);
    if (arg === "--check") checks.push(huntCheckIdSchema.parse(value));
    else if (arg === "--from-task") selection.fromTaskId = huntUuidSchema.parse(value);
    else selection.fromArtifactId = huntUuidSchema.parse(value);
  }
  if (checks.length > 0) selection.checkIds = checks;
  if (new Set(checks).size !== checks.length || checks.length > 32)
    throw new Error("检查ID不可重复且最多32项。");
  if (selection.fromArtifactId !== undefined && selection.fromTaskId === undefined)
    throw new Error("--from-artifact 必须同时指定 --from-task。");
  if (selection.deliverable === "answer" && selection.fromTaskId !== undefined)
    throw new Error("--answer 不接受工作区成果复用；请使用普通工作区围猎。");
  const title = titles.join(" ").trim();
  if (title.length === 0 && selection.fromTaskId === undefined)
    throw new Error("hunt requires a task title, or --from-task <完整任务ID>");
  if (title.length > 0) huntSubmitParamsSchema.parse({ title, real: true, ...selection });
  return { title, selection };
}
