import { z } from "zod";
import { projectGitContext } from "./git-context.js";
import type { GitWorkspaceContext } from "./git-context.js";
import { hasSkillPackageContext, projectSkillPackageContext } from "./skill-package-context.js";

import { ConfigError } from "../model/types.js";
import type { BoundModel, ModelRequest, NeutralMessage } from "../model/types.js";
import {
  activePrivateToolMessages,
  assertNativeContinuationAvailable,
} from "../model/native-search.js";
import { estimateMessage, estimateText, ITEM_LIMIT, withinItemLimit } from "./estimate.js";
import { desktopImageAssemblyOf } from "./desktop-image-fact.js";
import { normalizeHistory, orderToolHooks } from "./history-view.js";
import { projectUserFileMessage } from "./user-file-view.js";
import { readUserFileProjection, userFileBaseMessage } from "./user-file-projection.js";
import { hasAntMailData, projectAntMailData } from "./ant-mail-context.js";
import { projectWriteDomain } from "./write-domain-context.js";
import type { WriteDomainContext } from "./write-domain-context.js";
import { readTurnInterruption } from "./turn-interruption.js";
import {
  projectSkillContext,
  readSkillContext,
  skillContextCost,
  SKILL_CONTEXT_TOTAL,
} from "./skill-context.js";

const fragment = z.strictObject({
  version: z.literal(1),
  source: z.string().min(1),
  content: z.string().min(1),
});
const CLIP = "\n[模型视图内容已裁剪；勿据此盲目重试已执行操作]";
type Segment = "system" | "task" | "history" | "tool";
type Counts = Record<Segment, number>;
type SystemMessage = Extract<NeutralMessage, { role: "system" }>;
type UserMessage = Extract<NeutralMessage, { role: "user" }>;

export interface RequestContext {
  bound: Pick<BoundModel, "contextWindow" | "maxOutputTokens">;
  castePrompt: string;
  modePrompt?: string;
  urgency?: string;
  history: readonly NeutralMessage[];
  tasks?: readonly UserMessage[];
  extras?: readonly SystemMessage[];
  gitContext?: GitWorkspaceContext | undefined;
  tools?: ModelRequest["tools"];
  writeDomain?: WriteDomainContext | undefined;
}

function notice(dropped: number, repaired: number, truncated: number): SystemMessage {
  return {
    role: "system",
    content: fragment.parse({
      version: 1,
      source: "request-budget",
      content: `[模型视图裁剪：排除 ${dropped} 条历史，裁剪/省略 ${truncated} 条内容；配对修复：补齐 ${repaired} 条执行结果未知占位。请核查执行事实，勿盲目重试]`,
    }).content,
  };
}

function clipped(
  message: NeutralMessage,
  budget: number,
  source: string,
): NeutralMessage | undefined {
  if (
    message.role === "user" &&
    (message.files !== undefined || message.fileAttachments !== undefined)
  )
    return projectUserFileMessage(
      message,
      (candidate) => withinItemLimit(candidate) && estimateMessage(candidate) <= budget,
    );
  if (withinItemLimit(message) && estimateMessage(message) <= budget) return message;
  if (message.role !== "system" && message.role !== "tool") return undefined;
  budget = Math.min(budget, ITEM_LIMIT);
  if (estimateMessage({ ...message, content: CLIP }) > budget) return undefined;
  let low = 0;
  let high = message.content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateMessage({ ...message, content: message.content.slice(0, mid) + CLIP }) <= budget)
      low = mid;
    else high = mid - 1;
  }
  const last = message.content.charCodeAt(low - 1);
  if (last >= 0xd800 && last <= 0xdbff) low -= 1;
  return {
    ...message,
    content: fragment.parse({ version: 1, source, content: message.content.slice(0, low) + CLIP })
      .content,
  };
}

/** All injectors must be collected before this final request-only budget boundary. */
function buildView(
  input: RequestContext,
  requireInput: boolean,
): {
  request: ModelRequest;
  used: Counts;
  limits: Counts;
  dropped: number;
  repaired: number;
  historyTruncated: number;
  fileProjections: readonly {
    readonly recordId: string;
    readonly requestedPath: string;
    readonly status: "included" | "truncated" | "failed" | "omitted";
    readonly reason?: string;
  }[];
} {
  const history = input.history.filter((message) => desktopImageAssemblyOf(message) === undefined);
  assertNativeContinuationAvailable(history);
  const privateTurns = new Set(activePrivateToolMessages(history));
  const window = input.bound.contextWindow;
  const output = input.bound.maxOutputTokens ?? Math.min(4096, Math.floor(window / 8));
  if (!Number.isSafeInteger(window) || window <= 0 || !Number.isSafeInteger(output) || output <= 0)
    throw new ConfigError("模型窗口或输出预留无效");
  let definitions = 0;
  for (const tool of input.tools ?? []) {
    const cost = 16 + estimateText(JSON.stringify(tool));
    if (cost > ITEM_LIMIT)
      throw new ConfigError("工具定义超过单项预算；请缩短工具定义或禁用该工具");
    definitions += cost;
  }
  const available = window - output - definitions - 64;
  if (available <= 0) throw new ConfigError("输出预留或工具定义无法适配模型窗口；请调整配置");
  const limits = {
    system: Math.floor(available * 0.1),
    task: Math.floor(available * 0.5),
    history: Math.floor(available * 0.25),
    tool: Math.floor(available * 0.15),
  };
  const used: Counts = { system: 0, task: 0, history: 0, tool: 0 };
  const system: SystemMessage = {
    role: "system",
    content: [input.castePrompt, input.modePrompt, input.urgency]
      .filter((text) => text !== undefined && text.length > 0)
      .join("\n\n"),
  };
  const reserve = estimateMessage(
    notice(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  );
  used.system = estimateMessage(system) + reserve;
  if (!withinItemLimit(system) || used.system > limits.system)
    throw new ConfigError("完整蚁种/权限指令无法适配system预算；请增大模型窗口");
  const writeDomain =
    input.writeDomain === undefined
      ? undefined
      : projectWriteDomain(input.writeDomain, limits.system - used.system);
  if (writeDomain !== undefined) used.system += estimateMessage(writeDomain);
  const interruptionIndex = history.findLastIndex(
    (message) => readTurnInterruption(message) !== undefined,
  );
  const interruption = history[interruptionIndex];
  if (interruption !== undefined) {
    if (!withinItemLimit(interruption)) throw new ConfigError("中断事实超过单项预算，未发送模型");
    used.system += estimateMessage(interruption);
    if (used.system > limits.system)
      throw new ConfigError("中断事实与必要系统指令无法完整适配模型窗口，未发送模型");
  }
  const gitContext =
    input.gitContext === undefined
      ? undefined
      : projectGitContext(input.gitContext, limits.system - used.system);
  if (gitContext !== undefined) used.system += estimateMessage(gitContext);
  const latest = history.findLastIndex(
    (message) => message.role === "user" && !hasAntMailData(message),
  );
  const originalTasks = [...(input.tasks ?? [])];
  const originalCurrent = history[latest];
  const required =
    originalCurrent === undefined ? originalTasks : [...originalTasks, originalCurrent];
  if (requireInput && required.length === 0) throw new ConfigError("本轮缺少用户或任务输入");
  const projected = new Map<NeutralMessage, NeutralMessage>();
  const baseCosts = required.map((message) => {
    const base = message.role === "user" ? userFileBaseMessage(message) : message;
    if (!withinItemLimit(base)) throw new ConfigError("当前输入超过单项文本预算；请缩短输入");
    return estimateMessage(base);
  });
  used.task = baseCosts.reduce((total, cost) => total + cost, 0);
  if (used.task > limits.task)
    throw new ConfigError("当前输入/图片无法适配任务预算；请缩短输入、减少图片或增大模型窗口");
  let availableFiles = limits.task - used.task;
  for (const [index, message] of required.entries()) {
    const baseCost = baseCosts[index] ?? 0;
    const copy =
      message.role === "user"
        ? projectUserFileMessage(
            message,
            (candidate) =>
              withinItemLimit(candidate) && estimateMessage(candidate) <= baseCost + availableFiles,
          )
        : message;
    if (copy === undefined)
      throw new ConfigError(
        "原用户文字、图片和附件状态无法完整适配任务预算，未发送模型；请缩小文件选择或增大窗口",
      );
    const additional = estimateMessage(copy) - baseCost;
    used.task += additional;
    availableFiles -= additional;
    projected.set(message, copy);
  }
  const tasks = originalTasks.map((message) => projected.get(message) ?? message);
  const current =
    originalCurrent === undefined ? undefined : (projected.get(originalCurrent) ?? originalCurrent);
  const batches = normalizeHistory(history.map((message) => projected.get(message) ?? message));
  const retained: {
    messages: NeutralMessage[];
    sources: number;
    sourceIndex: number;
    repaired: number;
  }[] = [];
  let truncated = input.gitContext !== undefined && gitContext === undefined ? 1 : 0;
  let historyTruncated = 0;
  let skillUsed = 0;
  // Charge all categories together while keeping assistant/results indivisible.
  for (let index = batches.length - 1; index >= 0; index -= 1) {
    const batch = batches[index];
    if (batch === undefined) continue;
    if (batch.sourceIndex === latest || batch.sourceIndex === interruptionIndex) {
      retained.unshift(batch);
      continue;
    }
    const toolCount = batch.messages.filter((message) => message.role === "tool").length;
    const toolShare = toolCount === 0 ? 0 : Math.floor((limits.tool - used.tool) / toolCount);
    const cost: Counts = { system: 0, task: 0, history: 0, tool: 0 };
    const messages: NeutralMessage[] = [];
    let cuts = 0;
    let skillCost = 0;
    for (const message of batch.messages) {
      const mail = hasAntMailData(message);
      const segment: Segment =
        message.role === "tool" ? "tool" : message.role === "system" || mail ? "system" : "history";
      const budget =
        segment === "tool" ? toolShare : limits[segment] - used[segment] - cost[segment];
      const projected = mail
        ? projectAntMailData(message, budget)
        : hasSkillPackageContext(message)
          ? projectSkillPackageContext(message, budget)
          : (message.role === "system" || message.role === "tool") &&
              readSkillContext(message) !== undefined
            ? projectSkillContext(
                message,
                readSkillContext(message)?.kind === "index"
                  ? budget
                  : Math.min(budget, SKILL_CONTEXT_TOTAL - skillUsed - skillCost),
              )
            : clipped(message, budget, `history-${batch.sourceIndex}`);
      if (projected === undefined) break;
      cost[segment] += estimateMessage(projected);
      skillCost += skillContextCost(projected);
      if (projected !== message) cuts += 1;
      messages.push(projected);
    }
    if (messages.length !== batch.messages.length) break;
    if (
      batch.messages.some((message) => privateTurns.has(message)) &&
      (cuts > 0 || batch.repaired > 0)
    )
      throw new ConfigError("工具续接批次无法完整适配预算；执行结果保留，未自动重试。");
    for (const segment of ["system", "history", "tool"] as const) used[segment] += cost[segment];
    skillUsed += skillCost;
    truncated += cuts;
    historyTruncated += cuts;
    retained.unshift({
      messages: orderToolHooks(batch, messages),
      sources: batch.sources,
      sourceIndex: batch.sourceIndex,
      repaired: batch.repaired,
    });
  }
  // The protected anchor survives even if a newer batch exhausted history/tool capacity.
  if (current !== undefined && !retained.some((batch) => batch.messages.includes(current))) {
    const index = retained.findIndex((batch) => batch.sourceIndex > latest);
    retained.splice(index < 0 ? retained.length : index, 0, {
      messages: [current],
      sources: 1,
      sourceIndex: latest,
      repaired: 0,
    });
  }
  if (
    interruption !== undefined &&
    !retained.some((batch) => batch.messages.includes(interruption))
  ) {
    const index = retained.findIndex((batch) => batch.sourceIndex > interruptionIndex);
    retained.splice(index < 0 ? retained.length : index, 0, {
      messages: [interruption],
      sources: 1,
      sourceIndex: interruptionIndex,
      repaired: 0,
    });
  }
  if (
    [...privateTurns].some((message) => !retained.some((batch) => batch.messages.includes(message)))
  )
    throw new ConfigError("工具续接原批次无法适配预算；执行结果保留，未自动重试。");
  const extras: NeutralMessage[] = [];
  for (const [index, message] of (input.extras ?? []).entries()) {
    const projected =
      readSkillContext(message) === undefined
        ? clipped(message, limits.system - used.system, `system-${index}`)
        : projectSkillContext(
            message,
            readSkillContext(message)?.kind === "index"
              ? limits.system - used.system
              : Math.min(limits.system - used.system, SKILL_CONTEXT_TOTAL - skillUsed),
          );
    if (projected !== message) truncated += 1;
    if (projected !== undefined) {
      extras.push(projected);
      used.system += estimateMessage(projected);
      skillUsed += skillContextCost(projected);
    }
  }
  const dropped = history.length - retained.reduce((total, batch) => total + batch.sources, 0);
  const repaired = retained.reduce((total, batch) => total + batch.repaired, 0);
  const governance =
    dropped > 0 || repaired > 0 || truncated > 0 ? notice(dropped, repaired, truncated) : undefined;
  used.system -= reserve;
  if (governance !== undefined) used.system += estimateMessage(governance);
  return {
    request: {
      messages: [
        system,
        ...(writeDomain === undefined ? [] : [writeDomain]),
        ...extras,
        ...(gitContext === undefined ? [] : [gitContext]),
        ...(governance === undefined ? [] : [governance]),
        ...tasks,
        ...retained.flatMap((batch) => batch.messages),
      ],
      maxOutputTokens: output,
      ...(input.tools !== undefined ? { tools: input.tools } : {}),
    },
    used,
    limits,
    dropped,
    repaired,
    historyTruncated,
    fileProjections: [...tasks, ...retained.flatMap((batch) => batch.messages)].flatMap((message) =>
      (readUserFileProjection(message) ?? []).map((fact) => ({
        recordId: fact.recordId,
        requestedPath: fact.requestedPath,
        status: fact.status,
        ...(fact.reason === undefined ? {} : { reason: fact.reason }),
      })),
    ),
  };
}

/** Normal dispatch still requires real user/task input and exposes the original request shape. */
export function buildRequestView(
  input: RequestContext,
): Omit<ReturnType<typeof buildView>, "historyTruncated"> {
  const { historyTruncated, ...view } = buildView(input, true);
  void historyTruncated;
  return view;
}

/** Idle selection checks stored context without fabricating a user message or sending a request. */
export function retainedContextFits(input: RequestContext): boolean {
  const view = buildView(input, false);
  if (view.dropped > 0 || view.repaired > 0 || view.historyTruncated > 0) return false;
  if ((input.extras ?? []).some((message) => !view.request.messages.includes(message)))
    return false;
  const attachments = new Map(
    input.history.flatMap((message) =>
      message.role === "user"
        ? (message.fileAttachments ?? []).map((fact) => [fact.recordId, fact] as const)
        : [],
    ),
  );
  return view.request.messages.every((message) =>
    (readUserFileProjection(message) ?? []).every((projected) => {
      const original = attachments.get(projected.recordId);
      return (
        original === undefined ||
        (projected.status === original.status && projected.text === original.text)
      );
    }),
  );
}
