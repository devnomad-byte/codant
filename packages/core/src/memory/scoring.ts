/**
 * 记忆评分（DDD12 §3.3/§3.5）：三因子检索 + 信息素式衰减强化。
 * 全部纯函数（可测）；数学出处见 DDD §2.2/§2.3：
 * - 衰减 R = strength · e^(−闲置天数/τ)，τ=30 天（MemoryBank R=e^(−t/S) 与信息素蒸发同构）
 * - 检索分 = recency × importance × relevance（Generative Agents 三因子）
 */

/** 蒸发时间常数（天）：约一个月未用，有效强度衰减到 1/e。 */
export const DECAY_TAU_DAYS = 30;
/** 新近度半衰期（小时）：一周半衰（Generative Agents 用 0.995^h，这里用等价指数）。 */
export const RECENCY_HALF_LIFE_H = 168;
/** 强度上限（信息素浓度写入上限，对齐 DDD04 总线写入纪律的量级）。 */
export const MAX_STRENGTH = 10;
/** 沉积增量：每次命中（注入到工具结果/被检索/被读取）+1。 */
export const DEPOSIT = 1;

/** 有效强度 R（信息素蒸发）：闲置越久越弱；manual 卡不参与自动衰减由调用方豁免。 */
export function effectiveStrength(
  strength: number,
  lastUsedAt: number,
  now = Date.now(),
  tauDays = DECAY_TAU_DAYS,
): number {
  const idleDays = Math.max(0, (now - lastUsedAt) / 86_400_000);
  return strength * Math.exp(-idleDays / tauDays);
}

/** 新近度因子（0-1，指数衰减）。 */
export function recencyFactor(lastUsedAt: number, now = Date.now()): number {
  const ageH = Math.max(0, (now - lastUsedAt) / 3_600_000);
  return Math.exp((-Math.LN2 * ageH) / RECENCY_HALF_LIFE_H);
}

/** 检索总分：三因子相乘；relevance 传入 0-1 归一值。 */
export function retrievalScore(input: {
  lastUsedAt: number;
  importance: number;
  relevance: number;
  now?: number;
}): number {
  return (
    recencyFactor(input.lastUsedAt, input.now ?? Date.now()) *
    Math.max(1, Math.min(10, input.importance)) *
    Math.max(0, Math.min(1, input.relevance))
  );
}

/** 命中沉积：强度 +1 封顶。 */
export function deposit(strength: number): number {
  return Math.min(MAX_STRENGTH, strength + DEPOSIT);
}

/** 保留旧公开类型；自动巡查只返回 keep/archive，不再按闲置物理删除。 */
export type RatchetAction = "keep" | "archive" | "delete";

export function ratchet(input: {
  effectiveStrength: number;
  idleDays: number;
  manual: boolean;
  consecutiveMisses: number;
}): RatchetAction {
  // consecutiveMisses 是旧调用方兼容输入，闲置或未命中次数都不是删除授权。
  if (input.manual) return "keep";
  if (input.idleDays > 90 || input.effectiveStrength < 0.5) return "archive";
  return "keep";
}
