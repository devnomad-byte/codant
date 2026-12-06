export const DAILY_PROTOCOL_VERSION = "0.13";

/** These requests stay unavailable until their original Session owners are wired. */
export const DAILY_QUERY_METHODS = [
  "session/fileSuggestions",
  "session/plan",
  "session/workspaceDiff",
  "session/usage",
] as const;

export function hasDailySubmissionFields(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.hasOwn(value, "files") || Object.hasOwn(value, "operation"))
  );
}

export class DailyToolsUnavailableError extends Error {
  constructor(protocolVersion?: string) {
    super(
      protocolVersion === DAILY_PROTOCOL_VERSION
        ? "当前daemon的文件引用、/init与日常查询尚不可用，本次请求未执行。"
        : "文件引用、/init与日常查询需要协议0.13及已接通的服务；请升级daemon/client后重连，本次请求未执行。",
    );
  }
}
