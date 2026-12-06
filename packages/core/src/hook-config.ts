import { z } from "zod";

import type { HookConfigEntry, HookEvent } from "./hooks.js";

const text = z
  .string()
  .min(1)
  .max(8192)
  .refine((value) => !value.includes("\0"));
const command = z.union([text, z.array(text).min(1).max(128)]);
const entrySchema = z
  .object({
    command,
    matcher: z
      .string()
      .max(512)
      .refine((value) => !value.includes("\0"))
      .optional(),
    timeoutMs: z.number().int().min(1).max(120000).optional(),
    timeout_ms: z.number().int().min(1).max(120000).optional(),
  })
  .strict()
  .refine((entry) => entry.timeoutMs === undefined || entry.timeout_ms === undefined);

/** Invalid trusted-user entries are disabled without evaluating their command or echoing it. */
export function normalizeHookEntries(
  config: unknown,
  events: readonly HookEvent[],
  validMatcher: (pattern: string | undefined) => boolean,
  warn: (message: string) => void,
): Map<HookEvent, readonly HookConfigEntry[]> {
  const result = new Map<HookEvent, readonly HookConfigEntry[]>();
  if (config === undefined) return result;
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    warn("hooks 必须是事件表，已停用");
    return result;
  }
  const keys = Object.keys(config);
  if (keys.length > 32) {
    warn("hooks 事件表超过32个字段，已停用");
    return result;
  }
  for (const key of keys) {
    if (key !== "notify" && !events.some((event) => event === key))
      warn("hooks 包含未知事件字段，该字段已停用");
  }
  let count = 0,
    bytes = 0;
  const add = (event: HookEvent, raw: unknown, location: string): void => {
    const parsed = entrySchema.safeParse(raw);
    if (!parsed.success || !validMatcher(parsed.data.matcher)) {
      warn(`${location} 命令、参数、matcher或超时无效，已停用`);
      return;
    }
    const size = Buffer.byteLength(JSON.stringify(parsed.data), "utf8");
    const list = result.get(event) ?? [];
    if (count >= 64 || list.length >= 16 || bytes + size > 65536) {
      warn(`${location} 超过每事件16条、总64条或64KiB配置界，已停用`);
      return;
    }
    const value = parsed.data;
    const timeoutMs = value.timeoutMs ?? value.timeout_ms;
    const entry: HookConfigEntry = Object.freeze({
      command:
        typeof value.command === "string" ? value.command : Object.freeze([...value.command]),
      ...(value.matcher === undefined ? {} : { matcher: value.matcher }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    count += 1;
    bytes += size;
    result.set(event, Object.freeze([...list, entry]));
  };
  const fields = Object.getOwnPropertyDescriptors(config);
  const read = (key: string): unknown => {
    const field = fields[key];
    if (field !== undefined && !("value" in field)) {
      warn(`hooks.${key} 不是静态配置值，已停用`);
      return undefined;
    }
    return field?.value;
  };
  const notify = read("notify");
  if (notify !== undefined) add("turn_end", { command: notify }, "notify");
  for (const event of events) {
    const raw = read(event);
    if (raw === undefined) continue;
    if (
      typeof raw === "string" ||
      (Array.isArray(raw) && raw.length <= 128 && raw.every((item) => typeof item === "string"))
    ) {
      add(event, { command: raw }, `hooks.${event}`);
    } else if (Array.isArray(raw) && raw.length <= 16) {
      for (let index = 0; index < raw.length; index += 1)
        add(event, raw[index], `hooks.${event}[${index}]`);
    } else warn(`hooks.${event} 必须是命令字符串、argv或最多16条命令表，已停用`);
  }
  return result;
}
