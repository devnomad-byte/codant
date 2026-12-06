/** 相对时间（DDD11 列表识别锚点）：刚刚/x 分钟前/x 小时前/x 天前/超 7 天给日期。 */
export function formatRelative(at: number, now = Date.now(), ascii = false): string {
  const diffMs = now - at;
  if (diffMs < 60_000) return ascii ? "now" : "刚刚";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}${ascii ? "m ago" : " 分钟前"}`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}${ascii ? "h ago" : " 小时前"}`;
  if (diffMs < 7 * 86_400_000)
    return `${Math.floor(diffMs / 86_400_000)}${ascii ? "d ago" : " 天前"}`;
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
