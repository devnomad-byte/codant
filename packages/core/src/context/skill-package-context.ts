import { z } from "zod";

import type { NeutralMessage } from "../model/types.js";
import { estimateMessage, ITEM_LIMIT } from "./estimate.js";

const uuid = z
  .string()
  .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const path = z.string().max(4096);
const schema = z.strictObject({
  version: z.literal(1),
  source: z.literal("skill-package"),
  status: z.enum([
    "inspected",
    "invalid",
    "refused",
    "published-available",
    "published-disabled",
    "published-overridden",
    "published-unconfirmed",
    "failed",
    "unknown",
  ]),
  note: z.string().max(512),
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .exactOptional(),
  packageId: uuid.exactOptional(),
  actionId: uuid.exactOptional(),
  bundleVersion: digest.exactOptional(),
  scope: z.enum(["user", "project"]).exactOptional(),
  entries: z.int().min(0).max(256).exactOptional(),
  bytes: z
    .int()
    .min(0)
    .max(4 * 1024 * 1024)
    .exactOptional(),
  validDocument: z.boolean().exactOptional(),
  phase: z.string().max(64).exactOptional(),
  origin: z
    .strictObject({
      kind: z.enum(["local", "installed", "github"]),
      path: path.exactOptional(),
      repo: z.string().max(201).exactOptional(),
      ref: z.string().max(256).exactOptional(),
      commit: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .exactOptional(),
    })
    .exactOptional(),
  paths: z.array(z.string().max(1024)).max(16).exactOptional(),
  locations: z
    .strictObject({
      target: path.exactOptional(),
      stage: path.exactOptional(),
      history: path.exactOptional(),
      importStage: path.exactOptional(),
    })
    .exactOptional(),
  pathsTruncated: z.boolean().exactOptional(),
});
export type SkillPackageContext = z.infer<typeof schema>;

function prefix(value: string, length: number): string {
  if (value.charCodeAt(length - 1) >= 0xd800 && value.charCodeAt(length - 1) <= 0xdbff) length--;
  return value.slice(0, length);
}

/** These are metadata receipts, never the package's large assets or a grant of authorization. */
export function skillPackageContext(
  value: Omit<SkillPackageContext, "version" | "source">,
): string {
  let current = schema.parse({ version: 1, source: "skill-package", ...value });
  while (JSON.stringify(current).length > 8192 && (current.paths?.length ?? 0) > 0)
    current = { ...current, paths: current.paths!.slice(0, -1), pathsTruncated: true };
  if (JSON.stringify(current).length > 8192) {
    const locations = current.locations;
    current = {
      ...current,
      pathsTruncated: true,
      ...(current.origin?.path === undefined
        ? {}
        : { origin: { ...current.origin, path: prefix(current.origin.path, 256) } }),
      ...(locations === undefined
        ? {}
        : {
            locations: Object.fromEntries(
              Object.entries(locations).map(([key, value]) => [key, prefix(value, 256)]),
            ),
          }),
    };
  }
  const output = JSON.stringify(schema.parse(current));
  if (output.length > 8192) throw new Error("技能包回执超过模型结果上限");
  return output;
}

function read(message: NeutralMessage): SkillPackageContext | undefined {
  if (message.role !== "tool" && message.role !== "system") return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(message.content));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function hasSkillPackageContext(message: NeutralMessage): boolean {
  return read(message) !== undefined;
}

/** Final model clipping preserves a complete status and original action identity. */
export function projectSkillPackageContext(
  message: NeutralMessage,
  budget: number,
): NeutralMessage | undefined {
  const value = read(message);
  if (value === undefined) return undefined;
  budget = Math.min(budget, ITEM_LIMIT);
  if (estimateMessage(message) <= budget) return message;
  const { paths: _paths, locations: _locations, origin: _origin, ...identity } = value;
  const projected = {
    ...message,
    content: skillPackageContext({
      ...identity,
      pathsTruncated: true,
      note: "模型视图省略资源路径；保留状态和动作身份。核查完整原回执，勿盲目重试。",
    }),
  };
  return estimateMessage(projected) <= budget ? projected : undefined;
}
