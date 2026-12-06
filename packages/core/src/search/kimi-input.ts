import { z } from "zod";

/** 比较指定精度的周期首日，避免Date将坏日期归一或引入时区差异。 */
function dateOrdinal(value: string): number | undefined {
  if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value)) return undefined;
  const parts = value.split("-").map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  if (year < 1 || month < 1 || month > 12) return undefined;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (days[month - 1] ?? 0)) return undefined;
  return year * 10_000 + month * 100 + day;
}

const kimiDateSchema = z
  .string()
  .regex(/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/)
  .refine((value) => dateOrdinal(value) !== undefined, {
    message: "日期须为真实日历的YYYY、YYYY-MM或YYYY-MM-DD",
  });

/** 官方允许单边界；保留原字符串精度，空对象不额外施加日期条件。 */
export const kimiTimeWindowSchema = z
  .strictObject({ start: kimiDateSchema.optional(), end: kimiDateSchema.optional() })
  .refine(
    ({ start, end }) =>
      start === undefined ||
      end === undefined ||
      (dateOrdinal(start) ?? Infinity) <= (dateOrdinal(end) ?? -Infinity),
    { message: "time_window起点不能晚于终点（按指定周期第一天比较）" },
  );

export type KimiTimeWindow = Readonly<z.infer<typeof kimiTimeWindowSchema>>;

export interface KimiSearchSettings {
  readonly sites?: readonly string[];
  readonly timeWindow?: KimiTimeWindow;
  readonly includeContent?: boolean;
}

/** plan与REST出口使用相同形态校验，不能静默省略用户条件。 */
export function validateKimiSearchSettings(
  tier: "basic" | "pro",
  settings: KimiSearchSettings,
): string | undefined {
  if (settings.includeContent !== undefined && typeof settings.includeContent !== "boolean") {
    return "include_content须为布尔值";
  }
  const sites = settings.sites;
  if (
    sites !== undefined &&
    (!Array.isArray(sites) ||
      sites.length > 5 ||
      [...sites].some(
        (site) =>
          typeof site !== "string" ||
          site.length === 0 ||
          site.length > 256 ||
          /[\s()]/u.test(site) ||
          Buffer.byteLength(site) > 256,
      ))
  ) {
    return "Pro sites最多5项，每项须非空、无空白或括号且不超过256字节";
  }
  if (tier === "basic" && ((sites?.length ?? 0) > 0 || settings.timeWindow !== undefined)) {
    return "Basic不支持sites或time_window；需要这些条件请选择engine=pro";
  }
  if (tier === "pro" && settings.includeContent === true) {
    return "include_content仅供Basic使用；Pro正文通过chunks返回，请移除此开关";
  }
  if (
    settings.timeWindow !== undefined &&
    !kimiTimeWindowSchema.safeParse(settings.timeWindow).success
  ) {
    return "time_window须为真实日历的YYYY、YYYY-MM或YYYY-MM-DD，且起点不能晚于终点";
  }
  return undefined;
}

const kimiArgsSchema = z.strictObject({
  query: z
    .string()
    .min(1)
    .max(4 * 1024),
  count: z.number().int().min(1).max(20).optional(),
});

/** 审批与执行共用规范参数，未知键/非法count不得被忽略或夹取。 */
export function parseKimiSearchArgs(
  args: unknown,
  fallbackLimit: number,
): { readonly query: string; readonly limit: number } | { readonly error: string } {
  if (!Number.isInteger(fallbackLimit) || fallbackLimit < 1 || fallbackLimit > 20) {
    return { error: "Kimi搜索配置count须为1–20整数" };
  }
  let raw: unknown = args;
  if (typeof args === "string") {
    if (args.length > 8 * 1024 || Buffer.byteLength(args) > 8 * 1024) {
      return { error: "web_search参数JSON不能超过8KiB" };
    }
    try {
      raw = JSON.parse(args) as unknown;
    } catch {
      return { error: "web_search参数须为合法JSON对象" };
    }
  }
  const parsed = kimiArgsSchema.safeParse(raw);
  if (!parsed.success) {
    return { error: "web_search仅接受query和可选count；query须非空且≤4KiB，count须为1–20整数" };
  }
  const query = parsed.data.query.trim();
  if (query.length === 0 || Buffer.byteLength(query) > 4 * 1024) {
    return { error: "web_search query须非空且不能超过4KiB UTF8" };
  }
  return { query, limit: parsed.data.count ?? fallbackLimit };
}
