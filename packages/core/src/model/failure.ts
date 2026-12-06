import {
  ModelFailure,
  type BoundModel,
  type FailureCode,
  type ModelFailureReason,
} from "./types.js";

type Source = Pick<BoundModel, "provider" | "baseUrl">;

function isGlm(source?: Source): boolean {
  if (source?.provider === "bigmodel" || source?.provider === "zai") return true;
  if (source === undefined) return false;
  try {
    return ["open.bigmodel.cn", "api.z.ai"].includes(new URL(source.baseUrl).hostname);
  } catch {
    return false;
  }
}

const BALANCE = new Set(["1113", "billing_error", "credit_balance_exhausted"]);
const QUOTA = new Set([
  "1308",
  "1310",
  "1316",
  "1317",
  "1318",
  "1319",
  "1320",
  "1321",
  "insufficient_quota",
  "usage_limit_reached",
  "enforced_spend_limit_reached",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
]);
const EXPIRED = new Set(["1309", "1314"]);
const AUTH = new Set([
  "1311",
  "1313",
  "1315",
  "usage_not_included",
  "authentication_error",
  "permission_error",
]);
const RATE = new Set(["1302", "rate_limit_error", "rate_limit_exceeded"]);
const OVERLOADED = new Set(["1305", "overloaded_error", "server_is_overloaded"]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Only documented machine codes; free-form messages never determine quota or enter diagnostics. */
function reasonOf(payload: unknown, source?: Source): ModelFailureReason | undefined {
  const root = record(payload);
  const error = record(root?.error) ?? root;
  const values = [error?.code, error?.type, record(error?.details)?.error_code];
  const codes = values
    .flatMap((value) =>
      typeof value === "string" && value.length <= 80
        ? [value]
        : typeof value === "number" && Number.isSafeInteger(value)
          ? [String(value)]
          : [],
    )
    .filter((code) => !/^\d+$/.test(code) || isGlm(source));
  if (codes.some((code) => AUTH.has(code))) return "authentication";
  if (codes.some((code) => EXPIRED.has(code))) return "expired";
  if (codes.some((code) => BALANCE.has(code))) return "balance";
  if (codes.some((code) => QUOTA.has(code))) return "quota";
  if (codes.some((code) => RATE.has(code))) return "rate-limit";
  if (codes.some((code) => OVERLOADED.has(code))) return "overloaded";
  return undefined;
}

export function classifyModelFailure(
  facts: {
    status?: number;
    payload?: unknown;
    requestId?: string;
    retryAfterMs?: number;
    retryAfterUnbounded?: true;
    source?: Source;
  },
  fallback: FailureCode = "INVALID",
): ModelFailure {
  const status = facts.status;
  let reason = reasonOf(facts.payload, facts.source);
  let code = fallback;
  if (status === 401 || status === 403) reason = "authentication";
  else if (reason === undefined && status === 402) reason = "balance";
  if (reason === "authentication") code = "AUTH";
  else if (reason === "balance" || reason === "quota" || reason === "expired") code = "QUOTA";
  else if (reason === "rate-limit") code = "RATE_LIMIT";
  else if (reason === "overloaded") code = "SERVER";
  else if (status === 408) code = "TIMEOUT";
  else if (status === 429) {
    code = "RATE_LIMIT";
    reason = "rate-limit";
  } else if (status !== undefined && status >= 500) {
    code = "SERVER";
    if (status === 503 || status === 529) reason = "overloaded";
  }
  const messages: Record<FailureCode, string> = {
    AUTH: "认证或产品权限被拒绝",
    QUOTA:
      reason === "expired"
        ? "原产品套餐已到期"
        : reason === "balance"
          ? "原产品余额不足或付款受限"
          : "原产品额度已耗尽",
    RATE_LIMIT: "请求过于频繁",
    SERVER: reason === "overloaded" ? "模型服务暂时过载" : "模型服务端错误",
    TIMEOUT: "模型请求超时",
    TRANSPORT: "模型网络请求失败",
    INVALID: "模型请求或响应无效",
  };
  const requestId = facts.requestId;
  return new ModelFailure(
    code,
    messages[code] + (status === undefined ? "" : `（HTTP ${status}）`),
    {
      ...(status === undefined ? {} : { status }),
      ...(requestId !== undefined && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId)
        ? { requestId }
        : {}),
      ...(facts.retryAfterMs === undefined ? {} : { retryAfterMs: facts.retryAfterMs }),
      ...(facts.retryAfterUnbounded === undefined ? {} : { retryAfterUnbounded: true }),
      ...(reason === undefined ? {} : { reason }),
    },
  );
}
