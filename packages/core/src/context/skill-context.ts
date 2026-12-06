import { z } from "zod";

import type { NeutralMessage } from "../model/types.js";
import { estimateMessage, ITEM_LIMIT } from "./estimate.js";

const base = { version: z.literal(1), source: z.literal("skill-context") };
const name = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.enum(["project", "user", "builtin"]);
const bytes = z
  .int()
  .min(0)
  .max(256 * 1024);
const identity = { name, scope, skillId: digest, sourceVersion: digest };
const range = {
  resourceBase: z.literal("skill-relative"),
  path: z.string().min(1).max(4096),
  resourceVersion: digest,
  offset: bytes,
  totalBytes: bytes,
  nextOffset: bytes.exactOptional(),
  text: z.string().max(256 * 1024),
  note: z.string().max(2048),
};
const body = z.strictObject({
  ...base,
  kind: z.literal("body"),
  ...identity,
  ...range,
  trigger: z.enum(["explicit", "implicit"]),
  status: z.enum(["loaded", "omitted"]),
});
const tool = z.strictObject({
  ...base,
  kind: z.literal("tool"),
  ...identity,
  ...range,
  action: z.enum(["load_skill", "read_skill"]),
  status: z.enum([
    "loaded",
    "alreadyLoaded",
    "omitted",
    "unconfirmed",
    "stale",
    "disabled",
    "sceneChanged",
  ]),
});
export const skillContextSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...base,
    kind: z.literal("index"),
    records: z
      .array(
        z.strictObject({ name, scope, sourceVersion: digest, description: z.string().max(2048) }),
      )
      .max(514),
    omitted: z.int().min(0).max(514),
    guide: z.string().max(2048),
  }),
  body,
  tool,
  z.strictObject({
    ...base,
    kind: z.literal("notice"),
    name: name.exactOptional(),
    code: z.string().min(1).max(128),
    note: z.string().max(2048),
  }),
]);

export type SkillContext = z.infer<typeof skillContextSchema>;
export type SkillBodyContext = z.infer<typeof body>;
export type SkillToolContext = z.infer<typeof tool>;
type SkillMessage = Extract<NeutralMessage, { role: "system" | "tool" }>;

export const SKILL_CONTEXT_TOTAL = 16_000;
export const SKILL_CONTEXT_INDEX = 2_000;
export const SKILL_CONTEXT_ITEM = 8_000;
export const SKILL_TOOL_CHARACTER_LIMIT = 8_192;
const CONTINUE =
  "正文仅含所示UTF8范围；用read_skill和skillId/path/nextOffset/resourceVersion续读。读取脚本不会执行脚本。";

/** A context label never grants a path or execution capability. */
export function readSkillContext(message: NeutralMessage): SkillContext | undefined {
  if (message.role !== "system" && message.role !== "tool") return undefined;
  if (message.role === "tool" && message.name !== "load_skill" && message.name !== "read_skill")
    return undefined;
  if (
    !message.content.startsWith('{"version":1,"source":"skill-context",') ||
    message.content.length > 2 * 1024 * 1024
  )
    return undefined;
  try {
    const parsed = skillContextSchema.safeParse(JSON.parse(message.content));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function skillContextMessage(
  context: SkillContext,
): Extract<NeutralMessage, { role: "system" }> {
  return { role: "system", content: JSON.stringify(skillContextSchema.parse(context)) };
}

function rendered(message: SkillMessage, context: SkillContext): SkillMessage {
  return { ...message, content: JSON.stringify(skillContextSchema.parse(context)) };
}

function unicodePrefix(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  if (last >= 0xd800 && last <= 0xdbff) length--;
  return text.slice(0, length);
}

function validRange(value: SkillBodyContext | SkillToolContext): boolean {
  const end = value.offset + Buffer.byteLength(value.text);
  return end <= value.totalBytes && (value.nextOffset === undefined || value.nextOffset === end);
}

/** Rebuild complete, valid JSON inside the final segment and skill budget; never clip JSON. */
export function projectSkillContext(
  message: SkillMessage,
  budget: number,
): SkillMessage | undefined {
  const context = readSkillContext(message);
  if (context === undefined) return undefined;
  if (!Number.isFinite(budget) || budget < 0) return undefined;
  const limit = Math.min(
    Math.floor(budget),
    ITEM_LIMIT,
    context.kind === "index" ? SKILL_CONTEXT_INDEX : SKILL_CONTEXT_ITEM,
  );
  const fits = (value: SkillContext): boolean => {
    const candidate = rendered(message, value);
    return (
      estimateMessage(candidate) <= limit &&
      (message.role !== "tool" || candidate.content.length <= SKILL_TOOL_CHARACTER_LIMIT)
    );
  };
  if ((context.kind === "body" || context.kind === "tool") && !validRange(context))
    return undefined;
  if (fits(context)) {
    const normalized = rendered(message, context);
    return normalized.content === message.content ? message : normalized;
  }
  if (context.kind === "notice") return undefined;
  if (context.kind === "index") {
    const total = context.records.length + context.omitted;
    const selected: typeof context.records = [];
    const view = (): SkillContext => ({
      ...context,
      records: selected,
      omitted: total - selected.length,
    });
    if (!fits(view())) return undefined;
    for (const record of context.records) {
      selected.push(record);
      if (!fits(view())) {
        selected.pop();
        break;
      }
    }
    return rendered(message, view());
  }
  const view = (length: number): SkillBodyContext | SkillToolContext => {
    const text = unicodePrefix(context.text, length);
    const end = context.offset + Buffer.byteLength(text);
    const projected = {
      text,
      note: CONTINUE,
      ...(end < context.totalBytes ? { nextOffset: end } : {}),
    };
    const omitted = text.length === 0 && context.status === "loaded";
    return context.kind === "body"
      ? { ...context, ...projected, status: omitted ? "omitted" : context.status }
      : { ...context, ...projected, status: omitted ? "omitted" : context.status };
  };
  if (!fits(view(0))) return undefined;
  let low = 0,
    high = context.text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(view(mid))) low = mid;
    else high = mid - 1;
  }
  return rendered(message, view(low));
}

/** Index has its separate 2K ceiling; all other skill fragments share the request's 16K. */
export function skillContextCost(message: NeutralMessage): number {
  const value = readSkillContext(message);
  return value === undefined || value.kind === "index" ? 0 : estimateMessage(message);
}

export function skillContextHasBody(message: NeutralMessage): boolean {
  const context = readSkillContext(message);
  return (
    (context?.kind === "body" || context?.kind === "tool") &&
    context.status === "loaded" &&
    context.text.length > 0 &&
    validRange(context)
  );
}
